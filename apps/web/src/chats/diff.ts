import type { ChangedFile, ReviewResult, ReviewViewMode } from "@lanehouse/contracts";
import { ref } from "vue";
import { MAX_DRAFT, REVIEW_DRAFT_PREFIX, type Draft } from "./conversation.ts";

export type ReviewLine = { kind: "hunk" | "context" | "added" | "deleted" | "notice"; text: string; old?: number; line?: number };
export type ReviewAnchor = { view: ReviewViewMode; path: string; pathKey: string; patchHash: string; side: "old" | "new"; number: number; quote: string };
export type ReviewComment = ReviewAnchor & { text: string };
export type ReviewFile = { state: "ready"; hash: string; rows: ReviewLine[]; modeChanged?: true; previousPath?: string } |
  { state: "binary"; previousPath?: string } | { state: "protected" | "too_large" | "stale" | "unavailable" };

type ReviewDraft = { comments: ReviewComment[]; editor?: ReviewComment };
const draftChanges = ref(0);
export function reviewDraftKey(chatId: string, worktreeId: string) {
  return REVIEW_DRAFT_PREFIX + chatId + "." + worktreeId;
}
export function readReviewDraft(key: string): ReviewDraft {
  // Session storage doesn't notify the same tab when Review saves or clears comments.
  void draftChanges.value;
  try {
    const { comments, editor } = JSON.parse(window.sessionStorage.getItem(key) ?? "{}") as Partial<ReviewDraft>;
    return { comments: Array.isArray(comments) ? comments : [], editor };
  } catch {
    return { comments: [] };
  }
}
export function storeReviewDraft(key: string, draft: ReviewDraft) {
  try {
    if (draft.comments.length || draft.editor) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
    draftChanges.value++;
  } catch { /* Keep the draft in the current pane if storage is unavailable. */ }
}

export async function readReviewFile(readPage: (offset: number) => Promise<ReviewResult | undefined>): Promise<ReviewFile> {
  const lines: string[] = [];
  let hash: string | undefined;
  for (let offset = 0;;) {
    const result = await readPage(offset);
    if (!result || result.state === "list" || result.state === "gone") return { state: "unavailable" };
    if (result.state !== "patch") {
      if (hash) return { state: "stale" };
      return result.state === "binary" ? result : { state: result.state };
    }
    if (hash && hash !== result.hash) return { state: "stale" };
    hash = result.hash;
    lines.push(...result.lines);
    if (result.next === undefined) return { state: "ready", hash, rows: parsePatch(lines),
      ...(result.previousPath && { previousPath: result.previousPath }),
      ...(lines.some((line) => /^old mode [0-7]{6}$/u.test(line)) && { modeChanged: true }) };
    if (result.next <= offset) return { state: "unavailable" };
    offset = result.next;
  }
}

/** Interpret Git's numbered hunks. Metadata and the no-newline annotation are not commentable lines. */
export function parsePatch(lines: readonly string[]): ReviewLine[] {
  const rows: ReviewLine[] = [];
  let old = 0, line = 0, inHunk = false;
  for (const text of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (hunk) {
      old = Number(hunk[1]);
      line = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text });
    } else if (inHunk) {
      const content = text.slice(1);
      if (text[0] === " ") rows.push({ kind: "context", text: content, old: old++, line: line++ });
      if (text[0] === "+") rows.push({ kind: "added", text: content, line: line++ });
      if (text[0] === "-") rows.push({ kind: "deleted", text: content, old: old++ });
      if (text === "\\ No newline at end of file") rows.push({ kind: "notice", text });
      if (text.startsWith("diff --git ")) inHunk = false;
    }
  }
  return rows;
}

export function sameReviewLine(anchor: ReviewAnchor, line: ReviewLine, hash?: string) {
  return !!hash && anchor.patchHash === hash && (anchor.side === "old" ? line.old : line.line) === anchor.number && line.text === anchor.quote;
}

export function reviewCaption(file: ChangedFile & { protected?: true }, preview?: ReviewFile): string {
  if (file.protected || preview?.state === "protected") return "not shown";
  if (!preview) return "Reading…";
  if (preview.state === "stale") return "Changes moved on";
  if (preview.state === "too_large") return "Too large to show";
  if (preview.state === "unavailable") return "Could not read this file.";
  const previous = preview.state === "ready" || preview.state === "binary" ? preview.previousPath : undefined;
  const renamed = previous ? "Renamed from " + previous : "Renamed file";
  if (preview.state === "binary") return file.change === "renamed" ? "Binary file · " + renamed : "Binary file";
  if (file.change === "renamed") return renamed;
  if (file.change === "conflict") return "Conflict";
  if (preview.state !== "ready" || preview.rows.length) return "";
  if (file.change === "new") return file.added === 0 ? "New empty file" : "New file";
  if (file.change === "deleted") return file.deleted === 0 ? "Deleted empty file" : "Deleted file";
  return preview.modeChanged ? "File mode changed" : "No line changes.";
}

export function appendReview(draft: Draft, comments: readonly ReviewComment[]) {
  if (!comments.length || draft.composing || draft.awaiting || draft.confirmedRestore || draft.deferredRestore ||
    draft.feedback === "sending" || draft.queueing || draft.queueEditing) return;
  const notes = comments.map(({ path, side, number, quote, text }) => `${path}, ${side} line ${number}\n> ${quote}\n${text}`);
  const combined = `${draft.text}${draft.text ? "\n\n" : ""}Review comments\n\n${notes.join("\n\n")}`;
  if (combined.length <= MAX_DRAFT) return combined;
}
