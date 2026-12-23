import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LaunchAuth } from "../src/auth.ts";
import { CommandService } from "../src/commands.ts";
import { ConnectionHub, type SocketData } from "../src/connection.ts";
import { HolderProjection } from "../src/holder.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";

let directory: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let url: URL;
let bearer: string;
let browserNow: number;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lanehouse-auth-"));
  ports = await reserveTestPorts();
  browserNow = Date.now();
  launch = await startServer({ stateDir: directory, webRoot: directory, ...ports.range, browserSessionNow: () => browserNow });
  url = new URL(launch.url);
  bearer = `Bearer ${launch.token}`;
});

afterEach(async () => {
  await launch?.stop();
  ports?.release();
  await rm(directory, { recursive: true, force: true });
});

function upgrade(path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; protocol?: string; retryAfter?: string }>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(url.port) });
    let received = "";
    socket.setTimeout(1500, () => socket.destroy(new Error("Upgrade timed out")));
    socket.on("error", reject);
    socket.on("connect", () => {
      const all = { Host: url.host, Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": Buffer.alloc(16, 1).toString("base64"),
        "Sec-WebSocket-Protocol": "lanehouse.v1", ...headers };
      const lines = Object.entries(all).map(([key, value]) => key + ": " + value);
      socket.write(["GET " + path + " HTTP/1.1", ...lines, "", ""].join("\r\n"));
    });
    socket.on("data", (data) => {
      received += data.toString("ascii");
      const end = received.indexOf("\r\n\r\n");
      if (end < 0) return;
      const response = received.slice(0, end);
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1]);
      const protocol = /^sec-websocket-protocol: (.+)$/im.exec(response)?.[1]?.trim();
      socket.destroy();
      const retryAfter = /^retry-after: (.+)$/im.exec(response)?.[1]?.trim();
      resolve(protocol && status === 101 ? { status, protocol } : retryAfter ? { status, retryAfter } : { status });
    });
  });
}

test("WebSocket requires the native bearer, exact Host and matching Origin", async () => {
  expect(await upgrade("/ws", { Authorization: `Bearer ${"Z".repeat(43)}` })).toEqual({ status: 401 });
  expect(await upgrade("/ws", { Authorization: bearer, Host: `localhost:${url.port}` })).toEqual({ status: 403 });
  for (const Origin of ["null", "https://elsewhere.invalid", "http://127.0.0.1"]) {
    expect(await upgrade("/ws", { Authorization: bearer, Origin })).toEqual({ status: 403 });
  }
  expect(await upgrade("/ws", { Authorization: bearer, "Sec-WebSocket-Protocol": "lanehouse.v2" }))
    .toEqual({ status: 426 });
  expect(await upgrade("/ws", { Authorization: bearer })).toEqual({ status: 101, protocol: "lanehouse.v1" });
});

test("browser tickets require exact origin, expire by launch, and redeem only once", async () => {
  const endpoint = new URL("/api/ws-ticket", url);
  const post = (headers: HeadersInit) => fetch(endpoint, { method: "POST", headers });
  expect((await post({ authorization: bearer })).status).toBe(403);
  expect((await post({ origin: url.origin })).status).toBe(401);
  const response = await post({ authorization: bearer, origin: url.origin });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const { ticket } = await response.json();
  expect(await upgrade(`/ws?ticket=${ticket}`)).toEqual({ status: 401 });
  expect(await upgrade(`/ws?ticket=${ticket}`, { Authorization: bearer })).toEqual({ status: 401 });
  expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin }))
    .toEqual({ status: 101, protocol: "lanehouse.v1" });
  expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin })).toEqual({ status: 401 });
  const next = await post({ authorization: bearer, origin: url.origin });
  const { ticket: unused } = await next.json();
  await launch.stop();
  launch = await startServer({ stateDir: directory, webRoot: directory, ...ports.range });
  url = new URL(launch.url);
  expect(await upgrade(`/ws?ticket=${unused}`, { Origin: url.origin })).toEqual({ status: 401 });
});

