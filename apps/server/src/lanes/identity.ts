import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ClaudePort } from "../agents/claude/port.ts";
import { privateUmask } from "../owner.ts";
import type { StateStore } from "../store.ts";

export const TOKEN_FILE_ENV = "LANEHOUSE_AGENT_TOKEN_FILE";
// The folder with the `lanehouse` shim; the Claude port puts it first on the chat's PATH.
export const BIN_ENV = "LANEHOUSE_BIN";
// The server's loopback address, for a chat that cannot read launch.json.
export const SERVER_URL_ENV = "LANEHOUSE_URL";

// The LANEHOUSE_URL part of a chat's env, Claude or Codex: only an http address on this machine's loopback, so the
// token goes nowhere else.
export function serverUrlEnvironment(value: string | undefined): Record<string, string> {
  const url = value === undefined ? undefined : URL.parse(value);
  const loopback = url?.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
  return loopback ? { [SERVER_URL_ENV]: value! } : {};
}
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const ID = /^[0-9a-f-]{36}$/u;

export function tokenDigest(token: string) { return createHash("sha256").update(token).digest("hex"); }

// Every Lanehouse agent gets an identity: a random token in a 0600 file only it is pointed at. The store keeps only
// the digest. The server checks the caller's role on each call; the identity says only who is calling.
export class AgentIdentities {
  readonly directory: string;
  readonly binDirectory: string;

  constructor(private readonly store: StateStore, stateDir: string) {
    this.directory = join(stateDir, "agents");
    this.binDirectory = join(stateDir, "bin");
  }

  tokenFile(agentId: string, fullAccess = false) {
    if (!ID.test(agentId)) throw new Error("Invalid agent id");
    return join(this.directory, `${agentId}${fullAccess ? ".full" : ""}.token`);
  }

  private currentFile(agentId: string) {
    const agent = this.store.get("agent", agentId);
    return this.tokenFile(agentId, !!agent && this.store.get("session", agent.sessionId)?.chatSettings?.mode === "bypass");
  }

  revoke(agentId: string) {
    this.store.lanes.dropIdentity(agentId);
    for (const fullAccess of [false, true]) {
      try { rmSync(this.tokenFile(agentId, fullAccess), { force: true }); }
      catch { /* The digest is gone, so a stale file grants nothing. */ }
    }
  }

  // The token file for this agent, written on its first process start. A later process start in the same launch
  // reuses it only while its digest matches and the file and folder are still private (0600 in 0700).
  ensureToken(agentId: string): string {
    const path = this.currentFile(agentId);
    const saved = this.store.lanes.identityDigest(agentId);
    const current = saved && this.private(path) && this.readToken(path);
    if (current && tokenDigest(current) === saved) return path;
    return this.writeToken(agentId);
  }

  // Each launch gives every open chat a fresh token in the same file (AGENTS.md: a per-launch token on every
  // request), so a token from an earlier launch is refused. A running agent keeps working: the CLI reads the file
  // on each call. An identity whose new token cannot be written is dropped, so its old token is refused too.
  rotate() {
    for (const agentId of this.store.lanes.openIdentities()) {
      try {
        this.writeToken(agentId);
      } catch (error) {
        console.warn(`Lanehouse could not renew chat ${agentId}'s identity: ${error instanceof Error ? error.message : String(error)}`);
        this.revoke(agentId);
      }
    }
  }

  private writeToken(agentId: string): string {
    const path = this.currentFile(agentId);
    const token = randomBytes(32).toString("base64url");
    privateUmask(() => {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      chmodSync(this.directory, 0o700);
      const temporary = join(this.directory, `.${crypto.randomUUID()}.tmp`);
      const file = openSync(temporary, "wx", 0o600);
      try {
        writeSync(file, token);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, path);
    });
    // Not an entity row: a plain write, safe inside or outside a metadata transaction.
    this.store.lanes.saveIdentity(agentId, tokenDigest(token));
    return path;
  }

  // The agent a bearer token belongs to, while its session is open.
  agentFor(token: string): string | undefined {
    if (!TOKEN.test(token)) return;
    return this.store.lanes.identityAgent(tokenDigest(token));
  }

  // The env a chat's process gets: where its token is, and where the `lanehouse` command is. A query with no agent
  // row (a model or command catalog probe) gets nothing.
  environment(agentId: string): Record<string, string> {
    if (!ID.test(agentId) || !this.store.get("agent", agentId)) return {};
    return { [TOKEN_FILE_ENV]: this.ensureToken(agentId), [BIN_ENV]: this.binDirectory };
  }

  // Drops the identity of every agent whose session has closed.
  sweep() {
    for (const agentId of this.store.lanes.closedIdentities()) {
      this.revoke(agentId);
    }
  }

  private private(path: string) {
    try {
      const file = lstatSync(path);
      return file.isFile() && (file.mode & 0o777) === 0o600 && (lstatSync(this.directory).mode & 0o777) === 0o700;
    } catch {
      return false;
    }
  }

  private readToken(path: string) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  }
}

// The Claude port as the chat runtime sees it, with each query given its agent's identity env.
export function withAgentIdentity(port: ClaudePort, identities: AgentIdentities): ClaudePort {
  return {
    available: () => port.available(),
    query: (input) => port.query({ ...input, options: { ...input.options,
      env: { ...input.options.env, ...safeEnvironment(identities, input.owner.agentId) } } }),
    auth: (cwd) => port.auth(cwd),
    ...(port.startRefusal && { startRefusal: (cwd: string) => port.startRefusal!(cwd) }),
    ...(port.plansDir && { plansDir: () => port.plansDir!() }),
    terminalResume: (id) => port.terminalResume(id),
    settingsSetCompactWindow: (cwd, model) => port.settingsSetCompactWindow(cwd, model),
    history: port.history,
  };
}

// A token that cannot be written must not stop the chat: it starts without an identity, and its lane calls say so.
function safeEnvironment(identities: AgentIdentities, agentId: string) {
  try {
    return identities.environment(agentId);
  } catch (error) {
    console.warn(`Lanehouse could not give chat ${agentId} its identity: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}
