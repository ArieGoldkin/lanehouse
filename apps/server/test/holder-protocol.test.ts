import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import {
  encodeFrame, FrameReader, HEARTBEAT_MS, HOLDER_VERSION, MAX_IN_FLIGHT, MAX_PTY_BYTES, RPC_TIMEOUT_MS, readRequest,
  type ErrorCode, type HolderFrame, type Request, type TerminalDescriptor, type Version,
} from "../../../packages/contracts/src/holder.ts";
import { ensureHolder, HolderClient, HolderDisconnected } from "../../../packages/holder-client/src/index.ts";
import { publishHolderLaunch } from "../../../packages/holder-client/src/state.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { UnixHolder } from "../src/unix-holder.ts";
import { eventually, grid } from "./real-terminal-fixture.ts";

// Every fake holder and client a test opens. When bun times a test out it abandons the body, so its
// finally blocks never run; afterEach closes whatever is left so no socket keeps the process alive.
const open = new Set<() => void>();

afterEach(() => {
  // Each entry removes itself from the set when it runs.
  for (const close of [...open]) {
    try { close(); } catch { /* best effort */ }
  }
});

function tracked(close: () => void): () => void {
  const once = () => {
    if (!open.delete(once)) return;
    close();
  };
  open.add(once);
  return once;
}

async function connectClient(directory: string, clock: AdmissionClock) {
  const client = await HolderClient.connect(directory, undefined, undefined, clock);
  tracked(() => client.close());
  return client;
}

type Peer = {
  closed: Promise<void>;
  send(...frames: HolderFrame[]): void;
  reply(request: Request, value: unknown): void;
  reject(request: Request, code: ErrorCode): void;
};

async function withPeer(
  run: (holder: UnixHolder, directory: string, epoch: string) => Promise<void>,
  handle: (request: Request, peer: Peer, epoch: string) => true | void,
  version: Version = HOLDER_VERSION,
  clock?: AdmissionClock,
) {
  const directory = await mkdtemp("/tmp/lh-protocol-");
  const path = `${directory}/pty.sock`;
  const epoch = crypto.randomUUID();
  const token = "1".repeat(64);
  const holder = new UnixHolder(directory, { PATH: "/bin" }, clock);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const send: Peer["send"] = (...frames) => { socket.write(Buffer.concat(frames.map(encodeFrame))); };
    const peer: Peer = {
      closed: new Promise<void>((resolve) => socket.once("close", resolve)),
      send,
      reply: ({ reqId }, value) => send({ type: "response", reqId, ok: true, value }),
      reject: ({ reqId }, code) => send({ type: "response", reqId, ok: false, code }),
    };
    const reader = new FrameReader((value) => {
      const request = readRequest(value);
      if (request.token !== token) return peer.reject(request, "UNAUTHORIZED");
      if (handle(request, peer, epoch)) return;
      switch (request.op) {
        case "hello": return peer.reply(request, { epoch, version, pid: process.pid });
        case "inventory":
          peer.reply(request, { epoch, seq: 1, admittedOrdinal: 7, draining: false });
          return send({ type: "inventory-ready", seq: 1 });
        case "ping": case "ack": case "detach": return peer.reply(request, null);
        default: return peer.reject(request, "NOT_FOUND");
      }
    });
    socket.on("data", (bytes: Buffer) => reader.push(bytes));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  const closeAll = tracked(() => {
    holder.close();
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, resolve); });
    await chmod(path, 0o600);
    publishHolderLaunch(`${directory}/holder.json`, { epoch, token, version, pid: process.pid });
    await run(holder, directory, epoch);
  } finally {
    closeAll();
    await rm(directory, { recursive: true, force: true });
  }
}

const cut = { firstAvailableSeq: 1, startSeq: 1, throughSeq: 0, grid, reset: false, truncated: false, control: false };


// The client's clock: admission deadlines and the heartbeat run only when a test advances it.
class AdmissionClock {
  private now = 0;

  constructor(private readonly heartbeat = true) {}
  private timers: { until: number; fire: () => void; every?: number }[] = [];
  private armedWaiters: (() => void)[] = [];

  monotonicNow = () => this.now;

  /** One-shot timers (admission deadlines) still pending; the heartbeat is not counted. */
  get waiting() { return this.timers.filter((timer) => timer.every === undefined).length; }

  /** Repeating timers (the heartbeat) armed on this clock. */
  get repeating() { return this.timers.filter((timer) => timer.every !== undefined).length; }

  /** Resolves when the client next arms a one-shot timer, that is, when a call starts to wait. */
  armed() { return new Promise<void>((resolve) => this.armedWaiters.push(resolve)); }

  schedule = (ms: number, fire: () => void) => {
    for (const resolve of this.armedWaiters.splice(0)) resolve();
    return this.add({ until: this.now + ms, fire });
  };

  every = (ms: number, fire: () => void) => this.heartbeat ? this.add({ until: this.now + ms, fire, every: ms }) : () => {};

  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      const next = this.timers.filter(({ until }) => until <= end).sort((a, b) => a.until - b.until)[0];
      if (!next) break;
      this.now = next.until;
      if (next.every) next.until += next.every;
      else this.timers = this.timers.filter((timer) => timer !== next);
      next.fire();
      await Promise.resolve();
    }
    this.now = end;
    await Promise.resolve();
  }

  private add(timer: { until: number; fire: () => void; every?: number }) {
    this.timers.push(timer);
    return () => { this.timers = this.timers.filter((other) => other !== timer); };
  }
}

