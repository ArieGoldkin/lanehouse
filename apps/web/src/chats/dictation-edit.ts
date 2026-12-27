import type { DraftEdit } from "./conversation.ts";

export class DictatedRange {
  length = 0;
  private frozen = "";
  private words = "";
  constructor(public start: number) {}

  private newWords(words: string) {
    // Revisions can join or split the frozen text. Keep unmatched words whole.
    let seen = 0, next = 0;
    while (seen < this.frozen.length && next < words.length) {
      if (/\s/u.test(this.frozen[seen]!)) seen++;
      else if (/\s/u.test(words[next]!)) next++;
      else if (this.frozen[seen] === words[next]) { seen++; next++; }
      else break;
    }
    if (next < words.length && /\S/u.test(words[next]!)) next -= words.slice(0, next).match(/\S*$/u)![0].length;
    return words.slice(next).trimStart();
  }

  replace(text: string, words: string) {
    this.words = words;
    const tail = this.newWords(words);
    const before = text.slice(0, this.start);
    const after = text.slice(this.start + this.length);
    const needsSpace = (left: string, right: string) => /[^\s\p{Ps}]$/u.test(left) && /^[^\s\p{Pe}.,!?;:%…]/u.test(right);
    const insert = tail ? (needsSpace(before, tail) ? " " : "") + tail + (needsSpace(tail, after) ? " " : "") : "";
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
      this.frozen = this.words;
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
