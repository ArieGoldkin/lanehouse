import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION, SUBPROTOCOL } from "@lanehouse/contracts";
import { startServer } from "../src/server.ts";
import { readLiveLaunchState } from "../src/state.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";

const day = 24 * 60 * 60 * 1000;
const month = 30 * day;
const epoch = Date.UTC(2026, 11, 2);
let stateDir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>> | undefined;
let origin: string;
let cli: string;
let browserSessionNow: (() => number) | undefined;

beforeEach(async () => {
  browserSessionNow = undefined;
  root = await mkdtemp(join(tmpdir(), "lh-remember-"));
  stateDir = join(root, "state");
  ports = await reserveTestPorts(2);
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "index.html"), "<title>Lanehouse</title>");
  await writeFile(join(root, "assets", "app.js"), "void 0");
});

afterEach(async () => {
  await launch?.stop();
  launch = undefined;
  ports?.release();
  await rm(root, { recursive: true, force: true });
});

async function start(range: Partial<PortLease["range"]> = ports.range) {
  launch = await startServer({ stateDir, webRoot: root, ...range, browserSessionNow });
  origin = `http://127.0.0.1:${launch.port}`;
  cli = launch.token;
  return launch;
}

async function restart() {
  await launch!.stop();
  await start({});
}

function get(path: string, headers?: HeadersInit) {
  return fetch(origin + path, { headers });
}

function post(path: string, headers: HeadersInit = {}) {
  return fetch(origin + path, { method: "POST", headers });
}

async function issue() {
  const response = await post("/api/launch/code", { authorization: `Bearer ${cli}` });
  expect(response.status).toBe(200);
  return await response.json() as { code: string; redirect: string };
}

function exchange(cookie: string, proof: string, use?: "open" | "activity") {
  return post("/lanehouse/session", {
    cookie, origin, "x-lanehouse-page-proof": proof, ...(use && { "x-lanehouse-session-use": use }),
  });
}

async function bearerFor(cookie: string, proof: string) {
  const response = await exchange(cookie, proof);
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  const { token } = await response.json();
  expect(token).toMatch(/^[\w-]{43}$/);
  expect(cookie).not.toContain(token);
  return token as string;
}

function redeem(code: string, remembered?: { cookie: string; proof: string }) {
  const headers: Record<string, string> = { origin, authorization: `Bearer ${code}` };
  if (remembered) {
    headers.cookie = remembered.cookie;
    headers["x-lanehouse-page-proof"] = remembered.proof;
  }
  return post("/lanehouse/session", headers);
}

async function signIn() {
  const { code } = await issue();
  const accepted = await redeem(code);
  expect(accepted.status).toBe(204);
  const header = accepted.headers.get("set-cookie")!;
  expect(header).toMatch(/^lanehouse_[0-9]+=[\w-]{43};/);
  expect(header).toContain("HttpOnly");
  expect(header).toContain("SameSite=Lax");
  expect(header).toContain("Path=/lanehouse/");
  expect(header).toContain("Max-Age=2592000");
  expect(header.toLowerCase()).not.toContain("domain=");
  const cookie = header.split(";")[0]!;
  const proof = accepted.headers.get("x-lanehouse-page-proof")!;
  expect(proof).toMatch(/^[\w-]{43}$/);
  return { code, cookie, proof, bearer: await bearerFor(cookie, proof) };
}

function ticket(bearer: string) {
  return post("/api/ws-ticket", { origin, authorization: `Bearer ${bearer}` });
}

async function connect(bearer: string) {
  const response = await ticket(bearer);
  expect(response.status).toBe(200);
  const { ticket: credential } = await response.json();
  const Socket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
  const socket = new Socket(`${origin.replace("http:", "ws:")}/ws?ticket=${credential}`, {
    headers: { origin }, protocols: [SUBPROTOCOL],
  });
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve, { once: true }));
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("Could not open the test socket"));
  });
  socket.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION }));
  return { socket, closed };
}

function database() {
  return new Database(join(stateDir, "lanehouse.sqlite"));
}

async function sessionClock() {
  let now = epoch;
  browserSessionNow = () => now;
  await start();
  return (offset: number) => { now = epoch + offset; };
}

