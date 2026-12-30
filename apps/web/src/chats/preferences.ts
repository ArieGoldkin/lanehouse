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

// One plain line for each mode: what the agent may do and when it asks. Claude and Codex differ in what a mode allows.
export const FULL_ACCESS_RISK = "A mistake can delete files or reach your accounts.";
const fullAccess = `Runs as you: your logins, tools and network. Does not ask first. ${FULL_ACCESS_RISK}`;
const claudeModes: Record<ChatPermissionMode, string> = {
  default: "Can read. Asks before it changes a file or runs most commands, unless your own rules or hooks allow it.",
  acceptEdits: "Changes, moves and deletes files in this folder by itself. Asks before most other commands.",
  plan: "Writes a plan and waits for your approval before it edits files. Commands it runs meanwhile can still change something.",
  auto: "Works mostly without asking you. Claude checks risky steps itself and can block them.",
  bypass: fullAccess,
};
const codexModes: Record<ChatPermissionMode, string> = {
  default: "Can read. Asks before it changes a file or goes online.",
  acceptEdits: "Changes files in this folder by itself. Asks before it works elsewhere or goes online.",
  plan: "For planning. Can read, and asks before it changes a file or goes online.",
  auto: "Changes files in this folder by itself. Codex's own review decides about anything beyond that.",
  bypass: fullAccess,
};
export function modeDescription(mode: ChatPermissionMode, codex: boolean, nativePlan = false) {
  if (codex && nativePlan && mode === "plan") return "Proposes a plan for your approval. Asks before changing files or going online.";
  return (codex ? codexModes : claudeModes)[mode];
}

export const chatModeChoices = [
  ["bypass", "Full access"], ["default", "Ask permissions"], ["acceptEdits", "Accept edits"], ["plan", "Plan"], ["auto", "Auto"],
] as const satisfies readonly (readonly [ChatPermissionMode, string])[];

export function projectChatMode(root: string): ChatPermissionMode {
  const mode = readPreference("mode." + root);
  return mode === "plan" || !is(ChatPermissionModeSchema, mode) ? "bypass" : mode;
}

export function rememberChatMode(root: string, mode: ChatPermissionMode) {
  if (mode !== "plan") writePreference("mode." + root, mode);
}