test("discovery bounds the wait for a listening holder that never answers hello", async () => {
  const clock = new AdmissionClock();
  const hello = Promise.withResolvers<Peer>();
  const spawn = spyOn(Bun, "spawn");
  try {
    await withPeer(async (_holder, directory) => {
      const opening = ensureHolder(directory, { timeoutMs: 150, clock }).then((client) => {
        client.close();
        return undefined;
      }, (error: unknown) => error);
      const peer = await hello.promise;
      expect(clock.waiting).toBe(1);
      await clock.advance(149);
      expect(clock.waiting).toBe(1);
      await clock.advance(1);
      expect(clock.waiting).toBe(0);
      expect(await opening).toMatchObject({ kind: "timeout",
        message: "Timed out after 150 ms waiting for the terminal holder to become ready." });
      await peer.closed;
      expect(spawn).not.toHaveBeenCalled();
    }, (request, peer) => {
      if (request.op !== "hello") return;
      hello.resolve(peer);
      return true;
    });
  } finally {
    spawn.mockRestore();
  }
});

test("discovery retries a hello on the injected clock inside the startup budget", async () => {
  const clock = new AdmissionClock();
  const firstHello = Promise.withResolvers<void>();
  let attempts = 0;
  await withPeer(async (_holder, directory) => {
    const opening = ensureHolder(directory, { timeoutMs: 1_050, clock });
    void opening.then((client) => tracked(() => client.close()), () => {});
    await firstHello.promise;
    expect(clock.waiting).toBe(1);
    await clock.advance(1_000);
    expect(clock.waiting).toBe(1);
    await clock.advance(19);
    expect(attempts).toBe(1);
    expect(clock.waiting).toBe(1);
    await clock.advance(1);
    const client = await opening;
    expect(client.connected).toBe(true);
    expect(attempts).toBe(2);
  }, (request) => {
    if (request.op === "hello" && ++attempts === 1) {
      firstHello.resolve();
      return true;
    }
  });
});

test("discovery clamps hello retry backoff to the startup deadline", async () => {
  const clock = new AdmissionClock();
  const hello = Promise.withResolvers<void>();
  await withPeer(async (_holder, directory) => {
    const opening = ensureHolder(directory, { timeoutMs: 1_010, clock }).catch((error: unknown) => error);
    await hello.promise;
    await clock.advance(1_000);
    await clock.advance(9);
    expect(clock.waiting).toBe(1);
    await clock.advance(1);
    expect(clock.waiting).toBe(0);
    expect(await opening).toMatchObject({ kind: "timeout" });
  }, (request) => {
    if (request.op !== "hello") return;
    hello.resolve();
    return true;
  });
});

// A peer that holds every redraw until the test releases it, and records the order of requests.
function holdingPeer(fill = MAX_IN_FLIGHT - 1, extra?: (request: Request, peer: Peer, epoch: string) => true | void) {
  const held: { peer: Peer; frame: HolderFrame }[] = [];
  let holding = true;
  const order: string[] = [];
  const full = Promise.withResolvers<void>();
  const arrivals: { op: string; count: number; resolve: () => void }[] = [];
  const seen = (op: string) => order.filter((other) => other === op).length;
  const handle = (request: Request, peer: Peer, epoch: string): true | void => {
    order.push(request.op);
    for (const arrival of arrivals.filter(({ op, count }) => op === request.op && seen(op) >= count)) {
      arrivals.splice(arrivals.indexOf(arrival), 1);
      arrival.resolve();
    }
    if (extra?.(request, peer, epoch)) return true;
    if (request.op === "attach") { attachWithReplay(request, peer, epoch, seen("attach")); return true; }
    if (request.op === "claim") { peer.reply(request, { control: true }); return true; }
    if (request.op === "redraw") {
      const frame: HolderFrame = { type: "response", reqId: request.reqId, ok: true, value: { accepted: true } };
      if (!holding) { peer.send(frame); return true; }
      held.push({ peer, frame });
      if (held.length === fill) full.resolve();
      return true;
    }
  };
  return {
    order, seen, handle,
    full: full.promise,
    /** Resolves once the peer has received `count` requests of `op`. */
    arrived(op: string, count = seen(op) + 1) {
      if (seen(op) >= count) return Promise.resolve();
      return new Promise<void>((resolve) => arrivals.push({ op, count, resolve }));
    },
    releaseOne() {
      const next = held.shift();
      if (next) next.peer.send(next.frame);
      return next !== undefined;
    },
    /** Replies in one write per socket and stops holding new redraws. */
    release() {
      holding = false;
      const batches = new Map<Peer, HolderFrame[]>();
      for (const { peer, frame } of held.splice(0)) {
        const batch = batches.get(peer);
        if (batch) batch.push(frame);
        else batches.set(peer, [frame]);
      }
      for (const [peer, frames] of batches) peer.send(...frames);
    },
  };
}

async function controllingView(holder: UnixHolder, holderEpoch: string, wake = () => {}) {
  await holder.inventory();
  const target = { terminalId: crypto.randomUUID(), holderEpoch };
  const view = await holder.attach(target, undefined, wake);
  expect(await view.claimControl!()).toBe(true);
  return { target, view };
}

// Keeps a failed test's leftover calls from surfacing as unhandled rejections in later tests.
function handled<T>(call: Promise<T>): Promise<T> {
  call.catch(() => {});
  return call;
}

function nth(order: string[], op: string, n: number) {
  let found = 0;
  return order.findIndex((other) => other === op && ++found === n);
}

function attachWithReplay(request: Request<"attach">, peer: Peer, epoch: string, subscriptionId: number) {
  const key = { terminalId: request.terminalId, epoch, subscriptionId };
  peer.reply(request, { ...cut, subscriptionId, throughSeq: 1 });
  peer.send({ ...key, type: "terminal", kind: "resize", seq: 1, grid }, { ...key, type: "live", throughSeq: 1 });
}

