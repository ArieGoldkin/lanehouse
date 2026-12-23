import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import {
  decodeBytes, encodeFrame, FrameReader, MAX_ACTIVE,
  type SpawnSpec, type StreamFrame,
} from "@lanehouse/contracts/holder";
import { HolderClient, ensureHolder, readHolderLaunch, reconnectHolder } from "@lanehouse/holder-client";

import { acquireHolderLock } from "../../../packages/holder-client/src/lock.ts";
import { holderSocketLocation, requireHolderSocketDirectory } from "../../../packages/holder-client/src/state.ts";
import { openFileCount, processIdentity, signalOwned, stopOwned } from "../src/platform.ts";

setDefaultTimeout(20_000);

const entry = new URL("../src/bin.ts", import.meta.url).pathname;
const clientEntry = new URL("./client-process.ts", import.meta.url).pathname;
const cleanupFailure = new URL("./cleanup-failure.ts", import.meta.url).pathname;
const children: Bun.Subprocess[] = [];
const suiteHolders: Bun.Subprocess[] = [];
const peers: HolderClient[] = [];
let directory: string;
let client: HolderClient;

afterAll(async () => {
  const running = suiteHolders.filter((child) => child.exitCode === null && child.signalCode === null);
  await Promise.all(running.map(stopChild));
  console.log(`Holder cleanup: ${suiteHolders.length} tracked, ${running.length} still running`);
  expect(running.map((child) => child.pid)).toEqual([]);
});

function trackHolder<T extends Bun.Subprocess>(child: T): T {
  suiteHolders.push(child);
  return child;
}

async function stopChild(child: Bun.Subprocess) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await child.exited;
}

function launch(path: string, args: string[], ipc?: (value: unknown) => void, flags: string[] = []) {
  const child = Bun.spawn([process.execPath, "--no-env-file", ...flags, path, ...args], {
    detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit", ipc,
    env: { HOLDER_TEST_PRIVATE: "fixture-only" },
  });
  if (path === entry) trackHolder(child);
  children.push(child);
  return child;
}

async function eventually<T>(read: () => T | undefined | Promise<T | undefined>, milliseconds = 8_000): Promise<T> {
  const deadline = performance.now() + milliseconds;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error("Timed out waiting for test condition");
}

beforeEach(async () => {
  directory = await mkdtemp("/tmp/lanehouse-pty-");
  const running = launch(entry, ["--state-dir", directory]);
  client = await Promise.race([
    eventually(async () => {
      try { return await HolderClient.connect(directory); } catch { return undefined; }
    }, 30_000),
    running.exited.then((code) => { throw new Error(`Holder exited during startup with status ${code}`); }),
  ]);
  peers.push(client);
}, 45_000);

afterEach(async () => {
  if (client?.connected) {
    await client.rpc("drain", { action: "begin" }).catch(() => {});
    const inventory = await client.inventory().catch(() => null);
    await Promise.all(inventory?.terminals.map((descriptor) => client.rpc("stop", {
      terminalId: descriptor.terminalId, epoch: descriptor.epoch, close: true,
    }).catch(() => {})) ?? []);
    await client.rpc("drain", { action: "shutdown" }).catch(() => {});
  }
  for (const peer of peers.splice(0)) peer.close();
  for (const child of children.splice(0).reverse()) await stopChild(child);
  await rm(directory, { recursive: true, force: true });
});

function spec(script: string, ordinal = 1): SpawnSpec {
  return {
    terminalId: randomUUID(), epoch: client.epoch, ordinal,
    name: "Shell", role: "fixture", profile: "shell", cwd: directory,
    argv: ["/bin/sh", "-c", script], env: {}, grid: { cols: 80, rows: 24 },
  };
}

async function watch(peer: HolderClient, terminal: SpawnSpec, afterSeq?: number, control = true) {
  const received: StreamFrame[] = [];
  const pendingAcks = new Set<Promise<null>>();
  let latestAck: Promise<null> | undefined;
  const unsubscribe = peer.onFrame((frame) => {
    if ("terminalId" in frame && frame.terminalId === terminal.terminalId) received.push(frame);
    if (frame.type === "terminal" && frame.terminalId === terminal.terminalId) {
      const ack = peer.rpc("ack", { subscriptionId: frame.subscriptionId, seq: frame.seq });
      latestAck = ack;
      pendingAcks.add(ack);
      const removeAck = () => pendingAcks.delete(ack);
      void ack.then(removeAck, removeAck);
    }
  });
  const cut = await peer.rpc("attach", {
    terminalId: terminal.terminalId, epoch: terminal.epoch, afterSeq, control,
  });
  const records = () => received.filter((frame) => frame.type === "terminal");
  const output = () => Buffer.concat(records().flatMap((record) =>
    record.kind === "output" ? [decodeBytes(record.data, record.bytes)] : [])).toString();
  function waitFor<Frame extends StreamFrame>(description: string, matches: (frame: StreamFrame) => frame is Frame) {
    const buffered = received.find(matches);
    if (buffered) return Promise.resolve(buffered);
    const next = Promise.withResolvers<Frame>();
    const stop = peer.onFrame((frame) => {
      if ("terminalId" in frame && frame.terminalId === terminal.terminalId && matches(frame)) next.resolve(frame);
    });
    const timeout = setTimeout(() => next.reject(new Error(
      `No ${description} for terminal ${terminal.ordinal}. Received: ${received.map(({ type }) => type).join(", ")}`,
    )), 25_000);
    return next.promise.finally(() => { clearTimeout(timeout); stop(); });
  }
  async function acknowledged() {
    const latest = latestAck;
    await Promise.allSettled(pendingAcks);
    return latest;
  }
  return { cut, received, records, output, unsubscribe, waitFor, acknowledged };
}