function renewals(db: Database) {
  return db.query("SELECT at FROM auth_audit WHERE reason = 'BROWSER_SESSION_RENEWED'").all().length;
}

function rememberedExpiry(db: Database) {
  return db.query<{ expiresAt: number }, []>("SELECT expires_at AS expiresAt FROM browser_sessions").get()!.expiresAt;
}

test("daily use lasts past day 60, then idles out exactly 30 days after its last renewal", async () => {
  const advance = await sessionClock();
  const { cookie, proof, bearer } = await signIn();
  using db = database();
  const initialExpiry = rememberedExpiry(db);
  let live: Awaited<ReturnType<typeof connect>> | undefined;
  for (let offset = 1; offset <= 60; offset++) {
    advance(offset * day);
    const response = await exchange(cookie, proof, "activity");
    expect(response.status).toBe(200);
    expect((await response.json()).token === bearer).toBe(true);
    expect(rememberedExpiry(db)).toBe(initialExpiry + offset * day);
    if (offset === 29) live = await connect(bearer);
    if (offset === 30) {
      const socket = live!.socket;
      const pong = new Promise<void>((resolve) => {
        socket.addEventListener("message", ({ data }) => {
          if (typeof data === "string" && JSON.parse(data).type === "pong") resolve();
        });
      });
      socket.send(JSON.stringify({ type: "ping" }));
      await pong;
    }
  }
  expect(renewals(db)).toBe(60);
  advance(90 * day - 1);
  expect((await exchange(cookie, proof)).status).toBe(200);
  advance(90 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(401);
  expect((await ticket(bearer)).status).toBe(401);
  expect(renewals(db)).toBe(60);
});

test("two tabs share a daily renewal and get the same host-only cookie deadline", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();
  const initialExpiry = rememberedExpiry(db);
  advance(day - 1000);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(initialExpiry);
  expect(renewals(db)).toBe(0);
  advance(day);
  const replies = await Promise.all([exchange(cookie, proof, "open"), exchange(cookie, proof, "activity")]);
  for (const reply of replies) {
    expect(reply.status).toBe(200);
    const [credential, ...attributes] = (reply.headers.get("set-cookie") ?? "").split("; ");
    expect(credential === cookie).toBe(true);
    expect(attributes).toEqual(["Max-Age=2592000", "Path=/lanehouse/", "HttpOnly", "SameSite=Lax"]);
    expect(reply.headers.has("x-lanehouse-page-proof")).toBe(false);
  }
  expect(rememberedExpiry(db)).toBe(initialExpiry + day);
  expect(renewals(db)).toBe(1);
  advance(day + 1000);
  const retry = await exchange(cookie, proof, "activity");
  expect(retry.headers.get("set-cookie")?.includes("Max-Age=2591999;") ?? false).toBe(true);
  expect(renewals(db)).toBe(1);
});