test.each([29, 30, 31, 64])("inventory survives %i simultaneous acknowledgements", async (count) => {
  const clock = new AdmissionClock();
  const held: { request: Request<"ack">; peer: Peer }[] = [];
  const acknowledged = new Set<number>();
  let subscriptionId = 0;
  let inventories = 0;
  let connections = 0;
  let release = false;

  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    const views = await Promise.all(Array.from({ length: count }, async () => {
      const live = Promise.withResolvers<void>();
      let view: Awaited<ReturnType<UnixHolder["attach"]>> | undefined;
      let woke = false;
      let waitingForReplay = true;
      const checkReady = () => {
        if (!view || !woke || !waitingForReplay) return;
        try {
          if (!view.replayReady?.()) return;
          live.resolve();
        } catch (error) {
          live.reject(error);
        }
        waitingForReplay = false;
      };
      view = await holder.attach({ terminalId: crypto.randomUUID(), holderEpoch }, undefined, () => {
        woke = true;
        checkReady();
      });
      checkReady();
      await live.promise;
      return view;
    }));

    for (const view of views) view.ack(1);
    let inventory: unknown;
    try {
      inventory = await holder.inventory();
    } catch (error) {
      // Record the original symptom before asserting the requested behavior.
      const attachment = await views[0]!.read(1, 1).catch((fault: unknown) => fault);
      throw new Error("inventory " + String(error) + ", wire inventories " + inventories + ", attachment " + String(attachment) + ", ACKs " + held.length);
    }

    for (let i = 0; i < Math.ceil(count / (MAX_IN_FLIGHT - 4)); i++) {
      await clock.advance(10);
      await holder.inventory(); // Read replies after the preceding ACK writes.
    }
    expect(await Promise.all(views.map((view) => view.claimControl!()))).toEqual(Array(count).fill(true));
    expect(acknowledged.size).toBe(count);
    expect(held.length).toBeLessThanOrEqual(MAX_IN_FLIGHT - 4);
    expect(inventory).toMatchObject({ epoch: holderEpoch });
    expect(connections).toBe(1);
  }, (request, peer, epoch) => {
    if (request.op === "hello") connections++;
    if (request.op === "inventory" && ++inventories === 2) {
      release = true;
      for (const ack of held) {
        acknowledged.add(ack.request.subscriptionId);
        ack.peer.reply(ack.request, null);
      }
    }
    if (request.op === "attach") {
      attachWithReplay(request, peer, epoch, ++subscriptionId);
      return true;
    }
    if (request.op === "ack") {
      if (release) {
        acknowledged.add(request.subscriptionId);
        peer.reply(request, null);
      } else held.push({ request, peer });
      return true;
    }
    if (request.op === "claim") {
      peer.reply(request, { control: acknowledged.has(request.subscriptionId) });
      return true;
    }
  }, HOLDER_VERSION, clock);
});

test.each([31, 64])("inventory waits for admission behind %i ordinary calls", async (count) => {
  const clock = new AdmissionClock();
  const held: (() => void)[] = [];
  const firstWave = Promise.withResolvers<void>();
  let connections = 0;
  let inventories = 0;
  let redraws = 0;
  let release = false;

  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    const target = { terminalId: crypto.randomUUID(), holderEpoch };
    const view = await holder.attach(target, undefined, () => {});
    expect(await view.claimControl!()).toBe(true);
    const calls = Array.from({ length: count }, () => holder.redraw(target).then(() => true, () => false));
    await firstWave.promise;
    const refresh = Promise.allSettled([holder.inventory()]);
    // Let the first inventory attempt enter admission before returning any reply.
    await Promise.resolve();
    release = true;
    for (const reply of held) reply();
    const limit = MAX_IN_FLIGHT - 1;
    for (let i = 0; i < count; i += limit) {
      expect(await Promise.all(calls.slice(i, i + limit))).toEqual(Array(Math.min(limit, count - i)).fill(true));
      await clock.advance(10);
    }
    expect(await refresh).toEqual([{ status: "fulfilled", value: expect.objectContaining({ epoch: holderEpoch }) }]);
    expect(redraws).toBe(count);
    expect(inventories).toBe(2);
    expect(connections).toBe(1);
    await expect(view.read(0, 1)).resolves.toHaveLength(1);
  }, (request, peer, epoch) => {
    if (request.op === "hello") connections++;
    if (request.op === "inventory") inventories++;
    if (request.op === "attach") {
      attachWithReplay(request, peer, epoch, 1);
      return true;
    }
    if (request.op === "claim") {
      peer.reply(request, { control: true });
      return true;
    }
    if (request.op === "redraw") {
      redraws++;
      const reply = () => peer.reply(request, { accepted: true });
      if (release) reply();
      else {
        held.push(reply);
        if (held.length === MAX_IN_FLIGHT - 1) firstWave.resolve();
      }
      return true;
    }
  }, HOLDER_VERSION, clock);
});

