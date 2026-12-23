import { lstatSync } from "node:fs";
import { HolderClient, holderEndpointMissing, readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { tryAcquireHolderLock } from "../../../packages/holder-client/src/lock.ts";
import { holderPaths, isMissing, requirePrivate } from "../../../packages/holder-client/src/state.ts";

async function connectForStop(directory: string): Promise<HolderClient | undefined> {
  try {
    const { version: { major, minor } } = readHolderLaunch(directory);
    return await HolderClient.connect(directory, { major, minMinor: minor, maxMinor: minor });
  } catch (error) {
    let release: ReturnType<typeof tryAcquireHolderLock>;
    try {
      const { root, lockPath } = holderPaths(directory);
      requirePrivate(lstatSync(root), "directory");
      release = tryAcquireHolderLock(lockPath);
    } catch (lockError) {
      if (isMissing(lockError) && holderEndpointMissing(error)) return;
      throw lockError;
    }
    if (!release) throw new Error("A Lanehouse holder is running but could not be reached.", { cause: error });
    release();
    if (holderEndpointMissing(error)) return;
    throw new Error("Could not verify or reach a Lanehouse holder for this state directory.", { cause: error });
  }
}

export async function stopHolder(directory: string): Promise<"stopped" | "not-running"> {
  const client = await connectForStop(directory);
  if (!client) return "not-running";
  try {
    await client.rpc("drain", { action: "begin" });
    const { terminals } = await client.inventory();
    let incomplete = false;
    for (const { terminalId, lifecycle, exit } of terminals) {
      if (lifecycle === "exited") {
        incomplete ||= !!exit?.cleanupFailed;
        continue;
      }
      const stopped = await client.rpc("stop", { epoch: client.epoch, terminalId, close: false });
      incomplete ||= stopped.lifecycle !== "exited" || !!stopped.exit?.cleanupFailed;
    }
    if (incomplete) throw new Error("Could not confirm terminal cleanup. The holder remains in drain mode.");
    await client.rpc("drain", { action: "shutdown" });
  } finally {
    client.close();
  }

  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    try {
      if (readHolderLaunch(directory).epoch !== client.epoch) return "stopped";
    } catch (error) {
      if (isMissing(error)) return "stopped";
      throw error;
    }
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for the holder to stop.");
}
