/**
 * Project colours: each project gets one of six hues (--project-1 … --project-6 in the Chats view), drawn
 * as a stripe on its list row and a mark beside its name in the header. The colour repeats the name; it
 * carries no meaning of its own.
 *
 * A project keeps its colour for good, stored per browser and never reassigned, whoever comes or goes.
 * The first time a browser sees a project it picks visible-first: the hue least used among the projects
 * on the view in this read; ties go to the hue least used in the whole store (so an absent project's colour is
 * not handed out again while another is free), then to the first in a scan from the project's hash.
 *
 * What that guarantees: a project seen for the first time never takes a hue another project on the view holds,
 * whenever the view has six or fewer. While six or fewer projects have ever been stored, no two share a hue at
 * all. Past that, repeats on the view are possible: a project that returns keeps its old hue, and another may
 * hold it by then. Any sticky rule pays this; visible-first keeps it rare (the lifetime probe in the tests bounds it).
 * Order, grouping and reloads never matter. Without storage the view falls back to `projectHues`: the same
 * rule over the projects on the view alone, which a project joining or leaving can move.
 */
export const PROJECT_HUES = 6
export const CHATS_PROJECT_HUES_KEY = 'lanehouse.chats.project-hues'
/** Enough for every project a view has shown for a long while; those gone longest are forgotten first. */
export const MAX_REMEMBERED_HUES = 100
/** A project on the view refreshes its last-seen time at most this often, so the store is not rewritten every poll. */
export const SEEN_REFRESH_MS = 3_600_000

/** A project's kept hue (1 to PROJECT_HUES) and when the view last showed it (epoch ms). */
export interface KeptHue { hue: number; seen: number }
export type ProjectHueStore = Record<string, KeptHue>

