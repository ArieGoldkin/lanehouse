import type { ChatHelpers } from "../../../../../packages/contracts/src/index.ts";
import type { ChatClock, ClaudePort } from "./port.ts";
import { helperStep, record, stepText, textContent } from "./timeline.ts";

export function helperExcerpt(value: string | undefined, max = 2000) {
  const text = value && stepText(value).toWellFormed();
  return text && text.length > max ? text.slice(0, max - 7).replace(/[\uD800-\uDBFF]$/u, "") + "… (cut)" : text || undefined;
}

export function readHelperProvider<T>(clock: ChatClock, read: () => Promise<T> | undefined) {
  const deadline = Promise.withResolvers<undefined>();
  const cancel = clock.after(10_000, () => deadline.resolve(undefined));
  return Promise.race([Promise.resolve().then(read).catch(() => undefined), deadline.promise]).finally(cancel);
}

export async function helperSteps(clock: ChatClock, port: ClaudePort, nativeId: string, id: string | undefined, cwd: string,
  detail: NonNullable<ChatHelpers["detail"]>) {
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) return;
  const messages = await readHelperProvider(clock, () => port.history.subagentMessages?.(nativeId, id, cwd));
  if (!messages) detail.version = undefined;
  if (!messages?.length) return;
  const steps: string[] = [];
  let earlier = 0, bytes = 0;
  for (const message of messages) {
    const { content } = record(message.message);
    if (message.type === "user" && !detail.resumed) detail.prompt ??= helperExcerpt(textContent(content));
    if (message.type !== "assistant" || !Array.isArray(content)) continue;
    for (const entry of content) {
      const { type, name, input } = record(entry);
      const step = type === "tool_use" && typeof name === "string" && name !== "SubagentHandback"
        ? helperExcerpt(helperStep(name, input, cwd)) : undefined;
      if (!step) continue;
      steps.push(step);
      bytes += Buffer.byteLength(JSON.stringify(step));
      while (steps.length > 40 || bytes > 27_000) {
        bytes -= Buffer.byteLength(JSON.stringify(steps.shift()));
        earlier++;
      }
    }
  }
  detail.steps = steps;
  detail.earlier = earlier;
  if (detail.state === "Finished" && !detail.resumed) detail.result ??= helperExcerpt(textContent(record(messages.findLast(({ type }) => type === "assistant")?.message).content));
}
