import { activityStatus, type Chat, type ChatProject } from "./model.ts";

export type ChatActionId = "open-beside" | "mark-unread" | "make-lead" | "clear-lead" | "open-terminal" | "close";
export type ChatAction = { id: ChatActionId; label: string; disabledReason?: string };
export type ChatActionMenu = (chat: Chat) => readonly ChatAction[];
export const FRESH_TERMINAL_REASON = "Cancel the fresh session to open Terminal";
// The server refuses session.close while a turn holds the chat or a terminal runs in it (SESSION_BUSY).
export const CLOSE_TERMINAL_REASON = "Return the chat from Terminal first";
export const CLOSE_REPLY_REASON = "Stop the reply to close";
export const CLOSE_REQUEST_REASON = "Answer or decline its request first";
// Closing would drop the queued messages, which the server keeps only while the chat is open.
export const CLOSE_QUEUE_REASON = "Resume or remove the queued messages first";

// `beside`: another chat is open and this one is not shown, so it can open next to it.
// `queued`: the shown chat's view holds queued messages. For other chats only a paused queue is known; else the server's
// SESSION_BUSY is the check.
type ActionAvailability = { available: boolean; freshSessionArmed?: boolean; queued?: boolean; beside?: boolean };

export function buildChatActionMenu(
  project: ChatProject, chat: Chat, { available, freshSessionArmed, queued, beside }: ActionAvailability,
): ChatAction[] {
  if (chat.projectId !== project.id || chat.closedAt) return [];
  const unavailable = available ? undefined : "Wait for the connection.";
  const reading: ChatAction[] = [
    ...(beside ? [{ id: "open-beside" as const, label: "Open beside" }] : []),
    ...(chat.latestReply?.seen ? [{ id: "mark-unread" as const, label: "Mark unread", disabledReason: unavailable }] : []),
  ];
  // A terminal Codex lane from an earlier Lanehouse: its room is its terminal, so it offers Close… alone. Close
  // stops Codex first, as `lane close` does, so neither its running terminal nor its turn blocks it.
  // The same for a plain terminal.
  const protocol = conversationAgent(chat);
  if (closesWithTerminal(chat) || !protocol) return [...reading, { id: "close", label: "Close…", disabledReason: unavailable }];

  const isLead = project.lead?.sessionId === chat.id;
  // A Codex chat has the same menu without Make project lead, as a Codex chat cannot lead yet.
  const lead: ChatAction[] = protocol.profile === "codex-chat" ? [] : [isLead
    ? { id: "clear-lead", label: "Stop being lead", disabledReason: unavailable }
    // Open lanes do not block a new lead, who takes them over (the server allows it).
    : { id: "make-lead", label: "Make project lead", disabledReason: unavailable }];
  return [
    ...reading,
    ...lead,
    { id: "open-terminal", label: "Open terminal",
      disabledReason: freshSessionArmed ? FRESH_TERMINAL_REASON : unavailable },
    { id: "close", label: "Close…", disabledReason: unavailable ?? closeBlocked(chat) ?? (queued || chat.queuePaused ? CLOSE_QUEUE_REASON : undefined) },
  ];
}

function conversationAgent(chat: Chat) {
  return chat.agents.find(({ mode, profile }) => mode === "protocol" && (profile === "conversation" || profile === "codex-chat"));
}

// The chat is its terminal: a plain shell, or a terminal Codex lane. Close stops that terminal first.
export function closesWithTerminal(chat: Chat) {
  return chat.lane?.provider === "terminal" || !conversationAgent(chat);
}

function closeBlocked(chat: Chat) {
  // Any terminal not yet exited counts on the server, a stopping one too.
  if (chat.terminals.some(({ lifecycle }) => lifecycle !== "exited")) return CLOSE_TERMINAL_REASON;
  const { group } = activityStatus(chat);
  if (group === "needs") return CLOSE_REQUEST_REASON;
  if (group !== "idle") return CLOSE_REPLY_REASON;
}

// A lane's row, in the sidebar or the Lanes view, does not offer Make project lead; the lane's own chat menu
// still does.
export function laneRowActions(actions: ChatActionMenu, chat: Chat): ChatAction[] {
  return actions(chat).filter(({ id }) => id !== "make-lead");
}
