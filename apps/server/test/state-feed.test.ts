import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Cursor, ServerMessage } from "../../../packages/contracts/src/index.ts";
import { StateDelivery } from "../src/state-feed.ts";
import { StateStore } from "../src/store.ts";
import { createSession } from "../src/workspace.ts";

let dir: string;
let store: StateStore;
let now: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lanehouse-feed-"));
  store = new StateStore(dir, { feedCount: 3 });
  now = 0;
});
afterEach(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

function commit(title: string) {
  return store.write(() => createSession(store, "/workspace", "/workspace", title));
}

function peer(cursor?: Cursor) {
  const frames: ServerMessage[] = [];
  const codes: number[] = [];
  const delivery = new StateDelivery(store, {
    send(frame) { frames.push(frame); return Buffer.byteLength(JSON.stringify(frame)); },
    close(code) { codes.push(code); },
  }, () => now);
  delivery.start(cursor);
  return { frames, codes, delivery };
}

function finishSnapshot(client: ReturnType<typeof peer>) {
  const initial = client.frames.find((frame) => frame.type === "state.snapshot.begin")!;
  for (const frame of client.frames) {
    if (frame.type === "state.snapshot.part") client.delivery.ackPart(frame.snapshotId, frame.part);
  }
  client.delivery.ack(initial.cursor.streamId, initial.cursor.afterSeq);
  return initial.cursor;
}

test("a commit during the snapshot is delivered after ready in sequence", () => {
  const first = commit("Initial");
  const client = peer();
  const second = commit("During snapshot");
  const cursor = finishSnapshot(client);
  expect(cursor.afterSeq).toBe(1);
  expect(client.frames.map((frame) => frame.type)).toEqual([
    "state.snapshot.begin", "state.snapshot.part", "state.snapshot.end", "state.ready", "state.change",
  ]);
  expect(client.frames[1]).toMatchObject({ rows: expect.arrayContaining([{ entity: "session", value: first }]) });
  expect(client.frames[4]).toMatchObject({ seq: 2, changes: [{ kind: "upsert", row: { entity: "session", value: second } }] });
});

test("warm reconnect resumes exclusively after the applied cursor and falls back after pruning", () => {
  commit("Initial");
  const cursor = store.snapshot().cursor;
  commit("Two");
  commit("Three");
  const warm = peer(cursor);
  expect(warm.frames).toMatchObject([{ type: "state.change", seq: 2 }, { type: "state.change", seq: 3 }]);
  warm.delivery.ack(cursor.streamId, 3);
  expect(warm.frames.at(-1)).toMatchObject({ type: "state.ready", cursor: { afterSeq: 3 } });
  commit("Four");
  commit("Five");
  const cold = peer(cursor);
  expect(cold.frames[0]).toEqual({ type: "state.reset", reason: "pruned" });
  expect(finishSnapshot(cold).afterSeq).toBe(5);
  expect(cold.frames.at(-1)).toMatchObject({ type: "state.ready" });
});

test("a stalled metadata client can reconnect without impeding a healthy peer", () => {
  commit("Initial");
  const stalled = peer();
  const healthy = peer();
  const cursor = finishSnapshot(healthy);
  commit("Second");
  healthy.delivery.pump();
  expect(healthy.frames.at(-1)).toMatchObject({ type: "state.change", seq: 2 });
  now = 5001;
  stalled.delivery.pump();
  expect(stalled.codes).toEqual([1013]);
  expect(stalled.frames).toHaveLength(2);
  expect(peer(cursor).frames[0]).toMatchObject({ type: "state.change", seq: 2 });
});

test("a metadata cursor ahead of the head resets", () => {
  const cursor = store.snapshot().cursor;
  const client = peer({ ...cursor, afterSeq: cursor.afterSeq + 1 });
  expect(client.frames[0]).toEqual({ type: "state.reset", reason: "ahead" });
});

test("retained changes beyond the replay budget trigger a snapshot", () => {
  const cursor = store.snapshot().cursor;
  commit("Retained change");
  const size = spyOn(store, "changeBytes").mockReturnValue(1024 * 1024 + 1);
  try {
    expect(peer(cursor).frames[0]).toEqual({ type: "state.reset", reason: "replay_limit" });
  } finally {
    size.mockRestore();
  }
});

test("a metadata ACK cannot advance beyond the last sent change", () => {
  const cursor = store.snapshot().cursor;
  const client = peer(cursor);
  client.delivery.ack(cursor.streamId, cursor.afterSeq + 1);
  expect(client.frames.at(-1)).toEqual({ type: "error", code: "INVALID_CURSOR" });
  expect(client.codes).toEqual([1008]);
});

test("a snapshot ACK cannot skip the part that the server sent", () => {
  commit("Snapshot row");
  const client = peer();
  const begin = client.frames.find((frame) => frame.type === "state.snapshot.begin")!;
  expect(client.frames[1]).toMatchObject({ type: "state.snapshot.part", part: 0 });
  client.delivery.ackPart(begin.snapshotId, 1);
  expect(client.frames.at(-1)).toEqual({ type: "error", code: "INVALID_CURSOR" });
  expect(client.codes).toEqual([1008]);
});

test("a missing interior feed sequence closes the metadata stream", () => {
  const cursor = store.snapshot().cursor;
  commit("Missing change");
  commit("Retained change");
  const tail = store.changes(1, 16);
  const changes = spyOn(store, "changes").mockReturnValue(tail);
  try {
    const client = peer(cursor);
    expect(client.frames[0]).toEqual({ type: "error", code: "INVALID_CURSOR" });
    expect(client.codes).toEqual([1008]);
  } finally {
    changes.mockRestore();
  }
});

test("a cursor below retention resets as pruned even outside the replay budget", () => {
  const cursor = store.snapshot().cursor;
  const size = spyOn(store, "changeBytes").mockReturnValue(1024 * 1024 + 1);
  const head = spyOn(store, "head").mockReturnValue({ ...store.head(), seq: 1001, prunedThrough: 1 });
  try {
    expect(peer(cursor).frames[0]).toEqual({ type: "state.reset", reason: "pruned" });
  } finally {
    head.mockRestore();
    size.mockRestore();
  }
});

test("retention advancing beyond an in-progress snapshot resets the stream", () => {
  const client = peer();
  for (let i = 0; i < 4; i++) commit("During snapshot " + i);
  client.delivery.pump();
  expect(client.frames).toContainEqual({ type: "state.reset", reason: "pruned" });
  expect(client.frames.filter((frame) => frame.type === "state.snapshot.begin")).toHaveLength(2);
});
