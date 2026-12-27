import { helperHandback, helperResult, helperText, label, record, textContent } from "./timeline.ts";
import type { ChatHelpers } from "../../../../../packages/contracts/src/index.ts";
import type { ChatClock, QueryHandle } from "./port.ts";

export const BACKGROUND_WAKE_GRACE_MS = 1_000;

export type Task = {
  run?: string; kind?: "helper" | "command"; name?: string; ambient?: boolean; background?: boolean; ended?: string; summary?: string; notified?: true; tool?: string;
  cancelMissing?: () => void; absent?: boolean;
  key: string; id: string; nativeId: string; started: number; finished?: number; duration?: number; version: number;
  prompt?: string; result?: string; resultId?: string; output?: string; stopping?: () => void; stopFailed?: boolean;
};

export function helperRow(task: Task, now: number): ChatHelpers["rows"][number] {
  return { id: task.key, kind: task.kind ?? "helper", name: task.name ?? (task.kind === "command" ? "Command" : "Helper"),
    state: task.ended === "completed" ? "Finished" : task.ended === "failed" ? "Failed" : task.ended ? "Stopped"
      : task.stopping ? "Stopping" : "Running", elapsed: task.ended && task.duration !== undefined ? task.duration
      : Math.max(0, (task.finished ?? now) - task.started) };
}

export class HelperActivity {
  private readonly tasks = new Map<string, Task>();
  private readonly active = new Map<string, Task>();
  private readonly handbacks = new Map<string, string>();
  lastEnd = 0;
  lastHelperEnd = 0;

  constructor(private readonly clock: ChatClock, private readonly changed?: () => void,
    private readonly recent?: Map<string, Task>, private readonly nativeId = "") {}

  close() {
    for (const task of this.tasks.values()) task.cancelMissing?.();
    for (const task of this.tasks.values()) if (!task.ended) task.absent = true;
  }

  owns(task: Task) { return this.tasks.get(task.id) === task; }

  stop(task: Task, handle?: QueryHandle) {
    if (!this.owns(task) || task.absent || task.ended || task.cancelMissing || !handle?.stopTask) return false;
    if (task.stopping) return true;
    task.stopFailed = false;
    const failed = () => {
      if (task.stopping !== failed) return;
      task.stopping = undefined;
      task.stopFailed = true;
    };
    task.stopping = failed;
    const cancel = this.clock.after(10_000, failed);
    void handle.stopTask(task.id).catch(() => { cancel(); failed(); });
    return true;
  }

  finishTurn() {
    for (const task of this.tasks.values()) if (task.kind === "command" && !task.background && !task.ended) task.absent = true;
    for (const [id, task] of this.active) if (task.kind === "helper" && !task.background) {
      task.absent = true;
      this.active.delete(id);
    }
  }

  get summary() {
    if (!this.active.size) return;
    let helpers = 0;
    const names: string[] = [];
    for (const task of this.active.values()) {
      if (task.kind === "helper") helpers++;
      if (names.length < 4) names.push(task.name ?? (task.kind === "helper" ? "Helper" : "Command"));
    }
    return { helpers, commands: this.active.size - helpers, names };
  }

  acceptHandback(value: unknown) {
    const handback = helperHandback(value);
    if (handback?.text && handback.full) this.handbacks.set(handback.id, handback.full);
    return !!handback;
  }

  update(frame: Record<string, unknown>, now: number) {
    switch (frame.subtype) {
      case "background_tasks_changed":
        if (Array.isArray(frame.tasks)) return this.level(frame.tasks, now);
        break;
      case "task_started":
      case "task_progress":
      case "task_notification":
      case "task_updated":
        return [this.record(frame, frame.is_backgrounded === true || record(frame.patch).is_backgrounded === true, now)];
    }
  }

  private level(values: unknown[], now: number) {
    const tasks = values.map(record);
    const present = new Set(tasks.map(({ task_id }) => label(task_id)));
    const results = tasks.map((task) => this.record(task, true, now, true));
    for (const [id, task] of this.active) {
      if (present.has(id) || !task.background || task.cancelMissing) continue;
      task.cancelMissing = this.clock.after(BACKGROUND_WAKE_GRACE_MS, () => {
        task.cancelMissing = undefined;
        task.absent = true;
        if (this.active.get(id) === task) {
          this.remove(id, task, now);
          this.changed?.();
        }
      });
    }
    return results;
  }

  private remove(id: string, task: Task, now: number) {
    if (!this.active.delete(id)) return;
    this.lastEnd = now;
    if (task.kind === "helper") this.lastHelperEnd = now;
  }