test("uses a controlling PTY and delivers input, resize, final bytes and a single exit", async () => {
  const terminal = spec("stty -echo; test -t 0 || exit 99; printf 'READY\\n'; read line; stty size; printf 'FINAL:%s\\n' \"$line\"; exit 7");
  await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);
  await client.rpc("resize", { subscriptionId: view.cut.subscriptionId, grid: { cols: 101, rows: 33 } });
  await client.input(view.cut.subscriptionId, Buffer.from("hello\n"));
  const last = await eventually(() => view.records().find((record) => record.kind === "exit"));
  expect(last).toMatchObject({ kind: "exit", exit: { code: 7, signal: null } });
  expect(view.output()).toContain("33 101");
  expect(view.output()).toContain("FINAL:hello");
  expect(view.records().map(({ seq }) => seq)).toEqual(view.records().map((_, i) => i + 1));
  expect(view.records().filter(({ kind }) => kind === "exit")).toHaveLength(1);
  expect(view.records().findIndex(({ kind }) => kind === "resize")).toBeGreaterThan(0);
});

test("delivers Ctrl-C from the PTY and separately reports a signal exit", async () => {
  const terminal = spec("trap 'printf INTERRUPTED; exit 42' INT; printf READY; while :; do read line; done");
  await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);
  await client.input(view.cut.subscriptionId, Uint8Array.of(3));
  await eventually(() => view.records().find((record) => record.kind === "exit"));
  expect(view.output()).toContain("INTERRUPTED");
  const other = spec("printf READY; exec /bin/sleep 60", 2);
  await client.rpc("spawn", other);
  const second = await watch(client, other);
  await eventually(() => second.output().includes("READY") || undefined);
  await client.rpc("signal", { subscriptionId: second.cut.subscriptionId, signal: "SIGTERM" });
  const end = await eventually(() => second.records().find((record) => record.kind === "exit"));
  expect(end).toMatchObject({ exit: { signal: "SIGTERM" } });
});

test("resumes after the applied sequence and hands controller authority to a new observer", async () => {
  const terminal = spec("stty -echo; printf READY; while read line; do printf '<%s>' \"$line\"; done");
  await client.rpc("spawn", terminal);
  const first = await watch(client, terminal);
  await eventually(() => first.output().includes("READY") || undefined);
  const cursor = first.records().at(-1)!.seq;
  const peer = await HolderClient.connect(directory);
  peers.push(peer);
  const observer = await watch(peer, terminal, cursor);
  expect(observer.cut.control).toBe(false);
  await expect(peer.input(observer.cut.subscriptionId, Buffer.from("x\n"))).rejects.toMatchObject({ code: "NOT_CONTROLLER" });
  await client.input(first.cut.subscriptionId, Buffer.from("suffix\n"));
  await eventually(() => observer.output().includes("<suffix>") || undefined);
  expect(observer.output()).not.toContain("READY");
  await client.rpc("detach", { subscriptionId: first.cut.subscriptionId });
  await peer.rpc("detach", { subscriptionId: observer.cut.subscriptionId });
  expect((await watch(peer, terminal)).cut.control).toBe(true);
});

test("reports a wrapped replay and journals the complete redraw across client disconnect", async () => {
  const terminal = spec(String.raw`stty -echo; trap 'printf "FRAME:%s\\n" "$(stty size)"' WINCH; printf 'LOST-PREFIX\n'; head -c 1200000 /dev/zero | tr '\000' x; printf '\nREADY\n'; while :; do read line || :; done`);
  await client.rpc("spawn", terminal);
  await eventually(async () => (await client.rpc("diagnostics", {})).journalBytes > 1_030_000 || undefined);
  await Bun.sleep(100);
  const view = await watch(client, terminal);
  expect(view.cut.truncated).toBe(true);
  await eventually(() => view.output().includes("READY") || undefined);
  await eventually(() => view.received.find((frame) => frame.type === "live"));
  await Promise.allSettled([view.acknowledged()]);
  expect((await client.rpc("redraw", { subscriptionId: view.cut.subscriptionId })).accepted).toBe(true);
  client.close();
  client = await HolderClient.connect(directory);
  peers.push(client);
  const resumed = await watch(client, terminal, view.cut.throughSeq);
  await eventually(() => resumed.output().includes("FRAME:24 80") || undefined);
  expect(resumed.records().flatMap((record) => record.kind === "resize" ? [record.grid.cols] : [])).toEqual([81, 80]);
  const diagnostics = await client.rpc("diagnostics", {});
  expect(diagnostics.journalBytes).toBeLessThanOrEqual(1_048_576);
  expect(diagnostics.journalRecords).toBeLessThanOrEqual(4_096);
});

test("checks every token and rejects weak permissions and symlinks", async () => {
  const state = readHolderLaunch(directory);
  const socket = createConnection(state.socketPath);
  try {
    const values: unknown[] = [];
    const reader = new FrameReader((value) => values.push(value));
    socket.on("data", (bytes) => reader.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes));
    socket.write(encodeFrame({
      reqId: 1, token: state.token, op: "hello", versions: { major: 1, minMinor: 0, maxMinor: 0 },
    }));
    await eventually(() => values[0]);
    socket.write(encodeFrame({ reqId: 2, token: "0".repeat(64), op: "ping" }));
    expect(await eventually(() => values[1])).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
  } finally { socket.destroy(); }
  expect((await lstat(state.socketPath)).mode & 0o777).toBe(0o600);
  const record = directory + "/holder.json";
  await chmod(record, 0o644);
  expect(() => readHolderLaunch(directory)).toThrow();
  await chmod(record, 0o600);
  const alias = directory + "-alias";
  await symlink(directory, alias);
  try { expect(() => readHolderLaunch(alias)).toThrow(); } finally { await rm(alias); }
});

