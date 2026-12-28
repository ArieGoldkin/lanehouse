import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH, PROTOCOL_VERSION, SUBPROTOCOL } from "@lanehouse/contracts";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { buildDictation, Dictation } from "../src/dictation.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";

let root = "";
let ports: PortLease | undefined;
let server: Awaited<ReturnType<typeof startServer>> | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await server?.stop();
  server = undefined;
  ports?.release();
  if (root) await rm(root, { recursive: true, force: true });
});
const fixture = new URL("./fixtures/dictation-helper.ts", import.meta.url).pathname;

async function start(behavior?: string) {
  root = await mkdtemp(join(tmpdir(), "dictation-test-"));
  ports = await reserveTestPorts();
  const options = {
    stateDir: root, webRoot: root, ...ports.range,
    dictation: async () => behavior ? [process.execPath, "--no-env-file", fixture, behavior, join(root, "pid")] : undefined,
  };
  server = await startServer(options);
  return server;
}
async function session(url: string, token: string) {
  const origin = new URL(url).origin;
  const code = await fetch(new URL("/api/launch/code?print=1", url), {
    method: "POST", headers: { authorization: "Bearer " + token },
  }).then(response => response.json()).then(body => body.code);
  const endpoint = new URL(BROWSER_SESSION_PATH, url);
  const redeemed = await fetch(endpoint, { method: "POST", headers: { origin, authorization: "Bearer " + code } });
  const active = await fetch(endpoint, { method: "POST", headers: {
    origin, cookie: redeemed.headers.get("set-cookie")!.split(";")[0]!,
    [BROWSER_PROOF_HEADER]: redeemed.headers.get(BROWSER_PROOF_HEADER)!,
  } });
  return (await active.json()).token as string;
}

async function open(url: string, token: string) {
  const origin = new URL(url).origin;
  const response = await fetch(new URL("/api/ws-ticket", url), {
    method: "POST", headers: { origin, authorization: "Bearer " + token },
  });
  const address = new URL("/api/dictation", url);
  address.protocol = "ws:";
  address.searchParams.set("ticket", (await response.json()).ticket);
  // Bun permits handshake headers in its WebSocket constructor in addition to the browser overload.
  const protocols = { protocols: [SUBPROTOCOL], headers: { origin } };
  const connect = WebSocket as unknown as new (url: URL, options: typeof protocols) => WebSocket;
  const socket = new connect(address, protocols);
  sockets.push(socket);
  const events: unknown[] = [];
  socket.onmessage = event => events.push(JSON.parse(event.data));
  const opened = new Promise<boolean>(resolve => {
    socket.onopen = () => resolve(true);
    socket.onerror = () => resolve(false);
  });
  return { socket, events, opened };
}

async function waitFor(condition: () => boolean | Promise<boolean>, message: string) {
  for (let i = 0; i < 220; i++) {
    if (await condition()) return;
    await Bun.sleep(20);
  }
  throw new Error(message);
}

test("dedicated speech socket accepts signed-in pages and requires protocol 56", async () => {
  const { url, token } = await start("good");
  expect(await (await open(url, token)).opened).toBe(false);
  using audit = new Database(join(root, "lanehouse.sqlite"), { readonly: true });
  expect(audit.query("SELECT reason FROM auth_audit WHERE surface = 'websocket' AND outcome = 'deny'").get())
    .toEqual({ reason: "TOKEN" });
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  expect(PROTOCOL_VERSION).toBe(56);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing ready frame");
  expect(take.events[0]).toEqual({ ready: true });
});

test("PCM preserves streaming corrections and two pages can dictate independently", async () => {
  const { url, token } = await start("good");
  const browser = await session(url, token);
  for (const take of await Promise.all([open(url, browser), open(url, browser)])) {
    expect(await take.opened).toBe(true);
    take.socket.send(String(PROTOCOL_VERSION));
    take.socket.send(new Uint8Array(1280));
    await waitFor(() => take.events.length >= 2, "missing partial transcript");
    expect(take.events[1]).toEqual({ text: "first words" });
    take.socket.send("stop");
    await waitFor(() => take.events.length === 4, "missing final transcript");
    expect(take.events.slice(2)).toEqual([{ text: "finished words" }, { done: true }]);
  }
});

test.each([["missing", undefined], ["crashing", "crash"], ["silent", "silent"], ["malformed", "bad"]])(
  "unusable %s helper reports only a fixed fallback signal", async (_description, behavior) => {
  const { url, token } = await start(behavior);
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing failure");
  expect(take.events).toEqual([{ failed: true }]);
});

test.each(["crash", "silent"])("a %s helper that fails before ready is offered again only after a minute", async behavior => {
  const dictation = new Dictation(Promise.resolve([process.execPath, "--no-env-file", fixture, behavior]));
  await Promise.resolve();
  const clock = spyOn(performance, "now").mockReturnValue(100);
  const frames: string[] = [];
  const socket = { send: (frame: string) => frames.push(frame), close() {}, getBufferedAmount: () => 0 };
  try {
    expect(dictation.available).toBe(true);
    dictation.open(socket, () => true);
    dictation.peers.get(socket)!.message(String(PROTOCOL_VERSION));
    if (behavior === "silent") dictation.peers.get(socket)!.message("stop");
    await waitFor(() => frames.length > 0, "missing startup failure");
    clock.mockReturnValue(60_099);
    expect(dictation.available).toBe(false);
    clock.mockReturnValue(60_100);
    expect(dictation.available).toBe(true);
  } finally { clock.mockRestore(); }
});

test("oversized PCM frame ends its helper", async () => {
  const { url, token } = await start("good");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing ready");
  take.socket.send(new Uint8Array(1282));
  await waitFor(() => take.events.length > 1, "missing failure");
  expect(take.events.at(-1)).toEqual({ failed: true });
});