test("background traffic, a pairing reopen, and missing or wrong proof cannot renew", async () => {
  const advance = await sessionClock();
  const saved = await signIn();
  using db = database();
  const original = rememberedExpiry(db);
  advance(2 * day);
  expect((await get("/lanehouse/", { cookie: saved.cookie })).status).toBe(200);
  expect((await ticket(saved.bearer)).status).toBe(200);
  expect((await exchange(saved.cookie, saved.proof)).status).toBe(200);
  expect((await redeem((await issue()).code, saved)).status).toBe(204);
  expect((await exchange(saved.cookie, "", "activity")).status).toBe(401);
  expect((await exchange(saved.cookie, "x".repeat(43), "activity")).status).toBe(401);
  // Derive the foreign origin from the bound port: a fixed port can be the server's own.
  for (const foreignOrigin of [undefined, `http://127.0.0.1:${launch!.port + 1}`]) {
    const response = await post("/lanehouse/session", {
      cookie: saved.cookie, "x-lanehouse-page-proof": saved.proof, "x-lanehouse-session-use": "activity",
      ...(foreignOrigin && { origin: foreignOrigin }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.has("set-cookie")).toBe(false);
  }
  expect(rememberedExpiry(db)).toBe(original);
  expect(renewals(db)).toBe(0);
  advance(month);
  expect((await exchange(saved.cookie, saved.proof, "activity")).status).toBe(401);
  expect(renewals(db)).toBe(0);
});

test("an Authorization header prevents renewal even with matching cookie, proof and use", async () => {
  const advance = await sessionClock();
  const { cookie, proof, bearer } = await signIn();
  advance(2 * day);
  using db = database();
  const expiry = rememberedExpiry(db);
  const ticketResponse = await ticket(bearer);
  expect(ticketResponse.status).toBe(200);
  const { ticket: socketTicket } = await ticketResponse.json();
  const { code } = await issue();
  for (const [credential, status] of [[cli, 401], [bearer, 401], [socketTicket, 401], [code, 204]] as const) {
    const response = await post("/lanehouse/session", {
      cookie, origin, authorization: `Bearer ${credential}`,
      "x-lanehouse-page-proof": proof, "x-lanehouse-session-use": "open",
    });
    expect(rememberedExpiry(db)).toBe(expiry);
    expect(renewals(db)).toBe(0);
    expect(response.status).toBe(status);
  }
});

test("activity with proof but without a cookie cannot renew", async () => {
  const advance = await sessionClock();
  const { proof } = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);
  advance(2 * day);
  const response = await post("/lanehouse/session", {
    origin, "x-lanehouse-page-proof": proof, "x-lanehouse-session-use": "activity",
  });
  expect(response.status).toBe(401);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);
});

test("another browser's proof cannot renew this cookie", async () => {
  const advance = await sessionClock();
  const { cookie } = await signIn();
  const other = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);
  advance(2 * day);
  expect((await exchange(cookie, other.proof, "open")).status).toBe(401);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);
});

test("a wrong Host blocks renewal even with matching cookie, proof and use", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);
  advance(2 * day);
  const response = await post("/lanehouse/session", {
    cookie, origin, host: `localhost:${launch!.port}`,
    "x-lanehouse-page-proof": proof, "x-lanehouse-session-use": "open",
  });
  expect(response.status).toBe(403);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);
});

test("HTTP use renews one millisecond before expiry and refuses at expiry", async () => {
  const advance = await sessionClock();
  const near = await signIn();
  const at = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);
  advance(month - 1);
  expect((await exchange(near.cookie, near.proof, "open")).status).toBe(200);
  expect(renewals(db)).toBe(1);
  advance(month);
  expect((await exchange(at.cookie, at.proof, "open")).status).toBe(401);
  expect(renewals(db)).toBe(1);
  expect(db.query("SELECT expires_at FROM browser_sessions ORDER BY expires_at").values())
    .toEqual([[expiry], [expiry + month - 1]]);
});

test("600 open exchanges leave launch and renewal audit rows in place", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();
  const launchRows = () => db.query(
    "SELECT seq, reason FROM auth_audit WHERE reason IN ('LAUNCH_CODE_ISSUED', 'LAUNCH_REDEEMED') ORDER BY seq",
  ).all();
  const original = launchRows();
  expect(original).toHaveLength(2);
  advance(day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(renewals(db)).toBe(1);
  for (let index = 0; index < 600; index++) {
    const response = await exchange(cookie, proof, "open");
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  expect(launchRows()).toEqual(original);
  expect(renewals(db)).toBe(1);
  expect(db.query("SELECT COUNT(*) AS count FROM auth_audit WHERE reason = 'BROWSER_SESSION_EXCHANGED'").get())
    .toEqual({ count: 512 });
}, 20_000);

test("renewal survives restart, invalidates old launch credentials and respects the pairing ceiling", async () => {
  const advance = await sessionClock();
  const { cookie, proof, bearer } = await signIn();
  using db = database();
  const initialExpiry = rememberedExpiry(db);
  for (const offset of [25, 50, 75, 100, 125, 149, 151]) {
    advance(offset * day);
    const response = await exchange(cookie, proof, "activity");
    expect(response.status).toBe(200);
    if (offset === 25) {
      await restart();
      expect((await ticket(bearer)).status).toBe(401);
      expect((await exchange(cookie, proof)).status).toBe(200);
      expect(rememberedExpiry(db)).toBe(initialExpiry + 25 * day);
    }
    if (offset === 151) {
      expect(response.headers.get("set-cookie")?.includes("Max-Age=2505600;") ?? false).toBe(true);
    }
  }
  expect(rememberedExpiry(db)).toBe(initialExpiry + 150 * day);
  advance(179 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(renewals(db)).toBe(7);
  advance(180 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(401);
});

test("correcting a forward wall jump restores a remembered browser before cleanup", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);

  advance(3650 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(401);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);

  advance(day / 2);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);
});

