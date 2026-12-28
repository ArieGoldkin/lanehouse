import type { ChatHelpers } from "../../../../../packages/contracts/src/index.ts";
import { helperExcerpt } from "../claude/helper-details.ts";
import { helperText, record, stepText, Timeline } from "../claude/timeline.ts";
import { CodexTimeline, commandText } from "./timeline-map.ts";

type Detail = NonNullable<ChatHelpers["detail"]>;
type Activity = { detail: Detail; turn?: string; processId?: string; terminated?: boolean; at: number };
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

  private remember(key: string, entry: Activity) {
    this.items.set(key, entry);
    if (this.items.size <= 160) return;
    const ended = [...this.items].find(([, item]) => !item.turn && !active(item.detail));
    if (ended) this.items.delete(ended[0]);
  }

  item(item: Record<string, unknown>, timeline: Timeline, turn?: string, replay = false, at?: string) {
    if (item.type === "subAgentActivity") {
      const child = id(item.agentThreadId);
      if (!child || !["started", "completed", "interrupted"].includes(String(item.kind))) return;
      const key = `helper:${child}`;
      const state = item.kind === "started" ? "Running" : item.kind === "completed" ? "Finished" : "Stopped";
      const name = typeof item.agentPath === "string" ? item.agentPath.split("/").at(-1)?.replace(/[_-]+/gu, " ") : undefined;
      const display = helperText(name?.replace(/^./u, (first) => first.toUpperCase())) ?? "Helper";
      if (state !== "Running") timeline.helperNotice(key, `${display} · ${state}`, turn, at);
      const prior = this.items.get(key);
      if (replay && (state === "Running" || prior) || prior && !active(prior.detail)) return;
      if (!replay && state !== "Running") this.lastHelperEnd = this.lastEnd = this.now();
      this.remember(key, { at: this.now(), detail: { id: key, name: display, kind: "helper", state, canStop: false } });
      return;
    }
    if (replay || item.type !== "commandExecution" || !id(item.id) || item.source === "unifiedExecInteraction") return;
    const key = `command:${item.id}`;
    const prior = this.items.get(key);
    if (item.status === "inProgress") {
      if (prior || !turn) return;
      const prompt = helperExcerpt(commandText(item));
      this.remember(key, { turn, processId: id(item.processId), at: this.now(),
        detail: { id: key, name: helperText(prompt) ?? "Command", kind: "command", state: "Running", prompt } });
    } else if (prior) {
      if (prior.turn) { this.items.delete(key); return; }
      const { detail } = prior;
      detail.state = prior.terminated && item.exitCode === -1 ? "Stopped" :
        item.status === "completed" && (!item.exitCode || item.exitCode === 0) ? "Finished" : "Failed";
      if (typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)) detail.exitCode = item.exitCode;
      if (typeof item.durationMs === "number" && Number.isSafeInteger(item.durationMs) && item.durationMs >= 0) detail.elapsed = item.durationMs;
      if (typeof item.aggregatedOutput === "string") detail.output = output(item.aggregatedOutput);
      prior.at = this.lastEnd = this.now();
    }
  }

  delta(itemId: unknown, delta: unknown) {
    const item = this.items.get(`command:${id(itemId)}`);
    if (item && active(item.detail) && typeof delta === "string") item.detail.output = output((item.detail.output ?? "") + delta);
  }

  finishTurn(turn: unknown) {
    if (typeof turn !== "string") return;
    for (const item of this.items.values()) if (item.turn === turn) item.turn = undefined;
  }

  release(timeline: Timeline) {
    for (const [key, item] of this.items) {
      if (item.turn) this.items.delete(key);
      else if (active(item.detail)) {
        if (item.detail.kind === "helper") {
          this.lastHelperEnd = this.now();
          timeline.helperNotice(key, `${item.detail.name} · Stopped`);
        }
        item.at = this.lastEnd = this.now();
        item.detail.state = "Stopped";
      }
    }
  }
}

export function childDetails(result: unknown, cwd: string) {
  const data = record(result).data;
  if (!Array.isArray(data)) return {};
  const map = new CodexTimeline(new Timeline(Date.now), cwd);
  for (const value of data.slice(0, 40).reverse()) {
    const entry = record(value);
    const item = record(entry.item);
    map.item({ ...item, completedAtMs: item.completedAtMs ?? entry.completedAtMs }, undefined, true);
  }
  const rows = map.timeline.rows;
  const steps = rows.flatMap(({ tool }) => tool ? [tool.description ?? tool.inputSummary ?? tool.name] : []).slice(-40);
  while (Buffer.byteLength(JSON.stringify(steps)) > 27_000) steps.shift();
  return { steps,
    prompt: helperExcerpt(rows.findLast(({ role }) => role === "user")?.text),
    result: helperExcerpt(rows.findLast(({ role }) => role === "assistant")?.text) };
}
