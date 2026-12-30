import { shownEffort } from "./effort.ts";
import MarkdownIt from "markdown-it";
import { CHAT_PEEK_REPLY_UNITS, chatPromptCommandId, IdSchema, type ChatEntry, type ChatPermissionMode, type ChatView, type CommandAck } from "@lanehouse/contracts";
import { is } from "valibot";
import { reactive } from "vue";
import type { ClientRuntime } from "../runtime.ts";

export const MAX_DRAFT = 16_000;

export type ChatWhere = "local" | "new_worktree";

export function openConversation(runtime: ClientRuntime, projectRoot: string, title = "Claude chat", where: ChatWhere = "local",
  profile = "conversation", mode?: ChatPermissionMode, confirmedRoot?: string) {
  const workspace = confirmedRoot ? { kind: "new_project" as const, confirmedRoot }
    : where === "new_worktree" ? { kind: "new_worktree" as const } : undefined;
  return runtime.command({ op: "session.open", args: {
    projectRoot, profile, title, ...(mode && { mode }), ...(workspace && { workspace }),
  } });
}

const POLL_MS = 500;
const PENDING_SENDS = "lanehouse.pending-chat-sends";
const PENDING_ANSWERS = "lanehouse.pending-question-answers";
const DRAFT_PREFIX = "lanehouse.chats.draft.";
export const REVIEW_DRAFT_PREFIX = "lanehouse.review.draft.";
const MAX_PENDING_SENDS = 32;
// The server falls back to this length when even the newest row exceeds the view byte limit.
const TRUNCATED_PROMPT_LENGTH = 6_000;
// linkify turns a full web address into a link; not a bare name such as README.md, whose ending is also a web ending.
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true }).disable("image");
markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
for (const schema of ["ftp:", "//", "mailto:"]) markdown.linkify.add(schema, null);
// As written, but as it is sent when the host could be a lookalike or a character hides or turns the text.
markdown.normalizeLinkText = (href) => /^https?:\/\/[!-~]+$/iu.test(href.split("/", 3).join("/")) && !/[\p{C}\p{Z}]/u.test(href)
  ? href : markdown.normalizeLink(href);
const WEB_LINK = /^(https?:\/\/|mailto:)/i;
// A path on this Mac, with no scheme and no host, and maybe a line. The page cannot open it, so it shows as the link's
// name. It has a slash, so code such as `handlers[name](event)` stays as written.
const FILE_LINK = /^(?!\/\/)[^:?#/]*\/[^:?#]*(?:(?::\d+){1,2}|#L\d+(?:-L?\d+)?)?$/;
markdown.validateLink = (href) => WEB_LINK.test(href) || FILE_LINK.test(href);
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const token = tokens[index]!;
  const href = String(token.attrGet("href") ?? "");
  if (!WEB_LINK.test(href)) {
    // Links do not nest: the next close is this one's.
    tokens.slice(index).find(({ type }) => type === "link_close")!.tag = token.tag = "span";
    token.attrs = [["title", markdown.utils.lib.mdurl.decode(href)]];
    return renderer.renderToken(tokens, index, options);
  }
  // A link's text can say anything: its address is one hover away.
  token.attrSet("title", href);
  token.attrSet("rel", "noopener noreferrer");
  token.attrSet("target", "_blank");
  return renderer.renderToken(tokens, index, options);
};

export function renderMessage(text: string) { return markdown.render(text); }
// A compact text preview, with a line for each table row.
export function plainMessage(text: string) {
  if (text.length >= CHAT_PEEK_REPLY_UNITS && text.endsWith("…")) {
    text = text.replace(/\[([^\]\n]+)\]\((\S*?)(?:[ \t]+(?:"[^"\n]*"?|'[^'\n]*'?|\([^\)\n]*\)?))?…$/u, (whole, label: string, address: string) => {
      let depth = 1;
      for (const [mark] of address.matchAll(/\\.|[()]/gu)) {
        if (mark === "(") depth++;
        if (mark === ")" && --depth === 0) return whole;
      }
      return label + "…";
    }).replace(/(^|\s)\[([^\[\]\n]+)…$/u, "$1$2…")
      .replace(/(?:^|[\s<])https?:\/\/[^\s<>]*…$/iu, "…");
  }
  const words = (tokens: ReturnType<typeof markdown.parse>): string => tokens.map((token, i) => {
    if (token.children) return words(token.children);
    if (token.type === "tr_open" || token.type === "tr_close") return "\n";
    if (token.type === "th_close" || token.type === "td_close") return tokens[i + 1]?.type === "tr_close" ? "" : " · ";
    return token.type.endsWith("break") || (token.block && token.nesting === -1) ? " " : token.content;
  }).join("");
  return words(markdown.parse(text, {})).split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim()).filter(Boolean).join("\n");
}