test("restart uses the supplied wall time for remembered expiry and cleanup", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();

  advance(-day);
  await restart();
  const reopened = await exchange(cookie, proof, "open");
  expect(reopened.status).toBe(200);
  expect(reopened.headers.has("set-cookie")).toBe(false);
  expect(rememberedExpiry(db)).toBe(epoch + month);

  advance(3650 * day);
  await restart();
  expect(db.query("SELECT expires_at FROM browser_sessions").all()).toHaveLength(0);

  advance(day);
  await restart();
  expect((await exchange(cookie, proof, "open")).status).toBe(401);
  expect(renewals(db)).toBe(0);
});

test("a 12-hour sleep counts toward the remembered-browser deadline", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();

  advance(month - day / 2);
  expect((await exchange(cookie, proof)).status).toBe(200);
  advance(month);
  expect((await exchange(cookie, proof, "activity")).status).toBe(401);
});

test("daily use cannot extend the deadline beyond 180 days from pairing", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();

  for (let offset = 1; offset < 180; offset++) {
    advance(offset * day);
    expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  }
  expect(rememberedExpiry(db)).toBe(epoch + 180 * day);
  expect(renewals(db)).toBe(150);
  advance(180 * day - 1);
  expect((await exchange(cookie, proof)).status).toBe(200);
  advance(180 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(401);
});

