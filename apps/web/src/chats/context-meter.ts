import type { ChatView } from "@lanehouse/contracts";

const meterNumbers = new Intl.NumberFormat();

// 58k, 9.5k, 1M, 1.5M: token counts short enough for the composer.
function tokens(value: number) {
  if (value < 1_000) return String(value);
  if (value < 10_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (value < 999_500) return `${Math.round(value / 1_000)}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

// Used tokens against the model's own window. A server that reports
// no model window keeps the old text: used against the CLI's compaction window.
// `chosen`: the chat's model choice now ("default" for Claude Code's own). When the reading was taken on another one,
// the meter says the change waits for the next message: until then it shows the old model's reading.
export function contextMeter(context: NonNullable<ChatView["context"]>, chosen?: string) {
  const reading = context.window === undefined
    ? `Context ${meterNumbers.format(context.used)} / ${meterNumbers.format(context.limit)}`
    : `Context ${tokens(context.used)} / ${tokens(context.window)}`;
  return context.model !== undefined && chosen !== undefined && chosen !== context.model
    ? `${reading} · new model applies from your next message` : reading;
}

// Where Claude Code compacts, when the server knows it.
export function compactsAt({ window, compactAt }: NonNullable<ChatView["context"]>) {
  return window === undefined || compactAt === undefined ? undefined : `compacts at ${tokens(compactAt)}`;
}