// A finished reply over 1600 characters shows its first 1400 until opened. The rendered text is cached by this shown text.
export function longReply(entry: Pick<ChatEntry, "text" | "streaming">) { return !entry.streaming && entry.text.length > 1600; }
export function shownText(entry: Pick<ChatEntry, "text" | "streaming">, expanded: boolean) {
  if (!longReply(entry) || expanded) return entry.text;
  // Never half of a web address: that would be a link to another place.
  return entry.text.slice(0, 1400).replace(/https?:\/\/[^\s"<>\u3000-\u303f\uff00-\uffef]*$/iu, "") + "…";
}

// One streamed chunk changes one entry, so the HTML of every other entry is kept by id and its shown text.
export function createMarkdownCache(render = renderMessage) {
  const cache = new Map<string, { text: string; html: string }>();
  return {
    html(id: string, text: string) {
      const hit = cache.get(id);
      if (hit?.text === text) return hit.html;
      const html = render(text);
      cache.set(id, { text, html });
      return html;
    },
    // Drops ids that are no longer shown.
    keep(ids: ReadonlySet<string>) { for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id); },
    get size() { return cache.size; },
  };
}

export type ThreadRow =
  | { id: string; kind: "entry"; entry: ChatEntry }
  | { id: string; kind: "work"; turnId?: string; entries: ChatEntry[] };

export function threadRows(entries: readonly ChatEntry[]): ThreadRow[] {
  const rows: ThreadRow[] = [];
  for (const entry of entries) {
    const previous = rows.at(-1);
    if (entry.role !== "tool" || entry.question || entry.approval) rows.push({ id: entry.id, kind: "entry", entry });
    else if (previous?.kind === "work" && previous.turnId === entry.turnId) previous.entries.push(entry);
    else rows.push({ id: entry.id, kind: "work", turnId: entry.turnId, entries: [entry] });
  }
  return rows;
}

// How long a finished group of steps took: from its first step to what the agent did next, or to its last step when
// the user's next message follows. Undefined when the times are not known.
export function workedFor(steps: readonly ChatEntry[], next?: ChatEntry) {
  const end = next && next.role !== "user" && next.role !== "session_boundary" ? next.at : steps.at(-1)?.at;
  const seconds = Math.round((Date.parse(end ?? "") - Date.parse(steps[0]?.at ?? "")) / 1_000);
  if (!(seconds > 0)) return;
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const workActions = [
  ["run", "ran", "command", "commands"],
  ["edit", "edited", "file", "files"],
  ["read", "read", "file", "files"],
  ["search", "searched", "time", "times"],
  ["web", "read", "page", "pages"],
] as const;

export function workActionsLabel(steps: readonly ChatEntry[]) {
  const completed = steps.filter(({ tool }) => tool?.status === "succeeded" || workOutcome(tool) === "failed");
  const words = workActions.flatMap(([action, verb, one, many]) => {
    const count = completed.reduce((total, { tool }) =>
      total + (tool?.action === action ? (action === "edit" ? tool.fileCount ?? 1 : 1) : 0), 0);
    return count ? [verb + " " + count + " " + (count === 1 ? one : many)] : [];
  }).join(", ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function workOutcome(tool: ChatEntry["tool"]) {
  switch (tool?.failure?.kind) {
    case "hook": case "lanehouse": case "denied": case "refused": return "refused";
    case "stopped": return "stopped";
    case "exit": case "failed": return "failed";
    default: return tool?.status === "failed" ? "failed" : undefined;
  }
}

export function workOutcomesLabel(steps: readonly ChatEntry[]) {
  return (["failed", "refused"] as const).flatMap((outcome) => {
    const count = steps.filter(({ tool }) => workOutcome(tool) === outcome).length;
    return count ? [count + " " + outcome] : [];
  }).join(", ");
}

export type Draft = {
  text: string;
  receiptOnly?: true;
  questionRequestId?: string;
  turnId?: string;
  feedback?: "sending" | "sent" | "failed" | "stopped" | "unconfirmed";
  rejection?: "CAPACITY" | "SIGN_IN_REQUIRED" | "STALE_FRESH_INTENT";
  rejectionDetail?: string;
  awaiting?: PendingSend;
  composing?: boolean;
  deferredRestore?: string;
  confirmedRestore?: PendingSend;
  // The exact text of what this page queued, by queue item ID: the view has only the start of it, without line breaks.
  queued?: Map<string, string>;
  // What went wrong with the queue. It belongs to the chat, so it is still there after a switch.
  queueError?: string;
  // The message on its way to the queue, still in the box, and an Edit on its way back. Only one at a time: text that came
  // into the box between them would be sent twice. On the draft, so a chat that is left and opened again still waits.
  // `applied`: the server has it, and a composition is still open in the box.
  queueing?: { text: string; applied?: true };
  queueEditing?: boolean;
};

const answerDeliveries = new WeakMap<Draft, Draft>();
export function answerDeliveryFor(draft: Draft) {
  const delivery = answerDeliveries.get(draft) ?? reactive<Draft>({ text: "", receiptOnly: true });
  answerDeliveries.set(draft, delivery);
  return delivery;
}

type PendingSend = {
  id: string; text: string; restoredPrevious?: string; restoredOffset?: number; restoreCleared?: true; stopRequested?: boolean;
  turnId?: string; turnObserved?: boolean;
  receiptCheck?: "needed" | "checking" | "queued";
};

export type DraftEdit = { start: number; end: number; inputType?: string };

try {
  // A new tab can start with a copy of its opener's session storage.
  const opener = window.opener;
  if (opener) window.opener = null;
  const navigation = window.performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (opener || (navigation && navigation.type !== "reload")) {
    window.sessionStorage.removeItem(PENDING_SENDS);
    window.sessionStorage.removeItem(PENDING_ANSWERS);
    for (const id of storedDraftAgents()) storeDraftText(id, "");
    for (const key of Object.keys(window.sessionStorage)) if (key.startsWith(REVIEW_DRAFT_PREFIX)) window.sessionStorage.removeItem(key);
  }
} catch {
  // A fresh or blocked store has no recoverable sends.
}

export function storedDraftAgents() {
  try { return Object.keys(window.sessionStorage).filter((key) => key.startsWith(DRAFT_PREFIX)).map((key) => key.slice(DRAFT_PREFIX.length)); }
  catch { return []; }
}

export function loadDraftText(agentId: string) {
  try { return window.sessionStorage.getItem(DRAFT_PREFIX + agentId) ?? ""; }
  catch { return ""; }
}

export function storeDraftText(agentId: string, text: string) {
  try {
    if (text) window.sessionStorage.setItem(DRAFT_PREFIX + agentId, text);
    else window.sessionStorage.removeItem(DRAFT_PREFIX + agentId);
    return true;
  } catch { return false; } // Drafts remain usable in the current tab.
}

function pendingSendKey(draft: Draft) {
  return draft.receiptOnly ? PENDING_ANSWERS : PENDING_SENDS;
}

function pendingSendIds(draft: Draft): Set<string> {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(pendingSendKey(draft)) ?? "[]");
    if (Array.isArray(value)) return new Set(value.slice(-MAX_PENDING_SENDS).filter((id) => is(IdSchema, id)));
  } catch {
    // If storage is blocked, an in-memory send still works.
  }
  return new Set();
}

function savePendingSendIds(draft: Draft, ids: Set<string>) {
  try {
    if (ids.size) window.sessionStorage.setItem(pendingSendKey(draft), JSON.stringify([...ids].slice(-MAX_PENDING_SENDS)));
    else window.sessionStorage.removeItem(pendingSendKey(draft));
  } catch {
    // Only recovery after a reload depends on storage.
  }
}

function forgetPendingSend(draft: Draft, id: string) {
  const ids = pendingSendIds(draft);
  if (ids.delete(id)) savePendingSendIds(draft, ids);
}

export function pendingChatPrompt(view: ChatView) {
  if (view.turn?.outcome !== "running") return;
  return view.entries.find(({ role, streaming, turnId }) =>
    role === "user" && streaming && turnId === view.turn?.id);
}

export function observeDraft(runtime: ClientRuntime, draft: Draft, view: ChatView) {
  const pending = draft.awaiting;
  if (pending) {
    const prompt = view.entries.find(({ id, role }) => role === "user" && chatPromptCommandId(id) === pending.id);
    if (prompt?.turnId) pending.turnId = prompt.turnId;
    if (view.turn && view.turn.id === pending.turnId) pending.turnObserved = true;
    if (prompt && !prompt.streaming) confirm(draft);
    else if (view.state !== "loading" && view.turn?.outcome !== "running") checkReceipt(runtime, draft, pending);
    return;
  }
  const ids = pendingSendIds(draft);
  if (!ids.size) return;
  const size = ids.size;
  for (const entry of view.entries) {
    if (entry.role === "user" && !entry.streaming) ids.delete(chatPromptCommandId(entry.id));
  }
  if (ids.size !== size) savePendingSendIds(draft, ids);
  if (draft.feedback) return;
  // A new page can recover a send only when this tab started it.
  const prompt = pendingChatPrompt(view);
  if (!prompt || (view.truncated && prompt.text.length === TRUNCATED_PROMPT_LENGTH)) return;
  const id = chatPromptCommandId(prompt.id);
  if (ids.has(id)) void trackSend(runtime, draft, { id, text: draft.receiptOnly ? "" : prompt.text }, readSendReceipt(runtime, id));
}

export function sendMessage(runtime: ClientRuntime, draft: Draft, view: ChatView, retry = false, onBusy?: (text: string) => void) {
  const restored = unconfirmedRestore(draft);
  if (retry !== Boolean(restored)) return;
  const text = restored?.text ?? draft.text;
  if (!text.trim() || text.length > MAX_DRAFT || draft.feedback === "sending") return;
  const { id, receipt } = runtime.sendChat({
    text, sessionId: view.sessionId, agentId: view.agentId, generation: view.generation, freshIntentId: view.freshIntentId,
    approvals: true,
    // The effort the menu shows for this view; the server sends the prompt at exactly this level or refuses it.
    effort: shownEffort(view.settings, view.selectedModel, view.availableModels),
  });
  draft.text = restored ? removeRestoredText(draft.text, restored) : "";
  trackChatSend(runtime, draft, id, receipt, text, onBusy);
}

export function trackChatSend(runtime: ClientRuntime, draft: Draft, id: string, receipt: Promise<CommandAck>, text = "", onBusy?: (text: string) => void) {
  if (draft.awaiting) forgetPendingSend(draft, draft.awaiting.id);
  savePendingSendIds(draft, pendingSendIds(draft).add(id));
  void trackSend(runtime, draft, { id, text }, receipt, onBusy);
}

async function trackSend(runtime: ClientRuntime, draft: Draft, pending: PendingSend, receipt: Promise<CommandAck>, onBusy?: (text: string) => void) {
  const { id, text } = pending;
  draft.awaiting = pending;
  draft.feedback = "sending";
  draft.rejection = undefined;
  draft.rejectionDetail = undefined;
  try {
    const outcome = await settle(runtime, await receipt, id, draft);
    if (draft.awaiting?.id !== id) return;
    recordReceipt(draft, draft.awaiting, outcome);
    if (text && outcome.status !== "applied") restoreText(draft, text);
    if (outcome.status === "rejected" && outcome.code === "SESSION_BUSY" && !outcome.detail) onBusy?.(text);
  } catch {
    if (draft.awaiting?.id !== id) return;
    // The server may still be running the send after a disconnect.
    draft.feedback = "unconfirmed";
    draft.awaiting.receiptCheck = "needed";
    if (text) restoreText(draft, text);
    checkReceipt(runtime, draft, draft.awaiting);
  }
}

function recordReceipt(draft: Draft, pending: PendingSend, receipt: CommandAck) {
  if (draft.receiptOnly) draft.turnId = receipt.result?.turnId;
  if (receipt.status === "applied") return confirm(draft);
  forgetPendingSend(draft, pending.id);
  if (receipt.status !== "rejected" || receipt.code === "COMMAND_NOT_FOUND") {
    draft.feedback = "unconfirmed";
    return;
  }
  draft.feedback = receipt.code === "UNAVAILABLE" && pending.stopRequested && pending.text ? "stopped" : "failed";
  if (receipt.code === "CAPACITY" || receipt.code === "SIGN_IN_REQUIRED" || receipt.code === "STALE_FRESH_INTENT") {
    draft.rejection = receipt.code;
    if (receipt.code === "CAPACITY") draft.rejectionDetail = receipt.detail;
  }
  if ((receipt.code === "SESSION_BUSY" || receipt.code === "INVALID_COMMAND") && receipt.detail) draft.rejectionDetail = receipt.detail;
  draft.awaiting = undefined;
}

function checkReceipt(runtime: ClientRuntime, draft: Draft, pending: PendingSend) {
  if (!pending.receiptCheck || runtime.state.connection !== "live") return;
  if (pending.receiptCheck === "needed") {
    pending.receiptCheck = "checking";
    void recoverReceipt(runtime, draft, pending);
  } else pending.receiptCheck = "queued";
}

async function recoverReceipt(runtime: ClientRuntime, draft: Draft, pending: PendingSend) {
  try {
    const receipt = await readSendReceipt(runtime, pending.id);
    if (draft.awaiting?.id !== pending.id || receipt.status === "accepted") return;
    pending.receiptCheck = undefined;
    recordReceipt(draft, pending, receipt);
  } catch {
    // A later ready view can retry the bounded status request.
  } finally {
    if (pending.receiptCheck && draft.awaiting?.id === pending.id) {
      const queued = pending.receiptCheck === "queued";
      pending.receiptCheck = "needed";
      if (queued) checkReceipt(runtime, draft, pending);
    }
  }
}

function appendDraft(current: string, restored: string) {
  return current ? current + "\n\n" + restored : restored;
}

export function unconfirmedRestore(draft: Draft) {
  const pending = draft.awaiting;
  if (draft.feedback !== "unconfirmed" || !pending?.text) return;
  if (draft.text.trim() === pending.text.trim() ||
      (pending.restoredPrevious !== undefined && draft.text === appendDraft(pending.restoredPrevious, pending.text))) {
    return pending;
  }
}

function removeRestoredText(current: string, pending: PendingSend) {
  const { text, restoredPrevious: previous, restoredOffset: start } = pending;
  if (previous === undefined) return current;
  if (current === appendDraft(previous, text)) return previous;
  if (start === undefined || current.slice(start, start + text.length) !== text) return current;
  const separator = previous && start >= 2 && current.slice(start - 2, start) === "\n\n" ? 2 : 0;
  return current.slice(0, start - separator) + current.slice(start + text.length);
}

function removeConfirmed(draft: Draft, current: string, pending: PendingSend) {
  const queued = draft.queueing?.text === current ? draft.queueing : undefined;
  draft.text = removeRestoredText(current, pending);
  // What is left is on its way to the queue as well.
  if (queued) queued.text = draft.text;
}

export function draftTextForStorage(draft: Draft) {
  const pending = draft.confirmedRestore ?? draft.awaiting;
  // Text that waits for a composition to end is in no other place.
  if (!pending && draft.deferredRestore) return appendDraft(draft.text, draft.deferredRestore);
  if (pending?.restoredPrevious === undefined) return draft.text;
  const unsent = removeRestoredText(draft.text, pending);
  // An edit can make the restored segment impossible to distinguish from new text. After the box was empty all of it is new.
  return unsent === draft.text && pending.restoredOffset === undefined && !pending.restoreCleared ? "" : unsent;
}

export function trackRestoredEdit(draft: Draft, before: string, current: string, edit?: DraftEdit) {
  const pending = draft.confirmedRestore ?? draft.awaiting;
  const start = pending?.restoredOffset;
  if (pending && !current) pending.restoreCleared = true;
  if (!pending || start === undefined) return;
  const end = start + pending.text.length;
  const delta = current.length - before.length;
  if (edit) {
    let { start: from, end: to } = edit;
    if (delta < 0 && from === to) {
      if (edit.inputType?.endsWith("Backward")) from += delta;
      if (edit.inputType?.endsWith("Forward")) to -= delta;
    }
    if (from >= 0 && to <= before.length && to + delta >= from &&
        current.startsWith(before.slice(0, from)) && current.endsWith(before.slice(to))) {
      if (to <= start) pending.restoredOffset = start + delta;
      else if (from < end) pending.restoredOffset = undefined;
      return;
    }
  }

  // Determine the edited range without matching the same text elsewhere in the draft.
  const sharedLimit = Math.min(before.length, current.length);
  let prefix = 0;
  while (prefix < sharedLimit && before[prefix] === current[prefix]) prefix++;
  if (prefix >= end) {
    if (delta !== 0 && current.endsWith(before.slice(start))) pending.restoredOffset = undefined;
    return;
  }

  let beforeEnd = before.length;
  let currentEnd = current.length;
  while (beforeEnd > prefix && currentEnd > prefix && before[beforeEnd - 1] === current[currentEnd - 1]) {
    beforeEnd--;
    currentEnd--;
  }
  pending.restoredOffset = beforeEnd <= start ? start + currentEnd - beforeEnd : undefined;
}

function restoreText(draft: Draft, text: string) {
  if (draft.composing) {
    draft.deferredRestore = appendDraft(draft.deferredRestore ?? "", text);
    return;
  }
  const previous = draft.text;
  draft.text = appendDraft(previous, text);
  if (draft.feedback === "unconfirmed" && draft.awaiting) {
    draft.awaiting.restoredPrevious = previous;
    draft.awaiting.restoredOffset = previous ? previous.length + 2 : 0;
    // Only a box emptied after this makes what it holds new.
    draft.awaiting.restoreCleared = undefined;
  }
}

// A queued message the user took back to edit goes before what is typed. A composition that began while it was on its way
// has to end first.
export function takeBackText(draft: Draft, text: string) {
  if (draft.composing) draft.deferredRestore = text;
  else draft.text = draft.text ? appendDraft(text, draft.text) : text;
}

// Why Edit on a queued message has to wait. The message is safe on the server, so nothing here follows moving text.
export function editWait(draft: Draft) {
  if (draft.composing) return "Edit waits until you finish the word you are typing.";
  if (draft.queueing || draft.queueEditing || draft.feedback === "sending") return "Edit waits until your other message has arrived.";
  if (draft.awaiting) return "Edit waits: your last message is unconfirmed. When no reply is running, send it again or send another one. You can also remove this one.";
}

// The server has the message. Text typed since stays in the box.
export function messageQueued(draft: Draft) {
  const queued = draft.queueing;
  if (!queued) return;
  if (draft.text === queued.text) draft.text = "";
  // The box still shows the message until the composition ends.
  if (draft.composing) queued.applied = true;
  else draft.queueing = undefined;
}

export function finishComposition(draft: Draft, composed = draft.text, edit?: DraftEdit) {
  draft.composing = false;
  if (draft.queueing?.applied) {
    if (composed === draft.queueing.text) composed = draft.text = "";
    draft.queueing = undefined;
  }
  if (composed !== draft.text) trackRestoredEdit(draft, draft.text, composed, edit);
  const confirmed = draft.confirmedRestore;
  draft.confirmedRestore = undefined;
  if (confirmed) removeConfirmed(draft, composed, confirmed);
  const text = draft.deferredRestore;
  draft.deferredRestore = undefined;
  if (text === undefined) return;
  draft.text = composed;
  restoreText(draft, text);
}

async function readSendReceipt(runtime: ClientRuntime, id: string) {
  const receipt = await runtime.commandStatus(id);
  if (receipt.code === "NOT_READY") throw new Error("The server could not look up this send yet.");
  return receipt;
}

async function settle(runtime: ClientRuntime, receipt: CommandAck, id: string, draft: Draft) {
  // An accepted send is still owned by the server, which knows when startup or the stream has failed.
  while (receipt.status === "accepted" && draft.awaiting?.id === id) {
    if (receipt.result?.turnId) draft.awaiting.turnId = receipt.result.turnId;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (draft.awaiting?.id !== id) break;
    receipt = await readSendReceipt(runtime, id);
  }
  return receipt;
}

function confirm(draft: Draft) {
  // A late echo can establish delivery after we already restored the text.
  const pending = draft.awaiting;
  if (pending) forgetPendingSend(draft, pending.id);
  if (draft.feedback === "unconfirmed" && pending) {
    if (pending.restoredPrevious !== undefined) {
      if (draft.composing) draft.confirmedRestore = pending;
      else removeConfirmed(draft, draft.text, pending);
    }
    if (draft.deferredRestore === pending.text) draft.deferredRestore = undefined;
  }
  draft.feedback = "sent";
  draft.awaiting = undefined;
}
