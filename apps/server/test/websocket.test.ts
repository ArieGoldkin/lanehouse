import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  decodeTerminalOutput, PROTOCOL_VERSION,
  type Cursor, type ServerMessage, type Status,
} from "../../../packages/contracts/src/index.ts";
import type { AgentPort } from "../src/commands.ts";
import { ConnectionHub } from "../src/connection.ts";
import { startServer } from "../src/server.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";

type Message<Type extends ServerMessage["type"]> = Extract<ServerMessage, { type: Type }>;
import { WireClient, command, settle } from "./wire-client.ts";

type Launch = Awaited<ReturnType<typeof startServer>>;
type StatusObserver = (agentId: string, generation: string, status: Status) => void;
let dir: string;
let ports: PortLease;
let holder: FakeHolder;
let launch: Launch;
let agentText: string[];
let observe: StatusObserver | undefined;
const sockets = new Set<WireClient>();
const grid = { cols: 80, rows: 24 };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lanehouse-wire-"));
  ports = await reserveTestPorts();
  holder = new FakeHolder();
  agentText = [];
  const agent: AgentPort = {
    async send({ text }) { agentText.push(text); },
    observe(consume) {
      observe = consume;
      return () => { observe = undefined; };
    },
  };
  launch = await startServer(options(agent));
});
afterEach(async () => {
  for (const peer of sockets) peer.socket.close();
  sockets.clear();
  await launch?.stop();
  ports?.release();
  await rm(dir, { recursive: true, force: true });
});

function options(agent?: AgentPort) {
  return { stateDir: dir, webRoot: dir, ...ports.range, holder, commands: { agent }, storeLimits: { feedCount: 6 } };
}

async function connect(cursor?: Cursor) {
  const peer = new WireClient(launch);
  sockets.add(peer);
  const welcome = await peer.open(cursor);
  return { peer, welcome };
}

async function newSession(peer: WireClient, title: string) {
  const ack = await peer.command(command("session.open", { projectRoot: dir, title }));
  expect(ack.status).toBe("applied");
  return ack.result!.sessionId!;
}

async function spawnFixture() {
  const target = { terminalId: crypto.randomUUID(), holderEpoch: holder.epoch };
  await holder.spawn({ ...target, spawnOrdinal: 1, cwd: dir, name: "Shell", argv: ["/bin/sh"], grid });
  return target;
}

test("a viewer without control cannot send terminal input", async () => {
  const target = await spawnFixture();
  const { peer, welcome } = await connect();
  await peer.snapshot();
  peer.send({ type: "terminal.attach", ...target, access: "observe" });
  const { subscriptionId } = await peer.take("terminal.live");
  const input = command("terminal.input", { ...target, subscriptionId, bytes: "AAEC" });
  expect(await peer.command({ ...input, serverLaunchId: welcome.serverLaunchId }))
    .toMatchObject({ status: "rejected", code: "READ_ONLY" });
  expect(holder.inputs).toEqual([]);
});

test("only one viewer can control the same terminal at a time", async () => {
  const target = await spawnFixture();
  const { peer: first } = await connect();
  const { peer: second } = await connect();
  for (const [peer, control] of [[first, true], [second, false]] as const) {
    await peer.snapshot();
    peer.send({ type: "terminal.attach", ...target, access: "control" });
    expect((await peer.take("terminal.live")).control).toBe(control);
  }
});

test("terminal attach is rejected until initial state is acknowledged", async () => {
  const target = await spawnFixture();
  const { peer } = await connect();
  await peer.take("state.snapshot.part");
  peer.send({ type: "terminal.attach", ...target, access: "observe" });
  expect((await peer.take("error")).code).toBe("NOT_READY");
});

test("a socket that omits hello is closed at its deadline", async () => {
  const peer = new WireClient(launch);
  sockets.add(peer);
  await peer.upgraded();
  const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 5001);
  try {
    const { code, reason } = await peer.closed.promise;
    expect({ code, reason }).toEqual({ code: 1008, reason: "Hello required" });
  } finally {
    clock.mockRestore();
  }
}, 1000);

test("socket capacity lost during upgrade closes with a retryable code", async () => {
  const capacity = spyOn(ConnectionHub.prototype, "hasCapacity").mockReturnValueOnce(true).mockReturnValue(false);
  const peer = new WireClient(launch);
  sockets.add(peer);
  try {
    await peer.upgraded();
    expect((await peer.closed.promise).code).toBe(1013);
  } finally {
    capacity.mockRestore();
  }
});

