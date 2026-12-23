import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { HolderClient } from "../../../packages/holder-client/src/index.ts";
import { holderSocketLocation } from "../../../packages/holder-client/src/state.ts";
import { HolderFault, type HolderInventory, type SpawnSpec } from "../src/holder.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { spawnEnvironment, UnixHolder } from "../src/unix-holder.ts";

const grid = { cols: 80, rows: 24 };

test("a lane terminal starts with its identity values and the lanehouse folder first on PATH", () => {
  const base = { PATH: "/opt/tools:/bin", HOME: "/home/u" };
  // A plain terminal is unchanged.
  expect(spawnEnvironment(base, {})).toEqual(base);
  expect(spawnEnvironment(base, { path: "/opt/bin" })).toEqual({ ...base, PATH: "/opt/bin" });
  const lane = spawnEnvironment(base, {
    extraEnv: { LANEHOUSE_AGENT_TOKEN_FILE: "/s/agents/a.token", LANEHOUSE_BIN: "/s/bin" }, pathPrefix: "/s/bin",
  });
  expect(lane).toEqual({ HOME: "/home/u", PATH: "/s/bin:/opt/tools:/bin",
    LANEHOUSE_AGENT_TOKEN_FILE: "/s/agents/a.token", LANEHOUSE_BIN: "/s/bin" });
  // The base itself is never changed.
  expect(base.PATH).toBe("/opt/tools:/bin");
});

