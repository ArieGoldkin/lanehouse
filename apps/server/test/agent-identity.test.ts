import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Database } from "bun:sqlite";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { PROTOCOL_VERSION } from "../../../packages/contracts/src/index.ts";
import { AGENT_PROTOCOL_HEADER } from "../src/lanes/api.ts";
import { writeShim } from "../src/lanes/shim.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock, FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, WireClient } from "./wire-client.ts";

let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-identity-")));
  root = await mkdtemp(join(dir, "project-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  await start();
});

afterEach(async () => {
  await launch?.stop();
  ports?.release();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start() {
  launch = await startServer({
    stateDir: dir, webRoot: dir, holder: new FakeHolder(), ...ports.range,
    commands: { claude: fake, chatClock: new FakeClock(), workspaceAllowed: () => true },
  });
}

async function wire<T>(work: (peer: WireClient, launchId: string) => Promise<T>) {
  const peer = new WireClient(launch, true, 4000);
  try {
    const welcome = await peer.open();
    await peer.snapshot();
    return await work(peer, welcome.serverLaunchId);
  } finally {
    peer.socket.close();
  }
}

async function openChat() {
  return wire(async (peer) => {
    const ack = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title: "Chat" }));
    expect(ack.status).toBe("applied");
    return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  });
}