function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/** Keys in hash order, then key order: the order first-seen projects take their hues in. */
const hashOrder = (keys: Iterable<string>) => [...new Set(keys)].map(key => ({ key, h: fnv1a(key) }))
  .toSorted((a, b) => a.h - b.h || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

/**
 * Visible-first: the hue (1-based) least used on the view, then least used in the whole store, scanning forward
 * from the key's preferred hue so a full tie goes to the first in that scan. Counts are 0-based by hue.
 */
function viewFirst(visibleCounts: number[], stored: number[], h: number): number {
  const start = h % PROJECT_HUES
  let best = start
  for (let step = 1; step < PROJECT_HUES; step++) {
    const slot = (start + step) % PROJECT_HUES
    if (visibleCounts[slot]! < visibleCounts[best]! || (visibleCounts[slot] === visibleCounts[best] && stored[slot]! < stored[best]!)) best = slot
  }
  return best + 1
}

/**
 * Each project on the view's hue, and the store to write (null when nothing changed, or when the read is not
 * `writable`: a loading or unreadable view never writes). A stored project keeps its hue; a new one picks
 * visible-first (see the top of this file).
 */
export function stickyHues(kept: ProjectHueStore, keys: readonly string[], nowMs: number, writable: boolean): { hues: Map<string, number>; next: ProjectHueStore | null } {
  const visibleKeys = [...new Set(keys)]
  const used: number[] = Array.from({ length: PROJECT_HUES }, () => 0)
  const showing: number[] = Array.from({ length: PROJECT_HUES }, () => 0)
  const hues = new Map<string, number>()
  for (const entry of Object.values(kept)) used[entry.hue - 1]!++
  for (const key of visibleKeys) if (Object.hasOwn(kept, key)) { hues.set(key, kept[key]!.hue); showing[kept[key]!.hue - 1]!++ }
  let changed = false
  for (const { key, h } of hashOrder(visibleKeys.filter(k => !hues.has(k)))) {
    const hue = viewFirst(showing, used, h)
    used[hue - 1]!++
    showing[hue - 1]!++
    hues.set(key, hue)
    changed = true
  }
  if (!writable) return { hues: new Map(visibleKeys.map(k => [k, hues.get(k)!])), next: null }
  const stale = visibleKeys.some(k => Object.hasOwn(kept, k) && nowMs - kept[k]!.seen >= SEEN_REFRESH_MS)
  const ordered = new Map(visibleKeys.map(k => [k, hues.get(k)!]))
  if (!changed && !stale) return { hues: ordered, next: null }
  const next: ProjectHueStore = Object.create(null)
  for (const [key, entry] of Object.entries(kept)) next[key] = entry
  for (const key of visibleKeys) next[key] = { hue: hues.get(key)!, seen: nowMs }
  const entries = Object.entries(next)
  if (entries.length > MAX_REMEMBERED_HUES) {
    const view = new Set(visibleKeys)
    const drop = entries.filter(([k]) => !view.has(k)).toSorted((a, b) => a[1].seen - b[1].seen).slice(0, entries.length - MAX_REMEMBERED_HUES)
    for (const [key] of drop) delete next[key]
  }
  return { hues: ordered, next }
}

/** The computed assignment with nothing stored: the sticky rule over the projects on the view alone. */
export function projectHues(keys: readonly string[]): Map<string, number> {
  return stickyHues(Object.create(null), keys, 0, false).hues
}

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512

/** The kept hues, validated; an empty map when nothing (or nothing valid) is stored, null when storage cannot be read. */
export function readProjectHueStore(storage?: Pick<Storage, 'getItem'>): ProjectHueStore | null {
  // No prototype, so an inherited name ("constructor") never reads as kept; a stored "__proto__" is skipped below.
  const out: ProjectHueStore = Object.create(null)
  let raw: string | null
  try { raw = (storage ?? window.localStorage).getItem(CHATS_PROJECT_HUES_KEY) }
  catch { return null }
  try {
    const data: unknown = JSON.parse(raw ?? 'null')
    if (!data || typeof data !== 'object' || Array.isArray(data)) return out
    for (const [project, entry] of Object.entries(data).slice(-MAX_REMEMBERED_HUES)) {
      if (!text(project) || project === '__proto__' || !entry || typeof entry !== 'object') continue
      const { hue, seen } = entry as Record<string, unknown>
      if (!Number.isInteger(hue) || (hue as number) < 1 || (hue as number) > PROJECT_HUES || typeof seen !== 'number' || !Number.isFinite(seen)) continue
      out[project] = { hue: hue as number, seen }
    }
  } catch { /* Damaged JSON: nothing is remembered. */ }
  return out
}

export function writeProjectHueStore(kept: ProjectHueStore, storage?: Pick<Storage, 'setItem'>): void {
  try { (storage ?? window.localStorage).setItem(CHATS_PROJECT_HUES_KEY, JSON.stringify({ ...kept })) }
  catch { /* A full or blocked store must never break the view. */ }
}

/**
 * Write this tab's changes without losing another tab's: re-read the
 * store at the moment of writing and merge. A project only the other tab stored is kept; for a project both know,
 * the stored hue wins over this tab's (so every tab ends up showing one colour) and `seen` keeps the later time.
 * The age cap then applies to the merge. Returns the merged map, which the tab adopts as its own.
 */
export function commitProjectHues(mine: ProjectHueStore, storage?: Pick<Storage, 'getItem' | 'setItem'>): ProjectHueStore {
  const stored = readProjectHueStore(storage) ?? Object.create(null) as ProjectHueStore
  const merged: ProjectHueStore = Object.create(null)
  for (const [key, entry] of Object.entries(stored)) merged[key] = entry
  for (const [key, entry] of Object.entries(mine)) {
    const theirs = Object.hasOwn(stored, key) ? stored[key]! : undefined
    merged[key] = theirs ? { hue: theirs.hue, seen: Math.max(theirs.seen, entry.seen) } : entry
  }
  const entries = Object.entries(merged)
  if (entries.length > MAX_REMEMBERED_HUES) {
    for (const [key] of entries.toSorted((x, y) => x[1].seen - y[1].seen).slice(0, entries.length - MAX_REMEMBERED_HUES)) delete merged[key]
  }
  writeProjectHueStore(merged, storage)
  return merged
}
