import { expect, test } from "bun:test";
import type { Entity, Lane, Status } from "@lanehouse/contracts";
import { arrangeChats, countChats, lanePhrase, projectChats, type Chat } from "../src/chats/model.ts";
import { GUARD_MS, groupMoves, rowGuard } from "../src/chats/row-moves.ts";

// One order and one set of groups for Home and the sidebar, and what counts as a row that moved.
const projectId = crypto.randomUUID();
const worktreeId = crypto.randomUUID();
const at = (minute: number) => `2026-12-22T12:${String(minute).padStart(2, "0")}:00.000Z`;
let minute = 0;
type Made = { title: string; agentId: string; rows: Entity[] };
function chat(title: string, status: Status["value"], extra: { seen?: boolean; failed?: boolean; minute?: number } = {}): Made {
  const id = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  const stamp = at(extra.minute ?? minute++);
  return { title, agentId, rows: [
    { entity: "session", value: { id, title, projectId, worktreeId, createdAt: stamp, updatedAt: stamp,
      ...(extra.seen !== undefined && { latestReply: { agentId, turnId: crypto.randomUUID(), seen: extra.seen } }) } },
    { entity: "agent", value: { id: agentId, sessionId: id, worktreeId, role: "chat", profile: "conversation", mode: "protocol", capabilities: [],
      status: { value: status, source: "lifecycle", observedAt: stamp, ...(extra.failed && { reason: "failed" }) } } },
  ] };
}
function lane(title: string, state: Lane["state"], extra: Partial<Lane> = {}, status: Status["value"] = "ready"): Made {
  const made = chat(title, status);
  const session = made.rows[0]!.value as { id: string; createdAt: string };
  made.rows.push({ entity: "lane", value: { id: made.agentId, sessionId: session.id, projectId, worktreeId, title, role: "build",
    provider: "claude", state, startedAt: session.createdAt, ...extra } });
  return made;
}
const report = (kind: "DONE" | "CHECKPOINT" | "BLOCKED") => ({ report: { kind, word: kind, line: `STATUS: ${kind}` } });
const rosterOf = (...made: Made[]) => projectChats([
  { entity: "project", value: { id: projectId, root: "/tmp/garden" } },
  { entity: "worktree", value: { id: worktreeId, projectId, root: "/tmp/garden" } }, ...made.flatMap(({ rows }) => rows)]);
const arranged = (...made: Made[]) => arrangeChats(rosterOf(...made).chats.values());
const titles = (chats: readonly Chat[]) => chats.map(({ title }) => title);

test("rows go by urgency: blocked, asks you, stopped, finished, working, idle", () => {
  const { rows, groups } = arranged(
    chat("idle", "ready", { seen: true }), lane("working", "working", {}, "working"), lane("done", "reported", report("DONE")),
    lane("stopped", "stopped"), lane("asks", "waiting_on_you", {}, "waiting_question"), lane("blocked", "reported", report("BLOCKED")));
  expect(titles(rows)).toEqual(["blocked", "asks", "stopped", "done", "working", "idle"]);
  expect(titles(groups.needs)).toEqual(["blocked", "asks", "stopped"]);
  expect(titles(groups.finished)).toEqual(["done"]);
  expect(titles(groups.working)).toEqual(["working"]);
  expect(titles(groups.idle)).toEqual(["idle"]);
});

test("a checkpoint asks you, a lane that ended without a STATUS line is with the stopped ones", () => {
  expect(titles(arranged(lane("silent", "ended_without_status"), lane("checkpoint", "reported", report("CHECKPOINT")),
    lane("blocked", "reported", report("BLOCKED"))).rows)).toEqual(["blocked", "checkpoint", "silent"]);
});

test("a lane whose report asks something of you keeps its rank when its queue is paused", () => {
  const made = [lane("asks", "waiting_on_you", {}, "waiting_question"), lane("checkpoint", "reported", report("CHECKPOINT")),
    lane("stopped", "stopped"), lane("later checkpoint", "reported", report("CHECKPOINT"))];
  const chats = projectChats([{ entity: "project", value: { id: projectId, root: "/tmp/garden" } },
    { entity: "worktree", value: { id: worktreeId, projectId, root: "/tmp/garden" } }, ...made.flatMap(({ rows }) => rows)],
  { paused: made.map(({ agentId }) => agentId) }).chats.values();
  expect(titles(arrangeChats(chats).rows)).toEqual(["asks", "checkpoint", "later checkpoint", "stopped"]);
});

test("equal lanes keep the order they started in, equal chats show the newest first, and lanes come before chats", () => {
  const made = [chat("old chat", "ready", { minute: 1 }), chat("new chat", "ready", { minute: 9 }), lane("first", "reported", report("DONE")),
    lane("second", "reported", report("DONE")), chat("unread", "ready", { seen: false })];
  expect(titles(arranged(...made).rows)).toEqual(["first", "second", "unread", "new chat", "old chat"]);
  expect(titles(arranged(...made.toReversed()).rows)).toEqual(["first", "second", "unread", "new chat", "old chat"]);
});

test("a lane another lane started stays under it, and the pair goes by the more urgent of the two", () => {
  const parent = lane("parent", "working", {}, "working");
  const made = [parent, lane("quiet child", "reported", { ...report("DONE"), parentAgentId: parent.agentId }),
    lane("asking child", "waiting_on_you", { parentAgentId: parent.agentId }, "waiting_question"), lane("other", "stopped")];
  const { rows, groups } = arranged(...made);
  expect(titles(rows)).toEqual(["parent", "asking child", "quiet child", "other"]);
  // Home has no pairs: there each lane is in its own group.
  expect(titles(groups.needs)).toEqual(["asking child", "other"]);
});

