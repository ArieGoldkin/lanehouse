import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const [marker, mode, release] = process.argv.slice(2);
if (!marker) throw new Error("Missing process ownership marker path");

if (mode === "grandchild") {
  // The ownership marker is removed during exit cleanup, just before the stderr drain.
  const deadline = performance.now() + 2000;
  while (existsSync(marker) && performance.now() < deadline) await Bun.sleep(5);
  if (existsSync(marker)) throw new Error("Process exit was not cleaned up");
  process.stderr.write("late startup diagnostic\n");
  if (release) {
    const deadline = performance.now() + 2000;
    while (!existsSync(release) && performance.now() < deadline) await Bun.sleep(5);
  }
} else {
  // Leave the Claude process group so the fixture can keep stderr open during cleanup.
  const grandchild = spawn(process.execPath, ["--no-env-file", import.meta.path, marker, "grandchild", mode ?? ""], {
    detached: true, stdio: ["ignore", "ignore", "inherit"],
  });
  await new Promise<void>((resolve, reject) => grandchild.once("spawn", resolve).once("error", reject));
  grandchild.unref();
  process.exitCode = 1;
}