test("refuses a second holder, adopts identical requests and rejects stale ordinals", async () => {
  const initial = readHolderLaunch(directory);
  expect(await launch(entry, ["--state-dir", directory]).exited).not.toBe(0);
  expect(readHolderLaunch(directory)).toEqual(initial);
  const terminal = spec("exec /bin/sleep 60");
  const first = await client.rpc("spawn", terminal);
  expect(await client.rpc("spawn", terminal)).toEqual(first);
  await expect(client.rpc("spawn", { ...terminal, name: "Conflict" })).rejects.toMatchObject({ code: "CONFLICT" });
  await client.rpc("stop", { terminalId: terminal.terminalId, epoch: terminal.epoch, close: true });
  await expect(client.rpc("spawn", terminal)).rejects.toMatchObject({ code: "STALE_ORDINAL" });
});

test("makes concurrent launchers converge on one holder and one epoch", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-race-");
  const realSpawn = Bun.spawn;
  const gate = join(isolated, "wait-for-stdin.ts");
  const bothSpawned = Promise.withResolvers<void>();
  const candidates: Bun.Subprocess[] = [];
  const inputs: Bun.FileSink[] = [];
  await Bun.write(gate, "await Bun.stdin.text();\n");
  const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof realSpawn>[1]) => {
    if (argv.at(-1) !== isolated) return realSpawn(argv, options);
    const child = trackHolder(realSpawn([...argv.slice(0, 2), "--preload", gate, ...argv.slice(2)], {
      ...options, stdin: "pipe",
    }));
    candidates.push(child);
    const input = child.stdin;
    if (typeof input !== "object") throw new Error("Expected a pipe for the holder candidate's stdin");
    inputs.push(input);
    if (candidates.length === 2) bothSpawned.resolve();
    return child;
  }) as typeof Bun.spawn);
  try {
    const connect = async () => {
      const peer = await ensureHolder(isolated, { entry });
      peers.push(peer);
      return peer;
    };
    const connecting = Promise.allSettled([connect(), connect()]);
    await Promise.race([bothSpawned.promise, connecting.then(() => {
      throw new Error("Discovery finished before both holder candidates started");
    })]);
    inputs[0]!.end();
    const settled = await connecting;
    const results = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    expect(results[0]!.epoch).toBe(results[1]!.epoch);
    expect(results[0]!.pid).toBe(results[1]!.pid);
    expect(candidates).toHaveLength(2);
    const [winner, loser] = candidates;
    expect(results[0]!.pid).toBe(winner!.pid);
    inputs[1]!.end();
    expect(await loser!.exited).not.toBe(0);
    await results[0]!.rpc("drain", { action: "begin" });
    await results[0]!.rpc("drain", { action: "shutdown" });
    expect(await winner!.exited).toBe(0);
  } finally {
    spawn.mockRestore();
    await Promise.all(candidates.map(stopChild));
    await rm(isolated, { recursive: true, force: true });
  }
});

test("counts active capacity through exit and refuses new spawns during drain", async () => {
  for (let ordinal = 1; ordinal <= MAX_ACTIVE; ordinal++) {
    await client.rpc("spawn", spec("exec /bin/sleep 60", ordinal));
  }
  await expect(client.rpc("spawn", spec("exit 0", MAX_ACTIVE + 1))).rejects.toMatchObject({ code: "CAPACITY" });
  const inventory = await client.inventory();
  expect(inventory.terminals).toHaveLength(MAX_ACTIVE);
  expect(inventory.admittedOrdinal).toBe(MAX_ACTIVE);
  await client.rpc("drain", { action: "begin" });
  await expect(client.rpc("spawn", spec("exit 0", MAX_ACTIVE + 1))).rejects.toMatchObject({ code: "DRAINING" });
  await expect(client.rpc("drain", { action: "shutdown" })).rejects.toMatchObject({ code: "BUSY" });
}, 15_000);

test("keeps the same PTY and resumes after a client process is killed", async () => {
  const terminal = spec("stty -echo; printf READY; while read line; do printf 'REPLY:%s' \"$line\"; done");
  const original = await client.rpc("spawn", terminal);
  const ready = Promise.withResolvers<unknown>();
  const child = launch(clientEntry, [directory, terminal.terminalId], ready.resolve);
  const received = await Promise.race([ready.promise, child.exited.then(() => null)]);
  expect(received).toMatchObject({ output: "READY" });
  child.kill("SIGKILL");
  await child.exited;
  const peer = await HolderClient.connect(directory);
  peers.push(peer);
  expect((await peer.inventory()).terminals[0]).toEqual(original);
  const cursor = (received as { seq: number }).seq;
  const view = await watch(peer, terminal, cursor);
  expect(view.cut.control).toBe(true);
  await eventually(() => view.received.find((frame) => frame.type === "live"));
  await peer.input(view.cut.subscriptionId, Buffer.from("after\n"));
  await eventually(() => view.output().includes("REPLY:after") || undefined);
  expect(view.output()).not.toContain("READY");
});

