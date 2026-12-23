import type { ChatCommandRow } from "@lanehouse/contracts";

const RENDER_LIMIT = 50;
export type CommandTrigger = { start: number; end: number; query: string };

export function commandTrigger(text: string, caret: number, composing = false): CommandTrigger | undefined {
  if (composing) return;
  const match = /^(\s*)\/([\w:-]*)(?=\s|$)/u.exec(text);
  if (!match) return;
  const start = match[1]!.length;
  const end = match[0].length;
  if (caret <= start || caret > end) return;
  return { start, end, query: text.slice(start + 1, caret) };
}

type MenuCommand = ChatCommandRow & { aliases?: readonly string[] };

function rank(row: MenuCommand, query: string) {
  const name = row.name.toLowerCase();
  if (query.includes(":") && !name.startsWith(query)) return -1;
  if (name === query || row.aliases?.includes(query)) return 0;
  if (name.startsWith(query) || row.aliases?.some((alias) => alias.startsWith(query))) return 1;
  if (name.split(":").at(-1)!.startsWith(query)) return 2;
  if (name.includes(query)) return 3;
  if (row.description?.toLowerCase().includes(query)) return 4;
  return -1;
}

export function rankCommands(rows: readonly MenuCommand[], text: string) {
  const query = text.toLowerCase();
  const buckets: MenuCommand[][] = [[], [], [], [], []];
  for (const row of rows) {
    const score = rank(row, query);
    if (score !== -1) buckets[score]!.push(row);
  }
  const matches = buckets.flat();
  return { rows: matches.slice(0, RENDER_LIMIT), total: matches.length };
}

export function selectCommand(text: string, trigger: CommandTrigger, name: string) {
  const prefix = text.slice(0, trigger.start) + "/" + name + " ";
  const suffix = text.slice(trigger.end).replace(/^[ \t]+/u, "");
  return { text: prefix + suffix, caret: prefix.length };
}
