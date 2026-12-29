import { createHash } from "node:crypto";
import { CHAT_APPROVAL_FILE_BYTES } from "../../../../../packages/contracts/src/index.ts";
import { approvalReview, fallback, safeOptional } from "../claude/approvals.ts";
import { limit, stepPath, stepTitle, type Timeline } from "../claude/timeline.ts";
import type { SavedStepOutput } from "../chat-core.ts";

const TEXT_LIMIT = 16_000;
const FULL_REPLY_LIMIT = 128 * 1024;
const OMITTED_TEXT = "\n…\n";
const REVIEW_FIELDS = ["toolCallId", "kind", "title", "status", "locations", "rawInput", "content"];
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function toolKey(id: unknown, turnId = "") {
  if (typeof id === "string" && id.length && id.length <= 1024) {
    return createHash("sha256").update(turnId + "\0").update(id, "utf16le").digest("base64url");
  }
}

function only(fields: Record<string, unknown>, allowed: string[]) {
  return Object.keys(fields).every((key) => allowed.includes(key));
}

export function permissionReview(call: Record<string, unknown>, canAllow: boolean): ReturnType<typeof approvalReview> {
  const title = limit(stepTitle(call.title) ?? "ACP tool", 128);
  const denied = (reason: string) => ({ body: fallback({ tool: title, reason }, "unsupported_input") });
  if (!canAllow) return denied("The agent did not offer a single one-time allow choice.");
  if (only(call, REVIEW_FIELDS)) {
    const input = record(call.rawInput);
    if (call.kind === "execute" && call.content === undefined && call.locations === undefined && only(input, ["command", "cwd"]) &&
        typeof input.command === "string" && typeof input.cwd === "string" && input.cwd.startsWith("/") && safeOptional(input.cwd, 1024, true)) {
      const checked = approvalReview("Bash", { command: input.command }, {});
      if (checked.body.reviewable && checked.body.summary.kind === "command") {
        checked.body.summary.cwd = input.cwd;
        return checked;
      }
    }
    const diff = Array.isArray(call.content) && call.content.length === 1 ? record(call.content[0]) : {};
    const { path, oldText, newText } = diff;
    const samePlaces = call.locations === undefined || (Array.isArray(call.locations) && call.locations.every((value) => {
      const place = record(value);
      return only(place, ["path"]) && place.path === path;
    }));
    if (call.kind === "edit" && call.rawInput === undefined && diff.type === "diff" && only(diff, ["type", "path", "oldText", "newText"]) &&
        samePlaces && typeof path === "string" && typeof newText === "string") {
      if (typeof oldText === "string") return approvalReview("Edit", { file_path: path, old_string: oldText, new_string: newText }, {});
      if (oldText === null) return approvalReview("Write", { file_path: path, content: newText }, {});
    }
  }
  return denied("The agent did not provide enough detail to review this action.");
}

// A permission request patches the same tool call as timeline updates. Keep the review fields for this turn,
// independently of the display's shortened fields. An incomplete snapshot can only be denied.
export class AcpToolCalls {
  private readonly calls = new Map<string, Record<string, unknown>>();

  merge(key: string, patch: Record<string, unknown>) {
    const previous = this.calls.get(key);
    if (!previous && this.calls.size >= 100) return {};
    const merged = { ...previous };
    for (const [field, value] of Object.entries(patch)) {
      if (!REVIEW_FIELDS.includes(field)) {
        merged.unrecognizedField = true;
        continue;
      }
      try {
        merged[field] = Buffer.byteLength(JSON.stringify(value) ?? "") <= CHAT_APPROVAL_FILE_BYTES ? value : null;
      } catch {
        merged[field] = null;
      }
    }
    this.calls.set(key, merged);
    return merged;
  }
}

type Step = { title?: string; state?: string; places?: string; output?: SavedStepOutput };
const STEP_OUTPUT_LIMIT = 48_000;

function stepOutput(content: unknown): SavedStepOutput {
  let text = "";
  let partial = false;
  const append = (value: string) => {
    const part = (text ? "\n" : "") + value;
    const remaining = STEP_OUTPUT_LIMIT - text.length;
    if (part.length > remaining) partial = true;
    text += part.slice(0, remaining);
  };
  for (const block of Array.isArray(content) ? content : [content]) {
    const { type, content: inside, path, oldText, newText } = record(block);
    const plain = record(inside);
    if (type === "content" && plain.type === "text" && typeof plain.text === "string") append(plain.text);
    else if (type === "diff" && typeof path === "string" && (typeof oldText === "string" || oldText == null) && typeof newText === "string") {
      append(`Diff for ${stepPath(path) ?? "file"}\nBefore:\n${oldText ?? ""}\nAfter:\n${newText}`);
    } else append("This ACP tool output is unavailable here.");
    if (partial) break;
  }
  const shown = text.toWellFormed();
  return partial ? { text: shown, partial: "limit" } : { text: shown };
}

