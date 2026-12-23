// Runs in its own process, so a broken run can never take the test runner with it.
// Each round releases one chat run, starts the next while the released run waits for GC, forces
// GC, and checks that the next run's descriptors are still open and its process group is alive.
// A stale second close of a reused number would shut the next run's lifetime pipe; its watchdog
// then sees EOF and stops its own process group. Prints one JSON line for the test to check.
import type { ChildProcess } from "node:child_process";
import { fstatSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";

const ROUNDS = 6;
const sandbox = await mkdtemp("/tmp/lh-claude-next-run-");
const pids: number[] = [];
const broken: { round: number; closed: number[] }[] = [];
const killed: number[] = [];
const left: number[] = [];

type Run = { pid: number; gateClosed: () => boolean; exited: () => boolean; close: () => Promise<void> };

function start(owner: ClaudeProcesses): Run {
  let gone = false;
  const spawned = owner.spawn({
    command: "/bin/sleep", args: ["30"], cwd: sandbox,
    env: { PATH: "/usr/bin:/bin" }, signal: new AbortController().signal,
  }, crypto.randomUUID(), () => { gone = true; });
  // The SDK type leaves out pid; the object is a node:child_process ChildProcess.
  const child = spawned.child as unknown as ChildProcess;
  const { pid } = child;
  if (!Number.isSafeInteger(pid) || pid! <= 1) throw new Error(`Unexpected pid ${pid}`);
  const gate = child.stdio[4];
  let gateClosed = !gate;
  gate?.once("close", () => { gateClosed = true; });
  pids.push(pid!);
  return { pid: pid!, gateClosed: () => gateClosed, exited: () => gone, close: spawned.close };
}

/** Waits for a condition, not for a fixed time; the deadline only bounds a hang. */
async function until(done: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const deadline = performance.now() + ms;
  while (!await done()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** The run passed its launch gate once its identity record is on disk. */
const records = async () => (await readdir(sandbox)).filter((name) => name.startsWith("protocol-child-")).length;

/**
 * Open descriptors of this process, each with the file it refers to. Mode is left out: macOS
 * reports a socket's shutdown state in its mode bits, so the released run's stdio sockets, which
 * Bun may close only later under load, would otherwise look new once their child has exited.
 */
function descriptors() {
  const open = new Map<number, string>();
  for (const name of readdirSync("/dev/fd")) {
    const fd = Number(name);
    try {
      const stat = fstatSync(fd);
      open.set(fd, `${stat.dev}:${stat.ino}`);
    } catch {
      // The directory handle used for the listing is already closed.
    }
  }
  return open;
}

/** EPERM means the group still exists: macOS reports it while its last member awaits reaping. */
function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

try {
  const owner = new ClaudeProcesses(sandbox);
  for (let round = 0; round < ROUNDS; round++) {
    // The run a Stop releases: started, closed, and no longer referenced by anything.
    await (async () => {
      const released = start(owner);
      await until(async () => await records() === 1, "the released run's record");
      await released.close();
      await until(async () => await records() === 0, "the released run's cleanup");
      await until(() => !groupAlive(released.pid), "the released run's process group to exit");
    })();
    // The next send's run, started while the released run's Subprocess still waits for GC.
    const before = descriptors();
    const next = start(owner);
    await until(async () => await records() === 1, "the next run's record");
    // The launch gate closes normally after the child reads it. Only track the descriptors
    // that should stay open for the rest of the run.
    await until(next.gateClosed, "the next run's launch gate to close");
    const added = [...descriptors()].filter(([fd, file]) => before.get(fd) !== file);
    if (!added.length) throw new Error("The next run opened no descriptors in this process");
    Bun.gc(true);
    await Bun.sleep(20);
    Bun.gc(true);
    // Any second close has happened by now; check the descriptors themselves, not a timer.
    const after = descriptors();
    const closed = added.filter(([fd, file]) => after.get(fd) !== file).map(([fd]) => fd);
    if (closed.length) broken.push({ round, closed });
    // A shut lifetime pipe makes the watchdog stop the group; give it time to show.
    await Bun.sleep(200);
    if (next.exited() || !groupAlive(next.pid)) killed.push(round);
    await next.close();
    await until(async () => await records() === 0, "the next run's cleanup");
    await until(() => !groupAlive(next.pid), "the next run's process group to exit");
  }
} finally {
  // Every run's process group must be gone; wait for the kernel to finish reaping.
  for (const pid of pids) {
    try {
      await until(() => !groupAlive(pid), `process group ${pid} to exit`);
    } catch {
      left.push(pid);
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
  await rm(sandbox, { recursive: true, force: true });
}
console.log(JSON.stringify({ rounds: ROUNDS, pids, broken, killed, left }));