test("the adapter preserves the socket_directory launch error kind", async () => {
  const root = await mkdtemp("/tmp/lh-adapter-");
  const state = join(root, "s".repeat(100));
  const holder = new UnixHolder(state, {});
  let socketDir: string | undefined;
  try {
    await mkdir(state, { mode: 0o700 });
    const socket = holderSocketLocation(state);
    await mkdir(socket.directory, { mode: 0o700 });
    socketDir = socket.directory;
    await chmod(socketDir, 0o755);
    await expect(holder.inventory()).rejects.toMatchObject({ kind: "socket_directory" });
  } finally {
    holder.close();
    if (socketDir) await rm(socketDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("the adapter preserves a definitive spawn failure from the holder", async () => {
  await withHolder(async (holder, directory, initial) => {
    const spec = shell(directory, initial.epoch, 1, "exit 0");
    await expect(holder.spawn({ ...spec, argv: [join(directory, "missing-shell"), "-c", "exit 0"] }))
      .rejects.toMatchObject({ kind: "rejected", code: "SPAWN_FAILED" });
  });
});

test("real holder admits ordinal gaps, orders fresh inventories, and deduplicates identical spawns", async () => {
  await withHolder(async (holder, directory, initial) => {
    const spec = shell(directory, initial.epoch, 3, "read line");
    const raw = await HolderClient.connect(directory);
    try {
      const mutation = raw.rpc("spawn", {
        terminalId: spec.terminalId, epoch: initial.epoch, ordinal: spec.spawnOrdinal, name: spec.name,
        role: "shell", profile: "default", cwd: spec.cwd, argv: [...spec.argv], grid, env: { PATH: "/bin" },
      });
      const cut = await raw.inventory();
      expect(cut.admittedOrdinal).toBe(3);
      expect(cut.terminals.map((row) => row.terminalId)).toContain(spec.terminalId);
      const first = await mutation;
      const adopted = await holder.spawn(spec);
      expect(adopted.lifecycle).toBe("running");
      expect((await raw.inventory()).terminals[0]!.processIdentity).toBe(first.processIdentity);
      await expect(holder.spawn({ ...spec, name: "Conflict" })).rejects.toMatchObject({ kind: "rejected" });
      await expect(holder.spawn(shell(directory, initial.epoch, 2, "exit 0"))).rejects.toBeInstanceOf(HolderFault);
    } finally {
      raw.close();
    }
  });
});

test("real holder watch catches up with complete, ordered snapshots and confirms repeated close", async () => {
  await withHolder(async (holder, directory, initial) => {
    const first = shell(directory, initial.epoch, 1, "read line");
    const second = shell(directory, initial.epoch, 2, "read line");
    await holder.spawn(first);
    const changes: (HolderInventory | undefined)[] = [];
    const unwatch = await holder.watch(initial, (snapshot) => changes.push(snapshot));
    expect(changes[0]?.terminals.map((row) => row.terminalId)).toEqual([first.terminalId]);
    await holder.spawn(second);
    await eventually(() => changes.at(-1)?.terminals.length === 2);
    const maintenance = await HolderClient.connect(directory);
    try {
      await maintenance.rpc("drain", { action: "begin" });
      await eventually(() => changes.at(-1)?.draining);
      await maintenance.rpc("drain", { action: "cancel" });
      await eventually(() => changes.at(-1)?.draining === false);
    } finally { maintenance.close(); }
    expect(changes.every((row, index) => index === 0 || row!.seq > changes[index - 1]!.seq)).toBe(true);
    expect(await holder.stop(first)).toMatchObject({ lifecycle: "exited" });
    expect((await holder.inventory()).terminals).toContainEqual(expect.objectContaining({
      terminalId: first.terminalId, lifecycle: "exited",
    }));
    expect(await holder.stop(first, true)).toMatchObject({ lifecycle: "exited" });
    expect(await holder.stop(first, true)).toBeUndefined();
    expect((await holder.inventory()).terminals.map((row) => row.terminalId)).toEqual([second.terminalId]);
    holder.close();
    await eventually(() => changes.at(-1) === undefined);
    unwatch();
  });
});

test("real holder reads return immediately, retain contiguous records until ACK, and allow repeat detach", async () => {
  await withHolder(async (holder, directory, initial) => {
    const spec = shell(directory, initial.epoch, 1, "stty -echo; read line; printf 'result:%s\\n' \"$line\"");
    await holder.spawn(spec);
    const view = await holder.attach(spec, undefined, () => {});
    expect(await view.read(view.afterSeq, 1)).toEqual([]);
    await eventually(() => view.replayReady?.());
    expect(await view.claimControl?.()).toBe(true);
    await holder.resize(spec, { cols: 94, rows: 28 });
    await holder.input(spec, Buffer.from("marker\n"));
    let cursor = view.afterSeq;
    const records = [];
    for (;;) {
      const record = await eventually(async () => (await view.read(cursor, 1))[0]);
      expect(record.seq).toBe(cursor + 1);
      cursor++;
      expect(await view.read(cursor - 1, 1)).toEqual([record]);
      view.ack(cursor);
      records.push(record);
      if (record.kind === "exit") break;
    }
    expect(records[0]).toMatchObject({ kind: "resize", grid: { cols: 94, rows: 28 } });
    const output = Buffer.concat(records.flatMap((row) => row?.kind === "output" ? [row.bytes] : [])).toString();
    expect(output).toContain("result:marker");
    expect(records.at(-1)).toMatchObject({ kind: "exit", exit: { code: 0 } });
    await expect(view.read(cursor - 1, 0)).rejects.toMatchObject({ kind: "gap" });
    await expect(view.read(cursor - 1, 1)).rejects.toMatchObject({ kind: "gap" });
    holder.close();
    view.detach();
    view.detach();
  });
});

test("a real descriptor outside the server schema invalidates the whole inventory", async () => {
  await withHolder(async (holder, directory, initial) => {
    let disconnected = false;
    const unwatch = await holder.watch(initial, (snapshot) => { disconnected ||= !snapshot; });
    const malformed = await HolderClient.connect(directory);
    try {
      await malformed.rpc("spawn", {
        terminalId: crypto.randomUUID(), epoch: initial.epoch, ordinal: 1, name: "Shell fixture",
        role: "INVALID ROLE", profile: "default", cwd: directory, argv: ["/bin/sh", "-c", "read line"],
        grid, env: { PATH: "/bin" },
      });
      await eventually(() => disconnected);
      await expect(holder.inventory()).rejects.toMatchObject({ kind: "unavailable" });
    } finally {
      unwatch();
      malformed.close();
    }
  });
});

function shell(cwd: string, holderEpoch: string, spawnOrdinal: number, script: string): SpawnSpec {
  return {
    cwd, holderEpoch, spawnOrdinal, grid, terminalId: crypto.randomUUID(), name: "Fixture shell",
    argv: ["/bin/sh", "-c", script],
  };
}

async function withHolder(run: (holder: UnixHolder, dir: string, initial: HolderInventory) => Promise<void>) {
  const directory = await mkdtemp("/tmp/lh-adapter-");
  const holder = new UnixHolder(directory, { PATH: "/bin" });
  try { await run(holder, directory, await holder.inventory()); }
  finally {
    holder.close();
    try { await stopHolder(directory); } finally { await rm(directory, { recursive: true, force: true }); }
  }
}

async function eventually<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for a holder condition");
}
