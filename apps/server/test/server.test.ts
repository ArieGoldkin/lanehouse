import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH } from "@lanehouse/contracts";
import { Database, SQLiteError } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { get } from "node:http";
import { createConnection } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceCommandCatalog } from "../src/agents/claude/command-catalog.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { prepareStateDirectory, readLiveLaunchState, writeLaunchState } from "../src/state.ts";
import { terminalEnvironment } from "../src/terminal-environment.ts";

import { reserveTestPorts, type PortLease } from "./ports.ts";

let directory: string;
let stateDir: string;
let ports: PortLease;
let staleLaunchUrl: string;
let launch: Awaited<ReturnType<typeof startServer>> | undefined;
let child: Bun.Subprocess | undefined;
const launchRaceChildren: Bun.Subprocess[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lanehouse-test-"));
  stateDir = join(directory, "state");
  ports = await reserveTestPorts();
  staleLaunchUrl = `http://127.0.0.1:${ports.range.portBase}/`;
  await writeFile(join(directory, "index.html"), "<title>Test app</title>");
});

afterEach(async () => {
  await launch?.stop();
  launch = undefined;
  child?.kill();
  await child?.exited;
  child = undefined;
  const contenders = launchRaceChildren.splice(0);
  for (const contender of contenders) contender.kill();
  await Promise.all(contenders.map((contender) => contender.exited));
  ports?.release();
  await rm(directory, { recursive: true, force: true });
});

async function start(pathFallback?: boolean) {
  launch = await startServer({ stateDir, webRoot: directory, ...ports.range, pathFallback });
  const url = new URL(launch.url);
  return {
    url,
    health: new URL("/api/health", url),
    authorization: `Bearer ${launch.token}`,
  };
}

async function startChild(childStateDir: string) {
  const readyByte = "R";
  const serverModule = new URL("../src/server.ts", import.meta.url).href;
  const subprocess = child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
    import { startServer } from ${JSON.stringify(serverModule)};
    await startServer(${JSON.stringify({ stateDir: childStateDir, webRoot: directory, ...ports.range })});
    process.stdout.write(${JSON.stringify(readyByte)});
  `], { stdout: "pipe", stderr: "inherit" });
  // The one-byte marker arrives through stdout even when Bun drops the IPC notification.
  const output = subprocess.stdout.getReader();
  try {
    const { done, value } = await output.read();
    if (done) throw new Error(`Server child exited with code ${await subprocess.exited}`);
    if (new TextDecoder().decode(value) !== readyByte) throw new Error("Expected a readiness marker from child");
  } finally {
    output.releaseLock();
  }
  const endpoint = await readLiveLaunchState(childStateDir);
  if (endpoint?.pid !== subprocess.pid) throw new Error("Server child did not publish its launch record");
  return { subprocess, url: new URL(endpoint.url), token: endpoint.token };
}

async function pair(url: URL): Promise<URL> {
  const response = await fetch(new URL("/api/launch/code", url), {
    method: "POST", headers: { authorization: `Bearer ${launch!.token}` },
  });
  if (!response.ok) throw new Error("Could not get browser code");
  const { code } = await response.json();
  return new URL(`/pair/${code}/`, url);
}

function checkHealth(url: URL, token = launch!.token) {
  return fetch(new URL("/api/health", url), {
    headers: { authorization: `Bearer ${token}`, connection: "close" },
  });
}

test("only the matching launcher can request an idle stop for update", async () => {
  const stopped = Promise.withResolvers<void>();
  launch = await startServer({ stateDir, webRoot: directory, ...ports.range,
    update: { checkout: directory, stopped: () => stopped.resolve(),
      opening() { expect(existsSync(join(stateDir, "lanehouse.sqlite"))).toBe(true); } } });
  expect((await readLiveLaunchState(stateDir))?.checkout).toBe(directory);
  const ask = (method: string, checkout: string, token?: string) => fetch(new URL("/api/update", launch!.url), {
    method, headers: { "x-lanehouse-checkout": encodeURIComponent(checkout), ...(token && { authorization: `Bearer ${token}` }) },
  });
  expect((await ask("POST", directory)).status).toBe(401);
  expect((await ask("POST", "/other-checkout", launch.token)).status).toBe(403);
  expect((await ask("GET", directory, launch.token)).status).toBe(200);
  expect((await ask("POST", directory, launch.token)).status).toBe(202);
  await stopped.promise;
  expect(await readLiveLaunchState(stateDir)).toBeUndefined();
});

test("an update stop failure is logged and still asks the launcher to exit", async () => {
  const exited = Promise.withResolvers<number | undefined>();
  const server = await startServer({ stateDir, webRoot: directory, ...ports.range,
    update: { checkout: directory, stopped: exited.resolve } });
  const close = StateStore.prototype.close;
  const failed = spyOn(StateStore.prototype, "close").mockImplementation(function (this: StateStore) {
    close.call(this);
    throw new Error("fixture database close failed");
  });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await fetch(new URL("/api/update", server.url), { method: "POST", headers: {
      authorization: `Bearer ${server.token}`, "x-lanehouse-checkout": encodeURIComponent(directory),
    } });
    expect(response.status).toBe(202);
    expect(await exited.promise).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: "fixture database close failed" }));
    expect(await readLiveLaunchState(stateDir)).toBeUndefined();
  } finally {
    failed.mockRestore();
    log.mockRestore();
    await server.stop().catch(() => {});
  }
});

test("authenticated health reports the app version and uptime", async () => {
  const { health, authorization } = await start();
  const response = await fetch(health, { headers: { authorization } });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(body.uptime).toBeGreaterThanOrEqual(0);
});

test.each([
  ["failed", "/bin", "exit 7", true],
  ["succeeded", "/bin", 'export PATH=/fixture/bin:/bin\nexec /bin/sh -c "$2"', undefined],
  ["skipped", "/fixture/bin:/bin", "exit 7", undefined],
  ["restored a saved PATH", "/bin", "exit 7", undefined],
  ["could not write the PATH cache", "/bin", 'export PATH=/fixture/bin:/bin\nexec /bin/sh -c "$2"', undefined],
] as const)("browser startup PATH fallback flag when login PATH lookup %s", async (label, PATH, script, expected) => {
  const shell = join(directory, "path-shell");
  const cache = join(stateDir, "login-path.json");
  const messages: string[] = [];
  const lookup = () => terminalEnvironment({ PATH, LANEHOUSE_APP_RESOURCES: "/app/resources" },
    (message) => messages.push(message), { homedir: directory, username: "fixture", shell }, undefined, undefined, { stateDir });
  if (label === "restored a saved PATH" || label === "could not write the PATH cache") {
    await writeFile(shell, '#!/bin/sh\nexport PATH=/fixture/bin:/bin\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    expect((await lookup()).pathFallback).toBe(false);
    if (label === "could not write the PATH cache") {
      await rm(cache);
      await mkdir(cache);
    }
  }
  await writeFile(shell, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  const { pathFallback } = await lookup();
  const { url } = await start(pathFallback);
  const pairing = await pair(url);
  const session = new URL(BROWSER_SESSION_PATH, url);
  const redeemed = await fetch(session, {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${pairing.pathname.split("/")[2]}` },
  });
  expect(redeemed.status).toBe(204);
  const exchange = await fetch(session, {
    method: "POST", headers: {
      origin: url.origin, cookie: redeemed.headers.get("set-cookie")!.split(";")[0]!,
      [BROWSER_PROOF_HEADER]: redeemed.headers.get(BROWSER_PROOF_HEADER)!,
    },
  });
  expect(exchange.status).toBe(200);
  expect((await exchange.json()).pathFallback).toBe(expected);
  if (label === "could not write the PATH cache") expect(messages).toEqual(["Could not save the login shell PATH."]);
});

