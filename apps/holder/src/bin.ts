import { chmodSync, lstatSync, realpathSync, renameSync, rmdirSync, type BigIntStats } from "node:fs";
import { createConnection, createServer } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { BunVersionError, requireSupportedBun } from "../../../packages/bun-version.ts";
import {
  HolderLaunchError, holderPaths, holderSocketLocation, isMissing, publishHolderLaunch, removePrivate,
  requireHolderSocketDirectory, requirePrivate,
} from "../../../packages/holder-client/src/state.ts";
import { HOLDER_VERSION } from "../../../packages/contracts/src/holder.ts";
import { acquireHolderLock } from "../../../packages/holder-client/src/lock.ts";
import { Peer } from "./peer.ts";
import { Registry } from "./registry.ts";

const MAX_PEERS = 8;

class SocketReclaimError extends Error {}

const INSPECT_SOCKET = "Choose a different --state-dir or correct the entry after confirming no holder is using it.";

function stillOwns(path: string, bound: BigIntStats | undefined): boolean {
  if (!bound) return false;
  try {
    const current = lstatSync(path, { bigint: true });
    return current.dev === bound.dev && current.ino === bound.ino && current.birthtimeNs === bound.birthtimeNs;
  } catch { return false; }
}

async function reclaimSocket(path: string): Promise<void> {
  try {
    requirePrivate(lstatSync(path), "socket", true);
  } catch (error) {
    if (isMissing(error)) return;
    throw new SocketReclaimError(`Holder socket has an unexpected type, owner, or mode. ${INSPECT_SOCKET}`);
  }
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    probe.setTimeout(500);
    probe.once("connect", () => {
      reject(new SocketReclaimError("Holder socket is already listening. Reconnect to the running holder or choose a different --state-dir."));
      probe.destroy();
    });
    probe.once("timeout", () => {
      reject(new SocketReclaimError(`Holder socket did not respond. ${INSPECT_SOCKET}`));
      probe.destroy();
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve();
      else reject(new SocketReclaimError(`Cannot check whether the holder socket is live. ${INSPECT_SOCKET}`));
    });
  });
  try {
    removePrivate(path, "socket", true);
  } catch {
    throw new SocketReclaimError(`Cannot remove the stale holder socket. ${INSPECT_SOCKET}`);
  }
}

async function run(directory: string): Promise<void> {
  const launchUmask = process.umask(0o077);
  const paths = holderPaths(directory);
  requirePrivate(lstatSync(paths.root), "directory");
  const socket = holderSocketLocation(paths.root);
  const unlock = acquireHolderLock(paths.lockPath);
  // Closing a Unix listener unlinks its bind path. Publish it under a separate
  // name so closing this holder cannot unlink a replacement at pty.sock.
  const bindPath = join(socket.directory, "." + randomBytes(3).toString("hex"));
  const peers = new Set<Peer>();
  const epoch = randomUUID();
  const token = randomBytes(32).toString("hex");
  let scheduled = false;
  let shuttingDown = false;
  const flush = () => { for (const peer of peers) peer.drain(); };
  const schedule = () => {
    if (scheduled || shuttingDown) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      flush();
    });
  };
  const registry = new Registry(epoch, (frame) => {
    for (const peer of peers) peer.publish(frame);
  }, schedule, flush);
  const stopped = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    if (shuttingDown || peers.size >= MAX_PEERS) {
      socket.destroy();
      return;
    }
    const peer = new Peer(socket, registry, token, schedule, () => { void shutdown(false); }, () => {
      peers.delete(peer);
    });
    peers.add(peer);
  });

  async function shutdown(stopTerminals: boolean): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    registry.beginShutdown();
    if (stopTerminals) {
      const results = await Promise.allSettled([...registry.sessions.values()].map((session) => registry.stop(session, false)));
      if (results.some((result) => result.status === "rejected" ||
          result.value.lifecycle !== "exited" || result.value.exit?.cleanupFailed)) process.exitCode = 1;
    }
    server.close(() => stopped.resolve());
    for (const peer of peers) peer.finish();
  }

  const interrupt = () => { void shutdown(true); };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let socketDirectory: BigIntStats | undefined;
  let boundSocket: BigIntStats | undefined;
  let publishedLaunch: BigIntStats | undefined;
  try {
    requireHolderSocketDirectory(socket.directory, socket.separate);
    socketDirectory = lstatSync(socket.directory, { bigint: true });
    await reclaimSocket(socket.path);
    removePrivate(paths.launchPath, "file");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    boundSocket = lstatSync(bindPath, { bigint: true });
    chmodSync(bindPath, 0o600);
    requirePrivate(lstatSync(bindPath), "socket");
    renameSync(bindPath, socket.path);
    publishHolderLaunch(paths.launchPath, {
      epoch, token, pid: process.pid, version: HOLDER_VERSION,
      socketPath: join(realpathSync(socket.directory), basename(socket.path)),
    });
    publishedLaunch = lstatSync(paths.launchPath, { bigint: true });
    process.umask(launchUmask);
    server.on("error", interrupt);
    process.on("SIGTERM", interrupt);
    process.on("SIGINT", interrupt);
    heartbeat = setInterval(() => {
      if (!stillOwns(socket.path, boundSocket)) {
        void shutdown(true);
        return;
      }
      const now = performance.now();
      registry.sweep();
      for (const peer of peers) peer.check(now);
    }, 250);
    await stopped.promise;
  } finally {
    clearInterval(heartbeat);
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    for (const peer of peers) peer.destroy();
    if (server.listening) server.close();
    try {
      if (stillOwns(paths.launchPath, publishedLaunch)) removePrivate(paths.launchPath, "file");
      if (stillOwns(socket.path, boundSocket)) removePrivate(socket.path, "socket", true);
      if (socket.separate && stillOwns(socket.directory, socketDirectory)) {
        try { rmdirSync(socket.directory); }
        catch (error) {
          if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw error;
        }
      }
    } finally {
      unlock();
    }
  }
}

if (import.meta.main) {
  try {
    requireSupportedBun();
    const { values } = parseArgs({ args: Bun.argv.slice(2), options: { "state-dir": { type: "string" } } });
    if (!values["state-dir"]) throw new Error("Usage: bun run holder --state-dir DIRECTORY");
    await run(values["state-dir"]);
  } catch (error) {
    console.error(error instanceof BunVersionError || error instanceof SocketReclaimError || error instanceof HolderLaunchError
      ? error.message : "Holder startup or shutdown failed");
    process.exitCode = 1;
  }
}
