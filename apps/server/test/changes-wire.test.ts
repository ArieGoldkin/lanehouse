import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerMessage, Worktree } from "../../../packages/contracts/src/index.ts";
import { gitHooksForTests } from "../src/worktrees.ts";
import { LaneWorld } from "./lane-fixture.ts";
import { command, type WireClient } from "./wire-client.ts";

// Worktree.changes over the page's own socket.
type Result = Extract<ServerMessage, { type: "worktree.changes.result" }>;
let world: LaneWorld;
let worktree: Worktree;
let removed: string;
const path = process.env.PATH;
setDefaultTimeout(30_000);

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-changes-wire-");
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`.quiet();
  ({ worktree, sessionId: removed } = await newWorktree("Lane"));
  await writeFile(join(worktree.checkout!, "new.txt"), "a\nb\n");
});
afterEach(async () => {
  process.env.PATH = path;
  const left = join(world.dir, "pids");
  if (existsSync(left)) for (const pid of (await readFile(left, "utf8")).trim().split("\n").map(Number)) if (alive(pid)) process.kill(pid, "SIGKILL");
  delete gitHooksForTests.around;
  await world.tearDown();
});

async function newWorktree(title: string) {
  const { sessionId, worktreeId } = await world.wire(async (peer) => (await peer.command(command("session.open",
    { projectRoot: world.root, profile: "conversation", title, workspace: { kind: "new_worktree" } }))).result!);
  return world.wire(async (_peer, _launch, rows) => {
    const row = rows.find((row) => row.entity === "worktree" && row.value.id === worktreeId);
    return { sessionId: sessionId!, worktree: row!.value as Worktree };
  });
}

function ask(peer: WireClient, worktreeId: string) {
  const readId = crypto.randomUUID();
  peer.send({ type: "worktree.changes", readId, worktreeId });
  return () => peer.find((frame): frame is Result => !(frame instanceof Uint8Array) && frame.type === "worktree.changes.result" && frame.readId === readId);
}

test("a page reads a folder's changes by its id; one nobody knows, or one that was removed, is refused", async () => {
  await world.wire(async (peer) => {
    expect(await ask(peer, worktree.id)()).toMatchObject({ state: "read", files: 1, uncommitted: 1, added: 2, deleted: 0,
      list: [{ path: "new.txt", change: "new", added: 2, deleted: 0, uncommitted: true }] });
    expect(await ask(peer, crypto.randomUUID())()).toMatchObject({ state: "unavailable" });
    expect((await peer.command(command("worktree.remove", { worktreeId: worktree.id, force: true, sessionId: removed }))).status).toBe("applied");
    expect(await ask(peer, worktree.id)()).toEqual({ type: "worktree.changes.result", readId: expect.any(String), state: "unavailable" });
  });
});

test("one git job at a time: two reads and a New chat check take turns", async () => {
  let running = 0;
  let most = 0;
  gitHooksForTests.around = async (_args, when) => {
    running += when === "before" ? 1 : -1;
    most = Math.max(most, running);
    await Bun.sleep(1);
  };
  await world.wire(async (peer) => {
    const first = ask(peer, worktree.id);
    peer.send({ type: "git.probe", probeId: crypto.randomUUID(), projectRoot: world.root });
    const second = ask(peer, worktree.id);
    expect((await first()).state).toBe("read");
    expect((await peer.take("git.probe.result")).state).toBe("repo");
    expect((await second()).state).toBe("read");
  });
  expect(most).toBe(1);
});

test("a flood of reads is refused, and the connection stays", async () => {
  await world.wire(async (peer) => {
    const reads = Array.from({ length: 5 }, () => ask(peer, worktree.id));
    expect((await peer.take("error")).code).toBe("CAPACITY");
    for (const read of reads.slice(0, 4)) expect((await read()).state).toBe("read");
  });
});

// A `git` that hangs at one command and ignores a polite stop. Returns the pids of those it started.
async function hangingGit(command: string) {
  const pids = join(world.dir, "pids");
  await mkdir(join(world.dir, "slow-git"));
  await writeFile(join(world.dir, "slow-git", "git"), `#!/bin/sh
case " $* " in *" ${command} "*) echo $$ >> "${pids}"; trap "" TERM; while :; do sleep 0.05; done;; esac
exec "${Bun.which("git", { PATH: path })}" "$@"
`, { mode: 0o755 });
  Bun.spawnSync([join(world.dir, "slow-git", "git"), "--version"]);
  process.env.PATH = `${join(world.dir, "slow-git")}:${path}`;
  return async () => existsSync(pids) ? (await readFile(pids, "utf8")).trim().split("\n").map(Number) : [];
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("a New chat check whose page is gone stops its git too", async () => {
  const started = await hangingGit("--show-toplevel");
  await world.wire(async (peer) => {
    peer.send({ type: "git.probe", probeId: crypto.randomUUID(), projectRoot: world.root });
    while (!(await started()).length) await Bun.sleep(10);
  });
  const [pid] = await started();
  const closed = performance.now();
  while (alive(pid!)) await Bun.sleep(10);
  // Its own limit is 10 seconds.
  expect(performance.now() - closed).toBeLessThan(5_000);
});

test("a chat goes on while a git hangs, and closing the page stops that git and starts no waiting one", async () => {
  const chat = await world.openChat("Chat");
  const started = await hangingGit("status");
  await world.wire(async (peer) => {
    ask(peer, worktree.id);
    ask(peer, worktree.id);
    while (!(await started()).length) await Bun.sleep(10);
    expect((await world.view(peer, chat)).state).toBe("ready");
    expect(alive((await started())[0]!)).toBe(true);
  });
  const [pid] = await started();
  while (alive(pid!)) await Bun.sleep(10);
  // A second connection's git job after it shows that the server went on; no waiting read started a git.
  await world.wire(async (peer) => {
    peer.send({ type: "git.probe", probeId: crypto.randomUUID(), projectRoot: world.root });
    expect((await peer.take("git.probe.result")).state).toBe("repo");
  });
  expect(await started()).toEqual([pid!]);
});

test("a review page accepts only an indexed row of its current worktree inventory", async () => {
  await world.wire(async (peer) => {
    const request = async (file?: { inventory: string; index: number; offset: number }, worktreeId = worktree.id) => {
      const readId = crypto.randomUUID();
      peer.send({ type: "worktree.review", readId, worktreeId, view: "branch", ...(file && { file }) });
      return peer.take("worktree.review.result");
    };
    expect((await request(undefined, crypto.randomUUID())).state).toBe("unavailable");
    const list = await request();
    if (list.state !== "list") throw new Error("Expected review rows");
    expect(list.list.map(({ path }) => path)).toEqual(["new.txt"]);
    const file = { inventory: list.inventory, index: 0, offset: 0 };
    expect(await request(file)).toMatchObject({ state: "patch", lines: ["@@ -0,0 +1,2 @@", "+a", "+b"] });
    expect((await request({ ...file, index: 1 })).state).toBe("stale");
    await writeFile(join(worktree.checkout!, "new.txt"), "a\n".repeat(2_000));
    const large = await request();
    if (large.state !== "list") throw new Error("Expected review rows");
    const next = { ...file, inventory: large.inventory };
    const boundary = await request(next);
    expect(boundary).toMatchObject({ state: "patch", next: 2_000 });
    expect(await request({ ...next, offset: 2_000 })).toMatchObject({ state: "patch", lines: ["+a"] });
    await writeFile(join(worktree.checkout!, "another.txt"), "new row\n");
    expect((await request(file)).state).toBe("stale");
  });
}, 90_000);