test("a one-day backward wall change leaves the deadline and renewal step intact", async () => {
  const advance = await sessionClock();
  const { cookie, proof } = await signIn();
  using db = database();

  advance(day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(epoch + month + day);
  advance(0);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(epoch + month + day);
  expect(renewals(db)).toBe(1);

  advance(2 * day - 1);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(epoch + month + day);
  expect(renewals(db)).toBe(1);
  advance(2 * day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(200);
  expect(rememberedExpiry(db)).toBe(epoch + month + 2 * day);
  expect(renewals(db)).toBe(2);
});

test("sign-out and pairing revocation deny later renewal of sessions that have already renewed", async () => {
  const advance = await sessionClock();
  const signedOut = await signIn();
  advance(day);
  expect((await exchange(signedOut.cookie, signedOut.proof, "activity")).status).toBe(200);
  expect((await post("/api/session/sign-out", { origin, authorization: `Bearer ${signedOut.bearer}` })).status).toBe(204);
  expect((await exchange(signedOut.cookie, signedOut.proof, "activity")).status).toBe(401);
  const revoked = await signIn();
  advance(2 * day);
  expect((await exchange(revoked.cookie, revoked.proof, "activity")).status).toBe(200);
  expect((await redeem(revoked.code)).status).toBe(401);
  expect((await exchange(revoked.cookie, revoked.proof, "activity")).status).toBe(401);
  using db = database();
  expect(renewals(db)).toBe(2);
});

test("failed renewal audit rolls back the session update and launch deadline", async () => {
  const advance = await sessionClock();
  const { cookie, proof, bearer } = await signIn();
  using db = database();
  const expiry = rememberedExpiry(db);
  db.exec(`
    CREATE TRIGGER reject_renewal_audit BEFORE INSERT ON auth_audit
    WHEN NEW.reason = 'BROWSER_SESSION_RENEWED' BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END
  `);
  advance(day);
  expect((await exchange(cookie, proof, "activity")).status).toBe(503);
  expect(rememberedExpiry(db)).toBe(expiry);
  expect(renewals(db)).toBe(0);
  advance(month);
  expect((await ticket(bearer)).status).toBe(401);
});

test("binds the first saved port on restart and reports a conflict without moving", async () => {
  const first = await start();
  const saved = first.port;
  const record = await readLiveLaunchState(stateDir);
  await restart();
  expect(launch!.port).toBe(saved);
  expect(record).toMatchObject({ url: `${origin}/`, token: first.token });
  expect(cli === first.token).toBe(false);
  await launch!.stop();
  const blocker = Bun.serve({ hostname: "127.0.0.1", port: saved, fetch: () => new Response(null) });
  try {
    await expect(start({})).rejects.toThrow(new RegExp(`${saved}.*Free that port.*--port-base`, "i"));
    expect(await readLiveLaunchState(stateDir)).toBeUndefined();
  } finally { await blocker.stop(true); }
  await start({});
  expect(launch!.port).toBe(saved);
});

test("an explicit port base replaces the saved address for later restarts", async () => {
  const first = await start();
  await first.stop();
  const replacement = await start({ portBase: first.port + 1 });
  expect(replacement.port).toBe(first.port + 1);
  await restart();
  expect(launch!.port).toBe(replacement.port);
});

test("moving the saved port revokes every remembered browser before accepting requests", async () => {
  const first = await start();
  const { cookie, proof } = await signIn();
  await signIn();
  using db = database();
  const sessions = db.query<{ revoked: number }, []>("SELECT revoked FROM browser_sessions");
  expect(sessions.all()).toEqual([{ revoked: 0 }, { revoked: 0 }]);

  await first.stop();
  const port = ports.range.portLimit;
  const replacement = await start({ portBase: port, portLimit: port });
  expect(replacement.port).toBe(port);
  expect(sessions.all()).toEqual([{ revoked: 1 }, { revoked: 1 }]);

  const cookieValue = cookie.slice(cookie.indexOf("=") + 1);
  for (const name of [`lanehouse_${first.port}`, `lanehouse_${port}`]) {
    const denied = await exchange(`${name}=${cookieValue}`, proof);
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe("Unauthorized");
    expect(denied.headers.has("set-cookie")).toBe(false);
    expect(denied.headers.has("x-lanehouse-page-proof")).toBe(false);
  }
});

test("an explicit port limit replaces a saved address outside the requested range", async () => {
  const { portBase, portLimit } = ports.range;
  const first = await start({ portBase: portLimit, portLimit });
  await first.stop();

  const serve = Bun.serve;
  const guarded = spyOn(Bun, "serve").mockImplementation((options) => {
    // Simulate occupied ports outside this fixture's lease without touching their listeners.
    if (Number(options.port) < portBase) {
      throw Object.assign(new Error("Synthetic occupied port"), { code: "EADDRINUSE" });
    }
    return serve(options);
  });
  try {
    expect((await start({ portLimit: portBase })).port).toBe(portBase);
  } finally { guarded.mockRestore(); }
  await restart();
  expect(launch!.port).toBe(portBase);
});

test("old bookmarks redirect to Lanehouse and expire only the legacy cookie path", async () => {
  const { port } = await start();
  for (const [path, method] of [["/app", "GET"], ["/app/", "GET"], ["/app/", "HEAD"]] as const) {
    const response = await fetch(origin + path, { method, redirect: "manual" });
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe("/lanehouse/");
    expect(response.headers.getSetCookie()).toEqual([
      `lanehouse_${port}=; Max-Age=0; Path=/app/; HttpOnly; SameSite=Strict`,
    ]);
  }
});

test("exchange requires the cookie and the page proof even with matching Host and Origin", async () => {
  await start();
  const { code } = await issue();
  const checkedOrigin = { host: new URL(origin).host, origin };
  const accepted = await post("/lanehouse/session", { ...checkedOrigin, authorization: `Bearer ${code}` });
  expect(accepted.status).toBe(204);
  const cookie = accepted.headers.get("set-cookie")!.split(";")[0]!;
  expect(accepted.headers.get("set-cookie")).toContain("Path=/lanehouse/");
  const proof = accepted.headers.get("x-lanehouse-page-proof")!;
  expect(proof).toMatch(/^[\w-]{43}$/);
  expect(cookie).not.toContain(proof);
  const incomplete: Record<string, string>[] = [{ cookie }, { "x-lanehouse-page-proof": proof }];
  for (const headers of incomplete) {
    const denied = await post("/lanehouse/session", { ...checkedOrigin, ...headers });
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe("Unauthorized");
    expect(denied.headers.has("set-cookie")).toBe(false);
    expect(denied.headers.has("x-lanehouse-page-proof")).toBe(false);
  }
  const exchanged = await post("/lanehouse/session", { ...checkedOrigin, cookie, "x-lanehouse-page-proof": proof });
  expect(exchanged.status).toBe(200);
  expect((await exchanged.json()).token).toMatch(/^[\w-]{43}$/);
});

test("a clean page and assets survive restart, and old launch credentials and tickets fail", async () => {
  await start();
  expect((await get("/lanehouse/")).status).toBe(401);
  const { cookie, proof, bearer } = await signIn();
  const secret = cookie.split("=")[1]!;
  const oldCli = cli;
  const { ticket: oldTicket } = await (await ticket(bearer)).json();
  using db = database();
  const row = db.query("SELECT * FROM browser_sessions").get();
  expect(Object.keys(row as object).sort()).toEqual(["digest", "expires_at", "id", "issued_at", "proof_digest", "revoked"]);
  expect(row).toMatchObject({
    digest: createHash("sha256").update(secret).digest("hex"),
    proof_digest: createHash("sha256").update(proof).digest("hex"),
    revoked: 0,
  });
  expect(JSON.stringify(row)).not.toContain(secret);
  expect(JSON.stringify(row)).not.toContain(proof);
  expect(JSON.stringify(row)).not.toContain(bearer);
  expect((await get("/lanehouse/", { cookie })).status).toBe(200);
  await restart();
  expect((await get("/lanehouse/", { cookie })).status).toBe(200);
  expect((await get("/lanehouse/assets/app.js", { cookie })).status).toBe(200);
  expect((await get("/api/health", { authorization: `Bearer ${oldCli}` })).status).toBe(401);
  expect((await ticket(bearer)).status).toBe(401);
  expect((await get(`/ws?ticket=${oldTicket}`, { origin })).status).toBe(401);
  expect(await bearerFor(cookie, proof)).not.toBe(bearer);
  expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
  const files = await readdir(stateDir);
  expect(files).toEqual(expect.arrayContaining(["lanehouse.sqlite", "lanehouse.sqlite-wal", "lanehouse.sqlite-shm"]));
  // Folders are 0700 and files 0600; the one executable is the `lanehouse` shim agents run (lanes/shim.ts).
  for (const file of await readdir(stateDir, { recursive: true })) {
    const info = await stat(join(stateDir, file));
    const expected = info.isDirectory() || file === join("bin", "lanehouse") ? 0o700 : 0o600;
    expect([file, info.mode & 0o777]).toEqual([file, expected]);
  }
});

test("the cookie stays within the app page, assets, and exact-origin exchange", async () => {
  await start();
  const { cookie } = await signIn();
  for (const path of ["/api/health", "/", "/lanehouse/other"]) expect((await get(path, { cookie })).status).toBe(401);
  for (const path of ["/api/launch/code", "/api/session/sign-out", "/api/ws-ticket"]) {
    expect((await post(path, { cookie, origin })).status).toBe(401);
  }
  expect((await get("/ws", { cookie, origin })).status).toBe(401);
  expect((await post("/lanehouse/session", { cookie })).status).toBe(403);
  for (const invalidOrigin of ["null", "http://outside.invalid"]) {
    const headers = { cookie, origin: invalidOrigin, "x-forwarded-origin": origin, forwarded: "proto=http" };
    expect((await post("/lanehouse/session", headers)).status).toBe(403);
    expect((await get("/ws", headers)).status).toBe(403);
  }
  expect((await get("/lanehouse/", { cookie, host: "bad.invalid", "x-forwarded-host": new URL(origin).host })).status).toBe(403);
});

test("cross-site POST requests cannot use a paired browser's credentials", async () => {
  await start();
  const { cookie, proof, bearer } = await signIn();
  const headers = {
    cookie, origin: "https://outside.invalid", "sec-fetch-site": "cross-site",
    "x-lanehouse-page-proof": proof,
  };
  expect((await post("/lanehouse/session", headers)).status).toBe(403);
  expect((await post("/api/ws-ticket", { ...headers, authorization: `Bearer ${bearer}` })).status).toBe(403);
  expect((await post("/api/session/sign-out", { ...headers, authorization: `Bearer ${bearer}` })).status).toBe(403);
  expect((await post("/api/launch/code", { ...headers, authorization: `Bearer ${cli}` })).status).toBe(403);
  expect((await post("/lanehouse/", headers)).status).toBe(403);
  expect((await exchange(cookie, proof)).status).toBe(200);
});

test("browser sign-out refuses the CLI bearer", async () => {
  await start();
  const response = await post("/api/session/sign-out", { origin, authorization: `Bearer ${cli}` });
  expect(response.status).toBe(401);
});

test("exchange refuses two cookies with the Lanehouse session name", async () => {
  await start();
  const { cookie, proof } = await signIn();
  expect((await exchange(`${cookie}; ${cookie}`, proof)).status).toBe(401);
});

test("exchange refuses GET even with the app origin and both halves", async () => {
  await start();
  const { cookie, proof } = await signIn();
  const response = await get("/lanehouse/session", { origin, cookie, "x-lanehouse-page-proof": proof });
  expect(response.status).toBe(405);
});

test("reopen retires the unused grant and reuses the session without extending its expiry", async () => {
  await start();
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const { cookie, proof, bearer } = await signIn();
    using db = database();
    const rows = () => db.query("SELECT * FROM browser_sessions").all();
    const before = rows();
    clock.mockReturnValue(Date.now() + 1000);
    const { code, redirect } = await issue();
    const response = await redeem(code, { cookie, proof });
    expect(response.status).toBe(204);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await Bun.file(join(stateDir, redirect)).exists()).toBe(false);
    expect((await redeem(code, { cookie, proof })).status).toBe(401);
    expect(await bearerFor(cookie, proof)).toBe(bearer);
    expect(rows()).toEqual(before);
  } finally { clock.mockRestore(); }
});

