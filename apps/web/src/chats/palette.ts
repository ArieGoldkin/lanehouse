import type { ChatProfile } from "@lanehouse/contracts";
import { chatTerms, profileLabel, type ChatProject } from "./model.ts";
import type { ChatActionId, ChatActionMenu } from "./chat-actions.ts";

export const TERMINAL_ACTION_LABELS = { shell: "New terminal", terminal: "New Claude terminal" } as const;
export const PALETTE_ACTIONS = [
  ["home", "Home"], ["theme", "Toggle theme"], ["shell", TERMINAL_ACTION_LABELS.shell], ["terminal", TERMINAL_ACTION_LABELS.terminal],
] as const;
export type PaletteAction = typeof PALETTE_ACTIONS[number][0];
export type PaletteEntry = {
  id: string;
  label: string;
  detail?: string;
  terms?: readonly string[];
  hue?: number;
  peek?: string;
  disabledReason?: string;
  target: { kind: "project" | "chat"; id: string } | { kind: "action"; action: PaletteAction } |
    { kind: "chat-action"; id: string; action: ChatActionId } | { kind: "new-chat"; profile: string } | { kind: "new-lane"; id: string };
};
export type PaletteSection = { label: string; entries: PaletteEntry[] };

export function paletteEntries(projects: ChatProject[], hues: Map<string, number>, actions: ChatActionMenu,
  profiles: readonly ChatProfile[] = [], current?: Pick<ChatProject, "id" | "label">, blocked?: string): PaletteEntry[] {
  const entries: PaletteEntry[] = [];
  for (const project of projects) {
    const hue = hues.get(project.id);
    entries.push({ id: "project:" + project.id, label: project.label, hue,
      target: { kind: "project", id: project.id }, peek: project.chats[0]?.id });
    for (const chat of project.chats) {
      entries.push({
        id: "chat:" + chat.id, label: chat.title, detail: [project.label, chat.branch].filter(Boolean).join(" · "),
        hue, peek: chat.id, terms: chatTerms(chat), target: { kind: "chat", id: chat.id },
      });
      for (const action of actions(chat)) {
        entries.push({
          id: `chat-action:${chat.id}:${action.id}`, label: action.label,
          detail: [chat.title, project.label, chat.branch].filter(Boolean).join(" · "),
          terms: chatTerms(chat), hue, disabledReason: action.disabledReason,
          target: { kind: "chat-action", id: chat.id, action: action.id },
        });
      }
    }
  }
  // The + menu's agents. `current`: the project the chat starts in. `blocked`: why + is off now.
  for (const profile of profiles) {
    entries.push({ id: "new-chat:" + profile.id, label: `New ${profileLabel(profile)} chat`, detail: current?.label,
      hue: current && hues.get(current.id),
      disabledReason: profile.unavailable ?? blocked, target: { kind: "new-chat", profile: profile.id } });
  }
  // Lanes need a lead.
  for (const { id, label, leadChat } of projects) {
    if (leadChat) entries.push({ id: "new-lane:" + id, label: `New lane in ${label}`, hue: hues.get(id), disabledReason: blocked, target: { kind: "new-lane", id } });
  }
  for (const [action, label] of PALETTE_ACTIONS) {
    entries.push({ id: "action:" + action, label, ...(action === "shell" && { terms: ["shell"] }), target: { kind: "action", action } });
  }
  return entries;
}

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim()
const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u)

function match(text: string, query: string) {
  if (text === query) return 0
  if (text.startsWith(query)) return 1
  if (words(text).some(word => word.startsWith(query))) return 2
  return text.includes(query) ? 3 : Infinity
}

function score(entry: PaletteEntry, query: string, tokens: string[]) {
  if (entry.target.kind === 'chat-action') {
    const label = normalize(entry.label)
    const [verb] = words(label)
    if (!label.includes(query) && !(verb && tokens.includes(verb))) return Infinity
  }
  const fields = [entry.label, entry.detail, ...(entry.terms ?? [])].flatMap(field => field ? [normalize(field)] : [])
  const whole = Math.min(...fields.map(field => match(field, query)))
  if (Number.isFinite(whole)) return whole
  return 4 + tokens.reduce((total, token) => total + Math.min(...fields.map(field => match(field, token))), 0)
}

export function paletteSections(entries: readonly PaletteEntry[], text: string): PaletteSection[] {
  const query = normalize(text)
  const tokens = query.split(/\s+/)
  const ranked = entries.filter(({ target }) => query || target.kind !== 'chat-action')
    .map(entry => ({ entry, score: query ? score(entry, query, tokens) : 0 }))
    .filter(item => Number.isFinite(item.score))
    .toSorted((a, b) => a.score - b.score)
  const groups = [
    { label: 'Chats', rows: ranked.filter(({ entry }) => entry.target.kind === 'chat' || entry.target.kind === 'project'), limit: query ? 20 : 5 },
    { label: 'Actions', rows: ranked.filter(({ entry }) => entry.target.kind !== 'chat' && entry.target.kind !== 'project'),
      limit: query ? 20 : Infinity },
  ].filter(group => group.rows.length)
  if (query) groups.sort((a, b) => a.rows[0]!.score - b.rows[0]!.score)
  return groups.map(({ label, rows, limit }) => ({ label, entries: rows.slice(0, limit).map(({ entry }) => entry) }))
}