test("requests for health, pages and assets require the current token", async () => {
  const { health } = await start();
  for (const path of ["/api/health", "/", "/assets/app.js", "/launch/invalid/"]) {
    const response = await fetch(new URL(path, health));
    expect(response.status).toBe(401);
  }
  const response = await fetch(health, { headers: { authorization: "Bearer invalid" } });
  expect(response.status).toBe(401);
});

test("an unexpected Host is forbidden with valid authorization", async () => {
  const { health, authorization } = await start();
  const response = await fetch(health, { headers: { authorization, host: "example.invalid" } });
  expect(response.status).toBe(403);
});

async function expectPairingHelp(response: Response, detail?: string) {
  expect(response.status).toBe(401);
  expect(response.headers.get("content-type")).toStartWith("text/html");
  const html = await response.text();
  expect(html).toContain("This Lanehouse was started for testing.");
  if (detail) expect(html).toContain(detail);
}

test("a browser code remains valid for five minutes, then serves recovery and removes the redirect", async () => {
  const { url, authorization } = await start();
  const clock = spyOn(performance, "now").mockReturnValue(1000);
  try {
    const issued = await fetch(new URL("/api/launch/code", url), {
      method: "POST", headers: { authorization },
    });
    expect(issued.status).toBe(200);
    const { code, redirect } = await issued.json();
    const pairing = new URL(`/pair/${code}/`, url);
    const file = Bun.file(join(stateDir, redirect));
    expect(await file.exists()).toBe(true);
    clock.mockReturnValue(300_999);
    const page = await fetch(pairing);
    expect(page.status).toBe(200);
    await page.arrayBuffer();
    clock.mockReturnValue(301_000);
    await expectPairingHelp(await fetch(pairing));
    const redemption = await fetch(new URL("/lanehouse/session", url), {
      method: "POST", headers: { origin: url.origin, authorization: `Bearer ${code}` },
    });
    await expectPairingHelp(redemption);
    await expect(stat(join(stateDir, redirect))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    clock.mockRestore();
  }
});

test("the expiry timer removes an unredeemed redirect without another request", async () => {
  const timer = spyOn(globalThis, "setTimeout");
  try {
    await pair((await start()).url);
    const files = () => readdir(stateDir).then((entries) => entries.filter((name) => name.startsWith("pairing-")));
    expect(await files()).toHaveLength(1);
    const trigger = timer.mock.calls.findIndex(([, delay]) => delay === 300_000);
    const expire = timer.mock.calls[trigger]?.[0];
    if (typeof expire !== "function") throw new Error("Expected the five-minute pairing expiry timer");
    expire();
    expect(await files()).toHaveLength(0);
  } finally {
    timer.mockRestore();
  }
});

test("invalid pairing paths and assets loaded after redeem show recovery", async () => {
  const { url } = await start();
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "app.js"), "void 0");
  const pairing = await pair(url);
  const asset = new URL("assets/app.js", pairing);
  const loaded = await fetch(asset);
  expect(loaded.status).toBe(200);
  await loaded.arrayBuffer();
  const response = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: {
      origin: url.origin, authorization: `Bearer ${pairing.pathname.split("/")[2]}`,
    },
  });
  expect(response.status).toBe(204);
  await response.arrayBuffer();
  await expectPairingHelp(await fetch(asset), "already used");
  await expectPairingHelp(await fetch(pairing), "already used");
  await expectPairingHelp(await fetch(new URL("/pair/", url)));
  await expectPairingHelp(await fetch(new URL("/pair/invalid/assets/app.js", url)));
});