test("starting again after holder loss changes epoch and rejects old terminal identities", async () => {
  const original = children[0]!;
  const terminal = spec("printf READY");
  await client.rpc("spawn", terminal);
  await watch(client, terminal);
  original.kill("SIGKILL");
  await original.exited;
  await client.closed;
  launch(entry, ["--state-dir", directory]);
  client = await eventually(async () => {
    try { return await HolderClient.connect(directory); } catch { return undefined; }
  });
  peers.push(client);
  expect(client.epoch).not.toBe(terminal.epoch);
  expect((await client.inventory()).terminals).toEqual([]);
  await expect(client.rpc("attach", {
    terminalId: terminal.terminalId, epoch: terminal.epoch, control: false,
  })).rejects.toMatchObject({ code: "WRONG_EPOCH" });
});

test("delivers final bytes and every exit when more than eight sessions finish together", async () => {
  const terminals = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
    const terminal = spec("read line; printf FINAL", index + 1);
    await client.rpc("spawn", terminal);
    return terminal;
  }));
  const views = await Promise.all(terminals.map((terminal) => watch(client, terminal)));
  await Promise.all(views.map((view) => view.waitFor("live frame", (frame) => frame.type === "live")));
  await Promise.all(views.map((view) => client.input(view.cut.subscriptionId, Buffer.from("exit\n"))));
  await Promise.all(views.map(async (view) => {
    const frame = await view.waitFor("exit frame",
      (record) => record.type === "resync" || (record.type === "terminal" && record.kind === "exit"));
    if (frame.type === "resync") throw new Error(`Subscription ${frame.subscriptionId} resynced before exit: ${frame.reason}`);
    expect(frame.subscriptionId).toBe(view.cut.subscriptionId);
    expect(view.records().at(-1)).toBe(frame);
    expect(view.output()).toContain("FINAL");
  }));
  // Evicted sessions can reject their final ack while earlier acks still occupy RPC slots.
  await Promise.allSettled(views.map((view) => view.acknowledged()));
  expect((await client.inventory()).terminals).toHaveLength(8);
}, 65_000);

test("reports an incompatible running version and keeps the holder live", async () => {
  await expect(HolderClient.connect(directory, { major: 2, minMinor: 0, maxMinor: 0 })).rejects.toMatchObject({
    code: "UNSUPPORTED_VERSION",
  });
  const healthy = await ensureHolder(directory, { entry });
  peers.push(healthy);
  expect(healthy.pid).toBe(client.pid);
  expect(healthy.epoch).toBe(client.epoch);
});

test("launchers wait without spawning when the holder lock is held and the endpoint is missing", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-held-");
  const unlock = acquireHolderLock(`${isolated}/holder.lock`);
  const spawn = spyOn(Bun, "spawn");
  try {
    await expect(ensureHolder(isolated, { entry: `${isolated}/missing.ts`, timeoutMs: 120 })).rejects.toMatchObject({
      kind: "timeout",
      message: "Timed out after 120 ms waiting for the terminal holder to become ready.",
    });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    unlock();
    await rm(isolated, { recursive: true, force: true });
  }
});

test("a holder timeout mentions the temp directory when the socket is separate", async () => {
  const parent = await mkdtemp("/tmp/lh-timeout-");
  const isolated = parent + "/" + "s".repeat(100);
  try {
    await mkdir(isolated, { mode: 0o700 });
    const unlock = acquireHolderLock(`${isolated}/holder.lock`);
    try {
      const parent = dirname(holderSocketLocation(isolated).directory);
      await expect(ensureHolder(isolated, { timeoutMs: 120 })).rejects.toMatchObject({
        kind: "timeout",
        message: expect.stringContaining(`Make sure ${parent} is writable`),
      });
    } finally { unlock(); }
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test("a separate socket uses the user temp directory and reports unsafe directory permissions", async () => {
  const parent = await mkdtemp("/tmp/lh-socket-location-");
  const isolated = join(parent, "s".repeat(100));
  let socketDirectory: string | undefined;
  try {
    await mkdir(isolated, { mode: 0o700 });
    const socket = holderSocketLocation(isolated);
    const hash = createHash("sha256").update(fs.realpathSync(isolated)).digest("hex").slice(0, 32);
    const parentDirectory = process.platform === "darwin"
      ? childProcess.execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { env: {}, encoding: "utf8" }).trimEnd()
      : `/run/user/${process.getuid!()}`;
    expect(socket.directory).toBe(join(parentDirectory, `lh-${process.getuid!()}-${hash}`));
    expect(Buffer.byteLength(socket.path)).toBeLessThanOrEqual(103);
    await mkdir(socket.directory, { mode: 0o700 });
    socketDirectory = socket.directory;
    await chmod(socket.directory, 0o755);
    expect(() => requireHolderSocketDirectory(socket.directory)).toThrow(socket.directory);
    expect(() => requireHolderSocketDirectory(socket.directory)).toThrow("mode 0755, expected 0700");
  } finally {
    if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test("a holder with a long state path publishes a canonical socket path clients can use", async () => {
  const parent = await mkdtemp("/tmp/lh-canonical-");
  const isolated = join(parent, "s".repeat(100));
  let child: Bun.Subprocess | undefined;
  let peer: HolderClient | undefined;
  try {
    await mkdir(isolated, { mode: 0o700 });
    child = launch(entry, ["--state-dir", isolated]);
    peer = await Promise.race([
      eventually(async () => {
        try { return await HolderClient.connect(isolated); } catch { return undefined; }
      }),
      child.exited.then((code) => { throw new Error(`Holder exited during startup with status ${code}`); }),
    ]);
    const record = JSON.parse(fs.readFileSync(join(isolated, "holder.json"), "utf8"));
    const { directory } = holderSocketLocation(isolated);
    expect(record.socketPath).toBe(join(fs.realpathSync(directory), "pty.sock"));
    expect(peer.pid).toBe(child.pid);
  } finally {
    peer?.close();
    if (child) await stopChild(child);
    await rm(parent, { recursive: true, force: true });
  }
});

test("a malformed holder launch record has a plain diagnostic", async () => {
  const root = await mkdtemp("/tmp/lh-broken-record-");
  try {
    await writeFile(join(root, "holder.json"), "{", { mode: 0o600 });
    try {
      readHolderLaunch(root);
      throw new Error("Expected a malformed launch record to fail");
    } catch (error) {
      expect(error).toHaveProperty("message", "Invalid holder launch record");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ensureHolder rejects an unsafe separate socket directory before spawning", async () => {
  const parent = await mkdtemp("/tmp/lh-socket-guard-");
  const isolated = join(parent, "s".repeat(100));
  let socketDirectory: string | undefined;
  const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("Attempted to spawn a holder with an unsafe socket directory");
  });
  try {
    await mkdir(isolated, { mode: 0o700 });
    const socket = holderSocketLocation(isolated);
    await mkdir(socket.directory, { mode: 0o700 });
    socketDirectory = socket.directory;
    await chmod(socket.directory, 0o755);
    await expect(ensureHolder(isolated, { entry })).rejects.toMatchObject({
      kind: "socket_directory",
      message: expect.stringContaining("mode 0755, expected 0700"),
    });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true });
    await rm(parent, { recursive: true, force: true });
  }
});

test("discovery retries a candidate that loses the holder lock", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-retry-");
  const realSpawn = Bun.spawn;
  const candidates: Bun.Subprocess[] = [];
  let unlock: (() => void) | undefined;
  let peer: HolderClient | undefined;
  const spawn = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Parameters<typeof realSpawn>[1]) => {
    if (argv.at(-1) !== isolated) return realSpawn(argv, options);
    if (!candidates.length) unlock = acquireHolderLock(`${isolated}/holder.lock`);
    const child = trackHolder(realSpawn(argv, options));
    if (!candidates.length) void child.exited.then(() => { unlock?.(); unlock = undefined; });
    candidates.push(child);
    return child;
  }) as typeof Bun.spawn);
  try {
    // This exercises retry after losing the lock. The readiness deadline has its own tests.
    peer = await ensureHolder(isolated, { entry, timeoutMs: 15_000 });
    expect(candidates).toHaveLength(2);
    expect(await candidates[0]!.exited).not.toBe(0);
    expect(peer.pid).toBe(candidates[1]!.pid);
  } finally {
    spawn.mockRestore();
    peer?.close();
    await Promise.all(candidates.map(stopChild));
    unlock?.();
    await rm(isolated, { recursive: true, force: true });
  }
}, 45_000);