test("sustained overload expires only the refused calls and keeps the connection usable", async () => {
  const clock = new AdmissionClock();
  const held: (() => void)[] = [];
  const saturated = Promise.withResolvers<void>();
  let redraws = 0;
  let inventories = 0;
  let connections = 0;

  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    const target = { terminalId: crypto.randomUUID(), holderEpoch };
    const view = await holder.attach(target, undefined, () => {});
    expect(await view.claimControl!()).toBe(true);
    const filling = Promise.allSettled(Array.from({ length: MAX_IN_FLIGHT - 1 }, () => holder.redraw(target)));
    await saturated.promise;

    const watchChanges: unknown[] = [];
    await holder.watch({ epoch: holderEpoch, seq: 1 }, (snapshot) => watchChanges.push(snapshot));
    const refused = Promise.allSettled([holder.inventory(), holder.redraw(target), holder.redraw(target)]);
    await Promise.resolve();
    await clock.advance(RPC_TIMEOUT_MS - 1);
    await clock.advance(2);
    // Release the held calls only after the admission deadline.
    for (const reply of held.splice(0)) reply();
    expect((await filling).every((result) => result.status === "fulfilled")).toBe(true);
    await clock.advance(10);
    const results = await refused;
    expect(results).toEqual([
      { status: "rejected", reason: expect.objectContaining({ message: "Holder is busy" }) },
      { status: "rejected", reason: expect.objectContaining({ kind: "rejected" }) },
      { status: "rejected", reason: expect.objectContaining({ kind: "rejected" }) },
    ]);

    expect(watchChanges).toEqual([]);
    expect(redraws).toBe(MAX_IN_FLIGHT - 1);
    expect(inventories).toBe(1);
    await expect(view.read(0, 1)).resolves.toHaveLength(1);
    await expect(holder.inventory()).resolves.toMatchObject({ epoch: holderEpoch });
    await expect(holder.redraw(target)).resolves.toBeUndefined();
    expect(connections).toBe(1);
  }, (request, peer, epoch) => {
    if (request.op === "hello") connections++;
    if (request.op === "inventory") inventories++;
    if (request.op === "attach") {
      attachWithReplay(request, peer, epoch, 1);
      return true;
    }
    if (request.op === "claim") {
      peer.reply(request, { control: true });
      return true;
    }
    if (request.op === "redraw") {
      redraws++;
      if (redraws >= MAX_IN_FLIGHT) peer.reply(request, { accepted: true });
      else {
        held.push(() => peer.reply(request, { accepted: true }));
        if (held.length === MAX_IN_FLIGHT - 1) saturated.resolve();
      }
      return true;
    }
  }, HOLDER_VERSION, clock);
});

test("a dispatched ACK that receives BUSY is never retried", async () => {
  const clock = new AdmissionClock();
  const rejected = Promise.withResolvers<void>();
  let acks = 0;
  let detached = false;

  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    const view = await holder.attach({ terminalId: crypto.randomUUID(), holderEpoch }, undefined, () => {});
    view.ack(1);
    // The peer processes its ACK before it processes inventory on the same socket.
    await holder.inventory();
    await rejected.promise;
    await clock.advance(10);
    await holder.inventory();
    expect(acks).toBe(1);
    expect(detached).toBe(true);
    await expect(view.read(1, 1)).rejects.toMatchObject({ kind: "unavailable" });
  }, (request, peer, epoch) => {
    if (request.op === "attach") {
      attachWithReplay(request, peer, epoch, 1);
      return true;
    }
    if (request.op === "ack") {
      acks++;
      if (acks === 1) peer.reject(request, "BUSY");
      else peer.reply(request, null);
      rejected.resolve();
      return true;
    }
    if (request.op === "detach") detached = true;
  }, HOLDER_VERSION, clock);
});

test("a rebaseline refused admission fails once and keeps the connection", async () => {
  const clock = new AdmissionClock();
  const held: (() => void)[] = [];
  const saturated = Promise.withResolvers<void>();
  let inventories = 0;
  let connections = 0;
  let socket: Peer;

  await withPeer(async (holder, _directory, holderEpoch) => {
    const initial = await holder.inventory();
    const lost = Promise.withResolvers<void>();
    await holder.watch(initial, (snapshot) => { if (!snapshot) lost.resolve(); });
    const target = { terminalId: crypto.randomUUID(), holderEpoch };
    const view = await holder.attach(target, undefined, () => {});
    expect(await view.claimControl!()).toBe(true);
    const filling = Promise.allSettled(Array.from({ length: MAX_IN_FLIGHT - 1 }, () => holder.redraw(target)));
    await saturated.promise;

    // A sequence gap makes the projection rebaseline while every ordinary slot is taken.
    const waitingForAdmission = clock.armed();
    socket.send({ type: "inventory-change", epoch: holderEpoch, seq: 3, admittedOrdinal: 7, draining: false });
    await waitingForAdmission;
    // Either the refresh gave up (lost) or it re-entered admission (a new sleeper).
    const rebaseline = Promise.race([lost.promise.then(() => "lost"), clock.armed().then(() => "retried")]);
    await clock.advance(RPC_TIMEOUT_MS + 1);
    expect(await rebaseline).toBe("lost");
    expect(clock.waiting).toBe(0);

    for (const reply of held.splice(0)) reply();
    expect((await filling).every((result) => result.status === "fulfilled")).toBe(true);
    await expect(view.read(0, 1)).resolves.toHaveLength(1);
    await expect(holder.inventory()).resolves.toMatchObject({ epoch: holderEpoch });
    expect(inventories).toBe(2);
    expect(connections).toBe(1);
  }, (request, peer, epoch) => {
    if (request.op === "hello") connections++;
    if (request.op === "inventory") { inventories++; socket = peer; }
    if (request.op === "attach") {
      attachWithReplay(request, peer, epoch, 1);
      return true;
    }
    if (request.op === "claim") {
      peer.reply(request, { control: true });
      return true;
    }
    if (request.op === "redraw") {
      held.push(() => peer.reply(request, { accepted: true }));
      if (held.length === MAX_IN_FLIGHT - 1) saturated.resolve();
      return true;
    }
  }, HOLDER_VERSION, clock);
});