test("pairing redemption requires the exact browser Origin without spending the grant on a rejection", async () => {
  const { url } = await start();
  const pairing = await pair(url);
  const authorization = `Bearer ${pairing.pathname.split("/")[2]}`;
  const redeem = (origin?: string) => fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { authorization, ...(origin ? { origin } : {}) },
  });
  for (const origin of [undefined, "http://elsewhere.invalid"]) {
    const denied = await redeem(origin);
    expect(denied.status).toBe(403);
    await denied.arrayBuffer();
  }
  const accepted = await redeem(url.origin);
  expect(accepted.status).toBe(204);
  await accepted.arrayBuffer();
});

test("2,000 denied requests leave prior allow records and write one denial in their time bucket", async () => {
  const { url } = await start();
  const pairing = await pair(url);
  const response = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: {
      origin: url.origin, authorization: `Bearer ${pairing.pathname.split("/")[2]}`,
    },
  });
  expect(response.status).toBe(204);
  using audit = new Database(join(stateDir, "lanehouse.sqlite"), { readonly: true });
  const rows = () => audit.query<{ seq: number; outcome: string; reason: string }, []>(
    "SELECT seq, outcome, reason FROM auth_audit ORDER BY seq",
  ).all();
  const before = rows();
  expect(before).toContainEqual(expect.objectContaining({ outcome: "allow", reason: "LAUNCH_REDEEMED" }));
  const clock = spyOn(performance, "now").mockReturnValue(1000);
  try {
    let denied = 0;
    for (let attempt = 0; attempt < 2000; attempt++) {
      const reply = await fetch(new URL("/api/health", url), { headers: { host: "localhost:1" } });
      if (reply.status === 403) denied++;
      await reply.arrayBuffer();
    }
    expect(denied).toBe(2000);
    expect(rows().filter(({ outcome }) => outcome === "allow")).toEqual(before);
    expect(rows().filter(({ outcome }) => outcome === "deny")).toEqual([
      expect.objectContaining({ reason: "HOST" }),
    ]);
  } finally {
    clock.mockRestore();
  }
}, 15_000);

test("loading the page and its assets does not write allow audit records", async () => {
  const { url } = await start();
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "app.js"), "void 0");
  const pairing = await pair(url);
  using audit = new Database(join(stateDir, "lanehouse.sqlite"), { readonly: true });
  const allowed = () => audit.query("SELECT seq, reason FROM auth_audit WHERE outcome = 'allow' ORDER BY seq").all();
  const before = allowed();
  expect((await fetch(pairing)).status).toBe(200);
  expect((await fetch(new URL("assets/app.js", pairing))).status).toBe(200);
  expect(allowed()).toEqual(before);
});

test("5,000 unauthenticated denials retain pairing evidence and count every denial by reason", async () => {
  const { url, health } = await start();
  const pairing = await pair(url);
  const redeem = () => fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: {
      origin: url.origin, authorization: `Bearer ${pairing.pathname.split("/")[2]}`,
    },
  });
  const session = await redeem();
  expect(session.status).toBe(204);
  await session.arrayBuffer();
  await expectPairingHelp(await redeem(), "already used");
  await expectPairingHelp(await fetch(new URL("/pair/invalid/", url)));
  using audit = new Database(join(stateDir, "lanehouse.sqlite"), { readonly: true });
  const pairingEvidence = () => audit.query<{ seq: number; reason: string }, []>(
    "SELECT seq, reason FROM auth_audit WHERE outcome = 'deny' AND reason LIKE 'LAUNCH_CODE%' ORDER BY seq",
  ).all();
  const before = pairingEvidence();
  expect(before.map(({ reason }) => reason)).toEqual(["LAUNCH_CODE_REUSED", "LAUNCH_CODE"]);

  const clock = spyOn(performance, "now");
  try {
    let denied = 0;
    for (let bucket = 0; bucket < 1000; bucket++) {
      clock.mockReturnValue((bucket + 1000) * 1000);
      const badHost = bucket % 2 === 0;
      for (let attempt = 0; attempt < 5; attempt++) {
        const reply = await fetch(health, { headers: badHost ? { host: "localhost:1" } : {} });
        if (reply.status === (badHost ? 403 : 401)) denied++;
        await reply.arrayBuffer();
      }
    }
    expect(denied).toBe(5000);
    expect(audit.query(`SELECT count(*) AS count FROM auth_audit
      WHERE outcome = 'deny' AND reason IN ('HOST', 'TOKEN')`).get()).toEqual({ count: 512 });
    expect(pairingEvidence()).toEqual(before);
  } finally {
    clock.mockRestore();
  }
  await launch!.stop();
  expect(audit.query("SELECT reason, count FROM auth_denial_counts ORDER BY reason").all()).toEqual([
    { reason: "HOST", count: 2500 },
    { reason: "LAUNCH_CODE", count: 1 },
    { reason: "LAUNCH_CODE_REUSED", count: 1 },
    { reason: "TOKEN", count: 2500 },
  ]);
}, 15_000);

