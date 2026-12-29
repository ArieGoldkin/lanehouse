import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { BrowserSessionResponse } from "@lanehouse/contracts";
import {
  BROWSER_APP_PATH, BROWSER_PROOF_HEADER, BROWSER_SESSION_REFRESH_AFTER_HEADER, BROWSER_SESSION_USE_HEADER,
  STARTING_PROJECT_HEADER, SUBPROTOCOL,
} from "../../../packages/contracts/src/index.ts";
import { SIGNED_OUT_STYLE_HASH, signedOutPage, type SignedOutReason } from "./signed-out-page.ts";
import { writePairingRedirect } from "./state.ts";
import {
  BROWSER_SESSION_MAX_AGE_MS, BROWSER_SESSION_RENEWAL_STEP_MS, BROWSER_SESSION_TTL_MS,
  type BrowserSession, type StateStore,
} from "./store.ts";

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LAUNCH_CODE_TTL_MS = 5 * 60_000;
const LAUNCH_CODE_CAP = 64;
const TICKET_TTL_MS = 30_000;
const TICKET_CAP = 64;
const ISSUE_WINDOW_MS = 60_000;
export const RESPONSE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
    "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
};
const UNAUTHORIZED = { "www-authenticate": "Bearer" };
// The signed-out page may use its one inline stylesheet under the existing policy.
const PAIRING_HELP_POLICY = RESPONSE_HEADERS["content-security-policy"]
  .replace("style-src 'self';", `style-src 'self' '${SIGNED_OUT_STYLE_HASH}';`);
type LaunchCode = { expires: number; timer: ReturnType<typeof setTimeout>; redirect?: string } & (
  { state: "pending"; projectRoot?: string } |
  { state: "consumed"; session: string } |
  { state: "reused" }
);
type LaunchSession = { expiresAt: number; token: string; digest: string };

export function message(status: number, body: string, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers: { ...RESPONSE_HEADERS, ...headers } });
}

export class LaunchAuth {
  active = true;
  readonly token = randomBytes(32).toString("base64url");
  readonly launchId = crypto.randomUUID();
  private readonly launchCodes = new Map<string, LaunchCode>();
  private readonly sessions = new Map<string, LaunchSession>();
  private readonly bearerSessions = new Map<string, string>();
  private readonly tickets = new Map<string, { token: string; origin: string; expires: number; session?: string }>();
  private issued: number[] = [];

  constructor(
    private readonly store: StateStore, private readonly stateDir: string,
    private readonly closeSessionSockets: (session: string) => void = () => {},
    private readonly pathFallback = false,
    private readonly browserSessionNow = Date.now,
    private readonly preview = true,
  ) {}

  close() {
    this.active = false;
    for (const [key, grant] of this.launchCodes) this.cleanupCode(key, grant);
    this.launchCodes.clear();
    this.sessions.clear();
    this.bearerSessions.clear();
    this.tickets.clear();
    this.issued = [];
  }

  checkBoundary(request: Request, host: string, surface: "http" | "websocket" | "ticket"): Response | undefined {
    if (request.headers.get("host") !== host) {
      this.store.audit(surface, "deny", "HOST");
      return message(403, "Forbidden");
    }
    const origin = request.headers.get("origin");
    if ((origin !== null || surface === "ticket") && origin !== `http://${host}`) {
      this.store.audit(surface, "deny", "ORIGIN");
      return message(403, "Forbidden");
    }
  }

  authorizeHttp(request: Request) {
    if (this.bearerPrincipal(request)) return;
    this.store.audit("http", "deny", "TOKEN");
    return message(401, "Unauthorized", UNAUTHORIZED);
  }

  isLauncher(request: Request) { return this.bearerPrincipal(request) === "cli"; }

  hasSession(session: string): boolean {
    const known = this.sessions.get(session);
    return known !== undefined && known.expiresAt > this.browserSessionNow();
  }

  authorizeApp(request: Request, port: number) {
    if (this.cookieSession(request, port, this.browserSessionNow())) return;
    return this.signedOutResponse();
  }

  signedOutResponse() {
    return pairingHelp("signed-out", this.preview);
  }

  authorizePairing(code: string | undefined, request: Request, usedNotice = false) {
    if (code === undefined && usedNotice) return pairingHelp("used", this.preview);
    const key = ticketKey(code ?? "");
    const grant = this.findCode(key);
    if (grant?.state !== "pending") return this.rejectLaunchCode(key, grant, !passiveLoad(request));
  }

  authorizeLaunchCode(request: Request): Response | undefined {
    if (this.bearerPrincipal(request) !== "cli") {
      this.store.audit("http", "deny", "TOKEN");
      return message(401, "Unauthorized", UNAUTHORIZED);
    }
    if (request.method !== "POST") return message(405, "Method not allowed", { allow: "POST" });
  }

