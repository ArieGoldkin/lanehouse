import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import type { FakeQuery } from "./fake-claude.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command, WireClient } from "./wire-client.ts";

// `lane start --model --effort`. The lane's chat starts with the chosen model and level, checked against the
// lead's own model list only (its chat's, else its workspace's cached one; never another chat's or workspace's);
// none loaded refuses. No flag leaves the chat's own defaults, as before.

type View = Extract<ServerMessage, { type: "chat.view" }>;
const allEffort: ("low" | "medium" | "high" | "xhigh" | "max")[] = ["low", "medium", "high", "xhigh", "max"];
const models = [
  { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true, supportedEffortLevels: allEffort },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] },
];
const listed = (query: FakeQuery) => { Object.assign(query, { supportedModels: async () => models }); };

let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lane-settings-");
});

afterEach(async () => {
  await world.tearDown();
});

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

// Waits until the chat's view lists models: its list has loaded.
async function modelsLoaded(chat: Chat) {
  await world.wire(async (peer) => {
    peer.send({ type: "chat.watch", ...chat, watchId: crypto.randomUUID() });
    await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
      && !!frame.availableModels?.length);
  });
}

async function otherRoot() {
  return mkdtemp(join(world.dir, "other-"));
}

async function chatIn(projectRoot: string): Promise<Chat> {
  return world.wire(async (peer) => {
    const ack = await peer.command(command("session.open", { projectRoot, profile: "conversation", title: "Other" }));
    expect(ack.status).toBe("applied");
    return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  });
}

async function leadChat() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

async function sessions() {
  return world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "session" ? [row.value] : []));
}

async function laneQuery(lead: Chat, before: number, ...args: string[]) {
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "hey", ...args);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const session = (await sessions()).find((row) => row.title === "hey")!;
  return { id, session, query: await world.fake.liveQuery(before) };
}

test("every browser gets Claude's model names once a chat has reported them, for the project list", async () => {
  const claude = async () => {
    const peer = new WireClient(world.launch, true, 4000);
    const { chatProfiles } = await peer.open();
    peer.socket.close();
    return chatProfiles?.find(({ id }) => id === "conversation");
  };
  world.fake.onQuery = listed;
  const lead = await world.openChat("Lead");
  expect(await claude()).toEqual({ id: "conversation", label: "Claude chat" });
  await world.say(lead, "hi");
  await modelsLoaded(lead);
  expect((await claude())?.models?.map(({ id, label }) => [id, label])).toEqual([["default", "Default"],
    ["claude-opus-5-5", "Opus 5.5"], ["claude-sonnet-5-5", "Sonnet 5.5"]]);
});

test("a lane starts at the model and effort its lead names, with the level as its ceiling", async () => {
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before, "--model", "claude-sonnet-5-5", "--effort", "medium");
  expect(session.chatSettings).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
  expect(query.options.model).toBe("claude-sonnet-5-5");
  expect(query.options.effort).toBe("medium");
  expect(query.options.settings).not.toHaveProperty("maxEffortLevel");
  expect((await query.nextPrompt())?.message.content).toBe("hey");
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
});

// With neither flag, a lane starts on Lanehouse's default, Opus at medium, as every new
// Claude chat does; its level is its ceiling.
// These run the product's own default (LaneWorld keeps none for the other lane tests).
async function withLanehouseDefault() {
  await world.launch.stop();
  world.claudeChatDefaults = undefined;
  await world.start();
}

