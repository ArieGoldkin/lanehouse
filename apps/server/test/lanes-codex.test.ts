import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { HolderFault } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { LaneState } from "../src/lanes/lane-state.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// Codex lanes. The fake holder runs nothing; a test plays Codex by writing its output and calling notify.
let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-codex-");
});

afterEach(async () => {
  await world.tearDown();
});

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function leadChat() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

async function startCodex(lead: Chat, ...args: string[]) {
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--here", ...args);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started \(build, codex\)/u.exec(started.out)![1]!;
  const spec = world.holder.spawnSpecs.at(-1)!;
  const lane = await world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
    if (agent?.entity !== "agent") throw new Error(`No lane ${id}`);
    return { agentId: agent.value.id, sessionId: agent.value.sessionId };
  });
  return { id, lane, spec, started };
}

test("lane read finds the reporting Codex message after a restart", async () => {
  const lead = await leadChat();
  const { id } = await startCodex(lead, "--message", "Run the work");
  expect((await lanehouse(lead, "lane", "wait", id)).out).toContain("STATUS: DONE ok");
  const live = await lanehouse(lead, "lane", "read", id);
  expect(live.out).toMatch(/\nreply:\n[\s\S]*STATUS: DONE ok/u);
  await world.launch.stop();
  await world.start();
  const cold = await lanehouse(lead, "lane", "read", id);
  expect(cold.code).toBe(EXIT.ok);
  expect(cold.out).toContain("status: STATUS: DONE ok\n");
  expect(cold.out.split("\nreply:\n")[1]).toBe(live.out.split("\nreply:\n")[1]);
});

test("a legacy Codex lane restores its saved thread only after the terminal stops", async () => {
  const lead = await leadChat();
  const { id, lane } = await startCodex(lead, "--message", "Previous turn");
  expect(await settled(() => agentStatus(lane), "ready")).toBe("ready");
  await world.launch.stop();
  const terminalId = crypto.randomUUID();
  const holderEpoch = world.holder.epoch;
  const grid = { cols: 80, rows: 24 };
  const store = new StateStore(world.dir);
  const agent = store.get("agent", lane.agentId)!;
  store.write(() => store.put({ entity: "terminal", value: { id: terminalId, holderEpoch, spawnOrdinal: 1,
    sessionId: lane.sessionId, worktreeId: agent.worktreeId, lifecycle: "running", createdAt: new Date().toISOString(),
    name: "Conversation terminal", grid } }));
  store.close();
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.run("INSERT INTO protocol_chat_handoffs VALUES (?, ?, 'terminal')", [lane.agentId, terminalId]);
  await world.holder.spawn({ terminalId, holderEpoch, spawnOrdinal: 1, cwd: world.root, name: "Conversation terminal",
    grid, argv: ["/fake/terminal-agent"] });
  world.holder.failStopBeforeExit = true;
  await world.start();
  await world.wire(async (peer) => {
    expect(await world.view(peer, lane)).toMatchObject({ legacyTerminal: "blocked" });
    expect((await lanehouse(lead, "lane", "send", id, "Must not start before the next restart")).code).not.toBe(EXIT.ok);
  });
  await world.launch.stop();
  await world.start();
  await world.wire(async (peer, launchId) => {
    expect(await world.view(peer, lane)).toMatchObject({ legacyTerminal: "blocked" });
    const stop = world.holder.stop.bind(world.holder);
    const waiting = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<void>();
    world.holder.failStopBeforeExit = false;
    world.holder.stop = async (target) => { waiting.resolve(); await exit.promise; await stop(target); };
    const retry = peer.command({ ...command("chat.retry_legacy_terminal", lane), serverLaunchId: launchId });
    await waiting.promise;
    try {
      expect((await lanehouse(lead, "lane", "send", id, "Must not start")).code).not.toBe(EXIT.ok);
      expect(db.query("SELECT 1 FROM protocol_chat_handoffs").get()).toBeTruthy();
    } finally {
      exit.resolve();
    }
    expect(await retry).toMatchObject({ status: "applied" });
    const restored = await world.view(peer, lane);
    expect(restored).toMatchObject({ legacyTerminal: "restored", state: "ready" });
    expect(restored.entries.some(({ text }) => text === "Previous turn")).toBe(true);
    expect(restored.entries.some(({ text }) => text === "Must not start")).toBe(false);
  });
});

