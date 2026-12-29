import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HolderProjection, type HolderInventory } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { FakeHolder } from "./fake-holder.ts";

const epoch = "21ced0cd-f8d8-4484-9531-b513be6471f8";
const nextEpoch = "21ced0cd-f8d8-4484-9531-b513be6471f9";
const id = "4bae7623-3cc9-4fe3-836d-8dd858e614de";
const grid = { cols: 80, rows: 24 };
const date = "2026-12-02T10:00:00.000Z";
const snapshot: HolderInventory = {
  epoch, seq: 1, admittedThrough: 4, terminals: [{
    terminalId: id, holderEpoch: epoch, spawnOrdinal: 4, cwd: "/test",
    name: "Synthetic shell", startedAt: date, lifecycle: "running", grid,
  }],
};

let dir: string;
let store: StateStore;
let projection: HolderProjection;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lanehouse-holder-"));
  store = new StateStore(dir);
  projection = new HolderProjection(store);
});

afterEach(async () => {
  projection.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

test("holder reconciliation restores orphan metadata and keeps identity through an outage", () => {
  projection.ingest(snapshot);
  const original = store.get("terminal", id)!;
  expect(original).toMatchObject({ id, holderEpoch: epoch, lifecycle: "running", grid });
  expect(store.get("session", original.sessionId)?.title).toBe("Recovered terminal");
  projection.ingest(undefined);
  expect(store.get("terminal", id)).toMatchObject({ sessionId: original.sessionId, lifecycle: "unknown" });
  projection.ingest(snapshot);
  expect(store.get("terminal", id)).toEqual(original);
});

test("only a confirmed generation change or admitted missing ordinal ends an old record", () => {
  projection.ingest(snapshot);
  projection.ingest({ ...snapshot, seq: 2, terminals: [] });
  expect(store.get("terminal", id)).toMatchObject({ lifecycle: "exited", exit: { reason: "inventory_missing" } });
  const secondId = crypto.randomUUID();
  projection.ingest({
    ...snapshot, seq: 3, admittedThrough: 5,
    terminals: [{ ...snapshot.terminals[0]!, terminalId: secondId, spawnOrdinal: 5 }],
  });
  projection.ingest({ epoch: nextEpoch, seq: 0, terminals: [], admittedThrough: 0 });
  expect(store.get("terminal", secondId)).toMatchObject({ lifecycle: "exited", exit: { reason: "holder_lost" } });
  projection.ingest(snapshot);
  expect(projection.current()?.epoch).toBe(nextEpoch);
});

test("a fresh server identifies a shell lost with the old holder epoch", () => {
  projection.ingest(snapshot);
  projection.close();
  store.close();
  store = new StateStore(dir);
  projection = new HolderProjection(store);
  projection.ingest({ epoch: nextEpoch, seq: 0, terminals: [], admittedThrough: 0 });
  expect(store.get("terminal", id)).toMatchObject({ lifecycle: "exited", exit: { reason: "holder_lost" } });
});

test.each(["running", "stopping"] as const)(
  "a previously %s terminal returns to the roster after one omitted inventory",
  async (lifecycle) => {
    const holder = new FakeHolder();
    holder.epoch = epoch;
    projection = new HolderProjection(store, holder);
    const running = await holder.spawn({
      terminalId: id, holderEpoch: epoch, spawnOrdinal: 4, cwd: "/test",
      name: "Synthetic shell", grid, argv: ["/bin/sh"],
    });
    const original = await holder.inventory();
    projection.ingest({ ...original, terminals: [{ ...running, lifecycle }] });
    const session = store.get("terminal", id)?.sessionId;
    projection.ingest({ ...original, seq: original.seq + 1, terminals: [] });
    projection.ingest({ ...original, seq: original.seq + 2 });
    await Bun.sleep(0);
    expect(holder.terms.get(id)?.lifecycle).toBe("running");
    expect(store.activeTerminals()).toEqual([expect.objectContaining({ id, lifecycle: "running", sessionId: session })]);
    expect(store.snapshot().rows).toContainEqual({
      entity: "terminal", value: expect.objectContaining({ id, lifecycle: "running" }),
    });
  },
);

test("holder reconnect increases its jittered delay and resets it after a healthy watch", async () => {
  const holder = new FakeHolder();
  holder.available = false;
  projection = new HolderProjection(store, holder);
  const random = spyOn(Math, "random").mockReturnValue(0.5);
  const timer = spyOn(globalThis, "setTimeout");
  const retry = async () => {
    const callback = timer.mock.calls.at(-1)?.[0];
    if (typeof callback !== "function") throw new Error("Expected a reconnect callback");
    clearTimeout(timer.mock.results.at(-1)?.value as ReturnType<typeof setTimeout> | undefined);
    callback();
    await Bun.sleep(0);
  };
  try {
    await projection.start();
    for (let i = 0; i < 7; i++) await retry();
    expect(timer.mock.calls.map(([, delay]) => delay)).toEqual([187, 375, 750, 1500, 3000, 6000, 7500, 7500]);
    holder.available = true;
    await retry();
    holder.disconnect();
    expect(timer.mock.calls.at(-1)?.[1]).toBe(187);
  } finally {
    timer.mockRestore();
    random.mockRestore();
  }
});
