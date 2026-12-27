import type { DraftEdit } from "./conversation.ts";

export class DictatedRange {
  length = 0;
  private frozenWords = 0;
  private words = "";
  constructor(public start: number) {}

  replace(text: string, words: string) {
    this.words = words;
    const tail = this.frozenWords ? words.split(/\s+/u).slice(this.frozenWords).join(" ") : words;
    const before = text.slice(0, this.start);
    const after = text.slice(this.start + this.length);
    const insert = !tail ? "" : (before && /\S$/u.test(before) ? " " : "") + tail +
      (after && /^\S/u.test(after) ? " " : "");
    this.length = insert.length;
    return before + insert + after;
  }

  edit(before: string, after: string, edit?: DraftEdit) {
    const delta = after.length - before.length;
    let from = edit?.start ?? 0, to = edit?.end ?? before.length;
    if (from === to && delta < 0) {
      if (edit?.inputType?.endsWith("Backward")) from += delta;
      else to -= delta;
    }
    if (to <= this.start) this.start += delta;
    else if (from < this.start + this.length) {
      this.start = Math.min(after.length, Math.max(from, this.start + this.length + delta));
      this.frozenWords = this.words.split(/\s+/u).filter(Boolean).length;
      this.length = 0;
    }
  }

  commit(input?: HTMLTextAreaElement) {
    const document = input?.ownerDocument;
    if (!input || document?.activeElement !== input || !document.execCommand) return;
    const { value, selectionStart, selectionEnd } = input;
    const end = this.start + this.length;
    const limit = input.getAttribute("maxlength");
    if (limit !== null) input.removeAttribute("maxlength");
    try {
      input.setRangeText("", this.start, end, "end");
      document.execCommand("insertText", false, value.slice(this.start, end));
    } finally {
      if (input.value !== value) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (limit !== null) input.setAttribute("maxlength", limit);
      input.setSelectionRange(selectionStart, selectionEnd);
    }
  }
}