// One message, so the runtime starts the chat's Claude process through the port.
async function firstQuery(chat: { agentId: string; sessionId: string }) {
  const before = fake.queries.length;
  await wire(async (peer, launchId) => {
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", ...chat, watchId });
    const ready = await peer.find((frame): frame is Extract<typeof frame, { type: "chat.view" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && frame.state !== "loading");
    const ack = await peer.command({ ...command("chat.send", { ...chat, generation: ready.generation, text: "hi", effort: "default" }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
  return fake.liveQuery(before);
}

function digests() {
  const db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  try {
    return db.query<{ agentId: string; digest: string }, []>("SELECT agent_id AS agentId, token_digest AS digest FROM agent_identities").all();
  } finally {
    db.close();
  }
}

test("a chat's process gets its own token file and the lanehouse folder; the store keeps only the digest", async () => {
  const chat = await openChat();
  const query = await firstQuery(chat);
  const env = query.options.env!;
  const tokenFile = env.LANEHOUSE_AGENT_TOKEN_FILE!;
  expect(tokenFile).toBe(join(dir, "agents", `${chat.agentId}.token`));
  expect(env.LANEHOUSE_BIN).toBe(join(dir, "bin"));
  expect((await stat(tokenFile)).mode & 0o7777).toBe(0o600);
  expect((await stat(join(dir, "agents"))).mode & 0o7777).toBe(0o700);
  const token = await readFile(tokenFile, "utf8");
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  const rows = digests();
  expect(rows).toEqual([{ agentId: chat.agentId, digest: createHash("sha256").update(token).digest("hex") }]);
  expect(JSON.stringify(rows)).not.toContain(token);
});

// The agent API as the CLI calls it, with `token` as the bearer.
async function role(token: string) {
  return fetch(new URL("/api/agent/v1", launch.url), { method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
      [AGENT_PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }, body: JSON.stringify({ verb: "role" }) });
}

test("each launch writes a fresh token to the same file and refuses the old one; closing the chat removes it", async () => {
  const chat = await openChat();
  const query = await firstQuery(chat);
  const tokenFile = query.options.env!.LANEHOUSE_AGENT_TOKEN_FILE!;
  const token = await readFile(tokenFile, "utf8");
  expect((await role(token)).status).toBe(200);
  await launch.stop();
  await start();
  // The chat's process (still running, or started again) reads the same file on each call and finds the new token.
  const fresh = await readFile(tokenFile, "utf8");
  expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(fresh).not.toBe(token);
  expect((await stat(tokenFile)).mode & 0o7777).toBe(0o600);
  expect(digests()).toEqual([{ agentId: chat.agentId, digest: createHash("sha256").update(fresh).digest("hex") }]);
  expect((await role(token)).status).toBe(401);
  expect((await role(fresh)).status).toBe(200);
  query.close();

  await wire(async (peer) => {
    expect((await peer.command(command("session.close", { sessionId: chat.sessionId }))).status).toBe("applied");
  });
  for (let i = 0; i < 50 && digests().length; i++) await Bun.sleep(10);
  expect(digests()).toEqual([]);
  expect(await stat(tokenFile).catch(() => undefined)).toBeUndefined();
});

test("a token file or folder that lost its private modes is written again, at 0600 in a 0700 folder", async () => {
  const chat = await openChat();
  const query = await firstQuery(chat);
  const tokenFile = query.options.env!.LANEHOUSE_AGENT_TOKEN_FILE!;
  const token = await readFile(tokenFile, "utf8");
  query.close();
  await chmod(tokenFile, 0o644);
  await chmod(join(dir, "agents"), 0o755);
  // The chat's next process start, in the same launch, gets its token file again.
  const next = await firstQuery(chat);
  expect(next.options.env!.LANEHOUSE_AGENT_TOKEN_FILE).toBe(tokenFile);
  expect((await stat(tokenFile)).mode & 0o7777).toBe(0o600);
  expect((await stat(join(dir, "agents"))).mode & 0o7777).toBe(0o700);
  const rewritten = await readFile(tokenFile, "utf8");
  expect(rewritten).not.toBe(token);
  expect((await role(token)).status).toBe(401);
  expect((await role(rewritten)).status).toBe(200);
});

test("a chat's next process start in the same launch keeps its token", async () => {
  const chat = await openChat();
  const query = await firstQuery(chat);
  const tokenFile = query.options.env!.LANEHOUSE_AGENT_TOKEN_FILE!;
  const token = await readFile(tokenFile, "utf8");
  query.close();
  await firstQuery(chat);
  expect(await readFile(tokenFile, "utf8")).toBe(token);
});

test("the shim runs this checkout's CLI with the server's Bun, and is private", async () => {
  const path = writeShim(join(dir, "shim-bin"), "/opt/bun's/bun", "/src/bin.ts");
  expect((await stat(path)).mode & 0o7777).toBe(0o700);
  expect(await readFile(path, "utf8")).toBe(
    `#!/bin/sh\nexec '/opt/bun'\\''s/bun' --no-env-file --config=/dev/null --tsconfig-override=/dev/null '/src/bin.ts' "$@"\n`,
  );
  const started = writeShim(join(dir, "bin"));
  expect(await readFile(started, "utf8")).toContain(`exec '${process.execPath}' --no-env-file `);
});

test("the Claude port puts the lanehouse folder first on PATH and passes the token file, nothing else", async () => {
  const bin = join(dir, "claude-bin");
  await Bun.write(join(bin, "claude"), "#!/bin/sh\nexit 99\n");
  await Bun.$`chmod 700 ${join(bin, "claude")}`;
  let seen: Options | undefined;
  let child: FakeQuery | undefined;
  const installed = new InstalledClaude(new ClaudeProcesses(dir), {
    loginShellPath: `${bin}:/usr/bin`, environment: { HOME: dir, PATH: bin, LANEHOUSE_PRIVATE: "private" },
    serverUrl: () => launch.url,
    loadSdk: () => ({
      query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
        seen = options;
        return child = new FakeQuery(prompt, options, () => {});
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    }),
  });
  const query = installed.query({
    prompt: (async function* () {})(),
    options: { cwd: dir, env: { LANEHOUSE_BIN: "/state/bin", LANEHOUSE_AGENT_TOKEN_FILE: "/state/agents/a.token", OTHER: "x" },
      settingSources: ["user", "project", "local"], permissionMode: "acceptEdits", effort: "medium", settings: {} },
    owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited: () => {},
  });
  await query.applyFlagSettings({ effortLevel: "medium", maxEffortLevel: "medium" });
  await query.close();
  expect(seen!.env).toEqual({ HOME: dir, PATH: `/state/bin:${bin}:/usr/bin`, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    CTK_CONTRACT: "off", LANEHOUSE_AGENT_TOKEN_FILE: "/state/agents/a.token", LANEHOUSE_URL: launch.url });
  expect(seen).toMatchObject({ settingSources: ["user", "project", "local"], permissionMode: "acceptEdits" });
  expect(seen!.settings).not.toHaveProperty("maxEffortLevel");
  expect(child!.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  expect(seen!.disallowedTools).toBeUndefined();
});

test("the installed Claude SDK enables bypass on the process at launch only when requested", async () => {
  const processes = new ClaudeProcesses(dir);
  let argv: readonly string[] = [];
  const spawn = spyOn(processes, "spawn").mockImplementation((config) => {
    argv = config.args;
    throw new Error("Launch captured");
  });
  try {
    const executable = join(dir, "claude");
    await Bun.write(executable, "#!/bin/sh\nexit 99\n");
    await chmod(executable, 0o700);
    const installed = new InstalledClaude(processes, { environment: { HOME: dir, PATH: dir } });
    for (const useBypass of [false, true]) {
      expect(() => installed.query({
        prompt: (async function* () {})(),
        options: { cwd: dir, permissionMode: "default", ...(useBypass && { allowDangerouslySkipPermissions: true }) },
        owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() },
        exited() {},
      })).toThrow("Launch captured");
      expect(argv.includes("--allow-dangerously-skip-permissions")).toBe(useBypass);
      expect(argv.includes("--safe-mode")).toBe(false);
    }
    expect(() => installed.query({
      prompt: (async function* () {})(),
      options: { cwd: dir, permissionMode: "default", persistSession: false, tools: [] },
      owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() },
      exited() {},
    })).toThrow("Launch captured");
    expect(argv).toContain("--safe-mode");
    expect(argv).not.toContain("--strict-mcp-config");
    const userCatalog = {
      prompt: (async function* () {})(),
      options: { cwd: dir, permissionMode: "default" as const, persistSession: false, tools: [],
        settingSources: ["user"] as const, settings: { disableAllHooks: true } },
      owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() },
      exited() {},
      userCommandDiscovery: true as const,
    };
    expect(() => installed.query({ ...userCatalog, options: { ...userCatalog.options, settingSources: ["user"] } }))
      .toThrow("Launch captured");
    expect(argv).not.toContain("--safe-mode");
    expect(argv).not.toContain("--strict-mcp-config");
    const settings = argv[argv.indexOf("--settings") + 1]!;
    expect(JSON.parse(settings)).toMatchObject({ disableAllHooks: true });
    expect(argv).toContain("--setting-sources=user");
  } finally {
    spawn.mockRestore();
  }
});
