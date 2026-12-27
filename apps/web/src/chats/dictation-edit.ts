import type { DraftEdit } from "./conversation.ts";

export class DictatedRange {
  length = 0;
  private frozen = "";
  private words = "";
  constructor(public start: number) {}

  private newWords(words: string) {
    if (!this.frozen) return words;
    const tokens = (text: string) => [...text.matchAll(/\S+/gu)].map(({ 0: raw, index }) =>
      ({ word: raw.toLowerCase().replace(/\p{P}/gu, ""), end: index + raw.length })).filter(({ word }) => word);
    const frozen = tokens(this.frozen);
    if (!frozen.length) return words;
    const next = tokens(words);
    // Compare without spaces to allow revisions that join or split a word.
    const anchor = frozen.slice(-3).map(({ word }) => word).join("");
    const joined = next.map(({ word }) => word).join("");
    const boundary = next[frozen.length - 1]?.end ?? words.length;
    const edges = new Set([0]);
    let offset = 0;
    const matches = next.filter(({ word }) => {
      offset += word.length;
      edges.add(offset);
      return edges.has(offset - anchor.length) && joined.endsWith(anchor, offset);
    });
    const end = matches.reduce<number | undefined>((best, { end }) =>
      best === undefined || Math.abs(end - boundary) < Math.abs(best - boundary) ? end : best, undefined);
    return words.slice(end ?? boundary).trimStart();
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
    const { value, selectionStart, selectionEnd, selectionDirection, scrollTop } = input;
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
      input.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
      input.scrollTop = scrollTop;
    }
  }
}
