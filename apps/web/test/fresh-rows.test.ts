import { expect, test } from "bun:test";
import { effectScope, nextTick, ref } from "vue";
import type { ChatEntry, ChatPage, ChatView } from "@lanehouse/contracts";
import type { ClientRuntime } from "../src/runtime.ts";
import { useConversationHistory } from "../src/chats/use-conversation-history.ts";

// Bun has no ResizeObserver: report the initial viewport, then let a test deliver later layout changes.
const resizeCallbacks = new WeakMap<Element, () => void>();
globalThis.ResizeObserver ??= class {
  private readonly targets = new Set<Element>();
  constructor(private readonly report: () => void) {}
  observe(target: Element) {
    this.targets.add(target);
    resizeCallbacks.set(target, this.report);
    if (this.targets.size === 1) this.report();
  }
  unobserve(target: Element) {
    this.targets.delete(target);
    resizeCallbacks.delete(target);
  }
  disconnect() {
    for (const target of this.targets) this.unobserve(target);
  }
} as unknown as typeof ResizeObserver;

// Ids shown at mount and ids from Load older are settled; ids that arrive later enter once.
const entry = (id: string, role: ChatEntry["role"] = "assistant", streaming = false) =>
  ({ id, role, text: id, streaming }) as ChatEntry;

function view(entries: ChatEntry[], state: ChatView["state"] = "ready", revision = "rev-1") {
  return { type: "chat.view", watchId: "watch", agentId: "agent", sessionId: "session", generation: "gen", revision: 1,
    state, status: { value: "idle" }, entries, truncated: false, history: { revision, before: "cursor" } } as unknown as ChatView;
}

function setup(first: ChatView | undefined, lanes: string[] = [], hold = () => false) {
  const current = ref<ChatView | undefined>(first);
  const pending = ref<ChatEntry>();
  const laneIds = ref(lanes);
  let page: ChatPage | undefined;
  const runtime = { readChatPage: async () => page! } as unknown as ClientRuntime;
  const scope = effectScope();
  const history = scope.run(() => useConversationHistory(current, () => runtime, pending, () => laneIds.value, hold))!;
  const fresh = () => [...history.fresh.value].sort();
  return { current, pending, laneIds, history, fresh, scope, setPage: (next: ChatPage) => { page = next; } };
}

test("ids present when the view first becomes ready are settled, and appended ids are fresh once", async () => {
  const { current, history, fresh, scope } = setup(view([], "loading"));
  await nextTick();
  current.value = view([entry("a", "user"), entry("b")]);
  await nextTick();
  expect(fresh()).toEqual([]);

  current.value = view([entry("a", "user"), entry("b"), entry("c", "user")]);
  await nextTick();
  expect(fresh()).toEqual(["c"]);

  // Streaming updates to a fresh row keep it fresh until its enter ends, and never make it fresh again after.
  current.value = view([entry("a", "user"), entry("b"), entry("c", "user"), entry("d", "assistant", true)]);
  await nextTick();
  expect(fresh()).toEqual(["c", "d"]);
  history.entered("c");
  history.entered("d");
  current.value = view([entry("a", "user"), entry("b"), entry("c", "user"), { ...entry("d"), text: "done" }]);
  await nextTick();
  expect(fresh()).toEqual([]);
  scope.stop();
});

test("a view that is ready at mount settles its ids", async () => {
  const { current, fresh, scope } = setup(view([entry("a"), entry("b")]));
  await nextTick();
  expect(fresh()).toEqual([]);
  current.value = view([entry("a"), entry("b"), entry("c")]);
  await nextTick();
  expect(fresh()).toEqual(["c"]);
  scope.stop();
});

test.each([false, true])("an older page replaces a retained running step with its saved result (already paged: %s)", async (paged) => {
  const running: ChatEntry = { ...entry("tool:read", "tool", true), tool: { name: "Read", status: "running" } };
  const finished: ChatEntry = { ...running, streaming: false, tool: { name: "Read", status: "failed", output: "Missing file" } };
  const { current, history, scope, setPage } = setup(view([running]), [], () => true);
  try {
    current.value = view([entry("reply")]);
    await nextTick();
    expect(history.following.value).toBe(false);
    expect(history.entries.value[0]).toEqual(running);
    const page = { type: "chat.page" as const, watchId: "watch", agentId: "agent", sessionId: "session", gap: false };
    if (paged) {
      const unknown: ChatEntry = { ...running, streaming: false, tool: { name: "Read", status: "unknown" } };
      setPage({ ...page, before: "cursor", history: { revision: "rev-1", before: "overlap" }, entries: [unknown] });
      await history.loadOlder();
    }
    setPage({ ...page, before: paged ? "overlap" : "cursor",
      history: { revision: "rev-1" }, entries: [entry("earlier"), finished] });
    await history.loadOlder();
    expect(history.entries.value).toEqual([entry("earlier"), finished, entry("reply")]);
  } finally {
    scope.stop();
  }
});