test("cancelling discovery while the holder lock is busy prevents a later candidate", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-cancel-");
  let unlock: (() => void) | undefined = acquireHolderLock(`${isolated}/holder.lock`);
  const abort = new AbortController();
  const spawn = spyOn(Bun, "spawn");
  try {
    const opening = ensureHolder(isolated, { entry: `${isolated}/missing.ts`, timeoutMs: 200, signal: abort.signal });
    abort.abort(new Error("Discovery cancelled"));
    unlock();
    unlock = undefined;
    await expect(opening).rejects.toThrow("Discovery cancelled");
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    unlock?.();
    await rm(isolated, { recursive: true, force: true });
  }
});

test("streams inventory changes after the baseline and reconnects in the same epoch", async () => {
  const changes: StreamFrame[] = [];
  client.onFrame((frame) => { if (frame.type === "inventory-change") changes.push(frame); });
  const baseline = await client.inventory(true);
  expect(baseline.terminals).toEqual([]);
  const terminal = spec("exec /bin/sleep 60");
  const descriptor = await client.rpc("spawn", terminal);
  await eventually(() => changes.length === 2 || undefined);
  expect(changes).toMatchObject([
    { seq: baseline.seq + 1, admittedOrdinal: 1, descriptor: { lifecycle: "starting" } },
    { seq: baseline.seq + 2, admittedOrdinal: 1, descriptor: { lifecycle: "running" } },
  ]);
  const previousEpoch = client.epoch;
  client.close();
  const reconnect = await reconnectHolder(directory, previousEpoch, AbortSignal.timeout(5_000));
  client = reconnect.client;
  peers.push(client);
  expect(reconnect.holderLost).toBe(false);
  expect((await client.inventory()).terminals).toEqual([descriptor]);
});

test("an unacknowledged stream is detached while a healthy observer keeps receiving", async () => {
  const terminal = spec("stty -echo; printf READY; read line; printf '<%s>' \"$line\"; read line");
  await client.rpc("spawn", terminal);
  const healthy = await watch(client, terminal);
  const stalled = await HolderClient.connect(directory);
  peers.push(stalled);
  const frames: StreamFrame[] = [];
  stalled.onFrame((frame) => frames.push(frame));
  await eventually(() => healthy.output().includes("READY") || undefined);
  await stalled.rpc("attach", { terminalId: terminal.terminalId, epoch: client.epoch, control: false });
  await eventually(() => frames.find((frame) => frame.type === "terminal"));
  await eventually(() => frames.find((frame) => frame.type === "resync"), 12_000);
  expect(frames.at(-1)).toMatchObject({ type: "resync", reason: "stalled" });
  await client.input(healthy.cut.subscriptionId, Buffer.from("healthy\n"));
  await eventually(() => healthy.output().includes("<healthy>") || undefined);
  expect(healthy.received.some((frame) => frame.type === "resync")).toBe(false);
}, 25_000);

