import { ChatPermissionModeSchema, type ChatPermissionMode } from "@lanehouse/contracts";
import { is } from "valibot";

export function readPreference(name: string) {
  try { return window.localStorage.getItem("lanehouse.chats." + name); }
  catch { return null; }
}

export function writePreference(name: string, value: string) {
  try { window.localStorage.setItem("lanehouse.chats." + name, value); }
  catch { /* The preference still applies in the current view. */ }
}

export function removePreference(name: string) {
  try { window.localStorage.removeItem("lanehouse.chats." + name); }
  catch { /* The preference still applies in the current view. */ }
}

export function storedWidth(name: string, fallback: number) {
  const saved = Number(readPreference(name));
  return saved > 0 ? saved : fallback;
}

export const FULL_ACCESS_DESCRIPTION = "Runs as you: your logins, tools and network. Does not ask first.";
export const chatModeChoices = [
  ["bypass", "Full access"], ["default", "Ask permissions"], ["acceptEdits", "Accept edits"], ["plan", "Plan"], ["auto", "Auto"],
] as const satisfies readonly (readonly [ChatPermissionMode, string])[];

export function projectChatMode(root: string, codex = false): ChatPermissionMode {
  const mode = readPreference("mode." + root);
  if (mode === "plan" || !is(ChatPermissionModeSchema, mode)) return "bypass";
  return codex && mode === "acceptEdits" ? "default" : mode;
}

export function rememberChatMode(root: string, mode: ChatPermissionMode) {
  if (mode !== "plan") writePreference("mode." + root, mode);
}