test("an unused WebSocket ticket expires after 30 seconds", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1000);
  try {
    const response = await fetch(new URL("/api/ws-ticket", url), {
      method: "POST", headers: { authorization: bearer, origin: url.origin },
    });
    expect(response.status).toBe(200);
    const { ticket } = await response.json();
    clock.mockReturnValue(31_000);
    expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin })).toEqual({ status: 401 });
  } finally {
    clock.mockRestore();
  }
});

test("ticket redemption independently enforces the issued origin", async () => {
  const store = new StateStore(directory);
  const auth = new LaunchAuth(store, directory);
  try {
    const issued = auth.issueTicket(new Request(url, {
      method: "POST", headers: { authorization: `Bearer ${auth.token}` },
    }), url.origin);
    expect(issued.status).toBe(200);
    const { ticket } = await issued.json();
    const endpoint = new URL("/ws?ticket=" + ticket, url);
    const request = new Request(endpoint, {
      headers: { origin: "http://localhost", "sec-websocket-protocol": "lanehouse.v1" },
    });
    let upgraded = false;
    const result = auth.upgrade(request, endpoint, true, () => { upgraded = true; return true; });
    expect(result?.status).toBe(401);
    expect(upgraded).toBe(false);
  } finally {
    auth.close();
    store.close();
  }
});

test("socket capacity returns a retryable response without consuming a ticket", async () => {
  const endpoint = new URL("/api/ws-ticket", url);
  const response = await fetch(endpoint, { method: "POST", headers: { authorization: bearer, origin: url.origin } });
  expect(response.status).toBe(200);
  const { ticket } = await response.json();
  const capacity = spyOn(ConnectionHub.prototype, "hasCapacity").mockReturnValue(false);
  try {
    expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin })).toEqual({ status: 503, retryAfter: "1" });
  } finally {
    capacity.mockRestore();
  }
  expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin })).toEqual({ status: 101, protocol: "lanehouse.v1" });
});

function post(path: string, authorization: string, origin?: string) {
  return fetch(new URL(path, url), {
    method: "POST", headers: { authorization, ...(origin ? { origin } : {}) },
  });
}

async function pair() {
  const { code } = await (await post("/api/launch/code", bearer)).json();
  const response = await post("/lanehouse/session", `Bearer ${code}`, url.origin);
  expect(response.status).toBe(204);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const exchanged = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { cookie, origin: url.origin, "x-lanehouse-page-proof": response.headers.get("x-lanehouse-page-proof")! },
  });
  expect(exchanged.status).toBe(200);
  const { token } = await exchanged.json();
  return { code, cookie, authorization: `Bearer ${token}` };
}

function connectBrowser(ticket: string) {
  const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
  const ws = new BunWebSocket(`ws://${url.host}/ws?ticket=${ticket}`, {
    protocols: ["lanehouse.v1"], headers: { origin: url.origin },
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("Browser session could not connect")), { once: true });
  });
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code), { once: true });
  });
  return { ws, opened, closed };
}

test("a cross-site WebSocket upgrade is refused even with a paired cookie and ticket", async () => {
  const { cookie, authorization } = await pair();
  const { ticket } = await (await post("/api/ws-ticket", authorization, url.origin)).json();
  expect(await upgrade(`/ws?ticket=${ticket}`, { Cookie: cookie, Origin: "https://outside.invalid" }))
    .toEqual({ status: 403 });
  expect(await upgrade(`/ws?ticket=${ticket}`, { Origin: url.origin }))
    .toEqual({ status: 101, protocol: "lanehouse.v1" });
});

test("pairing link reuse revokes only its browser session, outstanding tickets, and open sockets", async () => {
  const first = await pair();
  const second = await pair();
  expect(first.authorization !== bearer).toBe(true);
  expect(second.authorization !== first.authorization).toBe(true);
  expect((await post("/api/launch/code", first.authorization)).status).toBe(401);
  expect(await upgrade("/ws", { Authorization: first.authorization })).toEqual({ status: 401 });
  const ticketForFirst = () => post("/api/ws-ticket", first.authorization, url.origin);
  const { ticket } = await (await ticketForFirst()).json();
  const { ticket: unused } = await (await ticketForFirst()).json();
  const { ws, opened, closed } = connectBrowser(ticket);
  try {
    await opened;
    const reused = await fetch(new URL(`/pair/${first.code}/`, url));
    expect(reused.status).toBe(401);
    expect(await reused.text()).toContain("already used");
    expect(await closed).toBe(1008);
    expect(await upgrade(`/ws?ticket=${unused}`, { Origin: url.origin })).toEqual({ status: 401 });
    expect((await ticketForFirst()).status).toBe(401);
    expect((await post("/api/ws-ticket", second.authorization, url.origin)).status).toBe(200);
  } finally {
    ws.close();
  }
});

