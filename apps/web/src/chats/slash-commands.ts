import type { ChatCommandRow } from "@lanehouse/contracts";

const RENDER_LIMIT = 50;
export type CommandTrigger = { start: number; end: number; query: string };

export function commandTrigger(text: string, caret: number, composing = false): CommandTrigger | undefined {
  if (composing) return;
  const before = /(?:^|\s)\/([\w:-]*)$/u.exec(text.slice(0, caret));
  const after = /^[\w:-]*(?=\s|$)/u.exec(text.slice(caret));
  if (!before || !after) return;
  const query = before[1]!;
  return { start: caret - query.length - 1, end: caret + after[0].length, query };
}

type MenuCommand = ChatCommandRow & { aliases?: readonly string[] };

function rank(row: MenuCommand, query: string, descriptions: boolean) {
  const name = row.name.toLowerCase();
  if (query.includes(":") && !name.startsWith(query)) return -1;
  if (name === query || row.aliases?.includes(query)) return 0;
  if (name.startsWith(query) || row.aliases?.some((alias) => alias.startsWith(query))) return 1;
  if (name.split(":").at(-1)!.startsWith(query)) return 2;
  if (name.includes(query)) return 3;
  if (descriptions && row.description?.toLowerCase().includes(query)) return 4;
  return -1;
}

export function rankCommands(rows: readonly MenuCommand[], text: string, descriptions = true) {
  const query = text.toLowerCase();
  const buckets: MenuCommand[][] = [[], [], [], [], []];
  for (const row of rows) {
    const score = rank(row, query, descriptions);
    if (score !== -1) buckets[score]!.push(row);
  }
  const matches = buckets.flat();
  return { rows: matches.slice(0, RENDER_LIMIT), total: matches.length };
}

export function selectCommand(text: string, trigger: CommandTrigger, name: string) {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const middle = !!before.trim();
  const prefix = before + "/" + name + (middle && after ? "" : " ");
  const suffix = middle ? after : after.replace(/^[ \t]+/u, "");
  return { text: prefix + suffix, caret: prefix.length };
}
