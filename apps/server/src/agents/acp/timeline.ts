import type { Timeline } from "../claude/timeline.ts";

const TEXT_LIMIT = 16_000;
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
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
    if (!this.part || this.part.role !== role || this.part.messageId !== key) {
      this.finish();
      this.part = { id: `acp:${this.turnId ?? "history"}:${++this.next}`, messageId: key, role, text: "" };
    }
    const remaining = TEXT_LIMIT - this.part.text.length;
    if (text.length > remaining) this.timeline.truncated = true;
    this.part.text += text.slice(0, remaining);
    if (role === "agent" && this.turnId) this.timeline.reply(this.part.id, this.part.text.toWellFormed(), true, this.turnId);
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