export class AcpTools {
  private readonly steps = new Map<string, Step>();

  constructor(private readonly timeline: Timeline) {}

  output(key: string) { return this.steps.get(key)?.output; }

  update(value: unknown, turnId?: string) {
    const { sessionUpdate, toolCallId, title, status, locations, content, rawOutput } = record(value);
    if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return;
    const key = toolKey(toolCallId, turnId);
    if (!key) return;
    const previous = this.steps.get(key);
    const step: Step = { ...previous };
    if (title !== undefined) step.title = stepTitle(title);
    if (status !== undefined) step.state = typeof status === "string" ? status.slice(0, 64) : "unknown";
    if (locations !== undefined) step.places = Array.isArray(locations)
      ? locations.slice(0, 12).map((value) => {
        const { path, line } = record(value);
        const place = stepPath(path);
        return place && (typeof line === "number" && Number.isSafeInteger(line) && line >= 0 ? `${place}:${line + 1}` : place);
      }).filter(Boolean).join(", ").slice(0, 360).toWellFormed() : undefined;
    if (content !== undefined) step.output = stepOutput(content);
    else if (rawOutput !== undefined && !step.output) step.output = stepOutput(null);
    if (!previous && this.steps.size >= 100) this.steps.delete(this.steps.keys().next().value!);
    this.steps.set(key, step);
    const state = step.state ?? "pending";
    const open = state === "pending" || state === "in_progress";
    const statusForRow = open ? turnId ? "running" : "ended" : state === "completed" ? "succeeded"
      : state === "failed" ? "failed" : "unknown";
    const summary = [open && !turnId ? "No final ACP tool status" : state === "pending" ? "Pending"
      : statusForRow === "unknown" ? "ACP tool status unavailable" : undefined, step.places]
      .filter(Boolean).join(" · ");
    this.timeline.toolRow(`tool:${key}`, limit(step.title ?? "ACP tool", 128), summary, statusForRow, step.output?.text, turnId,
      undefined, { partial: step.output?.partial ? true : undefined });
    return key;
  }
}

export class AcpText {
  private part?: { id: string; messageId?: string; role: "user" | "agent"; text: string };
  private next = 0;

  constructor(private readonly timeline: Timeline, private readonly turnId?: string) {}

  update(value: unknown) {
    const { sessionUpdate, messageId, content } = record(value);
    const { type, text } = record(content);
    const role = sessionUpdate === "user_message_chunk" ? "user" : sessionUpdate === "agent_message_chunk" ? "agent" : undefined;
    // The live user row belongs to ChatCore. An echo is neither a second row nor proof of a new turn.
    if (!role || (role === "user" && this.turnId) || type !== "text" || typeof text !== "string" || !text) return false;
    const key = typeof messageId === "string" && messageId.length <= 128 ? messageId : undefined;
    if (!this.part || this.part.role !== role || this.part.messageId !== key || (role === "user" && key === undefined)) {
      this.finish();
      this.part = { id: `acp:${this.turnId ?? "history"}:${++this.next}`, messageId: key, role, text: "" };
    }
    const joined = this.part.text + text;
    if (joined.length > TEXT_LIMIT) this.timeline.truncated = true;
    // Keep the opening shown in chat and the closing lines used by lane reports.
    this.part.text = role === "user" ? joined.slice(0, TEXT_LIMIT) : joined.length <= FULL_REPLY_LIMIT ? joined
      : joined.slice(0, TEXT_LIMIT) + OMITTED_TEXT + joined.slice(-(FULL_REPLY_LIMIT - TEXT_LIMIT - OMITTED_TEXT.length));
    if (role === "agent" && this.turnId) {
      this.timeline.reply(this.part.id, this.part.text.slice(0, TEXT_LIMIT).toWellFormed(), true, this.turnId);
    }
    return true;
  }

  finish() {
    const part = this.part;
    if (!part) return;
    this.part = undefined;
    const text = part.text.toWellFormed();
    if (part.role === "user") this.timeline.user(part.id, text);
    else this.timeline.reply(part.id, text, false, this.turnId);
  }
}
