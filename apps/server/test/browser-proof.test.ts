import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH, BROWSER_SESSION_USE_HEADER } from "@lanehouse/contracts";
import { LaunchAuth } from "../src/auth.ts";
import { StateStore } from "../src/store.ts";

const port = 47280;
const origin = `http://127.0.0.1:${port}`;
const randomHalf = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const browser = { cookie: randomHalf(), proof: randomHalf() };
const otherBrowser = { cookie: randomHalf(), proof: randomHalf() };

const wrongProofs: [string, string][] = [
  ["another browser's proof", otherBrowser.proof],
  ["a random proof", randomHalf()],
  ["its own cookie value as proof", browser.cookie],
];

test.each(wrongProofs)("rejects a remembered browser with %s", async (_scenario, proof) => {
  const directory = await mkdtemp(join(tmpdir(), "lh-browser-proof-"));
  const store = new StateStore(directory);
  const auth = new LaunchAuth(store, directory);
  try {
    const issuedAt = Date.now();
    for (const session of [browser, otherBrowser]) {
      store.createBrowserSession(digest(session.cookie), digest(session.proof), {
        id: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 60_000,
      });
    }
    const request = new Request(origin + BROWSER_SESSION_PATH, {
      method: "POST",
      headers: { origin, cookie: `lanehouse_${port}=${browser.cookie}`, [BROWSER_PROOF_HEADER]: proof },
    });
    const denied = auth.exchangeSession(request, origin, port);
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe("Unauthorized");
    expect(denied.headers.has("set-cookie")).toBe(false);
    expect(denied.headers.has(BROWSER_PROOF_HEADER)).toBe(false);
  } finally {
    auth.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a backward wall change can leave a live session without reissuing its cookie", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lh-browser-proof-"));
  const store = new StateStore(directory);
  const issuedAt = Date.UTC(2026, 11, 2);
  const day = 86_400_000;
  let now = issuedAt;
  const auth = new LaunchAuth(store, directory, undefined, false, () => now);
  try {
    const cookie = randomHalf();
    const proof = randomHalf();
    store.createBrowserSession(digest(cookie), digest(proof), {
      id: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + 30 * day,
    });
    const request = new Request(origin + BROWSER_SESSION_PATH, {
      method: "POST",
      headers: {
        origin, cookie: `lanehouse_${port}=${cookie}`,
        [BROWSER_PROOF_HEADER]: proof, [BROWSER_SESSION_USE_HEADER]: "activity",
      },
    });
    now -= day;
    const exchange = auth.exchangeSession(request, origin, port);
    expect(exchange.status).toBe(200);
    expect(exchange.headers.has("set-cookie")).toBe(false);
  } finally {
    auth.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
