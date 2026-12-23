import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodeTerminalOutput, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { TerminalDelivery, TerminalLeases } from "../src/terminal-stream.ts";
import { FakeHolder } from "./fake-holder.ts";

async function withTerminal(
  verify: (fixture: {
    holder: FakeHolder; projection: HolderProjection;
    target: { holderEpoch: string; terminalId: string };
    viewer: () => { delivery: TerminalDelivery; frames: ServerMessage[]; closes: number[] };
  }) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-viewer-"));
  const holder = new FakeHolder();
  const store = new StateStore(directory);
  const projection = new HolderProjection(store, holder);
  const target = { holderEpoch: holder.epoch, terminalId: crypto.randomUUID() };
  const leases = new TerminalLeases();
  const viewers: TerminalDelivery[] = [];
  const viewer = () => {
    const frames: ServerMessage[] = [];
    const closes: number[] = [];
    const delivery = new TerminalDelivery(projection, leases, {
      send(frame) { frames.push(frame); return Buffer.byteLength(JSON.stringify(frame)); },
      binary(frame) { return frame.byteLength; },
      close(code) { closes.push(code); },
    });
    viewers.push(delivery);
    return { delivery, frames, closes };
  };
  try {
    await holder.spawn({ ...target, spawnOrdinal: 1, cwd: directory, name: "Shell",
      argv: ["/bin/sh"], grid: { cols: 80, rows: 24 } });
    await projection.start();
    await verify({ holder, projection, target, viewer });
  } finally {
    for (const delivery of viewers) delivery.close();
    projection.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("a gap in holder output retires the terminal subscription", async () => {
  await withTerminal(async ({ holder, target, viewer }) => {
    holder.output(target.terminalId, Uint8Array.of(1));
    const attach = holder.attach.bind(holder);
    const fault = spyOn(holder, "attach").mockImplementation(async (...args) => ({
      ...await attach(...args),
      async read() { return [{ kind: "output", seq: 2, bytes: Uint8Array.of(2) }]; },
    }));
    try {
      const { delivery, frames } = viewer();
      await delivery.attach({ type: "terminal.attach", ...target, access: "observe" });
      expect(frames.at(-1)).toEqual({ type: "terminal.resync", reason: "gap", subscriptionId: 1 });
    } finally {
      fault.mockRestore();
    }
  });
});

test("a terminal ACK cannot advance past the last output sent", async () => {
  await withTerminal(async ({ target, viewer }) => {
    const { delivery, closes } = viewer();
    await delivery.attach({ type: "terminal.attach", ...target, access: "observe" });
    delivery.ack(1, 1);
    expect(closes).toEqual([1008]);
  });
});

test("the server waits for the holder's live frame before announcing live", async () => {
  await withTerminal(async ({ holder, target, viewer }) => {
    const attach = holder.attach.bind(holder);
    let ready = false;
    const fixture = spyOn(holder, "attach").mockImplementation(async (...args) => ({
      ...await attach(...args), replayReady: () => ready,
    }));
    try {
      const { delivery, frames } = viewer();
      await delivery.attach({ type: "terminal.attach", ...target, access: "observe" });
      expect(frames.map((frame) => frame.type)).toEqual(["terminal.attached"]);
      ready = true;
      await delivery.pump();
      expect(frames.at(-1)).toMatchObject({ type: "terminal.live", control: false });
    } finally { fixture.mockRestore(); }
  });
});

test("a refused holder claim leaves the viewer read-only until the holder grants control", async () => {
  await withTerminal(async ({ holder, target, viewer }) => {
    const attach = holder.attach.bind(holder);
    let grant = false;
    const fixture = spyOn(holder, "attach").mockImplementation(async (...args) => ({
      ...await attach(...args), claimControl: async () => grant,
    }));
    try {
      const { delivery, frames } = viewer();
      await delivery.attach({ type: "terminal.attach", ...target, access: "control" });
      expect(frames.at(-1)).toMatchObject({ type: "terminal.live", control: false });
      expect(delivery.canControl(target, 1)).toBe(false);
      grant = true;
      await delivery.pump();
      expect(frames.at(-1)).toMatchObject({ type: "terminal.control", control: true });
      expect(delivery.canControl(target, 1)).toBe(true);
    } finally { fixture.mockRestore(); }
  });
});

test("a new holder epoch retires the previous terminal subscription", async () => {
  await withTerminal(async ({ holder, target, viewer }) => {
    const { delivery, frames } = viewer();
    await delivery.attach({ type: "terminal.attach", ...target, access: "control" });
    holder.replace();
    await delivery.pump();
    expect(frames.at(-1)).toEqual({ type: "terminal.resync", reason: "holder_lost", subscriptionId: 1 });
  });
});

test("controller detach grants the lease to waiting viewers in order", async () => {
  await withTerminal(async ({ target, viewer }) => {
    const first = viewer();
    const second = viewer();
    const third = viewer();
    const observer = viewer();
    for (const { delivery } of [first, second, third]) {
      await delivery.attach({ type: "terminal.attach", ...target, access: "control" });
    }
    await observer.delivery.attach({ type: "terminal.attach", ...target, access: "observe" });
    expect(first.delivery.canControl(target, 1)).toBe(true);
    expect(second.delivery.canControl(target, 1)).toBe(false);
    expect(third.delivery.canControl(target, 1)).toBe(false);
    first.delivery.detach(1);
    await second.delivery.pump();
    expect(second.frames.at(-1)).toMatchObject({ type: "terminal.control", subscriptionId: 1, control: true });
    expect(second.delivery.canControl(target, 1)).toBe(true);
    expect(third.delivery.canControl(target, 1)).toBe(false);
    second.delivery.detach(1);
    await third.delivery.pump();
    expect(third.frames.at(-1)).toMatchObject({ type: "terminal.control", subscriptionId: 1, control: true });
    expect(third.delivery.canControl(target, 1)).toBe(true);
    expect(observer.delivery.canControl(target, 1)).toBe(false);
  });
});

test("a waiting viewer receives control when its terminal starts running", async () => {
  await withTerminal(async ({ holder, projection, target, viewer }) => {
    const descriptor = holder.terms.get(target.terminalId)!;
    descriptor.lifecycle = "starting";
    projection.ingest(await holder.inventory());
    const { delivery, frames } = viewer();
    await delivery.attach({ type: "terminal.attach", ...target, access: "control" });
    expect(frames.at(-1)).toMatchObject({ type: "terminal.live", control: false });
    expect(delivery.canControl(target, 1)).toBe(false);
    descriptor.lifecycle = "running";
    projection.ingest(await holder.inventory());
    await delivery.pump();
    expect(frames.at(-1)).toMatchObject({ type: "terminal.control", subscriptionId: 1, control: true });
    expect(delivery.canControl(target, 1)).toBe(true);
  });
});

test("a later waiter cannot take a free lease before the head of the queue", async () => {
  await withTerminal(async ({ holder, projection, target, viewer }) => {
    const descriptor = holder.terms.get(target.terminalId)!;
    descriptor.lifecycle = "starting";
    projection.ingest(await holder.inventory());
    const first = viewer();
    const second = viewer();
    for (const { delivery } of [first, second]) {
      await delivery.attach({ type: "terminal.attach", ...target, access: "control" });
      expect(delivery.canControl(target, 1)).toBe(false);
    }
    descriptor.lifecycle = "running";
    projection.ingest(await holder.inventory());
    await second.delivery.pump();
    expect(second.delivery.canControl(target, 1)).toBe(false);
    await first.delivery.pump();
    expect(first.frames.at(-1)).toMatchObject({ type: "terminal.control", control: true });
    expect(first.delivery.canControl(target, 1)).toBe(true);
  });
});

test("an attachment claiming no reset must honor the requested replay cursor", async () => {
  await withTerminal(async ({ holder, target, viewer }) => {
    holder.output(target.terminalId, Uint8Array.of(1));
    holder.output(target.terminalId, Uint8Array.of(2));
    const attach = holder.attach.bind(holder);
    const fault = spyOn(holder, "attach").mockImplementation(async (...args) => ({
      ...await attach(...args), afterSeq: 1,
    }));
    try {
      const { delivery, frames } = viewer();
      await delivery.attach({ type: "terminal.attach", ...target, access: "observe", afterSeq: 0 });
      expect(frames).toEqual([{ type: "error", code: "UNAVAILABLE" }]);
    } finally {
      fault.mockRestore();
    }
  });
});

test("terminal replay preserves binary bytes, grid, exit and controller authority", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-terminal-"));
  const store = new StateStore(dir);
  const holder = new FakeHolder();
  const projection = new HolderProjection(store, holder);
  const target = { holderEpoch: holder.epoch, terminalId: crypto.randomUUID() };
  const frames: (ServerMessage | Uint8Array)[] = [];
  const live = new TerminalDelivery(projection, new TerminalLeases(), {
    send(frame) { frames.push(frame); return Buffer.byteLength(JSON.stringify(frame)); },
    binary(frame) { frames.push(frame); return frame.byteLength; },
    close() { throw new Error("Unexpected close"); },
  });
  try {
    await holder.spawn({ ...target, spawnOrdinal: 1, cwd: dir, argv: ["/bin/sh"],
      name: "Shell", grid: { cols: 80, rows: 24 } });
    holder.output(target.terminalId, Uint8Array.of(0, 255));
    await holder.resize(target, { cols: 88, rows: 25 });
    await projection.start();
    await live.attach({ type: "terminal.attach", ...target, access: "control" });
    await live.pump();
    expect(frames[0]).toMatchObject({ type: "terminal.attached", grid: { cols: 80, rows: 24 }, throughSeq: 2 });
    const first = frames[1] as Uint8Array;
    expect(decodeTerminalOutput(first)).toEqual({ subscriptionId: 1, seq: 1, bytes: Uint8Array.of(0, 255) });
    expect(frames[2]).toMatchObject({ type: "terminal.resize", seq: 2, grid: { cols: 88, rows: 25 } });
    expect(live.canControl(target, 1)).toBe(false);
    live.ack(1, 2);
    await live.pump();
    expect(live.canControl(target, 1)).toBe(true);
    holder.output(target.terminalId, Uint8Array.of(7));
    await holder.stop(target);
    await live.pump();
    expect(decodeTerminalOutput(frames.at(-2) as Uint8Array).seq).toBe(3);
    expect(frames.at(-1)).toMatchObject({ type: "terminal.exit", seq: 4 });
    expect(live.canControl(target, 1)).toBe(false);
  } finally {
    live.close();
    projection.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("terminal credit isolates a stalled viewer and allows cursor-based recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-terminal-credit-"));
  const holder = new FakeHolder();
  const target = { holderEpoch: holder.epoch, terminalId: crypto.randomUUID() };
  const store = new StateStore(dir);
  const projection = new HolderProjection(store, holder);
  const leases = new TerminalLeases();
  let time = 0;
  const makeViewer = () => {
    const frames: ServerMessage[] = [];
    const output: Uint8Array[] = [];
    const delivery = new TerminalDelivery(projection, leases, {
      send(frame) { frames.push(frame); return Buffer.byteLength(JSON.stringify(frame)); },
      binary(frame) { output.push(frame); return frame.byteLength; },
      close() { throw new Error("Unexpected socket close"); },
    }, () => time);
    return { frames, output, delivery };
  };
  const stalled = makeViewer();
  const healthy = makeViewer();
  try {
    await holder.spawn({ ...target, spawnOrdinal: 1, cwd: dir, argv: ["/bin/sh"],
      name: "Shell", grid: { cols: 80, rows: 24 } });
    await projection.start();
    await stalled.delivery.attach({ type: "terminal.attach", ...target, access: "control" });
    await healthy.delivery.attach({ type: "terminal.attach", ...target, access: "observe" });
    for (let seq = 1; seq <= 20; seq++) {
      holder.output(target.terminalId, new Uint8Array(16384).fill(seq));
      await healthy.delivery.pump();
      healthy.delivery.ack(1, seq);
    }
    await stalled.delivery.pump();
    expect(healthy.output).toHaveLength(20);
    const queued = stalled.output.reduce((bytes, frame) => bytes + frame.byteLength, 0);
    expect(queued).toBeGreaterThan(240 * 1024);
    expect(queued).toBeLessThanOrEqual(256 * 1024);
    time = 5001;
    await stalled.delivery.pump();
    expect(stalled.frames.at(-1)).toEqual({ type: "terminal.resync", reason: "slow", subscriptionId: 1 });
    expect(stalled.delivery.canControl(target, 1)).toBe(false);
    await stalled.delivery.attach({ type: "terminal.attach", ...target, access: "control", afterSeq: 14 });
    expect(stalled.frames.find((frame) => frame.type === "terminal.attached" && frame.subscriptionId === 2))
      .toMatchObject({ reset: false, afterSeq: 14, throughSeq: 20 });
    expect(stalled.output.slice(-6).map((frame) => decodeTerminalOutput(frame).seq)).toEqual([15, 16, 17, 18, 19, 20]);
    stalled.delivery.ack(2, 20);
    await stalled.delivery.pump();
    expect(stalled.delivery.canControl(target, 2)).toBe(true);
  } finally {
    stalled.delivery.close();
    healthy.delivery.close();
    projection.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a truncated cursor resets the renderer and requests redraw after the replay ACK", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-terminal-redraw-"));
  const holder = new FakeHolder();
  const store = new StateStore(dir);
  const projection = new HolderProjection(store, holder);
  const target = { holderEpoch: holder.epoch, terminalId: crypto.randomUUID() };
  const frames: ServerMessage[] = [];
  const delivery = new TerminalDelivery(projection, new TerminalLeases(), {
    send(frame) { frames.push(frame); return Buffer.byteLength(JSON.stringify(frame)); },
    binary(frame) { return frame.byteLength; },
    close() { throw new Error("Unexpected socket close"); },
  });
  try {
    await holder.spawn({ ...target, spawnOrdinal: 1, cwd: dir, argv: ["/bin/sh"],
      name: "Shell", grid: { cols: 80, rows: 24 } });
    holder.keepRecords = 3;
    await holder.resize(target, { cols: 100, rows: 30 });
    for (let i = 0; i < 4; i++) holder.output(target.terminalId, Uint8Array.of(i));
    await projection.start();
    await delivery.attach({ type: "terminal.attach", ...target, access: "control", afterSeq: 0 });
    expect(frames[0]).toMatchObject({ type: "terminal.attached", reset: true, truncated: true,
      firstAvailableSeq: 3, afterSeq: 2, throughSeq: 5, grid: { cols: 100, rows: 30 } });
    expect(holder.redraws).toEqual([]);
    expect(delivery.canControl(target, 1)).toBe(false);
    delivery.ack(1, 5);
    await delivery.pump();
    expect(holder.redraws).toEqual([target.terminalId]);
    expect(frames.at(-1)).toMatchObject({ type: "terminal.live", control: true });
  } finally {
    delivery.close();
    projection.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
