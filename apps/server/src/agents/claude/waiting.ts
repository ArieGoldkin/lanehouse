import { CHAT_MAX_EPOCH_MS, type ChatCompaction, type ChatRetry, type ChatUsageLimit } from "../../../../../packages/contracts/src/index.ts";
import { record } from "./timeline.ts";

const MAX_RETRY_DELAY_MS = 86_400_000;
const usageKinds = {
  five_hour: "five_hour", seven_day: "seven_day", seven_day_opus: "seven_day_opus", seven_day_sonnet: "seven_day_sonnet",
  seven_day_overage_included: "seven_day_overage_included", overage: "overage",
} as const;

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

// Normalize epoch seconds or milliseconds from the provider.
export function usageResetMs(value: unknown) {
  if (!whole(value, 946684800, CHAT_MAX_EPOCH_MS)) return;
  const ms = value < 100_000_000_000 ? value * 1000 : value;
  if (ms <= CHAT_MAX_EPOCH_MS) return ms;
}

function retryReason(frame: Record<string, unknown>): ChatRetry["reason"] {
  if (frame.no_response && typeof frame.no_response === "object") return "no_response";
  if (frame.error === "overloaded" || frame.error_status === 529) return "overloaded";
  if (frame.error === "rate_limit" || frame.error_status === 429) return "rate_limited";
  if (frame.error_status === null) return "connection";
  if (frame.error === "server_error" || whole(frame.error_status, 500, 599)) return "server_error";
  return "temporary";
}

export function claudeRetry(frame: Record<string, unknown>, turnId: string, now: number, previous?: ChatRetry): ChatRetry {
  const { attempt, max_retries: maxAttempts, retry_delay_ms: delay } = frame;
  const counts = whole(attempt, 1, 10_000) && whole(maxAttempts, attempt, 10_000) ? { attempt, maxAttempts } : undefined;
  const sameTry = previous && counts && previous.attempt === counts.attempt && previous.maxAttempts === counts.maxAttempts;
  const retryAtMs = whole(delay, 0, MAX_RETRY_DELAY_MS) && whole(now + delay, 0, CHAT_MAX_EPOCH_MS) ? now + delay : undefined;
  return {
    turnId, key: sameTry ? previous.key : crypto.randomUUID(), reason: retryReason(frame),
    retryAtMs: sameTry ? previous.retryAtMs ?? retryAtMs : retryAtMs, ...counts,
  };
}

// undefined leaves the current state alone. null means the provider allows use again.
export function claudeUsageLimit(value: unknown): ChatUsageLimit | null | undefined {
  const info = record(value);
  if (info.status === "allowed" || info.status === "allowed_warning") return null;
  if (info.status !== "rejected") return;
  if (info.isUsingOverage === true || info.overageInUse === true) {
    if (info.overageStatus === "allowed" || info.overageStatus === "allowed_warning") return null;
    if (info.overageStatus === "rejected") return { kind: "overage", resetsAtMs: usageResetMs(info.overageResetsAt) };
  }
  const type = info.rateLimitType;
  const kind = typeof type === "string" && Object.hasOwn(usageKinds, type) ? usageKinds[type as keyof typeof usageKinds] : "usage";
  return { kind, resetsAtMs: usageResetMs(info.resetsAt) };
}

export function compactionCounts(before: unknown, after: unknown): ChatCompaction {
  return {
    ...(whole(before, 0, Number.MAX_SAFE_INTEGER) && { beforeTokens: before }),
    ...(whole(after, 0, Number.MAX_SAFE_INTEGER) && { afterTokens: after }),
  };
}

export function isRetryProgress(frame: Record<string, unknown>) {
  if (frame.type === "assistant") {
    const content = record(frame.message).content;
    return !frame.error && Array.isArray(content) && content.map(record).some(({ type, text }) =>
      type === "tool_use" || type === "text" && typeof text === "string" && !!text.trim());
  }
  const event = record(frame.event);
  const delta = record(event.delta);
  return frame.type === "stream_event" && (event.type === "message_start" ||
    event.type === "content_block_start" && record(event.content_block).type === "tool_use" ||
    event.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0);
}
