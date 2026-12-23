import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  FrameReader, encodeFrame, isObject, type SpawnSpec,
} from "../../../packages/contracts/src/holder.ts";
import { HolderClient, ensureHolder, readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { publishHolderLaunch } from "../../../packages/holder-client/src/state.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { startServer } from "../src/server.ts";
import { UnixHolder } from "../src/unix-holder.ts";
import { attach, echo, eventually, grid, openSession } from "./real-terminal-fixture.ts";
import { reserveTestPorts } from "./ports.ts";
import { WireClient, command, settle } from "./wire-client.ts";

test("a lost real spawn reply times out, reconnects, and settles the WebSocket command once", async () => {
  const ports = await reserveTestPorts();
  const upstream = await mkdtemp("/tmp/lh-fault-holder-");
  const directory = await mkdtemp("/tmp/lh-fault-server-");
  const adapter = new UnixHolder(directory, { PATH: "/bin", HOME: directory, ZDOTDIR: directory });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let peer: WireClient | undefined;
  let relay: Awaited<ReturnType<typeof unixRelay>> | undefined;
  let real: HolderClient | undefined;
  const requests: SpawnSpec[] = [];
  let dropped = 0;
  let successfulReply = false;
  let heartbeat = 0;
  let recoveredInventory = false;
  let spawnForwardedAt: number | undefined;
  let originalClosedAt: number | undefined;
  try {
    real = await ensureHolder(upstream);
    relay = await unixRelay(upstream, directory, (direction, frame, connection) => {
      if (direction === "request") {
        if (frame.op === "spawn") {
          requests.push(frame as SpawnSpec);
          connection.drop = Number(frame.reqId);
          spawnForwardedAt = performance.now();
        }
        if (connection.drop && frame.op === "ping") heartbeat++;
        if (dropped && !connection.drop && frame.op === "inventory") recoveredInventory = true;
      } else if (connection.drop) {
        if (frame.type === "response" && frame.reqId === connection.drop) {
          successfulReply = frame.ok === true;
          dropped++;
          return false;
        }
        if (frame.type === "inventory-change") return false;
      }
      return true;
    }, (connection) => {
      if (connection.drop) originalClosedAt = performance.now();
    });
    server = await startServer({ stateDir: directory, webRoot: directory, holder: adapter, ...ports.range });
    peer = new WireClient(server, true, 20_000);
    const { serverLaunchId } = await peer.open();
    await peer.snapshot();
    const request = command("terminal.open", { sessionId: await openSession(peer, directory), grid });
    const accepted = await peer.command(request);
    expect(accepted.status).toBe("accepted");
    await eventually(() => dropped === 1 ? true : undefined, 20_000);
    expect(successfulReply).toBe(true);
    const receipt = await settle(peer, request.commandId, 30_000);
    // The relay keeps the original connection alive and drops only the spawn reply
    // and inventory changes. Recovery must request a baseline on a new connection.
    expect(recoveredInventory).toBe(true);
    expect(heartbeat).toBeGreaterThanOrEqual(2);
    expect(spawnForwardedAt).toBeDefined();
    const closedAt = await eventually(() => originalClosedAt);
    const spawnTimeout = closedAt - spawnForwardedAt!;
    expect(spawnTimeout).toBeGreaterThanOrEqual(4_500);
    expect(spawnTimeout).toBeLessThan(10_000);
    expect(receipt).toMatchObject({ status: "applied", result: accepted.result! });
    expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "applied" });
    const target = { terminalId: receipt.result!.terminalId!, holderEpoch: real.epoch };
    expect(requests).toHaveLength(1);
    const inventory = await real.inventory();
    expect(inventory.terminals.map(({ terminalId }) => terminalId)).toEqual([target.terminalId]);
    expect(inventory.admittedOrdinal).toBe(requests[0]!.ordinal);
    const { view, control } = await attach(peer, target);
    expect(control).toBe(true);
    await echo(view, target, serverLaunchId, "lost-reply");
  } finally {
    peer?.socket.close();
    await server?.stop();
    adapter.close();
    await relay?.close();
    real?.close();
    try { await stopHolder(upstream); } finally {
      ports.release();
      await rm(directory, { recursive: true, force: true });
      await rm(upstream, { recursive: true, force: true });
    }
  }
}, 80_000);

