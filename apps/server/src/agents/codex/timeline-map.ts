import { CHAT_COMMAND_NAME_BYTES, COMMAND_NAME } from "../../../../../packages/contracts/src/index.ts";
import { LABEL_MAX_LENGTH, type ChatEntry } from "../../../../../packages/contracts/src/index.ts";
import { exitFailure, label, stepCommand, stepFailure, stepPath, stepText, stepTitle, type Timeline } from "../claude/timeline.ts";
import type { CodexHelpers } from "./helpers.ts";

// App-server items and events as chat entries. The same map serves a live turn and a history
// replay. Approvals and questions become cards in the driver; here they are only the rows they belong to.

type ToolStatus = NonNullable<ChatEntry["tool"]>["status"];
type Item = Record<string, unknown> & { type?: unknown; id?: unknown };

const text = (value: unknown) => typeof value === "string" ? value : "";
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// The command as the user would type it: the first parsed action, without the shell wrapper and without the
// `# <uuid>` marker line Codex appends.
export function commandText(item: Item) {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  const raw = text(record(actions[0]).command) || text(item.command);
  return raw.split("\n").filter((line) => !/^# [0-9a-f]{8}-[0-9a-f-]{27}$/u.test(line.trim())).join("\n").trim();
}

function status(value: unknown, exitCode?: unknown): ToolStatus {
  if (value === "inProgress") return "running";
  if (value === "completed") return exitCode === undefined || exitCode === null || exitCode === 0 ? "succeeded" : "failed";
  return value === "failed" || value === "declined" || value === "interrupted" ? "failed" : "unknown";
}

export function savedCommandPartial(output: string) {
  return /(?:^|\n)\.\.\. command output truncated for persistence \.\.\.(?=\n|$)/u.test(output)
    || /(?:^|\n)\.\.\. \d+ bytes omitted \.\.\.(?=\n|$)/u.test(output);
}

function itemOutcome(item: Item) {
  return typeof item.exitCode === "number" || item.status === "completed" || item.status === "declined"
    || !!text(record(item.error).message).trim() || typeof item.success === "boolean"
    || (item.type === "webSearch" && item.completedAtMs != null);
}

function itemFailure(item: Item, stopped: boolean, output = "") {
  const code = item.exitCode;
  if (typeof code === "number" && Number.isSafeInteger(code) && code !== 0) return exitFailure(code, output);
  if (item.status === "declined") return stepFailure("refused", "The step was refused.");
  const error = text(record(item.error).message).trim();
  if (stopped && !itemOutcome(item)) return stepFailure("stopped", "You stopped this step.");
  if (item.status === "interrupted") return stepFailure("failed", "The step was interrupted.");
  if (item.status === "failed") return stepFailure("failed", error || output.trim().split(/\r?\n/u).at(-1) || "The step failed.");
}

function commandStep(item: Item, command: string, output: string): Partial<NonNullable<ChatEntry["tool"]>> {
  const action = Array.isArray(item.commandActions) ? record(item.commandActions[0]) : {};
  const path = stepTitle(action.path) ?? stepTitle(action.name);
  const query = stepTitle(action.query) ?? stepTitle(action.path);
  const description = action.type === "read" && path ? stepTitle("Read " + path)
    : action.type === "search" && query ? stepTitle("Search for " + query)
    : action.type === "listFiles" && path ? stepTitle("List files in " + path) : stepTitle(command);
  return { action: action.type === "read" ? "read" : action.type === "search" ? "search" : "run",
    description, command: stepCommand(command, 1200),
    ...(savedCommandPartial(output) && { partial: true }),
  };
}

// The row id of a tool item; approvals and questions link to it as their entryId.
export const toolEntryId = (itemId: string) => `tool:${itemId}`;

export class CodexTimeline {
  // Message text streamed so far, by item id.
  private readonly streams = new Map<string, string>();
  // Live steps with no provider outcome of their own, for a confirmed Stop at turn completion.
  readonly unfinishedSteps = new Set<string>();

  constructor(readonly timeline: Timeline, private readonly cwd?: string, private readonly helpers?: CodexHelpers) {}

  delta(itemId: unknown, delta: unknown, turnId?: string) {
    if (typeof itemId !== "string" || typeof delta !== "string") return;
    const sofar = (this.streams.get(itemId) ?? "") + delta;
    this.streams.set(itemId, sofar);
    this.timeline.reply(itemId, sofar, true, turnId);
  }

  // An item started or completed. `replay` items come from saved history, where user messages are shown too.
  item(value: unknown, turnId?: string, replay = false, stopped = false, completed = false, providerTurn?: string) {
    const item = record(value) as Item;
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    if (!replay && turnId && ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"].includes(String(item.type))) {
      const entry = toolEntryId(id);
      if (itemOutcome(item)) this.unfinishedSteps.delete(entry);
      else this.unfinishedSteps.add(entry);
    }
    const at = typeof item.startedAtMs === "number" && item.startedAtMs >= 0 && item.startedAtMs <= 253402300799999
      ? new Date(item.startedAtMs).toISOString() : undefined;
    const tracked = this.helpers?.item(item, this.timeline, item.type === "commandExecution" ? providerTurn : turnId, replay, at);
    switch (item.type) {
      case "plan":
        if (completed || replay) this.timeline.plan(id, text(item.text), turnId, at);
        return;
      case "userMessage": {
        if (!replay) return;
        const parts = (Array.isArray(item.content) ? item.content : []).map(record);
        const first = parts[0];
        const name = first?.type === "skill" && typeof first.name === "string" && first.name.length <= CHAT_COMMAND_NAME_BYTES &&
          COMMAND_NAME.test(first.name) ? first.name : undefined;
        const typed = (name ? parts.slice(1) : parts).map((part) => text(part.text)).join("\n");
        const separator = typed && !/^[\r\n]/u.test(typed) ? " " : "";
        const words = name ? "/" + name + separator + typed : typed;
        // Codex keeps the id Lanehouse sent a message under, which marks a lane's report (report-prompt.ts).
        this.timeline.user(text(item.clientId) || id, words, turnId, at);
        return;
      }
      case "agentMessage": {
        if (item.completedAtMs === undefined || item.completedAtMs === null) return;
        this.streams.delete(id);
        this.timeline.reply(id, text(item.text), false, turnId, at);
        return;
      }
      case "commandExecution": {
        if (tracked && !this.timeline.hasRow(toolEntryId(id))) return;
        const command = commandText(item);
        const output = (typeof item.aggregatedOutput === "string" && item.aggregatedOutput) || tracked?.output;
        const failure = tracked?.state === "Stopped" ? stepFailure("stopped", "You stopped this step.") : itemFailure(item, stopped, output);
        this.timeline.toolRow(toolEntryId(id), "Shell", command, failure ? "failed" : status(item.status, item.exitCode),
          output, turnId, at, { ...commandStep(item, command, output ?? ""), failure });
        return;
      }
      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
        const files = [...new Set(changes.map((change) => text(change.path)).filter(Boolean))];
        const paths = files.map((path) => stepPath(path, this.cwd) ?? path).join(", ");
        const failure = itemFailure(item, stopped);
        this.timeline.toolRow(toolEntryId(id), "Edit", paths, failure ? "failed" : status(item.status),
          changes.length ? changes.map((change) => text(change.diff)).join("\n") : undefined, turnId, at,
          { action: "edit", description: paths ? stepTitle("Edit " + paths) : undefined, fileCount: files.length || undefined, failure });
        return;
      }
      case "mcpToolCall":
      case "dynamicToolCall": {
        const dynamic = item.type === "dynamicToolCall";
        const failure = itemFailure(item, stopped);
        const name = dynamic ? "Lanehouse" : label(`${text(item.server)}.${text(item.tool)}`, LABEL_MAX_LENGTH) ?? "MCP";
        this.timeline.toolRow(toolEntryId(id), name,
          dynamic ? text(item.tool) : undefined, failure ? "failed" : status(item.status), undefined, turnId, at, { failure });
        return;
      }
      case "webSearch": {
        const failure = itemFailure(item, stopped);
        this.timeline.toolRow(toolEntryId(id), "Web search", text(item.query), failure ? "failed" : item.completedAtMs ? "succeeded" : "running",
          undefined, turnId, at, { action: "web", description: item.query ? stepTitle("Search for " + text(item.query)) : undefined, failure });
        return;
      }
      case "contextCompaction":
        if (completed || typeof item.completedAtMs === "number" || replay && item.completedAtMs === undefined) {
          this.timeline.compact(id, {}, turnId, at);
        }
        return;
      // reasoning, sleep and the rest are turn activity, not entries.
    }
  }

  // Codex's own review (Auto) decided a request: its row says so, "Allowed · reviewed automatically".
  reviewed(params: unknown, turnId?: string) {
    const { targetItemId, review } = record(params);
    const status = record(review).status;
    if (typeof targetItemId !== "string" || !turnId || (status !== "approved" && status !== "denied")) return;
    const id = toolEntryId(targetItemId);
    const row = this.timeline.rows.find((entry) => entry.id === id);
    this.timeline.approval(id, { tool: row?.tool?.name ?? "Shell", ...(row?.tool?.inputSummary && { summary: row.tool.inputSummary.slice(0, 400) }),
      state: status === "approved" ? "allowed" : "denied", automatic: true }, turnId);
  }

  rerouted(params: unknown, turnId?: string) {
    const { fromModel, toModel } = record(params);
    if (typeof fromModel === "string" && typeof toModel === "string") {
      this.timeline.notice(`This turn ran on ${toModel} instead of ${fromModel}.`, turnId);
    }
  }

  error(params: unknown, turnId?: string, unauthorized = false) {
    const { error, willRetry } = record(params);
    if (willRetry === true) return;
    if (unauthorized) return this.timeline.notice("Codex reported an authentication error while replying.", turnId);
    const message = stepText(text(record(error).message)).replace(/\s+/gu, " ").trim().slice(0, 500).toWellFormed();
    if (message) this.timeline.notice(`Codex reported an error: ${message}`, turnId);
  }
}