test("the HTTP listener binds to the IPv4 loopback address", async () => {
  const serve = Bun.serve;
  const listener = spyOn(Bun, "serve").mockImplementation((options) => {
    // A bad configuration must fail the test before opening a non-loopback listener.
    expect(options.hostname).toBe("127.0.0.1");
    return serve(options);
  });
  let url: URL;
  try {
    ({ url } = await start());
  } finally {
    listener.mockRestore();
  }
  expect(url.hostname).toBe("127.0.0.1");
  expect((await fetch(await pair(url))).status).toBe(200);
  const publicAddress = Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === "IPv4" && !address.internal);
  if (!publicAddress) throw new Error("No non-loopback IPv4 address available to probe");
  const nonLoopback = new URL("/", url);
  nonLoopback.hostname = publicAddress.address;
  await expect(fetch(nonLoopback, { signal: AbortSignal.timeout(1500) })).rejects.toThrow();
});

test.each([
  ["a package manifest", "package.json"],
  ["an encoded parent path", "assets/..%2f..%2fpackage.json"],
  ["a dot file", ".hidden"],
])("the static allowlist rejects %s", async (_label, path) => {
  // Include the undecoded filename so even a handler that skips URL decoding must reject it.
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, path), "test fixture");
  const url = await pair((await start()).url);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    get(url, {
      path: url.pathname + path,
      signal: AbortSignal.timeout(1500),
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  expect(status).toBe(404);
});

test.each(["POST", "PUT", "DELETE", "OPTIONS", "PATCH"])("%s is rejected after the Host and token checks", async (method) => {
  const { url, health, authorization } = await start();
  const unauthorized = await fetch(health, { method, headers: { authorization: "Bearer invalid" } });
  expect(unauthorized.status).toBe(401);
  const forbidden = await fetch(health, { method, headers: { authorization, host: "localhost" } });
  expect(forbidden.status).toBe(403);
  const rejected = await fetch(await pair(url), { method });
  expect(rejected.status).toBe(405);
  expect(rejected.headers.get("allow")).toBe("GET, HEAD");
});

test.each(["127.0.0.1", "localhost"])("an unauthenticated authority-form CONNECT to %s is a bad request", async (target) => {
  const { health } = await start();
  const socket = createConnection({ host: health.hostname, port: Number(health.port) });
  try {
    const response = await new Promise<string>((resolve, reject) => {
      let received = "";
      socket.setEncoding("utf8");
      socket.setTimeout(4_000, () => reject(new Error("No response to CONNECT")));
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.write(`CONNECT ${target}:${health.port} HTTP/1.1\r\nHost: ${health.host}\r\nConnection: close\r\n\r\n`);
      });
      socket.on("data", (chunk: string) => {
        received += chunk;
        if (received.includes("\r\n")) resolve(received.split("\r\n", 1)[0]!);
      });
      socket.once("end", () => resolve(received));
    });
    expect(response).toMatch(/^HTTP\/1\.1 400\b/);
  } finally { socket.destroy(); }
});

test("HEAD serves the same authenticated routes and headers without a body", async () => {
  const { url: launchUrl, health, authorization } = await start();
  const url = await pair(launchUrl);
  for (const [target, headers] of [[url, {}], [health, { authorization }]] as const) {
    const getResponse = await fetch(target, { headers });
    const head = await fetch(target, { method: "HEAD", headers });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(getResponse.headers.get("content-type"));
    expect(await head.text()).toBe("");
    await getResponse.arrayBuffer();
  }
  expect((await fetch(health, { method: "HEAD" })).status).toBe(401);
});

const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";
const BASE_HEADERS = {
  "cache-control": "no-store", "content-security-policy": POLICY,
  "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
};
const HELP_HEADERS = (reason: string) => ({
  ...BASE_HEADERS, "content-type": "text/html; charset=utf-8", "www-authenticate": "Bearer", "x-lanehouse-pairing": reason,
});
const UNKNOWN_CODE = "A".repeat(43);

function headerMap(response: Response) {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (name !== "date" && name !== "content-length") headers[name.toLowerCase()] = value;
  }
  return headers;
}