  issueLaunchCode(request: Request, origin: string, print = false, projectRoot?: string) {
    const denied = this.authorizeLaunchCode(request);
    if (denied) return denied;
    if (!this.active) return message(503, "Server stopped");
    const now = performance.now();
    let pending = 0;
    for (const [key, grant] of this.launchCodes) {
      if (grant.expires <= now) this.discardCode(key, grant);
      else if (grant.state === "pending") pending++;
    }
    if (pending >= LAUNCH_CODE_CAP) {
      return message(429, "Try again later", { "retry-after": "30" });
    }
    const code = randomBytes(32).toString("base64url");
    const key = ticketKey(code);
    const redirect = print ? undefined : writePairingRedirect(this.stateDir, `${origin}/pair/${code}/`);
    const timer = setTimeout(() => {
      const grant = this.launchCodes.get(key);
      if (grant) this.cleanupCode(key, grant);
    }, LAUNCH_CODE_TTL_MS).unref();
    this.launchCodes.set(key, { expires: now + LAUNCH_CODE_TTL_MS, timer, state: "pending", redirect, projectRoot });
    this.store.audit("http", "allow", "LAUNCH_CODE_ISSUED");
    return Response.json({ code, redirect }, { headers: RESPONSE_HEADERS });
  }

  exchangeSession(request: Request, origin: string, port: number) {
    if (request.headers.get("origin") !== origin) {
      this.store.audit("http", "deny", "ORIGIN");
      return message(403, "Forbidden");
    }
    if (request.method !== "POST") return message(405, "Method not allowed", { allow: "POST" });
    const now = this.browserSessionNow();
    const proof = request.headers.get(BROWSER_PROOF_HEADER);
    const cookieSession = this.cookieSession(request, port, now);
    const remembered = cookieSession && proof && TOKEN_PATTERN.test(proof) &&
      sameDigest(ticketKey(proof), cookieSession.proofDigest)
      ? cookieSession
      : null;
    if (request.headers.has("authorization")) return this.redeemLaunchCode(request, port, remembered);
    if (!remembered) return this.rejectSessionExchange();
    const use = request.headers.get(BROWSER_SESSION_USE_HEADER);
    const refresh = use === "open" || use === "activity";
    const active = refresh ? this.store.renewBrowserSession(remembered, now) : remembered;
    if (!active) return this.rejectSessionExchange();
    const headers = new Headers(RESPONSE_HEADERS);
    headers.set(BROWSER_SESSION_REFRESH_AFTER_HEADER, String(refreshAfter(active, now)));
    const remaining = active.expiresAt - now;
    if (refresh && remaining <= BROWSER_SESSION_TTL_MS) {
      appendSessionCookie(headers, port, remembered.value, Math.ceil(remaining / 1000));
    }
    if (use !== "activity") this.store.audit("http", "allow", "BROWSER_SESSION_EXCHANGED");
    const session: BrowserSessionResponse = { token: this.sessionBearer(active, now) };
    if (this.pathFallback) session.pathFallback = true;
    return Response.json(session, { headers });
  }

  private rejectSessionExchange() {
    this.store.audit("http", "deny", "BROWSER_SESSION");
    return message(401, "Unauthorized", UNAUTHORIZED);
  }

  signOut(request: Request, origin: string, port: number) {
    if (request.headers.get("origin") !== origin) {
      this.store.audit("http", "deny", "ORIGIN");
      return message(403, "Forbidden");
    }
    if (request.method !== "POST") return message(405, "Method not allowed", { allow: "POST" });
    const session = this.bearerPrincipal(request);
    if (!session || session === "cli") {
      this.store.audit("http", "deny", "TOKEN");
      return message(401, "Unauthorized", UNAUTHORIZED);
    }
    const reply = cookieResponse(port, "", 0);
    this.revokeBrowserSession(session, true);
    return reply;
  }

  private cookieSession(request: Request, port: number, now: number) {
    const name = `lanehouse_${port}=`;
    const cookies = request.headers.get("cookie")?.split(";").map((cookie) => cookie.trim());
    const matches = cookies?.filter((cookie) => cookie.startsWith(name));
    if (matches?.length !== 1) return null;
    const value = matches[0]!.slice(name.length);
    if (!TOKEN_PATTERN.test(value)) return null;
    const session = this.store.browserSession(ticketKey(value), now);
    return session && { ...session, value };
  }

  private sessionBearer(session: BrowserSession, now: number) {
    for (const [id, active] of this.sessions) {
      if (active.expiresAt <= now) this.invalidateSession(id);
    }
    const existing = this.sessions.get(session.id);
    if (existing) {
      existing.expiresAt = session.expiresAt;
      return existing.token;
    }
    const token = randomBytes(32).toString("base64url");
    const digest = ticketKey(token);
    this.sessions.set(session.id, { expiresAt: session.expiresAt, token, digest });
    this.bearerSessions.set(digest, session.id);
    return token;
  }