// Codex's turn-end JSON, as its notify program gets it. `first` is the thread's first input message.
function turnEnd(spec: { argv: readonly string[] }, last: string | null, first = spec.argv.at(-1)!, turnId: string = crypto.randomUUID(), threadId = "t1") {
  return JSON.stringify({ type: "agent-turn-complete", "thread-id": threadId, "turn-id": turnId, cwd: world.root,
    client: "codex-tui", "input-messages": [first], "last-assistant-message": last });
}

async function laneRow(lane: Chat) {
  return world.wire(async (_peer, _launchId, rows) => {
    const row = rows.find((entry) => entry.entity === "lane" && entry.value.id === lane.agentId);
    if (row?.entity !== "lane") throw new Error("No lane row");
    return row.value;
  });
}

function terminalOf(spec: { terminalId: string; holderEpoch: string }) {
  return { terminalId: spec.terminalId, holderEpoch: spec.holderEpoch };
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// Codex's state signal as recorded from a real run.
const osc = (state: string, extra = "") => `\x1b]7501;state=${state}:app=codex${extra}\x07`;

async function agentStatus(lane: Chat) {
  return world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id === lane.agentId);
    return agent?.entity === "agent" ? agent.value.status.value : undefined;
  });
}

async function settled<T>(read: () => Promise<T>, want: T) {
  for (let i = 0; i < 40; i++) {
    const value = await read();
    if (value === want) return value;
    await Bun.sleep(25);
  }
  return read();
}

test("only the lead may start a Codex lane, and a browser cannot open a Codex session", async () => {
  const chat = await world.openChat("Plain");
  await world.say(chat, "hi");
  expect(await lanehouse(chat, "lane", "start", "--role", "build", "--agent", "codex", "--here", "--message", "hi"))
    .toMatchObject({ code: EXIT.notLead });
  expect(await lanehouse(chat, "lane", "start", "--role", "build", "--agent", "nonesuch", "--here", "--message", "hi"))
    .toMatchObject({ code: EXIT.usage, err: "--agent is claude or codex." });
  await world.wire(async (peer) => {
    const { command } = await import("./wire-client.ts");
    const receipt = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex", title: "x" }));
    expect(receipt).toMatchObject({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
  });
  expect(world.holder.spawnSpecs).toHaveLength(0);
  expect(await readFile(world.tokenFile(chat), "utf8")).toBeTruthy();
});

// The view's keyboard is a controlling attachment.
async function controllingView(spec: { terminalId: string; holderEpoch: string }) {
  const { attach } = await import("./real-terminal-fixture.ts");
  const { WireClient } = await import("./wire-client.ts");
  const peer = new WireClient(world.launch, true, 4000);
  const welcome = await peer.open();
  await peer.snapshot();
  const { cut, control } = await attach(peer, terminalOf(spec));
  expect(control).toBe(true);
  return { peer, subscriptionId: cut.subscriptionId, launchId: welcome.serverLaunchId };
}

// The web's Close… on a Codex lane: agent.stop by the lane's terminal, then, once that terminal has exited,
// session.close, or worktree.remove naming the chat when "Also remove its worktree" is ticked.
async function closeFromWeb(lane: Chat, removeWorktree: boolean) {
  return world.wire(async (peer, _launchId, rows) => {
    const terminal = rows.find((row) => row.entity === "terminal" && row.value.agentId === lane.agentId);
    if (terminal?.entity !== "terminal") throw new Error("No lane terminal");
    expect(terminal.value.lifecycle).not.toBe("exited");
    const stop = await peer.command(command("agent.stop", { agentId: lane.agentId, generation: terminal.value.holderEpoch }));
    expect(["accepted", "applied"]).toContain(stop.status);
    const exited = async () => (await snapshot()).some((row) => row.entity === "terminal" &&
      row.value.id === terminal.value.id && row.value.lifecycle === "exited");
    expect(await settled(exited, true)).toBe(true);
    const lanes = rows.find((row) => row.entity === "lane" && row.value.id === lane.agentId);
    const worktreeId = lanes?.entity === "lane" ? lanes.value.worktreeId : "";
    const closed = removeWorktree
      ? await peer.command(command("worktree.remove", { worktreeId, sessionId: lane.sessionId }))
      : await peer.command(command("session.close", { sessionId: lane.sessionId }));
    expect(closed.status).toBe("applied");
    const worktree = rows.find((row) => row.entity === "worktree" && row.value.id === worktreeId);
    return worktree?.entity === "worktree" ? worktree.value.checkout ?? worktree.value.root : "";
  });
}

async function snapshot() {
  return world.wire(async (_peer, _launchId, rows) => rows);
}

// The project is a git repository before its lead opens, so a lane gets a Lanehouse worktree of its own.
async function leadInGitProject() {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  return leadChat();
}

// No --here, so the default --worktree new.
async function startCodexInWorktree(lead: Chat) {
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "hi");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started \(build, codex\)/u.exec(started.out)![1]!;
  const rows = await snapshot();
  const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
  if (agent?.entity !== "agent") throw new Error(`No lane ${id}`);
  const worktree = rows.find((row) => row.entity === "worktree" && row.value.id === agent.value.worktreeId);
  if (worktree?.entity !== "worktree") throw new Error(`No worktree for lane ${id}`);
  return { agentId: agent.value.id, sessionId: agent.value.sessionId, worktree: worktree.value, started };
}

async function gitWorktrees() {
  return {
    folders: (await Bun.$`git -C ${world.root} worktree list --porcelain`.text()).match(/^worktree /gmu)?.length,
    branches: (await Bun.$`git -C ${world.root} branch ${"--format=%(refname:short)"}`.text()).trim(),
  };
}

test("a Codex lane start that fails after its worktree is made removes that worktree and branch", async () => {
  const lead = await leadInGitProject();
  const original = LaneState.prototype.saveLink;
  LaneState.prototype.saveLink = () => { throw new Error("stopped between the two writes"); };
  try {
    expect((await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "hi")).code).toBe(EXIT.error);
  } finally {
    LaneState.prototype.saveLink = original;
  }
  expect(await gitWorktrees()).toEqual({ folders: 1, branches: "main" });
  expect(world.holder.spawnSpecs).toEqual([]);
});