test("a browser session revoked after upgrade is rejected by the socket open handler", async () => {
  const store = new StateStore(directory);
  const auth = new LaunchAuth(store, directory, (session) => hub.revokeSession(session));
  const holder = new HolderProjection(store);
  const commands = new CommandService(store, holder, auth.launchId);
  const hub = new ConnectionHub(store, holder, commands, auth.launchId, (session) => auth.hasSession(session));
  const authenticated = (token: string) => new Request(url, {
    method: "POST", headers: { authorization: `Bearer ${token}`, origin: url.origin },
  });
  try {
    const { code } = await auth.issueLaunchCode(authenticated(auth.token), url.origin).json();
    const port = Number(url.port);
    const paired = auth.exchangeSession(authenticated(code), url.origin, port);
    const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    const exchange = new Request(url, {
      method: "POST", headers: { cookie, origin: url.origin, "x-lanehouse-page-proof": paired.headers.get("x-lanehouse-page-proof")! },
    });
    const { token } = await auth.exchangeSession(exchange, url.origin, port).json();
    const { ticket } = await auth.issueTicket(authenticated(token), url.origin).json();
    const endpoint = new URL("/ws?ticket=" + ticket, url);
    const request = new Request(endpoint, { headers: { origin: url.origin, "sec-websocket-protocol": "lanehouse.v1" } });
    const data: SocketData = { launchId: auth.launchId };
    expect(auth.upgrade(request, endpoint, true, (session) => {
      data.session = session;
      return true;
    })).toBeUndefined();
    expect(data.session).toBeDefined();
    expect(auth.authorizePairing(code, request)?.status).toBe(401);
    const closes: number[] = [];
    const socket = { data, close: (code: number) => closes.push(code) } as unknown as Bun.ServerWebSocket<SocketData>;
    hub.handlers.open?.(socket);
    expect(closes).toEqual([1008]);
    expect(data.peer).toBeUndefined();
  } finally {
    hub.close();
    commands.close();
    holder.close();
    auth.close();
    store.close();
  }
});

test("unused browser credentials expire after 30 days, including live sockets and late tickets", async () => {
  const signInTime = browserNow;
  const lifetime = 30 * 24 * 60 * 60_000;
  const health = (authorization: string) => fetch(new URL("/api/health", url), { headers: { authorization } });
  let ws: WebSocket | undefined;
  try {
    const { authorization } = await pair();
    browserNow = signInTime + lifetime - 1;
    expect((await health(authorization)).status).toBe(200);
    const { ticket } = await (await post("/api/ws-ticket", authorization, url.origin)).json();
    const { ticket: unused } = await (await post("/api/ws-ticket", authorization, url.origin)).json();
    const connected = connectBrowser(ticket);
    ws = connected.ws;
    await connected.opened;
    browserNow = signInTime + lifetime;
    expect((await health(authorization)).status).toBe(401);
    expect((await post("/api/ws-ticket", authorization, url.origin)).status).toBe(401);
    expect(await upgrade(`/ws?ticket=${unused}`, { Origin: url.origin })).toEqual({ status: 401 });
    expect(await connected.closed).toBe(1008);
    expect((await health(bearer)).status).toBe(200);
  } finally {
    ws?.close();
  }
});

test("server restart invalidates browser bearers before their session deadline", async () => {
  const { authorization } = await pair();
  const health = () => fetch(new URL("/api/health", url), { headers: { authorization } });
  expect((await health()).status).toBe(200);
  await launch.stop();
  launch = await startServer({ stateDir: directory, webRoot: directory, ...ports.range });
  url = new URL(launch.url);
  expect((await health()).status).toBe(401);
});