test("a standalone chat whose conversation failed needs you, also in the counts", () => {
  const failed = rosterOf(chat("failed", "unknown", { failed: true }), chat("fine", "ready"));
  expect(titles(arrangeChats(failed.chats.values()).groups.needs)).toEqual(["failed"]);
  expect(countChats(failed.chats.values())).toEqual({ needs: 1, working: 0, idle: 1 });
  expect(lanePhrase(arrangeChats(failed.chats.values()).groups.needs[0]!)).toBe("Stopped");
});

test("the guard holds a row whose place changed by itself, for half a second", () => {
  let now = 1000;
  const guard = rowGuard(() => now);
  guard.update(["a", "b", "c"], "open");
  expect(guard.holds("a")).toBe(false);
  guard.update(["b", "a", "c"], "open");
  expect(["a", "b", "c"].map(guard.holds)).toEqual([true, true, false]);
  now += GUARD_MS - 1;
  expect(guard.holds("a")).toBe(true);
  now += 1;
  expect(guard.holds("a")).toBe(false);
});

test("a row that arrives, and the rows it pushes down, are held too", () => {
  const guard = rowGuard(() => 1000);
  guard.update(["a", "b"], "open");
  guard.update(["a", "new", "b"], "open");
  expect(["a", "new", "b"].map(guard.holds)).toEqual([false, true, true]);
});

test("your own fold or search holds nothing", () => {
  const guard = rowGuard(() => 1000);
  guard.update(["a", "b", "c"], "all open");
  guard.update(["c"], "a and b folded");
  expect(guard.holds("c")).toBe(false);
  guard.update(["c", "a"], "a and b folded");
  expect(guard.holds("a")).toBe(true);
});

test("the first rows after an empty list hold nothing", () => {
  const guard = rowGuard(() => 1000);
  guard.update([], "open");
  guard.update(["a", "b"], "open");
  expect(guard.holds("a")).toBe(false);
});

// A row is marked only when a chat it already knew changes group, never on first sight.
const shown = () => false;

test("the first rows only seed the map, so a load or reload marks nothing", () => {
  const seen = new Map<string, string>();
  expect([...groupMoves(seen, [["a", "working"], ["b", "idle"]], shown)]).toEqual([]);
  expect([...seen]).toEqual([["a", "working"], ["b", "idle"]]);
});

test("a known chat that changes group is marked once", () => {
  const seen = new Map([["a", "working"], ["b", "idle"]]);
  expect([...groupMoves(seen, [["a", "idle"], ["b", "idle"]], shown)]).toEqual(["a"]);
  expect([...groupMoves(seen, [["a", "idle"], ["b", "idle"]], shown)]).toEqual([]);
});

test("a chat seen for the first time is not marked", () => {
  const seen = new Map([["a", "working"]]);
  expect([...groupMoves(seen, [["a", "working"], ["c", "needs"]], shown)]).toEqual([]);
  expect(seen.get("c")).toBe("needs");
});

test("a move into a hidden group is remembered but not marked", () => {
  const seen = new Map([["a", "working"]]);
  expect([...groupMoves(seen, [["a", "idle"]], (group) => group === "idle")]).toEqual([]);
  expect(seen.get("a")).toBe("idle");
});

test("a chat missing from the rows keeps its last group", () => {
  const seen = new Map([["a", "working"], ["b", "needs"]]);
  expect([...groupMoves(seen, [["b", "needs"]], shown)]).toEqual([]);
  expect([...groupMoves(seen, [["a", "idle"], ["b", "needs"]], shown)]).toEqual(["a"]);
});

test("a row the page moved itself holds nothing, but a move that comes with it still counts", () => {
  const guard = rowGuard(() => 1000);
  guard.update(["mine", "a", "b", "c"], "open");
  guard.update(["a", "b", "mine", "c"], "open", ["mine"]);
  expect(["mine", "a", "b", "c"].map(guard.holds)).toEqual([false, false, false, false]);
  guard.update(["mine", "b", "a", "c"], "open", ["mine"]);
  // "b" is where it was, so a click there is meant for it.
  expect(["mine", "a", "b", "c"].map(guard.holds)).toEqual([false, true, false, false]);
});

test("an action of yours counts once, when its row moves", () => {
  const guard = rowGuard(() => 1000);
  guard.update(["a", "b", "c"], "open");
  guard.expect("a");
  guard.update(["a", "b", "c"], "open");
  guard.update(["b", "c", "a"], "open");
  expect(["a", "b", "c"].map(guard.holds)).toEqual([false, false, false]);
  guard.update(["a", "b", "c"], "open");
  expect(guard.holds("b")).toBe(true);
  // A chat you closed takes its row with it.
  const closing = rowGuard(() => 1000);
  closing.update(["a", "b"], "open");
  closing.expect("a");
  closing.update(["b"], "open");
  expect(closing.holds("b")).toBe(false);
});

test("a row that is back where it was is not held any more", () => {
  const guard = rowGuard(() => 1000);
  guard.update(["a", "b"], "open");
  guard.update(["b", "a"], "open");
  expect(guard.holds("a")).toBe(true);
  guard.update(["a", "b"], "open");
  expect(["a", "b"].map(guard.holds)).toEqual([false, false]);
});
