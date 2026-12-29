import { is } from "valibot";
import {
  ChatPermissionModeSchema, EffortLevelSchema, LabelSchema, type ChatModel, type ChatPermissionMode, type ChatSettings,
  type EffortLevel,
} from "../../../../../packages/contracts/src/index.ts";
import type { ChatClock, QueryHandle } from "./port.ts";
import { record } from "./timeline.ts";

// The ordinary permission modes the SDK accepts by the same name.
export function sdkPermissionMode(mode: unknown): Exclude<ChatPermissionMode, "bypass"> {
  return is(ChatPermissionModeSchema, mode) && mode !== "bypass" ? mode : "default";
}

export function chatPermissionMode(settings: ChatSettings | undefined, model: ChatModel | undefined): ChatPermissionMode {
  if (settings?.mode === "bypass") return "bypass";
  const mode = sdkPermissionMode(settings?.mode);
  return mode === "auto" && !model?.supportsAutoMode ? "default" : mode;
}

export function readStoredChatSettings(value: unknown): ChatSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const model = "model" in value && is(LabelSchema, value.model) ? value.model : undefined;
  // Any valid mode is kept as saved (a Codex chat's `bypass` too); an unknown one reads as Default.
  const mode = "mode" in value && value.mode !== undefined ? (is(ChatPermissionModeSchema, value.mode) ? value.mode : "default") : undefined;
  // An unknown level is dropped so the chat can fall back to the provider's own setting.
  const effort = "effort" in value && is(EffortLevelSchema, value.effort) ? value.effort : undefined;
  const ultracode = "ultracode" in value && typeof value.ultracode === "boolean" ? value.ultracode : undefined;
  if (model === undefined && mode === undefined && effort === undefined && ultracode === undefined) return;
  return { model, mode, ...(effort && { effort }), ...(ultracode !== undefined && { ultracode }) };
}

export function appliedUltracode(settings: unknown) {
  const applied = record(record(settings).applied);
  return {
    available: typeof applied.ultracodeAvailable === "boolean" ? applied.ultracodeAvailable : undefined,
    enabled: typeof applied.ultracode === "boolean" ? applied.ultracode : undefined,
  };
}

export async function readUltracode(handle: QueryHandle, clock?: ChatClock) {
  const read = Promise.resolve().then(() => handle.getSettings?.()).catch(() => undefined);
  if (!clock) return appliedUltracode(await read);
  const deadline = Promise.withResolvers<undefined>();
  const cancel = clock.after(750, () => deadline.resolve(undefined));
  try {
    return appliedUltracode(await Promise.race([read, deadline.promise]));
  } finally {
    cancel();
  }
}