test("a holder rejection of a rebaseline inventory is not retried", async () => {
  let inventories = 0;
  let socket: Peer;
  await withPeer(async (holder, _directory, epoch) => {
    const initial = await holder.inventory();
    let lost = false;
    await holder.watch(initial, (snapshot) => { if (!snapshot) lost = true; });
    // A sequence gap makes the projection rebaseline; the holder refuses that inventory on the wire.
    socket.send({ type: "inventory-change", epoch, seq: 3, admittedOrdinal: 7, draining: false });
    await eventually(() => lost || inventories > 2 || undefined);
    expect(inventories).toBe(2);
    expect(lost).toBe(true);
  }, (request, peer) => {
    if (request.op !== "inventory") return;
    socket = peer;
    if (++inventories === 2) {
      peer.reject(request, "BUSY");
      return true;
    }
  });
});

test("a detach that waits past every admission deadline is sent once a slot frees, on the same connection", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Promise.allSettled(Array.from({ length: MAX_IN_FLIGHT - 1 }, () => holder.redraw(target)));
    await peer.full;
    view.detach();
    await clock.advance(3 * RPC_TIMEOUT_MS);
    expect(peer.seen("detach")).toBe(0);
    peer.release();
    expect((await filling).every((result) => result.status === "fulfilled")).toBe(true);
    // The peer reads requests in order, so the inventory reply proves the detach was read first.
    await holder.inventory();
    expect(peer.seen("detach")).toBe(1);
    expect(peer.seen("hello")).toBe(1);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a freed slot goes to the waiting inventory before any ordinary call that arrives later", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  let redrawsBeforeInventory = -1;
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target } = await controllingView(holder, holderEpoch);
    const calls = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    const refresh = holder.inventory().then(() => "ok", (error: Error) => error.message);
    await waiting;
    // Each step frees one slot, then a new ordinary caller arrives, past the inventory's deadline.
    for (let elapsed = 0; elapsed <= RPC_TIMEOUT_MS + 20; elapsed += 10) {
      const done = calls.shift()!;
      peer.releaseOne();
      await done;
      calls.push(handled(holder.redraw(target)));
      await clock.advance(10);
    }
    expect(await refresh).toBe("ok");
    expect(redrawsBeforeInventory).toBe(MAX_IN_FLIGHT - 1);
    peer.release();
    await Promise.all(calls);
  }, (request, socket, epoch) => {
    if (request.op === "inventory" && peer.seen("inventory") === 1) redrawsBeforeInventory = peer.seen("redraw");
    return peer.handle(request, socket, epoch);
  }, HOLDER_VERSION, clock);
}, 15_000);

test("acknowledgements waiting at their cap are admitted before ordinary calls that wait", async () => {
  const clock = new AdmissionClock();
  const ackCap = MAX_IN_FLIGHT - 4;
  const peer = holdingPeer(ackCap);
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Array.from({ length: ackCap }, () => handled(holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    view.ack(1);
    await waiting;
    const later = Array.from({ length: 3 }, () => handled(holder.redraw(target)));
    // Free one slot: the acknowledgement must take it, not the later ordinary calls.
    expect(peer.releaseOne()).toBe(true);
    await filling[0];
    await holder.inventory();
    expect(peer.seen("ack")).toBe(1);
    const firstLater = nth(peer.order, "redraw", ackCap + 1);
    if (firstLater !== -1) expect(peer.order.indexOf("ack")).toBeLessThan(firstLater);
    peer.release();
    await Promise.all([...filling, ...later]);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a heartbeat in flight leaves all 31 ordinary slots to ordinary calls", async () => {
  const clock = new AdmissionClock();
  let replyToPing: (() => void) | undefined;
  const peer = holdingPeer(MAX_IN_FLIGHT - 1, (request, socket) => {
    if (request.op !== "ping") return;
    replyToPing = () => socket.reply(request, null);
    return true;
  });
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    await clock.advance(HEARTBEAT_MS);
    // The peer processes this request after the ping, whose reply it is still holding.
    await expect(client.rpc("signal", { subscriptionId: 1, signal: "SIGINT" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(peer.seen("ping")).toBe(1);
    const calls = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(client.rpc("redraw", { subscriptionId: 1 })));
    expect(clock.waiting).toBe(0);
    await peer.full;
    expect(peer.seen("redraw")).toBe(MAX_IN_FLIGHT - 1);
    replyToPing!();
    peer.release();
    await Promise.all(calls);
  }, peer.handle, HOLDER_VERSION, clock);
}, 3_000);

test("the heartbeat is sent while ordinary calls fill every ordinary slot", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target } = await controllingView(holder, holderEpoch);
    // The heartbeat runs on the injected clock, never on a real-time interval.
    expect(clock.repeating).toBe(1);
    const calls = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
    await peer.full;
    const pinged = peer.arrived("ping");
    await clock.advance(HEARTBEAT_MS);
    await pinged;
    peer.release();
    await Promise.all(calls);
    expect(peer.seen("hello")).toBe(1);
  }, peer.handle, HOLDER_VERSION, clock);
}, 3_000);

