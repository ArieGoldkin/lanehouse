// The parent lowers the descriptor limit. Exhaust it before calling the same provider as chat.
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeProcesses } from "../../server/src/agents/claude/process.ts";

const directory = mkdtempSync(join(tmpdir(), "lanehouse-pipe-limit-"));
const owner = new ClaudeProcesses(directory);
const held: number[] = [];
try {
  try {
    for (;;) held.push(openSync("/dev/null", "r"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error;
  }

  let failure: unknown;
  try {
    const launched = owner.spawn({
      command: "/bin/sh", args: ["-c", "exit 0"], cwd: directory,
      env: {}, signal: new AbortController().signal,
    }, crypto.randomUUID(), () => {});
    await launched.close();
  } catch (error) {
    failure = error;
  }
  if (!(failure instanceof Error)) throw new Error("The provider did not throw at the descriptor limit");
  console.log(failure.message);
} finally {
  for (const fd of held) closeSync(fd);
  rmSync(directory, { recursive: true, force: true });
}
// Keep the child fixture alive for pending events. A missing listener prints to stderr and fails it.
await Bun.sleep(50);
