import { expect, test } from "bun:test";
import type { WorktreeChanges } from "@lanehouse/contracts";
import { effectScope, nextTick, ref } from "vue";
import type { ConnectionState } from "../src/runtime.ts";
import type { Chat } from "../src/chats/model.ts";
import { createChanges, hasChanges, useChangesOf } from "../src/chats/use-changes.ts";

// When the page reads what chats changed, and that it asks for one at a time.
const read = (files: number): WorktreeChanges => ({ state: "read", files, uncommitted: 0, added: files, deleted: 0, list: [] });

function fakeRuntime() {
  const asked: { id: string; answer: (result?: WorktreeChanges) => Promise<void> }[] = [];
  let connection: ConnectionState = "live";
  let open = 0;
  let most = 0;
  return {
    asked, most: () => most, disconnect: () => { connection = "reconnecting"; },
    ids: () => asked.map(({ id }) => id),
    get state() { return { connection, rows: [] }; },
    readChanges(id: string) {
      most = Math.max(most, ++open);
      const { promise, resolve } = Promise.withResolvers<WorktreeChanges | undefined>();
      asked.push({ id, answer: async (result) => {
        open--;
        resolve(result);
        await promise;
        await Promise.resolve();
      } });
      return promise;
    },
  };
}

test("the page asks for one folder at a time, a waiting one only once, and the one in the panel first", async () => {
  const runtime = fakeRuntime();
  const changes = createChanges(runtime);
  for (const id of ["a", "b", "c", "b", "c"]) changes.read(id);
  changes.read("c", true);
  expect(runtime.ids()).toEqual(["a"]);
  // A folder that is being read may have changed since: it is read once more.
  changes.read("a");
  changes.read("a");
  for (let i = 0; i < 4; i++) await runtime.asked[i]!.answer(read(i));
  expect(runtime.ids()).toEqual(["a", "c", "b", "a"]);
  expect(runtime.most()).toBe(1);
  // The queue starts again after it ran empty.
  changes.read("b");
  expect(runtime.ids()).toHaveLength(5);
});

test("the last answer stays while a folder is read again; no answer is said, and offline it stands", async () => {
  const runtime = fakeRuntime();
  const changes = createChanges(runtime);
  changes.read("a");
  expect(changes.answers.get("a")).toBeUndefined();
  await runtime.asked[0]!.answer(read(3));
  changes.read("a");
  expect(changes.answers.get("a")).toEqual(read(3));
  await runtime.asked[1]!.answer();
  expect(changes.answers.get("a")).toMatchObject({ state: "unavailable" });
  changes.read("a");
  await runtime.asked[2]!.answer(read(4));
  changes.read("a");
  runtime.disconnect();
  await runtime.asked[3]!.answer();
  expect(changes.answers.get("a")).toEqual(read(4));
});

const chat = (id: string, change: Partial<Chat> = {}) => ({ id, worktreeId: `w-${id}`, status: "ready", agents: [], terminals: [], worktree: true, ...change }) as unknown as Chat;

test("a shown chat is read at once, when a turn ends, when Lanehouse commits and when the connection is back; never while it works", async () => {
  const chats = ref([chat("one")]);
  const live = ref(true);
  const asked: string[] = [];
  const changes = { answers: new Map(), reading: ref<string>(), read: (id: string) => { asked.push(id); } };
  const scope = effectScope();
  const warn = console.warn;
  // Outside a component there is no mount to listen for the window's focus on; components.test.ts covers that.
  console.warn = () => {};
  scope.run(() => useChangesOf(() => changes, () => chats.value, () => live.value));
  console.warn = warn;
  const next = async (work: () => void) => {
    asked.length = 0;
    work();
    await nextTick();
    return [...asked];
  };
  expect(asked).toEqual(["w-one"]);
  expect(await next(() => { chats.value = [chat("one", { title: "Renamed" })]; })).toEqual([]);
  expect(await next(() => { chats.value = [chat("one", { status: "working" })]; })).toEqual([]);
  expect(await next(() => { chats.value = [chat("one")]; })).toEqual(["w-one"]);
  expect(await next(() => { chats.value = [chat("one", { commit: "845dc49" })]; })).toEqual(["w-one"]);
  // A lane that is at work when the table opens is read too, and one that joins later alone.
  expect(await next(() => { chats.value = [chat("one", { commit: "845dc49" }), chat("two", { status: "working" })]; })).toEqual(["w-two"]);
  expect(await next(() => { live.value = false; })).toEqual([]);
  expect(await next(() => { live.value = true; })).toEqual(["w-one", "w-two"]);
  scope.stop();
});

test("lanes, and chats in a worktree Lanehouse made, have Changes; other chats do not", () => {
  expect(hasChanges(undefined)).toBe(false);
  expect(hasChanges(chat("a", { worktree: undefined }))).toBe(false);
  expect(hasChanges(chat("a"))).toBe(true);
  expect(hasChanges(chat("a", { worktree: undefined, lane: {} as Chat["lane"] }))).toBe(true);
});

