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
    const joined = next.map(({ word }) => word).join("");
    const cuts = [0];
    const starts = next.map(({ word, end }) => {
      const start = cuts.length - 1;
      for (let i = 1; i < word.length; i++) cuts.push(cuts[start]!);
      cuts.push(end);
      return start;
    });
    const prefix = frozen.map(({ word }) => word).join("");
    if (joined.startsWith(prefix)) return words.slice(cuts[prefix.length]).trimStart();
    const earlier = prefix.slice(0, -frozen.at(-1)!.word.length);
    if (earlier && joined.startsWith(earlier)) return words.slice(cuts[earlier.length]).trimStart();
    // Shorten the anchor first. If the last word changed, try just before it.
    for (let limit = frozen.length; limit > Math.max(0, frozen.length - 3); limit--) {
      const boundary = next[limit - 1]?.end ?? words.length;
      for (let size = Math.min(3, limit); size > 0; size--) {
        const anchor = frozen.slice(limit - size, limit).map(({ word }) => word).join("");
        const latest = size > 1 && next[limit - 1]?.word !== frozen[limit - 1]!.word
          ? next[limit]?.end ?? words.length : boundary;
        const matches = starts.filter(start => joined.startsWith(anchor, start))
          .map(start => cuts[start + anchor.length]!).filter(end => end <= latest);
        const end = matches.reduce<number | undefined>((best, end) =>
          best === undefined || Math.abs(end - boundary) < Math.abs(best - boundary) ? end : best, undefined);
        if (end !== undefined) return words.slice(end).trimStart();
      }
    }
    return words.slice(next[frozen.length - 1]?.end ?? words.length).trimStart();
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