test("the client sends one inventory at a time and admits the next when the first completes", async () => {
  // No heartbeat: any new request, a ping included, wakes the queue and would hide a missing wake.
  const clock = new AdmissionClock(false);
  let replyFirst: (() => void) | undefined;
  const peer = holdingPeer(MAX_IN_FLIGHT - 1, (request, socket, epoch) => {
    if (request.op !== "inventory" || peer.seen("inventory") !== 1) return;
    replyFirst = () => {
      socket.reply(request, { epoch, seq: 1, admittedOrdinal: 7, draining: false });
      socket.send({ type: "inventory-ready", seq: 1 });
    };
    return true;
  });
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    try {
      const first = client.inventory();
      const second = client.inventory();
      await peer.arrived("inventory");
      // A ping is written after any second inventory, so its reply proves what the peer read.
      await client.rpc("ping", {});
      expect(peer.seen("inventory")).toBe(1);
      replyFirst!();
      await expect(first).resolves.toMatchObject({ seq: 1 });
      // Past the second inventory's deadline: if it was not admitted when the first finished, it fails
      // here instead of leaving the test to hang on a clock nobody advances.
      await clock.advance(RPC_TIMEOUT_MS + 1);
      await expect(second).resolves.toMatchObject({ seq: 1 });
      expect(peer.seen("inventory")).toBe(2);
    } finally { client.close(); }
  }, peer.handle, HOLDER_VERSION, clock);
});

test("ordinary calls that wait are admitted oldest first", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    try {
      const filling = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(client.rpc("redraw", { subscriptionId: 1 })));
      await peer.full;
      const waiting = clock.armed();
      const older = handled(client.rpc("signal", { subscriptionId: 1, signal: "SIGINT" }));
      await waiting;
      const newer = handled(client.rpc("redraw", { subscriptionId: 1 }));
      // One slot frees: the older call takes it; the peer refuses it at once, which frees the slot for the newer.
      const newerSent = peer.arrived("redraw", MAX_IN_FLIGHT);
      expect(peer.releaseOne()).toBe(true);
      await newerSent;
      expect(peer.order.indexOf("signal")).not.toBe(-1);
      expect(peer.order.indexOf("signal")).toBeLessThan(nth(peer.order, "redraw", MAX_IN_FLIGHT));
      peer.release();
      await expect(older).rejects.toMatchObject({ code: "NOT_FOUND" });
      await Promise.all([...filling, newer]);
    } finally { client.close(); }
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a housekeeping call that gives up admission lets the ordinary calls behind it in", async () => {
  const clock = new AdmissionClock();
  let replyFirst: (() => void) | undefined;
  // Pings are held so that no reply wakes the queue: only the expiry may admit the waiting redraw.
  const peer = holdingPeer(MAX_IN_FLIGHT - 1, (request, socket, epoch) => {
    if (request.op === "ping") return true;
    if (request.op !== "inventory") return;
    replyFirst = () => {
      socket.reply(request, { epoch, seq: 1, admittedOrdinal: 7, draining: false });
      socket.send({ type: "inventory-ready", seq: 1 });
    };
    return true;
  });
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    try {
      const first = handled(client.inventory());
      await peer.arrived("inventory");
      const second = handled(client.inventory());
      await clock.advance(1_000);
      const redraw = handled(client.rpc("redraw", { subscriptionId: 1 }));
      // The second inventory gives up at 5 s; the redraw behind it must go out then, before its own deadline at 6 s.
      await clock.advance(RPC_TIMEOUT_MS - 1_000 + 1);
      await expect(second).rejects.toMatchObject({ message: "Holder is busy" });
      await clock.advance(1_000);
      peer.release();
      await expect(redraw).resolves.toEqual({ accepted: true });
      replyFirst!();
      await first;
    } finally { client.close(); }
  }, peer.handle, HOLDER_VERSION, clock);
});