test("stops a signal-resistant job in another process group of the owned session", async () => {
  const terminal = spec(String.raw`set -m; (trap '' HUP TERM; exec /bin/sleep 60) & printf 'JOB:%s\n' "$!"; wait`);
  terminal.argv[0] = "/bin/bash";
  const root = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  const pid = await eventually(() => {
    const match = /JOB:(\d+)/.exec(view.output());
    return match ? Number(match[1]) : undefined;
  });
  const job = await eventually(() => processIdentity(pid) ?? undefined);
  expect(job.session).toBe(root.pid!);
  expect(job.group).not.toBe(root.pid!);
  const ended = await client.rpc("stop", { terminalId: terminal.terminalId, epoch: client.epoch, close: false });
  expect(ended.exit?.cleanupFailed).toBe(false);
  const after = processIdentity(pid);
  expect(!after || after.zombie || after.identity !== job.identity).toBe(true);
});

test("rejects an acknowledgement beyond the last sent sequence", async () => {
  const terminal = spec("printf READY; read line");
  await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.received.find((frame) => frame.type === "live"));
  await expect(client.rpc("ack", { subscriptionId: view.cut.subscriptionId, seq: Number.MAX_SAFE_INTEGER }))
    .rejects.toMatchObject({ code: "BAD_CURSOR" });
});

test("preserves the launching umask inside the PTY while keeping holder state private", async () => {
  const mask = process.umask();
  const terminal = spec("umask; touch f; mkdir d; ls -ld f d");
  await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.records().find((record) => record.kind === "exit"));
  expect(view.output()).toMatch(new RegExp(`^0*${mask.toString(8)}\\r?\\n`));
  expect((await stat(`${directory}/f`)).mode & 0o777).toBe(0o666 & ~mask);
  expect((await stat(`${directory}/d`)).mode & 0o777).toBe(0o777 & ~mask);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
  for (const name of ["pty.sock", "holder.lock", "holder.json"]) {
    expect((await lstat(`${directory}/${name}`)).mode & 0o777).toBe(0o600);
  }
});

test("closing caught-up sessions releases every viewer past the subscription limit", async () => {
  const observer = await HolderClient.connect(directory);
  peers.push(observer);
  for (let ordinal = 1; ordinal <= 65; ordinal++) {
    const terminal = spec("true", ordinal);
    await client.rpc("spawn", terminal);
    const views = await Promise.all([watch(client, terminal), watch(observer, terminal, undefined, false)]);
    try {
      await Promise.all(views.map(async (view) => {
        const exit = await view.waitFor("exit frame", (frame) => frame.type === "terminal" && frame.kind === "exit");
        expect(view.records().at(-1)).toBe(exit);
        expect(await view.acknowledged()).toBeNull();
      }));
      const stoppedAt = performance.now();
      const released = views.map(async (view) => {
        const closed = await view.waitFor("closed resync", (frame) => frame.type === "resync");
        expect(performance.now() - stoppedAt).toBeLessThan(2_000);
        expect(closed).toMatchObject({ reason: "closed", subscriptionId: view.cut.subscriptionId });
      });
      await Promise.all([
        client.rpc("stop", { terminalId: terminal.terminalId, epoch: terminal.epoch, close: true }),
        ...released,
      ]);
    } finally {
      for (const view of views) view.unsubscribe();
    }
  }
}, 120_000);

test("detach is idempotent after either explicit detach or holder resync", async () => {
  const terminal = spec("true");
  await client.rpc("spawn", terminal);
  const first = await watch(client, terminal, undefined, false);
  const detached = { subscriptionId: first.cut.subscriptionId };
  expect(await client.rpc("detach", detached)).toBeNull();
  expect(await client.rpc("detach", detached)).toBeNull();

  const second = await watch(client, terminal, undefined, false);
  await eventually(() => second.records().find((record) => record.kind === "exit"));
  await client.rpc("stop", { terminalId: terminal.terminalId, epoch: terminal.epoch, close: true });
  await eventually(() => second.received.find((frame) => frame.type === "resync"));
  expect(await client.rpc("detach", { subscriptionId: second.cut.subscriptionId })).toBeNull();
  await expect(client.rpc("detach", { subscriptionId: second.cut.subscriptionId + 1 }))
    .rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("frees the active slot on every failed spawn", async () => {
  for (let ordinal = 1; ordinal <= MAX_ACTIVE + 1; ordinal++) {
    const terminal = { ...spec("true", ordinal), cwd: `${directory}/missing` };
    await expect(client.rpc("spawn", terminal)).rejects.toMatchObject({ code: "SPAWN_FAILED" });
  }
  expect((await client.rpc("diagnostics", {})).active).toBe(0);
  expect((await client.rpc("spawn", spec("read line", MAX_ACTIVE + 2))).lifecycle).toBe("running");
});

test("rejects an owner-only regular file at the socket path", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-kind-");
  try {
    await Bun.write(`${isolated}/holder.json`, JSON.stringify({
      epoch: client.epoch, pid: client.pid, token: "0".repeat(64), version: { major: 1, minor: 0 },
    }));
    await chmod(`${isolated}/holder.json`, 0o600);
    await writeFile(`${isolated}/pty.sock`, "", { mode: 0o600 });
    expect(() => readHolderLaunch(isolated)).toThrow("Unsafe holder state permissions");
  } finally { await rm(isolated, { recursive: true, force: true }); }
});

test("keeps the holder lock outside terminal child descriptors", async () => {
  const terminal = spec("printf READY; read line");
  const child = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);
  expect(openFileCount(child.pid!)).toBe(3);
});

