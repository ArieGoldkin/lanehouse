import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./claude-process-next-run-fixture.ts", import.meta.url));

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

function stop(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

// What users met from the Bun 1.3.14 double close: a released chat run's Subprocess, finalized by
// GC, closed its old pipe numbers again after the next run had reused them for its lifetime pipe.
// The next run's watchdog saw EOF and stopped its own CLI, and the reply failed with "The last
// reply could not finish." ClaudeProcesses uses the macOS holder platform (libSystem), so the
// test runs on macOS only; Linux CI cannot spawn a protocol child at all.
test.skipIf(process.platform !== "darwin")(
  "the next chat run survives GC of the run released before it",
  async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", fixture], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    // Without the fix the stale close can hit any descriptor of the fixture, even one its event
    // loop waits on. Stop it by pid well before the test timeout so this finally always runs.
    const guard = setTimeout(() => stop(child.pid), 45_000);
    try {
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect({ code, signal: child.signalCode, stderr: stderr.trim() }).toEqual({ code: 0, signal: null, stderr: "" });
      const result = JSON.parse(stdout.trim()) as { rounds: number; pids: number[]; broken: unknown[]; killed: number[]; left: number[] };
      expect(result).toMatchObject({ rounds: 6, broken: [], killed: [], left: [] });
      expect(result.pids).toHaveLength(12);
      for (const pid of result.pids) {
        expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
        expect(groupAlive(pid)).toBe(false);
      }
    } finally {
      clearTimeout(guard);
      if (child.exitCode === null && child.signalCode === null) stop(child.pid);
    }
  },
  60_000,
);
