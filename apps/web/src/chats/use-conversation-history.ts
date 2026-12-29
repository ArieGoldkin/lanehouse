import { computed, nextTick, ref, shallowRef, watch, type Ref } from "vue";
import { chatPromptCommandId, type ChatEntry, type ChatView } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";

const MAX_RETAINED_ENTRIES = 400;
const NEAR_END = 48;
// A glide that sends no scroll event for this long has ended: some browsers never send scrollend, and a keyboard or
// scrollbar scroll sends nothing else that could end it. Chrome glides a long thread for well over a second, so the
// wait restarts on every scroll event; a fixed deadline stopped following mid-glide and a resize then did not follow.
const GLIDE_QUIET_MS = 1000;
// How long rows take to move to a new place, and their curve: --d-m and --ease-out in tokens.css.
const MOVE = { duration: 220, easing: "cubic-bezier(0.05, 0.7, 0.1, 1)" };

export function useConversationHistory(view: Readonly<Ref<ChatView | undefined>>, runtime: () => ClientRuntime,
  pendingPrompt: Readonly<Ref<ChatEntry | undefined>>, laneIds: () => readonly string[] = () => [],
  holdPosition: () => boolean = () => false) {
  const thread = ref<HTMLElement>();
  const following = ref(true);
  const autoFollow = () => following.value && !holdPosition();
  const newReplies = ref(0);
  const unseen = new Set<string>();
  const older = shallowRef<ChatEntry[]>([]);
  const retained = shallowRef<ChatEntry[]>([]);
  const cursor = ref<string | null>();
  const loadingOlder = ref(false);
  const gap = ref(false);
  const latest = computed(() => view.value?.entries ?? []);
  const before = computed(() => cursor.value === undefined ? view.value?.history?.before : cursor.value ?? undefined);
  const exhausted = computed(() => cursor.value === null);
  const entries = computed(() => {
    const rows = mergeEntries(older.value, retained.value, latest.value);
    const pending = pendingPrompt.value;
    if (pending && !rows.some(({ id, role }) => role === "user" && chatPromptCommandId(id) === pending.id)) rows.push(pending);
    return rows;
  });
  // Rows on screen when the view first loads, and rows from Load older, are settled. A row that arrives later
  // is fresh until its enter animation ends, so it enters exactly once. A chat switch remounts the panel.
  const fresh = shallowRef<ReadonlySet<string>>(new Set());
  const settled = new Set<string>();
  let baselined = false;
  let width = 0;
  let height = 0;
  let lastTop = 0, lastScrollHeight = 0;
  // A smooth Jump to latest fires scroll events on its way down; they must not stop following.
  let gliding = false;
  let glideTimer: ReturnType<typeof setTimeout> | undefined;
  let measured = false;
  let moves: Animation[] = [];
  let moveCount = 0;
  let revealed: { element: HTMLElement; top: number; cardHeight: number; threadHeight: number } | undefined;
  let resizeObserver: ResizeObserver | undefined;
  // Where a message that is being sent starts its travel, by prompt command ID.
  const origins = new Map<string, Point>();

  watch(thread, (list, _, cleanup) => {
    if (!list) return;
    const observer = new ResizeObserver(() => {
      width = list.clientWidth;
      height = list.clientHeight;
      if (revealed && !revealed.element.isConnected) stopReveal();
      if (revealed && height && revealed.element.offsetHeight) placeReveal(list, revealed.element);
      else if (!revealed && autoFollow() && height) jump();
      else writeTop(list, list.scrollTop);
    });
    resizeObserver = observer;
    observer.observe(list, { box: "border-box" });
    cleanup(() => {
      observer.disconnect();
      resizeObserver = undefined;
      revealed = undefined;
    });
  });
  watch(() => view.value?.generation, () => { gap.value = false; });
  watch(() => view.value?.history?.revision, () => {
    stopReveal();
    cursor.value = undefined;
    older.value = [];
    retained.value = [];
    clearNewReplies();
    settled.clear();
    baselined = false;
    fresh.value = new Set();
  });
  // The baseline is the first ready view: an error view before it has no history yet, and its retry keeps the revision.
  watch([entries, laneIds, () => view.value?.state], ([rows, lanes, state]) => {
    if (state !== "ready" && !baselined) return;
    const known = ({ id, key }: { id: string; key: string }) => settled.has(id) || settled.has(key);
    const entryIds = rows.map(({ id, role }) => ({ id, key: role === "user" ? chatPromptCommandId(id) : id }));
    const laneRows = lanes.map((id) => ({ id, key: id }));
    // Only rows after the newest known one are new: older rows can come back at the top when the view has room.
    const newest = entryIds.findLastIndex(known);
    // Rows that arrive while the thread is hidden (another view, a background tab) would all enter on return.
    const added = baselined && !hidden()
      ? [...entryIds.slice(newest + 1), ...laneRows].filter((row) => !known(row)) : [];
    // Only the rows the panel still holds: older pages are in `entries`, so Load older keeps them settled.
    settled.clear();
    for (const { id, key } of [...entryIds, ...laneRows]) settled.add(id).add(key);
    baselined = true;
    // A fresh row that left the panel before its enter ended will not end it.
    const kept = [...fresh.value].filter((id) => settled.has(id));
    if (added.length || kept.length !== fresh.value.size) fresh.value = new Set([...kept, ...added.map(({ id }) => id)]);
    if (added.length) moveRows();
  }, { immediate: true });
  watch([latest, () => view.value?.history?.revision], ([next, revision], [previous, oldRevision]) => {
    const held = holdPosition();
    if (revision !== oldRevision || (following.value && !held) || !next.length || !previous.length) return;
    const prior = new Map(previous.map(({ id, text }) => [id, text]));
    for (const { id, role, report, text } of next) {
      if (role === "assistant" && (!prior.has(id) || (held && prior.get(id) !== text)) ||
          held && (report || role === "notice") && !prior.has(id)) unseen.add(id);
    }
    newReplies.value = unseen.size;
    if (held && unseen.size) following.value = false;
    if (following.value) return;
    // Pending prompts belong to the live view until the provider confirms them.
    const confirmed = previous.filter(({ role, streaming }) => role !== "user" || !streaming);
    const tail = mergeEntries(retained.value, confirmed);
    if (tail.length > MAX_RETAINED_ENTRIES) gap.value = true;
    retained.value = tail.slice(-MAX_RETAINED_ENTRIES);
  });
  watch(entries, () => {
    if (autoFollow()) {
      void nextTick(() => {
        const list = thread.value;
        // A quiet view should leave a smooth jump in progress.
        if (list && autoFollow() && !atEnd(list, 3) && (!gliding || list.scrollHeight !== lastScrollHeight)) jump();
      });
      return;
    }
    const list = thread.value;
    const anchor = list && visibleAnchor(list);
    if (!list || !anchor) return;
    void nextTick(() => {
      const matching = [...list.querySelectorAll<HTMLElement>("[data-entry-id]")]
        .find((entry) => entry.dataset.entryId === anchor.id);
      if (matching) writeTop(list, list.scrollTop + matching.getBoundingClientRect().top - anchor.top);
    });
  });

  // Call before the page changes: at the end, the rows then move from where they are now to their new places, so the
  // chat glides by exactly the height that was added or folded away. Text growing inside a reply is followed at once.
  // The scroll position itself changes at once, so following and the scroll anchor never see a move in progress.
  function moveRows() {
    const list = thread.value;
    if (measured || !list || !baselined || !autoFollow() || hidden() || reducedMotion()) return;
    measured = true;
    // Sent from further up: the chat goes to its end at once, only the message itself travels.
    const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < NEAR_END;
    const before = new Map(atEnd ? rowElements(list).map((row) => [row, row.getBoundingClientRect().top]) : []);
    void nextTick(() => {
      measured = false;
      if (!autoFollow()) return;
      endMoves();
      jump();
      const { top, bottom } = list.getBoundingClientRect();
      const places = rowElements(list).map((row) => ({ row, place: row.getBoundingClientRect() }));
      const rows = places[0]?.row.parentElement;
      if (!rows) return;
      // While they move, rows are cut at the list's edge, so they never make the thread look longer than it is.
      rows.dataset.moving = "";
      const trips: Animation[] = [];
      let shift = 0;
      for (const { row, place } of places) {
        const travels = row.dataset.enter === "travel";
        const origin = travels ? takeOrigin(row.dataset.freshId) : undefined;
        if (travels) trips.push(...row.getAnimations());
        if (origin) {
          // The bubble, not its row: the row gets wider when the time shows under it.
          row.style.setProperty("--from-y", "0px");
          const bubble = (row.querySelector(".conversation-prompt") ?? row).getBoundingClientRect();
          row.style.setProperty("--from-x", `${origin.left - bubble.left}px`);
          row.style.setProperty("--from-y", `${origin.top - bubble.top}px`);
          continue;
        }
        // A new row comes along with the one before it.
        const prior = before.get(row);
        if (prior !== undefined) shift = prior - place.top;
        const seen = Math.min(place.top, place.top + shift) < bottom && Math.max(place.bottom, place.bottom + shift) > top;
        // More than a screen of new rows goes to its place at once: a longer way is a blur, not a glide.
        if (Math.abs(shift) >= 1 && Math.abs(shift) <= list.clientHeight && seen) moves.push(row.animate([{ translate: `0 ${shift}px` }, { translate: "none" }], MOVE));
      }
      const own = ++moveCount;
      void Promise.allSettled([...moves, ...trips].map(({ finished }) => finished)).then(() => { if (own === moveCount) delete rows.dataset.moving; });
    });
  }

  function endMoves() {
    for (const move of moves) move.cancel();
    moves = [];
  }

  // The user sent this message: show the end, and let it travel from where it was written. False when it will not.
  function travelFrom(id: string, { left, top }: Point) {
    stopReveal();
    following.value = true;
    clearNewReplies();
    if (reducedMotion()) { jump(); return false; }
    origins.set(id, { left, top });
    return true;
  }

  // Changes how much of a row shows, with `element` staying where the reader sees it. The browser would keep a row
  // further down in place instead, and so move the reader.
  function changeInPlace(element: Element, change: () => void) {
    stopReveal();
    const list = thread.value;
    const top = element.getBoundingClientRect().top;
    if (list) list.style.overflowAnchor = "none";
    change();
    if (list) void nextTick(() => {
      writeTop(list, list.scrollTop + element.getBoundingClientRect().top - top, true);
      requestAnimationFrame(() => { list.style.overflowAnchor = ""; });
    });
  }

  function takeOrigin(id = "") {
    const key = chatPromptCommandId(id);
    const origin = origins.get(key);
    origins.delete(key);
    return origin;
  }

  function scroll(event?: Event) {
    const list = thread.value;
    if (!list) return;
    // Scroll anchoring can fire a scroll event before the observer handles a resize.
    const { scrollTop, scrollHeight, clientWidth, clientHeight } = list;
    const up = scrollTop < Math.min(lastTop, scrollHeight - clientHeight);
    // While following, the browser's anchoring is off. A native downward scroll can arrive after a row opens.
    const moved = scrollTop !== lastTop && (following.value && (up || event?.isTrusted && scrollTop > lastTop) ||
      scrollHeight === lastScrollHeight && clientWidth === width && clientHeight === height);
    writeTop(list, scrollTop);
    if (!moved) return;
    if (revealed) {
      if (revealed.cardHeight !== revealed.element.getBoundingClientRect().height ||
          revealed.threadHeight !== list.getBoundingClientRect().height) return;
      if (list.scrollTop !== revealed.top) stopReveal();
    }
    if (holdPosition() && !following.value) return;
    if (up) return leaveFollow();
    if (gliding && !atEnd(list)) {
      armGlide();
      return;
    }
    if (!atEnd(list, NEAR_END)) return leaveFollow(list);
    stopGlide();
    following.value = true;
    clearNewReplies();
  }

  function atEnd(list: HTMLElement, tolerance = 1) {
    return list.scrollHeight - list.scrollTop - list.clientHeight <= tolerance;
  }

  function writeTop(list: HTMLElement, top: number, reading = false) {
    if (top !== list.scrollTop) list.scrollTop = top;
    if (reading && list.scrollHeight > lastScrollHeight && list.scrollHeight - list.scrollTop - list.clientHeight >= NEAR_END) leaveFollow(list);
    lastTop = list.scrollTop;
    lastScrollHeight = list.scrollHeight;
  }

  function leaveFollow(list = thread.value) {
    if (gliding && list) list.scrollTo({ top: list.scrollTop, behavior: "instant" });
    stopGlide();
    following.value = false;
    endMoves();
  }

  function wheel(event: WheelEvent) { if (gliding && !event.ctrlKey && event.deltaY < 0) leaveFollow(); }

  function reveal(element: HTMLElement) {
    const list = thread.value;
    if (!list) return;
    stopGlide();
    endMoves();
    stopReveal();
    following.value = false;
    placeReveal(list, element);
    resizeObserver?.observe(element, { box: "border-box" });
  }

  // Reply growth, font changes and composer resizing can change what fits after opening the row.
  function placeReveal(list: HTMLElement, element: HTMLElement) {
    const cardHeight = element.getBoundingClientRect().height;
    const threadHeight = list.getBoundingClientRect().height;
    const block = cardHeight > list.clientHeight ? "start" : "nearest";
    element.scrollIntoView?.({ block, inline: "nearest", behavior: "instant" });
    revealed = { element, top: list.scrollTop, cardHeight, threadHeight };
    writeTop(list, list.scrollTop);
  }

  function stopReveal() {
    if (revealed) resizeObserver?.unobserve(revealed.element);
    revealed = undefined;
  }

  // The glide ends at the end, when the browser says the scroll ended, or when the person scrolls themselves.
  function glideEnded() {
    if (!gliding) return;
    const list = thread.value;
    stopGlide();
    if (list && !atEnd(list)) leaveFollow(list);
  }

  function armGlide() {
    clearTimeout(glideTimer);
    glideTimer = setTimeout(glideEnded, GLIDE_QUIET_MS);
  }

  function stopGlide() {
    gliding = false;
    clearTimeout(glideTimer);
  }

  // Only the Jump to latest button scrolls smoothly, and never under reduced motion.
  function jump(smooth = false) {
    const list = thread.value;
    stopGlide();
    stopReveal();
    // At the end already, a smooth scroll sends no event that could end the glide.
    if (list && smooth === true && !reducedMotion() && !atEnd(list)) {
      gliding = true;
      armGlide();
      writeTop(list, list.scrollTop);
      list.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
    } else if (list) writeTop(list, Math.max(0, list.scrollHeight - list.clientHeight));
    following.value = true;
    clearNewReplies();
  }

  function clearNewReplies() {
    unseen.clear();
    newReplies.value = 0;
  }

  function hidden() {
    const list = thread.value;
    return globalThis.document?.visibilityState === "hidden" || (!!list && !list.getClientRects().length);
  }

  function entered(...ids: string[]) {
    if (!ids.some((id) => fresh.value.has(id))) return;
    const next = new Set(fresh.value);
    for (const id of ids) next.delete(id);
    fresh.value = next;
  }

  async function loadOlder() {
    const current = view.value;
    const requested = before.value;
    if (!current || !requested || loadingOlder.value) return;
    stopReveal();
    loadingOlder.value = true;
    try {
      const page = await runtime().readChatPage(current.watchId, requested);
      if (view.value?.watchId !== current.watchId || view.value.history?.revision !== current.history?.revision) return;
      if (page.gap) {
        gap.value = true;
        cursor.value = undefined;
        return;
      }
      if (view.value.history?.revision !== page.history.revision) return;
      following.value = false;
      for (const { id, role } of page.entries) settled.add(id).add(role === "user" ? chatPromptCommandId(id) : id);
      const joined = mergeEntries(page.entries, older.value);
      if (joined.length > MAX_RETAINED_ENTRIES) gap.value = true;
      older.value = joined.slice(0, MAX_RETAINED_ENTRIES);
      cursor.value = page.history.before ?? null;
    } catch {
      gap.value = true;
    } finally {
      loadingOlder.value = false;
    }
  }

  return { thread, following, newReplies, entries, before, exhausted, loadingOlder, gap, scroll, jump, loadOlder, reveal,
    fresh, entered, glideEnded, wheel, moveRows, travelFrom, changeInPlace, settledCount: () => settled.size };
}

type Point = { left: number; top: number };

function rowElements(list: HTMLElement) {
  return [...list.querySelectorAll<HTMLElement>(".conversation-entry")];
}

function reducedMotion() {
  return globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function mergeEntries(earlier: readonly ChatEntry[], later: readonly ChatEntry[], live: readonly ChatEntry[] = []) {
  const byId = new Map(earlier.map((row) => [row.id, row]));
  for (const row of later) {
    // A saved result can arrive after the tool was cached in an overlapping page or evicted from the live view.
    if (row.tool?.status === "running" || row.tool?.status === "unknown") {
      const prior = byId.get(row.id)?.tool?.status;
      if (prior === "succeeded" || prior === "failed") continue;
    }
    byId.set(row.id, row);
  }
  for (const row of live) byId.set(row.id, row);
  return [...byId.values()];
}

function visibleAnchor(list: HTMLElement) {
  const top = list.getBoundingClientRect().top;
  const entry = [...list.querySelectorAll<HTMLElement>("[data-entry-id]")]
    .find((row) => row.getBoundingClientRect().bottom > top);
  return entry && { id: entry.dataset.entryId, top: entry.getBoundingClientRect().top };
}
