// The STATUS line a lane ends its reply with: `STATUS: <WORD> <description>`. One parser for the server, which saves
// and maps the word, and the browser, which shows the description after it. WORD is a letter and then at
// most 31 letters, digits or underscores.
export const STATUS_LINE = /^\s*STATUS:\s*([A-Za-z][A-Za-z0-9_]{0,31})\b(.*)$/u;

// The line's own token and the text after it; never a word from the description.
export function statusToken(line: string | null | undefined): { word: string; rest: string } | undefined {
  const match = line ? STATUS_LINE.exec(line) : null;
  return match ? { word: match[1]!, rest: match[2]! } : undefined;
}

// The description after the line's token, trimmed; empty when there is none.
export function statusDescription(line: string | null | undefined): string {
  return statusToken(line)?.rest.trim() ?? "";
}