test("real sockets deliver snapshot, ordered changes and duplicate-free cursor resume", async () => {
  const { peer } = await connect();
  const { cursor } = await peer.snapshot();
  await newSession(peer, "First");
  const first = await peer.take("state.change");
  expect(first.seq).toBe(cursor.afterSeq + 1);
  const applied = { ...cursor, afterSeq: first.seq };
  peer.ack(applied);
  const { peer: writer } = await connect();
  await writer.snapshot();
  peer.socket.close();
  await peer.closed.promise;
  await newSession(writer, "Second");
  await newSession(writer, "Third");
  const { peer: resumed } = await connect(applied);
  const second = await resumed.take("state.change");
  const third = await resumed.take("state.change");
  expect([second.seq, third.seq]).toEqual([first.seq + 1, first.seq + 2]);
  resumed.ack({ ...applied, afterSeq: third.seq });
  expect((await resumed.take("state.ready")).cursor.afterSeq).toBe(third.seq);
  await newSession(writer, "Live");
  expect((await resumed.take("state.change")).seq).toBe(third.seq + 1);
});

test.each([16, 44, 56])("a version-%d peer receives a version refusal before roster sync", async (version) => {
  const peer = new WireClient(launch);
  sockets.add(peer);
  await peer.upgraded();
  peer.send({ type: "hello", version });
  const response = await peer.find((frame): frame is Message<"error" | "welcome"> =>
    !(frame instanceof Uint8Array) && (frame.type === "error" || frame.type === "welcome"));
  expect(response).toMatchObject({ type: "error", code: "UNSUPPORTED_VERSION" });
  expect((await peer.closed.promise).code).toBe(1002);
});

test("expired or different-stream cursors reset to a fresh snapshot", async () => {
  const { peer } = await connect();
  const { cursor } = await peer.snapshot();
  for (let i = 0; i < 7; i++) await newSession(peer, "Item " + i);
  const { peer: stale } = await connect(cursor);
  expect((await stale.take("state.reset")).reason).toBe("pruned");
  expect((await stale.snapshot()).rows.filter(({ entity }) => entity === "session")).toHaveLength(7);
  const { peer: foreign } = await connect({ ...cursor, streamId: crypto.randomUUID() });
  expect((await foreign.take("state.reset")).reason).toBe("stream_changed");
  expect((await foreign.snapshot()).cursor.afterSeq).toBe(7);
});

test("a stalled real socket closes retryably while another client progresses", async () => {
  const { peer: writer } = await connect();
  const { cursor } = await writer.snapshot();
  await newSession(writer, "Snapshot row");
  const { peer: stalled } = await connect();
  const begin = await stalled.take("state.snapshot.begin");
  await stalled.take("state.snapshot.part");
  await newSession(writer, "Live despite stall");
  expect((await writer.take("state.change")).seq).toBe(cursor.afterSeq + 1);
  expect((await writer.take("state.change")).seq).toBe(cursor.afterSeq + 2);
  expect((await stalled.closed.promise).code).toBe(1013);
  const { peer: recovered } = await connect();
  expect((await recovered.snapshot()).cursor.afterSeq).toBe(begin.cursor.afterSeq + 1);
}, 12_000);

test("commands ack both IDs, deduplicate a retry and reject unsupported payloads", async () => {
  const { peer } = await connect();
  const open = command("session.open", { projectRoot: dir });
  expect((await peer.command(open)).code).toBe("NOT_READY");
  await peer.snapshot();
  const first = await peer.command(open);
  const retry = await peer.command({ ...open, requestId: "retry" });
  expect(retry.status).toBe("applied");
  expect(retry.result).toEqual(first.result);
  await peer.take("state.change");
  const invalid = { ...open, requestId: "invalid", args: { ...open.args, unknown: true } };
  peer.socket.send(JSON.stringify(invalid));
  expect(await peer.take("command.ack")).toMatchObject({ requestId: invalid.requestId, commandId: open.commandId,
    status: "rejected", code: "INVALID_COMMAND" });
  const close = command("session.close", { sessionId: first.result!.sessionId! });
  expect((await peer.command(close)).status).toBe("applied");
  expect((await peer.take("state.change")).changes).toContainEqual({
    kind: "remove", entity: "session", id: first.result!.sessionId!,
  });
});

test("version refusals close before state sync and release socket admission", async () => {
  for (let i = 0; i < 34; i++) {
    const peer = new WireClient(launch);
    sockets.add(peer);
    await peer.upgraded();
    peer.send({ type: "hello", version: PROTOCOL_VERSION + (i % 2 === 0 ? -1 : 1) });
    expect((await peer.take("error")).code).toBe("UNSUPPORTED_VERSION");
    expect((await peer.closed.promise).code).toBe(1002);
    await expect(peer.take("welcome")).rejects.toThrow("Socket closed before expected frame");
    await expect(peer.take("state.snapshot.begin")).rejects.toThrow("Socket closed before expected frame");
    sockets.delete(peer);
  }
  const { peer, welcome } = await connect();
  expect(welcome.version).toBe(PROTOCOL_VERSION);
  expect((await peer.snapshot()).rows).toEqual([]);
});

