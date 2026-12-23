import { is } from "valibot";
import {
  ChatPermissionModeSchema, EffortLevelSchema, LabelSchema, type ChatModel, type ChatPermissionMode, type ChatSettings,
  type EffortLevel,
} from "../../../../../packages/contracts/src/index.ts";

// A Claude chat's mode for the SDK. `bypass` is Codex only and never reaches Claude.
export function sdkPermissionMode(mode: unknown): Exclude<ChatPermissionMode, "bypass"> {
  return is(ChatPermissionModeSchema, mode) && mode !== "bypass" ? mode : "default";
}

export function chatPermissionMode(settings: ChatSettings | undefined, model: ChatModel | undefined): Exclude<ChatPermissionMode, "bypass"> {
  const mode = sdkPermissionMode(settings?.mode);
  return mode === "auto" && !model?.supportsAutoMode ? "default" : mode;
}

export function readStoredChatSettings(value: unknown): ChatSettings | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const model = "model" in value && is(LabelSchema, value.model) ? value.model : undefined;
  // Any valid mode is kept as saved (a Codex chat's `bypass` too); an unknown one reads as Default.
  const mode = "mode" in value && value.mode !== undefined ? (is(ChatPermissionModeSchema, value.mode) ? value.mode : "default") : undefined;
  // An unknown level is dropped: the chat then inherits Claude Code's own effort setting.
  const effort = "effort" in value && is(EffortLevelSchema, value.effort) ? value.effort : undefined;
  if (model === undefined && mode === undefined && effort === undefined) return;
  return { model, mode, ...(effort && { effort }) };
}