test("an inventory sequence gap on the Unix peer requests a fresh full baseline", async () => {
  const upstream = await mkdtemp("/tmp/lh-gap-holder-");
  const directory = await mkdtemp("/tmp/lh-gap-server-");
  const adapter = new UnixHolder(directory, { PATH: "/bin" });
  let relay: Awaited<ReturnType<typeof unixRelay>> | undefined;
  let real: HolderClient | undefined;
  let dropped = false;
  let lists = 0;
  try {
    real = await ensureHolder(upstream);
    relay = await unixRelay(upstream, directory, (direction, frame) => {
      if (direction === "request" && frame.op === "inventory") lists++;
      if (direction === "response" && frame.type === "inventory-change" && !dropped) {
        dropped = true;
        return false;
      }
      return true;
    });
    const initial = await adapter.inventory();
    let updated = false;
    const terminalId = crypto.randomUUID();
    const unwatch = await adapter.watch(initial, (snapshot) => {
      if (snapshot?.terminals.some((row) => row.terminalId === terminalId && row.lifecycle === "running")) updated = true;
    });
    await adapter.spawn({
      terminalId, holderEpoch: initial.epoch, spawnOrdinal: 1, cwd: directory,
      name: "Shell fixture", argv: ["/bin/sh", "-c", "read line"], grid,
    });
    await eventually(() => updated ? true : undefined);
    expect(dropped).toBe(true);
    expect(lists).toBe(2);
    unwatch();
  } finally {
    adapter.close();
    await relay?.close();
    real?.close();
    try { await stopHolder(upstream); } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(upstream, { recursive: true, force: true });
    }
  }
});

test("a real rejected spawn consumes its ordinal without applying its WebSocket receipt", async () => {
  const ports = await reserveTestPorts();
  const directory = await mkdtemp("/tmp/lh-failed-spawn-");
  const holder = new UnixHolder(directory, { PATH: "/bin" });
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  let peer: WireClient | undefined;
  try {
    launch = await startServer({
      stateDir: directory, webRoot: directory, holder, ...ports.range,
      commands: { resolveProfile: () => ({ profileId: "fixture", argv: [join(directory, "missing-shell")] }) },
    });
    peer = new WireClient(launch, true);
    await peer.open();
    await peer.snapshot();
    const request = command("agent.start", { sessionId: await openSession(peer, directory), grid, role: "lead" });
    expect((await peer.command(request)).status).toBe("accepted");
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(await holder.inventory()).toMatchObject({ admittedThrough: 1, terminals: [] });
  } finally {
    peer?.socket.close();
    await launch?.stop();
    holder.close();
    try { await stopHolder(directory); } finally {
      ports.release();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

type Flow = "request" | "response";
type RelayState = { drop?: number };

async function unixRelay(upstream: string, directory: string,
  filter: (direction: Flow, frame: Record<string, unknown>, state: RelayState) => boolean,
  onClientClose?: (state: RelayState) => void,
) {
  const { socketPath, ...launch } = readHolderLaunch(upstream);
  const socket = join(directory, "pty.sock");
  const peers = new Set<Socket>();
  const relay = createServer((downstream) => {
    const real = createConnection(socketPath);
    const state: RelayState = {};
    const wire = (source: Socket, target: Socket, direction: Flow) => {
      peers.add(source);
      const reader = new FrameReader((frame) => {
        if (isObject(frame) && filter(direction, frame, state)) target.write(encodeFrame(frame));
      });
      source.on("data", (data: Buffer) => reader.push(data));
      source.on("error", () => source.destroy());
      source.on("close", () => { peers.delete(source); target.destroy(); });
    };
    downstream.on("close", () => onClientClose?.(state));
    wire(downstream, real, "request");
    wire(real, downstream, "response");
  });
  await new Promise<void>((resolve, reject) => { relay.once("error", reject); relay.listen(socket, resolve); });
  await chmod(socket, 0o600);
  publishHolderLaunch(join(directory, "holder.json"), launch);
  return {
    async close() {
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    },
  };
}