test("an acknowledgement refused admission until its deadline retires the view and keeps the connection", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Promise.allSettled(Array.from({ length: MAX_IN_FLIGHT - 1 }, () => holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    view.ack(1);
    await waiting;
    await clock.advance(RPC_TIMEOUT_MS + 1);
    peer.release();
    expect((await filling).every((result) => result.status === "fulfilled")).toBe(true);
    await holder.inventory();
    expect(peer.seen("ack")).toBe(0);
    expect(peer.seen("detach")).toBe(1);
    expect(peer.seen("hello")).toBe(1);
    await expect(view.read(1, 1)).rejects.toMatchObject({ kind: "unavailable" });
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a call that waited for admission gets only the rest of its deadline once dispatched", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  const timers = spyOn(globalThis, "setTimeout");
  try {
    await withPeer(async (holder, _directory, holderEpoch) => {
      const { target } = await controllingView(holder, holderEpoch);
      const calls = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
      await peer.full;
      const waiting = clock.armed();
      const late = handled(holder.redraw(target));
      await waiting;
      await clock.advance(RPC_TIMEOUT_MS - 1_000);
      timers.mockClear();
      const dispatched = peer.arrived("redraw", MAX_IN_FLIGHT);
      expect(peer.releaseOne()).toBe(true);
      await dispatched;
      expect(timers.mock.calls.map(([, ms]) => ms)).toContain(1_000);
      expect(timers.mock.calls.map(([, ms]) => ms)).not.toContain(RPC_TIMEOUT_MS);
      peer.release();
      await Promise.all([...calls, late]);
    }, peer.handle, HOLDER_VERSION, clock);
  } finally { timers.mockRestore(); }
});

test("a waiting detach is sent before an ordinary call that waited longer", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    const older = handled(holder.redraw(target));
    await waiting;
    view.detach();
    // One slot frees: the detach takes it, its reply frees it again, then the older redraw goes out.
    const redrawSent = peer.arrived("redraw", MAX_IN_FLIGHT);
    expect(peer.releaseOne()).toBe(true);
    await redrawSent;
    expect(peer.order.indexOf("detach")).not.toBe(-1);
    expect(peer.order.indexOf("detach")).toBeLessThan(nth(peer.order, "redraw", MAX_IN_FLIGHT));
    peer.release();
    await Promise.allSettled([...filling, older]);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a waiting claim is sent before an ordinary call that waited longer", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    const older = handled(holder.redraw(target));
    await waiting;
    const claim = handled(view.claimControl!());
    const redrawSent = peer.arrived("redraw", MAX_IN_FLIGHT);
    expect(peer.releaseOne()).toBe(true);
    await redrawSent;
    expect(nth(peer.order, "claim", 2)).not.toBe(-1);
    expect(nth(peer.order, "claim", 2)).toBeLessThan(nth(peer.order, "redraw", MAX_IN_FLIGHT));
    expect(await claim).toBe(true);
    peer.release();
    await Promise.allSettled([...filling, older]);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("close rejects every waiting call, a detach included, as never sent", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    const filling = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(client.rpc("redraw", { subscriptionId: 1 })));
    await peer.full;
    const waiting = [
      client.rpc("redraw", { subscriptionId: 1 }),
      client.rpc("signal", { subscriptionId: 1, signal: "SIGINT" }),
      client.rpc("detach", { subscriptionId: 1 }),
    ];
    const outcomes: unknown[] = [];
    for (const call of waiting) call.then((value) => outcomes.push(value), (error: unknown) => outcomes.push(error));
    client.close();
    // close() settles waiters synchronously; two microtask turns let the handlers record them.
    await Promise.resolve();
    await Promise.resolve();
    expect(outcomes).toHaveLength(3);
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(HolderDisconnected);
      expect(outcome).toMatchObject({ outcomeUnknown: false });
    }
    await Promise.allSettled(filling);
    expect(peer.seen("detach")).toBe(0);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("after a heartbeat reply only 31 ordinary calls fit, and the next heartbeat still goes out", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (_holder, directory) => {
    const client = await connectClient(directory, clock);
    await clock.advance(HEARTBEAT_MS);
    await peer.arrived("ping");
    // The peer answers in order, so this reply proves the ping reply was read first.
    await expect(client.rpc("signal", { subscriptionId: 1, signal: "SIGINT" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const calls = Array.from({ length: MAX_IN_FLIGHT }, () => handled(client.rpc("redraw", { subscriptionId: 1 })));
    expect(clock.waiting).toBe(1);
    await peer.full;
    // The next heartbeat must dispatch without adding a second admission timer.
    await clock.advance(HEARTBEAT_MS);
    expect(clock.waiting).toBe(1);
    await peer.arrived("ping", 2);
    expect(peer.seen("redraw")).toBe(MAX_IN_FLIGHT - 1);
    await clock.advance(RPC_TIMEOUT_MS - HEARTBEAT_MS + 1);
    await expect(calls.at(-1)!).rejects.toMatchObject({ message: "Holder is busy" });
    expect(client.connected).toBe(true);
    peer.release();
    await Promise.all(calls.slice(0, -1));
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a claim that runs out of admission time reports no control and keeps the view", async () => {
  const clock = new AdmissionClock();
  const peer = holdingPeer();
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { target, view } = await controllingView(holder, holderEpoch);
    const filling = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => handled(holder.redraw(target)));
    await peer.full;
    const waiting = clock.armed();
    const claim = handled(view.claimControl!());
    await waiting;
    await clock.advance(RPC_TIMEOUT_MS + 1);
    await expect(claim).resolves.toBe(false);
    peer.release();
    await Promise.all(filling);
    await expect(view.read(0, 1)).resolves.toHaveLength(1);
    expect(peer.seen("hello")).toBe(1);
  }, peer.handle, HOLDER_VERSION, clock);
});

test("a detach the holder refuses closes the connection so the holder cleans up", async () => {
  const peer = holdingPeer(MAX_IN_FLIGHT - 1, (request, socket) => {
    if (request.op !== "detach") return;
    socket.reject(request, "BUSY");
    return true;
  });
  await withPeer(async (holder, _directory, holderEpoch) => {
    const { view } = await controllingView(holder, holderEpoch);
    view.detach();
    await peer.arrived("detach");
    // The detach reply is read before this inventory's, so this inventory fails if the refusal closed the connection.
    await holder.inventory().catch(() => {});
    await holder.inventory();
    expect(peer.seen("hello")).toBe(2);
  }, peer.handle);
});

test("an admitted ordinal regression forces a new inventory baseline", async () => {
  let inventories = 0;
  let socket: Peer;
  await withPeer(async (holder, _directory, epoch) => {
    const initial = await holder.inventory();
    const observed: number[] = [];
    const unwatch = await holder.watch(initial, (snapshot) => { if (snapshot) observed.push(snapshot.admittedThrough); });
    socket.send({ type: "inventory-change", epoch, seq: 2, admittedOrdinal: 6, draining: false });
    await eventually(() => inventories === 2 || observed.includes(6) || undefined);
    expect(inventories).toBe(2);
    expect(observed).not.toContain(6);
    unwatch();
  }, (request, peer) => {
    if (request.op === "inventory") { inventories++; socket = peer; }
  });
});

test.each(["wrong live cursor", "full unread queue"] as const)("the adapter retires a subscription with a %s", async (scenario) => {
  const terminalId = crypto.randomUUID();
  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    let wakes = 0;
    const view = await holder.attach({ terminalId, holderEpoch }, undefined, () => { wakes++; });
    await eventually(() => wakes >= (scenario === "wrong live cursor" ? 1 : 9) || undefined);
    await expect(view.read(0, 1)).rejects.toMatchObject({ kind: scenario === "wrong live cursor" ? "gap" : "slow" });
  }, (request, peer, epoch) => {
    if (request.op !== "attach") return;
    const key = { terminalId, epoch, subscriptionId: 1 };
    peer.reply(request, { ...cut, subscriptionId: 1 });
    if (scenario === "wrong live cursor") {
      peer.send({ ...key, type: "live", throughSeq: 1 });
    } else {
      const bytes = MAX_PTY_BYTES;
      const data = Buffer.alloc(bytes, 49).toString("base64");
      peer.send({ ...key, type: "live", throughSeq: 0 }, ...Array.from({ length: 9 }, (_, index) => ({
        ...key, type: "terminal" as const, kind: "output" as const, seq: index + 1, data, bytes,
      })));
    }
    return true;
  });
});