test("every signed-out response keeps its status and headers; only the help page's style hash is new", async () => {
  const { url } = await start();
  const port = url.port;
  const used = await pair(url);
  const redeemed = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${used.pathname.split("/")[2]}` },
  });
  expect(redeemed.status).toBe(204);
  const navigate = { accept: "text/html", "sec-fetch-mode": "navigate" };
  // Status and headers captured from main at 73db982 before this change.
  const before: [string, string, RequestInit, number, Record<string, string>][] = [
    ["GET /lanehouse/", "/lanehouse/", { headers: navigate }, 401, HELP_HEADERS("unavailable")],
    ["GET /lanehouse/signed-out", "/lanehouse/signed-out", { headers: navigate }, 401, HELP_HEADERS("unavailable")],
    ["HEAD /lanehouse/", "/lanehouse/", { method: "HEAD", headers: navigate }, 401, HELP_HEADERS("unavailable")],
    ["stale cookie", "/lanehouse/", { headers: { ...navigate, cookie: `lanehouse_${port}=${"B".repeat(43)}` } }, 401,
      HELP_HEADERS("unavailable")],
    ["app asset", "/lanehouse/assets/app.js", {}, 401, HELP_HEADERS("unavailable")],
    ["GET /pair/", "/pair/", { headers: navigate }, 401, HELP_HEADERS("unavailable")],
    ["unknown code, navigation", `/pair/${UNKNOWN_CODE}/`, { headers: navigate }, 303, { ...BASE_HEADERS, location: "/pair/" }],
    ["unknown code, fetch", `/pair/${UNKNOWN_CODE}/`, {}, 401, HELP_HEADERS("unavailable")],
    ["unknown code asset", `/pair/${UNKNOWN_CODE}/assets/app.js`, {}, 401, HELP_HEADERS("unavailable")],
    ["used code, navigation", used.pathname, { headers: navigate }, 303, { ...BASE_HEADERS, location: "/pair/?used" }],
    ["used code, fetch", used.pathname, {}, 401, HELP_HEADERS("used")],
    ["GET /app", "/app", {}, 308, {
      ...BASE_HEADERS, location: "/lanehouse/",
      "set-cookie": `lanehouse_${port}=; Max-Age=0; Path=/app/; HttpOnly; SameSite=Strict`,
    }],
    ["GET /", "/", {}, 401, { ...BASE_HEADERS, "content-type": "text/plain;charset=utf-8", "www-authenticate": "Bearer" }],
    ["GET /api/health", "/api/health", {}, 401,
      { ...BASE_HEADERS, "content-type": "text/plain;charset=utf-8", "www-authenticate": "Bearer" }],
  ];
  const bodies = new Map<string, string>();
  for (const [name, path, init, status, headers] of before) {
    const response = await fetch(new URL(path, url), { ...init, redirect: "manual" });
    const body = await response.text();
    bodies.set(name, body);
    expect([name, response.status]).toEqual([name, status]);
    const help = headers["x-lanehouse-pairing"] !== undefined;
    if (!help) {
      expect([name, headerMap(response)]).toEqual([name, headers]);
      continue;
    }
    const page = init.method === "HEAD" ? await (await fetch(new URL(path, url), { headers: navigate })).text() : body;
    const style = /<style>([\s\S]*?)<\/style>/.exec(page)?.[1];
    expect(style, name).toBeDefined();
    const hash = `sha256-${new Bun.CryptoHasher("sha256").update(style!).digest("base64")}`;
    const policy = POLICY.replace("style-src 'self';", `style-src 'self' '${hash}';`);
    expect([name, headerMap(response)]).toEqual([name, { ...headers, "content-security-policy": policy }]);
    if (init.method === "HEAD") continue;
    expect(body).not.toMatch(/<script|https?:|url\(/i);
    for (const secret of [launch!.token, stateDir, directory, used.pathname.split("/")[2]!, port]) {
      expect(body.includes(secret), `${name} reveals a secret, path or port`).toBe(false);
    }
  }
  const clipboard = await fetch(new URL("/lanehouse/signed-out.js", url));
  expect(clipboard.status).toBe(200);
  expect(headerMap(clipboard)).toEqual({ ...BASE_HEADERS, "content-type": "text/javascript; charset=utf-8" });
  expect(await clipboard.text()).toContain("navigator.clipboard.writeText");
  // A browser whose session ended and one that never had a session see the same page.
  expect(bodies.get("stale cookie")).toBe(bodies.get("GET /lanehouse/")!);
  expect(bodies.get("GET /lanehouse/signed-out")).toBe(bodies.get("GET /lanehouse/")!);
});

test("the launch page sends the Content-Security-Policy", async () => {
  const { url } = await start();
  const response = await fetch(await pair(url));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
      "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  );
});

test("launch state is created with owner-only directory and file permissions", async () => {
  const { url } = await start();
  expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
  expect(await readdir(stateDir)).toEqual(expect.arrayContaining(["launch.json", "server-owner.sqlite", "lanehouse.sqlite"]));
  const file = join(stateDir, "launch.json");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await Bun.file(file).json()).url).toBe(url.href);
});

test("a second process uses the next port and leaves the first launch reachable", async () => {
  ports.release();
  ports = await reserveTestPorts(2);
  const { url: first, token: firstToken } = await startChild(join(directory, "first-state"));
  expect((await checkHealth(first, firstToken)).status).toBe(200);
  const { url } = await start();
  expect(Number(url.port)).toBe(Number(first.port) + 1);
  expect(Number(url.port)).toBe(ports.range.portLimit);
  expect((await checkHealth(url)).status).toBe(200);
  expect((await checkHealth(first, firstToken)).status).toBe(200);
}, 35_000);

test("a live launch record prevents a second start in the same state directory", async () => {
  const { url, token } = await startChild(stateDir);
  await expect(start()).rejects.toThrow("already running");
  expect((await checkHealth(url, token)).status).toBe(200);
});

test("a start replaces a launch record left by the current process", async () => {
  await prepareStateDirectory(stateDir);
  const record = await writeLaunchState(stateDir, {
    url: staleLaunchUrl,
    token: "a".repeat(43),
    pid: process.pid,
    version: "0.0.0",
  });

  const { url } = await start();
  expect(launch!.token).not.toBe("a".repeat(43));
  expect(await Bun.file(record).json()).toMatchObject({ url: url.href, pid: process.pid });
  expect((await checkHealth(url)).status).toBe(200);
});

test("a start replaces a launch record whose PID belongs to an unrelated child", async () => {
  child = Bun.spawn(["sleep", "60"]);
  await prepareStateDirectory(stateDir);
  const record = await writeLaunchState(stateDir, {
    url: staleLaunchUrl,
    token: "a".repeat(43),
    pid: child.pid,
    version: "0.0.0",
  });

  const { url } = await start();
  expect(child.exitCode).toBeNull();
  expect(await Bun.file(record).json()).toMatchObject({ url: url.href, pid: process.pid });
  expect((await checkHealth(url)).status).toBe(200);
});

test("a restart replaces the record left by a killed server", async () => {
  const { subprocess, url: previous, token: previousToken } = await startChild(stateDir);
  subprocess.kill("SIGKILL");
  await subprocess.exited;
  expect(await readdir(stateDir)).toEqual(expect.arrayContaining(["launch.json", "server-owner.sqlite", "lanehouse.sqlite"]));

  const { url } = await start();
  expect(await readdir(stateDir)).toEqual(expect.arrayContaining(["launch.json", "server-owner.sqlite", "lanehouse.sqlite"]));
  expect(await Bun.file(join(stateDir, "launch.json")).json()).toMatchObject({
    url: url.href,
    pid: process.pid,
  });
  expect(url.href).toBe(previous.href);
  expect(launch!.token).not.toBe(previousToken);
  expect((await checkHealth(url)).status).toBe(200);
});

test("restarting invalidates the previous pairing URL and health token", async () => {
  const previous = await start();
  const previousPair = await pair(previous.url);
  expect((await fetch(previousPair)).status).toBe(200);
  await launch?.stop();

  const current = await start();
  const oldPath = new URL(previousPair.pathname, current.url);
  expect((await fetch(oldPath)).status).toBe(401);
  expect((await fetch(current.health, {
    headers: { authorization: previous.authorization },
  })).status).toBe(401);
  expect((await fetch(await pair(current.url))).status).toBe(200);
});

test("two concurrent starts in one process publish only one live launch", async () => {
  const options = { stateDir, webRoot: directory, ...ports.range };
  const starts = await Promise.allSettled([startServer(options), startServer(options)]);
  const winners = starts.filter((result) => result.status === "fulfilled");
  try {
    expect(winners).toHaveLength(1);
    expect(starts.filter((result) => result.status === "rejected")
      .map((result) => String(result.reason))).toEqual([expect.stringContaining("already running")]);
    expect(await readLiveLaunchState(stateDir)).toMatchObject({ url: winners[0]!.value.url });
  } finally {
    await Promise.all(winners.map(({ value }) => value.stop()));
  }
});

const CHILD_RESULT_PREFIX = "RESULT ";
const CHILD_READY = "READY";

test("two concurrent processes cannot both acquire the same launch directory", async () => {
  await checkLaunchRace();
});

test("concurrent starters hand the owner lock off from a reader to one server", async () => {
  await checkLaunchRace(true);
});

async function checkLaunchRace(withReader = false) {
  ports.release();
  ports = await reserveTestPorts(2);
  const ownerPath = join(stateDir, "server-owner.sqlite");
  const reader = withReader ? await holdLaunchReader(ownerPath) : undefined;
  const runs = [ports.range.portBase, ports.range.portLimit].map((port) => {
    // Keep port contention separate from launch-directory ownership.
    const options = { stateDir, webRoot: directory, portBase: port, portLimit: port };
    return spawnLaunchRaceChild(`
      import { startServer } from ${JSON.stringify(new URL("../src/server.ts", import.meta.url).href)};
      const resultPrefix = ${JSON.stringify(CHILD_RESULT_PREFIX)};
      console.log(${JSON.stringify(CHILD_READY)});
      await new Response(Bun.stdin.stream()).text();
      try {
        await startServer(${JSON.stringify(options)});
        console.log(resultPrefix + "started");
      } catch (error) {
        console.log(resultPrefix + String(error).replace(/[\\r\\n]+/g, " "));
      }
    `);
  });
  const ready = runs.map((run) => readChildMarker(run.stdout, CHILD_READY));
  if (reader) ready.push(readChildMarker(reader.stdout, CHILD_READY));
  await Promise.all(ready);
  const results = Promise.all(runs.map((run) => readChildMarker(run.stdout, CHILD_RESULT_PREFIX)));
  for (const run of runs) run.stdin.end();
  if (reader) await releaseReaderForWaitingWriter(ownerPath, reader, results);
  const messages = await results;
  expect(messages).toEqual(expect.arrayContaining(["started", expect.stringContaining("already running")]));
  const record = await readLiveLaunchState(stateDir);
  expect(record?.pid).toBe(runs[messages.indexOf("started")]?.pid);
  expect(record && (await checkHealth(new URL(record.url), record.token)).status).toBe(200);
}

async function holdLaunchReader(path: string) {
  await prepareStateDirectory(stateDir);
  await writeFile(path, "", { flag: "wx", mode: 0o600 });
  return spawnLaunchRaceChild(`
    import { Database } from "bun:sqlite";
    const db = new Database(${JSON.stringify(path)}, { readonly: true });
    db.exec("BEGIN; SELECT 1 FROM sqlite_schema");
    console.log(${JSON.stringify(CHILD_READY)});
    await new Response(Bun.stdin.stream()).text();
    db.close();
  `);
}

function spawnLaunchRaceChild(code: string) {
  const run = Bun.spawn([process.execPath, "--no-env-file", "--eval", code], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  launchRaceChildren.push(run);
  return run;
}

async function releaseReaderForWaitingWriter(
  path: string, reader: Bun.Subprocess<"pipe", "pipe", "inherit">, results: Promise<string[]>,
) {
  let finished = false;
  void results.then(() => { finished = true; }, () => { finished = true; });
  // An existing reader gives way once a queued writer stops new readers. A single instant
  // of PENDING is insufficient: a zero-timeout writer can drop it before the handoff.
  using probe = new Database(path, { readonly: true });
  probe.exec("PRAGMA busy_timeout=30");
  while (!finished) {
    try {
      probe.exec("SELECT 1 FROM sqlite_schema");
    } catch (error) {
      if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY") throw error;
      reader.stdin.end();
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function readChildMarker(stdout: ReadableStream<Uint8Array>, prefix: string): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Server child exited before ${prefix.trim()}`);
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop()!;
      const result = lines.find((line) => line.startsWith(prefix));
      if (result !== undefined) return result.slice(prefix.length);
    }
  } finally {
    reader.releaseLock();
  }
}

