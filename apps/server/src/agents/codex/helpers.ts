import type { ChatHelpers } from "../../../../../packages/contracts/src/index.ts";
import { helperExcerpt } from "../claude/helper-details.ts";
import { helperText, record, stepFailure, stepText, Timeline } from "../claude/timeline.ts";
import { CodexTimeline, commandText, toolEntryId } from "./timeline-map.ts";

type Detail = NonNullable<ChatHelpers["detail"]>;
type Activity = { detail: Detail; turn?: string; processId?: string; terminated?: boolean; present?: boolean;
  interaction?: unknown; completion?: unknown; at: number };
const active = ({ state }: Detail) => state === "Running" || state === "Stopping";
const id = (value: unknown) => typeof value === "string" && /^[\w-]{1,160}$/u.test(value) ? value : undefined;

function output(value: string) {
  const text = stepText(value).toWellFormed();
  return text.length > 8192 ? "… (earlier output cut)\n" + text.slice(-8168).replace(/^[\uDC00-\uDFFF]/u, "") : text || undefined;
}

export class CodexHelpers {
  private readonly items = new Map<string, Activity>();
  lastEnd = 0;
  lastHelperEnd = 0;
  constructor(private readonly now: () => number) {}

  get listed() {
    return [...this.items.values()].reverse().filter(({ turn }) => !turn)
      .sort((a, b) => Number(active(b.detail)) - Number(active(a.detail)) || b.at - a.at);
  }
  get summary() {
    const running = this.listed.filter(({ detail }) => active(detail));
    const helpers = running.filter(({ detail }) => detail.kind === "helper").length;
    return running.length ? { helpers, commands: running.length - helpers, names: running.slice(0, 4).map(({ detail }) => detail.name) } : undefined;
  }

  update(timeline: Timeline | undefined, entry: Activity, state: Detail["state"], turn?: string, at?: string) {
    const { detail } = entry;
    detail.state = state;
    entry.at = this.now();
    if (state !== "Running") this.lastEnd = entry.at;
    if (detail.kind === "command") {
      if (state === "Stopped") delete detail.exitCode;
      timeline?.toolRow(toolEntryId(detail.id.slice(8)), "Shell", undefined, state === "Running" ? "running" : state === "Ended" ? "unknown" : "failed",
        detail.output, undefined, undefined, { failure: state === "Stopped" ? stepFailure("stopped", "You stopped this step.") : undefined });
    } else if (state !== "Running") {
      this.lastHelperEnd = entry.at;
      timeline?.helperNotice(detail.id, `${detail.name} · ${state}`, turn, at);
    }
  }

  child(thread: unknown) { return this.items.get(`helper:${id(thread)}`); }

  private remember(entry: Activity) {
    this.items.set(entry.detail.id, entry);
    const ended = this.items.size > 160 && [...this.items].find(([, item]) => !item.turn && !active(item.detail));
    if (ended) this.items.delete(ended[0]);
  }
  item(item: Record<string, unknown>, timeline: Timeline, turn?: string, replay = false, at?: string) {
    if (item.type === "subAgentActivity") {
      const child = id(item.agentThreadId);
      if (!child || !["started", "interacted", "completed", "interrupted"].includes(String(item.kind))) return;
      const key = `helper:${child}`;
      const state = item.kind === "completed" ? "Finished" : item.kind === "interrupted" ? "Stopped" : "Running";
      let entry = this.items.get(key);
      if (replay && state === "Running" || !entry && item.kind === "interacted") return;
      if (entry && !replay) {
        const field = item.kind === "interacted" ? "interaction" : "completion";
        if (item.kind === "started" || entry[field] === item.id) return;
        entry[field] = item.id;
        if (active(entry.detail) !== (state === "Running") || state === "Stopped" && entry.detail.state === "Finished")
          this.update(timeline, entry, state, turn, at);
        return;
      }
      if (!entry) {
        const path = typeof item.agentPath === "string" ? item.agentPath.split("/").at(-1)?.replace(/[_-]+/gu, " ") : undefined;
        const name = helperText(path?.replace(/^./u, (first) => first.toUpperCase())) ?? "Helper";
        entry = { at: this.now(), completion: state === "Running" ? undefined : item.id,
          detail: { id: key, name, kind: "helper", state, canStop: false } };
        this.remember(entry);
      }
      if (replay) timeline.helperNotice(key, `${entry.detail.name} · ${state}`, turn, at);
      else this.update(timeline, entry, state, turn, at);
      return;
    }
    if (replay || item.type !== "commandExecution" || !id(item.id) || item.source === "unifiedExecInteraction") return;
    const key = `command:${item.id}`;
    const prior = this.items.get(key);
    if (!prior && turn && item.status === "inProgress") {
      const prompt = helperExcerpt(commandText(item));
      this.remember({ turn, processId: id(item.processId), at: this.now(),
        detail: { id: key, name: helperText(prompt) ?? "Command", kind: "command", state: "Running", prompt,
          output: typeof item.aggregatedOutput === "string" ? output(item.aggregatedOutput) : undefined } });
    } else if (prior && item.status !== "inProgress") {
      if (prior.turn) { this.items.delete(key); return; }
      const { detail } = prior;
      detail.state = prior.terminated ? "Stopped" :
        item.status === "completed" && (!item.exitCode || item.exitCode === 0) ? "Finished" : "Failed";
      if (!prior.terminated && typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)) detail.exitCode = item.exitCode;
      if (typeof item.durationMs === "number" && Number.isSafeInteger(item.durationMs) && item.durationMs >= 0) detail.elapsed = item.durationMs;
      if (typeof item.aggregatedOutput === "string") detail.output = output(item.aggregatedOutput) ?? detail.output;
      prior.at = this.lastEnd = this.now();
      return detail;
    }
  }

  delta(itemId: unknown, delta: unknown) {
    const item = this.items.get(`command:${id(itemId)}`);
    if (item && active(item.detail) && typeof delta === "string") item.detail.output = output((item.detail.output ?? "") + delta);
  }
  finishTurn(turn: unknown, unfinished: Set<string>) {
    for (const item of this.items.values()) if (item.turn && item.turn === turn) {
      item.turn = undefined;
      if (item.processId) unfinished.delete(toolEntryId(item.detail.id.slice(8)));
    }
  }
  release(timeline: Timeline) {
    for (const [key, item] of this.items) if (active(item.detail)) {
      if (item.turn) this.items.delete(key);
      else this.update(item.detail.kind === "helper" ? timeline : undefined, item, "Stopped");
    }
  }
}

export function childDetails(result: unknown, cwd: string) {
  const { data, nextCursor } = record(result);
  if (!Array.isArray(data)) return {};
  const map = new CodexTimeline(new Timeline(Date.now), cwd);
  for (const { item: saved, completedAtMs } of data.slice(0, 40).reverse().map(record)) {
    const item = record(saved);
    map.item({ ...item, completedAtMs: item.completedAtMs ?? completedAtMs }, undefined, true);
  }
  const rows = map.timeline.rows;
  const steps = rows.flatMap(({ tool }) => tool ? [tool.description ?? tool.inputSummary ?? tool.name] : []).slice(-40);
  while (Buffer.byteLength(JSON.stringify(steps)) > 27_000) steps.shift();
  return { steps, moreSteps: !!nextCursor, prompt: helperExcerpt(rows.findLast(({ role }) => role === "user")?.text),
    result: helperExcerpt(rows.findLast(({ role }) => role === "assistant")?.text) };
}