test("closing a page kills a listening helper", async () => {
  const { url, token } = await start("slow");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing ready");
  const pid = Number(await readFile(join(root, "pid"), "utf8"));
  take.socket.close();
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, "helper still running");
});

test("a slow helper cannot build up an unbounded audio backlog", async () => {
  const { url, token } = await start("slow");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing ready");
  const chunk = new Uint8Array(1280);
  for (let i = 0; i < 512; i++) take.socket.send(chunk);
  await waitFor(() => take.events.length > 1, "missing backpressure failure");
  expect(take.events).toEqual([{ ready: true }, { failed: true }]);
}, 15_000);

test("the ten-minute deadline signals a normal stop and lets the helper finish", async () => {
  const { url, token } = await start("good");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  const timer = spyOn(globalThis, "setTimeout");
  try {
    take.socket.send(String(PROTOCOL_VERSION));
    await waitFor(() => take.events.length > 0, "missing ready");
    const limit = timer.mock.calls.find(([, ms]) => ms === 600_000);
    expect(limit).toBeDefined();
    limit![0]();
    await waitFor(() => take.events.length >= 4, "missing limit completion");
    expect(take.events).toEqual([{ ready: true }, { limit: true }, { text: "finished words" }, { done: true }]);
  } finally { timer.mockRestore(); }
});

test("the fourth speech socket is refused even when its browser is signed in", async () => {
  const { url, token } = await start("good");
  const browser = await session(url, token);
  const firstThree = await Promise.all(Array.from({ length: 3 }, () => open(url, browser)));
  expect(await Promise.all(firstThree.map(take => take.opened))).toEqual([true, true, true]);
  expect(await (await open(url, browser)).opened).toBe(false);
});

test("signing out terminates an active helper and closes its speech socket", async () => {
  const { url, token } = await start("slow");
  const browser = await session(url, token);
  const take = await open(url, browser);
  expect(await take.opened).toBe(true);
  take.socket.send(String(PROTOCOL_VERSION));
  await waitFor(() => take.events.length > 0, "missing ready");
  const pid = Number(await readFile(join(root, "pid"), "utf8"));
  const signout = await fetch(new URL("/api/session/sign-out", url), {
    method: "POST", headers: { origin: new URL(url).origin, authorization: "Bearer " + browser },
  });
  expect(signout.ok).toBe(true);
  await waitFor(() => take.socket.readyState === WebSocket.CLOSED, "speech socket still connected");
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, "helper still running");
});

test("a failed asset probe retries on another preparation gesture after one minute", async () => {
  root = await mkdtemp(join(tmpdir(), "speech-reprobe-"));
  const helper = join(root, "helper");
  await writeFile(helper, '#!/bin/sh\necho probe >> "$0.calls"\ntest -f "$0.model"\n', { mode: 0o700 });
  const dictation = new Dictation(Promise.resolve([helper]), new AbortController().signal);
  await Promise.resolve();
  const clock = spyOn(performance, "now").mockReturnValue(1);
  try {
    await dictation.prepare();
    await writeFile(helper + ".model", "");
    clock.mockReturnValue(60_000);
    await dictation.prepare();
    expect(await readFile(helper + ".calls", "utf8")).toBe("probe\n");
    clock.mockReturnValue(60_001);
    await dictation.prepare();
    expect(await readFile(helper + ".calls", "utf8")).toBe("probe\nprobe\n");
  } finally { clock.mockRestore(); }
});

test.skipIf(process.platform !== "darwin" || Number(release().split(".")[0]) < 25)(
  "a compiler deadline leaves no failed marker, but a compiler error is cached", async () => {
    root = await mkdtemp(join(tmpdir(), "speech-build-"));
    const developer = join(root, "developer");
    const compiler = join(developer, "usr", "bin", "swiftc");
    await mkdir(join(developer, "usr", "bin"), { recursive: true });
    await mkdir(join(developer, "SDKs", "MacOSX.sdk"), { recursive: true });
    await writeFile(compiler, "");
    const elapsed = new AbortController();
    const clock = spyOn(AbortSignal, "timeout").mockReturnValueOnce(elapsed.signal);
    let timesOut = true;
    const spawn = spyOn(Bun, "spawn").mockImplementation((args) => {
      if (Array.isArray(args) && args[0]?.endsWith("xcode-select")) {
        return { stdout: new Response(developer).body, exited: Promise.resolve(0) } as unknown as ReturnType<typeof Bun.spawn>;
      }
      const exited = Promise.resolve().then(() => { if (timesOut) elapsed.abort(); return 1; });
      return { exited, signalCode: null } as unknown as ReturnType<typeof Bun.spawn>;
    });
    try {
      const launch = new AbortController();
      expect(await buildDictation(root, launch.signal)).toBeUndefined();
      expect((await readdir(root)).filter(name => name.endsWith(".failed"))).toEqual([]);
      timesOut = false;
      expect(await buildDictation(root, launch.signal)).toBeUndefined();
      expect((await readdir(root)).filter(name => name.endsWith(".failed"))).toHaveLength(1);
    } finally { clock.mockRestore(); spawn.mockRestore(); }
  },
);

test("the timing runner refuses a malformed pairing link without writing it to output", () => {
  const runner = new URL("../../../scripts/measure-dictation.ts", import.meta.url);
  const invalid = "invalid-pairing-token-for-test";
  const result = Bun.spawnSync([process.execPath, "--no-env-file", runner.pathname, "--live", invalid, "http://127.0.0.1"]);
  expect(result.exitCode).toBe(1);
  const output = result.stdout.toString() + result.stderr.toString();
  expect(output).toContain("Use local Lanehouse pairing URLs.");
  expect(output).not.toContain(invalid);
});
