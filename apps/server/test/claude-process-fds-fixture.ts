// Runs in its own process: a stale close() of a SQLite-guarded fd kills it with SIGKILL.
// Each round starts and closes a protocol child, lets SQLite take the lowest free fds,
// then forces GC so a finalized Subprocess closes any fd numbers it still records.
// It also counts this process's open fds around every round, so a leaked pipe end shows.
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { openFileCount } from "../../holder/src/platform.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";

const settledCount = async () => {
  Bun.gc(true);
  await Bun.sleep(10);
  return openFileCount(process.pid);
};

const sandbox = await mkdtemp("/tmp/lh-claude-fds-");
const databases: Database[] = [];
try {
  const owner = new ClaudeProcesses(sandbox);
  const options = (args: string[]) => ({
    command: "/bin/sh", args, cwd: sandbox, env: { PATH: "/bin" }, signal: new AbortController().signal,
  });
  const before = await settledCount();
  for (let round = 0; round < 12; round++) {
    const exited = Promise.withResolvers<void>();
    const diagnostic = `startup diagnostic ${round}`;
    let stderr = "";
    const child = owner.spawn(
      options(["-c", "printf '%s\\n' \"$1\" >&2", "lanehouse-fds", diagnostic]),
      crypto.randomUUID(), exited.resolve, (chunk) => { stderr += chunk; },
    );
    await exited.promise;
    await child.close();
    if (stderr !== `${diagnostic}\n`) throw new Error(`Missing stderr diagnostic in round ${round}`);
    await Bun.sleep(20);
    for (let index = 0; index < 4; index++) databases.push(new Database(join(sandbox, `reuse-${round}-${index}.sqlite`)));
    Bun.gc(true);
    await Bun.sleep(10);
  }
  // A NUL byte is refused before any child starts. The failed attempt must leave no descriptors.
  let refused = false;
  try { owner.spawn(options(["-c", "exit 0", "nul\0byte"]), crypto.randomUUID(), () => {}); } catch { refused = true; }
  if (!refused) throw new Error("A spawn with a NUL byte was not refused");
  console.log(`survived ${databases.length} databases`);
  for (const database of databases.splice(0)) database.close();
  console.log(`leaked ${await settledCount() - before} descriptors`);
} finally {
  for (const database of databases) database.close();
  await rm(sandbox, { recursive: true, force: true });
}