test("a lane with no --model or --effort starts on Opus at medium, Lanehouse's default", async () => {
  await withLanehouseDefault();
  const withOpus = (query: FakeQuery) => { Object.assign(query, { supportedModels: async () => [...models,
    { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", description: "", supportsEffort: true, supportedEffortLevels: allEffort }] }); };
  world.fake.onProbe = withOpus;
  world.fake.onQuery = withOpus;
  const lead = await leadChat();
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before);
  expect(session.chatSettings).toEqual({ model: "opus", effort: "medium" });
  expect(query.options.model).toBe("opus");
  expect(query.options.effort).toBe("medium");
  expect(query.options.settings).not.toHaveProperty("maxEffortLevel");
  expect((await query.nextPrompt())?.message.content).toBe("hey");
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
});

test("a lane with no flags in a project whose model list has not loaded still starts at medium", async () => {
  await withLanehouseDefault();
  const lead = await leadChat();
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before);
  expect(session.chatSettings).toEqual({ model: "opus", effort: "medium" });
  expect(query.options).toMatchObject({ model: "opus", effort: "medium" });
});

test("a model or level the list does not have is refused with exit 2, and no lane opens", async () => {
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  const count = (await sessions()).length;
  const unlisted = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x", "--model", "unlisted-model");
  expect(unlisted.code).toBe(EXIT.usage);
  expect(unlisted.err).toStartWith("--model unlisted-model is not in Claude's model list (claude-opus-5-5, claude-sonnet-5-5)");
  const level = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x",
    "--model", "claude-sonnet-5-5", "--effort", "max");
  expect(level).toMatchObject({ code: EXIT.usage, err: "Sonnet 5.5 does not take --effort max (it takes low, medium, high)" });
  const named = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x", "--effort", "ultra");
  expect(named).toMatchObject({ code: EXIT.usage, err: "Default does not take --effort ultra (it takes low, medium, high, xhigh, max)" });
  expect((await sessions()).length).toBe(count);
  expect((await lanehouse(lead, "lane", "list")).out).toBe("no open lanes");
});

test("a lead is checked against its own workspace's list only: another chat's list elsewhere is not used", async () => {
  // Only a chat in another project reports models; the lead's workspace has none.
  const lead = await leadChat();
  world.fake.onQuery = (query) => { if (query.options.cwd !== world.root) listed(query); };
  const other = await chatIn(await otherRoot());
  await world.say(other, "hi");
  await modelsLoaded(other);
  const count = (await sessions()).length;
  const refused = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x", "--effort", "high");
  expect(refused).toMatchObject({ code: EXIT.usage,
    err: "Claude's model list has not loaded yet: try again in a moment, or start the lane without --model and --effort" });
  expect((await sessions()).length).toBe(count);
});

test("after a restart, the user's start card uses the lead's cached model list without opening a lead turn", async () => {
  // The lead's workspace lists only Opus; a chat in another project lists Sonnet too.
  world.fake.onProbe = (query) => {
    if (query.options.cwd === world.root) Object.assign(query, { supportedModels: async () => models.slice(0, 2) });
  };
  const lead = await leadChat();
  await world.launch.stop();
  await world.start();
  const watcher = await world.openChat("Watcher");
  await modelsLoaded(watcher);
  world.fake.onQuery = (query) => { if (query.options.cwd !== world.root) listed(query); };
  const other = await chatIn(await otherRoot());
  await world.say(other, "hi");
  await modelsLoaded(other);
  const start = (model: string) => world.wire((peer, serverLaunchId) => peer.command({ ...command("lane.start", {
    leadSessionId: lead.sessionId, role: "build", agent: "claude", worktree: "here", task: "Count fruit", model, mode: "default",
  }), serverLaunchId }), true);
  expect(await start("claude-sonnet-5-5")).toMatchObject({
    status: "rejected", detail: "model claude-sonnet-5-5 is not in Claude's model list (claude-opus-5-5)",
  });
  const opened = await start("claude-opus-5-5");
  expect(opened.status).toBe("applied");
  expect((await sessions()).find(({ id }) => id === opened.result?.sessionId)?.chatSettings)
    .toEqual({ model: "claude-opus-5-5", mode: "default" });
});

test("a lane keeps its checked list through its first send, over a narrower cached list for its folder", async () => {
  // The lead's live list takes Max; the shared workspace's cached list stops at High.
  world.fake.onProbe = (query) => {
    Object.assign(query, { supportedModels: async () => [{ ...models[0]!, supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high"] }] });
  };
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  world.fake.onQuery = undefined;
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before, "--effort", "max");
  expect(session.chatSettings).toEqual({ effort: "max" });
  expect(query.options.effort).toBe("max");
  expect(query.options.settings).not.toHaveProperty("maxEffortLevel");
  expect((await query.nextPrompt())?.message.content).toBe("hey");
  expect(query.flagChanges).toEqual([{ effortLevel: "max", maxEffortLevel: "max" }]);
});

test("a lane made lead drops the list it borrowed: its chat menu no longer takes a model only that list had", async () => {
  // Only the lead's CLI lists models; the lane's CLI and its workspace list none.
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  world.fake.onQuery = undefined;
  const before = world.fake.queries.length;
  const { session } = await laneQuery(lead, before, "--model", "claude-sonnet-5-5");
  const lane = { agentId: (await world.wire(async (_peer, _id, rows) =>
    rows.find((row) => row.entity === "agent" && row.value.sessionId === session.id)))!.value.id as string,
    sessionId: session.id };
  const query = world.queries.get(lane.agentId) ?? await world.reply(lane, "ok", before);
  expect(query).toBeDefined();
  await world.setLead(lane, lead);
  await world.setLead(null, lane);
  const configured = await world.wire(async (peer, launchId) => {
    const ready = await world.view(peer, lane);
    return peer.command({ ...command("chat.configure", { ...lane, generation: ready.generation, model: "claude-opus-5-5" }),
      serverLaunchId: launchId });
  });
  expect(configured).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
});

test("with no model list loaded anywhere, --model or --effort is refused and no lane opens", async () => {
  const lead = await leadChat();
  const count = (await sessions()).length;
  const refused = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x", "--effort", "low");
  expect(refused).toMatchObject({ code: EXIT.usage,
    err: "Claude's model list has not loaded yet: try again in a moment, or start the lane without --model and --effort" });
  expect((await sessions()).length).toBe(count);
});

// A Codex lane is a Codex chat; its --model and --effort are Codex's, checked against Codex's own list once it is
// known (codex-lanes.test.ts), never against Claude's.
test("a Codex lane takes --effort, and its model is not checked against Claude's list", async () => {
  world.fake.onProbe = listed;
  const lead = await leadChat();
  const count = (await sessions()).length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--here", "--message", "x",
    "--effort", "low");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  expect((await sessions()).length).toBe(count + 1);
});

test("--model default and --effort default need no model list and save nothing, as the chat menu's Default", async () => {
  const lead = await leadChat();
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before, "--model", "default", "--effort", "default");
  expect(session.chatSettings).toBeUndefined();
  expect(query.options.effort).toBeUndefined();
  expect(query.options.settings).not.toHaveProperty("maxEffortLevel");
});

test("a lane given only --model takes the default level when that model takes it, and none when it does not", async () => {
  await withLanehouseDefault();
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before, "--model", "claude-sonnet-5-5");
  expect(session.chatSettings).toEqual({ model: "claude-sonnet-5-5", effort: "medium" });
  expect(query.options).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
  // --model default is Claude Code's own model, and its own level too.
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "own", "--model", "default");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  expect((await sessions()).find((row) => row.title === "own")!.chatSettings).toBeUndefined();
});

test("Lanehouse's default pair, named as a card names it, starts a lane before any model list loads", async () => {
  const lead = await leadChat();
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before, "--model", "opus", "--effort", "medium");
  expect(session.chatSettings).toEqual({ model: "opus", effort: "medium" });
  expect(query.options).toMatchObject({ model: "opus", effort: "medium" });
  // Any other pair still waits for the list.
  const refused = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x", "--model", "opus", "--effort", "high");
  expect(refused.code).toBe(EXIT.usage);
});

test("a lane with no flags under a lead whose list lacks opus starts on Claude Code's setting", async () => {
  await withLanehouseDefault();
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await modelsLoaded(lead);
  const before = world.fake.queries.length;
  const { session, query } = await laneQuery(lead, before);
  expect(session.chatSettings).toBeUndefined();
  expect(query.options.model).toBeUndefined();
  expect(query.options.effort).toBeUndefined();
});