test("revocation and the exact 30-day deadline close only that session's sockets", async () => {
  const advance = await sessionClock();
  const first = await signIn();
  const expiring = await connect(first.bearer);
  advance(month - 1);
  const second = await signIn();
  const survivor = await connect(second.bearer);
  const third = await signIn();
  const revoked = await connect(third.bearer);
  expect((await exchange(first.cookie, first.proof)).status).toBe(200);
  const signOut = await post("/api/session/sign-out", { origin, authorization: `Bearer ${third.bearer}` });
  expect(signOut.status).toBe(204);
  expect(signOut.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await revoked.closed).code).toBe(1008);
  advance(month);
  expect((await expiring.closed).code).toBe(1008);
  expect((await exchange(first.cookie, first.proof)).status).toBe(401);
  expect((await ticket(first.bearer)).status).toBe(401);
  expect(survivor.socket.readyState).toBe(WebSocket.OPEN);
  await restart();
  expect((await exchange(third.cookie, third.proof)).status).toBe(401);
  expect((await get("/lanehouse/", { cookie: third.cookie })).status).toBe(401);
  expect((await exchange(second.cookie, second.proof)).status).toBe(200);
});

test("a failed cookie response or session write leaves the same grant recoverable with no authority", async () => {
  await start();
  const { code } = await issue();
  const append = Headers.prototype.append;
  const brokenCookie = spyOn(Headers.prototype, "append").mockImplementation(function (this: Headers, name, value) {
    if (name.toLowerCase() === "set-cookie") throw new Error("Synthetic cookie write failure");
    return append.call(this, name, value);
  });
  try {
    const failed = await redeem(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("set-cookie")).toBeNull();
  } finally { brokenCookie.mockRestore(); }
  using db = database();
  const rows = () => db.query("SELECT * FROM browser_sessions").all();
  expect(rows()).toEqual([]);
  db.exec("CREATE TRIGGER block_browser_session BEFORE INSERT ON browser_sessions BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
  try {
    const failure = await redeem(code);
    expect(failure.status).toBe(503);
    expect(failure.headers.get("set-cookie")).toBeNull();
    expect(rows()).toEqual([]);
  } finally { db.exec("DROP TRIGGER block_browser_session"); }
  const recovered = await redeem(code);
  expect(recovered.status).toBe(204);
  expect(rows()).toHaveLength(1);
});