test("with Codex missing no worktree is made; a browser's Codex session.open in a new worktree is refused before git runs", async () => {
  const lead = await leadInGitProject();
  // A Codex lane is a Codex chat: "Codex missing" is the Codex chat being unavailable.
  world.codexReason = "Codex not found";
  expect(await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "hi"))
    .toMatchObject({ code: EXIT.error });
  world.codexReason = undefined;
  await world.wire(async (peer) => {
    const opened = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex", title: "Codex",
      workspace: { kind: "new_worktree" } }));
    expect(opened).toMatchObject({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
  });
  expect(await gitWorktrees()).toEqual({ folders: 1, branches: "main" });
});

async function openSessions() {
  return (await snapshot()).filter((row) => row.entity === "session" && !row.value.closedAt).map((row) => row.value.id);
}

// Only evidence settles a start. Until a process ran or the holder refused the spawn, the start is not
// confirmed (exit 6) and nothing is touched.
async function unconfirmedStart(lead: Chat, during?: () => Promise<void>) {
  const pending = lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "hi");
  await during?.();
  const started = await pending;
  expect(started.code).toBe(EXIT.timeout);
  expect(started.out).toBe("");
  expect(started.err).toContain("the Codex start is not confirmed yet");
  expect(await openSessions()).toHaveLength(2);
  expect((await gitWorktrees()).folders).toBe(2);
  expect((await gitWorktrees()).branches).toContain("lanehouse/");
}

async function heldSpawn() {
  let release!: () => void;
  world.holder.spawnGate = new Promise<void>((resolve) => { release = resolve; });
  const held = async () => {
    for (let i = 0; i < 200 && !world.holder.spawnSpecs.length; i++) await Bun.sleep(10);
    expect(world.holder.spawnSpecs).toHaveLength(1);
  };
  return { release: () => release(), held };
}

// A Codex lane's sandbox and approvals follow its lead's chat mode, saved as the lead's chat settings. The server
// stops for the write, as a chat's saved settings are read from the store.
async function setLeadMode(lead: Chat, mode: string, model?: string) {
  await world.launch.stop();
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    expect(db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings', json(?)) WHERE id = ?",
      [JSON.stringify({ mode, ...(model && { model }) }), lead.sessionId]).changes).toBe(1);
  }
  await world.start();
}

// Auto is the lead's mode only on a model that takes it, as the lead's own view shows it. The fake
// Claude lists one model with Auto and one without; the lane starts once the lead's view has the list.
function offerModels() {
  world.fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => [
      { value: "opus", displayName: "Opus", description: "", supportsAutoMode: true },
      { value: "haiku", displayName: "Haiku", description: "", supportsAutoMode: false },
    ] });
  };
}

async function leadModels(lead: Chat) {
  await world.wire(async (peer) => {
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", ...lead, watchId });
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array)
      && frame.type === "chat.view" && frame.watchId === watchId && !!frame.availableModels?.length);
  });
}

const codexParts = (argv: readonly string[]) => argv.slice(1, argv.indexOf("tui.notifications=true") - 1);
