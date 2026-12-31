import * as v from "valibot";
import { ChatWatchFields } from "./chat.ts";
import { CursorNumberSchema } from "./domain.ts";

export const CHAT_COMMAND_PAGE_BYTES = 48 * 1024;
export const CHAT_COMMAND_ROWS = 512;
export const CHAT_COMMAND_NAME_BYTES = 128;
export const CHAT_COMMAND_DESCRIPTION_BYTES = 160;
export const CHAT_COMMAND_HINT_BYTES = 96;
export const COMMAND_NAME = /^[\w:-]+$/u;
const controls = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const encoder = new TextEncoder();

function boundedLine(bytes: number) {
  return v.pipe(v.string(), v.minLength(1), v.maxLength(bytes),
    v.check((value) => !controls.test(value) && encoder.encode(value).length <= bytes));
}

export const ChatCommandRowSchema = v.strictObject({
  name: v.pipe(v.string(), v.maxLength(CHAT_COMMAND_NAME_BYTES), v.regex(COMMAND_NAME)),
  description: v.optional(boundedLine(CHAT_COMMAND_DESCRIPTION_BYTES)),
  argumentHint: v.optional(boundedLine(CHAT_COMMAND_HINT_BYTES)),
});

export const ChatCommandPageSchema = v.strictObject({
  type: v.literal("chat.commands"),
  ...ChatWatchFields,
  revision: CursorNumberSchema,
  page: v.pipe(CursorNumberSchema, v.maxValue(CHAT_COMMAND_ROWS - 1)),
  last: v.boolean(),
  state: v.picklist(["loading", "ready", "failed"]),
  overflow: v.boolean(),
  source: v.optional(v.picklist(["live", "saved", "user"])),
  restartRequired: v.optional(v.literal(true)),
  rows: v.pipe(v.array(ChatCommandRowSchema), v.maxLength(CHAT_COMMAND_ROWS)),
});

export type ChatCommandRow = v.InferOutput<typeof ChatCommandRowSchema>;
export type ChatCommandPage = v.InferOutput<typeof ChatCommandPageSchema>;
export type ChatCommandCatalog = Pick<ChatCommandPage, "rows" | "state" | "overflow" | "source" | "restartRequired">;

const terminalCommands = new Set([
  "resume", "continue", "branch", "fork", "rewind", "checkpoint", "undo", "exit", "quit",
  "plugin", "permissions", "allowed-tools", "status", "tasks", "bashes", "theme", "hooks",
  "release-notes", "btw", "tui", "teleport", "tp", "background", "bg", "remote-control", "rc",
  "desktop", "app", "restart", "update", "login", "logout", "terminal-setup", "copy", "export",
  "keybindings", "memory", "diff", "ide", "plan", "sandbox",
]);
const managementCommands = new Set(["mcp", "config", "effort", "output-style", "rename", "agents"]);

export function slashCommandTreatment(text: string) {
  const match = /^\/([\w:-]+)(?:\s|$)/u.exec(text.trimStart());
  if (!match) return;
  const name = match[1]!;
  if (name === "clear" || name === "reset" || name === "new") return "reset";
  if (name === "help") return "help";
  if (terminalCommands.has(name) || (managementCommands.has(name) && text.trimStart().slice(match[0].length).trim())) {
    return "terminal";
  }
}