  private redeemLaunchCode(request: Request, port: number, remembered: BrowserSession | null) {
    const key = ticketKey(bearerCredential(request) ?? "");
    const grant = this.findCode(key);
    if (grant?.state !== "pending") return this.rejectLaunchCode(key, grant);
    const { projectRoot, ...spent } = grant;
    const headers = new Headers(RESPONSE_HEADERS);
    if (projectRoot) headers.set(STARTING_PROJECT_HEADER, encodeURIComponent(projectRoot));
    if (remembered) {
      const reply = new Response(null, { status: 204, headers });
      this.store.audit("http", "allow", "BROWSER_SESSION_REUSED");
      this.spendCode(key, { ...spent, state: "reused" });
      return reply;
    }
    const value = randomBytes(32).toString("base64url");
    const proof = randomBytes(32).toString("base64url");
    const reply = cookieResponse(port, value, BROWSER_SESSION_TTL_MS / 1000, proof, headers);
    const issuedAt = this.browserSessionNow();
    const session = { id: crypto.randomUUID(), issuedAt, expiresAt: issuedAt + BROWSER_SESSION_TTL_MS };
    this.store.createBrowserSession(ticketKey(value), ticketKey(proof), session);
    this.spendCode(key, { ...spent, state: "consumed", session: session.id });
    return reply;
  }

  private spendCode(key: string, grant: LaunchCode) {
    this.launchCodes.set(key, grant);
    if (!grant.redirect) return;
    try {
      this.removeRedirect(grant.redirect);
      delete grant.redirect;
    } catch {
      console.warn("Could not remove a used pairing redirect.");
    }
  }

  private findCode(key: string) {
    const grant = this.launchCodes.get(key);
    if (grant && grant.expires > performance.now()) return grant;
    if (grant) this.discardCode(key, grant);
  }

  private rejectLaunchCode(key: string, grant?: LaunchCode, revoke = true) {
    if (!grant) {
      this.store.audit("http", "deny", "LAUNCH_CODE");
      return pairingHelp("unavailable", this.preview);
    }
    // A passive load leaves the code consumed, so a later real visit still revokes the session it created.
    if (grant.state === "consumed" && revoke) {
      this.revokeBrowserSession(grant.session);
      this.store.audit("http", "deny", "LAUNCH_CODE_REUSED");
      this.spendCode(key, { ...grant, state: "reused" });
    }
    return pairingHelp("used", this.preview);
  }

  private revokeBrowserSession(session: string, signOut = false) {
    this.store.revokeBrowserSession(session, signOut);
    this.invalidateSession(session);
  }

  private invalidateSession(session: string) {
    const known = this.sessions.get(session);
    if (!known) return;
    this.sessions.delete(session);
    this.bearerSessions.delete(known.digest);
    for (const [ticket, issued] of this.tickets) {
      if (issued.session === session) this.tickets.delete(ticket);
    }
    this.closeSessionSockets(session);
  }

  private discardCode(key: string, grant: LaunchCode) {
    if (grant.redirect) this.removeRedirect(grant.redirect);
    clearTimeout(grant.timer);
    this.launchCodes.delete(key);
  }

  private cleanupCode(key: string, grant: LaunchCode) {
    try {
      this.discardCode(key, grant);
    } catch {
      console.warn("Could not remove an expired pairing redirect.");
    }
  }

  private removeRedirect(name: string) {
    rmSync(join(this.stateDir, name), { force: true });
  }