test("refuses the holder lock when the descriptor lacks close-on-exec", () => {
  const { symbols, close } = dlopen("libSystem.B.dylib", {
    // Not fcntl(F_SETFD, 0): Bun FFI cannot pass its variadic argument on arm64.
    ioctl: { args: ["i32", "u64"], returns: "i32" },
  });
  const fstat = fs.fstatSync;
  const fstatWithoutCloseOnExec = ((fd: number, options?: fs.StatOptions) => {
    expect(symbols.ioctl(fd, 0x20006602n)).toBe(0); // FIONCLEX, _IO('f', 2)
    return fstat(fd, options);
  }) as typeof fstat;
  const clearFlag = spyOn(fs, "fstatSync").mockImplementation(fstatWithoutCloseOnExec);
  try {
    expect(() => {
      const unlock = acquireHolderLock(`${directory}/test.lock`);
      unlock();
    }).toThrow("Cannot protect holder lock");
  } finally {
    clearFlag.mockRestore();
    close();
  }
});

test("refuses to stop a session using an owned process that is not its leader", async () => {
  const terminal = spec("sleep 60 & printf 'CHILD:%s\\n' \"$!\"; wait");
  const root = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  const child = await eventually(() => {
    const match = /CHILD:(\d+)/.exec(view.output());
    return match ? processIdentity(Number(match[1])) ?? undefined : undefined;
  });
  expect(child.session).toBe(root.pid!);
  expect(child.pid).not.toBe(child.session);
  expect(await stopOwned(child)).toBe(false);
});

test("skips a signal when the target's recorded start identity no longer matches", async () => {
  const terminal = spec("printf READY; read line");
  const child = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);
  const identity = processIdentity(child.pid!)!;
  const kill = spyOn(process, "kill").mockReturnValue(true);
  try {
    expect(signalOwned([{ ...identity, identity: "stale" }], "SIGTERM")).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  } finally { kill.mockRestore(); }
});

test("reclaims a stale startup-mode socket under the holder lock", async () => {
  const first = children[0]!;
  const oldEpoch = client.epoch;
  const socketPath = readHolderLaunch(directory).socketPath;
  first.kill("SIGKILL");
  await first.exited;
  await client.closed;
  await rm(`${directory}/holder.json`);
  await chmod(socketPath, 0o700);

  const restarted = launch(entry, ["--state-dir", directory]);
  client = await Promise.race([
    eventually(async () => {
      try { return await HolderClient.connect(directory); } catch { return undefined; }
    }),
    restarted.exited.then((code) => { throw new Error(`Holder exited during recovery with status ${code}`); }),
  ]);
  peers.push(client);
  expect(client.epoch).not.toBe(oldEpoch);
  expect((await lstat(socketPath)).mode & 0o777).toBe(0o600);
});

test("keeps a live owner-only socket and tells the user how to recover", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-live-");
  const socketPath = `${isolated}/pty.sock`;
  const connections = new Set<Socket>();
  const listener = createServer((socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  let candidate: Bun.Subprocess | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
    const { ino } = await lstat(socketPath);
    const started = trackHolder(Bun.spawn([process.execPath, "--no-env-file", entry, "--state-dir", isolated], {
      stderr: "pipe",
    }));
    candidate = started;
    const outcome = await eventually(async () => {
      if (started.exitCode !== null) return started.exitCode;
      if (await Bun.file(`${isolated}/holder.json`).exists()) return "started";
    });
    expect(outcome).toBe(1);
    expect((await lstat(socketPath)).ino).toBe(ino);
    expect(await new Response(started.stderr).text()).toContain(
      "Holder socket is already listening. Reconnect to the running holder or choose a different --state-dir.",
    );
  } finally {
    if (candidate?.exitCode === null && candidate.signalCode === null) candidate.kill("SIGTERM");
    await candidate?.exited;
    for (const socket of connections) socket.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await rm(isolated, { recursive: true, force: true });
  }
});

test("keeps an unsafe socket entry and tells the user how to recover", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-unsafe-");
  const socketPath = `${isolated}/pty.sock`;
  try {
    await symlink("/dev/null", socketPath);
    const candidate = trackHolder(Bun.spawn([process.execPath, "--no-env-file", entry, "--state-dir", isolated], {
      stderr: "pipe",
    }));
    children.push(candidate);
    expect(await candidate.exited).toBe(1);
    expect((await lstat(socketPath)).isSymbolicLink()).toBe(true);
    expect(await new Response(candidate.stderr).text()).toContain(
      "Holder socket has an unexpected type, owner, or mode. Choose a different --state-dir or correct the entry after confirming no holder is using it.",
    );
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
});

test("cancels drain without restarting or losing terminals", async () => {
  const first = await client.rpc("spawn", spec("read line"));
  expect(await client.rpc("drain", { action: "begin" })).toEqual({ active: 1, draining: true });
  await expect(client.rpc("spawn", spec("read line", 2))).rejects.toMatchObject({ code: "DRAINING" });
  for (let count = 0; count < 2; count++) {
    const cancelled = { action: "cancel" } as const;
    expect(await client.rpc("drain", cancelled)).toEqual({ active: 1, draining: false });
  }
  expect(await client.inventory()).toMatchObject({ epoch: first.epoch, draining: false, terminals: [first] });
  expect((await client.rpc("spawn", spec("read line", 2))).lifecycle).toBe("running");
});