test("a pre-change range hello takes the invalid-message path", async () => {
  const peer = new WireClient(launch);
  sockets.add(peer);
  await peer.upgraded();
  peer.socket.send(JSON.stringify({ type: "hello", minMinor: 0, maxMinor: 11 }));
  expect((await peer.take("error")).code).toBe("INVALID_MESSAGE");
  peer.send({ type: "hello", version: PROTOCOL_VERSION });
  expect((await peer.take("welcome")).version).toBe(PROTOCOL_VERSION);
});

test("restart restores session and terminal IDs, holder replay and durable receipts", async () => {
  const { peer, welcome } = await connect();
  await peer.snapshot();
  const sessionId = await newSession(peer, "Retained");
  const open = command("terminal.open", { sessionId, grid });
  await peer.command(open);
  const { result } = await settle(peer, open.commandId);
  const terminalId = result!.terminalId!;
  const target = { terminalId, holderEpoch: holder.epoch };
  holder.output(terminalId, Uint8Array.of(1, 254, 37));
  await holder.resize(target, { cols: 105, rows: 31 });
  const oldToken = launch.token;
  await launch.stop();
  launch = await startServer(options());
  expect((await fetch(new URL("/api/health", launch.url), {
    headers: { authorization: `Bearer ${oldToken}` },
  })).status).toBe(401);
  const { peer: restored, welcome: current } = await connect();
  expect(current.serverLaunchId).not.toBe(welcome.serverLaunchId);
  const { rows } = await restored.snapshot();
  expect(rows).toContainEqual(expect.objectContaining({ entity: "session", value: expect.objectContaining({ id: sessionId }) }));
  expect(rows).toContainEqual({
    entity: "terminal", value: expect.objectContaining({ id: terminalId, sessionId, lifecycle: "running",
      grid: { cols: 105, rows: 31 } }),
  });
  expect((await restored.command({ ...open, requestId: "after-restart" })).result).toEqual(result);
  expect(holder.spawnCalls).toEqual([terminalId]);
  restored.send({ type: "terminal.attach", ...target, access: "control" });
  const attached = await restored.take("terminal.attached");
  expect(attached.grid).toEqual(grid);
  expect(decodeTerminalOutput(await restored.binary()).bytes).toEqual(Uint8Array.of(1, 254, 37));
  const resize = await restored.take("terminal.resize");
  expect({ seq: resize.seq, grid: resize.grid }).toEqual({ seq: 2, grid: { cols: 105, rows: 31 } });
  restored.send({ type: "terminal.ack", subscriptionId: attached.subscriptionId, seq: 2 });
  expect((await restored.take("terminal.live")).control).toBe(true);
});

test("terminal and conversation markers cross the live boundary without reaching SQLite or logs", async () => {
  const log = spyOn(console, "log");
  const warn = spyOn(console, "warn");
  const error = spyOn(console, "error");
  const bytesMarker = "synthetic-terminal-4b2ca3";
  const textMarker = "synthetic-conversation-8ab0e8";
  try {
    const { peer, welcome } = await connect();
    await peer.snapshot();
    const sessionId = await newSession(peer, "Agent fixture");
    const start = command("agent.start", { sessionId, role: "lead", grid });
    await peer.command(start);
    const { result } = await settle(peer, start.commandId);
    const { terminalId, agentId } = result!;
    const target = { terminalId: terminalId!, holderEpoch: holder.epoch };
    const observation: Status = { value: "ready", observedAt: new Date().toISOString(), source: "hook" };
    observe?.(agentId!, crypto.randomUUID(), observation);
    observe?.(agentId!, holder.epoch, observation);
    const { peer: viewer } = await connect();
    expect((await viewer.snapshot()).rows).toContainEqual({
      entity: "agent", value: expect.objectContaining({ id: agentId, status: observation }),
    });
    holder.output(terminalId!, Buffer.from(bytesMarker));
    peer.send({ type: "terminal.attach", ...target, access: "control" });
    const attach = await peer.take("terminal.attached");
    expect(Buffer.from(decodeTerminalOutput(await peer.binary()).bytes).toString()).toBe(bytesMarker);
    peer.send({ type: "terminal.ack", subscriptionId: attach.subscriptionId, seq: attach.throughSeq });
    expect((await peer.take("terminal.live")).control).toBe(true);
    const send = command("agent.send", { agentId: agentId!, generation: holder.epoch,
      subscriptionId: attach.subscriptionId, text: textMarker });
    expect((await peer.command({ ...send, serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
    expect(agentText).toEqual([textMarker]);
    const token = launch.token;
    for (const name of readdirSync(dir).filter((name) => name.startsWith("lanehouse.sqlite"))) {
      const data = readFileSync(join(dir, name));
      expect(data.includes(bytesMarker) || data.includes(textMarker) || data.includes(token)).toBe(false);
    }
    const logs = JSON.stringify([...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]);
    expect(logs.includes(bytesMarker) || logs.includes(textMarker)).toBe(false);
  } finally {
    log.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  }
});