  issueTicket(request: Request, origin: string) {
    const principal = this.bearerPrincipal(request);
    if (!principal) {
      this.store.audit("ticket", "deny", "TOKEN");
      return message(401, "Unauthorized", UNAUTHORIZED);
    }
    if (request.method !== "POST") return message(405, "Method not allowed", { allow: "POST" });

    const now = performance.now();
    this.issued = this.issued.filter((at) => at > now - ISSUE_WINDOW_MS);
    for (const [key, ticket] of this.tickets) {
      if (ticket.expires <= now) this.tickets.delete(key);
    }
    if (this.tickets.size >= TICKET_CAP || this.issued.length >= TICKET_CAP) {
      this.store.audit("ticket", "deny", "RATE");
      return message(429, "Try again later", { "retry-after": "30" });
    }
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticketKey(ticket), {
      token: ticket, origin, expires: now + TICKET_TTL_MS, session: principal === "cli" ? undefined : principal,
    });
    this.issued.push(now);
    this.store.audit("ticket", "allow", "ISSUED");
    return Response.json({ ticket }, { headers: RESPONSE_HEADERS });
  }

  upgrade(request: Request, url: URL, hasCapacity: boolean, upgrade: (session?: string) => boolean, browserOnly = false): Response | undefined {
    const origin = request.headers.get("origin");
    const ticket = url.searchParams.get("ticket");
    const credential = origin ? this.findTicket(ticket, origin) :
      (ticket === null && this.bearerPrincipal(request) === "cli" ? "bearer" : undefined);
    if (!credential) {
      this.store.audit("websocket", "deny", "TOKEN");
      return message(401, "Unauthorized", UNAUTHORIZED);
    }
    if (request.method !== "GET") return message(405, "Method not allowed", { allow: "GET" });
    const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map((value) => value.trim());
    if (!protocols?.includes(SUBPROTOCOL)) {
      this.store.audit("websocket", "deny", "VERSION");
      return message(426, "Unsupported WebSocket version", { "sec-websocket-protocol": SUBPROTOCOL });
    }
    if (!hasCapacity) {
      this.store.audit("websocket", "deny", "CAPACITY");
      return message(503, "Try again later", { "retry-after": "1" });
    }
    const session = credential === "bearer" ? undefined : this.tickets.get(credential)?.session;
    if (browserOnly && !session) {
      this.store.audit("websocket", "deny", "TOKEN");
      return message(401, "Unauthorized", UNAUTHORIZED);
    }
    if (credential !== "bearer") this.tickets.delete(credential);
    const accepted = upgrade(session);
    this.store.audit("websocket", accepted ? "allow" : "deny", accepted ? "UPGRADED" : "UPGRADE");
    if (!accepted) return message(400, "Invalid WebSocket upgrade");
  }

  private findTicket(candidate: string | null, origin: string): string | undefined {
    if (!candidate || !TOKEN_PATTERN.test(candidate)) return undefined;
    const key = ticketKey(candidate);
    const known = this.tickets.get(key);
    const match = sameToken(candidate, known?.token ?? this.token);
    if (known && match && known.expires > performance.now() && known.origin === origin &&
        (known.session === undefined || this.hasSession(known.session))) return key;
  }

  private bearerPrincipal(request: Request): string | undefined {
    const token = bearerCredential(request);
    if (token === undefined) return;
    if (sameToken(token, this.token)) return "cli";
    const session = this.bearerSessions.get(ticketKey(token));
    if (session !== undefined && this.hasSession(session)) return session;
  }
}

function refreshAfter(session: BrowserSession, now: number) {
  const nextExpiry = session.expiresAt + BROWSER_SESSION_RENEWAL_STEP_MS;
  const renewAt = nextExpiry > session.issuedAt + BROWSER_SESSION_MAX_AGE_MS
    ? session.expiresAt
    : nextExpiry - BROWSER_SESSION_TTL_MS;
  return Math.max(0, renewAt - now);
}

function appendSessionCookie(headers: Headers, port: number, value: string, age: number) {
  const attributes = [`lanehouse_${port}=${value}`, `Max-Age=${age}`, `Path=${BROWSER_APP_PATH}`, "HttpOnly", "SameSite=Lax"];
  headers.append("set-cookie", attributes.join("; "));
}

function cookieResponse(port: number, value: string, age: number, proof?: string, headers = new Headers(RESPONSE_HEADERS)) {
  appendSessionCookie(headers, port, value, age);
  if (proof) headers.set(BROWSER_PROOF_HEADER, proof);
  return new Response(null, { status: 204, headers });
}

function pairingHelp(reason: SignedOutReason, preview: boolean) {
  return message(401, signedOutPage(reason, preview), {
    ...UNAUTHORIZED, "content-type": "text/html; charset=utf-8",
    "x-lanehouse-pairing": reason === "signed-out" ? "unavailable" : reason,
    "content-security-policy": PAIRING_HELP_POLICY,
  });
}

// Late subresources and speculative loads of a spent pairing address come from the browser that paired,
// and the pairing path never sees its cookie. Only a visit, or a request that does not say what it is, revokes.
function passiveLoad(request: Request) {
  const purpose = `${request.headers.get("sec-purpose") ?? ""} ${request.headers.get("purpose") ?? ""}`;
  if (/prefetch|prerender/i.test(purpose)) return true;
  const destination = request.headers.get("sec-fetch-dest");
  return destination !== null && !["document", "iframe", "frame", "empty"].includes(destination);
}

function bearerCredential(request: Request): string | undefined {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
}

function ticketKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameDigest(provided: string, expected: string): boolean {
  return provided.length === expected.length && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

function sameToken(provided: string, expected: string): boolean {
  return TOKEN_PATTERN.test(provided) && timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
