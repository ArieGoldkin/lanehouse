import type { ChatEntry } from "../../../../../packages/contracts/src/index.ts";
import type { Timeline } from "../claude/timeline.ts";

// App-server items and events as chat entries. The same map serves a live turn and a history
// replay. Approvals and questions become cards in the driver; here they are only the rows they belong to.

type ToolStatus = NonNullable<ChatEntry["tool"]>["status"];
type Item = Record<string, unknown> & { type?: unknown; id?: unknown };
const OUTPUT_TAIL = 4000;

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
  return value === "failed" || value === "declined" ? "failed" : "unknown";
}

const tail = (value: unknown) => { const all = text(value); return all.length > OUTPUT_TAIL ? "…" + all.slice(-OUTPUT_TAIL) : all; };

// The row id of a tool item; approvals and questions link to it as their entryId.
export const toolEntryId = (itemId: string) => `tool:${itemId}`;

export class CodexTimeline {
  // Message text streamed so far, by item id.
  private readonly streams = new Map<string, string>();

  constructor(readonly timeline: Timeline) {}

  delta(itemId: unknown, delta: unknown, turnId?: string) {
    if (typeof itemId !== "string" || typeof delta !== "string") return;
    const sofar = (this.streams.get(itemId) ?? "") + delta;
    this.streams.set(itemId, sofar);
    this.timeline.reply(itemId, sofar, true, turnId);
  }

  // An item started or completed. `replay` items come from saved history, where user messages are shown too.
  item(value: unknown, turnId?: string, replay = false) {
    const item = record(value) as Item;
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) return;
    const at = typeof item.startedAtMs === "number" ? new Date(item.startedAtMs).toISOString() : undefined;
    switch (item.type) {
      case "userMessage": {
        if (!replay) return;
        const words = (Array.isArray(item.content) ? item.content : []).map((part) => text(record(part).text)).join("\n");
        this.timeline.user(id, words, turnId, at);
        return;
      }
      case "agentMessage": {
        if (item.completedAtMs === undefined || item.completedAtMs === null) return;
        this.streams.delete(id);
        this.timeline.reply(id, text(item.text), false, turnId, at);
        return;
      }
      case "commandExecution":
        this.timeline.toolRow(toolEntryId(id), "Shell", commandText(item), status(item.status, item.exitCode),
          item.aggregatedOutput === null || item.aggregatedOutput === undefined ? undefined : tail(item.aggregatedOutput), turnId, at);
        return;
      case "fileChange": {
        const changes = Array.isArray(item.changes) ? item.changes.map(record) : [];
        this.timeline.toolRow(toolEntryId(id), "Edit", changes.map((change) => text(change.path)).join(", "),
          status(item.status), changes.length ? tail(changes.map((change) => text(change.diff)).join("\n")) : undefined, turnId, at);
        return;
      }
      case "mcpToolCall":
        this.timeline.toolRow(toolEntryId(id), `${text(item.server)}.${text(item.tool)}`, undefined, status(item.status),
          undefined, turnId, at);
        return;
      case "dynamicToolCall":
        this.timeline.toolRow(toolEntryId(id), "Lanehouse", text(item.tool), status(item.status), undefined, turnId, at);
        return;
      case "webSearch":
        this.timeline.toolRow(toolEntryId(id), "Web search", text(item.query), item.completedAtMs ? "succeeded" : "running",
          undefined, turnId, at);
        return;
      case "contextCompaction":
        if (item.completedAtMs) this.timeline.notice("Codex compacted the conversation's context.", turnId);
        return;
      // reasoning, plan, sleep and the rest are turn activity, not entries.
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

  error(params: unknown, turnId?: string) {
    const { error, willRetry } = record(params);
    const message = text(record(error).message).slice(0, 500);
    if (message && willRetry !== true) this.timeline.notice(`Codex reported an error: ${message}`, turnId);
  }
}