test("the installed Claude port disables claude.ai MCP for a nonpersisting probe", async () => {
  await writeFile(join(directory, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const fake = new FakeClaude();
  const port = new InstalledClaude(new ClaudeProcesses(directory), {
    // A scratch HOME: the port reads its isolation paths and MCP server names from it, never the real one.
    environment: { PATH: directory, HOME: directory },
    loadSdk: () => ({
      async getSessionInfo() { return undefined; },
      async getSessionMessages() { return []; },
      query: ({ options, prompt }) => fake.query({
        options, prompt, owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited() {},
      }),
    }),
  });
  const query = port.query({
    options: { persistSession: false }, prompt: (async function* () {})(),
    owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited() {},
  });
  try {
    expect(fake.probes[0]?.options.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
  } finally {
    await query.close();
  }
});

test("catalog retry backoff stays capped at 16 seconds after repeated probe deadlines", async () => {
  const clock = new FakeClock(0);
  const fake = new FakeClaude();
  const catalog = new WorkspaceCommandCatalog(fake, clock, () => true);
  const watch = {};
  const request = { cwd: directory, order: 0, refresh: true, eligible: () => true, verify: async () => true };
  try {
    catalog.request(watch, request);
    for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 16_000].entries()) {
      await fake.probe(index);
      clock.advance(25_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(catalog.get(directory)?.state).toBe("failed");

      catalog.request(watch, request);
      clock.advance(delay - 1);
      catalog.pump();
      expect(catalog.active).toBe(0);
      clock.advance(1);
      catalog.pump();
      expect(catalog.active).toBe(1);
    }
  } finally {
    await catalog.close();
  }
});

test("an empty model catalog shows discovery pending when its retry queues", async () => {
  const clock = new FakeClock(0);
  const fake = new FakeClaude();
  const catalog = new WorkspaceCommandCatalog(fake, clock, () => true);
  const watch = {};
  const request = { cwd: directory, order: 0, refresh: true, eligible: () => true, verify: async () => true };
  try {
    catalog.request(watch, request);
    await fake.probe(0);
    clock.advance(25_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(catalog.modelDiscovery(directory)).toBe("unavailable");

    catalog.request({}, { ...request, cwd: join(directory, "other"), order: 1 });
    await fake.probe(1);
    clock.advance(2_000);
    catalog.request(watch, request);
    expect(catalog.modelDiscovery(directory)).toBe("loading");
    expect(fake.probes).toHaveLength(2);
  } finally {
    await catalog.close();
  }
});

test("a model catalog already reported by a probe is dropped if its workspace changes", async () => {
  const fake = new FakeClaude();
  const catalog = new WorkspaceCommandCatalog(fake, new FakeClock(0), () => true);
  const commands = Promise.withResolvers<never>();
  let verified = true;
  fake.onProbe = (query) => {
    Object.assign(query, { supportedModels: async () => [{ value: "opus", displayName: "Opus" }] });
    query.initializationResult = () => commands.promise;
  };
  try {
    catalog.request({}, { cwd: directory, order: 0, eligible: () => true, verify: async () => verified });
    const probe = await fake.probe(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(catalog.models(directory)?.latest).toEqual([{ id: "opus", label: "Opus" }]);
    verified = false;
    probe.emit({ type: "system", subtype: "init", cwd: directory, slash_commands: ["review"] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(catalog.models(directory)).toBeUndefined();
    expect(catalog.modelDiscovery(directory)).toBe("unavailable");
    expect(probe.closed).toBe(true);
  } finally {
    await catalog.close();
  }
});

test("a spent pairing link fetched by the signed-in browser's own late assets or prerender keeps its session", async () => {
  const { url } = await start();
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "app.js"), "void 0");
  const pairing = await pair(url);
  const redeemed = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${pairing.pathname.split("/")[2]}` },
  });
  expect(redeemed.status).toBe(204);
  const cookie = redeemed.headers.get("set-cookie")!.split(";")[0]!;
  const signedIn = async () => {
    const page = await fetch(new URL("/lanehouse/", url), { headers: { cookie } });
    await page.arrayBuffer();
    return page.status;
  };
  expect(await signedIn()).toBe(200);
  // A font or chunk resolved against the old pairing address, and a speculative prerender of it.
  const font = { "sec-fetch-dest": "font", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" };
  await expectPairingHelp(await fetch(new URL("assets/app.js", pairing), { headers: font }), "already used");
  const prerender = {
    accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-purpose": "prefetch;prerender",
  };
  const speculative = await fetch(pairing, { headers: prerender, redirect: "manual" });
  await speculative.arrayBuffer();
  expect(await signedIn()).toBe(200);
  // A real visit to the spent link still revokes the session it created and says the link was used.
  const visit = await fetch(pairing, {
    headers: { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }, redirect: "manual",
  });
  expect(visit.status).toBe(303);
  expect(visit.headers.get("location")).toBe("/pair/?used");
  await expectPairingHelp(await fetch(new URL(visit.headers.get("location")!, url)), "already used");
  expect(await signedIn()).toBe(401);
});

async function pairedBrowser(url: URL) {
  const pairing = await pair(url);
  const code = pairing.pathname.split("/")[2]!;
  const redeemed = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${code}` },
  });
  expect(redeemed.status).toBe(204);
  await redeemed.arrayBuffer();
  const cookie = redeemed.headers.get("set-cookie")!.split(";")[0]!;
  const status = async () => {
    const page = await fetch(new URL("/lanehouse/", url), { headers: { cookie } });
    await page.arrayBuffer();
    return page.status;
  };
  expect(await status()).toBe(200);
  return { pairing, code, cookie, status };
}

test("after passive loads, a spent link request without metadata, or for an iframe or fetch, still revokes", async () => {
  const { url } = await start();
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets", "app.js"), "void 0");
  const passive: Record<string, string>[] = [
    { "sec-fetch-dest": "font", "sec-fetch-mode": "cors" },
    { "sec-fetch-dest": "script", "sec-fetch-mode": "cors" },
    { accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-purpose": "prefetch;prerender" },
  ];
  const revoking: [string, Record<string, string>][] = [
    ["no fetch metadata", {}],
    ["fetch (empty)", { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" }],
    ["iframe", { accept: "text/html", "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }],
  ];
  for (const [name, headers] of revoking) {
    const browser = await pairedBrowser(url);
    for (const load of passive) {
      const reply = await fetch(new URL("assets/app.js", browser.pairing), { headers: load, redirect: "manual" });
      await reply.arrayBuffer();
    }
    expect([name, "after passive loads", await browser.status()]).toEqual([name, "after passive loads", 200]);
    const reply = await fetch(browser.pairing, { headers, redirect: "manual" });
    await reply.arrayBuffer();
    expect([name, await browser.status()]).toEqual([name, 401]);
  }
});

test("a redeem POST with a spent code revokes the paired session and never signs in", async () => {
  const { url } = await start();
  const browser = await pairedBrowser(url);
  const again = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${browser.code}` },
  });
  await expectPairingHelp(again, "already used");
  expect(again.headers.has("set-cookie")).toBe(false);
  expect(again.headers.has(BROWSER_PROOF_HEADER)).toBe(false);
  expect(await browser.status()).toBe(401);
  const third = await fetch(new URL("/lanehouse/session", url), {
    method: "POST", headers: { origin: url.origin, authorization: `Bearer ${browser.code}` },
  });
  expect(third.status).toBe(401);
  expect(third.headers.has("set-cookie")).toBe(false);
  await third.arrayBuffer();
});
