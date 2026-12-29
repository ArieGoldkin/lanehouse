import { spawn } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, openSync } from "node:fs";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { version } from "../../package.json";
import { BUN_RUNTIME_ARGS } from "../../packages/bun-runtime.ts";
import { PROTOCOL_VERSION, SUBPROTOCOL, type Cursor, type ServerMessage } from "../../packages/contracts/src/index.ts";
import { discoverPairing } from "../server/src/discovery.ts";
import { launchLockHeld } from "../server/src/owner.ts";
import { readLiveLaunchState, validateStateDirectory, type LaunchEndpoint } from "../server/src/state.ts";

function loopback(url: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/$/.exec(url);
  return !!match && Number(match[1]) <= 65535 && Number(match[1]) !== 80;
}

function start(directory: string, ports: string[], log: string) {
  const resources = dirname(process.execPath);
  const fd = openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.()) throw new Error(`Use a private regular file for ${log}.`);
    fchmodSync(fd, 0o600);
    const child = spawn(process.execPath, [
      ...BUN_RUNTIME_ARGS, join(import.meta.dir, "../server/src/bin.ts"), "--no-open", "--state-dir", directory, ...ports,
    ], {
      detached: true, stdio: ["ignore", fd, fd], cwd: join(import.meta.dir, "../.."),
      env: { ...process.env, PATH: resources + ":/usr/bin:/bin:/usr/sbin:/sbin", LANEHOUSE_APP_RESOURCES: resources },
    });
    child.on("error", () => {});
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

function healthy(launch: LaunchEndpoint) {
  return new Promise<boolean>((resolve) => {
    const request = get(new URL("/api/health", launch.url), {
      agent: false, signal: AbortSignal.timeout(1200),
      headers: { authorization: `Bearer ${launch.token}` },
    }, (response) => {
      resolve(response.statusCode === 200);
      response.destroy();
    });
    request.once("error", () => resolve(false));
  });
}

async function locate(directory: string, ports: string[]) {
  const deadline = performance.now() + 60_000;
  const log = join(directory, "app-launch.log");
  let child: ReturnType<typeof start> | undefined;
  do {
    const launch = await readLiveLaunchState(directory);
    if (launch) {
      if (launch.version !== version) return { error: "Another version of Lanehouse is already running. Close its server, then choose Reload or Reconnect." };
      if (!loopback(launch.url)) break;
      const ready = await healthy(launch);
      const current = await readLiveLaunchState(directory);
      if (ready && current?.token === launch.token) return { origin: new URL(launch.url).origin };
    } else if (!launchLockHeld(directory)) {
      if (!child) child = start(directory, ports, log);
      else if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        if (child.exitCode === 3) return { updateRequired: true };
        return { error: `Lanehouse could not start. See ${log} for the reason.` };
      }
    }
    await Bun.sleep(150);
  } while (performance.now() < deadline);
  return { error: `Lanehouse did not become ready. See ${log} and try Reload or Reconnect.` };
}

async function pair(directory: string, origin: string | undefined) {
  const grant = await discoverPairing(directory, { print: true });
  if (grant.origin !== origin) throw new Error("The server changed during sign-in");
  return { code: new URL(grant.address).pathname.split("/")[2] };
}

async function working(directory: string) {
  const launch = await readLiveLaunchState(directory);
  if (!launch) return false;
  if (!loopback(launch.url)) return null;
  const version = launch.protocol ?? PROTOCOL_VERSION;
  // Protocol 55 shares the hello, snapshot acknowledgments and activity frames used here.
  if (version !== 55 && version !== PROTOCOL_VERSION) return null;
  // Read the same live activity frame as the browser, including when no desktop window is open.
  const BunSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
  const socket = new BunSocket("ws://" + new URL(launch.url).host + "/ws", {
    protocols: [SUBPROTOCOL], headers: { authorization: `Bearer ${launch.token}` },
  });
  return new Promise<boolean | null>((resolve) => {
    let cursor: Cursor | undefined;
    const finish = (result: boolean | null) => {
      clearTimeout(timer);
      socket.onclose = socket.onerror = null;
      socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 1800);
    socket.onclose = socket.onerror = () => finish(null);
    socket.onopen = () => socket.send(JSON.stringify({ type: "hello", version }));
    socket.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      let frame: ServerMessage;
      try { frame = JSON.parse(data); } catch { return finish(null); }
      if (!frame || typeof frame !== "object") return finish(null);
      if (frame.type === "state.snapshot.begin") cursor = frame.cursor;
      if (frame.type === "state.snapshot.part") {
        socket.send(JSON.stringify({ type: "state.snapshot.ack", snapshotId: frame.snapshotId, part: frame.part }));
      }
      if (frame.type === "state.snapshot.end" && cursor) {
        socket.send(JSON.stringify({ type: "state.ack", streamId: cursor.streamId, seq: cursor.afterSeq }));
      }
      if (frame.type === "chat.activity") finish(Array.isArray(frame.active) ? frame.active.length > 0 : null);
    };
  });
}

try {
  const [directory, action, ...args] = Bun.argv.slice(2);
  if (!directory) throw new Error("Missing state directory");
  await validateStateDirectory(directory);
  let result;
  if (action === "pair") result = await pair(directory, args[0]);
  else if (action === "working") result = { working: await working(directory) };
  else result = await locate(directory, ["--desktop-update", "check", ...args]);
  // This stdout belongs exclusively to the Electron parent's private pipe.
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : "Could not contact Lanehouse." }));
}
