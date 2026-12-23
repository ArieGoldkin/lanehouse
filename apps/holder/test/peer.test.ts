import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Socket } from "node:net";
import {
  encodeFrame, HEARTBEAT_MS, MAX_PTY_BYTES, readHolderFrame,
  type HolderFrame, type Request,
} from "@lanehouse/contracts/holder";
import { Journal } from "../src/journal.ts";
import { Peer } from "../src/peer.ts";
import { Registry, type Session } from "../src/registry.ts";

const token = "0".repeat(64);
const versions = { major: 1, minMinor: 0, maxMinor: 0 };
const grid = { cols: 80, rows: 24 };

function connection() {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const socket = new Socket();
  const sent: HolderFrame[] = [];
  spyOn(socket, "write").mockImplementation((data, callback) => {
    sent.push(readHolderFrame(JSON.parse(Buffer.from(data).toString())));
    if (typeof callback === "function") callback();
    return true;
  });
  const peer = new Peer(socket, registry, token, () => {}, () => {}, () => {});
  const request = async (message: Request) => {
    socket.emit("data", encodeFrame(message));
    await Promise.resolve();
    return sent.findLast((frame) => frame.type === "response" && frame.reqId === message.reqId);
  };
  const hello = () => request({ reqId: 1, token, op: "hello", versions });
  return { registry, socket, peer, sent, request, hello };
}

function retainedSession(registry: Registry, journal: Journal): Session {
  const descriptor = {
    terminalId: randomUUID(), epoch: registry.epoch, ordinal: 1, name: "Shell",
    cwd: "/tmp", role: "fixture", profile: "shell", grid,
    pid: null, processIdentity: null, startedAt: Date.now(), lifecycle: "running" as const, exit: null,
  };
  const session = {
    descriptor, journal, fingerprint: "", pty: null, controller: null, lastNudge: -Infinity, nudging: false,
  };
  registry.sessions.set(descriptor.terminalId, session);
  return session;
}

test("requires hello even when a pre-handshake request has the launch token", async () => {
  const { peer, request } = connection();
  try {
    expect(await request({ reqId: 1, token, op: "ping" })).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
  } finally { peer.destroy(); }
});

test("disconnects a silent peer after one heartbeat interval", () => {
  const { socket, peer } = connection();
  try {
    peer.check(performance.now() + HEARTBEAT_MS + 10);
    expect(socket.destroyed).toBe(true);
  } finally { peer.destroy(); }
});

test("disconnects a peer that repeats a request ID", async () => {
  const { socket, peer, request, hello } = connection();
  try {
    await hello();
    await request({ reqId: 2, token, op: "ping" });
    await request({ reqId: 2, token, op: "ping" });
    expect(socket.destroyed).toBe(true);
  } finally { peer.destroy(); }
});

test("resyncs a subscriber when its next record is evicted", async () => {
  const { registry, peer, sent, hello, request } = connection();
  const journal = new Journal(grid, { bytes: 16, records: 2 });
  const { descriptor: { terminalId, epoch } } = retainedSession(registry, journal);
  journal.output(Uint8Array.of(1));
  try {
    await hello();
    await request({ reqId: 2, token, op: "attach", terminalId, epoch, control: false });
    peer.drain();
    for (let value = 2; value <= 4; value++) journal.output(Uint8Array.of(value));
    peer.drain();
    expect(sent.at(-1)).toMatchObject({ type: "resync", reason: "gap", terminalId });
  } finally { peer.destroy(); }
});

test("rejects controller input while delivered replay is still unacknowledged", async () => {
  const { registry, peer, sent, request, hello } = connection();
  const journal = new Journal(grid);
  const { descriptor: { terminalId, epoch } } = retainedSession(registry, journal);
  journal.output(Uint8Array.of(1));
  const running = spyOn(registry, "running");
  try {
    await hello();
    expect(await request({ reqId: 2, token, op: "attach", terminalId, epoch, control: true }))
      .toMatchObject({ value: { control: true, subscriptionId: 1 } });
    peer.drain();
    expect(sent.at(-1)).toMatchObject({ type: "live", throughSeq: 1 });
    expect(await request({ reqId: 3, token, op: "input", subscriptionId: 1, data: "YQ==", bytes: 1 }))
      .toMatchObject({ ok: false, code: "BUSY" });
    expect(running).not.toHaveBeenCalled();
  } finally { peer.destroy(); }
});

test("applies the encoded per-subscription window before the peer window", async () => {
  const { registry, peer, sent, request, hello } = connection();
  const journal = new Journal(grid);
  const { descriptor: { terminalId, epoch } } = retainedSession(registry, journal);
  for (let index = 0; index < 10; index++) journal.output(new Uint8Array(MAX_PTY_BYTES));
  const deliveredBytes = () => sent.filter((frame) => frame.type === "terminal")
    .reduce((total, frame) => total + encodeFrame(frame).byteLength, 0);
  try {
    await hello();
    await request({ reqId: 2, token, op: "attach", terminalId, epoch, control: false });
    peer.drain();
    const capped = deliveredBytes();
    expect(capped).toBeGreaterThan(100 * 1024);
    expect(capped).toBeLessThanOrEqual(128 * 1024);
    await request({ reqId: 3, token, op: "ack", subscriptionId: 1, seq: 1 });
    peer.drain();
    expect(deliveredBytes()).toBeGreaterThan(capped);
  } finally { peer.destroy(); }
});

test("sends closed resync to a caught-up subscription after inventory removal", async () => {
  const { registry, peer, sent, request, hello } = connection();
  const journal = new Journal(grid);
  const { descriptor: { terminalId, epoch } } = retainedSession(registry, journal);
  try {
    await hello();
    await request({ reqId: 2, token, op: "attach", terminalId, epoch, control: false });
    peer.drain();
    expect(sent.at(-1)).toMatchObject({ type: "live" });
    registry.sessions.delete(terminalId);
    journal.discard();
    peer.drain();
    expect(sent.at(-1)).toMatchObject({ type: "resync", reason: "closed", terminalId });
  } finally { peer.destroy(); }
});

test("rejects an over-capacity inventory before emitting any snapshot rows", async () => {
  const { registry, peer, sent, request, hello } = connection();
  for (let row = 0; row < 41; row++) retainedSession(registry, new Journal(grid));
  try {
    await hello();
    expect(await request({ reqId: 2, token, op: "inventory", watch: true }))
      .toMatchObject({ ok: false, code: "CAPACITY" });
    peer.drain();
    expect(sent.filter((frame) => frame.type.startsWith("inventory-"))).toEqual([]);
  } finally { peer.destroy(); }
});
