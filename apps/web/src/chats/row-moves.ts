// Which sidebar rows changed group since the last look. `seen` remembers each chat's last group; a chat seen
// for the first time is never a move, so the first load and a reload mark nothing. A move into a hidden group (a
// folded one) is remembered but not marked, so the row does not tint later when the group opens.
export function groupMoves<Group extends string>(
  seen: Map<string, Group>, rows: Iterable<readonly [id: string, group: Group]>, hidden: (group: Group, id: string) => boolean,
): Set<string> {
  const moved = new Set<string>();
  for (const [id, group] of rows) {
    const before = seen.get(id);
    if (before !== undefined && before !== group && !hidden(group, id)) moved.add(id);
    seen.set(id, group);
  }
  return moved;
}

export const GUARD_MS = 500;

// Which rows changed place by themselves just now, so that a click meant for the row that was there does nothing.
// `ids`: everything in the list, top to bottom. `view`: changes only when the user folds or searches; what moves then
// is theirs, not a move. `own`: rows this page moved itself, such as the chat you just read; the rows that only make
// room for those do not count either.
export function rowGuard(now: () => number = () => performance.now()) {
  let before: readonly string[] = [];
  let seen: string | undefined;
  const expected = new Set<string>();
  // `from`: the place before the first of the moves that still count. A row that is back there is the one you aimed at.
  const moved = new Map<string, { at: number; from: number }>();
  const holds = (id: string) => now() - (moved.get(id)?.at ?? -Infinity) < GUARD_MS;
  const placesOf = (ids: readonly string[]) => new Map(ids.map((id, place) => [id, place]));
  return {
    update(ids: readonly string[], view: string, own: Iterable<string> = []) {
      const was = placesOf(before);
      const is = placesOf(ids);
      if (view === seen && before.length) {
        const mine = new Set([...own, ...expected]);
        const others = (list: readonly string[]) => placesOf(list.filter((id) => !mine.has(id)));
        const othersWere = others(before);
        for (const [id, place] of others(ids)) {
          if (othersWere.get(id) !== place) moved.set(id, { at: now(), from: holds(id) ? moved.get(id)!.from : was.get(id) ?? -1 });
        }
        for (const [id, { from }] of moved) if (is.get(id) === from) moved.delete(id);
      }
      for (const id of expected) if (was.get(id) !== is.get(id)) expected.delete(id);
      before = ids;
      seen = view;
    },
    // You did something to this chat here: its next move is the page's own.
    expect: (id: string) => { expected.add(id); },
    holds,
  };
}
export type RowGuard = ReturnType<typeof rowGuard>;

// For a capturing click listener on the list. Each row says its id in `data-place`. A click from the keyboard has no
// `detail`: its focus stays with the row, so it is always meant. An open menu stays where it is when its row moves.
export function guardClick(guard: RowGuard, event: MouseEvent) {
  const target = event.target as Element;
  const place = target.closest<HTMLElement>("[data-place]")?.dataset.place;
  if (!event.detail || !place || target.closest('[role="menu"]') || !guard.holds(place)) return;
  event.preventDefault();
  event.stopPropagation();
}