  finishForeground(content: unknown, frame: Record<string, unknown>, now: number) {
    const detail = record(frame.tool_use_result);
    if (!Array.isArray(content)) return;
    for (const block of content.map(record)) {
      if (block.type !== "tool_result") continue;
      const match = [...this.tasks].find(([, task]) => task.kind && !task.background && task.tool &&
        task.tool === block.tool_use_id);
      if (!match) continue;
      const [id, task] = match;
      if (task.kind === "helper" && detail.status !== "completed" || task.kind === "command" && detail.backgroundTaskId) continue;
      if (task.kind === "command") task.output = textContent(block.content).slice(-8193);
      const status = task.kind === "helper" ? "completed" : detail.interrupted ? "stopped" : block.is_error ? "failed" : "completed";
      this.record({ task_id: id, patch: { status }, summary: textContent(detail.content) }, false, now);
    }
  }

  private record(frame: Record<string, unknown>, background: boolean, now: number, listed = false) {
    const id = label(frame.task_id);
    if (!id) return;
    const prior = this.tasks.get(id);
    const run = label(frame.run_id);
    if (run && prior?.run && run < prior.run) return;
    const same = !run || !prior?.run || run === prior.run;
    const task: Task = same && prior ? prior : { kind: prior?.kind, name: prior?.name, ambient: prior?.ambient,
      key: crypto.randomUUID(), id, nativeId: this.nativeId, started: now, version: 1, prompt: prior?.prompt };
    if (!same && prior && !prior.ended) prior.absent = true;
    if (listed || !same || background && !task.background) {
      prior?.cancelMissing?.();
      task.cancelMissing = undefined;
      task.absent = false;
    }
    task.run = run ?? task.run;
    task.tool = label(frame.tool_use_id) ?? task.tool;
    const patch = record(frame.patch);
    const kind = frame.task_type;
    if (kind === "local_agent" || (!kind && frame.subagent_type)) task.kind = "helper";
    if (kind === "local_bash") task.kind = "command";
    task.background ||= background;
    if (typeof frame.ambient === "boolean") task.ambient = frame.ambient;
    if (kind === "local_monitor" || frame.subagent_type === "main-session" || frame.skip_transcript === true) task.ambient = true;
    const canName = listed || frame.subtype === "task_started" || frame.subtype === "task_progress" && !task.name;
    task.name = helperText(patch.description ?? (canName ? frame.description : undefined)) ?? task.name;
    const status = frame.subtype === "task_notification" ? frame.status : patch.status;
    const ended = status === "completed" || status === "failed" || status === "stopped" || status === "killed" ? status : undefined;
    if (typeof frame.prompt === "string" && task.prompt !== frame.prompt.slice(0, 2001)) {
      task.prompt = frame.prompt.slice(0, 2001);
      task.version++;
    }
    if (frame.subtype === "task_progress" || ended && !task.ended) task.version++;
    const duration = frame.duration_ms ?? record(frame.usage).duration_ms;
    if (typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0) task.duration = duration;
    if (ended) { task.finished ??= now; task.stopping = undefined; task.stopFailed = false; }
    task.ended ??= ended;
    this.tasks.set(id, task);
    if ((task.kind === "helper" || task.kind === "command" && task.background) && !task.ambient && !task.ended && !task.absent) {
      this.active.set(id, task);
    } else this.remove(id, task, now);
    if (task.kind && !task.ambient) {
      this.recent?.set(task.key, task);
      if (this.recent && this.recent.size > 160) this.recent.delete(this.recent.keys().next().value!);
    }
    if (task.ended) {
      task.cancelMissing?.();
      task.cancelMissing = undefined;
      if (!task.notified) task.summary = helperText(frame.summary) ?? task.summary;
      if (typeof frame.summary === "string" && !/^(?:this agent['’]s|the) report was delivered\b/iu.test(frame.summary)) {
        task.result ??= frame.summary.slice(0, 2001);
      }
    }
    if (task.ended && task.kind === "helper" && !task.ambient) {
      const notified = !task.notified && frame.subtype === "task_notification";
      if (notified) {
        task.notified = true;
        task.version++;
        const result = record(frame.handback_report).text ?? this.handbacks.get(id);
        task.summary = helperText(result) ?? task.summary;
        if (typeof result === "string") task.result = result.slice(0, 2001);
        this.handbacks.delete(id);
        this.lastHelperEnd = now;
      }
      const outcome = task.ended;
      const text = helperResult(task.name ?? "Helper", outcome, task.summary);
      task.resultId = `helper:${!task.background && task.tool || task.run || id}`;
      const restore = notified && task.background && task.run && frame.handback !== "withheld" && text === helperResult(task.name ?? "Helper", outcome)
        ? (report: string) => {
          task.summary = report;
          task.result = report;
          task.version++;
          return helperResult(task.name ?? "Helper", outcome, report);
        } : undefined;
      return { id: task.resultId, runId: task.run ?? id, text, restore };
    }
  }
}