test("the adapter treats partial input and a legacy cleanup failure as ambiguous", async () => {
  const terminalId = crypto.randomUUID();
  await withPeer(async (holder, directory, holderEpoch) => {
    await holder.inventory();
    const target = { terminalId, holderEpoch };
    const view = await holder.attach(target, undefined, () => {});
    expect(await view.claimControl?.()).toBe(true);
    await expect(holder.input(target, Buffer.from("abc"))).rejects.toMatchObject({ kind: "ambiguous" });
    await expect(holder.spawn({ ...target, spawnOrdinal: 8, cwd: directory, argv: ["/bin/sh"], name: "Shell", grid }))
      .rejects.toMatchObject({ kind: "ambiguous" });
  }, (request, peer) => {
    switch (request.op) {
      case "attach": peer.reply(request, { ...cut, subscriptionId: 1 }); return true;
      case "claim": peer.reply(request, { control: true }); return true;
      case "input": peer.reply(request, { written: request.bytes - 1 }); return true;
      case "spawn": peer.reject(request, "CLEANUP_FAILED"); return true;
    }
  });
});

test("the adapter reports the running incompatible protocol version", async () => {
  await withPeer(async (holder) => {
    await expect(holder.inventory()).rejects.toMatchObject({
      kind: "incompatible",
      message: "Holder protocol 2.4 is incompatible. Stop the holder before upgrading.",
    });
  }, (request, peer) => {
    if (request.op === "hello") { peer.reject(request, "UNSUPPORTED_VERSION"); return true; }
  }, { major: 2, minor: 4 });
});

test("a controller claim waits for the holder to acknowledge the replay ACK", async () => {
  const received = Promise.withResolvers<() => void>();
  let acked = false;
  let claimed = false;
  await withPeer(async (holder, _directory, holderEpoch) => {
    await holder.inventory();
    const view = await holder.attach({ terminalId: crypto.randomUUID(), holderEpoch }, undefined, () => {});
    await eventually(() => view.replayReady?.() || undefined);
    expect(await view.read(0, 1)).toHaveLength(1);
    view.ack(1);
    const acknowledge = await received.promise;
    let settled = false;
    const claim = handled(view.claimControl!().finally(() => { settled = true; }));
    try {
      // A later request on this socket lets the peer observe any premature claim.
      await holder.inventory();
      expect(claimed).toBe(false);
      expect(settled).toBe(false);
    } finally { acknowledge(); }
    expect(await claim).toBe(true);
    expect(claimed).toBe(true);
  }, (request, peer, epoch) => {
    if (request.op === "attach") {
      const key = { terminalId: request.terminalId, epoch, subscriptionId: 1 };
      peer.reply(request, { ...cut, subscriptionId: 1, throughSeq: 1 });
      peer.send({ ...key, type: "terminal", kind: "resize", seq: 1, grid }, { ...key, type: "live", throughSeq: 1 });
      return true;
    }
    if (request.op === "ack") {
      received.resolve(() => { acked = true; peer.reply(request, null); });
      return true;
    }
    if (request.op === "claim") {
      claimed = true;
      if (acked) peer.reply(request, { control: true });
      else peer.reject(request, "BUSY");
      return true;
    }
  });
});

test("inventory staging overflow invalidates the baseline instead of applying it", async () => {
  await withPeer(async (holder) => {
    await expect(holder.inventory()).rejects.toBeInstanceOf(HolderDisconnected);
  }, (request, peer, epoch) => {
    if (request.op !== "inventory") return;
    const baseline = { epoch, seq: 1, admittedOrdinal: 7, draining: false };
    const covered = { ...baseline, type: "inventory-change" as const };
    peer.send(...Array.from({ length: 129 }, () => covered));
    peer.reply(request, baseline);
    peer.send({ type: "inventory-ready", seq: 1 });
    return true;
  });
});

test("holder-stop preserves drain mode after incomplete terminal cleanup", async () => {
  let began = false;
  let shutDown = false;
  const terminalId = crypto.randomUUID();
  await withPeer(async (_holder, directory) => {
    await expect(stopHolder(directory)).rejects.toThrow("The holder remains in drain mode.");
    expect(began).toBe(true);
    expect(shutDown).toBe(false);
  }, (request, peer, epoch) => {
    if (request.op === "drain") {
      if (request.action === "begin") began = true;
      if (request.action === "shutdown") shutDown = true;
      peer.reply(request, { active: 0, draining: true });
      return true;
    }
    if (request.op !== "inventory") return;
    const row: TerminalDescriptor = {
      terminalId, epoch, ordinal: 1, name: "Shell", role: "shell", profile: "default", cwd: "/tmp", grid,
      pid: null, processIdentity: null, startedAt: 1, lifecycle: "exited",
      exit: { code: 1, signal: null, at: 2, incomplete: false, cleanupFailed: true },
    };
    peer.reply(request, { epoch, seq: 1, admittedOrdinal: 1, draining: began });
    peer.send({ type: "inventory-item", descriptor: row }, { type: "inventory-ready", seq: 1 });
    return true;
  });
}, 8_000);
