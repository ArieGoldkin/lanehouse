import { onMounted, onUnmounted, reactive, ref, watch } from "vue";
import type { WorktreeChanges } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";
import { activityStatus, type Chat } from "./model.ts";

// What each chat's folder changed, for the panel and the lanes table. One queue for the whole page, both
// halves of a split included, so many lanes never start many git runs. There is no timer.
export type Changes = ReturnType<typeof createChanges>;

export function createChanges(runtime: Pick<ClientRuntime, "readChanges" | "state">) {
  // The last answer stays while a new one is read.
  const answers = reactive(new Map<string, WorktreeChanges>());
  const waiting: string[] = [];
  const reading = ref<string>();

  // `first`: someone looks at this one now, so it goes before the table's.
  function read(worktreeId: string, first = false) {
    const place = waiting.indexOf(worktreeId);
    if (place >= 0 && !first) return;
    if (place >= 0) waiting.splice(place, 1);
    if (first) waiting.unshift(worktreeId);
    else waiting.push(worktreeId);
    if (!reading.value) void run();
  }

  async function run() {
    for (let id = waiting.shift(); id; id = waiting.shift()) {
      reading.value = id;
      const answer = await runtime.readChanges(id);
      if (answer) answers.set(id, answer);
      // Offline: what was read stands, and it is read again when the connection is back (useChangesOf).
      else if (runtime.state.connection === "live") answers.set(id, { state: "unavailable", detail: "Lanehouse did not answer in time." });
    }
    reading.value = undefined;
  }

  return { answers: answers as ReadonlyMap<string, WorktreeChanges>, reading, read };
}

/** Lanes, and chats in a worktree Lanehouse made for them. Every other chat looks as it did. */
export const hasChanges = (chat: Chat | undefined) => !!chat && (!!chat.lane || !!chat.worktree);

/** Reads the chats a view shows: when it opens or shows another one, when a turn there ends or Lanehouse commits its work,
 * and when the window gets the focus. */
export function useChangesOf(changes: () => Changes | undefined, chats: () => readonly Chat[], live: () => boolean, first = false) {
  const readAll = () => { if (live()) for (const chat of chats()) changes()?.read(chat.worktreeId, first); };
  // A chat at work has no state here, so only the end of its turn is a change.
  const states = () => new Map(chats().map((chat) => [chat.id, activityStatus(chat).group === "working" ? undefined
    : [chat.worktreeId, chat.latestReply?.turnId, chat.commit].join()]));
  let seen = new Map<string, string | undefined>();
  // Text, since every roster change builds the chats anew.
  watch(() => live() ? JSON.stringify([...states()]) : undefined, (state) => {
    const now: typeof seen = state === undefined ? new Map() : states();
    for (const chat of now.size ? chats() : []) {
      const settled = now.get(chat.id);
      if (!seen.has(chat.id) || (settled !== undefined && settled !== seen.get(chat.id))) changes()?.read(chat.worktreeId, first);
    }
    seen = now;
  }, { immediate: true });
  onMounted(() => window.addEventListener("focus", readAll));
  onUnmounted(() => window.removeEventListener("focus", readAll));
  return readAll;
}
