import { afterEach, expect, test } from "bun:test";
import { BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH, PROTOCOL_VERSION, SUBPROTOCOL } from "@lanehouse/contracts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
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
  const socket = new WebSocket(address, { protocols: [SUBPROTOCOL], headers: { origin } });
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

test("dedicated speech socket accepts signed-in pages and requires protocol 46", async () => {
  const { url, token } = await start("good");
  expect(await (await open(url, token)).opened).toBe(false);
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  expect(PROTOCOL_VERSION).toBe(46);
  take.socket.send("46");
  await waitFor(() => take.events.length > 0, "missing ready frame");
  expect(take.events[0]).toEqual({ ready: true });
});

test("PCM preserves streaming corrections and two pages can dictate independently", async () => {
  const { url, token } = await start("good");
  const browser = await session(url, token);
  for (const take of await Promise.all([open(url, browser), open(url, browser)])) {
    expect(await take.opened).toBe(true);
    take.socket.send("46");
    take.socket.send(new Uint8Array(1280));
    await waitFor(() => take.events.length >= 2, "missing partial transcript");
    expect(take.events[1]).toEqual({ text: "first words" });
    take.socket.send("stop");
    await waitFor(() => take.events.length === 4, "missing final transcript");
    expect(take.events.slice(2)).toEqual([{ text: "finished words" }, { done: true }]);
  }
});

test.each([undefined, "crash", "silent", "bad"])("unusable helper %s reports only a fixed fallback signal", async behavior => {
  const { url, token } = await start(behavior);
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send("46");
  await waitFor(() => take.events.length > 0, "missing failure");
  expect(take.events).toEqual([{ failed: true }]);
});

test("oversized PCM frame ends its helper", async () => {
  const { url, token } = await start("good");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send("46");
  await waitFor(() => take.events.length > 0, "missing ready");
  take.socket.send(new Uint8Array(1282));
  await waitFor(() => take.events.length > 1, "missing failure");
  expect(take.events.at(-1)).toEqual({ failed: true });
});

test("closing a page kills a listening helper", async () => {
  const { url, token } = await start("slow");
  const take = await open(url, await session(url, token));
  expect(await take.opened).toBe(true);
  take.socket.send("46");
  await waitFor(() => take.events.length > 0, "missing ready");
  const pid = Number(await readFile(join(root, "pid"), "utf8"));
  take.socket.close();
  await waitFor(() => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, "helper still running");
});