test("a live snapshot cannot turn a saved tool result back into a working step", async () => {
  const running: ChatEntry = { ...entry("tool:read", "tool", true), tool: { name: "Read", status: "running" } };
  const saved: ChatEntry = { ...running, streaming: false, tool: { name: "Read", status: "succeeded", output: "Saved output" } };
  const { current, history, scope, setPage } = setup(view([running]));
  try {
    setPage({ type: "chat.page", watchId: "watch", agentId: "agent", sessionId: "session", before: "cursor", gap: false,
      history: { revision: "rev-1" }, entries: [saved] });
    await history.loadOlder();
    expect(history.entries.value).toEqual([saved]);
    const completed: ChatEntry = { ...saved, tool: { name: "Read", status: "succeeded", output: "Full live output" } };
    current.value = view([completed]);
    await nextTick();
    expect(history.entries.value).toEqual([completed]);
  } finally {
    scope.stop();
  }
});

test("ids loaded by Load older are never fresh", async () => {
  const { current, history, fresh, scope, setPage } = setup(view([entry("a"), entry("b")]));
  await nextTick();
  setPage({ type: "chat.page", watchId: "watch", agentId: "agent", sessionId: "session", before: "cursor", gap: false,
    history: { revision: "rev-1" }, entries: [entry("o1", "user"), entry("o2")] } as unknown as ChatPage);
  await history.loadOlder();
  await nextTick();
  expect(history.entries.value.map(({ id }) => id)).toEqual(["o1", "o2", "a", "b"]);
  expect(fresh()).toEqual([]);
  current.value = view([entry("a"), entry("b"), entry("c")]);
  await nextTick();
  expect(fresh()).toEqual(["c"]);
  scope.stop();
});

test("a confirmed prompt does not enter again after its pending row entered", async () => {
  const { current, pending, history, fresh, scope } = setup(view([entry("a")]));
  await nextTick();
  pending.value = { ...entry("cmd-1", "user"), streaming: true };
  await nextTick();
  expect(fresh()).toEqual(["cmd-1"]);
  history.entered("cmd-1");
  current.value = view([entry("a"), entry("7:cmd-1", "user")]);
  await nextTick();
  expect(fresh()).toEqual([]);
  scope.stop();
});

test("a history reload settles the new ids", async () => {
  const { current, fresh, scope } = setup(view([entry("a")]));
  await nextTick();
  current.value = view([entry("x"), entry("y")], "ready", "rev-2");
  await nextTick();
  expect(fresh()).toEqual([]);
  current.value = view([entry("x"), entry("y"), entry("z")], "ready", "rev-2");
  await nextTick();
  expect(fresh()).toEqual(["z"]);
  scope.stop();
});

test("lane rows present at mount are settled and a lane started later is fresh", async () => {
  const { laneIds, fresh, scope } = setup(view([entry("a")]), ["lane:one"]);
  await nextTick();
  expect(fresh()).toEqual([]);
  laneIds.value = ["lane:one", "lane:two"];
  await nextTick();
  expect(fresh()).toEqual(["lane:two"]);
  scope.stop();
});

test("a view that loads after an error view settles its history", async () => {
  const { current, fresh, scope } = setup(view([], "error"));
  await nextTick();
  current.value = view([entry("a"), entry("b")]);
  await nextTick();
  expect(fresh()).toEqual([]);
  current.value = view([entry("a"), entry("b"), entry("c")]);
  await nextTick();
  expect(fresh()).toEqual(["c"]);
  scope.stop();
});

test("older rows that come back at the top of the view are not fresh", async () => {
  const { current, fresh, scope } = setup(view([entry("b"), entry("c")]));
  await nextTick();
  current.value = view([entry("a"), entry("b"), entry("c"), entry("d")]);
  await nextTick();
  expect(fresh()).toEqual(["d"]);
  scope.stop();
});

function fakeThread(distance: number) {
  const list = { scrollTop: 0, scrollHeight: 1000 + distance, clientHeight: 1000, clientWidth: 600, glides: 0,
    getClientRects: () => [{}], getBoundingClientRect: () => ({ height: list.clientHeight }), scrollTo() { list.glides++; } };
  return list;
}

test("a view that changes only an unshown field makes no scroll write", async () => {
  const { current, history, scope } = setup(view([entry("a")]));
  const list = fakeThread(100);
  let writes = 0;
  let top = 0;
  Object.defineProperty(list, "scrollTop", { get: () => top, set: (next: number) => {
    writes++;
    top = Math.min(next, 100);
  } });
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  list.scrollTop = 90;
  history.scroll();
  list.scrollTop = 98;
  history.scroll();
  expect(history.following.value).toBe(true);
  writes = 0;
  current.value = { ...view([{ ...entry("a"), turnId: "another-turn" }]), revision: 2 };
  await nextTick();
  await nextTick();
  expect(writes).toBe(0);
  scope.stop();
});