test("refuses drain cancel and new spawns during SIGTERM shutdown", async () => {
  const holder = children[0]!;
  const terminal = spec("umask 077; trap '' HUP INT; trap ': > stopping' TERM; printf READY; while :; do :; done");
  const first = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);
  holder.kill("SIGTERM");
  await eventually(async () => (await Bun.file(`${directory}/stopping`).exists()) || undefined);
  const cancel = await client.rpc("drain", { action: "cancel" }).catch((error: unknown) => error);
  const spawn = await client.rpc("spawn", spec("read line", 2)).then(
    async (late) => {
      const root = late.pid === null ? null : processIdentity(late.pid);
      if (root && root.identity === late.processIdentity) await stopOwned(root);
      return late;
    },
    (error: unknown) => error,
  );
  expect(await holder.exited).toBe(0);
  expect(processIdentity(first.pid!)).toBeNull();
  expect([cancel, spawn]).toMatchObject([{ code: "BUSY" }, { code: "DRAINING" }]);
});

test.each(["state directory", "socket path"] as const)("stops the holder and shells when it loses its %s", async (target) => {
  const holder = children[0]!;
  const terminal = spec("printf READY; read line");
  const shell = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("READY") || undefined);

  const socket = `${directory}/pty.sock`;
  if (target === "state directory") {
    await rm(directory, { recursive: true });
  } else {
    await rm(socket);
    await writeFile(socket, "replacement", { mode: 0o600 });
  }

  await eventually(() => holder.exitCode ?? undefined, 3_000);
  expect(await holder.exited).toBe(0);
  expect(processIdentity(shell.pid!)).toBeNull();
  if (target === "socket path") expect(await Bun.file(socket).text()).toBe("replacement");
});

test("a holder candidate never creates a missing state directory", async () => {
  const missing = `${directory}/missing`;
  const holder = launch(entry, ["--state-dir", missing]);
  await eventually(() => holder.exitCode ?? undefined, 1_500);
  expect(await holder.exited).toBe(1);
  await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
});

test("exits unsuccessfully when terminal cleanup reports failure during SIGTERM shutdown", async () => {
  const isolated = await mkdtemp("/tmp/lanehouse-cleanup-");
  const holder = launch(entry, ["--state-dir", isolated], undefined, ["--preload", cleanupFailure]);
  try {
    const peer = await Promise.race([
      eventually(async () => {
        try { return await HolderClient.connect(isolated); } catch { return undefined; }
      }),
      holder.exited.then((code) => { throw new Error(`Holder exited during startup with status ${code}`); }),
    ]);
    peers.push(peer);
    const terminal = await peer.rpc("spawn", {
      ...spec("read line"), epoch: peer.epoch, cwd: isolated,
    });
    holder.kill("SIGTERM");
    expect(await holder.exited).toBe(1);
    expect(processIdentity(terminal.pid!)).toBeNull();
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGTERM");
    await holder.exited;
    await rm(isolated, { recursive: true, force: true });
  }
});

test("targets the shell with signal and its foreground job with Ctrl-C input", async () => {
  const terminal = spec(String.raw`set -m
trap ':' INT
/bin/sh -c 'trap "printf JOBINT; exit 0" INT; printf "JOBREADY:%s\\n" "$$"; read line; printf "JOB:%s" "$line"; read line'
status=$?
exit "$status"`);
  terminal.argv[0] = "/bin/bash";
  const root = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  const job = await eventually(() => {
    const match = /JOBREADY:(\d+)/.exec(view.output());
    return match ? processIdentity(Number(match[1])) ?? undefined : undefined;
  });
  expect(job.session).toBe(root.pid!);
  expect(job.group).not.toBe(root.pid!);
  const subscriptionId = view.cut.subscriptionId;
  await client.rpc("signal", { subscriptionId, signal: "SIGINT" });
  await client.input(subscriptionId, Buffer.from("still-running\n"));
  await eventually(() => view.output().includes("JOB:still-running") || undefined);
  await client.input(subscriptionId, Uint8Array.of(3));
  await eventually(() => view.records().find((record) => record.kind === "exit"));
  expect(view.output()).toContain("JOBINT");
});

test("passes the explicit terminal environment without inheriting private holder values", async () => {
  const terminal = {
    ...spec('printf "ENV=%s:%s:%s" "$VISIBLE" "${HOLDER_TEST_PRIVATE-unset}" "$TERM"; read line'),
    env: { VISIBLE: "login-value", FIXTURE: "second-value" },
  };
  const descriptor = await client.rpc("spawn", terminal);
  const view = await watch(client, terminal);
  await eventually(() => view.output().includes("ENV=login-value:unset:xterm-256color") || undefined);
  expect(descriptor).not.toHaveProperty("env");
  expect((await client.inventory()).terminals[0]).not.toHaveProperty("env");
  expect(await client.rpc("spawn", { ...terminal, env: { FIXTURE: "second-value", VISIBLE: "login-value" } }))
    .toEqual(descriptor);
  await expect(client.rpc("spawn", { ...terminal, env: { ...terminal.env, VISIBLE: "different" } }))
    .rejects.toMatchObject({ code: "CONFLICT" });
});

test("includes all 32 live terminals and eight retained exits in a complete inventory", async () => {
  for (let ordinal = 1; ordinal <= 9; ordinal++) await client.rpc("spawn", spec("true", ordinal));
  await eventually(async () => {
    const { active, exited } = await client.rpc("diagnostics", {});
    return active === 0 && exited === 8 || undefined;
  });

  const live = [];
  for (let ordinal = 10; ordinal <= 41; ordinal++) {
    live.push(await client.rpc("spawn", spec("read line", ordinal)));
  }
  await expect(client.rpc("spawn", spec("read line", 42))).rejects.toMatchObject({ code: "CAPACITY" });

  const { terminals } = await client.inventory(true);
  expect(terminals).toHaveLength(40);
  expect(terminals.filter((row) => row.lifecycle === "exited")).toHaveLength(8);
  expect(terminals.filter((row) => row.lifecycle !== "exited")).toEqual(live);
});
