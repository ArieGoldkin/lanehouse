import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const fixture = fileURLToPath(new URL("./claude-process-fds-fixture.ts", import.meta.url));

// Bun 1.3.14 closes extra stdio "pipe" fds of a node:child_process child twice: once when the
// stream closes and again when the Subprocess is garbage-collected. On macOS SQLite guards its
// fds, so the second close of a reused number makes the kernel SIGKILL the whole process.
test.skipIf(process.platform !== "darwin")(
  "a closed protocol child never closes a descriptor that SQLite reused and leaks none",
  async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", fixture], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect({ code, signal: child.signalCode, stdout: stdout.trim(), stderr: stderr.trim() })
      .toEqual({ code: 0, signal: null, stdout: "survived 48 databases\nleaked 0 descriptors", stderr: "" });
  },
  30_000,
);