test("following catches up after a held resize even when the next view has the same height", async () => {
  const held = ref(false);
  const { current, history, scope } = setup(view([entry("a")]), [], () => held.value);
  const list = fakeThread(100);
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  held.value = true;
  list.clientHeight -= 150;
  resizeCallbacks.get(history.thread.value!)?.();
  expect(list.scrollTop).toBe(100);
  expect(history.following.value).toBe(true);

  held.value = false;
  current.value = { ...view([entry("a")]), revision: 2 };
  await nextTick();
  await nextTick();
  expect(list.scrollTop).toBe(250);
  scope.stop();
});

test("layout anchoring keeps follow while a one pixel upward move leaves it", async () => {
  const { history, scope } = setup(view([entry("a")]));
  const list = fakeThread(100);
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  list.scrollHeight = 1200;
  list.scrollTop = 130;
  history.scroll();
  expect(history.following.value).toBe(true);
  list.scrollHeight = 1201;
  list.scrollTop--;
  history.scroll();
  expect(history.following.value).toBe(false);
  list.scrollTop = 199;
  history.scroll();
  expect(history.following.value).toBe(true);
  scope.stop();
});

test("a glide that never reports its end stops holding follow after a second without scroll events", async () => {
  const { history, scope } = setup(view([entry("a")]));
  const list = fakeThread(2000);
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  list.scrollTop = 0;
  history.jump(true);
  expect(list.glides).toBe(1);
  list.scrollTop = 500;
  history.scroll();
  expect(history.following.value).toBe(true);
  await Bun.sleep(1100);
  expect(history.following.value).toBe(false);
  scope.stop();
});

// Chrome glides a long thread for over a second; a fixed deadline stopped following mid-glide.
test("a glide that is still scrolling keeps following past a second", async () => {
  const { history, scope } = setup(view([entry("a")]));
  const list = fakeThread(20_000);
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  list.scrollTop = 0;
  history.jump(true);
  for (const top of [4000, 8000, 12_000]) {
    await Bun.sleep(400);
    list.scrollTop = top;
    history.scroll();
  }
  // 1.2 s after the jump, 400 ms after the last scroll event.
  expect(history.following.value).toBe(true);
  await Bun.sleep(1100);
  expect(history.following.value).toBe(false);
  scope.stop();
});

test("Jump at the end does not start a glide", async () => {
  const { history, scope } = setup(view([entry("a")]));
  const list = fakeThread(0);
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  history.jump(true);
  expect(list.glides).toBe(0);
  list.scrollHeight = 3000;
  history.scroll();
  expect(history.following.value).toBe(true);
  scope.stop();
});

test("an update held by Details pauses following and counts the unseen rows", async () => {
  const held = ref(false);
  const { current, history, scope } = setup(view([entry("a")]), [], () => held.value);
  held.value = true;
  current.value = view([entry("a"), entry("b"), entry("c", "notice")]);
  await nextTick();
  expect(history.following.value).toBe(false);
  expect(history.newReplies.value).toBe(2);
  held.value = false;
  history.jump();
  expect(history.following.value).toBe(true);
  expect(history.newReplies.value).toBe(0);
  scope.stop();
});

test("a revealed report stays in view through card and viewport resizes until the reader scrolls", async () => {
  const { history, scope } = setup(view([entry("a")]));
  const list = fakeThread(500);
  const reveal: ScrollIntoViewOptions[] = [];
  const row = { isConnected: true, height: 100, get offsetHeight() { return this.height; },
    getBoundingClientRect: () => ({ height: row.height }),
    scrollIntoView: (options: ScrollIntoViewOptions) => reveal.push(options) };
  history.thread.value = list as unknown as HTMLElement;
  await nextTick();
  const report = row as unknown as HTMLElement;
  history.reveal(report);
  row.height = 130.5;
  list.scrollTop = 475.5;
  history.scroll();
  resizeCallbacks.get(report)?.();
  list.clientHeight = 940;
  resizeCallbacks.get(history.thread.value!)?.();
  expect(reveal.map(({ block }) => block)).toEqual(["nearest", "nearest", "nearest"]);
  list.scrollTop = 30;
  history.scroll();
  list.scrollTop = list.scrollHeight;
  history.scroll();
  row.height += 20;
  resizeCallbacks.get(report)?.();
  resizeCallbacks.get(history.thread.value!)?.();
  expect(reveal).toHaveLength(3);
  row.height = list.clientHeight + 1;
  history.reveal(report);
  expect(reveal.at(-1)?.block).toBe("start");
  scope.stop();
});

test("settled ids are pruned to the rows the panel still holds", async () => {
  const { current, history, fresh, scope } = setup(view([entry("a"), entry("b")]));
  await nextTick();
  for (let n = 0; n < 50; n++) {
    current.value = view([entry("x" + n), entry("y" + n)]);
    await nextTick();
  }
  // Following the bottom, the panel holds only the live window: two rows, with no user prompt keys.
  expect(history.settledCount()).toBe(2);
  expect(fresh().length).toBeLessThanOrEqual(2);
  scope.stop();
});
