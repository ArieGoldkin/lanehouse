import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ChildProcess } from "node:child_process";
import { Console } from "node:console";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { SDKResultError } from "@anthropic-ai/claude-agent-sdk";
import { CHAT_MODEL_LIMIT, PROTOCOL_VERSION, type ChatSettings, type ClientMessage, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { projectHistory, readHistory, readStepResult, spilledOutput, Timeline } from "../src/agents/claude/timeline.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { providerModels, selectedProviderModel, WorkspaceCommandCatalog } from "../src/agents/claude/command-catalog.ts";
import { projectChats } from "../../web/src/chats/model.ts";
import { shownEffort } from "../../web/src/chats/effort.ts";
import { ClaudeChats } from "../src/agents/claude/runtime.ts";
import { readStoredChatSettings } from "../src/agents/claude/settings.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import type { AuthStatus } from "../src/agents/claude/port.ts";
import { CommandService } from "../src/commands.ts";
import { ConnectionHub, type SocketData } from "../src/connection.ts";
import { HolderProjection } from "../src/holder.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { processIdentity } from "../../holder/src/platform.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

type View = Extract<ServerMessage, { type: "chat.view" }>;
let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;
let clock: FakeClock;
let holder: FakeHolder;
let allow: boolean;
const peers = new Set<WireClient>();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-chat-")));
  root = await mkdtemp(join(dir, "workspace-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  clock = new FakeClock();
  holder = new FakeHolder();
  allow = true;
  await start();
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  ports?.release();
  if (dir) await rm(dir, { recursive: true, force: true });
});

// `claudeChatDefaults` null: the product's own new-chat default.
async function start(claude: FakeClaude | InstalledClaude = fake, claudeChatDefaults: ChatSettings | null = {}) {
  launch = await startServer({
    stateDir: dir, webRoot: dir, holder, ...ports.range,
    // Other things than the new-chat default (default-model.test.ts): a new chat keeps Claude Code's own settings.
    commands: { claude, chatClock: clock, workspaceAllowed: () => allow, ...(claudeChatDefaults && { claudeChatDefaults }),
      resolveProfile: () => ({ profileId: "fixture", argv: ["/fake/terminal-agent"] }) },
  });
}

// The CLI also starts a prompt that its prompt hook then blocks.
test("a started prompt that ends in a result with no echo, stream or reply was not sent and keeps the draft", async () => {
  const { peer, send, target } = await create();
  const request = send("Unechoed");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  const done = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(done.entries.map(({ role, text }) => ({ role, text }))).toEqual([{ role: "notice", text: NOT_SENT }]);
  expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  expect(query.closed).toBe(false);
});

async function connect(autoAckChanges = true) {
  const peer = new WireClient(launch, autoAckChanges, 4000);
  peers.add(peer);
  const welcome = await peer.open();
  const { rows } = await peer.snapshot();
  return { peer, welcome, rows };
}

async function storedTitle(sessionId: string) {
  const { peer, rows } = await connect();
  peer.socket.close();
  const session = rows.find((row) => row.entity === "session" && row.value.id === sessionId);
  return session?.entity === "session" ? session.value.title : undefined;
}

test.each([
  ["strips controls and formatting for a conversation", "conversation", " \u202ELeaf\tbed 👩\u200d💻\u202C ", "Leafbed 👩\u200d💻"],
  ["defaults an invisible title for a conversation", "conversation", "\u200b\u200d\uFE0F", "Claude chat"],
  ["preserves a terminal session title exactly", undefined, " Build\u200b ", " Build\u200b "],
] as const)("session.open %s", async (_description, profile, title, expectedTitle) => {
  const { peer } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile, title }));
  expect(ack.status).toBe("applied");
  expect(await storedTitle(ack.result!.sessionId!)).toBe(expectedTitle);
});

async function create(title?: string, worktreeRoot?: string) {
  const queries = fake.queries.length;
  const { peer, welcome } = await connect();
  const profile = welcome.chatProfiles?.[0]?.id;
  expect(profile).toBeTruthy();
  const ack = await peer.command(command("session.open", { projectRoot: root, worktreeRoot, profile, title }));
  expect(ack.status).toBe("applied");
  expect(fake.queries).toHaveLength(queries);
  const target = { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  const ready = await watch(peer, target);
  const send = (text = "Hello") => ({
    ...command("chat.send", { effort: "default", ...target, generation: ready.generation, text }),
    serverLaunchId: welcome.serverLaunchId,
  });
  return { peer, welcome, send, target, ready };
}

test("unread follows a completed reply across clients and survives restarting the server", async () => {
  const { peer, welcome, send, target } = await create("Standalone");
  const other = await connect();
  const complete = async (text: string, initial: boolean) => {
    expect((await peer.command(send(text))).status).toBe("accepted");
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    if (initial) query.init();
    query.echo(prompt);
    query.final(text, { type: "text", text });
    query.result();
    return (await view(peer, (frame) => frame.turn?.outcome === "completed")).turn!.id;
  };
  const latest = async () => {
    const client = await connect();
    client.peer.socket.close();
    const row = client.rows.find((row) => row.entity === "session" && row.value.id === target.sessionId);
    return row?.entity === "session" ? row.value.latestReply : undefined;
  };
  const setRead = (turnId: string, seen: boolean, revision: number) => other.peer.command({
    ...command("chat.set_read", { sessionId: target.sessionId, turnId, seen, revision }),
    serverLaunchId: other.welcome.serverLaunchId,
  });

  expect(await latest()).toBeUndefined();
  const first = await complete("First reply", true);
  expect(await latest()).toEqual({ agentId: target.agentId, turnId: first, seen: false, revision: 0 });
  const delayedRead = {
    ...command("chat.set_read", { sessionId: target.sessionId, turnId: first, seen: true, revision: 0 }),
    serverLaunchId: welcome.serverLaunchId,
  };
  expect((await setRead(first, true, 0)).status).toBe("applied");
  expect(await latest()).toMatchObject({ turnId: first, seen: true, revision: 1 });
  expect((await setRead(first, true, 1)).status).toBe("applied");
  expect(await latest()).toMatchObject({ turnId: first, seen: true, revision: 1 });
  expect((await setRead(first, false, 1)).status).toBe("applied");
  expect(await peer.command(delayedRead)).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(await latest()).toMatchObject({ turnId: first, seen: false, revision: 2 });

  const next = await complete("Second reply", false);
  expect(next).not.toBe(first);
  expect((await setRead(first, true, 2)).status).toBe("rejected");
  expect(await latest()).toMatchObject({ turnId: next, seen: false, revision: 0 });
  expect((await setRead(next, true, 0)).status).toBe("applied");
  expect((await setRead(next, false, 1)).status).toBe("applied");
  peer.socket.close();
  other.peer.socket.close();
  await launch.stop();
  await start();
  expect(await latest()).toMatchObject({ turnId: next, seen: false, revision: 2 });
});

test("a Claude chat moves to the top of the inbox when its turn ends, with the turn's time", async () => {
  const { peer, send, target } = await create("Older");
  await Bun.sleep(2);
  const newer = await create("Newer");
  const inbox = async () => {
    const client = await connect();
    client.peer.socket.close();
    return [...projectChats(client.rows).chats.values()].map(({ id, updatedAt }) => ({ id, updatedAt }));
  };
  const before = await inbox();
  expect(before.map(({ id }) => id)).toEqual([newer.target.sessionId, target.sessionId]);
  clock.advanceWithoutTimers(60_000);
  expect((await peer.command(send())).status).toBe("accepted");
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("reply", { type: "text", text: "Reply" });
  await view(peer, (frame) => frame.entries.some(({ text }) => text === "Reply"));
  // Nothing is written while the turn streams.
  expect(await inbox()).toEqual(before);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(await inbox()).toEqual([{ id: target.sessionId, updatedAt: new Date(clock.now()).toISOString() }, before[0]!]);
});

async function watch(peer: WireClient, target: { sessionId: string; agentId: string }) {
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...target, watchId });
  return view(peer, (frame) => frame.watchId === watchId && frame.state !== "loading");
}

const signedOutClaude = { state: "signed_out", label: "Claude signed out" } as const;
const signedInClaude = { state: "signed_in", label: "Claude signed in" } as const;

async function withClaudeSignIn(run: (world: {
  chats: ClaudeChats; store: StateStore; target: { sessionId: string; agentId: string; watchId: string };
  read: () => View;
}) => Promise<void>) {
  const store = new StateStore(await mkdtemp(join(dir, "sign-in-poll-")));
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, claudeChatDefaults: {} });
  let chats: ClaudeChats | undefined;
  try {
    const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation" }), { canControl: () => false });
    const target = { sessionId: result!.sessionId!, agentId: result!.agentId!, watchId: crypto.randomUUID() };
    const agent = store.get("agent", target.agentId)!;
    fake.signIn = signedOutClaude;
    const room = chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd: root }), async () => true);
    const read = () => room.view(target);
    read();
    await drain();
    expect(read()).toMatchObject({ state: "ready", auth: signedOutClaude });
    await run({ chats: room, store, target, read });
  } finally {
    await chats?.close();
    await service.close();
    store.close();
  }
}

test("Claude waits ten seconds and only makes one outstanding sign-in check across watches", async () => {
  await withClaudeSignIn(async ({ chats, target, read }) => {
    const pending = Promise.withResolvers<AuthStatus>();
    const auth = spyOn(fake, "auth").mockReturnValue(pending.promise);
    clock.advanceWithoutTimers(9_999);
    read();
    await drain();
    expect(auth).not.toHaveBeenCalled();

    clock.advanceWithoutTimers(1);
    read();
    await drain();
    expect(auth).toHaveBeenCalledTimes(1);
    clock.advanceWithoutTimers(10_000);
    chats.view({ ...target, watchId: crypto.randomUUID() });
    await drain();
    expect(auth).toHaveBeenCalledTimes(1);
    pending.resolve(signedInClaude);
    await drain();
    expect(read().auth).toEqual(signedInClaude);
  });
});

test("Claude keeps its signed-out view when the sign-in check still reports signed out", async () => {
  await withClaudeSignIn(async ({ read }) => {
    const auth = spyOn(fake, "auth").mockResolvedValue({ state: "signed_out", label: "Still signed out" });
    const previous = read();
    clock.advanceWithoutTimers(10_000);
    read();
    await drain();
    expect(auth).toHaveBeenCalledTimes(1);
    expect(read()).toMatchObject({ auth: signedOutClaude, revision: previous.revision });
  });
});

test("Claude drops a sign-in check result when a turn has started", async () => {
  await withClaudeSignIn(async ({ chats, store, target, read }) => {
    const pending = Promise.withResolvers<AuthStatus>();
    const turnAuth = Promise.withResolvers<AuthStatus>();
    const auth = spyOn(fake, "auth").mockReturnValueOnce(pending.promise).mockReturnValue(turnAuth.promise);
    clock.advanceWithoutTimers(10_000);
    const { generation } = read();
    await drain();
    expect(auth).toHaveBeenCalledTimes(1);

    const attempt = store.write(() => chats.reserve({ ...target, generation, text: "Start a turn", effort: "default" }, Bun.randomUUIDv7()));
    expect(attempt.receipt.status).toBe("accepted");
    try {
      attempt.dispatch?.();
      await drain();
      expect(auth).toHaveBeenCalledTimes(2);
      pending.resolve(signedInClaude);
      await drain();
      expect(read()).toMatchObject({ turn: { outcome: "running" }, auth: signedOutClaude });
    } finally {
      turnAuth.resolve(signedOutClaude);
      await drain();
    }
  });
});

test("Claude drops a sign-in check result after the last page stops watching", async () => {
  await withClaudeSignIn(async ({ chats, target, read }) => {
    const pending = Promise.withResolvers<AuthStatus>();
    const auth = spyOn(fake, "auth").mockReturnValue(pending.promise);
    clock.advanceWithoutTimers(10_000);
    read();
    await drain();
    expect(auth).toHaveBeenCalledTimes(1);
    chats.unwatch(target);
    pending.resolve(signedInClaude);
    await drain();
    expect(chats.view({ ...target, watchId: crypto.randomUUID() }).auth).toEqual(signedOutClaude);
    expect(auth).toHaveBeenCalledTimes(1);
  });
});

const pickerModels = [{ value: "opus", displayName: "Opus", description: "" }];

test("polling an unchanged advertised model list keeps the chat view revision", async () => {
  const { target } = await create();
  const store = new StateStore(dir);
  const agent = store.get("agent", target.agentId)!;
  const chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd: root }), async () => true);
  const watchId = crypto.randomUUID();
  const read = () => chats.view({ ...target, watchId });
  try {
    chats.laneOpened(target.agentId, providerModels(pickerModels)!);
    const first = read();
    expect(first.availableModels?.map(({ label }) => label)).toEqual(["Opus"]);
    expect(read().revision).toBe(first.revision);
    chats.laneOpened(target.agentId, providerModels([{ ...pickerModels[0]!, displayName: "Fixture model" }])!);
    const updated = read();
    expect(updated.availableModels?.map(({ label }) => label)).toEqual(["Fixture model"]);
    expect(updated.revision).toBeGreaterThan(first.revision);
    expect(read().revision).toBe(updated.revision);

    const session = store.get("session", target.sessionId)!;
    const model = "opus-4-5";
    store.write(() => store.put({ entity: "session", value: { ...session, chatSettings: { model } } }));
    const latest = { value: "opus-4-6", displayName: "Opus 4.6" };
    const selected = { value: model, displayName: "Opus 4.5", supportsAutoMode: false };
    chats.laneOpened(target.agentId, providerModels([latest, selected])!);
    const olderModel = read();
    expect(olderModel.availableModels?.map(({ id }) => id)).toEqual([latest.value]);
    expect(olderModel.selectedModel).toMatchObject({ id: model, supportsAutoMode: false });
    chats.laneOpened(target.agentId, providerModels([latest, { ...selected, supportsAutoMode: true }])!);
    const changedSelection = read();
    expect(changedSelection.selectedModel?.supportsAutoMode).toBe(true);
    expect(changedSelection.availableModels).toEqual(olderModel.availableModels);
    expect(changedSelection.revision).toBeGreaterThan(olderModel.revision);
  } finally {
    await chats.close();
    store.close();
  }
});

test("an expiring usage limit publishes a view when the model list is unchanged", async () => {
  fake.onQuery = (query) => Object.assign(query, { supportedModels: async () => pickerModels });
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  await view(peer, (frame) => !!frame.availableModels?.length && frame.turn?.delivered === true);
  const resetsAt = Math.ceil(clock.now() / 1000) + 1;
  query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt } });
  const limited = await view(peer, (frame) => !!frame.usageLimit);
  clock.advanceWithoutTimers(2000);
  const cleared = await view(peer, (frame) => frame.revision > limited.revision && !frame.usageLimit);
  expect(cleared.availableModels).toEqual(limited.availableModels);
});

test.each(["pending", "settled empty"] as const)("stopping Claude preserves %s model discovery and allows another attempt", async (state) => {
  const store = new StateStore(await mkdtemp(join(dir, "catalog-stop-")));
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, claudeChatDefaults: {} });
  const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation" }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  // Read views directly so a workspace catalog probe cannot mask the live runtime's discovery state.
  const chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd: root }), async () => true);
  const watchId = crypto.randomUUID();
  const read = () => chats.view({ ...target, watchId });
  const reserve = (text: string) => {
    const { generation } = read();
    return store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID()));
  };
  const metadata = Promise.withResolvers<typeof pickerModels>();
  const reading = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const expected = state === "pending" ? undefined : [];
  fake.onQuery = (query) => {
    Object.assign(query, { supportedModels: () => {
      reading.resolve();
      return metadata.promise;
    } });
    const close = query.close.bind(query);
    query.close = async () => {
      closing.resolve();
      await finishClose.promise;
      close();
    };
  };
  try {
    const first = reserve("First attempt");
    expect(first.receipt.status).toBe("accepted");
    first.dispatch?.();
    const query = await nextQuery();
    await query.nextPrompt();
    query.init();
    await reading.promise;
    if (state === "settled empty") metadata.resolve([]);
    await drain();
    expect(read().availableModels).toEqual(expected);

    const stopping = chats.interrupt({ ...target, generation: read().generation, turnId: first.receipt.result!.turnId!, force: true });
    await closing.promise;
    const whileClosing = read().availableModels;
    finishClose.resolve();
    expect(await stopping).toMatchObject({ status: "applied" });
    expect(read().availableModels).toEqual(expected);
    expect(whileClosing).toEqual(expected);

    fake.onQuery = (next) => { Object.assign(next, { supportedModels: async () => pickerModels }); };
    const retry = reserve("Try again");
    expect(retry.receipt.status).toBe("accepted");
    retry.dispatch?.();
    const next = await nextQuery(1);
    await next.nextPrompt();
    next.init();
    await drain();
    expect(read().availableModels).toEqual([{ id: "opus", label: "Opus" }]);
  } finally {
    finishClose.resolve();
    await chats.close();
    await service.close();
    store.close();
  }
});

test("effort: a model list that lands during workspace verification does not send a Default prompt at High", async () => {
  // The send carries Default; nothing learned while the workspace is checked may change that.
  const store = new StateStore(await mkdtemp(join(dir, "effort-verify-")));
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, claudeChatDefaults: {} });
  const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation" }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  let verify = Promise.resolve(true);
  const chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd: root }), () => verify);
  const watchId = crypto.randomUUID();
  const read = () => chats.view({ ...target, watchId });
  const reserve = (text: string, effort: "default" | "high") => {
    const { generation } = read();
    const attempt = store.write(() => chats.reserve({ ...target, generation, text, effort }, crypto.randomUUID()));
    expect(attempt.receipt.status).toBe("accepted");
    attempt.dispatch?.();
  };
  const models = Promise.withResolvers<typeof effortModels>();
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: () => models.promise }); };
  // The workspace list confirms the first send's High; the live list stays pending.
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => effortModels });
  };
  try {
    read();
    chats.requestCommands({ ...target, watchId }, 0);
    while (!read().availableModels?.length) await drain();
    reserve("At high", "high");
    const first = await nextQuery(0);
    expect(first.options.effort).toBe("high");
    const prompt = (await first.nextPrompt())!;
    first.init();
    first.echo(prompt);
    first.result();
    await drain();
    fake.save(first.options.sessionId!, root, []);

    const checked = Promise.withResolvers<boolean>();
    verify = checked.promise;
    fake.onQuery = () => {};
    reserve("At default", "default");
    await drain();
    models.resolve(effortModels);
    await drain();
    checked.resolve(true);
    const restarted = await nextQuery(1);
    expect(first.closed).toBe(true);
    expect(restarted.options.effort).toBeUndefined();
    expect((await restarted.nextPrompt())?.message.content).toBe("At default");
    expect(first.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
  } finally {
    await chats.close();
    await service.close();
    store.close();
  }
});

const autoPickerModels = [
  { value: "default", displayName: "Default", resolvedModel: "claude-haiku-5-5", description: "", supportsAutoMode: false },
  { value: "claude-opus-5-2-20261201", displayName: "Opus 5.2", description: "" },
  { value: "sonnet-next", displayName: "Sonnet 5.10", description: "", supportsAutoMode: true },
  { value: "claude-3-7-sonnet-20250219", displayName: "Claude 3.7 Sonnet", description: "" },
  { value: "claude-fable-5-2", displayName: "Fable 5.2", description: "" },
  { value: "claude-sonnet-5-9", displayName: "Sonnet 5.9", description: "" },
  { value: "opus", displayName: "Opus", resolvedModel: "global.anthropic.claude-opus-5-5[1m]", description: "", supportsAutoMode: true },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" },
  { value: "other", displayName: "Provider experimental", description: "" },
];

function offerAutoPickerModels() {
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => autoPickerModels });
  };
}

test("the catalog chooses the newest model before applying the menu limit", () => {
  const older = Array.from({ length: CHAT_MODEL_LIMIT }, (_, version) => ({
    value: `claude-synthetic-1-${version}`, displayName: `Synthetic 1.${version}`,
  }));
  const newest = { value: "claude-synthetic-2", displayName: "Synthetic 2", supportsAutoMode: true };
  const unknown = { value: "experimental", displayName: "Experimental" };
  const catalog = providerModels([...older, newest, unknown]);
  expect(catalog?.latest.map(({ id }) => id)).toEqual([newest.value, unknown.value]);
  expect(selectedProviderModel(catalog, newest.value)?.supportsAutoMode).toBe(true);
  expect(selectedProviderModel(catalog, older[0]!.value)?.label).toBe(older[0]!.displayName);
});

test("effort levels come from the SDK's model rows and follow aliases", () => {
  const catalog = providerModels([
    { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" },
    { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true,
      supportedEffortLevels: ["low", "medium", "high", "xhigh", "max", "high", "minimal"] },
    { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-5-5", description: "" },
    { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "", supportsEffort: false,
      supportedEffortLevels: ["low"] },
    { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true, supportedEffortLevels: [] },
  ]);
  const levels = ["low", "medium", "high", "xhigh", "max"] as const;
  expect(catalog?.latest.find(({ id }) => id === "claude-opus-5-5")?.effortLevels).toEqual([...levels]);
  expect(selectedProviderModel(catalog)?.effortLevels).toEqual([...levels]);
  expect(selectedProviderModel(catalog, "opus")?.effortLevels).toEqual([...levels]);
  expect(selectedProviderModel(catalog, "claude-haiku-5-5")?.effortLevels).toBeUndefined();
  expect(selectedProviderModel(catalog, "claude-sonnet-5-5")?.effortLevels).toBeUndefined();
});

test("an alias that says it takes no effort does not inherit its canonical model's levels", () => {
  const canonical = { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true,
    supportedEffortLevels: ["low", "high"] };
  for (const alias of [
    { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "", supportsEffort: false },
    { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "", supportsEffort: true,
      supportedEffortLevels: [] },
  ]) {
    const catalog = providerModels([alias, canonical]);
    expect(selectedProviderModel(catalog)?.effortLevels).toBeUndefined();
    expect(selectedProviderModel(catalog, "default")?.effortLevels).toBeUndefined();
    expect(selectedProviderModel(catalog, "claude-opus-5-5")?.effortLevels).toEqual(["low", "high"]);
  }
  // A list without the flag is authoritative too, empty or not.
  for (const supportedEffortLevels of [[], ["low"]]) {
    const listed = providerModels([{ value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "",
      supportedEffortLevels }, canonical]);
    expect(selectedProviderModel(listed)?.effortLevels).toEqual(supportedEffortLevels.length ? ["low"] : undefined);
  }
  // A row that says nothing about effort still takes its canonical model's levels.
  const silent = providerModels([{ value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" }, canonical]);
  expect(selectedProviderModel(silent)?.effortLevels).toEqual(["low", "high"]);
});

test("a stored effort level is read back and an unknown one is dropped", () => {
  expect(readStoredChatSettings({ model: "opus", effort: "xhigh" })).toEqual({ model: "opus", effort: "xhigh" });
  expect(readStoredChatSettings({ effort: "max" })).toEqual({ effort: "max" });
  expect(readStoredChatSettings({ model: "gpt-a", effort: "ultra" })).toEqual({ model: "gpt-a", effort: "ultra" });
  expect(readStoredChatSettings({ model: "opus", effort: "future-level" })).toEqual({ model: "opus" });
  expect(readStoredChatSettings({ effort: "future-level" })).toBeUndefined();
  expect(readStoredChatSettings({ effort: "medium", ultracode: true })).toEqual({ effort: "medium", ultracode: true });
  expect(readStoredChatSettings({ ultracode: false })).toEqual({ ultracode: false });
  expect(readStoredChatSettings({ ultracode: "on" })).toBeUndefined();
});

test("the live SDK model shortlist retains unknown rows and a hidden older saved model", async () => {
  offerAutoPickerModels();
  const { peer, target, ready, send } = await create();
  const catalog = ready.availableModels?.length ? ready : await view(peer, (frame) => !!frame.availableModels?.length);
  expect(catalog.availableModels?.map(({ id, label }) => [id, label])).toEqual([
    ["default", "Default"], ["opus", "Opus 5.5"], ["sonnet-next", "Sonnet 5.10"],
    ["claude-fable-5-2", "Fable 5.2"], ["claude-haiku-5-5", "Haiku 5.5"], ["other", "Provider experimental"],
  ]);

  peer.socket.close();
  const olderModel = autoPickerModels[1]!.value;
  writeStoredChatSettings(target.sessionId, { model: olderModel });
  const reopened = await connect();
  const saved = await watch(reopened.peer, target);
  expect(saved.settings?.model).toBe(olderModel);
  expect(saved.selectedModel).toMatchObject({ id: olderModel, label: "Opus 5.2" });
  expect(saved.availableModels?.some(({ id }) => id === olderModel)).toBe(false);
  expect((await reopened.peer.command(send("Use the saved model"))).status).toBe("accepted");
  expect((await nextQuery()).options.model).toBe(olderModel);
});

test("an eligible Auto mode reaches cold and warm Claude queries and falls back after a model switch", async () => {
  offerAutoPickerModels();
  const { peer, welcome, target, ready, send } = await create();
  if (!ready.availableModels?.length) await view(peer, (frame) => !!frame.availableModels?.length);
  const configure = (patch: { model: string } | { mode: "default" | "auto" }) => peer.command({
    ...command("chat.configure", { ...target, generation: ready.generation, ...patch }), serverLaunchId: welcome.serverLaunchId,
  });
  expect(await configure({ mode: "auto" })).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect((await configure({ model: "opus" })).status).toBe("applied");
  expect((await configure({ mode: "auto" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.mode === "auto" && frame.selectedModel?.supportsAutoMode === true);

  const cold = await peer.command(send("Cold Auto prompt"));
  const query = await nextQuery();
  expect(query.options).toMatchObject({ model: "opus", permissionMode: "auto" });
  query.init();
  query.echo((await query.nextPrompt())!);
  query.emit({ type: "system", subtype: "status", status: null, permissionMode: "default" });
  query.result();
  await view(peer, (frame) => frame.turn?.id === cold.result?.turnId && frame.turn?.outcome === "completed");

  const warm = await peer.command(send("Warm Auto prompt"));
  const warmPrompt = (await query.nextPrompt())!;
  expect(warmPrompt.message.content).toBe("Warm Auto prompt");
  expect(query.modeChanges).toEqual(["auto"]);
  expect(await configure({ model: "claude-fable-5-2" })).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(query.modeChanges).toEqual(["auto"]);
  query.echo(warmPrompt);
  query.result();
  await view(peer, (frame) => frame.turn?.id === warm.result?.turnId && frame.turn?.outcome === "completed");
  expect((await configure({ model: "claude-fable-5-2" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-fable-5-2" && frame.settings.mode === "default");
  expect(query.modeChanges).toEqual(["auto", "default"]);

  expect((await peer.command(send("Fallback prompt"))).status).toBe("accepted");
  expect((await query.nextPrompt())?.message.content).toBe("Fallback prompt");
  expect(query.modelChanges).toEqual(["claude-fable-5-2"]);
  expect(query.modeChanges).toEqual(["auto", "default", "default"]);
});

test("Claude applies an idle mode change before the next send and persists model and mode", async () => {
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models: pickerModels, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  const { peer, welcome, target, ready, send } = await create();
  const catalog = ready.availableModels?.length ? ready : await view(peer, (frame) => !!frame.availableModels?.length);
  expect(catalog.availableModels).toEqual([{ id: "opus", label: "Opus" }]);
  const configure = (patch: { model: string } | { mode: "plan" }) => ({
    ...command("chat.configure", { ...target, generation: ready.generation, ...patch }), serverLaunchId: welcome.serverLaunchId,
  });

  await peer.command(send("First"));
  const first = await nextQuery();
  expect(first.options.model).toBeUndefined();
  expect(first.options.permissionMode).toBe("default");
  first.init();
  first.echo((await first.nextPrompt())!);
  const bypass = configure({ mode: "plan" });
  peer.socket.send(JSON.stringify({ ...bypass, args: { ...bypass.args, mode: "bypassPermissions" } }));
  expect(await peer.take("command.ack")).toMatchObject({ commandId: bypass.commandId, status: "rejected", code: "INVALID_COMMAND" });
  expect((await peer.command(configure({ model: "unknown" }))).code).toBe("INVALID_COMMAND");
  expect((await peer.command({ ...configure({ mode: "plan" }), serverLaunchId: crypto.randomUUID() })).code).toBe("WRONG_LAUNCH");
  expect((await peer.command(configure({ model: "opus" }))).status).toBe("applied");
  expect(await peer.command(configure({ mode: "plan" }))).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(first.modelChanges).toEqual([]);
  expect(first.modeChanges).toEqual([]);
  first.result();
  await view(peer, (frame) => !!frame.turn && frame.turn.outcome !== "running");
  expect((await peer.command(configure({ mode: "plan" }))).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "opus" && frame.settings.mode === "plan");
  expect(first.modeChanges).toEqual(["plan"]);

  const other = await create();
  expect(other.ready.settings).toBeUndefined();
  for (const result of [undefined, { mode: "default" }] as const) {
    const refused = await send("Keep this draft");
    first.setPermissionMode = async () => result;
    await peer.command(refused);
    expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  }
  first.setPermissionMode = async (mode) => { first.modeChanges.push(mode); return { mode }; };
  await peer.command(send("Second"));
  const second = (await first.nextPrompt())!;
  expect(second.message.content).toBe("Second");
  expect(first.modelChanges).toEqual(["opus"]);
  expect(first.modeChanges).toEqual(["plan", "plan"]);
  first.echo(second);
  first.result();
  await view(peer, (frame) => !!frame.turn && frame.turn.outcome !== "running");

  fake.save(first.options.sessionId!, root, []);
  await launch.stop();
  await start();
  const restarted = await connect();
  const reopened = await watch(restarted.peer, target);
  expect(reopened.settings).toEqual({ model: "opus", mode: "plan" });
  const third = command("chat.send", { effort: "default", ...target, generation: reopened.generation, text: "Third" });
  expect((await restarted.peer.command({ ...third, serverLaunchId: restarted.welcome.serverLaunchId })).status).toBe("accepted");
  const resumed = await nextQuery(1);
  expect(resumed.options).toMatchObject({ model: "opus", permissionMode: "plan", resume: first.options.sessionId });
  expect((await resumed.nextPrompt())?.message.content).toBe("Third");
});

const allEffort: ("low" | "medium" | "high" | "xhigh" | "max")[] = ["low", "medium", "high", "xhigh", "max"];
const effortModels = [
  { value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true, supportedEffortLevels: allEffort },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" },
];

type EffortPatch = { model: string } | { effort: "default" | "low" | "medium" | "high" | "xhigh" | "max" } | { ultracode: boolean };

async function effortChat(ultracodeAvailable?: boolean) {
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => effortModels });
    if (ultracodeAvailable !== undefined) {
      query.getSettings = async () => ultracodeSettings(ultracodeAvailable);
    }
  };
  const chat = await create();
  const ready = (frame: View) => !!frame.availableModels?.length &&
    (ultracodeAvailable === undefined || frame.ultracodeAvailable === ultracodeAvailable);
  if (!ready(chat.ready)) await view(chat.peer, ready);
  const configure = async (patch: EffortPatch) => {
    const { generation } = await watch(chat.peer, chat.target);
    return chat.peer.command({
      ...command("chat.configure", { ...chat.target, generation, ...patch }),
      serverLaunchId: chat.welcome.serverLaunchId,
    });
  };
  // A send as the browser builds it: carrying the effort the chat's current view shows (shownEffort).
  const send = async (text: string) => {
    const shown = await watch(chat.peer, chat.target);
    const effort = shownEffort(shown.settings, shown.selectedModel, shown.availableModels);
    const built = chat.send(text);
    return { ...built, args: { ...built.args, generation: shown.generation, effort } };
  };
  // Sends one prompt and answers it on the query that takes it; returns that prompt.
  const turn = async (text: string, query: FakeQuery | (() => Promise<FakeQuery>), during?: (query: FakeQuery) => void) => {
    const accepted = await chat.peer.command(await send(text));
    expect(accepted.status).toBe("accepted");
    const target = typeof query === "function" ? await query() : query;
    const prompt = (await target.nextPrompt())!;
    expect(prompt.message.content).toBe(text);
    target.init();
    target.echo(prompt);
    during?.(target);
    target.final(`reply-${text}`, { type: "text", text: "OK" });
    target.result();
    await view(chat.peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed");
    return target;
  };
  return { ...chat, configure, turn, send };
}

function ultracodeSettings(available: boolean, enabled = false, requested = enabled) {
  return { applied: { ultracode: enabled, ultracodeAvailable: available, ultracodeRequested: requested } };
}

function lastUltracodeRequest(query: FakeQuery) {
  return query.flagChanges.findLast(({ ultracode }) => ultracode !== undefined)?.ultracode === true;
}

test("switch off: turning off after /model haiku also disables the request on Sonnet", async () => {
  let typedModel: string | undefined;
  fake.onQuery = (query) => {
    const setModel = query.setModel.bind(query);
    query.setModel = async (model) => {
      typedModel = undefined;
      await setModel(model);
    };
    query.getSettings = async () => {
      const available = typedModel !== "haiku";
      const requested = lastUltracodeRequest(query);
      return ultracodeSettings(available, available && requested, requested);
    };
  };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Ultracode on", () => nextQuery());
  await turn("/model haiku", query, () => { typedModel = "haiku"; });
  expect((await watch(peer, target)).ultracodeAvailable).toBe(false);
  expect((await configure({ ultracode: false })).status).toBe("applied");
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await turn("Ultracode off on Sonnet", query, () => {
    expect(typedModel).toBeUndefined();
    expect(lastUltracodeRequest(query)).toBe(false);
  });
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: false }]);
});

test("switch off: turning off after /model opus clears a refused request even if readback hangs", async () => {
  const reading = Promise.withResolvers<void>();
  const readingOff = Promise.withResolvers<void>();
  let supported = false;
  fake.onQuery = (query) => {
    query.getSettings = async () => {
      const requested = lastUltracodeRequest(query);
      if (supported) {
        (requested ? reading : readingOff).resolve();
        return new Promise(() => {});
      }
      return ultracodeSettings(false, false, requested);
    };
  };
  const { peer, configure, send, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Model refuses Ultracode", () => nextQuery());
  await turn("/model opus", query, () => { supported = true; });
  await reading.promise;
  expect((await configure({ ultracode: false })).status).toBe("applied");
  expect((await peer.command(await send("Off even with no readback"))).status).toBe("accepted");
  const prompt = query.nextPrompt();
  await Promise.race([readingOff.promise, prompt]);
  clock.advance(750);
  expect((await prompt)?.message.content).toBe("Off even with no readback");
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: false }]);
});

test("switch off: a rejected enable on a new model clears the old request and reports the refusal", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => {
      const available = query.modelChanges.length > 0;
      const requested = lastUltracodeRequest(query);
      return ultracodeSettings(available, available && requested, requested);
    };
  };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Unavailable on the first model", () => nextQuery());
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  const apply = query.applyFlagSettings.bind(query);
  query.applyFlagSettings = async (flags) => {
    if (flags.ultracode === true) throw new Error("New model rejected enable");
    await apply(flags);
  };
  await turn("The new model could not turn Ultracode on", query);
  const shown = await watch(peer, target);
  expect(shown.ultracodeAvailable).toBe(true);
  expect(shown.ultracodeRefused).toBe(true);
  expect(notices(shown).filter((notice) => notice === "Claude did not turn on Ultracode.")).toHaveLength(2);
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: false }]);
});

test("switch off: the next send disables an unconfirmed enable whose fallback failed", async () => {
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, lastUltracodeRequest(query)); };
  const { peer, configure, send, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Start with Ultracode on", () => nextQuery());
  const apply = query.applyFlagSettings.bind(query);
  const attempts: Parameters<FakeQuery["applyFlagSettings"]>[0]["ultracode"][] = [];
  query.applyFlagSettings = async (flags) => {
    attempts.push(flags.ultracode);
    if (flags.ultracode === false && attempts.length === 2) throw new Error("Fallback disable failed");
    await apply(flags);
  };
  query.getSettings = async () => lastUltracodeRequest(query) ? { applied: { ultracodeAvailable: true } }
    : ultracodeSettings(true, lastUltracodeRequest(query));
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  const request = await send("Hold the unconfirmed enable");
  expect((await peer.command(request)).status).toBe("accepted");
  expect((await settle(peer, request.commandId)).status).toBe("rejected");
  await turn("Turn off and deliver the next prompt", query);
  expect(attempts).toEqual([true, false, true, false]);
  expect(lastUltracodeRequest(query)).toBe(false);
});

test("switch off: a reserved turn keeps its choice through the default-model fallback in send", async () => {
  const store = new StateStore(await mkdtemp(join(dir, "ultracode-send-")));
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), {
    claude: fake, claudeChatDefaults: { model: "opus", effort: "medium", ultracode: true },
  });
  const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation" }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  const chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd: root }), async () => true);
  const auth = Promise.withResolvers<AuthStatus>();
  fake.auth = () => auth.promise;
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [effortModels[2]!], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
  };
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, true); };
  const watchId = crypto.randomUUID();
  try {
    const { generation } = chats.view({ ...target, watchId });
    const attempt = store.write(() => chats.reserve({ ...target, generation, text: "Use the reserved choice", effort: "medium" },
      crypto.randomUUID()));
    expect(attempt.receipt.status).toBe("accepted");
    attempt.dispatch?.();
    chats.requestCommands({ ...target, watchId }, 0);
    await (await fake.probe(0)).nextPrompt();
    await drain();
    const session = store.get("session", target.sessionId)!;
    store.write(() => store.put({ entity: "session", value: { ...session, chatSettings: { ...session.chatSettings, ultracode: false } } }));
    auth.resolve(fake.signIn);
    const query = await nextQuery();
    expect((await query.nextPrompt())?.message.content).toBe("Use the reserved choice");
    expect(query.options.model).toBeUndefined();
    expect(query.flagChanges).toEqual([{ ultracode: true }]);
    expect(store.get("session", target.sessionId)?.chatSettings).toEqual({ ultracode: false });
  } finally {
    auth.resolve(fake.signIn);
    await chats.close();
    await service.close();
    store.close();
  }
});

test("switch off: a changed workspace cannot publish its probe's commands at the deadline", async () => {
  const catalogs = new WorkspaceCommandCatalog(fake, clock, () => true);
  const started = Promise.withResolvers<void>();
  const settingsRequested = Promise.withResolvers<void>();
  fake.onProbe = (query) => {
    query.initializationResult = async () => {
      await started.promise;
      return { commands: [{ name: "stale-command", description: "", argumentHint: "" }], models: [],
        agents: [], output_style: "default", available_output_styles: [], account: {} };
    };
    query.getSettings = () => { settingsRequested.resolve(); return new Promise(() => {}); };
  };
  try {
    catalogs.request({}, { cwd: root, order: 0, eligible: () => true,
      verify: async () => await realpath(root) === root });
    const probe = await fake.probe(0);
    await drain();
    clock.advance(24_750);
    started.resolve();
    await settingsRequested.promise;
    const moved = join(dir, "moved-before-probe-deadline");
    await rename(root, moved);
    await symlink(moved, root);
    clock.advance(250);
    await probe.nextPrompt();
    const deadline = performance.now() + 1_000;
    while (!catalogs.get(root) && performance.now() < deadline) await Bun.sleep(10);
    expect(probe.closed).toBe(true);
    expect(catalogs.get(root)).toMatchObject({ state: "failed", rows: [] });
  } finally {
    await catalogs.close();
  }
});

test.each(["commands", "init"] as const)("switch start: a slow probe can report Ultracode after %s", async (source) => {
  const started = Promise.withResolvers<void>();
  fake.onProbe = (probe) => {
    if (source === "commands") {
      probe.initializationResult = async () => {
        await started.promise;
        return {
          commands: [{ name: "slow-command", description: "", argumentHint: "" }], models: [],
          agents: [], output_style: "default", available_output_styles: [], account: {},
        };
      };
    }
    probe.getSettings = async () => {
      await started.promise;
      return ultracodeSettings(true);
    };
  };
  const { peer, ready, target } = await create();
  const probe = await fake.probe(0);
  await drain();
  clock.advance(5_000);
  await drain();
  if (source === "init") probeCatalog(probe, "slow-command");
  started.resolve();
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "slow-command" }]);
  expect((await watch(peer, target)).ultracodeAvailable).toBe(true);
});

test.each([5_000, 24_750])("switch start: commands survive a hanging settings read after %d ms of startup", async (startup) => {
  const started = Promise.withResolvers<void>();
  const settingsRequested = Promise.withResolvers<number>();
  fake.onProbe = (probe) => {
    probe.initializationResult = async () => {
      await started.promise;
      return {
        commands: [{ name: "quick-command", description: "", argumentHint: "" }], models: [],
        agents: [], output_style: "default", available_output_styles: [], account: {},
      };
    };
    probe.getSettings = () => {
      settingsRequested.resolve(clock.now());
      return new Promise(() => {});
    };
  };
  const { peer, ready } = await create();
  const probe = await fake.probe(0);
  const spawnedAt = clock.now();
  await drain();
  clock.advance(startup);
  await drain();
  started.resolve();
  expect(await settingsRequested.promise).toBe(spawnedAt + startup);
  await drain();
  const budget = Math.min(750, 25_000 - startup);
  clock.advance(budget - 1);
  await drain();
  expect(probe.closed).toBe(false);
  clock.advance(1);
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "quick-command" }]);
});

test("switch fixes: a failed workspace refresh keeps availability", async () => {
  const catalogs = new WorkspaceCommandCatalog(fake, clock, () => true);
  const request = { cwd: root, order: 0, eligible: () => true, verify: async () => true };
  fake.onProbe = (probe) => {
    probeCatalog(probe, "known-command");
    probe.getSettings = async () => ultracodeSettings(true);
  };
  try {
    catalogs.request({}, request);
    await (await fake.probe(0)).nextPrompt();
    await drain();
    expect(catalogs.get(root)?.state).toBe("ready");
    expect(catalogs.ultracodeAvailable(root)).toBe(true);
    fake.onProbe = (probe) => { probe.getSettings = async () => { throw new Error("No settings"); }; };
    catalogs.request({}, { ...request, refresh: true });
    const refresh = await fake.probe(1);
    clock.advance(26_000);
    await refresh.nextPrompt();
    await drain();
    expect(catalogs.get(root)?.state).toBe("failed");
    expect(catalogs.ultracodeAvailable(root)).toBe(true);
  } finally {
    await catalogs.close();
  }
});

test("switch fixes: a never-touched warm chat can change effort and model without waiting on Ultracode", async () => {
  const { configure, turn } = await effortChat(true);
  const query = await turn("Start without Ultracode", () => nextQuery(0));
  query.getSettings = () => new Promise(() => {});
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  await turn("Only effort changes", query);
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await turn("Only model changes", query);
  expect(query.flagChanges).toEqual([
    { effortLevel: "medium", maxEffortLevel: "medium" }, { effortLevel: "medium", maxEffortLevel: "medium" },
  ]);
});

test.each([false, true])("switch fixes: started off with saved %s survives a hanging settings read", async (enabled) => {
  fake.onQuery = (query) => { query.getSettings = () => new Promise(() => {}); };
  const { peer, target, configure, send } = await effortChat(true);
  expect((await configure({ ultracode: enabled })).status).toBe("applied");
  const request = await send("Send with Ultracode off");
  expect((await peer.command(request)).status).toBe("accepted");
  const query = await nextQuery();
  const prompt = query.nextPrompt();
  for (let i = 0; i < 3; i++) {
    await drain();
    clock.advance(1_000);
  }
  // Also lets the old, outer settings deadline run so that a regression gives an assertion.
  await drain();
  clock.advance(10_000);
  expect((await prompt)?.message.content).toBe("Send with Ultracode off");
  expect(query.flagChanges).toEqual(enabled ? [{ ultracode: true }, { ultracode: false }] : []);
  const shown = await watch(peer, target);
  expect(notices(shown)).toEqual(enabled ? ["Claude did not turn on Ultracode."] : []);
});

test("switch fixes: a rejected enable retries the effort ceiling and sends once with a notice", async () => {
  fake.onQuery = (query) => {
    const apply = query.applyFlagSettings.bind(query);
    query.applyFlagSettings = async (flags) => {
      if (flags.ultracode === true) throw new Error("Rejected enable");
      await apply(flags);
    };
  };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Use the ceiling even when Ultracode is refused", () => nextQuery(0));
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  expect(notices(await watch(peer, target))).toContain("Claude did not turn on Ultracode.");
});

test("switch fixes: a model that reports unavailable gets one attempt and the saved choice can be cleared", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => {
      const available = !query.modelChanges.includes("claude-sonnet-5-5");
      return ultracodeSettings(available, available && query.flagChanges.at(-1)?.ultracode === true);
    };
  };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("On a supported model", () => nextQuery());
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await turn("Model-only change", query);
  expect((await configure({ effort: "high" })).status).toBe("applied");
  await turn("Effort-only change on the unsupported model", query);
  const shown = await watch(peer, target);
  expect(shown.ultracodeAvailable).toBe(false);
  expect(notices(shown).filter((notice) => notice === "Claude did not turn on Ultracode.")).toHaveLength(1);
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: true }, { effortLevel: "high", maxEffortLevel: "high" }]);
  expect(shown.settings?.ultracode).toBe(true);
  expect((await configure({ ultracode: false })).status).toBe("applied");
  expect((await watch(peer, target)).settings?.ultracode).toBe(false);
  await turn("Clear the request left in the CLI", query);
  expect(query.flagChanges.at(-1)).toEqual({ ultracode: false });
});

test("switch fixes: model success followed by failed flags forces another application", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => ultracodeSettings(true, query.flagChanges.at(-1)?.ultracode === true);
  };
  const { peer, configure, send, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("On before the model change", () => nextQuery());
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  const apply = query.applyFlagSettings.bind(query);
  query.applyFlagSettings = async () => { throw new Error("Flag layer unavailable"); };
  const request = await send("Keep this while Ultracode is unconfirmed");
  expect((await peer.command(request)).status).toBe("accepted");
  expect((await settle(peer, request.commandId)).status).toBe("rejected");
  query.applyFlagSettings = apply;
  await turn("Retry the flags on the new model", query);
  expect(query.modelChanges).toEqual(["claude-sonnet-5-5"]);
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: true }]);
});

test("switch fixes: a warm effort-only change keeps Ultracode in the ceiling request", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => ultracodeSettings(true, query.flagChanges.at(-1)?.ultracode === true);
  };
  const { configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Ultracode at Default", () => nextQuery());
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  await turn("Only switch to Medium", query);
  expect(query.modelChanges).toEqual([]);
  expect(query.flagChanges.at(-1)).toEqual({ ultracode: true, effortLevel: "medium", maxEffortLevel: "medium" });
});

test("switch fixes: a late background settings read cannot overwrite a flag acknowledgment", async () => {
  const older = Promise.withResolvers<unknown>();
  fake.onQuery = (query) => {
    query.getSettings = () => query.flagChanges.length === 0 ? older.promise
      : Promise.resolve(ultracodeSettings(true, true));
  };
  const { peer, target, configure, turn } = await effortChat(true);
  const query = await turn("Start the background read", () => nextQuery());
  expect((await configure({ ultracode: true })).status).toBe("applied");
  await turn("Apply and confirm Ultracode", query);
  older.resolve(ultracodeSettings(false, false));
  await drain();
  expect((await watch(peer, target)).ultracodeAvailable).toBe(true);
  await turn("The confirmed state holds", query);
  expect(query.flagChanges).toEqual([{ ultracode: true }]);
});

test("switch fixes: a disable that reads back as on keeps the prompt unsent", async () => {
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, true); };
  const { peer, configure, send, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Start with Ultracode on", () => nextQuery());
  expect((await configure({ ultracode: false })).status).toBe("applied");
  const request = await send("Keep this draft");
  expect((await peer.command(request)).status).toBe("accepted");
  expect((await settle(peer, request.commandId)).status).toBe("rejected");
  expect(query.flagChanges.at(-1)).toEqual({ ultracode: false });
});

test("switch fixes: typing /model clears the old refusal and reads the new model", async () => {
  let changed = false;
  let reads = 0;
  fake.onQuery = (query) => {
    query.getSettings = async () => { reads++; return ultracodeSettings(changed, changed); };
  };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Initial model refuses Ultracode", () => nextQuery());
  expect(await watch(peer, target)).toMatchObject({ ultracodeAvailable: false, ultracodeRefused: true });
  const before = reads;
  await turn("/model sonnet", query, () => { changed = true; });
  const shown = await watch(peer, target);
  expect(reads).toBe(before + 1);
  expect(shown.ultracodeAvailable).toBe(true);
  expect(shown.ultracodeRefused).toBeUndefined();
  expect(shown.settings?.ultracode).toBe(true);
});

test("switch fixes: flipping the saved choice allows a retry after a refusal", async () => {
  let enabled = false;
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, enabled); };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Claude refuses the first attempt", () => nextQuery());
  expect(notices(await watch(peer, target))).toContain("Claude did not turn on Ultracode.");
  expect((await configure({ ultracode: false })).status).toBe("applied");
  expect((await configure({ ultracode: true })).status).toBe("applied");
  expect((await watch(peer, target)).ultracodeRefused).toBeUndefined();
  enabled = true;
  await turn("Claude accepts the new attempt", query);
  expect(query.flagChanges.filter(({ ultracode }) => ultracode === true)).toHaveLength(2);
  expect((await watch(peer, target)).settings?.ultracode).toBe(true);
});

test("switch fixes: dropping the unavailable Lanehouse default keeps the saved Ultracode choice", async () => {
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [effortModels[2]!], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
  };
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, true); };
  const { peer, ready, target, send } = await create();
  await commandCatalog(peer, ready.watchId, "ready");
  writeStoredChatSettings(target.sessionId, { model: "opus", effort: "medium", ultracode: true });
  const shown = await watch(peer, target);
  expect(shown.settings).toEqual({ ultracode: true });
  expect((await peer.command(send("Keep the choice with the provider's model"))).status).toBe("accepted");
  const query = await nextQuery();
  expect((await query.nextPrompt())?.message.content).toBe("Keep the choice with the provider's model");
  expect(query.flagChanges).toEqual([{ ultracode: true }]);
});

test("Ultracode: a cold chat starts off before its workspace reports availability", async () => {
  const { peer, send } = await create();
  expect((await peer.command(send("Keep Ultracode off"))).status).toBe("accepted");
  const query = await nextQuery();
  expect(query.options.settings).toHaveProperty("ultracode", false);
  expect((await query.nextPrompt())?.message.content).toBe("Keep Ultracode off");
});

test("Ultracode: the first prompt waits for readback of the choice sent with the effort ceiling", async () => {
  const readback = Promise.withResolvers<unknown>();
  fake.onQuery = (query) => { query.getSettings = () => readback.promise; };
  const { peer, configure, send } = await effortChat(true);
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  expect((await configure({ ultracode: true })).status).toBe("applied");
  expect((await peer.command(await send("Wait for Ultracode"))).status).toBe("accepted");
  const query = await nextQuery(0);
  let delivered = false;
  const prompt = query.nextPrompt().then((value) => { delivered = true; return value; });
  await drain();
  expect(delivered).toBe(false);
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium", ultracode: true }]);
  readback.resolve(ultracodeSettings(true, true));
  expect((await prompt)?.message.content).toBe("Wait for Ultracode");
});

test("Ultracode: a refusal shows the switch off and the message still sends", async () => {
  fake.onQuery = (query) => { query.getSettings = async () => ultracodeSettings(true, false, true); };
  const { peer, target, configure, turn } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const query = await turn("Send even if Ultracode is off", () => nextQuery(0));
  const done = await watch(peer, target);
  expect(query.flagChanges).toEqual([{ ultracode: true }]);
  expect(done.settings?.ultracode).toBe(true);
  expect(done.ultracodeRefused).toBe(true);
  expect(notices(done)).toContain("Claude did not turn on Ultracode.");
});

test("Ultracode: a warm retry verifies the setting again after an unconfirmed enable", async () => {
  const { peer, configure, send, turn } = await effortChat(true);
  const query = await turn("Start with Ultracode off", () => nextQuery(0));
  const apply = query.applyFlagSettings.bind(query);
  query.applyFlagSettings = async (settings) => {
    if (settings.ultracode === false) throw new Error("Could not turn Ultracode off");
    await apply(settings);
  };
  query.getSettings = async () => query.flagChanges.length === 1
    ? { applied: { ultracodeAvailable: true } } : ultracodeSettings(true, true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const first = await send("Hold while Ultracode is unconfirmed");
  expect((await peer.command(first)).status).toBe("accepted");
  expect((await settle(peer, first.commandId)).status).toBe("rejected");

  await turn("Confirm Ultracode before retry", query);
  expect(query.flagChanges).toEqual([{ ultracode: true }, { ultracode: true }]);
});

test("Ultracode: a warm model switch can reveal availability on its own CLI", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => ultracodeSettings(query.modelChanges.includes("claude-sonnet-5-5"));
  };
  const { peer, target, configure, turn } = await effortChat(false);
  const query = await turn("Ultracode unavailable", () => nextQuery(0));
  expect((await watch(peer, target)).ultracodeAvailable).toBe(false);
  expect((await configure({ ultracode: true })).status).toBe("rejected");
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await turn("Model with Ultracode", query);
  const shown = await watch(peer, target);
  expect(shown.ultracodeAvailable).toBe(true);
  expect(fake.queries).toHaveLength(1);
});

test("Ultracode: changing it during a reply affects the queued message at delivery", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => ultracodeSettings(true, query.flagChanges.at(-1)?.ultracode === true);
  };
  const { peer, target, configure, send, welcome } = await effortChat(true);
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const request = await send("First reply");
  expect((await peer.command(request)).status).toBe("accepted");
  const query = await nextQuery(0);
  const first = (await query.nextPrompt())!;
  query.init();
  query.echo(first);
  const queued = command("chat.queue", { ...target, generation: request.args.generation, effort: "medium", text: "Queued reply" });
  expect((await peer.command({ ...queued, serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
  expect((await configure({ ultracode: false })).status).toBe("applied");
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium", ultracode: true }]);
  query.result();
  expect((await query.nextPrompt())?.message.content).toBe("Queued reply");
  expect(query.flagChanges).toEqual([
    { effortLevel: "medium", maxEffortLevel: "medium", ultracode: true },
    { ultracode: false },
  ]);
});

test("Ultracode: the saved choice reaches a new model, a fresh context and a restarted server", async () => {
  fake.onQuery = (query) => {
    query.getSettings = async () => ultracodeSettings(true, query.flagChanges.at(-1)?.ultracode === true);
  };
  const { peer, target, configure, turn, welcome } = await effortChat(true);
  expect((await configure({ ultracode: true })).status).toBe("applied");
  const first = await turn("Start with Ultracode", () => nextQuery(0));
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  expect((await configure({ effort: "high" })).status).toBe("applied");
  await turn("Change model and effort", first);
  expect(first.modelChanges).toContain("claude-sonnet-5-5");
  expect(first.flagChanges).toEqual([{ ultracode: true }, { effortLevel: "high", maxEffortLevel: "high", ultracode: true }]);

  expect((await peer.command(freshAction(welcome, await watch(peer, target)))).status).toBe("applied");
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  const clear = freshSend(welcome, armed, "Fresh context with Ultracode");
  clear.args.effort = "high";
  expect((await peer.command(clear)).status).toBe("accepted");
  const fresh = await nextQuery(1);
  const prompt = (await fresh.nextPrompt())!;
  expect(prompt.message.content).toBe("Fresh context with Ultracode");
  expect(fresh.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high", ultracode: true }]);
  fresh.init();
  fresh.echo(prompt);
  fresh.result();
  await view(peer, (frame) => frame.generation !== armed.generation && frame.turn?.outcome === "completed");
  fake.save(fresh.options.sessionId!, root, []);
  peer.socket.close();
  await launch.stop();
  await start();
  const restarted = await connect();
  const restored = await watch(restarted.peer, target);
  expect(restored.settings?.ultracode).toBe(true);
  const resumed = { ...command("chat.send", { ...target, generation: restored.generation, text: "After restart", effort: "default" }),
    serverLaunchId: restarted.welcome.serverLaunchId };
  expect((await restarted.peer.command(resumed)).status).toBe("accepted");
  const query = await nextQuery(2);
  expect((await query.nextPrompt())?.message.content).toBe("After restart");
  expect(query.flagChanges).toEqual([{ ultracode: true }]);
});

test("effort: a chosen level applies its ceiling live, and Default sends neither", async () => {
  const { configure, turn } = await effortChat();
  const plain = await turn("No level", () => nextQuery(0));
  expect(plain.options.effort).toBeUndefined();
  expect(plain.options.settings).not.toHaveProperty("effortLevel");
  expect(plain.options.settings).not.toHaveProperty("maxEffortLevel");

  const other = await effortChat();
  expect((await other.configure({ effort: "max" })).status).toBe("applied");
  await view(other.peer, (frame) => frame.settings?.effort === "max");
  const started = await other.turn("At max", () => nextQuery(1));
  expect(started.options.effort).toBe("max");
  expect(started.options.settings).not.toHaveProperty("maxEffortLevel");
  expect(started.flagChanges).toEqual([{ effortLevel: "max", maxEffortLevel: "max" }]);
  expect((await configure({ effort: "default" })).status).toBe("applied");
});

function startupEffortModels(query: FakeQuery, userLimit?: "high") {
  const settings = query.options.settings;
  const launchLimit = typeof settings === "object" ? settings.maxEffortLevel : undefined;
  const maximum = launchLimit ?? userLimit;
  const opusLevels = maximum === undefined ? allEffort : allEffort.slice(0, allEffort.indexOf(maximum) + 1);
  // Claude reports the levels allowed at initialization. A later flag update does not change this snapshot.
  Object.assign(query, { supportedModels: async () => effortModels.map((model) =>
    model.value === "claude-opus-5-5" ? { ...model, supportedEffortLevels: opusLevels } : model) });
}

test("effort: Medium lists and accepts every reported Opus level after resume and model change", async () => {
  fake.onQuery = (query) => startupEffortModels(query);
  const { peer, configure, turn, target } = await effortChat();
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  const first = await turn("At medium", () => nextQuery(0));
  await drain();
  expect((await watch(peer, target)).selectedModel?.effortLevels).toEqual(allEffort);
  fake.save(first.options.sessionId!, root, []);
  clock.advance(300_000);
  await drain();
  expect(first.closed).toBe(true);
  const resumed = await turn("Resume at medium", () => nextQuery(1));
  expect(resumed.options.resume).toBe(first.options.sessionId);
  expect(resumed.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  expect((await configure({ model: "claude-opus-5-5" })).status).toBe("applied");
  await turn("Switch to Opus", resumed);
  expect(resumed.modelChanges).toEqual(["claude-opus-5-5"]);
  expect((await watch(peer, target)).selectedModel?.effortLevels).toEqual(allEffort);
  for (const effort of allEffort) {
    expect((await configure({ effort })).status).toBe("applied");
    await turn(`At ${effort}`, resumed);
    expect(resumed.flagChanges.at(-1)).toEqual({ effortLevel: effort, maxEffortLevel: effort });
  }
});

test("effort: Medium preserves the model levels allowed by the user's settings", async () => {
  fake.onQuery = (query) => startupEffortModels(query, "high");
  const { peer, configure, turn, target } = await effortChat();
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  await turn("At medium with user ceiling", () => nextQuery(0));
  await drain();
  expect((await watch(peer, target)).selectedModel?.effortLevels).toEqual(["low", "medium", "high"]);
  expect((await configure({ effort: "high" })).status).toBe("applied");
  expect((await configure({ effort: "xhigh" })).status).toBe("rejected");
});

test("effort: the first prompt waits for the startup ceiling acknowledgement", async () => {
  const initialize = Promise.withResolvers<Awaited<ReturnType<NonNullable<FakeQuery["initializationResult"]>>>>();
  const applied = Promise.withResolvers<void>();
  let flags: FakeQuery["flagChanges"][number] | undefined;
  fake.onQuery = (query) => {
    query.initializationResult = () => initialize.promise;
    query.applyFlagSettings = async (settings) => {
      flags = settings;
      await applied.promise;
    };
  };
  const { peer, configure, send } = await effortChat();
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  expect((await peer.command(await send("Wait for Medium"))).status).toBe("accepted");
  const query = await nextQuery(0);
  let delivered: unknown;
  const prompt = query.nextPrompt().then((value) => { delivered = value; return value; });
  await drain();
  clock.advance(60_000);
  expect(delivered).toBeUndefined();
  expect(flags).toBeUndefined();
  initialize.resolve({ commands: [], models: effortModels, agents: [], output_style: "default", available_output_styles: [], account: {} });
  await drain();
  expect(delivered).toBeUndefined();
  expect(flags).toEqual({ effortLevel: "medium", maxEffortLevel: "medium" });
  clock.advance(20);
  applied.resolve();
  expect((await prompt)?.message.content).toBe("Wait for Medium");
});

function holdStartup(phase: "initialize" | "ceiling") {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  fake.onQuery = (query) => {
    if (phase === "initialize") {
      query.initializationResult = async () => {
        entered.resolve();
        await response.promise;
        return { commands: [], models: effortModels, agents: [], output_style: "default", available_output_styles: [], account: {} };
      };
    }
    const apply = query.applyFlagSettings.bind(query);
    query.applyFlagSettings = async (settings) => {
      if (phase === "ceiling") {
        entered.resolve();
        await response.promise;
      }
      await apply(settings);
    };
  };
  return { entered: entered.promise, response };
}

async function startWithEffort(effort: "medium" | "max", text: string) {
  const chat = await effortChat();
  expect((await chat.configure({ effort })).status).toBe("applied");
  const request = await chat.send(text);
  expect(request.args.effort).toBe(effort);
  const accepted = await chat.peer.command(request);
  expect(accepted.status).toBe("accepted");
  return { ...chat, request, turnId: accepted.result!.turnId!, query: await nextQuery(0) };
}

test.each(["initialize", "ceiling"] as const)("effort: Stop during startup %s keeps the first prompt unsent", async (phase) => {
  const { entered, response } = holdStartup(phase);
  const { peer, target, welcome, request, turnId, query } = await startWithEffort("medium", "Keep this draft");
  await entered;
  const prompt = query.nextPrompt();
  // A CLI can report its session while the control request is still unresolved.
  if (phase === "ceiling") query.init();
  await drain();
  const stop = command("chat.interrupt", { ...target, generation: request.args.generation, turnId });
  const stopping = peer.command({ ...stop, serverLaunchId: welcome.serverLaunchId });
  void stopping.catch(() => {});
  await view(peer, (frame) => frame.turn?.id === turnId && (frame.interrupt === "stopping" || frame.turn.outcome === "cancelled"));
  expect(query.interrupts).toBe(0);
  expect(await stopping).toMatchObject({ status: "applied" });
  response.resolve();
  expect(await prompt).toBeUndefined();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const cancelled = await view(peer, (frame) => frame.turn?.id === turnId && frame.turn.outcome === "cancelled");
  expect(cancelled.entries.some(({ role }) => role === "user")).toBe(false);
  await drain();
  if (phase === "initialize") expect(query.flagChanges).toEqual([]);
});

test("effort: a workspace refresh can withdraw the selected level while the startup ceiling is pending", async () => {
  const { entered, response } = holdStartup("ceiling");
  const { peer, query, request } = await startWithEffort("max", "Keep this draft");
  await entered;
  let delivered: unknown;
  const prompt = query.nextPrompt().then((value) => { delivered = value; return value; });
  const neighbor = await create("Refresh the shared list");
  fake.onProbe = (probe) => {
    Object.assign(probe, { supportedModels: async () => withoutMax });
  };
  neighbor.peer.send({ type: "chat.commands.request", watchId: neighbor.ready.watchId, refresh: true });
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === false);
  response.resolve();
  await drain();
  expect(delivered).toBeUndefined();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await prompt).toBeUndefined();
  expect(notices(await view(peer, (frame) => frame.turn?.outcome === "failed"))).toContain(MAX_NOT_TAKEN);
});

test("effort: a prompt queued during the startup ceiling wait is sent once after the first prompt", async () => {
  const { entered, response } = holdStartup("ceiling");
  const { peer, target, welcome, query, request, turnId } = await startWithEffort("medium", "First prompt");
  await entered;
  let delivered = false;
  const first = query.nextPrompt().then((prompt) => { delivered = true; return prompt; });
  const queued = command("chat.queue", { ...target, generation: request.args.generation, effort: "medium", text: "Queued prompt" });
  expect(await peer.command({ ...queued, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.queue?.items[0]?.preview === "Queued prompt");
  expect(delivered).toBe(false);
  response.resolve();
  const firstPrompt = (await first)!;
  expect(firstPrompt.message.content).toBe("First prompt");
  query.init();
  query.echo(firstPrompt);
  query.result();
  const secondPrompt = (await query.nextPrompt())!;
  expect(secondPrompt.message.content).toBe("Queued prompt");
  query.echo(secondPrompt);
  query.result();
  const done = await view(peer, (frame) => frame.turn?.id !== turnId && frame.turn?.outcome === "completed");
  expect(done.queue?.items ?? []).toEqual([]);
  expect(done.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["First prompt", "Queued prompt"]);
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  expect(fake.queries).toHaveLength(1);
  let extra: unknown;
  void query.nextPrompt().then((prompt) => { extra = prompt; });
  await drain();
  expect(extra).toBeUndefined();
});

test.each(["refused", "unanswered"] as const)("effort: the first prompt stays unsent when its ceiling is %s", async (outcome) => {
  const response = Promise.withResolvers<void>();
  fake.onQuery = (query) => { query.applyFlagSettings = () => response.promise; };
  const { peer, configure, send } = await effortChat();
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  const request = await send("Keep this draft");
  expect((await peer.command(request)).status).toBe("accepted");
  const query = await nextQuery(0);
  let delivered: unknown;
  const prompt = query.nextPrompt().then((value) => { delivered = value; return value; });
  await drain();
  expect(delivered).toBeUndefined();
  if (outcome === "refused") response.reject(new Error("refused"));
  else {
    clock.advance(9_999);
    await drain();
    expect(query.closed).toBe(false);
    clock.advance(1);
    await drain();
    expect(query.closed).toBe(true);
  }
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(notices(await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice")))).toContain(
    "Claude could not apply this chat’s model, effort and mode. Your draft was kept.");
  expect(await prompt).toBeUndefined();
});

test.each(["rejected", "unanswered"] as const)("effort: the chat reports a startup failure when initialize is %s", async (outcome) => {
  const { entered, response } = holdStartup("initialize");
  const { peer, query, request } = await startWithEffort("medium", "Keep this draft");
  await entered;
  if (outcome === "rejected") response.reject(new Error("Connection closed"));
  else clock.advance(300_000);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await query.nextPrompt()).toBeUndefined();
  expect(query.flagChanges).toEqual([]);
  expect(notices(await view(peer, (frame) => frame.turn?.outcome === "failed"))).toContain(
    "Claude could not start the chat. Your draft was kept.");
});

test("effort: an initialized session cannot retry a stale startup failure when its ceiling is refused", async () => {
  const { entered, response } = holdStartup("ceiling");
  const { peer, target, configure, send } = await effortChat();
  const store = new StateStore(dir);
  const id = store.conversations.get(target.agentId)!.nativeId;
  store.close();
  fake.save(id, root, []);
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  const request = await send("Keep this draft");
  expect((await peer.command(request)).status).toBe("accepted");
  const query = await nextQuery(0);
  await entered;
  expect(query.options.resume).toBe(id);
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [`No conversation found with session ID: ${id}`] });
  query.init();
  await drain();
  response.reject(new Error("refused"));
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await query.nextPrompt()).toBeUndefined();
  expect(fake.queries).toHaveLength(1);
});

test.each(["exit", "control rejection"] as const)(
  "effort: startup recovers a session-ID collision when %s arrives first", async (order) => {
    const initialize = Promise.withResolvers<Awaited<ReturnType<NonNullable<FakeQuery["initializationResult"]>>>>();
    fake.onQuery = (query) => { query.initializationResult = () => initialize.promise; };
    const { peer, configure, send } = await effortChat();
    expect((await configure({ effort: "medium" })).status).toBe("applied");
    const request = await send("Retry after collision");
    expect((await peer.command(request)).status).toBe("accepted");
    const first = await nextQuery(0);
    const submitted = first.nextPrompt();
    fake.onQuery = undefined;
    if (order === "exit") occupied(first);
    else {
      // The SDK rejects initialize before the owned process has drained its last stderr.
      const close = first.close.bind(first);
      first.close = () => {
        first.options.stderr?.(`Error: Session ID ${first.options.sessionId} is already in use.\n`);
        close();
      };
      initialize.reject(new Error("Connection closed"));
    }
    expect(await submitted).toBeUndefined();
    const receipt = settle(peer, request.commandId);
    const outcome = await Promise.race([
      nextQuery(1).then((query) => ({ query })),
      receipt.then((result) => ({ result })),
    ]);
    expect(outcome).toHaveProperty("query");
    if (!("query" in outcome)) return;
    const resumed = outcome.query;
    expect(resumed.options.resume).toBe(first.options.sessionId);
    const prompt = (await resumed.nextPrompt())!;
    expect(prompt.message.content).toBe("Retry after collision");
    expect(resumed.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
    resumed.init();
    resumed.echo(prompt);
    resumed.result();
    expect(await receipt).toMatchObject({ status: "applied" });
  });

test("effort: a live change is sent once before the next prompt, not when chosen", async () => {
  const { peer, configure, turn } = await effortChat();
  const query = await turn("First", () => nextQuery(0));
  expect((await configure({ effort: "xhigh" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.effort === "xhigh");
  expect(query.flagChanges).toEqual([]);
  await turn("Second", query);
  expect(query.flagChanges).toEqual([{ effortLevel: "xhigh", maxEffortLevel: "xhigh" }]);
  await turn("Third", query);
  expect(query.flagChanges).toEqual([{ effortLevel: "xhigh", maxEffortLevel: "xhigh" }]);
  expect((await configure({ effort: "low" })).status).toBe("applied");
  await turn("Fourth", query);
  expect(query.flagChanges).toEqual([{ effortLevel: "xhigh", maxEffortLevel: "xhigh" }, { effortLevel: "low", maxEffortLevel: "low" }]);
  expect(fake.queries).toHaveLength(1);
});

test("effort: levels the model does not list are refused and a model change keeps only listed ones", async () => {
  const { peer, configure } = await effortChat();
  expect((await configure({ effort: "max" })).status).toBe("applied");
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  const dropped = await view(peer, (frame) => frame.settings?.model === "claude-sonnet-5-5");
  expect(dropped.settings?.effort).toBeUndefined();
  expect(dropped.selectedModel?.effortLevels).toEqual(["low", "medium", "high"]);
  expect(await configure({ effort: "max" })).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect((await configure({ effort: "high" })).status).toBe("applied");
  expect((await configure({ model: "claude-opus-5-5" })).status).toBe("applied");
  expect((await view(peer, (frame) => frame.settings?.model === "claude-opus-5-5")).settings?.effort).toBe("high");
  expect((await configure({ model: "claude-haiku-5-5" })).status).toBe("applied");
  const none = await view(peer, (frame) => frame.settings?.model === "claude-haiku-5-5");
  expect(none.settings?.effort).toBeUndefined();
  expect(none.selectedModel?.effortLevels).toBeUndefined();
  expect(await configure({ effort: "low" })).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect((await configure({ effort: "default" })).status).toBe("applied");
});

test("effort: going back to Default restarts the CLI once and delivers the send that caused it", async () => {
  const { peer, configure, turn, target } = await effortChat();
  expect((await configure({ effort: "high" })).status).toBe("applied");
  const first = await turn("At high", () => nextQuery(0));
  expect(first.options.effort).toBe("high");
  fake.save(first.options.sessionId!, root, []);
  expect((await configure({ effort: "default" })).status).toBe("applied");

  const restarted = await turn("Back to default", () => nextQuery(1));
  expect(first.closed).toBe(true);
  expect(first.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
  expect(restarted.options).toMatchObject({ resume: first.options.sessionId });
  expect(restarted.options.effort).toBeUndefined();
  expect(restarted.flagChanges).toEqual([]);
  const shown = await watch(peer, target);
  expect(shown.entries.filter(({ role, text }) => role === "user" && text === "Back to default")).toHaveLength(1);
  expect(shown.entries.some(({ role }) => role === "notice")).toBe(false);

  await turn("Still default", restarted);
  expect(fake.queries).toHaveLength(2);
});

test("effort: a model change that drops the level on a running CLI restarts exactly once", async () => {
  const { peer, configure, turn } = await effortChat();
  expect((await configure({ effort: "max" })).status).toBe("applied");
  const first = await turn("At max", () => nextQuery(0));
  fake.save(first.options.sessionId!, root, []);
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-sonnet-5-5" && frame.settings.effort === undefined);

  const restarted = await turn("On sonnet", () => nextQuery(1));
  expect(first.closed).toBe(true);
  expect(restarted.options).toMatchObject({ model: "claude-sonnet-5-5", resume: first.options.sessionId });
  expect(restarted.options.effort).toBeUndefined();
  await turn("Again on sonnet", restarted);
  await turn("And again", restarted);
  expect(fake.queries).toHaveLength(2);
  expect(restarted.flagChanges).toEqual([]);
});

test("effort: Default with background work running refuses the send and keeps the work, then restarts", async () => {
  const { peer, configure, turn, send } = await effortChat();
  expect((await configure({ effort: "high" })).status).toBe("applied");
  const task = { task_id: "shell-1", task_type: "local_bash", description: "watch tests" };
  const query = await turn("Start a watcher", () => nextQuery(0), (target) => {
    target.emit({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
    target.emit({ type: "system", subtype: "task_started", task_id: "shell-1", description: "watch tests", is_backgrounded: true });
  });
  fake.save(query.options.sessionId!, root, []);
  expect((await configure({ effort: "default" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.effort === undefined);
  // The CLI is still at High and a restart would end the watcher: the prompt is refused, never sent at High.
  const refused = await send("Keep this draft");
  await peer.command(refused);
  expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
  expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Effort Default needs Claude to restart, which would end its background work. Send again when it finishes. Your draft was kept.",
  ]);
  expect(query.closed).toBe(false);
  expect(query.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  query.emit({ type: "system", subtype: "task_updated", task_id: "shell-1", patch: { status: "completed" } });
  await tick();
  const gap = await send("Keep this draft in the gap");
  expect((await peer.command(gap)).status).toBe("accepted");
  expect(await settle(peer, gap.commandId)).toMatchObject({ status: "rejected", code: "SESSION_BUSY",
    detail: "Wait for the current reply to finish." });
  expect(query.closed).toBe(false);
  query.emit({ type: "system", subtype: "task_notification", task_id: "shell-1", status: "completed", output_file: "", summary: "done" });
  await tick();
  clock.advanceWithoutTimers(1_000);
  query.emit({ type: "system", subtype: "task_notification", task_id: "shell-1", status: "completed", output_file: "", summary: "done" });
  await tick();

  const restarted = await turn("After it settled", () => nextQuery(1));
  expect(query.closed).toBe(true);
  expect(restarted.options.effort).toBeUndefined();
  expect(fake.queries).toHaveLength(2);
});

test("a restart held by the background handoff explains the paused queue", async () => {
  const { peer, target, ready, welcome, configure, send } = await effortChat();
  await configure({ effort: "high" });
  expect((await peer.command(await send("Start a task"))).status).toBe("accepted");
  const query = await nextQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.emit({ type: "system", subtype: "task_started", task_id: "check", is_backgrounded: true });
  expect((await peer.command({ ...command("chat.queue", { ...target, generation: ready.generation, text: "Continue", effort: "default",
    approvals: true }), serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
  query.emit({ type: "system", subtype: "task_notification", task_id: "check", status: "completed" });
  query.result();
  const paused = await view(peer, (frame) => !!frame.queue?.paused);
  expect(paused.queue?.items.map(({ preview }) => preview)).toEqual(["Continue"]);
  expect(paused.entries.filter(({ role, text }) => role === "notice" && text?.startsWith("Queue paused while a background reply"))).toHaveLength(1);
  expect(query.closed).toBe(false);
});

test("picking Full access during the background handoff keeps the process", async () => {
  const { target, turn } = await effortChat();
  const query = await turn("Start a task", () => nextQuery(0), (child) => {
    child.emit({ type: "system", subtype: "task_started", task_id: "check", is_backgrounded: true });
  });
  const page = await WireClient.page(launch);
  peers.add(page);
  const welcome = await page.open();
  await page.snapshot();
  const ready = await watch(page, target);
  query.emit({ type: "system", subtype: "task_notification", task_id: "check", status: "completed" });
  await tick();
  const pick = () => page.command({ ...command("chat.configure", { ...target, generation: ready.generation, mode: "bypass" }),
    serverLaunchId: welcome.serverLaunchId });
  expect(await pick()).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(query.closed).toBe(false);
  clock.advanceWithoutTimers(1_000);
  expect(await pick()).toMatchObject({ status: "applied" });
  expect(query.closed).toBe(true);
});

test("effort: a refused level fails the turn, keeps the draft and the CLI", async () => {
  const { peer, configure, turn, send } = await effortChat();
  const query = await turn("First", () => nextQuery(0));
  expect((await configure({ effort: "xhigh" })).status).toBe("applied");
  query.applyFlagSettings = async () => { throw new Error("refused"); };
  const refused = await send("Keep this draft");
  await peer.command(refused);
  expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
  expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text))
    .toEqual(["Claude could not apply this chat’s model, effort and mode. Your draft was kept."]);
  query.applyFlagSettings = async (settings) => { query.flagChanges.push(settings); };
  await turn("Retry", query);
  expect(query.flagChanges).toEqual([{ effortLevel: "xhigh", maxEffortLevel: "xhigh" }]);
  expect(fake.queries).toHaveLength(1);
});

test("effort: after a model change whose level was refused, the retry applies the level and mode again", async () => {
  const { peer, configure, turn, send } = await effortChat();
  expect((await configure({ effort: "high" })).status).toBe("applied");
  const query = await turn("On opus", () => nextQuery(0));
  expect(query.options.effort).toBe("high");
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-sonnet-5-5" && frame.settings.effort === "high");
  // setModel succeeds, then the level is refused once.
  query.applyFlagSettings = async () => { throw new Error("refused"); };
  const refused = await send("Keep this draft");
  await peer.command(refused);
  expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(query.modelChanges).toEqual(["claude-sonnet-5-5"]);
  const modesBefore = query.modeChanges.length;
  query.applyFlagSettings = async (settings) => { query.flagChanges.push(settings); };
  await turn("Retry", query);
  expect(query.flagChanges).toEqual([
    { effortLevel: "high", maxEffortLevel: "high" },
    { effortLevel: "high", maxEffortLevel: "high" },
  ]);
  expect(query.modeChanges.length).toBe(modesBefore + 1);
  expect(fake.queries).toHaveLength(1);
});

test("effort: Default after a typed /model refuses the send until the model is chosen in the menu", async () => {
  const { peer, configure, turn, send } = await effortChat();
  expect((await configure({ effort: "high" })).status).toBe("applied");
  const query = await turn("At high", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  await turn("/model claude-opus-5-5", query);
  expect((await configure({ effort: "default" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.effort === undefined);

  const refused = await send("Keep this draft");
  await peer.command(refused);
  expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
  expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Effort Default needs Claude to restart, which would undo the model you chose with /model. " +
    "Choose the model in the menu, then send. Your draft was kept.",
  ]);
  expect(query.closed).toBe(false);
  expect(query.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);

  expect((await configure({ model: "claude-opus-5-5" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-opus-5-5");
  const restarted = await turn("On the chosen model", () => nextQuery(1));
  expect(query.closed).toBe(true);
  expect(restarted.options).toMatchObject({ model: "claude-opus-5-5", resume: query.options.sessionId });
  expect(restarted.options.effort).toBeUndefined();
  expect(fake.queries).toHaveLength(2);
});

test("effort: a live list without the cached level shows Default, and Default sends restart at most once", async () => {
  // The workspace cache says Opus takes High; the live CLI says Low only.
  const lowOnly = effortModels.map((row) => row.value === "claude-opus-5-5" ? { ...row, supportedEffortLevels: ["low"] } : row);
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => lowOnly }); };
  const { peer, configure, turn } = await effortChat();
  expect((await configure({ effort: "high" })).status).toBe("applied");
  const first = await turn("Shown at high", () => nextQuery(0));
  expect(first.options.effort).toBe("high");
  fake.save(first.options.sessionId!, root, []);
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.join() === "low");
  const restarted = await turn("Shown at default", () => nextQuery(1));
  expect(first.closed).toBe(true);
  expect(restarted.options.effort).toBeUndefined();
  await turn("Still default", restarted);
  expect(fake.queries).toHaveLength(2);
  expect(restarted.flagChanges).toEqual([]);
});

test("effort: after a typed /model, a level the running model is not known to take is refused", async () => {
  // Default (Opus) takes Max; the typed model may not, and the SDK would run Max as High silently.
  const { peer, configure, turn, send } = await effortChat();
  expect((await configure({ effort: "max" })).status).toBe("applied");
  const query = await turn("At max", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  await turn("/model claude-sonnet-5-5", query);
  const refused = await send("Keep this draft");
  expect(refused.args.effort).toBe("max");
  await peer.command(refused);
  expect(await settle(peer, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
  expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "The model you chose with /model may not take max effort. Choose the model in the menu, or choose effort Default. " +
    "Your draft was kept.",
  ]);
  expect(query.flagChanges).toEqual([{ effortLevel: "max", maxEffortLevel: "max" }]);
  expect(query.closed).toBe(false);
  // Choosing the model in the menu names it again, so the shown level can be applied on it.
  expect((await configure({ model: "claude-opus-5-5" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-opus-5-5");
  await turn("On the chosen model", query);
  expect(query.modelChanges.at(-1)).toBe("claude-opus-5-5");
  expect(query.flagChanges).toEqual([
    { effortLevel: "max", maxEffortLevel: "max" },
    { effortLevel: "max", maxEffortLevel: "max" },
  ]);
});

const MODEL_CHANGED = "The chat's model changed to Sonnet 5.5, which does not take max effort. " +
  "Check the effort in the menu, then send again. Your draft was kept.";

test.each(["warm", "cold"] as const)(
  "effort: a stale tab's level that the chat's new model does not take is refused (%s CLI)", async (cli) => {
    // Tab A still shows Default at Max; tab B chose Sonnet (Low to High).
    const { peer, configure, turn, send } = await effortChat();
    expect((await configure({ effort: "max" })).status).toBe("applied");
    const query = cli === "warm" ? await turn("At max", () => nextQuery(0)) : undefined;
    if (query) fake.save(query.options.sessionId!, root, []);
    const stale = await send("Keep this draft");
    expect(stale.args.effort).toBe("max");
    expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
    await view(peer, (frame) => frame.settings?.model === "claude-sonnet-5-5");

    await peer.command(stale);
    expect(await settle(peer, stale.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
    expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([MODEL_CHANGED]);
    expect(fake.queries).toHaveLength(cli === "warm" ? 1 : 0);
    if (query) {
      expect(query.closed).toBe(false);
      expect(query.modelChanges).toEqual([]);
      expect(query.flagChanges).toEqual([{ effortLevel: "max", maxEffortLevel: "max" }]);
    }
  });

const withoutMax = effortModels.map((row) => row.value === "claude-opus-5-5"
  ? { ...row, supportedEffortLevels: ["low", "medium", "high"] } : row);
const MAX_NOT_TAKEN = "The chat's model changed to Default, which does not take max effort. " +
  "Check the effort in the menu, then send again. Your draft was kept.";
const notices = (frame: View) => frame.entries.filter(({ role }) => role === "notice").map(({ text }) => text);

test("effort: fresh context with a stale level is refused before the old CLI is released", async () => {
  // Fresh-context activation went straight to cold delivery, past the model check.
  const { peer, welcome, configure, turn, target } = await effortChat();
  expect((await configure({ effort: "max" })).status).toBe("applied");
  const query = await turn("At max", () => nextQuery(0));
  seedFreshHistory(query.options.sessionId!, 1, "previous ");
  const idle = await watch(peer, target);
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  expect((await configure({ model: "claude-sonnet-5-5" })).status).toBe("applied");
  await view(peer, (frame) => frame.settings?.model === "claude-sonnet-5-5");
  const stale = freshSend(welcome, armed, "Start over");
  const sent = { ...stale, args: { ...stale.args, effort: "max" as const } };
  await peer.command(sent);
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
  expect(notices(failed).at(-1)).toBe(MODEL_CHANGED);
  expect(failed.generation).toBe(armed.generation);
  expect(failed.freshIntentId).toBe(armed.freshIntentId);
  expect(query.closed).toBe(false);
  expect(fake.queries).toHaveLength(1);
});

test("effort: a live list that drops the level while its setter is pending stops the prompt (warm)", async () => {
  // The workspace row allowed Max; the live list without Max landed during the setter.
  const live = Promise.withResolvers<typeof withoutMax>();
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: () => live.promise }); };
  const { peer, configure, turn, send } = await effortChat();
  const query = await turn("At default", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  expect((await configure({ effort: "max" })).status).toBe("applied");
  const setter = Promise.withResolvers<void>();
  const called = Promise.withResolvers<void>();
  const apply = query.applyFlagSettings.bind(query);
  query.applyFlagSettings = async (settings) => {
    called.resolve();
    await setter.promise;
    return apply(settings);
  };
  const sent = await send("Keep this draft");
  expect(sent.args.effort).toBe("max");
  await peer.command(sent);
  await called.promise;
  live.resolve(withoutMax);
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === false);
  setter.resolve();
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(notices(await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"))).at(-1))
    .toBe(MAX_NOT_TAKEN);
  // The refused prompt never reached the CLI: the next prompt it reads is the one sent after.
  expect((await configure({ effort: "high" })).status).toBe("applied");
  await turn("At high", query);
  expect(query.flagChanges.at(-1)).toEqual({ effortLevel: "high", maxEffortLevel: "high" });
});

test("effort: a catalog refresh that drops the level during sign-in stops the launch (cold)", async () => {
  // The workspace list lost Max while authentication was pending; the CLI opened at Max.
  const { peer, configure, send, target } = await effortChat();
  expect((await configure({ effort: "max" })).status).toBe("applied");
  const originalAuth = fake.auth;
  const signIn = Promise.withResolvers<Awaited<ReturnType<typeof originalAuth>>>();
  fake.auth = () => signIn.promise;
  try {
    const sent = await send("Keep this draft");
    expect(sent.args.effort).toBe("max");
    expect((await peer.command(sent)).status).toBe("accepted");
    fake.onProbe = (query) => {
      query.initializationResult = async () => ({
        commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
      });
      Object.assign(query, { supportedModels: async () => withoutMax });
    };
    const current = await watch(peer, target);
    peer.send({ type: "chat.commands.request", watchId: current.watchId, refresh: true });
    await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === false);
    signIn.resolve(await originalAuth());
    expect(await settle(peer, sent.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(fake.queries).toHaveLength(0);
  } finally {
    fake.auth = originalAuth;
  }
});

test("effort: the live report outlives its CLI and wins over the older workspace cache, for the view and the gate", async () => {
  // After the CLI was released, the cache's Max came back in the view and reached a new CLI.
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => withoutMax }); };
  const { peer, turn, target, send } = await effortChat();
  // A workspace refresh after the release supersedes the live report; a real probe reports what the CLI does.
  fake.onProbe = (probe) => {
    probe.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(probe, { supportedModels: async () => withoutMax });
  };
  const query = await turn("At default", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === false);
  clock.advance(5 * 60_000 + 1);
  await view(peer, () => query.closed);
  expect(query.closed).toBe(true);
  const after = await watch(peer, target);
  expect(after.selectedModel?.effortLevels).toEqual(["low", "medium", "high"]);

  // A stale tab still sends Max: refused, and no CLI is launched.
  const stale = await send("Keep this draft");
  const sent = { ...stale, args: { ...stale.args, generation: after.generation, effort: "max" as const } };
  await peer.command(sent);
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(fake.queries).toHaveLength(1);
});

test("effort: a queued head refused for its level is sent at the level Resume carries", async () => {
  // Resume retried the queued Max, so the head stayed blocked and only Remove (losing it) moved on.
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => withoutMax }); };
  const { peer, target, welcome, send } = await effortChat();
  expect((await peer.command(await send("First"))).status).toBe("accepted");
  const query = await nextQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const running = await view(peer, (frame) => frame.turn?.outcome === "running" && !!frame.selectedModel);
  const queued = command("chat.queue", { ...target, generation: running.generation, text: "Queued at a stale Max", effort: "max" });
  expect((await peer.command({ ...queued, serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
  query.final("reply-first", { type: "text", text: "OK" });
  query.result();
  const paused = await view(peer, (frame) => frame.queue?.paused === true);
  expect(notices(paused).at(-1)).toContain("does not take max effort");
  const head = paused.queue!.items[0]!;
  const resume = command("chat.queue_resume", { ...target, itemId: head.id, effort: "high" });
  expect((await peer.command({ ...resume, serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
  const next = (await query.nextPrompt())!;
  expect(next.message.content).toBe("Queued at a stale Max");
  expect(query.flagChanges).toContainEqual({ effortLevel: "high", maxEffortLevel: "high" });
});

test.each(["empty list", "deadline"] as const)("effort: a workspace refresh with no model data (%s) keeps the live report, and no CLI gets Max", async (outcome) => {
  // A refresh that brought no models still counted as newer and copied the old Max list back.
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => withoutMax }); };
  const { peer, turn, target, send } = await effortChat();
  const query = await turn("At default", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === false);
  clock.advance(5 * 60_000 + 1);
  await view(peer, () => query.closed);
  const started = Promise.withResolvers<FakeQuery>();
  fake.onProbe = (probe) => {
    if (outcome === "empty list") {
      probe.initializationResult = async () => ({
        commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
      });
      Object.assign(probe, { supportedModels: async () => [] });
    } else {
      probe.initializationResult = () => new Promise(() => {});
      Object.assign(probe, { supportedModels: () => new Promise(() => {}) });
    }
    started.resolve(probe);
  };
  const current = await watch(peer, target);
  peer.send({ type: "chat.commands.request", watchId: current.watchId, refresh: true });
  const probe = await started.promise;
  if (outcome === "deadline") clock.advance(25_001);
  for (let i = 0; i < 400 && !probe.closed; i++) await Bun.sleep(5);
  expect(probe.closed).toBe(true);
  await Bun.sleep(20);
  const after = await watch(peer, target);
  expect(after.selectedModel?.effortLevels).toEqual(["low", "medium", "high"]);
  const queries = fake.queries.length;
  const stale = await send("Keep this draft");
  const sent = { ...stale, args: { ...stale.args, generation: after.generation, effort: "max" as const } };
  await peer.command(sent);
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(fake.queries).toHaveLength(queries);
});

test("effort: a workspace refresh after the live report supersedes it for good, even one equal to the older cache", async () => {
  // The workspace offered High at most, a live CLI offered Max, and after it was released two
  // High-only refreshes followed; the second matched the first workspace list and brought the live Max back.
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => effortModels }); };
  const { peer, turn, target } = await effortChat();
  const refresh = async (models: unknown, label: string) => {
    fake.onProbe = (probe) => {
      probe.initializationResult = async () => ({
        commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
      });
      Object.assign(probe, { supportedModels: async () => models });
    };
    const current = await watch(peer, target);
    peer.send({ type: "chat.commands.request", watchId: current.watchId, refresh: true });
    return view(peer, (frame) => frame.availableModels?.some((model) => model.label === label) === true
      && frame.selectedModel?.effortLevels?.includes("max") === false);
  };
  const relabel = (label: string) => withoutMax.map((row) => row.value === "claude-haiku-5-5" ? { ...row, displayName: label } : row);
  await refresh(relabel("Haiku A"), "Haiku A");
  const query = await turn("At default", () => nextQuery(0));
  fake.save(query.options.sessionId!, root, []);
  await view(peer, (frame) => frame.selectedModel?.effortLevels?.includes("max") === true);
  clock.advance(5 * 60_000 + 1);
  await view(peer, () => query.closed);
  await refresh(relabel("Haiku B"), "Haiku B");
  await refresh(relabel("Haiku A"), "Haiku A");
  await Bun.sleep(20);
  expect((await watch(peer, target)).selectedModel?.effortLevels).toEqual(["low", "medium", "high"]);
});

test("effort: the level is saved with the chat and reaches the CLI after a server restart", async () => {
  fake.onQuery = (query) => startupEffortModels(query);
  const { peer, configure, turn, target } = await effortChat();
  expect((await configure({ effort: "medium" })).status).toBe("applied");
  const first = await turn("Before restart", () => nextQuery(0));
  fake.save(first.options.sessionId!, root, []);
  peer.socket.close();
  await launch.stop();
  await start();
  const restarted = await connect();
  const reopened = await watch(restarted.peer, target);
  expect(reopened.settings).toEqual({ effort: "medium" });
  // The browser sends what the reopened chat shows, once its model list has loaded.
  const shown = reopened.selectedModel ? reopened : await view(restarted.peer, (frame) => !!frame.selectedModel?.effortLevels);
  const effort = shownEffort(shown.settings, shown.selectedModel, shown.availableModels);
  expect(effort).toBe("medium");
  const next = command("chat.send", { ...target, generation: reopened.generation, text: "After restart", effort });
  expect((await restarted.peer.command({ ...next, serverLaunchId: restarted.welcome.serverLaunchId })).status).toBe("accepted");
  const resumed = await nextQuery(1);
  expect(resumed.options).toMatchObject({ effort: "medium", resume: first.options.sessionId });
  const prompt = (await resumed.nextPrompt())!;
  expect(resumed.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  resumed.init();
  resumed.echo(prompt);
  resumed.result();
  await view(restarted.peer, (frame) => frame.turn?.outcome === "completed");
  expect((await watch(restarted.peer, target)).selectedModel?.effortLevels).toEqual(allEffort);
});

// A chat saved at High, reopened after a server restart whose model list has not loaded.
async function effortChatWithoutCatalog() {
  const chat = await effortChat();
  expect((await chat.configure({ effort: "high" })).status).toBe("applied");
  const first = await chat.turn("Before restart", () => nextQuery(0));
  fake.save(first.options.sessionId!, root, []);
  chat.peer.socket.close();
  await launch.stop();
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => undefined });
  };
  await start();
  const restarted = await connect();
  const reopened = await watch(restarted.peer, chat.target);
  expect(reopened.settings).toEqual({ effort: "high" });
  expect(reopened.selectedModel).toBeUndefined();
  return { ...chat, first, restarted, reopened };
}

test("effort: with no model list the saved level is not sent, and a live list without it restarts nothing", async () => {
  const { target, first, restarted, reopened } = await effortChatWithoutCatalog();
  // The live CLI reports a model list in which the default model takes no High.
  const withoutHigh = effortModels.map((row) => row.value === "claude-opus-5-5" ? { ...row, supportedEffortLevels: ["low"] } : row);
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => withoutHigh }); };
  const send = (text: string) => restarted.peer.command({
    ...command("chat.send", { effort: "default", ...target, generation: reopened.generation, text }), serverLaunchId: restarted.welcome.serverLaunchId,
  });
  expect((await send("No list yet")).status).toBe("accepted");
  const resumed = await nextQuery(1);
  expect(resumed.options).toMatchObject({ resume: first.options.sessionId });
  expect(resumed.options.effort).toBeUndefined();
  const prompt = (await resumed.nextPrompt())!;
  resumed.init();
  resumed.echo(prompt);
  resumed.result();
  await view(restarted.peer, (frame) => frame.selectedModel?.effortLevels?.join() === "low" && frame.turn?.outcome === "completed");
  expect((await send("List known")).status).toBe("accepted");
  expect((await resumed.nextPrompt())?.message.content).toBe("List known");
  expect(resumed.closed).toBe(false);
  expect(resumed.flagChanges).toEqual([]);
  expect(fake.queries).toHaveLength(2);
});

test("effort: a model list that arrives after the discovery deadline still shows the saved level", async () => {
  // The live list resolves at 25,001 ms, after the deadline gave up on it.
  const { target, restarted, reopened } = await effortChatWithoutCatalog();
  const late = Promise.withResolvers<typeof effortModels>();
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: () => late.promise }); };
  const send = (text: string, effort: "default" | "high") => restarted.peer.command({
    ...command("chat.send", { ...target, generation: reopened.generation, text, effort }),
    serverLaunchId: restarted.welcome.serverLaunchId,
  });
  const accepted = await send("No list yet", "default");
  expect(accepted.status).toBe("accepted");
  const resumed = await nextQuery(1);
  const prompt = (await resumed.nextPrompt())!;
  resumed.init();
  resumed.echo(prompt);
  resumed.result();
  await view(restarted.peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed");
  clock.advance(25_001);
  late.resolve(effortModels);
  const shown = await view(restarted.peer, (frame) => !!frame.selectedModel?.effortLevels?.includes("high"));
  expect(shownEffort(shown.settings, shown.selectedModel, shown.availableModels)).toBe("high");
  expect((await send("At the shown level", "high")).status).toBe("accepted");
  expect((await resumed.nextPrompt())?.message.content).toBe("At the shown level");
  expect(resumed.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
});

test("effort: choosing the model again while the list loads keeps the saved level", async () => {
  const { target, restarted, reopened } = await effortChatWithoutCatalog();
  // Default chosen while it is implicit (no model saved), then again once it is explicit.
  let revision = reopened.revision;
  for (const expected of [{ model: "default", effort: "high" }, { model: "default", effort: "high" }]) {
    const configured = await restarted.peer.command({
      ...command("chat.configure", { ...target, generation: reopened.generation, model: "default" }),
      serverLaunchId: restarted.welcome.serverLaunchId,
    });
    expect(configured.status).toBe("applied");
    const shown = await view(restarted.peer, (frame) => frame.revision > revision);
    revision = shown.revision;
    expect(shown.settings).toMatchObject(expected);
  }
});

test("warm sends restore the selected mode before input and suspend idle eviction", async () => {
  const { peer, send } = await create();
  const initial = send("First");
  const accepted = await peer.command(initial);
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  query.emit({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
  query.result();
  await view(peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed");
  clock.advance(299_999);

  const started = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  query.setPermissionMode = async (mode) => {
    started.resolve(mode);
    await release.promise;
    return { mode };
  };
  try {
    await peer.command(send("Next"));
    expect(await started.promise).toBe("default");
    clock.advance(2);
    expect(query.closed).toBe(false);
  } finally {
    release.resolve();
  }
  expect((await query.nextPrompt())?.message.content).toBe("Next");
});

function writeStoredChatSettings(sessionId: string, settings: object) {
  using db = new Database(join(dir, "lanehouse.sqlite"));
  expect(db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings', json(?)) WHERE id = ?",
    [JSON.stringify(settings), sessionId]).changes).toBe(1);
}

function reportedFullAccess(disabledBy?: "policySettings" | "userSettings") {
  const settings = disabledBy ? { permissions: { disableBypassPermissionsMode: "disable" } } : {};
  return { effective: settings, sources: disabledBy ? [{ source: disabledBy, settings }] : [] };
}

test.each(["policySettings", "userSettings", undefined] as const)(
  "Full access follows Claude's reported permission policy from %s",
  async (source) => {
    const { peer, send, target } = await create();
    writeStoredChatSettings(target.sessionId, { mode: "bypass" });
    let reads = 0;
    fake.onQuery = (query) => Object.assign(query, { getSettings: async () => { reads++; return reportedFullAccess(source); } });
    await peer.command(send("Run with my settings"));
    const query = await nextQuery();
    expect((await query.nextPrompt())?.message.content).toBe("Run with my settings");
    expect(reads).toBe(1);
    expect(query.modeChanges).toEqual([source ? "auto" : "bypassPermissions"]);
    if (source) {
      const shown = await view(peer, (frame) => frame.entries.some(({ role }) => role === "notice"));
      expect(shown.settings?.mode).toBe("bypass");
      expect(shown).toMatchObject({ accessReview: source === "policySettings" ? "policy" : "settings" });
      expect(shown.entries.find(({ role }) => role === "notice")?.text).toContain("Claude reviews risky steps itself");
    }
  },
);

test("Full access with managed no-bypass sends no prompt when Auto is refused", async () => {
  const { peer, send, target } = await create();
  writeStoredChatSettings(target.sessionId, { mode: "bypass" });
  fake.onQuery = (query) => Object.assign(query, {
    getSettings: async () => reportedFullAccess("policySettings"),
    setPermissionMode: async (mode: string) => { expect(mode).toBe("auto"); return { mode: "default" }; },
  });
  const request = send("Keep this draft");
  await peer.command(request);
  const query = await nextQuery();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await query.nextPrompt()).toBeUndefined();
  const failed = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(failed.entries.some(({ text }) => text.includes("Auto"))).toBe(true);
});

test("when policy requires Auto, a model without Auto cannot get a Full access prompt", async () => {
  offerAutoPickerModels();
  const { peer, send, target, ready } = await create();
  const hasModel = (frame: View) => !!frame.availableModels?.some(({ id }) => id === "claude-haiku-5-5");
  if (!hasModel(ready)) await view(peer, hasModel);
  writeStoredChatSettings(target.sessionId, { mode: "bypass", model: "claude-haiku-5-5" });
  fake.onQuery = (query) => { query.getSettings = async () => reportedFullAccess("policySettings"); };
  const request = send("Keep this draft");
  await peer.command(request);
  const query = await nextQuery();
  expect(await query.nextPrompt()).toBeUndefined();
  expect(query.modeChanges).toEqual([]);
  const failed = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(failed.entries.some(({ text }) => text?.includes("Choose another model or mode in the picker"))).toBe(true);
});

test.each([["auto", "bypass"], ["bypass", "auto"]] as const)(
  "Claude changes from %s to %s, restarting only to enable bypass",
  async (from, to) => {
    offerAutoPickerModels();
    const { peer, send, target, ready } = await create();
    const hasModel = (frame: View) => !!frame.availableModels?.some(({ id, supportsAutoMode }) => id === "opus" && supportsAutoMode);
    if (!hasModel(ready)) await view(peer, hasModel);
    fake.onQuery = (query) => { query.getSettings = async () => reportedFullAccess("policySettings"); };
    writeStoredChatSettings(target.sessionId, { mode: from, model: "opus" });
    await peer.command(send("First"));
    const first = await nextQuery();
    expect(first.options.permissionMode).toBe(from === "bypass" ? "default" : "auto");
    const prompt = (await first.nextPrompt())!;
    expect(first.modeChanges).toEqual(from === "bypass" ? ["auto"] : []);
    first.init();
    first.echo(prompt);
    first.final("first", { type: "text", text: "Done" });
    first.result();
    await view(peer, (frame) => frame.turn?.outcome === "completed");
    fake.save(first.options.sessionId!, root, []);
    writeStoredChatSettings(target.sessionId, { mode: to, model: "opus" });
    await peer.command(send("Second"));
    const second = to === "bypass" ? await nextQuery(1) : first;
    expect(first.closed).toBe(to === "bypass");
    if (to === "bypass") {
      expect(second.options).toMatchObject({
        permissionMode: "default", resume: first.options.sessionId, allowDangerouslySkipPermissions: true,
      });
    }
    expect((await second.nextPrompt())?.message.content).toBe("Second");
    expect(second.modeChanges).toEqual(["auto"]);
  },
);

test("a refused Full access startup keeps the prompt out of the Claude process", async () => {
  const { peer, send, target } = await create();
  writeStoredChatSettings(target.sessionId, { mode: "bypass" });
  fake.onQuery = (query) => { query.setPermissionMode = async () => ({ mode: "default" }); };
  const request = send("Keep this draft");
  await peer.command(request);
  const query = await nextQuery();
  expect(query.options.permissionMode).toBe("default");
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await query.nextPrompt()).toBeUndefined();
  const failed = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(failed.entries.some(({ role, text }) => role === "notice" && text.includes("could not confirm Full access"))).toBe(true);
});

test.each([undefined, "policySettings"] as const)("a rule or hook still asks in Full access with policy %s", async (policy) => {
  const { peer, welcome, send, target } = await create();
  writeStoredChatSettings(target.sessionId, { mode: "bypass" });
  fake.onQuery = (query) => { query.getSettings = async () => reportedFullAccess(policy); };
  await peer.command(send("Ask if the rules require it"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const input = { command: "printf hello" };
  const approval = query.options.canUseTool!("Bash", input, {
    signal: new AbortController().signal, toolUseID: "toolu_rule_ask", requestId: crypto.randomUUID(),
  });
  const pending = await view(peer, ({ approvals }) => !!approvals?.length);
  const request = pending.approvals![0]!;
  expect(request).toMatchObject({ tool: "Bash", actions: ["allow_once", "deny"] });
  expect(await peer.command({ ...command("approval.decide", {
    ...target, generation: pending.generation, requestId: request.id, revision: request.revision, decision: "deny",
  }), serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(await approval).toMatchObject({ behavior: "deny" });
});

test("Full access rereads policy after a restart and completes a turn which enters Plan", async () => {
  const { peer, send, target } = await create();
  writeStoredChatSettings(target.sessionId, { mode: "bypass" });
  let policy: "policySettings" | undefined = "policySettings";
  let reads = 0;
  fake.onQuery = (query) => { query.getSettings = async () => { reads++; return reportedFullAccess(policy); }; };
  const first = await peer.command(send("Make a plan"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("full-plan", { type: "text", text: "Plan written" });
  query.emit({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.id === first.result?.turnId && frame.turn?.outcome === "completed");
  expect(done.entries.some(({ text }) => text?.includes("Your draft was kept"))).toBe(false);
  fake.save(query.options.sessionId!, root, []);
  expect(reads).toBe(1);
  expect(query.modeChanges).toEqual(["auto"]);
  await launch.stop();
  policy = undefined;
  await start();
  const reopened = await connect();
  const ready = await watch(reopened.peer, target);
  await reopened.peer.command({ ...command("chat.send", { ...target, generation: ready.generation, effort: "default", text: "Continue" }),
    serverLaunchId: reopened.welcome.serverLaunchId });
  const next = await nextQuery(1);
  expect((await next.nextPrompt())?.message.content).toBe("Continue");
  expect(reads).toBe(2);
  expect(next.modeChanges).toEqual(["bypassPermissions"]);
});

test("a signed-in page waits for the user turn, then narrows Full access with Claude background work still open", async () => {
  const { peer, send, target } = await create();
  const page = await WireClient.page(launch);
  peers.add(page);
  const welcome = await page.open();
  await page.snapshot();
  const ready = await watch(page, target);
  const setMode = (mode: "bypass" | "default") => page.command({ ...command("chat.configure",
    { ...target, generation: ready.generation, mode }), serverLaunchId: welcome.serverLaunchId });
  expect(await setMode("bypass")).toMatchObject({ status: "applied" });
  await peer.command(send("Working"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const approval = query.options.canUseTool!("Bash", { command: "printf hello" }, {
    signal: new AbortController().signal, toolUseID: "toolu_page_switch", requestId: crypto.randomUUID(),
  });
  const waiting = await view(page, ({ approvals }) => !!approvals?.length);
  const ask = waiting.approvals![0]!;
  expect(await setMode("default")).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  const queued = await page.command({ ...command("chat.queue", { ...target, generation: ready.generation, text: "Queued", effort: "default" }),
    serverLaunchId: welcome.serverLaunchId });
  expect(queued.status).toBe("applied");
  await page.command({ ...command("approval.decide", { ...target, generation: ready.generation,
    requestId: ask.id, revision: ask.revision, decision: "deny" }), serverLaunchId: welcome.serverLaunchId });
  await approval;
  expect(await setMode("default")).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  query.result();
  const next = (await query.nextPrompt())!;
  expect(next.message.content).toBe("Queued");
  query.echo(next);
  query.emit({ type: "system", subtype: "task_started", task_id: "shell-work", description: "Watch tests", is_backgrounded: true });
  query.result();
  await view(page, (frame) => frame.turn?.outcome === "completed");
  expect(await setMode("default")).toMatchObject({ status: "applied" });
  expect(query.modeChanges.at(-1)).toBe("default");
  expect(query.closed).toBe(false);
  clock.advance(300_000);
  expect(query.closed).toBe(false);

  query.init();
  query.partial({ type: "message_start" });
  query.final("wake-after-mode-change", { type: "text", text: "Background task woke this chat" });
  const wake = await view(page, (frame) => frame.turn?.outcome === "running" &&
    frame.entries.some(({ text }) => text === "Background task woke this chat"));
  expect(wake.settings?.mode).toBe("default");
  const approvalInWake = query.options.canUseTool!("Bash", { command: "printf wake" }, {
    signal: new AbortController().signal, toolUseID: "toolu_wake_switch", requestId: crypto.randomUUID(),
  });
  const approvalView = await view(page, ({ approvals }) => !!approvals?.some(({ entryId }) => entryId === "tool:toolu_wake_switch"));
  const card = approvalView.approvals!.find(({ entryId }) => entryId === "tool:toolu_wake_switch")!;
  expect(card).toMatchObject({ reviewable: true, actions: ["allow_once", "deny"] });
  expect(await page.command({ ...command("approval.decide", { ...target, generation: approvalView.generation,
    requestId: card.id, revision: card.revision, decision: "deny" }), serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(await approvalInWake).toMatchObject({ behavior: "deny" });
  expect(fake.queries).toHaveLength(1);
});

test.each([["accepted", true], ["refused", false]] as const)("a wake during a live mode change with confirmation %s", async (_label, accepted) => {
  const { peer, query, idle, target, welcome } = await warmChat();
  const started = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<{ mode: "plan" | "default" }>();
  query.setPermissionMode = async () => { started.resolve(); return confirmed.promise; };
  const changing = peer.command({ ...command("chat.configure", { ...target, generation: idle.generation, mode: "plan" }),
    serverLaunchId: welcome.serverLaunchId });
  await started.promise;
  query.init();
  query.partial({ type: "message_start" });
  const wake = await view(peer, (frame) => frame.turn?.outcome === "running" && frame.turn.id !== idle.turn?.id);
  expect(wake.settings?.mode ?? "default").toBe("default");

  confirmed.resolve({ mode: accepted ? "plan" : "default" });
  expect(await changing).toMatchObject({ status: "applied" });
  const changed = await view(peer, (frame) => frame.settings?.mode === "plan");
  expect(query.closed).toBe(!accepted);
  expect(changed.turn?.outcome).toBe(accepted ? "running" : "failed");
});

test("returning to Full access saves the page choice before the retained process can wake with it", async () => {
  const { peer, send, target } = await create();
  const page = await WireClient.page(launch);
  peers.add(page);
  const welcome = await page.open();
  await page.snapshot();
  const ready = await watch(page, target);
  const setMode = (mode: "bypass" | "plan") => page.command({ ...command("chat.configure",
    { ...target, generation: ready.generation, mode }), serverLaunchId: welcome.serverLaunchId });
  expect(await setMode("bypass")).toMatchObject({ status: "applied" });
  await peer.command(send("First"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(page, (frame) => frame.turn?.outcome === "completed");
  expect(await setMode("plan")).toMatchObject({ status: "applied" });
  const applying = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<{ mode: "bypassPermissions" }>();
  query.setPermissionMode = async (mode) => {
    query.modeChanges.push(mode);
    applying.resolve();
    return confirmed.promise;
  };
  const returning = setMode("bypass");
  try {
    await applying.promise;
    const { rows } = await connect();
    const session = rows.find((row) => row.entity === "session" && row.value.id === target.sessionId);
    expect(session).toMatchObject({ value: { chatSettings: { mode: "bypass" } } });

    query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, permissionMode: "bypassPermissions" });
    query.partial({ type: "message_start" });
    query.final("wake-after-widening", { type: "text", text: "Woke after Full access was saved" });
    const wake = await view(page, (frame) => frame.turn?.outcome === "running" &&
      frame.entries.some(({ text }) => text === "Woke after Full access was saved"));
    expect(wake.settings?.mode).toBe("bypass");
  } finally {
    confirmed.resolve({ mode: "bypassPermissions" });
    expect(await returning).toMatchObject({ status: "applied" });
  }
  expect(query.modeChanges).toEqual(["bypassPermissions", "plan", "bypassPermissions"]);
  expect(query.closed).toBe(false);
});

test.each(["refused", "timeout"] as const)("a stricter idle mode releases Claude when confirmation is %s", async (failure) => {
  const { peer, send, target } = await create();
  writeStoredChatSettings(target.sessionId, { mode: "acceptEdits" });
  await peer.command(send("First"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");

  const called = Promise.withResolvers<void>();
  query.setPermissionMode = async (mode) => {
    expect(mode).toBe("plan");
    called.resolve();
    return failure === "refused" ? { mode: "acceptEdits" } : new Promise<never>(() => {});
  };
  const page = await WireClient.page(launch);
  peers.add(page);
  const welcome = await page.open();
  await page.snapshot();
  const ready = await watch(page, target);
  const request = page.command({ ...command("chat.configure", { ...target, mode: "plan", generation: ready.generation }),
    serverLaunchId: welcome.serverLaunchId });
  if (failure === "timeout") {
    expect(await Promise.race([called.promise.then(() => "attempted"), request.then(() => "already accepted")])).toBe("attempted");
    clock.advance(600_000);
  }
  expect(await request).toMatchObject({ status: "applied" });
  expect(query.closed).toBe(true);
  const narrowed = await view(page, (frame) => frame.settings?.mode === "plan");
  expect(narrowed.entries.some(({ role, text }) => role === "notice" && text?.includes("could not confirm the new mode"))).toBe(true);
});

test("a stored CLI mode alias runs Ask and an unexpected reported bypass closes that process", async () => {
  const { peer, send, target } = await create("Permission defaults");
  writeStoredChatSettings(target.sessionId, { mode: "bypassPermissions" });

  // Inspect the SDK boundary independently of the browser's strict wire decoder.
  peer.send(send("Cold prompt"));
  const query = await nextQuery();
  expect(query.options.permissionMode).toBe("default");
  const first = (await query.nextPrompt())!;
  query.init();
  query.echo(first);
  query.emit({ type: "system", subtype: "status", status: null, permissionMode: "bypassPermissions" });
  await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(query.closed).toBe(true);

  expect(query.modeChanges).toEqual([]);
});

test("a native bearer cannot open a Full access chat or switch an existing chat to it", async () => {
  const { peer, welcome, ready, target } = await create();
  expect(await peer.command(command("session.open", { projectRoot: root, profile: "conversation", mode: "bypass" })))
    .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await peer.command({ ...command("chat.configure", { ...target, generation: ready.generation, mode: "bypass" }),
    serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
});

test.each([
  { field: "model", invalid: { model: 42, mode: "plan" }, visible: { mode: "plan" },
    patch: { mode: "acceptEdits" }, saved: { mode: "acceptEdits" } },
  { field: "mode", invalid: { model: "opus", mode: "bypassPermissions" }, visible: { model: "opus", mode: "default" },
    patch: { model: "opus" }, saved: { model: "opus", mode: "default" } },
] as const)("an invalid stored $field falls back on read and allows the next save", async ({ invalid, visible, patch, saved }) => {
  const { peer, target } = await create();
  peer.socket.close();
  writeStoredChatSettings(target.sessionId, invalid);

  const reopened = await connect();
  const session = reopened.rows.find((row) => row.entity === "session" && row.value.id === target.sessionId);
  expect(session).toMatchObject({ entity: "session", value: { chatSettings: visible } });
  const ready = await watch(reopened.peer, target);
  expect(ready.settings).toEqual(visible);
  const receipt = await reopened.peer.command({
    ...command("chat.configure", { ...target, generation: ready.generation, ...patch }),
    serverLaunchId: reopened.welcome.serverLaunchId,
  });
  expect(receipt.status).toBe("applied");
  const updated = await view(reopened.peer, (frame) => frame.revision > ready.revision);
  expect(updated.settings).toEqual(saved);

  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  const stored = db.query<{ body: string }, [string]>("SELECT body FROM sessions WHERE id = ?").get(target.sessionId)!;
  expect(JSON.parse(stored.body).chatSettings).toEqual(saved);
});

test("live activity follows the turn and publishes only bounded tool labels", async () => {
  const { peer, send, target } = await create();
  const { peer: inbox } = await connect();
  const initial = await inbox.take("chat.activity");
  expect(initial.active).toEqual([]);
  const startedAt = new Date(clock.now()).toISOString();
  const first = send("Run tools");
  const ack = await peer.command(first);
  const turn = { agentId: target.agentId, turnId: ack.result!.turnId!, startedAt };
  const { peer: startup } = await connect();
  expect((await startup.take("chat.activity")).active).toEqual([turn]);
  expect((await inbox.take("chat.activity")).active).toEqual([turn]);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  clock.advanceWithoutTimers(7_000);
  query.init();
  query.echo(prompt);

  const commandText = "echo PRIVATE_COMMAND_11";
  query.final("activity-shell", { type: "tool_use", id: "activity-bash", name: "Bash",
    input: { command: commandText, argument: "PRIVATE_ARGUMENT_22" } });
  const shell = await inbox.take("chat.activity");
  expect(shell.active).toEqual([{ ...turn, tool: "Shell" }]);
  expect(JSON.stringify(shell)).not.toContain("PRIVATE_");

  query.final("activity-mcp", { type: "tool_use", id: "activity-figma", name: "mcp__Figma__get_x" });
  expect((await inbox.take("chat.activity")).active).toEqual([{ ...turn, tool: "Figma" }]);
  query.final("activity-long", { type: "tool_use", id: "activity-long-name", name: "ABCDEFGHIJKLMNOPQRSTUVWXYZ" });
  expect((await inbox.take("chat.activity")).active).toEqual([{ ...turn, tool: "ABCDEFGHIJKLMNOPQRSTUVWX" }]);
  const result = (id: string) => query.emit({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: id, content: "PRIVATE_OUTPUT_33" },
  ] } });
  result("activity-long-name");
  expect((await inbox.take("chat.activity")).active).toEqual([{ ...turn, tool: "Figma" }]);
  result("activity-figma");
  expect((await inbox.take("chat.activity")).active).toEqual([{ ...turn, tool: "Shell" }]);
  result("activity-bash");
  expect((await inbox.take("chat.activity")).active).toEqual([turn]);
  query.emit({ type: "system", subtype: "session_state_changed", state: "requires_action" });
  expect((await inbox.take("chat.activity")).active).toEqual([]);
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  expect((await inbox.take("chat.activity")).active).toEqual([turn]);
  query.result();
  expect((await inbox.take("chat.activity")).active).toEqual([]);

  clock.advanceWithoutTimers(20_000);
  const second = await peer.command(send("Work again"));
  query.echo((await query.nextPrompt())!);
  expect((await inbox.take("chat.activity")).active).toEqual([{
    agentId: target.agentId, turnId: second.result!.turnId!, startedAt: new Date(clock.now()).toISOString(),
  }]);
});

test.each(["overlapping", "solitary"] as const)("MCP server waits preserve executing labels (%s)", async (mode) => {
  const { peer, send, target } = await create();
  const startedAt = new Date(clock.now()).toISOString();
  const sent = send("Wait for a test MCP server");
  const ack = await peer.command(sent);
  expect(ack.status).toBe("accepted");
  const turn = { agentId: target.agentId, turnId: ack.result!.turnId!, startedAt };
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "applied" });

  if (mode === "overlapping") {
    query.final("activity-shell-start", { type: "tool_use", id: "shell", name: "Bash" });
    await view(peer, (frame) => frame.entries.some(({ id, tool }) => id === "tool:shell" && tool?.status === "running"));
  }
  const name = mode === "overlapping" ? "WaitForMcpServers" : " WaitForMcpServers ";
  query.final("activity-wait-start", { type: "tool_use", id: "mcp-wait", name });
  await view(peer, (frame) => frame.entries.some(({ id }) => id === "tool:mcp-wait"));

  const { peer: inbox } = await connect();
  expect((await inbox.take("chat.activity")).active).toEqual([
    mode === "overlapping" ? { ...turn, tool: "Shell" } : turn,
  ]);
  if (mode === "overlapping") {
    query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "shell", content: "done" }] } });
    expect((await inbox.take("chat.activity")).active).toEqual([turn]);
  }
});

test("a late question block leaves Shell as the running label after the answer", async () => {
  const { peer, send, target, welcome } = await create();
  const sent = send("Ask while the shell is running");
  expect(await peer.command(sent)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  expect(await settle(peer, sent.commandId)).toMatchObject({ status: "applied" });

  const toolUseID = "activity-question";
  const input = { questions: [{ question: "Continue?", header: "Continue",
    options: [{ label: "Yes", description: "Keep going" }, { label: "No", description: "Stop" }] }] };
  const response = query.options.canUseTool!("AskUserQuestion", input, {
    signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
  });
  const held = await view(peer, (frame) => !!frame.requests?.length);
  const question = held.requests![0]!;
  query.final("activity-shell-start", { type: "tool_use", id: "shell", name: "Bash" });
  await view(peer, (frame) => frame.entries.some(({ id }) => id === "tool:shell"));
  query.final("activity-late-question", { type: "tool_use", id: toolUseID, name: "AskUserQuestion", input },
    { type: "text", text: "Question block delivered" });
  await view(peer, (frame) => frame.entries.some(({ text }) => text === "Question block delivered"));
  const answer = command("question.answer", { ...target, generation: held.generation, requestId: question.id,
    revision: question.revision, reply: { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] } });
  expect(await peer.command({ ...answer, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(await response).toMatchObject({ behavior: "allow" });

  const { peer: inbox } = await connect();
  const [active] = (await inbox.take("chat.activity")).active;
  expect(active?.tool).toBe("Shell");
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "shell", content: "done" }] } });
  expect((await inbox.take("chat.activity")).active).toEqual([{
    agentId: active!.agentId, turnId: active!.turnId, startedAt: active!.startedAt,
  }]);
});

test("a fresh turn publishes its acceptance time while provider preflight is still pending", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "previous ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  const originalAuth = fake.auth;
  const preflight = Promise.withResolvers<Awaited<ReturnType<typeof originalAuth>>>();
  fake.auth = () => preflight.promise;
  try {
    const startedAt = new Date(clock.now()).toISOString();
    const sent = await peer.command(freshSend(welcome, armed));
    expect(sent.status).toBe("accepted");
    clock.advanceWithoutTimers(7_000);
    const { peer: inbox, rows } = await connect();
    const turn = { agentId: armed.agentId, turnId: sent.result!.turnId!, startedAt };
    expect(rows).toContainEqual(expect.objectContaining({ entity: "agent", value: expect.objectContaining({
      id: turn.agentId, activeTurnId: turn.turnId, status: expect.objectContaining({ value: "working" }),
    }) }));
    expect((await inbox.take("chat.activity")).active).toEqual([turn]);
    expect(fake.queries).toHaveLength(1);
  } finally {
    fake.auth = originalAuth;
    preflight.resolve(await originalAuth());
  }
});

test.each(["denied", "cancelled", "ended"] as const)("a %s approval drops its tool before any tool result", (state) => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  timeline.final({ id: "first-tool", content: [{ type: "tool_use", id: "read", name: "Read" }] }, undefined, turn);
  const shell = { type: "tool_use", id: "shell", name: "Bash" };
  timeline.final({ id: "approval-tool", content: [shell] }, undefined, turn);
  expect(timeline.runningToolLabel(turn)).toBe("Shell");
  timeline.approval("tool:shell", { state, tool: "Bash" }, turn);
  expect(timeline.runningToolLabel(turn)).toBe("Read");
  timeline.final({ id: "delayed-assistant", content: [shell] }, undefined, turn);
  expect(timeline.runningToolLabel(turn)).toBe("Read");
});

test("a running step uses its description and other tools use their grounded targets", () => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  timeline.final({ id: "tool-message", content: [
    { type: "tool_use", id: "shell", name: "Bash", input: { command: "check", description: "Check the totals" } },
    { type: "tool_use", id: "read", name: "Read", input: { file_path: "src/total.ts" } },
    { type: "tool_use", id: "grep", name: "Grep", input: { pattern: "cartTotal" } },
  ] }, undefined, turn);
  expect(timeline.rows.map(({ tool }) => [tool?.description, tool?.action, tool?.status])).toEqual([
    ["Check the totals", "run", "running"], ["Read src/total.ts", "read", "running"],
    ["Search for cartTotal", "search", "running"],
  ]);
});

test("approval-enabled Bash steps retain a bounded command before, during and after approval", () => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  timeline.approvalTurn = turn;
  const input = { command: "echo " + "x".repeat(800), description: "Check a long command" };
  const call = { type: "tool_use", id: "shell", name: "Bash", input };
  timeline.final({ id: "tool-message", content: [call] }, undefined, turn);
  const excerpt = input.command.slice(0, 399) + "…";
  expect(timeline.rows.at(-1)?.tool).toMatchObject({ description: input.description, command: excerpt });
  for (const state of ["pending", "allowed"] as const) {
    timeline.approval("tool:shell", { tool: "Bash", state, summary: input.command.slice(0, 400), shortened: true }, turn);
    expect(timeline.rows.at(-1)?.tool?.command).toBe(excerpt);
  }
  timeline.final({ id: "unlabelled", content: [{ ...call, id: "title", input: { command: "echo \u202etext" } }] }, undefined, turn);
  expect(timeline.rows.at(-1)?.tool?.description).toBe("echo text");
});

const legacyModeRefusal = "This mode cannot approve the tool. Ask the user to switch this chat to Full access.";
test.each([
  ["PreToolUse:Bash hook error: [run-check /fixture/internal]: BLOCKED: protected input", "hook", "Your own hook refused this: BLOCKED: protected input"],
  ["PreToolUse:Bash hook error: [run-check ]: /fixture/internal]: BLOCKED: protected input", "hook", "Your own hook refused this: BLOCKED: protected input"],
  ["PreToolUse:Bash hook error: BLOCKED: protected input", "hook", "Your own hook refused this: BLOCKED: protected input"],
  ["Exit code 1\nPreToolUse:Bash hook error: just a line in a log\nError: failed assertion\n2 tests checked", "exit", "Exit code 1: Error: failed assertion"],
  ["PreToolUse:Read hook error: another call", "failed", "PreToolUse:Read hook error: another call"],
  ["[Tool call interrupted: the session ended early]", "failed", "[Tool call interrupted: the session ended early]"],
  [legacyModeRefusal, "failed", legacyModeRefusal],
] as const)("a tool failure from %s shows a grounded reason", (content, kind, reason) => {
  const timeline = new Timeline(Date.now);
  timeline.final({ id: "tool-message", content: [{ type: "tool_use", id: "shell", name: "Bash" }] });
  timeline.results([{ type: "tool_result", tool_use_id: "shell", content, is_error: true }]);
  const tool = timeline.rows.at(-1)?.tool;
  expect(tool?.failure).toEqual({ kind, reason });
  expect(tool?.output).not.toContain("/fixture/internal");
});

test.each([
  ["characters", "", "Checked refere", "Exit code 3"],
  ["lines", "Error: could not read notes.md\n", "Checked refere", "Exit code 3: Error: could not read notes.md"],
  ["characters", "", "Error: Checked refere", "Exit code 3"],
] as const)("a cut Claude exit does not use the last line (%s, %s, %s)", (unit, early, tail, reason) => {
  const timeline = new Timeline(Date.now);
  timeline.final({ id: "tool-message", content: [{ type: "tool_use", id: "shell", name: "Bash" }] });
  const body = "Checked reference\n".repeat(280);
  timeline.results([{ type: "tool_result", tool_use_id: "shell", is_error: true,
    content: `Exit code 3\n${early}${body}\n\n... [20012 ${unit} truncated] ...\n\n${body}${tail}` }]);
  expect(timeline.rows.at(-1)?.tool).toMatchObject({ partial: true, failure: { kind: "exit", reason } });
});

test("Claude file steps use chat-relative titles live and after reload and keep useful read arguments", async () => {
  const { peer, send, target } = await create();
  await peer.command(send("Inspect files"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const outside = root + "-other/notes.md";
  const nativeId = query.options.sessionId!;
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const tools = { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: "files", content: [
    { type: "tool_use", id: "notes", name: "Read", input: { file_path: join(root, "notes.md") } },
    { type: "tool_use", id: "limited", name: "Read", input: { file_path: join(root, "sub/file.md"), offset: 2 } },
    { type: "tool_use", id: "write", name: "Write", input: { file_path: join(root, "sub/new.md"), content: "new" } },
    { type: "tool_use", id: "edit", name: "Edit", input: { file_path: join(root, "sub/file.md") } },
    { type: "tool_use", id: "outside", name: "Read", input: { file_path: outside } },
  ] } };
  const results = { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content: [
    { type: "tool_result", tool_use_id: "notes", content: "Original file output" },
  ] } };
  query.emit(tools);
  query.emit(results);
  query.result();
  const live = await view(peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(nativeId, root, [{ ...results, uuid: prompt.uuid!, message: prompt.message }, tools, results]);
  await launch.stop();
  await start();
  const reopened = await watch((await connect()).peer, target);
  for (const frame of [live, reopened]) {
    const step = (id: string) => frame.entries.find((entry) => entry.id === "tool:" + id);
    expect(step("notes")).toMatchObject({ text: "", tool: { description: "Read notes.md", output: "Original file output" } });
    expect(step("limited")).toMatchObject({ text: '{"offset":2}', tool: { description: "Read sub/file.md" } });
    expect(step("write")?.tool?.description).toBe("Write sub/new.md");
    expect(step("edit")?.tool?.description).toBe("Edit sub/file.md");
    expect(step("outside")).toMatchObject({ text: "", tool: { description: "Read " + outside } });
  }
});

test("a long hook command is discarded without exposing a partial first line", () => {
  const timeline = new Timeline(Date.now);
  timeline.final({ id: "tool-message", content: [{ type: "tool_use", id: "call", name: "mcp__my-server__run" }] });
  timeline.results([{ type: "tool_result", tool_use_id: "call", is_error: true,
    content: "PreToolUse:mcp__my-server__run hook error: [" + "]: /fixture/internal ".repeat(4_000) + "]: BLOCKED" }]);
  expect(timeline.rows.at(-1)?.tool).toMatchObject({ output: "The hook blocked this step.", failure: { kind: "hook" } });
});

test("saved hook output uses the actual tool name to discard the command before the last delimiter", async () => {
  const nativeId = crypto.randomUUID();
  const name = "mcp__my-server__run";
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const printed = "Blocked: " + "a".repeat(1500);
  fake.save(nativeId, root, [
    { ...base, type: "assistant", uuid: crypto.randomUUID(), message: { id: "call", content: [{ type: "tool_use", id: "hook", name }] } },
    { ...base, type: "user", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_result", tool_use_id: "hook",
      is_error: true, content: `PreToolUse:${name} hook error: [run ]: /fixture/internal]: ${printed}` }] } },
  ]);
  expect(await readStepResult(fake, { agentId: crypto.randomUUID(), nativeId, delivered: 1, stopped: 0, stopReason: null,
    commandId: null, turnId: null, outcome: null }, root, "hook")).toEqual({ text: printed });
});

test("Claude's marked spill tail uses the installed marker", () => {
  expect(spilledOutput("Preview", { persistedOutputPath: "saved.txt", stdoutHoldsOutputEnd: true,
    stdout: "Start\n[… output cut here; the full output was saved to a file …]\nEnd" })?.tail).toBe("End");
});

test("only a signed-in watch can page a delivered tool result", async () => {
  const { peer, send, target, ready } = await create();
  const sent = send("Check a long result");
  await peer.command(sent);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const call = { type: "tool_use", id: "output-page", name: "Bash", input: { command: "check" } };
  const output = "result line with café\n".repeat(900) + "End of result.";
  const result = { type: "tool_result", tool_use_id: call.id, content: output };
  const nativeId = query.options.sessionId!;
  const toolMessage = { type: "assistant" as const, uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: { id: "result-call", content: [call] } };
  const resultMessage = { ...toolMessage, uuid: crypto.randomUUID(), type: "user" as const, message: { content: [result] } };
  query.final("result-call", call);
  query.emit(resultMessage);
  fake.save(nativeId, root, [
    { ...resultMessage, uuid: prompt.uuid!, message: { content: "Check a long result" } }, toolMessage, resultMessage,
  ]);
  query.result();
  const entryId = "tool:" + call.id;
  await view(peer, (frame) => frame.entries.some((entry) => entry.id === entryId && entry.tool?.omittedLines !== undefined));
  const ask = { type: "chat.step.output" as const, watchId: ready.watchId, requestId: crypto.randomUUID(), entryId };
  peer.send(ask);
  expect(await peer.take("error")).toMatchObject({ code: "FORBIDDEN" });

  const page = await WireClient.page(launch);
  peers.add(page);
  await page.open();
  await page.snapshot();
  const shown = await watch(page, target);
  page.send(ask);
  expect(await page.take("error")).toMatchObject({ code: "NOT_READY" });
  page.send({ ...ask, watchId: shown.watchId, entryId: "tool:unpublished" });
  expect(await page.take("chat.step.output.page")).toMatchObject({ state: "unavailable" });
  let offset: number | undefined;
  let reconstructed = "";
  do {
    page.send({ ...ask, watchId: shown.watchId, requestId: crypto.randomUUID(), offset });
    const reply = await page.take("chat.step.output.page");
    expect(reply.state).toBe("ready");
    if (reply.state !== "ready") throw new Error("Saved output was unavailable");
    expect(reply.text.length).toBeLessThanOrEqual(8192);
    reconstructed = reply.text + reconstructed;
    offset = reply.previous;
  } while (offset !== undefined);
  expect(reconstructed).toBe(output);
});

test.each(["characters", "lines"])("Claude output with a %s truncation marker remains partial in the row and panel", async (unit) => {
  const { peer, send, target } = await create();
  await peer.command(send("Check retained output"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const call = { type: "tool_use", id: "partial-output", name: "Bash", input: { command: "check" } };
  const output = `First line\n[2000 ${unit} truncated]\nmore\noutput\nLast line`;
  const result = { type: "tool_result", tool_use_id: call.id, is_error: unit === "characters", content: output };
  const nativeId = query.options.sessionId!;
  const toolMessage = { type: "assistant" as const, uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: { id: "call", content: [call] } };
  const resultMessage = { ...toolMessage, uuid: crypto.randomUUID(), type: "user" as const, message: { content: [result] } };
  query.emit(toolMessage);
  query.emit(resultMessage);
  fake.save(nativeId, root, [{ ...resultMessage, uuid: prompt.uuid!, message: prompt.message }, toolMessage, resultMessage]);
  query.result();
  const entryId = "tool:" + call.id;
  const finished = await view(peer, (frame) => frame.turn?.outcome === "completed");
  const tool = finished.entries.find(({ id }) => id === entryId)?.tool;
  expect(tool?.partial).toBe(true);
  expect(tool?.omittedLines).toBeUndefined();
  const page = await WireClient.page(launch);
  peers.add(page);
  await page.open();
  await page.snapshot();
  const shown = await watch(page, target);
  page.send({ type: "chat.step.output", watchId: shown.watchId, requestId: crypto.randomUUID(), entryId });
  expect(await page.take("chat.step.output.page")).toMatchObject({ state: "ready", text: output, partial: "provider" });
});

test("reads the last 256 KiB only from a regular file inside the matching session", async () => {
  const { readSpilledStep } = await import("../src/agents/claude/step-output.ts");
  const config = join(dir, "provider-config");
  const project = join(config, "projects", root.replace(/[^a-zA-Z0-9]/gu, "-"));
  const sessionId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const toolUseId = "test-output";
  const spill = join(project, sessionId, "tool-results");
  await mkdir(spill, { recursive: true, mode: 0o700 });
  const content = "Start\n" + "middle line\n".repeat(25_000) + "Last line\n";
  const transcript = { uuid: messageId, type: "user", sessionId, cwd: root,
    message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Preview" }] },
    toolUseResult: { persistedOutputPath: "/elsewhere/saved.txt", persistedOutputSize: content.length, stdout: "Only the start" } };
  await writeFile(join(project, sessionId + ".jsonl"), JSON.stringify(transcript) + "\n", { mode: 0o600 });
  const filename = join(spill, "saved.txt");
  await writeFile(filename, content, { mode: 0o600 });
  const identity = { sessionId, cwd: root, messageId, toolUseId };
  expect(await readSpilledStep(config, identity)).toMatchObject({
    text: content.slice(-256 * 1024), partial: "limit", totalBytes: content.length,
  });
  expect(await readSpilledStep(config, { ...identity, toolUseId: "another" })).toBeUndefined();
  const full = "a".repeat(34_080);
  const wrapper = "<persisted-output>\nOutput too large (33.3 KB)\nFull output saved to: /elsewhere/saved.txt\n</persisted-output>";
  await writeFile(filename, full, { mode: 0o600 });
  await writeFile(join(project, sessionId + ".jsonl"), JSON.stringify({ ...transcript,
    message: { content: [{ ...transcript.message.content[0], content: wrapper }] }, toolUseResult: {} }) + "\n");
  expect(await readSpilledStep(config, identity)).toMatchObject({ text: full, totalBytes: full.length, partial: undefined });
  await writeFile(join(project, sessionId + ".jsonl"), JSON.stringify(transcript) + "\n");
  const elsewhere = join(dir, "outside.txt");
  await rename(filename, elsewhere);
  await symlink(elsewhere, filename);
  const partial = { text: "Only the start", partial: "missing", totalBytes: content.length } as const;
  expect(await readSpilledStep(config, identity)).toEqual(partial);
  await rm(filename);
  await rename(spill, join(dir, "moved-results"));
  await rename(elsewhere, join(dir, "moved-results", "saved.txt"));
  await symlink(join(dir, "moved-results"), spill);
  expect(await readSpilledStep(config, identity)).toEqual(partial);
});

test("a running tool remains visible after timeline eviction and clears on result or turn end", () => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  timeline.final({ id: "before-shell", content: [{ type: "tool_use", id: "read", name: "Read" }] }, undefined, turn);
  const shell = { type: "tool_use", id: "shell", name: "Bash" };
  timeline.final({ id: "shell-tool", content: [shell] }, undefined, turn);
  for (let index = 0; index < 110; index++) {
    timeline.final({ id: `assistant-${index}`, content: [{ type: "text", text: "Working" }] }, undefined, turn);
  }
  expect(timeline.rows.some(({ role }) => role === "tool")).toBe(false);
  expect(timeline.runningToolLabel(turn)).toBe("Shell");
  timeline.results([{ type: "tool_result", tool_use_id: "shell", content: "completed" }]);
  expect(timeline.runningToolLabel(turn)).toBe("Read");
  timeline.final({ id: "delayed-shell", content: [shell] }, undefined, turn);
  expect(timeline.runningToolLabel(turn)).toBe("Read");
  timeline.settle(turn);
  expect(timeline.runningToolLabel(turn)).toBeUndefined();
});

test.each([
  ["mcp____read", undefined],
  ["mcp__", undefined],
  [`mcp__${"s".repeat(125)}__read`, "s".repeat(24)],
  ["  Bash  ", "Shell"],
  [" mcp__Figma__read ", "Figma"],
])("the running label uses the cleaned provider name from %s", (name, expected) => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  timeline.final({ id: "tool", content: [{ type: "tool_use", id: "mcp", name }] }, undefined, turn);
  expect(timeline.runningToolLabel(turn)).toBe(expected);
});

type PeekView = Extract<ServerMessage, { type: "chat.peek.view" }>;

function peekFrame<State extends PeekView["state"]>(peer: WireClient, watchId: string, state: State) {
  return peer.find((frame): frame is Extract<PeekView, { state: State }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.peek.view" && frame.watchId === watchId && frame.state === state);
}

async function openPeekTarget(peer: WireClient, profile: string) {
  const { result } = await peer.command(command("session.open", { projectRoot: root, profile }));
  return { sessionId: result!.sessionId!, agentId: result!.agentId!, watchId: crypto.randomUUID() };
}

function isPeekFrame(frame: ServerMessage | Uint8Array, watchId: string): frame is PeekView {
  return !(frame instanceof Uint8Array) && frame.type === "chat.peek.view" && frame.watchId === watchId;
}

async function peekThroughPump(peer: WireClient, watchId: string, profile: string) {
  // Consume this watch's earlier frames before the action under test. A queued frame from that action counts.
  // Committing a session pumps every watch before the command ack. Pong marks the end of those frames.
  await openPeekTarget(peer, profile);
  peer.send({ type: "ping" });
  const frame = await peer.find((frame): frame is PeekView | Extract<ServerMessage, { type: "pong" }> =>
    isPeekFrame(frame, watchId) || (!(frame instanceof Uint8Array) && frame.type === "pong"));
  if (frame.type !== "pong") await peer.take("pong");
  return frame;
}

function holdPeekRead() {
  return { started: Promise.withResolvers<void>(), finished: Promise.withResolvers<undefined>() };
}

test("Peek reads a saved final behind a long tool tail without opening the room", async () => {
  const { peer, target, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.context?.used === 123);
  const native = query.options.sessionId!;
  const saved = { session_id: native, parent_tool_use_id: null, parent_agent_id: null };
  const secret = "<script>Only Peek sees this</script>";
  const prefix = secret.padEnd(279, "x");
  const excerpt = prefix + "…";
  const at = "2026-12-05T08:00:00.000Z";
  const reply = {
    ...saved, type: "assistant" as const, uuid: crypto.randomUUID(), timestamp: at,
    message: { id: "reply", content: [{ type: "text", text: prefix + "🌿 and more" }] },
  };
  fake.save(native, root, [reply, ...Array.from({ length: 650 }, (_, index) => ({
    ...saved, type: "assistant" as const, uuid: crypto.randomUUID(),
    message: { id: `tool-${index}`, content: [{ type: "tool_use", id: `tool-${index}`, name: "Shell", input: {} }] },
  })), {
    ...saved, type: "user", uuid: crypto.randomUUID(), message: { content: "[Request interrupted by user]" },
  }, {
    ...saved, type: "user", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_result", tool_use_id: "tool-649" }] },
  }, {
    ...saved, type: "assistant", uuid: crypto.randomUUID(),
    message: { id: "placeholder", content: [{ type: "text", text: "No response requested." }] },
  }, {
    ...reply, uuid: crypto.randomUUID(), ...{ aborted: true },
    message: { id: "aborted", content: [{ type: "text", text: "Incomplete saved reply" }] },
  }, {
    ...reply, uuid: crypto.randomUUID(), ...{ interruptedByShutdown: true },
    message: { id: "shutdown", content: [{ type: "text", text: "Incomplete saved shutdown reply" }] },
  }, {
    ...reply, uuid: crypto.randomUUID(),
    message: { id: "synthetic", model: "<synthetic>", content: [{ type: "text", text: "[Request interrupted by user]" }] },
  }]);
  const { peer: roomPeer, target: roomTarget, send: sendRoom } = await create();
  await roomPeer.command(sendRoom());
  const roomQuery = await nextQuery(1);
  const roomPrompt = (await roomQuery.nextPrompt())!;
  roomQuery.init();
  roomQuery.echo(roomPrompt);
  roomQuery.result();
  await view(roomPeer, (frame) => frame.turn?.outcome === "completed");
  const roomNative = roomQuery.options.sessionId!;
  fake.save(roomNative, root, Array.from({ length: 140 }, (_, index) => ({
    ...saved, session_id: roomNative, type: "user", uuid: crypto.randomUUID(), message: { content: `Room message ${index}` },
  })));
  await launch.stop();
  await start();
  const reader = new WireClient(launch);
  peers.add(reader);
  await reader.open();
  await reader.snapshot();
  let probes = 0;
  fake.auth = async () => { probes++; return fake.signIn; };
  const watchId = crypto.randomUUID();
  reader.send({ type: "chat.peek.watch", ...target, watchId });
  expect(await peekFrame(reader, watchId, "ready"))
    .toMatchObject({ ...target, reply: { text: excerpt, at }, context: { used: 123, limit: 10_000 } });
  expect(fake.queries).toHaveLength(2);
  expect(probes).toBe(0);
  const head = await watch(reader, roomTarget);
  expect(head.history?.before).toBeDefined();
  const besideRoom = crypto.randomUUID();
  reader.send({ type: "chat.peek.watch", ...target, watchId: besideRoom });
  expect(await peekFrame(reader, besideRoom, "ready")).toMatchObject({ reply: { text: excerpt, at } });
  reader.send({ type: "chat.history", watchId: head.watchId, before: head.history!.before! });
  expect(await reader.take("chat.page")).toMatchObject({ ...roomTarget, gap: false });
  expect(probes).toBe(1);
});

function captureServerOutput() {
  const originalConsole = globalThis.console;
  const originalStdout = process.stdout.write;
  const originalStderr = process.stderr.write;
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const sink = (chunks: Buffer[]) => new Writable({
    write(chunk: Buffer, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
  });
  const stdout = sink(out);
  const stderr = sink(err);
  // Bun's native console bypasses process.stdout.write, so capture both routes.
  process.stdout.write = stdout.write.bind(stdout);
  process.stderr.write = stderr.write.bind(stderr);
  globalThis.console = Object.assign(new Console({ stdout, stderr }), {
    write(...data: Parameters<typeof originalConsole.write>) {
      const chunks = data.map((value) => {
        if (typeof value === "string") return Buffer.from(value);
        if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        return Buffer.from(value);
      });
      const bytes = Buffer.concat(chunks);
      stdout.write(bytes);
      return bytes.length;
    },
  });
  return {
    leaks(text: string) {
      return [
        ...(Buffer.concat(out).includes(text) ? ["stdout"] : []),
        ...(Buffer.concat(err).includes(text) ? ["stderr"] : []),
      ];
    },
    restore() {
      globalThis.console = originalConsole;
      process.stdout.write = originalStdout;
      process.stderr.write = originalStderr;
    },
  };
}

async function retentionObserver() {
  const reader = new WireClient(launch);
  peers.add(reader);
  await reader.open();
  return { reader, snapshot: await reader.snapshot() };
}

async function assertAbsentFromStateFiles(text: string, except?: string) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    if (path !== except) expect(Buffer.from(await Bun.file(path).arrayBuffer()).includes(text), relative(dir, path)).toBe(false);
  }
  return files.map((entry) => entry.name);
}

test.each(["cold", "warm"] as const)("Peek keeps %s preview text out of the feed, state files and server output", async (source) => {
  const text = `Private ${source} Peek reply ${crypto.randomUUID()}`;
  const capture = captureServerOutput();
  try {
    const { peer, target, send } = await create();
    let observer = source === "warm" ? await retentionObserver() : undefined;
    await peer.command(send());
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    query.final("retention", { type: "text", text });
    query.result();
    await view(peer, (frame) => frame.turn?.outcome === "completed");
    if (!observer) {
      const native = query.options.sessionId!;
      fake.save(native, root, [{
        type: "assistant", session_id: native, uuid: crypto.randomUUID(), parent_tool_use_id: null, parent_agent_id: null,
        message: { id: "retention", content: [{ type: "text", text }] },
      }]);
      await launch.stop();
      await start();
      observer = await retentionObserver();
    }
    const { reader, snapshot } = observer;
    const watchId = crypto.randomUUID();
    reader.send({ type: "chat.peek.watch", ...target, watchId });
    expect(await peekFrame(reader, watchId, "ready")).toMatchObject({ reply: { text } });
    expect(JSON.stringify(snapshot.rows)).not.toContain(text);
    const marker = await reader.command(command("session.open", { projectRoot: root }));
    expect(marker.status).toBe("applied");
    // Read every change through the marker so earlier changes from the warm reply are covered.
    for (;;) {
      const frame = await reader.take("state.change");
      expect(JSON.stringify(frame)).not.toContain(text);
      if (frame.changes.some((change) => change.kind === "upsert" && change.row.entity === "session" &&
        change.row.value.id === marker.result?.sessionId)) break;
    }
    expect(await assertAbsentFromStateFiles(text)).toEqual(expect.arrayContaining([
      "lanehouse.sqlite", "lanehouse.sqlite-wal", "lanehouse.sqlite-shm",
    ]));
    await launch.stop();
    await assertAbsentFromStateFiles(text);
    expect(capture.leaks(text)).toEqual([]);
  } finally {
    capture.restore();
  }
});

async function assertNoApprovalInput(markers: string[], live: boolean) {
  for (const marker of markers) {
    const files = await assertAbsentFromStateFiles(marker);
    expect(files).toContain("lanehouse.sqlite");
    if (live) expect(files).toEqual(expect.arrayContaining(["lanehouse.sqlite-wal", "lanehouse.sqlite-shm"]));
  }
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  for (const table of [
    "change_feed", "command_receipts", "projects", "worktrees", "sessions", "agents", "terminals", "requests",
    "protocol_tool_approvals",
  ]) {
    const rows = db.query(`SELECT * FROM ${table}`).all();
    if (table === "change_feed" || table === "command_receipts") expect(rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(rows);
    for (const marker of markers) expect(serialized, table).not.toContain(marker);
  }
}

test("pending and settled approvals keep input out of state, roster, receipts and server output", async () => {
  const capture = captureServerOutput();
  try {
    const { peer, target, send, welcome } = await create();
    const request = send();
    expect(await peer.command({ ...request, args: { ...request.args, approvals: true } })).toMatchObject({ status: "accepted" });
    const query = await nextQuery();
    query.init();
    query.echo((await query.nextPrompt())!);
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });

    const allowedWrite = { file_path: join(root, `allowed-${crypto.randomUUID()}.txt`), content: `allowed-body-${crypto.randomUUID()}` };
    const deniedWrite = { file_path: join(root, `denied-${crypto.randomUUID()}.txt`), content: `denied-body-${crypto.randomUUID()}` };
    const bash = { command: `echo command-${crypto.randomUUID()}` };
    const abortedWrite = { file_path: join(root, `aborted-${crypto.randomUUID()}.txt`), content: `aborted-body-${crypto.randomUUID()}` };
    const shutdownWrite = { file_path: join(root, `shutdown-${crypto.randomUUID()}.txt`), content: `shutdown-body-${crypto.randomUUID()}` };
    const read = { file_path: join(root, `read-${crypto.randomUUID()}.txt`), offset: 3 };
    const markers = [read.file_path,
      ...[allowedWrite, deniedWrite, bash, abortedWrite, shutdownWrite].flatMap((input) => Object.values(input))];
    const readId = "tool:tool_retention_read";
    const writePreviewId = "tool:tool_retention_write_preview";
    query.final("msg_retention_preapproval",
      { type: "tool_use", id: "tool_retention_read", name: "Read", input: read },
      { type: "tool_use", id: "tool_retention_write_preview", name: "Write", input: allowedWrite });
    const previews = await view(peer, (frame) => frame.entries.some(({ id }) => id === writePreviewId));
    expect(previews.entries.find(({ id }) => id === writePreviewId)).toMatchObject({
      text: "", tool: { name: "Write", inputSummary: allowedWrite.file_path },
    });
    expect(previews.entries.find(({ id }) => id === readId)).toMatchObject({
      text: '{"offset":3}', tool: { name: "Read", inputSummary: read.file_path },
    });
    const calls = [["Write", allowedWrite, "allow_once"], ["Write", deniedWrite, "deny"], ["Bash", bash, "deny"]] as const;
    const requestTool = (tool: string, input: Record<string, unknown>, toolUseID: string, signal = new AbortController().signal) => {
      query.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: tool, input });
      return query.options.canUseTool!(tool, input, { signal, toolUseID, requestId: crypto.randomUUID() });
    };
    const callbacks = calls.map(([tool, input], index) => requestTool(tool, input, `tool_retention_${index}`));
    const pending = await view(peer, (frame) => frame.approvals?.length === calls.length);
    expect(pending.approvals?.every(({ reviewable }) => reviewable)).toBe(true);
    const checkLive = async (requestCount: number) => {
      await assertNoApprovalInput(markers, true);
      const { snapshot } = await retentionObserver();
      expect(snapshot.rows.filter(({ entity }) => entity === "request")).toHaveLength(requestCount);
      for (const marker of markers) {
        expect(JSON.stringify(snapshot.rows)).not.toContain(marker);
        expect(capture.leaks(marker)).toEqual([]);
      }
    };
    await checkLive(3);

    for (const [index, [, , decision]] of calls.entries()) {
      const { id, revision } = pending.approvals![index]!;
      const choice = command("approval.decide", { ...target, generation: pending.generation, requestId: id, revision, decision });
      expect(await peer.command({ ...choice, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
      expect(await callbacks[index]).toMatchObject({ behavior: decision === "allow_once" ? "allow" : "deny" });
    }
    await checkLive(0);

    const abort = new AbortController();
    const abortedId = "tool_retention_aborted";
    const aborted = requestTool("Write", abortedWrite, abortedId, abort.signal);
    await view(peer, (frame) => !!frame.approvals?.some(({ entryId }) => entryId === "tool:" + abortedId));
    abort.abort();
    expect(await aborted).toMatchObject({ behavior: "deny", toolUseID: abortedId, interrupt: true });
    await view(peer, (frame) => frame.entries.some(({ id, approval }) => id === "tool:" + abortedId && approval?.state === "cancelled"));
    await checkLive(0);

    const shutdownId = "tool_retention_shutdown";
    const pendingAtShutdown = requestTool("Write", shutdownWrite, shutdownId);
    await view(peer, (frame) => !!frame.approvals?.some(({ entryId }) => entryId === "tool:" + shutdownId));
    await checkLive(1);
    await launch.stop();
    expect(await pendingAtShutdown).toMatchObject({ behavior: "deny", toolUseID: shutdownId, interrupt: true });
    await assertNoApprovalInput(markers, false);
    for (const marker of markers) expect(capture.leaks(marker)).toEqual([]);
    using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
    expect(db.query("SELECT tool_use_id, outcome FROM protocol_tool_approvals WHERE tool_use_id IN (?, ?) ORDER BY tool_use_id")
      .all(abortedId, shutdownId)).toEqual([
      { tool_use_id: abortedId, outcome: "cancelled" },
      { tool_use_id: shutdownId, outcome: "cancelled" },
    ]);
    expect(db.query("SELECT id FROM requests").all()).toEqual([]);
  } finally {
    capture.restore();
  }
});

test("Peek requires sync and rejects terminal, mismatched agent and forbidden workspace targets", async () => {
  const { peer, welcome } = await connect();
  const open = (profile?: string) => peer.command(command("session.open", { projectRoot: root, profile }));
  const protocol = (await open(welcome.chatProfiles![0]!.id)).result!;
  const other = (await open(welcome.chatProfiles![0]!.id)).result!;
  const session = (await open()).result!.sessionId!;
  const startTerminal = command("agent.start", { sessionId: session, role: "lead", grid: { cols: 80, rows: 24 } });
  await peer.command(startTerminal);
  const terminal = (await settle(peer, startTerminal.commandId)).result!;
  expect(terminal.agentId).toBeDefined();
  const target = { sessionId: protocol.sessionId!, agentId: protocol.agentId!, watchId: crypto.randomUUID() };
  const syncing = new WireClient(launch);
  peers.add(syncing);
  await syncing.open();
  syncing.send({ type: "chat.peek.watch", ...target });
  expect(await syncing.take("error")).toMatchObject({ code: "NOT_READY" });
  await syncing.snapshot();
  for (const invalid of [
    { sessionId: session, agentId: terminal.agentId! },
    { sessionId: protocol.sessionId!, agentId: other.agentId! },
    { sessionId: crypto.randomUUID(), agentId: protocol.agentId! },
  ]) {
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.peek.watch", ...invalid, watchId });
    expect(await peekFrame(peer, watchId, "unavailable")).toMatchObject({ reason: "TARGET_UNAVAILABLE" });
  }
  allow = false;
  peer.send({ type: "chat.peek.watch", ...target });
  expect(await peekFrame(peer, target.watchId, "unavailable")).toMatchObject({ reason: "TARGET_UNAVAILABLE" });
  expect(fake.reads).toEqual([]);
});

test.each([
  ["saved", "SDK errors", { error: "rate_limit" }, "Provider error text"],
  ["live", "SDK errors", { error: "rate_limit" }, "Provider error text"],
  ["saved", "whitespace-only finals", {}, " \n\t "],
] as const)("Peek excludes %s %s from its latest reply", async (source, _reason, flags, text) => {
  const { peer, target, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const native = query.options.sessionId!;
  const assistant = (id: string, text: string) => ({
    type: "assistant" as const, session_id: native, uuid: crypto.randomUUID(), parent_tool_use_id: null, parent_agent_id: null,
    message: { id, model: "claude-sonnet-test", content: [{ type: "text", text }] },
  });
  const valid = assistant("valid", "Previous verified reply");
  const invalid = { ...assistant("invalid", text), ...flags };
  if (source === "live") {
    query.emit(valid);
    query.emit(invalid);
  }
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");

  let observer = peer;
  if (source === "saved") {
    fake.save(native, root, [valid, invalid]);
    await launch.stop();
    await start();
    observer = (await connect()).peer;
  }
  const watchId = crypto.randomUUID();
  observer.send({ type: "chat.peek.watch", ...target, watchId });
  expect(await peekFrame(observer, watchId, "ready")).toMatchObject({ reply: { text: "Previous verified reply" } });
});

test("Peek shares cold reads, retries capacity when one slot frees, and drops replaced views", async () => {
  const { peer, welcome } = await connect();
  const { peer: replacing } = await connect();
  const { peer: observer } = await connect();
  const profile = welcome.chatProfiles![0]!.id;
  const a = await openPeekTarget(peer, profile);
  const b = await openPeekTarget(peer, profile);
  const c = await openPeekTarget(peer, profile);
  const first = holdPeekRead();
  const second = holdPeekRead();
  const reads = [first, second];
  let calls = 0;
  fake.history.info = async () => {
    const read = reads[calls++];
    read?.started.resolve();
    return read?.finished.promise;
  };
  try {
    replacing.send({ type: "chat.peek.watch", ...a });
    await peekFrame(replacing, a.watchId, "loading");
    await first.started.promise;
    observer.send({ type: "chat.peek.watch", ...a });
    await peekFrame(observer, a.watchId, "loading");
    replacing.send({ type: "chat.peek.watch", ...b });
    await peekFrame(replacing, b.watchId, "loading");
    await second.started.promise;
    peer.send({ type: "chat.peek.watch", ...c });
    expect(await peekFrame(peer, c.watchId, "unavailable")).toMatchObject({ reason: "CAPACITY" });
    replacing.send({ type: "chat.peek.unwatch", watchId: a.watchId });
    first.finished.resolve(undefined);
    expect((await peekFrame(observer, a.watchId, "ready")).reply).toBeUndefined();
    expect((await peekFrame(peer, c.watchId, "ready")).reply).toBeUndefined();
    second.finished.resolve(undefined);
    expect((await peekFrame(replacing, b.watchId, "ready")).reply).toBeUndefined();
    expect(calls).toBe(3);
    expect(await peekThroughPump(replacing, a.watchId, profile)).toEqual({ type: "pong" });
    // A read that settled in time keeps its view after the old deadline would have passed.
    clock.advance(750);
    expect(await peekThroughPump(observer, a.watchId, profile)).toEqual({ type: "pong" });
  } finally {
    for (const read of reads) read.finished.resolve(undefined);
  }
});

test("Peek uses an unavailable reason for expired and over-budget saved history", async () => {
  const { peer, welcome } = await connect();
  const profile = welcome.chatProfiles![0]!.id;
  async function target() {
    const { result } = await peer.command(command("session.open", { projectRoot: root, profile }));
    return { sessionId: result!.sessionId!, agentId: result!.agentId! };
  }
  const slow = holdPeekRead();
  fake.history.info = () => {
    slow.started.resolve();
    return slow.finished.promise;
  };
  const expired = crypto.randomUUID();
  try {
    peer.send({ type: "chat.peek.watch", ...await target(), watchId: expired });
    await peekFrame(peer, expired, "loading");
    await slow.started.promise;
    clock.advance(749);
    expect(await peekThroughPump(peer, expired, profile)).toEqual({ type: "pong" });
    clock.advance(1);
    expect(await peekThroughPump(peer, expired, profile)).toMatchObject({ state: "unavailable", reason: "HISTORY_TIMEOUT" });
  } finally {
    slow.finished.resolve(undefined);
  }
  fake.history.info = async (id) => ({ sessionId: id, summary: "", cwd: root, lastModified: 0, fileSize: 64 * 1024 * 1024 });
  const large = crypto.randomUUID();
  peer.send({ type: "chat.peek.watch", ...await target(), watchId: large });
  expect(await peekFrame(peer, large, "unavailable")).toMatchObject({ reason: "HISTORY_LIMIT" });
  expect(fake.reads).toEqual([]);
  fake.history.info = async (id) => ({ sessionId: id, summary: "", cwd: dir, lastModified: 0, fileSize: 100 });
  const misplaced = crypto.randomUUID();
  peer.send({ type: "chat.peek.watch", ...await target(), watchId: misplaced });
  expect(await peekFrame(peer, misplaced, "unavailable")).toMatchObject({ reason: "HISTORY_UNAVAILABLE" });
  expect(fake.reads).toEqual([]);
  fake.history.info = async (id) => ({ sessionId: id, summary: "", cwd: root, lastModified: 0, fileSize: 1024 * 1024 });
  fake.history.messages = async (id) => Array.from({ length: 5000 }, () => ({
    type: "user", uuid: crypto.randomUUID(), session_id: id, parent_tool_use_id: null, parent_agent_id: null,
    message: { content: "A prompt" },
  }));
  const long = crypto.randomUUID();
  peer.send({ type: "chat.peek.watch", ...await target(), watchId: long });
  expect(await peekFrame(peer, long, "unavailable")).toMatchObject({ reason: "HISTORY_LIMIT" });
});

test("Peek rejects a read that settles at the deadline before the timer fires", async () => {
  const { peer, welcome } = await connect();
  const target = await openPeekTarget(peer, welcome.chatProfiles![0]!.id);
  const read = holdPeekRead();
  fake.history.info = () => {
    read.started.resolve();
    return read.finished.promise;
  };
  try {
    peer.send({ type: "chat.peek.watch", ...target });
    await peekFrame(peer, target.watchId, "loading");
    await read.started.promise;
    clock.advanceWithoutTimers(750);
    read.finished.resolve(undefined);
    expect(await peer.find((frame): frame is PeekView => isPeekFrame(frame, target.watchId)))
      .toMatchObject({ state: "unavailable", reason: "HISTORY_TIMEOUT" });
  } finally {
    read.finished.resolve(undefined);
  }
});

test("Peek releases two timed-out slots and discards a late reply", async () => {
  const { peer, welcome } = await connect();
  const { peer: second } = await connect();
  const { peer: third } = await connect();
  const profile = welcome.chatProfiles![0]!.id;
  const a = await openPeekTarget(peer, profile);
  const b = await openPeekTarget(peer, profile);
  const c = await openPeekTarget(peer, profile);
  const d = await openPeekTarget(peer, profile);
  const waiting = await openPeekTarget(peer, profile);
  const held = Array.from({ length: 4 }, holdPeekRead);
  const originalInfo = fake.history.info;
  let calls = 0;
  fake.history.info = async (id, cwd) => {
    const read = calls++;
    held[read]?.started.resolve();
    await held[read]?.finished.promise;
    if (read === 0) {
      fake.save(id, cwd, [{
        type: "assistant", session_id: id, uuid: crypto.randomUUID(), parent_tool_use_id: null, parent_agent_id: null,
        message: { id: "late", content: [{ type: "text", text: "Reply from the abandoned read" }] },
      }]);
    }
    return originalInfo(id, cwd);
  };
  try {
    peer.send({ type: "chat.peek.watch", ...a });
    await peekFrame(peer, a.watchId, "loading");
    await held[0]!.started.promise;
    second.send({ type: "chat.peek.watch", ...b });
    await peekFrame(second, b.watchId, "loading");
    await held[1]!.started.promise;
    clock.advance(750);
    expect(await peekThroughPump(peer, a.watchId, profile)).toMatchObject({ state: "unavailable", reason: "HISTORY_TIMEOUT" });
    expect(await peekFrame(second, b.watchId, "unavailable")).toMatchObject({ reason: "HISTORY_TIMEOUT" });

    second.send({ type: "chat.peek.watch", ...c });
    third.send({ type: "chat.peek.watch", ...d });
    expect(await second.find((frame): frame is PeekView => isPeekFrame(frame, c.watchId))).toMatchObject({ state: "loading" });
    expect(await third.find((frame): frame is PeekView => isPeekFrame(frame, d.watchId))).toMatchObject({ state: "loading" });
    await Promise.all(held.slice(2).map(({ started }) => started.promise));
    clock.advance(750);
    third.send({ type: "chat.peek.watch", ...waiting });
    expect(await peekFrame(third, waiting.watchId, "unavailable")).toMatchObject({ reason: "CAPACITY" });

    // Admission proves the first abandoned read finished before we check its original watch.
    held[0]!.finished.resolve(undefined);
    expect(await peekFrame(third, waiting.watchId, "ready")).toMatchObject({ ...waiting });
    expect(await peekThroughPump(peer, a.watchId, profile)).toEqual({ type: "pong" });
  } finally {
    for (const read of held) read.finished.resolve(undefined);
  }
});

test("Peek caps abandoned reads at four and retries admission after one settles", async () => {
  const { peer, welcome } = await connect();
  const { peer: second } = await connect();
  const profile = welcome.chatProfiles![0]!.id;
  const held = Array.from({ length: 4 }, holdPeekRead);
  const admitted = holdPeekRead();
  const reads = [...held, admitted];
  let calls = 0;
  fake.history.info = async () => {
    const read = reads[calls++];
    read?.started.resolve();
    return read?.finished.promise;
  };
  try {
    for (let batch = 0; batch < 2; batch++) {
      const a = await openPeekTarget(peer, profile);
      const b = await openPeekTarget(peer, profile);
      peer.send({ type: "chat.peek.watch", ...a });
      second.send({ type: "chat.peek.watch", ...b });
      await peekFrame(peer, a.watchId, "loading");
      await peekFrame(second, b.watchId, "loading");
      await Promise.all(held.slice(batch * 2, batch * 2 + 2).map(({ started }) => started.promise));
      clock.advance(750);
      expect(await peekThroughPump(peer, a.watchId, profile)).toMatchObject({ state: "unavailable", reason: "HISTORY_TIMEOUT" });
      expect(await peekFrame(second, b.watchId, "unavailable")).toMatchObject({ reason: "HISTORY_TIMEOUT" });
    }
    const next = await openPeekTarget(peer, profile);
    peer.send({ type: "chat.peek.watch", ...next });
    expect(await peer.find((frame): frame is PeekView => isPeekFrame(frame, next.watchId)))
      .toMatchObject({ state: "unavailable", reason: "CAPACITY" });
    expect(calls).toBe(4);
    held[0]!.finished.resolve(undefined);
    await peekFrame(peer, next.watchId, "loading");
    await admitted.started.promise;
    const waiting = await openPeekTarget(peer, profile);
    second.send({ type: "chat.peek.watch", ...waiting });
    const refused = await second.find((frame): frame is PeekView => isPeekFrame(frame, waiting.watchId));
    expect(refused).toMatchObject({ state: "unavailable", reason: "CAPACITY" });
    expect(calls).toBe(5);
    admitted.finished.resolve(undefined);
    expect(await peekFrame(peer, next.watchId, "ready")).toMatchObject({ ...next });
    expect(await peekFrame(second, waiting.watchId, "ready")).toMatchObject({ ...waiting });
    expect(calls).toBe(6);
  } finally {
    for (const read of reads) read.finished.resolve(undefined);
  }
});

function view(peer: WireClient, predicate: (view: View) => boolean) {
  return peer.find((frame): frame is View =>
    !(frame instanceof Uint8Array) && frame.type === "chat.view" && predicate(frame));
}

function nextQuery(index = 0) {
  return fake.liveQuery(index);
}

function failedHistory(frame: View) {
  return frame.state === "error" && frame.legacyTerminal === undefined && frame.message?.includes("Saved conversation unavailable");
}

test.each(["offline", "wrong epoch", "wrong id", "wrong folder", "queued spawn", "pending stop",
  "clean exit", "never opened", "evicted", "recorded disappearance", "cleanup failed", "missing history"] as const)(
  "legacy terminal recovery fences a conversation with %s", async (failure) => {
    const { target } = await create();
    await launch.stop();
    const terminalId = crypto.randomUUID();
    const holderEpoch = holder.epoch;
    const grid = { cols: 80, rows: 24 };
    const store = new StateStore(dir);
    const agent = store.get("agent", target.agentId)!;
    const native = store.conversations.get(agent.id)!.nativeId;
    store.write(() => {
      store.conversations.confirm(agent.id);
      store.put({ entity: "terminal", value: { id: terminalId, holderEpoch, spawnOrdinal: 1,
        sessionId: target.sessionId, worktreeId: agent.worktreeId, grid, name: "Conversation terminal",
        ...(failure === "recorded disappearance"
          ? { lifecycle: "exited", exit: { observedAt: new Date().toISOString(), reason: "inventory_missing" } }
          : { lifecycle: "running" }),
        createdAt: new Date().toISOString() } });
    });
    store.close();
    using db = new Database(join(dir, "lanehouse.sqlite"));
    db.run("INSERT INTO protocol_chat_handoffs VALUES (?, ?, ?)",
      [agent.id, terminalId, failure === "never opened" ? "opening" : "terminal"]);
    if (failure !== "never opened" && failure !== "queued spawn" && failure !== "recorded disappearance") {
      await holder.spawn({ terminalId, holderEpoch, spawnOrdinal: 1, cwd: root, grid,
        name: "Conversation terminal", argv: ["/fake/terminal-agent"] });
    }
    if (failure !== "missing history") fake.save(native, root, [{
      session_id: native, parent_agent_id: null, parent_tool_use_id: null, uuid: crypto.randomUUID(),
      type: "assistant", message: { id: "terminal-reply", content: [{ type: "text", text: "Saved in the terminal" }] },
    }]);
    const stop = holder.stop.bind(holder);
    holder.failStopBeforeExit = failure === "pending stop";
    if (failure === "offline") holder.available = false;
    if (failure === "wrong epoch" || failure === "recorded disappearance") holder.replace();
    if (failure === "wrong id") holder.terms.get(terminalId)!.terminalId = crypto.randomUUID();
    if (failure === "wrong folder") holder.terms.get(terminalId)!.cwd = dir;
    if (failure === "evicted") {
      await holder.stop({ terminalId, holderEpoch });
      holder.terms.delete(terminalId);
    }
    if (failure === "cleanup failed") {
      await holder.stop({ terminalId, holderEpoch });
      holder.terms.get(terminalId)!.exit!.cleanupFailed = true;
    }
    await start();
    const { peer, welcome } = await connect();
    const blocked = await watch(peer, target);
    if (failure === "missing history") {
      expect(failedHistory(blocked)).toBe(true);
      expect(db.query("SELECT 1 FROM protocol_chat_handoffs").get()).toBeNull();
      await launch.stop();
      await start();
      expect(failedHistory(await watch((await connect()).peer, target))).toBe(true);
      return;
    }
    if (failure === "clean exit" || failure === "never opened" || failure === "evicted" || failure === "recorded disappearance") {
      expect(blocked).toMatchObject({ legacyTerminal: "restored", state: "ready",
        entries: [expect.objectContaining({ text: "Saved in the terminal" })] });
      expect(db.query("SELECT 1 FROM protocol_chat_handoffs").get()).toBeNull();
      expect(holder.terms.get(terminalId)?.lifecycle).toBe(failure === "clean exit" ? "exited" : undefined);
      await launch.stop();
      await start();
      const reloaded = await watch((await connect()).peer, target);
      expect(reloaded).toMatchObject({ state: "ready", entries: [expect.objectContaining({ text: "Saved in the terminal" })] });
      expect(reloaded.legacyTerminal).toBeUndefined();
      return;
    }
    expect(blocked).toMatchObject({ legacyTerminal: "blocked", state: "error" });
    const send = () => peer.command({ ...command("chat.send", { ...target, generation: blocked.generation,
      text: "While old writer exists", effort: "default" }), serverLaunchId: welcome.serverLaunchId });
    expect(await send()).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    expect(fake.queries).toHaveLength(0);
    if (failure !== "pending stop") {
      if (failure === "cleanup failed") holder.terms.delete(terminalId);
      await launch.stop();
      await start();
      const next = await connect();
      const fenced = await watch(next.peer, target);
      expect(fenced).toMatchObject({ legacyTerminal: "blocked", state: "error" });
      const args = { ...target, generation: fenced.generation };
      for (const attempt of [command("chat.send", { ...args, text: "Blocked", effort: "default" }),
        command("chat.queue", { ...args, text: "Blocked", effort: "default" }), command("chat.configure", { ...args, mode: "plan" })]) {
        expect(await next.peer.command({ ...attempt, serverLaunchId: next.welcome.serverLaunchId }))
          .toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
      }
      if (failure === "wrong epoch") {
        const close = command("session.close", { sessionId: target.sessionId });
        expect(await next.peer.command(close)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
        const page = await WireClient.page(launch);
        peers.add(page);
        await page.open();
        await page.snapshot();
        expect(await page.command({ ...close, commandId: Bun.randomUUIDv7() })).toMatchObject({ status: "applied" });
        expect(await next.peer.command(close)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
        await launch.stop();
        await start();
        expect((await connect()).rows.some((row) => row.entity === "session" && row.value.id === target.sessionId)).toBe(false);
        expect(savedBinding(target.agentId)).toMatchObject({ native_id: native });
      }
      expect(fake.queries).toHaveLength(0);
      return;
    }
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    holder.failStopBeforeExit = false;
    holder.stop = async (identity) => { entered.resolve(); await release.promise; await stop(identity); };
    const retry = peer.command({ ...command("chat.retry_legacy_terminal", target), serverLaunchId: welcome.serverLaunchId });
    await entered.promise;
    try {
      expect(await send()).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    } finally {
      release.resolve();
    }
    expect(await retry).toMatchObject({ status: "applied" });
    const restored = await view(peer, (frame) => frame.legacyTerminal === "restored");
    expect(restored.entries.some(({ text }) => text === "Saved in the terminal")).toBe(true);
    expect(fake.queries).toHaveLength(0);
    expect(await peer.command({ ...command("chat.send", { ...target, generation: restored.generation,
      text: "Continue here", effort: "default" }), serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "accepted" });
    expect((await nextQuery()).options.resume).toBe(native);
  });

test.each(["default", "bypass"] as const)("only a paired page opens and attaches to one plain shell beside a %s worktree chat", async (mode) => {
  const workspace = await mkdtemp(join(root, "worktree-"));
  const { peer: cli, target, send, ready } = await create(undefined, workspace);
  const page = await WireClient.page(launch);
  peers.add(page);
  const welcome = await page.open();
  await page.snapshot();
  expect(await page.command({ ...command("chat.configure", { ...target, generation: ready.generation, mode }),
    serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  await cli.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  const open = () => command("terminal.open", { sessionId: target.sessionId, grid: { cols: 80, rows: 24 } });
  expect(await cli.command(open())).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  const origin = new URL(launch.url).origin;
  const { ticket } = await (await fetch(new URL("/api/ws-ticket", origin), {
    method: "POST", headers: { origin, authorization: `Bearer ${launch.token}` },
  })).json();
  const ticketPeer = new WireClient(launch, true, 4000, ticket);
  peers.add(ticketPeer);
  await ticketPeer.open();
  await ticketPeer.snapshot();
  expect(await ticketPeer.command(open())).toMatchObject({ status: "rejected", code: "FORBIDDEN" });

  for (const peer of [cli, ticketPeer, page]) {
    expect(await peer.command(command("agent.start", { sessionId: target.sessionId, role: "lead", grid: { cols: 80, rows: 24 } })))
      .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  }
  expect(holder.spawnCalls).toHaveLength(0);
  const first = open();
  const opened = await page.command(first);
  expect(opened.status).toBe("accepted");
  expect(await page.command(open())).toMatchObject({ status: "applied", result: opened.result });
  expect(await cli.command(first)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await settle(page, first.commandId)).toMatchObject({ status: "applied" });

  const attach = { type: "terminal.attach", terminalId: opened.result!.terminalId!, holderEpoch: holder.epoch, access: "control" } as const;
  for (const peer of [cli, ticketPeer]) {
    peer.send(attach);
    expect(await peer.take("error")).toMatchObject({ code: "FORBIDDEN" });
  }
  page.send(attach);
  expect(await page.take("terminal.attached")).toMatchObject({ terminalId: attach.terminalId });
  expect(holder.spawnSpecs).toEqual([expect.objectContaining({ cwd: workspace, name: "Shell", argv: [expect.any(String), "-l"] })]);
  expect(holder.spawnSpecs[0]?.extraEnv).toBeUndefined();
  expect(query.closed).toBe(false);
});

test("loaded room history is in place when a prompt arrives while auth is pending", async () => {
  const { target, peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  const native = query.options.sessionId!;
  const previous = "Saved reply before the next prompt";
  fake.save(native, root, [{
    type: "assistant", session_id: native, uuid: crypto.randomUUID(), parent_tool_use_id: null, parent_agent_id: null,
    message: { id: "previous", content: [{ type: "text", text: previous }] },
  }]);
  await launch.stop();
  await start();
  const { peer: reader, welcome } = await connect();
  const auth = Promise.withResolvers<typeof fake.signIn>();
  fake.auth = () => auth.promise;
  const loaded = Promise.withResolvers<void>();
  const messages = fake.history.messages;
  fake.history.messages = async (...args) => {
    const rows = await messages(...args);
    loaded.resolve();
    return rows;
  };
  try {
    reader.send({ type: "chat.watch", ...target, watchId: crypto.randomUUID() });
    const loading = await view(reader, (frame) => frame.state === "loading");
    await loaded.promise;
    await drain();
    const next = command("chat.send", { effort: "default", ...target, generation: loading.generation, text: "Queued while waiting for auth" });
    expect(await reader.command({ ...next, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "accepted" });
    const pending = await view(reader, (frame) => frame.entries.some((entry) => entry.id === next.commandId));
    expect(pending.state).toBe("loading");
    expect(pending.entries.map(({ text }) => text)).toEqual([previous, next.args.text]);
  } finally {
    auth.resolve(fake.signIn);
  }
  expect((await view(reader, (frame) => frame.state === "ready")).entries[0]?.text).toBe(previous);
});

test("names the chat from its first confirmed line and sends the title to older tabs and restart snapshots", async () => {
  const { peer, send, target } = await create("Claude chat");
  const { peer: other, rows } = await connect(false);
  expect(rows).toContainEqual(expect.objectContaining({
    entity: "session", value: expect.objectContaining({ id: target.sessionId, title: "Claude chat" }),
  }));
  const request = send("  <em>Plan</em>\t \u202e the launch\u0080 checklist with the product team by Friday \nIgnored second line");
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  const patch = await other.take("state.change");
  expect(patch.changes.some((change) => change.kind === "upsert" && change.row.entity === "session")).toBe(false);
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  const title = "<em>Plan</em> the launch checklist with the product team by…";
  expect((await other.take("state.change")).changes).toContainEqual({
    kind: "upsert", row: { entity: "session", value: expect.objectContaining({ id: target.sessionId, title }) },
  });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  const followup = send("A different title");
  await peer.command(followup);
  query.echo((await query.nextPrompt())!);
  expect(await settle(peer, followup.commandId)).toMatchObject({ status: "applied" });
  await launch.stop();
  await start();
  expect(await storedTitle(target.sessionId)).toBe(title);
});

test.each(["/help", "/compact retain budget context"])(
  "a whitespace send and confirmed standalone slash command %s leave the title as a placeholder", async (text) => {
    const { peer, send, target } = await create();
    expect(await peer.command(send(" \t\n "))).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
    expect(await storedTitle(target.sessionId)).toBe("Claude chat");
    const request = send(`  ${text}\u0085 `);
    expect(await peer.command(request)).toMatchObject({ status: "accepted" });
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
    expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  },
);

test("a confirmed first prompt keeps the custom title supplied when opening the conversation", async () => {
  const { peer, send, target } = await create("Session");
  const request = send("Different first prompt");
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  expect(await storedTitle(target.sessionId)).toBe("Session");
});

test("chat titles use the next confirmed real prompt after a slash command and restart", async () => {
  const { peer, send, target } = await create();
  const slash = send("/compact");
  expect(await peer.command(slash)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  const nativeId = query.options.sessionId!;
  fake.save(nativeId, root, [{ type: "user", uuid: slash.commandId, session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: prompt.message }]);
  await launch.stop();
  await start();

  const { peer: next, welcome } = await connect();
  const { generation } = await watch(next, target);
  const request = { ...command("chat.send", { effort: "default", ...target, generation, text: "Fix the flaky login test" }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await next.command(request)).toMatchObject({ status: "accepted" });
  const resumed = await nextQuery(1);
  resumed.init();
  resumed.echo((await resumed.nextPrompt())!);
  expect(await settle(next, request.commandId)).toMatchObject({ status: "applied" });
  expect(await storedTitle(target.sessionId)).toBe("Fix the flaky login test");
});

const family = "👨‍👩‍👧‍👦";
const longPrefix = "See " + "x".repeat(54);
test.each([
  ["invisible formatting", "\u200b\u200b\u2060", "Claude chat"],
  ["only combining marks and joiners", "\u0301\u200d", "Claude chat"],
  ["formatting amid visible text", "pay\u200bpal \u2060report", "paypal report"],
  ["a whole emoji at the cutoff", longPrefix + family + "xyz", longPrefix + family + "…"],
  ["a whole Hangul grapheme at the cutoff", longPrefix + "\u1100\u1161xyz", longPrefix + "\u1100\u1161…"],
  ["bounded combining marks", "a" + "\u0301".repeat(10_000), "a\u0301\u0301\u0301"],
  ["a clipped excerpt with only combining marks", "\u0301 ".repeat(60) + "actual", "Claude chat"],
  ["an early word boundary", "see " + "x".repeat(120), "see " + "x".repeat(55) + "…"],
  ["a long single token", "T".repeat(40), "Claude chat"],
  ["a short single token", "T".repeat(39), "T".repeat(39)],
  ["a URL with a private path", "https://docs.example.test/a/private/path", "docs.example.test"],
  ["a hostless file URL", "file:///Users/alice/private", "Claude chat"],
  ["a hostless email URL", "mailto:alice@example.test", "Claude chat"],
  ["multiline slash prose", "/review this design\nLook at the tests too", "/review this design"],
])("chat titles handle %s", async (_case, text, title) => {
  const { peer, send, target } = await create();
  const request = send(text);
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  expect(await storedTitle(target.sessionId)).toBe(title);
});

test("chat titles sanitize a title supplied to session.open on the server", async () => {
  const { target } = await create("  Plan\u202e the launch  ");
  expect(await storedTitle(target.sessionId)).toBe("Plan the launch");
});

test("reserves the native session before sending, confirms an echoed UUID and deduplicates commands", async () => {
  const { peer, send } = await create();
  const request = send();
  const accepted = await peer.command(request);
  expect(accepted).toMatchObject({ status: "accepted", result: { turnId: expect.any(String), entryId: request.commandId } });
  const query = await nextQuery();
  expect(query.options.sessionId).toBeTruthy();
  expect(query.options.resume).toBeUndefined();
  expect(query.options.includePartialMessages).toBe(true);
  const prompt = (await query.nextPrompt())!;
  expect(String(prompt.uuid)).toBe(request.commandId);
  expect(prompt.session_id).toBe(query.options.sessionId!);
  query.init();
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "applied" });
  expect(await peer.command({ ...request, requestId: crypto.randomUUID(), args: { ...request.args, text: "Different" } }))
    .toMatchObject({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  expect((await view(peer, (frame) => frame.entries.length === 1)).entries[0]?.text).toBe("Hello");
  expect(fake.queries).toHaveLength(1);
});

test("projects a pending prompt before slow startup and confirms the same row on echo", async () => {
  const { peer, send, ready } = await create();
  const request = send("Slow first prompt");
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  clock.advance(12_000);
  const pending = await view(peer, (frame) => frame.turn?.outcome === "running");
  expect(pending.entries).toEqual([expect.objectContaining({
    id: request.commandId, role: "user", text: request.args.text, streaming: true,
  })]);
  const duplicate = { ...request, requestId: crypto.randomUUID() };
  expect(await peer.command(duplicate)).toMatchObject({ status: "accepted" });
  query.init();
  query.echo(prompt);
  const confirmed = await view(peer, (frame) => frame.entries.some(({ id, streaming }) => id === request.commandId && !streaming));
  expect(confirmed.entries).toEqual([{ ...pending.entries[0]!, streaming: false }]);
  expect(confirmed.generation).toBe(ready.generation);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
});

for (const [evidence, frame] of [
  ["a stream frame", (_commandId: string) => ({ type: "stream_event", parent_tool_use_id: null, uuid: crypto.randomUUID(),
    event: { type: "message_start", message: { id: "streamed" } } })],
] as const) {
  test(`${evidence} without a user echo confirms the prompt and keeps its row after the result`, async () => {
    const { peer, send } = await create();
    const request = send("Unechoed");
    await peer.command(request);
    const query = await nextQuery();
    await query.nextPrompt();
    query.init();
    query.emit(frame(request.commandId));
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
    expect(await storedTitle(request.args.sessionId)).toBe("Unechoed");
    query.result();
    const done = await view(peer, (frame) => frame.turn?.outcome === "completed");
    expect(done.entries.filter(({ role }) => role === "user")).toEqual([
      expect.objectContaining({ id: request.commandId, text: "Unechoed", streaming: false }),
    ]);
  });
}

test("a send while the first history read is in flight keeps its pending row when the read lands", async () => {
  const { peer, welcome } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile: welcome.chatProfiles![0]!.id }));
  const target = { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  const read = Promise.withResolvers<void>();
  const info = fake.history.info;
  let reads = 0;
  fake.history.info = async (id, dir) => {
    if (reads++ === 0) await read.promise;
    return info(id, dir);
  };
  peer.send({ type: "chat.watch", ...target, watchId: crypto.randomUUID() });
  const loading = await view(peer, (frame) => frame.state === "loading");
  const request = { ...command("chat.send", { effort: "default", ...target, generation: loading.generation, text: "Early" }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  await view(peer, (frame) => frame.entries.some(({ id, streaming }) => id === request.commandId && streaming));
  read.resolve();
  const ready = await view(peer, (frame) => frame.state === "ready");
  expect(ready.entries).toEqual([expect.objectContaining({ id: request.commandId, text: "Early", streaming: true })]);
});

test("cancels the matching turn on the SDK's aborted result and resumes on the next send", async () => {
  const { peer, send, target, welcome } = await create();
  const accepted = await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const active = await view(peer, (frame) => frame.entries.length === 1);
  const args = { ...target, generation: active.generation, turnId: accepted.result!.turnId! };
  const stop = (targetArgs = args) => ({
    ...command("chat.interrupt", targetArgs), serverLaunchId: welcome.serverLaunchId,
  });
  expect(await peer.command(stop({ ...args, turnId: crypto.randomUUID() })))
    .toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(query.interrupts).toBe(0);

  const stopped = peer.command(stop());
  await view(peer, (frame) => frame.interrupt === "stopping");
  expect(query.interrupts).toBe(1);
  fake.save(query.options.sessionId!, root, []);
  query.emit({
    type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming",
  } satisfies Pick<SDKResultError, "type" | "subtype" | "is_error" | "terminal_reason">);
  expect(await stopped).toMatchObject({ status: "applied" });
  const cold = await view(peer, (frame) => frame.turn?.id === args.turnId && frame.generation !== active.generation);
  expect(cold.turn?.outcome).toBe("cancelled");
  expect(query.closed).toBe(true);
  expect(cold.entries[0]?.text).toBe("Hello");
  expect(await peer.command(stop())).toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(await peer.command({ ...send("Continue"), args: { effort: "default" as const, ...target, generation: cold.generation, text: "Continue" } }))
    .toMatchObject({ status: "accepted" });
  const next = await nextQuery(1);
  expect(next.options.resume).toBe(query.options.sessionId);
  expect((await next.nextPrompt())?.message.content).toBe("Continue");
});

test("a stop after text has started streaming keeps the partial reply, cancels the turn and frees the composer", async () => {
  const { peer, send, target, welcome } = await create();
  const accepted = await peer.command(send("Explain"));
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.partial({ type: "message_start", message: { id: "partial-reply" } });
  query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial " } });
  query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } });
  const streaming = await view(peer, (frame) =>
    frame.entries.some(({ role, text, streaming }) => role === "assistant" && text === "Partial answer" && streaming));
  expect(streaming.interrupt).toBe("available");
  const stop = peer.command({
    ...command("chat.interrupt", { ...target, generation: streaming.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping");
  expect(query.interrupts).toBe(1);
  fake.save(query.options.sessionId!, root, []);
  query.emit({ type: "assistant", aborted: true, parent_tool_use_id: null,
    message: { id: "partial-reply", content: [{ type: "text", text: "Partial answer" }] } });
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
  expect(await stop).toMatchObject({ status: "applied" });
  const stopped = await view(peer, (frame) => frame.turn?.outcome === "cancelled" && frame.generation !== streaming.generation);
  expect(stopped.interrupt).toBeUndefined();
  expect(stopped.status.value).toBe("ready");
  expect(query.closed).toBe(true);
  expect(stopped.entries.map(({ role, text, streaming }) => ({ role, text, streaming }))).toEqual([
    { role: "user", text: "Explain", streaming: false },
    { role: "assistant", text: "Partial answer", streaming: false },
    { role: "notice", text: "This reply was interrupted. The assistant may have already taken actions.", streaming: false },
  ]);
  const peekWatch = crypto.randomUUID();
  peer.send({ type: "chat.peek.watch", ...target, watchId: peekWatch });
  expect((await peekFrame(peer, peekWatch, "ready")).reply).toBeUndefined();
  expect(await settle(peer, accepted.commandId)).toMatchObject({ status: "applied" });

  const next = { ...send("Next"), args: { effort: "default" as const, ...target, generation: stopped.generation, text: "Next" } };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  const resumed = await nextQuery(1);
  expect(resumed.options.resume).toBe(query.options.sessionId);
  const nextPrompt = (await resumed.nextPrompt())!;
  expect(nextPrompt.message.content).toBe("Next");
  resumed.init();
  resumed.echo(nextPrompt);
  resumed.final("next-reply", { type: "text", text: "Done" });
  resumed.result();
  expect((await peekFrame(peer, peekWatch, "ready")).reply?.text).toBe("Done");
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(done.entries.map(({ text }) => text)).toEqual([
    "Explain", "Partial answer", "This reply was interrupted. The assistant may have already taken actions.", "Next", "Done",
  ]);
});

test("stops the matching turn when the process exits after interrupt without a result", async () => {
  const { peer, send, target, welcome } = await create();
  const accepted = await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const active = await view(peer, (frame) => frame.entries.length === 1);
  const args = { ...target, generation: active.generation, turnId: accepted.result!.turnId! };
  const stop = (targetArgs = args) => ({
    ...command("chat.interrupt", targetArgs), serverLaunchId: welcome.serverLaunchId,
  });
  expect(await peer.command(stop({ ...args, turnId: crypto.randomUUID() })))
    .toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(query.interrupts).toBe(0);

  const stopped = peer.command(stop());
  await view(peer, (frame) => frame.interrupt === "stopping");
  expect(query.interrupts).toBe(1);
  fake.save(query.options.sessionId!, root, []);
  query.exit();
  expect(await stopped).toMatchObject({ status: "applied" });
  const cold = await view(peer, (frame) => frame.turn?.outcome === "cancelled" && frame.generation !== active.generation);
  expect(cold.entries[0]?.text).toBe("Hello");
  expect(await peer.command(stop())).toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(await peer.command({ ...send("Continue"), args: { effort: "default" as const, ...target, generation: cold.generation, text: "Continue" } }))
    .toMatchObject({ status: "accepted" });
  const next = await nextQuery(1);
  expect(next.options.resume).toBe(query.options.sessionId);
  expect((await next.nextPrompt())?.message.content).toBe("Continue");
});

test("keeps a normal result that races an interrupt with a delayed control response", async () => {
  const { peer, send, target, welcome } = await create();
  const accepted = await peer.command(send());
  const query = await nextQuery();
  query.interruptResponse = Promise.withResolvers<undefined>().promise;
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const active = await view(peer, (frame) => frame.entries.length === 1);
  const stop = peer.command({
    ...command("chat.interrupt", { ...target, generation: active.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping");
  query.result();
  const settled = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.generation !== active.generation);
  expect(settled.interrupt).toBeUndefined();
  expect(query.closed).toBe(true);
  expect(await stop).toMatchObject({ status: "applied" });
});

test("keeps the turn running after an unconfirmed interrupt and offers a checked stop", async () => {
  const { peer, send, target, welcome } = await create();
  const accepted = await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  const start = await view(peer, (frame) => frame.interrupt === "available");
  const args = { ...target, generation: start.generation, turnId: accepted.result!.turnId! };
  const interrupt = (force?: boolean) => ({
    ...command("chat.interrupt", { ...args, force }), serverLaunchId: welcome.serverLaunchId,
  });
  const stop = peer.command(interrupt());
  await view(peer, (frame) => frame.interrupt === "stopping");
  clock.advance(5_000);
  expect(await stop).toMatchObject({ status: "outcome_unknown" });
  const pending = await view(peer, (frame) => frame.interrupt === "unconfirmed");
  expect(pending.turn?.outcome).toBe("running");
  expect(query.closed).toBe(false);
  // A requested stop owns the turn, so the delivery deadline does not end it.
  clock.advance(10_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(query.closed).toBe(false);
  expect(await peer.command(interrupt(true))).toMatchObject({ status: "applied" });
  expect(query.closed).toBe(true);
  await view(peer, (frame) => frame.turn?.outcome === "cancelled");
});

// Compaction at 80% of the window the CLI reports for the chat's model (lane compact).
async function compactionChat() {
  const chat = await create();
  let generation = chat.ready.generation;
  const seen = new Set<string>();
  const turn = async (index: number, model: string, modelUsage?: Record<string, { contextWindow: number }>) => {
    const text = `Turn ${index}`;
    await chat.peer.command({ ...chat.send(text), args: { effort: "default" as const, ...chat.target, generation, text } });
    const query = await nextQuery(index);
    const prompt = (await query.nextPrompt())!;
    query.emit({ type: "system", subtype: "init", cwd: root, model });
    query.echo(prompt);
    query.partial({ type: "message_start", message: { id: `reply-${index}`, model } });
    query.final(`reply-${index}`, { type: "text", text: "OK" });
    query.emit({ type: "result", subtype: "success", ...(modelUsage && { modelUsage }) });
    return query;
  };
  // The idle limit releases the CLI; the next send resumes it with a new one.
  const release = async (query: FakeQuery, until?: (frame: View) => boolean) => {
    if (until) await view(chat.peer, (frame) => frame.turn?.outcome === "completed" && until(frame));
    fake.save(query.options.sessionId ?? query.options.resume!, root, []);
    clock.advance(300_000);
    seen.add(generation);
    generation = (await view(chat.peer, (frame) => !seen.has(frame.generation))).generation;
    expect(query.closed).toBe(true);
  };
  return { ...chat, turn, release, generation: () => generation };
}

test("compaction is set to 80% of the model's reported window on open and resume, per model", async () => {
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models: pickerModels, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 57_856, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const { peer, welcome, target, turn, release, generation } = await compactionChat();
  const usage = { "claude-haiku-5-5": { contextWindow: 200_000 }, "claude-opus-5-5": { contextWindow: 1_000_000 } };

  const first = await turn(0, "claude-opus-5-5", usage);
  expect(first.options.settings).toEqual({ ultracode: false });
  const measured = await view(peer, (frame) => frame.context?.window !== undefined);
  expect(measured.context).toEqual({ used: 57_856, limit: 400_000, window: 1_000_000, compactAt: 367_000, model: "default" });
  await release(first);

  const resumed = await turn(1, "claude-opus-5-5");
  expect(resumed.options.resume).toBe(first.options.sessionId);
  expect(resumed.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  // A result without modelUsage keeps the window already measured for this model.
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  await view(peer, (frame) => !!frame.availableModels?.length);
  const configure = command("chat.configure", { ...target, generation: generation(), model: "opus" });
  expect(await peer.command({ ...configure, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  await release(resumed);
  const changed = await turn(2, "claude-sonnet-test", { "claude-sonnet-test": { contextWindow: 200_000 } });
  expect(changed.options.model).toBe("opus");
  expect(changed.options.settings).toEqual({ ultracode: false });
  await release(changed, (frame) => frame.context?.window === 200_000);

  expect((await turn(3, "claude-sonnet-test")).options.settings).toEqual({ ultracode: false, autoCompactWindow: 160_000 });
});

test("the meter has no compaction point when Claude Code reports auto-compact off", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () =>
      ({ totalTokens: 57_856, maxTokens: 400_000, autoCompactThreshold: 367_000, isAutoCompactEnabled: false });
  };
  const { peer, turn, release } = await compactionChat();
  const first = await turn(0, "claude-opus-5-5", { "claude-opus-5-5": { contextWindow: 1_000_000 } });
  const measured = await view(peer, (frame) => frame.context?.window !== undefined);
  expect(measured.context).toEqual({ used: 57_856, limit: 400_000, window: 1_000_000, model: "default" });
  await release(first);
});

test("compaction matches another modelUsage spelling and ignores windows measured after /model", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const { peer, target, send, turn, release, generation } = await compactionChat();
  const first = await turn(0, "claude-opus-5-5", { "claude-opus-5-5[1m]": { contextWindow: 1_000_000 } });
  await release(first, (frame) => frame.context?.window === 1_000_000);
  // This CLI starts with the window, so the sends below stay on it.
  const live = await turn(1, "claude-opus-5-5");
  expect(live.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);

  const warm = async (text: string, model?: string, modelUsage?: Record<string, { contextWindow: number }>) => {
    const accepted = await peer.command({ ...send(text), args: { effort: "default" as const, ...target, generation: generation(), text } });
    const prompt = (await live.nextPrompt())!;
    live.echo(prompt);
    if (model) live.partial({ type: "message_start", message: { id: `reply-${text}`, model } });
    live.final(`reply-${text}`, { type: "text", text: "OK" });
    live.emit({ type: "result", subtype: "success", ...(modelUsage && { modelUsage }) });
    return view(peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed"
      && frame.context !== undefined);
  };
  await warm("/model haiku");
  const offChoice = await warm("Hi", "claude-haiku-5-5", { "claude-haiku-5-5": { contextWindow: 200_000 } });
  expect(offChoice.context).toEqual({ used: 1_000, limit: 400_000, compactAt: 367_000, model: "default" });
  await release(live);

  // The 200,000 window measured on /model haiku is not stored under the chat's default choice.
  expect((await turn(2, "claude-opus-5-5")).options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
});

// A running CLI reads autoCompactWindow only at start (CLI 2.1.337), so once the window is
// known the next send restarts it, resuming, with the 80% window; it does not restart again for the same one.
test("the next send restarts a running chat with the window its first turn measured", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 35_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
    // The live list confirms that the chat's model takes the High that Turn 1 carries.
    Object.assign(query, { supportedModels: async () => effortModels });
  };
  const { peer, target, send, turn, generation } = await compactionChat();
  const first = await turn(0, "claude-opus-5-5", { "claude-opus-5-5": { contextWindow: 1_000_000 } });
  expect(first.options.settings).toEqual({ ultracode: false });
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  fake.save(first.options.sessionId!, root, []);
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 36_000, maxTokens: 800_000, autoCompactThreshold: 767_000 });
    Object.assign(query, { supportedModels: async () => effortModels });
  };

  // The prompt was sent at High, so the replacement CLI starts at exactly High, whatever any
  // catalog says by then.
  const text = "Turn 1";
  const accepted = await peer.command({ ...send(text), args: { effort: "high" as const, ...target, generation: generation(), text } });
  expect(accepted).toMatchObject({ status: "accepted" });
  const restarted = await nextQuery(1);
  expect(first.closed).toBe(true);
  expect(restarted.options.resume).toBe(first.options.sessionId);
  expect(restarted.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  expect(restarted.options.effort).toBe("high");
  const prompt = (await restarted.nextPrompt())!;
  expect(restarted.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
  restarted.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
  restarted.echo(prompt);
  restarted.partial({ type: "message_start", message: { id: "reply-1", model: "claude-opus-5-5" } });
  restarted.final("reply-1", { type: "text", text: "OK" });
  restarted.emit({ type: "result", subtype: "success", modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } } });
  const shown = await view(peer, (frame) => frame.turn?.id === accepted.result?.turnId
    && frame.turn?.outcome === "completed" && frame.context?.compactAt === 767_000);
  expect(shown.context).toEqual({ used: 36_000, limit: 800_000, window: 1_000_000, compactAt: 767_000, model: "default" });

  // Same window: the same CLI takes the next prompt.
  const again = "Turn 2";
  await peer.command({ ...send(again), args: { effort: "high" as const, ...target, generation: generation(), text: again } });
  const next = (await restarted.nextPrompt())!;
  expect(restarted.closed).toBe(false);
  expect(restarted.flagChanges).toEqual([{ effortLevel: "high", maxEffortLevel: "high" }]);
  restarted.echo(next);
});

// The window is measured on the model that answered this turn, never a stale one.
test("a turn on a new model with no reply measures nothing; its first reply does", async () => {
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models: pickerModels, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const { peer, welcome, target, send, turn, generation } = await compactionChat();
  const both = { "claude-opus-5-5": { contextWindow: 1_000_000 } };
  const first = await turn(0, "claude-opus-5-5", both);
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  await view(peer, (frame) => !!frame.availableModels?.length);
  const configure = command("chat.configure", { ...target, generation: generation(), model: "opus" });
  expect(await peer.command({ ...configure, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });

  const warm = async (text: string, model?: string, modelUsage?: Record<string, { contextWindow: number }>) => {
    const accepted = await peer.command({ ...send(text), args: { effort: "default" as const, ...target, generation: generation(), text } });
    const prompt = (await first.nextPrompt())!;
    first.echo(prompt);
    if (model) {
      first.partial({ type: "message_start", message: { id: `reply-${text}`, model } });
      first.final(`reply-${text}`, { type: "text", text: "OK" });
    }
    first.emit({ type: "result", subtype: "success", ...(modelUsage && { modelUsage }) });
    return view(peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed"
      && frame.context !== undefined);
  };
  // No API call on the new choice: modelUsage still lists only the old model, which must not count.
  const silent = await warm("/cost", undefined, both);
  expect(silent.context).toEqual({ used: 1_000, limit: 400_000, compactAt: 367_000, model: "opus" });
  const answered = await warm("Hi", "claude-sonnet-test",
    { ...both, "claude-sonnet-test": { contextWindow: 200_000 } });
  expect(answered.context).toEqual({ used: 1_000, limit: 400_000, window: 200_000, compactAt: 367_000, model: "opus" });
});

// Needs 1 (b): a model's window is kept once for the whole store, by canonical name, so a new chat on the
// same model starts its CLI with it and never restarts for it.
// By a named model (here Lanehouse's default, opus). A chat on Claude Code's own model uses only what it
// measured itself: the list's resolved Default is not always the model a CLI with no --model runs (default-model.test.ts).
test("a new chat starts its CLI with the window another chat measured for the same model", async () => {
  await launch.stop();
  await start(fake, null);
  const models = [
    { value: "default", resolvedModel: "claude-opus-5-5-20261101", displayName: "Default", description: "" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" },
  ];
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const first = await compactionChat();
  const measured = await first.turn(0, "claude-opus-5-5", { "claude-opus-5-5": { contextWindow: 1_000_000 } });
  expect(measured.options.settings).toEqual({ ultracode: false });
  await view(first.peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  await view(first.peer, (frame) => !!frame.availableModels?.length);

  const other = await create();
  expect(await other.peer.command(other.send("Hi"))).toMatchObject({ status: "accepted" });
  const started = await nextQuery(1);
  expect(started.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  const prompt = (await started.nextPrompt())!;
  started.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
  started.echo(prompt);
  started.partial({ type: "message_start", message: { id: "other-0", model: "claude-opus-5-5" } });
  started.final("other-0", { type: "text", text: "OK" });
  started.emit({ type: "result", subtype: "success", modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } } });
  await view(other.peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  // Started with the right window: the next send stays on the same CLI.
  const again = command("chat.send", { effort: "default", ...other.target, generation: other.ready.generation, text: "Again" });
  await other.peer.command({ ...again, serverLaunchId: other.welcome.serverLaunchId });
  expect(await started.nextPrompt()).toBeDefined();
  expect(started.closed).toBe(false);
});

// Needs 1 (a): the restart that applies a newly learned window waits until the CLI runs no background work.
test("a restart for a new window waits until the CLI's background tasks have settled", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const { peer, target, send, generation } = await compactionChat();
  const usage = { "claude-opus-5-5": { contextWindow: 1_000_000 } };
  const sendText = async (text: string) => {
    const accepted = await peer.command({ ...send(text), args: { effort: "default" as const, ...target, generation: generation(), text } });
    expect(accepted).toMatchObject({ status: "accepted" });
    return accepted.result!.turnId!;
  };
  const answer = async (query: FakeQuery, id: string, turnId: string, during: () => void) => {
    const prompt = (await query.nextPrompt())!;
    query.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
    query.echo(prompt);
    during();
    query.partial({ type: "message_start", message: { id, model: "claude-opus-5-5" } });
    query.final(id, { type: "text", text: "OK" });
    query.emit({ type: "result", subtype: "success", modelUsage: usage });
    await view(peer, (frame) => frame.turn?.id === turnId && frame.turn?.outcome === "completed"
      && frame.context?.window === 1_000_000);
  };
  const task = { task_id: "shell-1", task_type: "local_bash", description: "watch tests" };

  const turn0 = await sendText("Turn 0");
  const query = await nextQuery(0);
  await answer(query, "r0", turn0, () => {
    query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
    query.emit({ type: "system", subtype: "task_started", task_id: "shell-1", description: "watch tests", is_backgrounded: true });
  });
  // The window is known now, but a shell runs in the background: the same CLI takes the prompt.
  const turn1 = await sendText("Turn 1");
  // The level empties before the task's notification arrives; still not settled.
  await answer(query, "r1", turn1, () => query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] }));
  const turn2 = await sendText("Turn 2");
  await answer(query, "r2", turn2, () => query.emit({
    type: "system", subtype: "task_notification", task_id: "shell-1", status: "completed", output_file: "", summary: "done",
  }));
  expect(query.closed).toBe(false);
  clock.advanceWithoutTimers(1_000);

  fake.save(query.options.sessionId!, root, []);
  await sendText("Turn 3");
  const restarted = await nextQuery(1);
  expect(query.closed).toBe(true);
  expect(restarted.options.resume).toBe(query.options.sessionId);
  expect(restarted.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
});

// Warm sends on one chat, answered on the CLI that takes the prompt.
function warmSender(chat: Awaited<ReturnType<typeof create>>, generation: () => string) {
  const usage = { "claude-opus-5-5": { contextWindow: 1_000_000 } };
  const sendText = async (text: string) => {
    const accepted = await chat.peer.command({ ...chat.send(text), args: { effort: "default" as const, ...chat.target, generation: generation(), text } });
    expect(accepted).toMatchObject({ status: "accepted" });
    return accepted.result!.turnId!;
  };
  const answer = async (query: FakeQuery, id: string, turnId: string, modelUsage: Record<string, { contextWindow: number }> = usage) => {
    const prompt = (await query.nextPrompt())!;
    query.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
    query.echo(prompt);
    query.partial({ type: "message_start", message: { id, model: "claude-opus-5-5" } });
    query.final(id, { type: "text", text: "OK" });
    query.emit({ type: "result", subtype: "success", modelUsage });
    await view(chat.peer, (frame) => frame.turn?.id === turnId && frame.turn?.outcome === "completed"
      && frame.context !== undefined);
  };
  return { sendText, answer };
}

const RESTART_FAILED = "Claude could not restart to apply the new compaction window: its exit could not be confirmed. Restart Lanehouse before sending again.";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a send between a task report and its own turn uses the warm process", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const chat = await compactionChat();
  const { peer } = chat;
  const { sendText } = warmSender(chat, chat.generation);
  const first = await sendText("Start a background task");
  const query = await nextQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(prompt.uuid!, "started"));
  query.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
  query.echo(prompt);
  query.emit({ type: "system", subtype: "task_started", task_id: "check", is_backgrounded: true });
  query.partial({ type: "message_start", message: { id: "first", model: "claude-opus-5-5" } });
  query.final("first", { type: "text", text: "Task started" });
  query.emit({ type: "result", subtype: "success", modelUsage: { "claude-opus-5-5": { contextWindow: 1_000_000 } } });
  await view(peer, (frame) => frame.turn?.id === first && frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  fake.save(query.options.sessionId!, root, []);

  query.emit({ type: "system", subtype: "task_notification", task_id: "check", status: "completed" });
  await tick();
  const sent = await sendText("One more thing");
  const waiting = await query.nextPrompt();
  expect(waiting?.message.content).toBe("One more thing");
  expect(query.closed).toBe(false);

  query.emit(lifecycle(waiting!.uuid!, "queued"));
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  query.init();
  query.final("wake-reply", { type: "text", text: "Task finished" });
  query.result();
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  query.emit(lifecycle(waiting!.uuid!, "started"));
  query.echo(waiting!);
  query.final("prompt-reply", { type: "text", text: "Prompt answered" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.id === sent && frame.turn?.outcome === "completed");
  expect(done.entries.find(({ text }) => text === "Task finished")?.turnId).toBeDefined();
  expect(done.entries.find(({ text }) => text === "Task finished")?.turnId).not.toBe(sent);
  expect(done.entries.find(({ text }) => text === "Prompt answered")?.turnId).toBe(sent);
});

// The CLI runs its own turn after a background task reports back, and
// a restart then would end it. Its session_state and a pending report both count as busy.
test("a restart for a new window waits while the CLI runs its own turn", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const chat = await compactionChat();
  const { sendText, answer } = warmSender(chat, chat.generation);
  const turn0 = await sendText("Turn 0");
  const query = await nextQuery(0);
  await answer(query, "r0", turn0);

  // The CLI's own turn, with no Lanehouse turn: the same CLI takes the prompt.
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  await tick();
  const turn1 = await sendText("Turn 1");
  await answer(query, "r1", turn1);
  expect(query.closed).toBe(false);
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });

  // The task report can arrive ahead of the CLI's running state. The running state keeps the process warm.
  query.emit({ type: "system", subtype: "task_notification", task_id: "shell-1", status: "completed", output_file: "", summary: "done" });
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  await tick();
  const turn2 = await sendText("Turn 2");
  await answer(query, "r2", turn2);
  expect(query.closed).toBe(false);
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });

  // A bare turn the CLI starts by itself (a Monitor event has no task_notification) opens with init.
  query.emit({ type: "system", subtype: "init", cwd: root, model: "claude-opus-5-5" });
  const wake = await view(chat.peer, (frame) => frame.turn?.outcome === "running" && ![turn0, turn1, turn2].includes(frame.turn.id));
  expect(await chat.peer.command(chat.send("Turn W"))).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  query.final("rw", { type: "text", text: "Monitor event handled" });
  query.result();
  await view(chat.peer, (frame) => frame.turn?.id === wake.turn?.id && frame.turn?.outcome === "completed");
  expect(query.closed).toBe(false);

  fake.save(query.options.sessionId!, root, []);
  await sendText("Turn 3");
  const restarted = await nextQuery(1);
  expect(query.closed).toBe(true);
  expect(restarted.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
});

// A [1m] variant and a standard variant of one model keep separate windows, so chats on
// them no longer overwrite each other's window and restart each other.
test("a 1M variant and a 200k standard variant of one model keep separate store-wide windows", async () => {
  const models = [
    { value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default", description: "" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" },
  ];
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const wide = { "claude-opus-5-5[1m]": { contextWindow: 1_000_000 } };
  const first = await compactionChat();
  const a = warmSender(first, first.generation);
  const a0 = await a.sendText("A0");
  const measuring = await nextQuery(0);
  await a.answer(measuring, "a0", a0, wide);
  fake.save(measuring.options.sessionId!, root, []);
  const a1 = await a.sendText("A1");
  const live = await nextQuery(1);
  expect(live.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  await a.answer(live, "a1", a1, wide);
  await view(first.peer, (frame) => !!frame.availableModels?.length);

  const other = await create();
  await view(other.peer, (frame) => !!frame.availableModels?.length);
  const configure = command("chat.configure", { ...other.target, generation: other.ready.generation, model: "opus" });
  expect(await other.peer.command({ ...configure, serverLaunchId: other.welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  const b = warmSender(other, () => other.ready.generation);
  const b0 = await b.sendText("B0");
  const standard = await nextQuery(2);
  // The 1M window belongs to the [1m] variant only.
  expect(standard.options.settings).toEqual({ ultracode: false });
  await b.answer(standard, "b0", b0, { "claude-opus-5-5": { contextWindow: 200_000 } });

  // Chat A keeps its window: the same CLI takes the next prompt.
  const a2 = await a.sendText("A2");
  await a.answer(live, "a2", a2, wide);
  expect(live.closed).toBe(false);
  expect(fake.queries).toHaveLength(3);
});

// A window measured under one signed-in account is not used under another.
test("a store-wide window belongs to the account it was measured under", async () => {
  await launch.stop();
  await start(fake, null);
  const models = [{ value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "" }];
  fake.onProbe = (probe) => { probe.initializationResult = async () => ({
    commands: [], models, agents: [], output_style: "default", available_output_styles: [], account: {},
  }); };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  fake.signIn = { state: "signed_in", label: "Signed in", account: "account-a" };
  const first = await compactionChat();
  const measured = await first.turn(0, "claude-opus-5-5", { "claude-opus-5-5": { contextWindow: 1_000_000 } });
  expect(measured.options.settings).toEqual({ ultracode: false });
  await view(first.peer, (frame) => frame.turn?.outcome === "completed" && frame.context?.window === 1_000_000);
  await view(first.peer, (frame) => !!frame.availableModels?.length);

  fake.signIn = { state: "signed_in", label: "Signed in", account: "account-b" };
  const other = await create();
  expect(await other.peer.command(other.send("Hi"))).toMatchObject({ status: "accepted" });
  expect((await nextQuery(1)).options.settings).toEqual({ ultracode: false });

  fake.signIn = { state: "signed_in", label: "Signed in", account: "account-a" };
  const third = await create();
  expect(await third.peer.command(third.send("Hi"))).toMatchObject({ status: "accepted" });
  expect((await nextQuery(2)).options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
});

// When the CLI does not confirm its exit for the restart, the send says so and stops.
test("a restart whose close is unconfirmed fails the send and says the restart failed", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const chat = await compactionChat();
  const { sendText, answer } = warmSender(chat, chat.generation);
  const turn0 = await sendText("Turn 0");
  const query = await nextQuery(0);
  await answer(query, "r0", turn0);
  query.closeError = new Error("Process exit could not be confirmed");
  try {
    const turn1 = await sendText("Turn 1");
    const failed = await view(chat.peer, (frame) => frame.turn?.id === turn1 && frame.turn?.outcome === "failed");
    expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([RESTART_FAILED]);
    expect(fake.queries).toHaveLength(1);
  } finally {
    query.exit();
  }
});

// With auto-compact off the window does not matter, so no restart applies one.
test("no restart applies a new window while auto-compact is off", async () => {
  fake.onQuery = (query) => {
    query.getContextUsage = async () =>
      ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000, isAutoCompactEnabled: false });
  };
  const chat = await compactionChat();
  const { sendText, answer } = warmSender(chat, chat.generation);
  const turn0 = await sendText("Turn 0");
  const query = await nextQuery(0);
  await answer(query, "r0", turn0);
  const turn1 = await sendText("Turn 1");
  await answer(query, "r1", turn1);
  expect(query.closed).toBe(false);
  expect(fake.queries).toHaveLength(1);
});

test("compaction keeps Claude Code's default when the window is missing or too small", async () => {
  const { peer, turn, release } = await compactionChat();
  const first = await turn(0, "claude-opus-5-5");
  expect((await view(peer, (frame) => frame.context !== undefined)).context).toEqual({ used: 123, limit: 10_000, model: "default" });
  await release(first);

  const second = await turn(1, "claude-small", { "claude-small": { contextWindow: 120_000 } });
  expect(second.options.settings).toEqual({ ultracode: false });
  await release(second, (frame) => frame.context?.window === 120_000);
  // 80% of 120,000 is under Claude Code's 100,000 minimum.
  expect((await turn(2, "claude-small")).options.settings).toEqual({ ultracode: false });
});

test("compaction leaves the window to the user's own autoCompactWindow setting", async () => {
  const home = await mkdtemp(join(dir, "claude-home-"));
  fake.claudeEnvironment = { HOME: home };
  fake.onQuery = (query) => {
    query.getContextUsage = async () => ({ totalTokens: 1_000, maxTokens: 400_000, autoCompactThreshold: 367_000 });
  };
  const { turn, release } = await compactionChat();
  // The chat's choice is the default; the CLI reports the [1m] spelling with its canonical name.
  const first = await turn(0, "claude-opus-5-5[1m]",
    { "claude-opus-5-5[1m]": { contextWindow: 1_000_000, canonicalModel: "claude-opus-5-5" } as never });
  await release(first, (frame) => frame.context?.window === 1_000_000);

  // As /autocompact saves it: per model, keyed by the canonical name.
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude", "settings.json"),
    JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 500_000 } } }));
  const second = await turn(1, "claude-opus-5-5[1m]");
  expect(second.options.settings).toEqual({ ultracode: false });
  await release(second);

  // A setting for another model only: Lanehouse's 80% applies again.
  await writeFile(join(home, ".claude", "settings.json"),
    JSON.stringify({ modelSettings: { "claude-sonnet-5-5": { autoCompactWindow: 500_000 } } }));
  const third = await turn(2, "claude-opus-5-5[1m]");
  expect(third.options.settings).toEqual({ ultracode: false, autoCompactWindow: 800_000 });
  await release(third);

  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ autoCompactWindow: 400_000 }));
  const fourth = await turn(3, "claude-opus-5-5[1m]");
  expect(fourth.options.settings).toEqual({ ultracode: false });
  await release(fourth);

  // Any explicit setting wins, also the project's own local settings for the chat's workspace.
  await rm(join(home, ".claude", "settings.json"));
  await mkdir(join(root, ".claude"), { recursive: true });
  await writeFile(join(root, ".claude", "settings.local.json"), JSON.stringify({ autoCompactWindow: 400_000 }));
  expect((await turn(4, "claude-opus-5-5[1m]")).options.settings).toEqual({ ultracode: false });
});

test("reports tool summaries, model and usage on the active chat", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: root, model: "configured-test-model" });
  query.echo(prompt);
  query.partial({ type: "message_start", message: { id: "tools", model: "actual-test-model" } });
  query.partial({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "Read" } });
  const running = await view(peer, (frame) => frame.entries.some((entry) => entry.tool?.status === "running"));
  expect(running.model).toEqual({ configured: "configured-test-model", actual: "actual-test-model" });
  const use = { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "<fake>" } };
  const result = { type: "tool_result", tool_use_id: "tool-1", content: "<script>output</script>", is_error: true };
  query.final("tools", use);
  query.emit({ type: "user", uuid: crypto.randomUUID(), message: { content: [result] } });
  query.emit({ type: "result", subtype: "success", usage: {
    input_tokens: 20, output_tokens: 11, cache_read_input_tokens: 5, cache_creation_input_tokens: 3,
  } });
  const done = await view(peer, (frame) => frame.context !== undefined);
  expect(done.context).toEqual({ used: 123, limit: 10_000, model: "default" });
  expect(query.contextRequests).toEqual([{ detail: "summary" }]);
  expect(done.turn?.usage).toEqual({ input: 20, output: 11, cacheRead: 5, cacheWrite: 3 });
  expect(done.entries.filter((entry) => entry.role === "tool")).toEqual([
    expect.objectContaining({ id: "tool:tool-1", text: "", streaming: false,
      tool: { name: "Read", action: "read", description: "Read <fake>", status: "failed", inputSummary: "<fake>",
        output: "<script>output</script>", failure: { kind: "failed", reason: "<script>output</script>" } } }),
  ]);
});

test.each([
  {
    name: "command with arguments",
    sent: "/kit:auto-research Compare the Guide runtime\nand check <example>",
    provider: "<command-message>kit:auto-research</command-message>\n<command-name>/kit:auto-research</command-name>\n"
      + "<command-args>Compare the Guide runtime\nand check <example></command-args>",
  },
  {
    name: "command without arguments",
    sent: "/review",
    provider: "<command-name>/review</command-name>\n<command-message>review</command-message>",
  },
  {
    name: "plain message mentioning a command tag",
    sent: "Keep <command-name> in this example.  Keep the spacing.",
    provider: "Keep <command-name> in this example.  Keep the spacing.",
  },
  {
    name: "literal tag with trailing prose",
    sent: "<command-name>/review</command-name> is a transcript example.",
    provider: "<command-name>/review</command-name> is a transcript example.",
  },
  {
    name: "literal example with disagreeing command tags",
    sent: "<command-message>This is a transcript example</command-message><command-name>/review</command-name>",
    provider: "<command-message>This is a transcript example</command-message><command-name>/review</command-name>",
  },
  {
    name: "command with a literal closing tag in the arguments",
    sent: "/review explain </command-args> please",
    provider: "<command-name>/review</command-name><command-args>explain </command-args> please</command-args>",
  },
])("projects a $name in the live message bubble and saved history", async ({ sent, provider }) => {
  const { peer, send, target } = await create();
  const request = send(sent);
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  expect(prompt.message.content).toBe(sent);
  const savedMessage = { ...prompt.message, content: provider };
  const nativeId = query.options.sessionId!;
  query.init();
  query.echo({ ...prompt, message: savedMessage });
  query.result();
  const live = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(live.entries.find(({ id }) => id === request.commandId)?.text).toBe(sent);

  fake.save(nativeId, root, [{ type: "user", uuid: request.commandId, session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: savedMessage }]);
  await launch.stop();
  await start();
  const restored = await watch((await connect()).peer, target);
  expect(restored.entries.find(({ id }) => id === request.commandId)?.text).toBe(sent);
});

test("projects only Agent and legacy Task descriptions into running and failed tool summaries", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const agent = { prompt: "Review hidden details", subagent_type: "general-purpose", description: "Guide runtime analysis" };
  const task = { description: "Legacy research", subagent_type: "explore", prompt: "Review source" };
  query.final("agents",
    { type: "tool_use", id: "agent", name: "Agent", input: agent },
    { type: "tool_use", id: "task", name: "Task", input: task },
    { type: "tool_use", id: "unnamed", name: "Agent", input: { prompt: "Private details" } });
  const running = await view(peer, (frame) => frame.entries.some((entry) => entry.id === "tool:unnamed"));
  expect(running.entries.filter(({ role }) => role === "tool").map(({ text, tool }) => [text, tool])).toEqual([
    [JSON.stringify(agent), { name: "Agent", status: "running", inputSummary: agent.description }],
    [JSON.stringify(task), { name: "Task", status: "running", inputSummary: task.description }],
    [JSON.stringify({ prompt: "Private details" }), { name: "Agent", status: "running" }],
  ]);
  query.emit({ type: "user", uuid: crypto.randomUUID(), message: { content: [
    { type: "tool_result", tool_use_id: "agent", content: "Could not complete the analysis", is_error: true },
  ] } });
  const failed = await view(peer, (frame) => frame.entries.some((entry) => entry.tool?.status === "failed"));
  expect(failed.entries.find(({ id }) => id === "tool:agent")).toMatchObject({
    text: JSON.stringify(agent), tool: { name: "Agent", status: "failed",
      inputSummary: agent.description, output: "Could not complete the analysis" },
  });
  query.result();
});

test("keeps just the Agent description on a failed permission-gated tool row", async () => {
  const { peer, send, target, welcome } = await create();
  const draft = send();
  await peer.command({ ...draft, args: { ...draft.args, approvals: true } });
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  const toolUseID = "permission-agent";
  const input = { description: "Guide runtime analysis", subagent_type: "explore", prompt: "Review the runtime" };
  const callback = query.options.canUseTool!("Agent", input, {
    signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
  });
  const pending = await view(peer, (frame) => !!frame.approvals?.length);
  const { id: requestId, revision } = pending.approvals![0]!;
  const choice = command("approval.decide", { ...target, generation: pending.generation, requestId, revision, decision: "deny" });
  expect(await peer.command({ ...choice, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(await callback).toMatchObject({ behavior: "deny" });
  query.emit({ type: "user", uuid: crypto.randomUUID(), message: { content: [
    { type: "tool_result", tool_use_id: toolUseID, content: "Permission denied", is_error: true },
  ] } });
  const failed = await view(peer, (frame) => frame.entries.some((entry) => entry.tool?.status === "failed"));
  expect(failed.entries.find(({ id }) => id === "tool:" + toolUseID)).toMatchObject({
    text: "",
    approval: { tool: "Agent", state: "denied", summary: input.description },
    tool: { name: "Agent", inputSummary: input.description, status: "failed", output: "Permission denied" },
  });
  query.result();
});

test("reloads per-turn usage after a server restart", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.emit({ type: "result", subtype: "success", usage: {
    input_tokens: 20, output_tokens: 11, cache_read_input_tokens: 5, cache_creation_input_tokens: 3,
  } });
  const finished = await view(peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(query.options.sessionId!, root, []);
  await launch.stop();
  await start();
  const { peer: next } = await connect();
  const restored = await watch(next, target);
  expect(restored.turn).toEqual({
    id: finished.turn!.id, outcome: "completed", usage: { input: 20, output: 11, cacheRead: 5, cacheWrite: 3 },
  });
});

test("keeps timestamps, an interrupted reply, and last context on restart", async () => {
  const { peer, send, target, welcome } = await create();
  const first = send("First prompt");
  await peer.command(first);
  const query = await nextQuery();
  const native = query.options.sessionId!;
  const saved = { session_id: native, parent_tool_use_id: null, parent_agent_id: null };
  const firstUser = { ...saved, type: "user" as const, uuid: first.commandId,
    timestamp: "2026-12-03T22:01:00.000Z", message: (await query.nextPrompt())!.message };
  const firstReply = { ...saved, type: "assistant" as const, uuid: crypto.randomUUID(),
    timestamp: "2026-12-03T22:02:00.000Z", message: {
      id: "first-reply", content: [{ type: "text", text: "First answer" }],
    } };
  query.init();
  query.emit(firstUser);
  query.partial({ type: "message_start", message: { id: "first-reply" } });
  query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "First" } });
  await view(peer, (frame) => frame.entries.some(({ text, streaming }) => text === "First" && streaming));
  query.emit(firstReply);
  query.result();
  await view(peer, (frame) => frame.context?.used === 123);

  const second = send("Second prompt");
  const accepted = await peer.command(second);
  const secondUser = { ...firstUser, uuid: second.commandId, timestamp: "2026-12-03T22:03:00.000Z",
    message: (await query.nextPrompt())!.message };
  const secondReply = { ...firstReply, uuid: crypto.randomUUID(), timestamp: "2026-12-03T22:04:00.000Z",
    message: { id: "second-reply", content: [{ type: "text", text: "Before Stop" }] } };
  query.emit(secondUser);
  query.emit(secondReply);
  await view(peer, (frame) => frame.entries.some(({ text }) => text === "Before Stop"));
  const stop = peer.command({ ...command("chat.interrupt", {
    ...target, generation: second.args.generation, turnId: accepted.result!.turnId!,
  }), serverLaunchId: welcome.serverLaunchId });
  await view(peer, (frame) => frame.interrupt === "stopping");
  query.emit({ type: "result", subtype: "success", terminal_reason: "aborted_streaming" });
  expect(await stop).toMatchObject({ status: "applied" });
  const live = await view(peer, (frame) => frame.turn?.outcome === "cancelled");

  const interrupt = { ...secondUser, uuid: crypto.randomUUID(), message: {
    role: "user" as const, content: [{ type: "text", text: "[Request interrupted by user]" }],
  } };
  const placeholder = { ...secondReply, uuid: crypto.randomUUID(), message: {
    id: "placeholder", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }],
  } };
  fake.save(native, root, [firstUser, firstReply, secondUser, secondReply, interrupt, placeholder]);
  const peekWatch = crypto.randomUUID();
  peer.send({ type: "chat.peek.watch", ...target, watchId: peekWatch });
  const beforeHandoff = await peekFrame(peer, peekWatch, "ready");
  expect(beforeHandoff).toMatchObject({ reply: { text: "Before Stop", at: secondReply.timestamp } });
  await launch.stop();
  await start();
  const reloaded = await watch((await connect()).peer, target);

  const visibleEntries = (frame: View) => frame.entries.map(({ id, role, text, at, streaming }) =>
    ({ id, role, text, at, streaming }));
  for (const restored of [reloaded]) {
    expect(visibleEntries(restored)).toEqual(visibleEntries(live));
    expect(restored.entries.slice(-3)).toEqual(live.entries.slice(-3));
    expect(restored.context).toEqual(live.context);
  }
  expect(live.entries.map(({ at }) => at)).toEqual([
    firstUser.timestamp, firstReply.timestamp, secondUser.timestamp, secondReply.timestamp, undefined,
  ]);
});

test("projects a terminal-side tool interrupt once and keeps an ordinary reply with the same words", () => {
  const nativeId = crypto.randomUUID();
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const history = projectHistory([
    { ...base, type: "user", uuid: crypto.randomUUID(), message: { content: "Run a tool" } },
    { ...base, type: "user", uuid: crypto.randomUUID(), message: { content: "[Request interrupted by user for tool use]" } },
    { ...base, type: "assistant", uuid: crypto.randomUUID(), message: { id: "placeholder", content: "No response requested." } },
    { ...base, type: "user", uuid: crypto.randomUUID(), message: { content: "Quote the placeholder" } },
    { ...base, type: "assistant", uuid: crypto.randomUUID(), message: {
      id: "real-reply", content: [{ type: "text", text: "No response requested." }],
    } },
  ], 0, { agentId: crypto.randomUUID(), nativeId, delivered: 1, stopped: 0, stopReason: null, turnId: null, commandId: null, outcome: null },
  () => 0, () => new Map());
  expect(history.rows.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Run a tool"],
    ["notice", "This reply was interrupted. The assistant may have already taken actions."],
    ["user", "Quote the placeholder"],
    ["assistant", "No response requested."],
  ]);
});

test("Claude Stop labels aborted and unanswered steps live and after reload, and keeps successes", async () => {
  const { peer, send, target, welcome } = await create();
  const draft = send("Run the checks");
  const sent = await peer.command({ ...draft, args: { ...draft.args, approvals: true } });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const nativeId = query.options.sessionId!;
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const tool = (id: string) => ({ type: "tool_use", name: "Bash", id, input: { command: "check " + id } });
  const tools = { ...base, type: "assistant" as const, uuid: crypto.randomUUID(),
    message: { id: "calls", content: ["done", "denial-text", "aborted", "waiting", "card", "denied-card"].map(tool) } };
  const result = (id: string, content: string, failed = true) => ({ type: "tool_result", tool_use_id: id, content, is_error: failed });
  const results = { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content: [
    result("done", "Command was aborted before completion", false),
    result("denial-text", "The user doesn't want to proceed with this tool use. The tool use was Bash\nSTOP what you are doing"),
    result("aborted", "Command was aborted before completion"),
    result("card", "The tool approval ended before the user answered."),
    result("denied-card", "The user declined this tool call."),
  ] } };
  query.emit(tools);
  const approval = query.options.canUseTool!("Bash", tool("card").input, {
    signal: new AbortController().signal, toolUseID: "card", requestId: crypto.randomUUID(),
  });
  const deny = query.options.canUseTool!("Bash", tool("denied-card").input, {
    signal: new AbortController().signal, toolUseID: "denied-card", requestId: crypto.randomUUID(),
  });
  const pending = await view(peer, (frame) => frame.approvals?.length === 2);
  const denied = pending.approvals!.find(({ entryId }) => entryId === "tool:denied-card")!;
  expect(await peer.command({ ...command("approval.decide", { ...target, generation: pending.generation,
    requestId: denied.id, revision: denied.revision, decision: "deny" }), serverLaunchId: welcome.serverLaunchId }))
    .toMatchObject({ status: "applied" });
  expect(await deny).toMatchObject({ behavior: "deny" });
  const stop = peer.command({ ...command("chat.interrupt", { ...target, generation: draft.args.generation,
    turnId: sent.result!.turnId! }), serverLaunchId: welcome.serverLaunchId });
  await view(peer, (frame) => frame.interrupt === "stopping");
  expect(await approval).toMatchObject({ behavior: "deny" });
  query.emit(results);
  query.emit({ type: "result", subtype: "success", terminal_reason: "aborted_tools" });
  expect(await stop).toMatchObject({ status: "applied" });
  const live = await view(peer, (frame) => frame.turn?.outcome === "cancelled");
  const promptFrame = { ...results, uuid: prompt.uuid!, message: prompt.message };
  const marker = { ...results, uuid: crypto.randomUUID(), message: { content: "[Request interrupted by user for tool use]" } };
  fake.save(nativeId, root, [promptFrame, tools, results, marker]);
  await launch.stop();
  await start();
  const reloaded = await watch((await connect()).peer, target);
  for (const frame of [live, reloaded]) {
    const step = (id: string) => frame.entries.find((entry) => entry.id === "tool:" + id)?.tool;
    expect(step("done")).toMatchObject({ status: "succeeded", output: "Command was aborted before completion" });
    for (const id of ["denial-text", "aborted", "waiting", "card"]) {
      expect(step(id)?.failure).toEqual({ kind: "stopped", reason: "You stopped this step." });
      expect(step(id)?.output).toBeUndefined();
    }
    expect(step("denied-card")?.failure?.kind).toBe("denied");
    expect(step("denied-card")?.output).toBeUndefined();
    expect(step("card")?.command).toBe("check card");
  }
  const binding = { agentId: target.agentId, nativeId, stopped: 0, stopReason: null, delivered: 1,
    commandId: prompt.uuid!, turnId: sent.result!.turnId!, outcome: "cancelled" as const };
  for (const id of ["denial-text", "aborted", "denied-card"]) {
    expect(await readStepResult(fake, binding, root, id)).toBeUndefined();
  }
  const withoutMarker = projectHistory([promptFrame, tools, results], 0, binding,
    Date.now, () => new Map([[prompt.uuid!, sent.result!.turnId!]]));
  const plain = withoutMarker.rows.find(({ id }) => id === "tool:denial-text")?.tool;
  expect(plain?.failure?.reason).toBe("The step was interrupted.");
  expect(plain?.output).toBeUndefined();
});

test("pages behind a stable saved anchor and reports a gap if that anchor changed", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const echoed = (await query.nextPrompt())!;
  query.init();
  query.echo(echoed);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  const id = query.options.sessionId!;
  const saved = Array.from({ length: 155 }, (_, index) => ({
    type: "user" as const, uuid: crypto.randomUUID(), session_id: id, parent_tool_use_id: null, parent_agent_id: null,
    message: { role: "user", content: `Prompt ${index}` },
  }));
  fake.save(id, root, saved);
  await launch.stop();
  await start();
  const { peer: next } = await connect();
  const latest = await watch(next, target);
  const before = latest.history?.before;
  expect(before).toBeDefined();
  expect(latest.entries.at(-1)?.text).toBe("Prompt 154");
  next.send({ type: "chat.history", watchId: latest.watchId, before: before! });
  const older = await next.take("chat.page");
  expect(older.gap).toBe(false);
  expect(older.entries.at(-1)?.id).toBe(latest.entries[0]?.id);
  expect(older.history.before).toBeDefined();
  expect(fake.reads.at(-1)).toMatchObject({ id });

  fake.save(id, root, saved.slice(1));
  next.send({ type: "chat.history", watchId: latest.watchId, before: older.history.before! });
  const gap = await next.take("chat.page");
  expect(gap).toMatchObject({ entries: [], gap: true });
  const baseline = await view(next, (frame) =>
    frame.history?.revision !== latest.history?.revision && frame.state === "ready");
  expect(baseline.entries.at(-1)?.text).toBe("Prompt 154");
});

test("a history page over saved tool calls includes input summaries", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  const id = query.options.sessionId!;
  const base = { session_id: id, parent_tool_use_id: null, parent_agent_id: null };
  fake.save(id, root, Array.from({ length: 140 }, (_, index) => [
    { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: `call-${index}`, content: [
      { type: "tool_use", id: `tool-${index}`, name: "Read", input: { file_path: `/fake/${index}` } },
    ] } },
    { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: `tool-${index}`, content: "ok" },
    ] } },
  ]).flat());
  await launch.stop();
  await start();
  const { peer: reader } = await connect();
  const head = await watch(reader, target);
  expect(head.history?.before).toBeDefined();
  reader.send({ type: "chat.history", watchId: head.watchId, before: head.history!.before! });
  const page = await reader.take("chat.page");
  expect(page.gap).toBe(false);
  const tools = page.entries.filter(({ role }) => role === "tool");
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.every(({ tool }) => tool?.inputSummary?.startsWith("/fake/"))).toBe(true);
});

test("a saved page keeps the interruption with its prompt when the next turn is outside the page", () => {
  const nativeId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const promptId = crypto.randomUUID();
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const saved = [
    { ...base, type: "user" as const, uuid: promptId, message: { content: "Find the report" } },
    { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: "call", content: [
      { type: "tool_use", id: "read", name: "Read", input: { file_path: "report.txt" } },
    ] } },
    { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content: "Try another report" } },
  ];
  const binding = { agentId: crypto.randomUUID(), nativeId, commandId: null, turnId: null, outcome: null,
    delivered: 1, stopped: 0, stopReason: null };
  const page = projectHistory(saved, 0, binding, Date.now, () => new Map([[promptId, turnId]]), false,
    undefined, undefined, undefined, undefined, { start: 0, end: 2 });
  expect(page.rows.map(({ id }) => id)).toEqual([promptId, "tool:read", `interrupted:${turnId}`]);
  expect(page.rows[1]?.tool?.failure?.kind).toBe("stopped");
});

test.each([
  { beforeStop: 60, afterStop: 150, recorded: false },
  { beforeStop: 60, afterStop: 150, recorded: true },
  { beforeStop: 300, afterStop: 0, recorded: false },
  { beforeStop: 3, afterStop: 98, recorded: false },
])("reopened history keeps one saved interruption after $beforeStop steps ($afterStop later, recorded: $recorded)",
  async ({ beforeStop, afterStop, recorded }) => {
    const { peer, send, target, welcome } = await create();
    const request = send("Find the report");
    const sent = await peer.command(request);
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    const nativeId = query.options.sessionId!;
    const turnId = sent.result!.turnId!;
    query.init();
    query.echo(prompt);
    if (recorded) {
      const stop = peer.command({ ...command("chat.interrupt", { ...target, generation: request.args.generation, turnId }),
        serverLaunchId: welcome.serverLaunchId });
      await view(peer, (frame) => frame.interrupt === "stopping");
      query.emit({ type: "result", subtype: "success", terminal_reason: "aborted_tools" });
      expect(await stop).toMatchObject({ status: "applied" });
    } else query.result();
    await view(peer, (frame) => frame.turn?.outcome === (recorded ? "cancelled" : "completed"));

    const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
    const user = (content: string) => ({ ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content } });
    const step = (index: number) => [
      { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: `call-${index}`, content: [
        { type: "tool_use", name: "Read", id: `read-${index}`, input: { file_path: `file-${index}.txt` } },
      ] } },
      { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content: [
        { type: "tool_result", tool_use_id: `read-${index}`, content: "Read the file" },
      ] } },
    ];
    const following = afterStop ? [user("Try another report"), ...Array.from({ length: afterStop }, (_, i) => step(beforeStop + i)).flat()] : [];
    fake.save(nativeId, root, [{ ...base, type: "user", uuid: request.commandId, message: prompt.message },
      ...Array.from({ length: beforeStop }, (_, i) => step(i)).flat(), user("[Request interrupted by user]"), ...following]);
    await launch.stop();
    await start();
    const { peer: reader } = await connect();
    const head = await watch(reader, target);
    let rows = head.entries;
    let before = head.history?.before;
    for (let i = 0; before && i < beforeStop + afterStop; i++) {
      reader.send({ type: "chat.history", watchId: head.watchId, before });
      const page = await reader.take("chat.page");
      expect(page.gap).toBe(false);
      rows = [...new Map([...page.entries, ...rows].map((row) => [row.id, row])).values()];
      before = page.history.before;
    }
    expect(before).toBeUndefined();
    const stops = rows.filter(({ text }) => text.startsWith("This reply was interrupted."));
    expect(stops).toHaveLength(1);
    expect(rows.indexOf(stops[0]!)).toBe(beforeStop + 1);
    expect(stops[0]?.id).toBe(`interrupted-without-prompt:${turnId}`);
    if (!afterStop) expect(head.entries.at(-1)?.id).toBe(stops[0]?.id);
    expect(rows.filter(({ role }) => role === "tool")).toHaveLength(beforeStop + afterStop);
  });

test("the first saved view keeps a reply's block number across the 500-message cutoff", async () => {
  const nativeId = crypto.randomUUID();
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const reply = (text: string) => ({ ...base, type: "assistant" as const, uuid: crypto.randomUUID(),
    message: { id: "split-at-cutoff", content: [{ type: "text", text }] } });
  const padding = Array.from({ length: 499 }, () => ({ ...base, type: "user" as const, uuid: crypto.randomUUID(),
    message: { content: [{ type: "tool_result", tool_use_id: "unlisted", content: "Already handled" }] } }));
  fake.save(nativeId, root, [reply("First block"), ...padding, reply("Second block")]);
  const binding = { agentId: crypto.randomUUID(), nativeId, commandId: null, turnId: null, outcome: null,
    delivered: 1, stopped: 0, stopReason: null };
  const history = await readHistory(fake, binding, root, Date.now, () => new Map());
  expect(history.rows.map(({ id, text }) => [id, text])).toEqual([["split-at-cutoff:1", "Second block"]]);
});

test("a saved step without a prompt or result is no longer marked running", () => {
  const nativeId = crypto.randomUUID();
  const binding = { agentId: crypto.randomUUID(), nativeId, commandId: null, turnId: null, outcome: null,
    delivered: 1, stopped: 0, stopReason: null };
  const page = projectHistory([{ type: "assistant", uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: { id: "orphan", content: [
      { type: "tool_use", id: "read", name: "Read", input: { file_path: "report.txt" } },
    ] } }], 0, binding, Date.now, () => new Map());
  expect(page.rows).toEqual([expect.objectContaining({ id: "tool:read", streaming: false,
    tool: expect.objectContaining({ status: "unknown" }) })]);
});

test("every page of a long saved turn keeps live reply IDs and shows each step result", async () => {
  const { peer, send, target } = await create();
  const request = send();
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  const id = query.options.sessionId!;
  const base = { session_id: id, parent_tool_use_id: null, parent_agent_id: null };
  const savedPrompt = { ...base, type: "user" as const, uuid: request.commandId, message: prompt.message };
  const steps = 175;
  const replies = new Map<string, string>();
  query.init();
  query.echo(prompt);
  const history = Array.from({ length: steps }, (_, i) => {
    const messageId = `sample-${i}`;
    const toolId = `read-${i}`;
    const first = { type: "text", text: `Before step ${i}` };
    const second = { type: "text", text: `After step ${i}` };
    const tool = { type: "tool_use", id: toolId, name: "Read", input: { file_path: `/sample/${i}.txt` } };
    replies.set(first.text, `${messageId}:0`);
    replies.set(second.text, `${messageId}:2`);
    query.partial({ type: "message_start", message: { id: messageId } });
    const frames = [first, tool, second].map((block, index) => {
      query.partial({ type: "content_block_start", index, content_block: block });
      const frame = { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: messageId, content: [block] } };
      query.emit(frame);
      return frame;
    });
    const result = { ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { role: "user", content: [
      { type: "tool_result", tool_use_id: toolId, is_error: i % 2 === 1, content: `Result ${i}` },
    ] } };
    query.emit(result);
    return [...frames, result];
  }).flat();
  fake.save(id, root, [savedPrompt, ...history]);
  query.result();

  const live = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(live.history?.before).toBeDefined();
  peer.send({ type: "chat.history", watchId: live.watchId, before: live.history!.before! });
  const livePage = await peer.take("chat.page");
  expect(livePage.gap).toBe(false);
  expect(livePage.entries.at(-1)?.id).toBe(live.entries[0]?.id);
  await launch.stop();
  await start();
  const { peer: reader } = await connect();
  const head = await watch(reader, target);
  expect(head.history?.revision).not.toBe(live.history?.revision);
  const pages = [live.entries, livePage.entries, head.entries];
  let before = head.history?.before;
  for (let i = 0; i < steps && before; i++) {
    reader.send({ type: "chat.history", watchId: head.watchId, before });
    const page = await reader.take("chat.page");
    expect(page.gap).toBe(false);
    pages.push(page.entries);
    before = page.history.before;
  }
  expect(before).toBeUndefined();
  expect(pages.length).toBeGreaterThan(5);
  const rows = pages.flat();
  // Page anchors can overlap. Deduplicate using the same ID the browser merges on.
  const unique = [...new Map(rows.map((row) => [row.id, row])).values()];
  expect(unique.some(({ id }) => id === request.commandId)).toBe(true);
  const wrongIds = rows.filter(({ role, id, text }) => role === "assistant" && id !== replies.get(text));
  const unfinished = rows.filter(({ id, streaming, tool }) => streaming || tool && tool.status !==
    (Number(id.slice("tool:read-".length)) % 2 === 1 ? "failed" : "succeeded"));
  expect({
    wrongIds: wrongIds.slice(0, 3).map(({ id, text }) => [id, replies.get(text)]),
    unfinished: unfinished.slice(0, 3).map(({ id, tool }) => [id, tool?.status]),
    replyCount: unique.filter(({ role }) => role === "assistant").length,
    stepCount: unique.filter(({ role }) => role === "tool").length,
  }).toEqual({ wrongIds: [], unfinished: [], replyCount: steps * 2, stepCount: steps });
});

test("a delayed conversation reader receives a bounded live head and can page behind it", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  const id = query.options.sessionId!;
  const saved = Array.from({ length: 135 }, (_, index) => ({
    type: "assistant" as const, uuid: crypto.randomUUID(), session_id: id, parent_tool_use_id: null, parent_agent_id: null,
    message: { id: `reply-${index}`, content: [{ type: "text", text: `Reply ${index}` }] },
  }));
  fake.save(id, root, saved);
  for (const item of saved) query.emit(item);
  query.result();
  const head = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(head.entries).toHaveLength(100);
  expect(head.truncated).toBe(true);
  expect(head.entries.at(-1)?.text).toBe("Reply 134");
  expect(Buffer.byteLength(JSON.stringify(head))).toBeLessThan(48 * 1024);
  peer.send({ type: "chat.history", watchId: head.watchId, before: head.history!.before! });
  const page = await peer.take("chat.page");
  expect(page.gap).toBe(false);
  expect(page.entries.at(-1)?.id).toBe(head.entries[0]?.id);
  expect(page.entries[0]?.text).toBe("Reply 11");
});

test("a stalled socket coalesces live revisions and drains only the bounded current head", async () => {
  const store = new StateStore(await mkdtemp(join(dir, "slow-socket-")));
  const holder = new HolderProjection(store);
  const launchId = crypto.randomUUID();
  const service = new CommandService(store, holder, launchId, { claude: fake, chatClock: clock, claudeChatDefaults: {} });
  const hub = new ConnectionHub(store, holder, service, launchId, () => true);
  const context = { canControl: () => false };
  const sent: ServerMessage[] = [];
  const closures: number[] = [];
  let buffered = 0;
  const socket = {
    data: { launchId },
    send: (body: string) => { sent.push(JSON.parse(body)); return body.length; },
    getBufferedAmount: () => buffered,
    close: (code: number) => { closures.push(code); },
  } as unknown as Bun.ServerWebSocket<SocketData>;
  const deliver = (frame: ClientMessage) => hub.handlers.message!(socket, JSON.stringify(frame));
  try {
    const opened = await service.run(command("session.open", { projectRoot: root, profile: "conversation" }), context);
    const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId!, watchId: crypto.randomUUID() };
    hub.handlers.open?.(socket);
    deliver({ type: "hello", version: PROTOCOL_VERSION, cursor: store.snapshot().cursor });
    deliver({ type: "chat.watch", ...target });
    const current = service.chatView(target)!;
    const send = command("chat.send", {
      effort: "default", agentId: target.agentId, sessionId: target.sessionId, generation: current.generation, text: "Start",
    });
    const beforeSend = sent.length;
    const startedAt = new Date(clock.now()).toISOString();
    const accepted = await service.run({ ...send, serverLaunchId: launchId }, context);
    const frameBatch = sent.slice(beforeSend);
    const workingRow = frameBatch.findIndex((frame) => frame.type === "state.change" &&
      frame.changes.some((change) => change.kind === "upsert" && change.row.entity === "agent" &&
        change.row.value.activeTurnId === accepted.result!.turnId! && change.row.value.status.value === "working"));
    expect(workingRow).toBeGreaterThanOrEqual(0);
    expect(frameBatch.slice(workingRow + 1)).toContainEqual({ type: "chat.activity", active: [{
      agentId: target.agentId, turnId: accepted.result!.turnId!, startedAt,
    }] });
    const query = await nextQuery();
    await query.nextPrompt();
    query.init();
    const count = sent.filter((frame) => frame.type === "chat.view").length;
    buffered = 512 * 1024;
    for (let index = 0; index < 135; index++) {
      query.final(`stall-${index}`, { type: "text", text: `Reply ${index}` });
      if (index % 20 === 0) {
        await Bun.sleep(0);
        hub.handlers.drain?.(socket);
      }
    }
    query.result();
    for (let attempt = 0; attempt < 50 && service.chatView(target)?.turn?.outcome !== "completed"; attempt++) {
      await Bun.sleep(5);
    }
    expect(sent.filter((frame) => frame.type === "chat.view")).toHaveLength(count);
    buffered = 0;
    hub.handlers.drain?.(socket);
    const views = sent.filter((frame) => frame.type === "chat.view");
    expect(views).toHaveLength(count + 1);
    expect(views.at(-1)).toMatchObject({ truncated: true, turn: { outcome: "completed" } });
    expect(views.at(-1)?.entries).toHaveLength(100);
    expect(views.at(-1)?.entries.at(-1)?.text).toBe("Reply 134");
    // The transport still enforces the encoded budget if a future projection exceeds its shaping limits.
    let peekText = "\0".repeat(600);
    service.chatPeek = () => () => ({ key: "test", summary: { state: "ready", reply: { text: peekText } } });
    deliver({ type: "chat.peek.watch", ...target });
    expect(sent.at(-1)).toMatchObject({ type: "chat.peek.view", state: "unavailable", reason: "VIEW_LIMIT" });
    expect(Buffer.byteLength(JSON.stringify(sent.at(-1)))).toBeLessThanOrEqual(3 * 1024);
    const beforeReset = sent.filter((frame) => frame.type === "chat.peek.view").length;
    hub.handlers.drain?.(socket);
    expect(sent.filter((frame) => frame.type === "chat.peek.view")).toHaveLength(beforeReset);
    buffered = 512 * 1024;
    await service.run(command("session.open", { projectRoot: root }), context);
    store.maintain(Date.now() + 3 * 86_400_000);
    buffered = 0;
    hub.handlers.drain?.(socket);
    expect(sent.some((frame) => frame.type === "state.reset")).toBe(true);
    let part = sent.at(-1);
    while (part?.type === "state.snapshot.part") {
      deliver({ type: "state.snapshot.ack", snapshotId: part.snapshotId, part: part.part });
      part = sent.at(-1);
    }
    const cursor = store.snapshot().cursor;
    deliver({ type: "state.ack", streamId: cursor.streamId, seq: cursor.afterSeq });
    expect(sent.at(-1)).toMatchObject({ type: "state.ready" });
    peekText = "New reply";
    hub.handlers.drain?.(socket);
    expect(sent.filter((frame) => frame.type === "chat.peek.view")).toHaveLength(beforeReset);
    expect(closures).toEqual([]);
  } finally {
    hub.close();
    await service.close();
    holder.close();
    store.close();
  }
});

test("an idle reuse resets the eviction interval after the latest completed turn", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const echoed = (await query.nextPrompt())!;
  query.init();
  query.echo(echoed);
  query.result();
  const first = await view(peer, (frame) => frame.turn?.outcome === "completed");
  clock.advance(240_000);
  await peer.command(send("Follow-up"));
  query.echo((await query.nextPrompt())!);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.turn.id !== first.turn?.id);
  clock.advance(60_000);
  expect(query.closed).toBe(false);
  clock.advance(239_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(fake.queries).toHaveLength(1);
});

test("reconciles partial text and split final frames by message and block identity", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.partial({ type: "message_start", message: { id: "model-message" } });
  for (const [index, text] of [[0, "First"], [2, "Second"]] as const) {
    query.partial({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    query.partial({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
  }
  const streamed = await view(peer, (frame) => frame.entries.filter((entry) => entry.streaming).length === 2);
  const ids = streamed.entries.filter((entry) => entry.streaming).map((entry) => entry.id);
  query.final("model-message", { type: "text", text: "First complete" });
  query.final("model-message", { type: "text", text: "Second complete" });
  query.result();
  const final = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(final.entries.filter((entry) => entry.role === "assistant").map(({ id, text, streaming }) => [id, text, streaming]))
    .toEqual([[ids[0]!, "First complete", false], [ids[1]!, "Second complete", false]]);
});

test.each([
  ["Plan the launch", "Plan the launch"],
  ["/compact", "Claude chat"],
])("chat titles use the reservation for a saved slash-command wrapper after sending %s", async (text, title) => {
  const { peer, send, target } = await create();
  const request = send(text);
  const accepted = await peer.command(request);
  expect(accepted).toMatchObject({ status: "accepted" });
  expect(accepted).not.toHaveProperty("chatTitle");
  const replay = await peer.command({ ...request, requestId: crypto.randomUUID() });
  expect(replay).toMatchObject({ status: "accepted" });
  expect(replay).not.toHaveProperty("chatTitle");
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  const nativeId = query.options.sessionId!;
  fake.save(nativeId, root, [{ type: "user", uuid: request.commandId, session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: {
      role: "user", content: "<command-name>/compact</command-name>\n<command-args></command-args>",
    } }]);
  await launch.stop();
  await start();
  const { peer: next } = await connect();
  const settled = await settle(next, request.commandId);
  expect(settled).toMatchObject({ status: "applied" });
  expect(settled).not.toHaveProperty("chatTitle");
  expect(await storedTitle(target.sessionId)).toBe(title);
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  const row = db.query<{ body: string }, [string]>("SELECT body FROM command_receipts WHERE id = ?").get(request.commandId);
  expect(row?.body).toBeDefined();
  expect(JSON.parse(row!.body)).not.toHaveProperty("chatTitle");
});

for (const savedEcho of [true, false]) {
  test(`restart cancels the turn and reconciles delivery when saved echo is ${savedEcho}`, async () => {
    const { peer, send, target } = await create();
    const request = send("Interrupted");
    await peer.command(request);
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    const id = query.options.sessionId!;
    query.init();
    const old = { type: "user" as const, uuid: crypto.randomUUID(), session_id: id, parent_tool_use_id: null,
      parent_agent_id: null, message: { role: "user", content: "Prior prompt" } };
    fake.save(id, root, savedEcho ? [old, { ...old, uuid: request.commandId, message: prompt.message }] : [old]);
    await launch.stop();
    expect(query.closed).toBe(true);
    await start();
    const { peer: next, welcome } = await connect();
    const current = await watch(next, target);
    expect(current.turn?.outcome).toBe("cancelled");
    expect(current.entries.map((entry) => entry.role)).toEqual(savedEcho ? ["user", "user", "notice"] : ["user", "notice"]);
    const interrupted = current.entries.at(-1);
    expect(interrupted).toMatchObject({ role: "notice", text: expect.stringContaining("interrupted"), turnId: current.turn?.id });
    if (savedEcho) {
      const sent = current.entries.at(-2);
      expect(sent).toMatchObject({ id: request.commandId, text: "Interrupted", turnId: current.turn?.id });
    }
    expect(await settle(next, request.commandId)).toMatchObject({ status: savedEcho ? "applied" : "outcome_unknown" });
    expect(await storedTitle(target.sessionId)).toBe(savedEcho ? "Interrupted" : "Claude chat");
    expect(fake.queries).toHaveLength(1);
    const followup = command("chat.send", { effort: "default", ...target, generation: current.generation, text: "Continue" });
    expect(await next.command({ ...followup, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "accepted" });
    const resumed = await nextQuery(1);
    expect(resumed.options.resume).toBe(id);
    const continued = (await resumed.nextPrompt())!;
    resumed.init();
    resumed.echo(continued);
    resumed.result();
    const later = await view(next, (frame) => frame.turn?.outcome === "completed");
    expect(later.entries.some(({ text }) => text?.startsWith("This chat now runs on your Mac"))).toBe(false);
    if (savedEcho) {
      expect(later.entries.slice(1, 3)).toEqual(current.entries.slice(1, 3));
      fake.save(id, root, [
        old, { ...old, uuid: request.commandId, message: prompt.message },
        { ...old, uuid: followup.commandId, message: continued.message },
      ]);
      await launch.stop();
      await start();
      const { peer: reloaded } = await connect();
      const history = await watch(reloaded, target);
      expect(history.entries.slice(1, 3)).toEqual(current.entries.slice(1, 3));
      expect(history.entries.at(-1)?.text).toBe("Continue");
    }
  });
}

test("shows an interrupted notice when the turn has no saved transcript yet", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();

  await launch.stop();
  await start();
  const { peer: reader } = await connect();
  const watchId = crypto.randomUUID();
  reader.send({ type: "chat.peek.watch", ...target, watchId });
  expect(await peekFrame(reader, watchId, "unavailable")).toMatchObject({ reason: "HISTORY_UNAVAILABLE" });
  const recovered = await watch(reader, target);
  expect(recovered.turn?.outcome).toBe("cancelled");
  expect(recovered.entries).toEqual([expect.objectContaining({
    role: "notice", text: expect.stringContaining("interrupted"), turnId: recovered.turn?.id,
  })]);
});

test("does not open a provider chat after its workspace becomes forbidden", async () => {
  const { peer, send, target } = await create();
  allow = false;
  expect(await peer.command(send())).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  allow = true;
  const request = send();
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  fake.save(query.options.sessionId!, dir, []);
  await launch.stop();
  await start();
  const { peer: next } = await connect();
  expect(await watch(next, target)).toMatchObject({ state: "error", entries: [] });
  expect(fake.reads).toEqual([]);
});

for (const fileSize of [1024, 64 * 1024 * 1024]) {
  test(`restores the newest history and a saved late send with reported file size ${fileSize}`, async () => {
    const { peer, send, target } = await create();
    const request = send("Saved late send");
    await peer.command(request);
    const query = await nextQuery();
    await query.nextPrompt();
    const id = query.options.sessionId!;
    fake.save(id, root, Array.from({ length: 650 }, (_, index) => ({
      type: "user", uuid: index === 530 ? request.commandId : crypto.randomUUID(),
      session_id: id, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: index === 530 ? "Saved late send" : `message ${index}` },
    })), fileSize);
    await launch.stop();
    await start();
    const { peer: next } = await connect();
    if (process.env.PEEK_MEASURE === "1") {
      const elapsed = [];
      for (let i = 0; i < 30; i++) {
        const start = performance.now();
        const info = (await fake.history.info(id, root))!;
        expect(await realpath(info.cwd!)).toBe(root);
        expect(await fake.history.messages(id, root)).toHaveLength(650);
        elapsed.push(performance.now() - start);
      }
      elapsed.sort((a, b) => a - b);
      console.log("PEEK cold fixture", { fileSize, medianMs: elapsed[15], p95Ms: elapsed[28], maxMs: elapsed[29] });
    }
    const history = await watch(next, target);
    expect(history).toMatchObject({ state: "ready", truncated: true });
    expect(history.entries.map((entry) => entry.text))
      .toEqual(Array.from({ length: 100 }, (_, index) => `message ${index + 550}`));
    expect(await settle(next, request.commandId)).toMatchObject({ status: "applied" });
  });
}

test("reports signed-out state and preserves a definite failed send without opening a query", async () => {
  fake.signIn = { state: "signed_out", label: "Signed out", hint: "Sign in using the terminal." };
  const { peer, send, ready } = await create();
  expect(ready.auth).toEqual(fake.signIn);
  const request = send();
  const first = await peer.command(request);
  const receipt = first.status === "accepted" ? await settle(peer, request.commandId) : first;
  expect(receipt).toMatchObject({ status: "rejected", code: "SIGN_IN_REQUIRED" });
  expect(fake.queries).toHaveLength(0);
});

test("Ask displays the native approval regardless of the send's approval hint", async () => {
  const { peer, send, target, welcome } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  expect(query.options.permissionMode).toBe("default");
  expect(query.options.settingSources).toEqual(["user", "project", "local"]);
  expect(Object.hasOwn(query.options, "allowDangerouslySkipPermissions")).toBe(false);
  query.init();
  const decision = query.options.canUseTool!("Bash", { command: "printf x" }, {
    signal: new AbortController().signal, toolUseID: "tool-id", requestId: "request-id",
  });
  const shown = await view(peer, (frame) => !!frame.approvals?.length);
  const approval = shown.approvals![0]!;
  expect((await peer.command({ ...command("approval.decide", { ...target, generation: shown.generation,
    requestId: approval.id, revision: approval.revision, decision: "deny" }), serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
  expect(await decision).toMatchObject({ behavior: "deny" });
});

test("an idle query is closed after five minutes and a failed stream releases its slot", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const child = await nextQuery();
  const prompt = (await child.nextPrompt())!;
  child.init();
  child.echo(prompt);
  child.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(child.options.sessionId!, root, []);
  clock.advance(299_999);
  expect(child.closed).toBe(false);
  clock.advance(1);
  expect(child.closed).toBe(true);
  const cold = await view(peer, (frame) => frame.generation !== send().args.generation);
  await peer.command({ ...send("Follow-up"), args: { effort: "default" as const, ...target, generation: cold.generation, text: "Follow-up" } });
  const second = await nextQuery(1);
  expect(second.options.resume).toBe(child.options.sessionId!);
  await second.nextPrompt();
  second.error();
  expect(await view(peer, (frame) => frame.turn?.outcome === "failed")).toBeDefined();
});

const RESET_NOTICE = "The conversation was reset outside this chat. Start a new chat to continue.";
const SESSION_CHANGED_NOTICE = "This chat's Claude session changed and it can no longer send messages. Start a new chat to continue.";

test("a standalone chat continues after Claude changes cwd to a workspace subfolder", async () => {
  const { peer, query, send } = await warmChat();
  await mkdir(join(root, "guide"));
  const alias = join(dir, "workspace-alias");
  await symlink(root, alias);

  const request = send("Follow up in the guide folder");
  const ack = await peer.command(request);
  expect(ack.status).toBe("accepted");
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: join(alias, "guide") });
  query.echo(prompt);
  query.final("follow-up", { type: "text", text: "Guide reviewed" });
  query.result();

  expect(await view(peer, (frame) => frame.turn?.id === ack.result!.turnId && frame.turn?.outcome !== "running"))
    .toMatchObject({ state: "ready", turn: { outcome: "completed" }, entries: expect.arrayContaining([
      expect.objectContaining({ role: "assistant", text: "Guide reviewed" }),
    ]) });
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
});

test("a standalone chat resumes saved history from a workspace subfolder", async () => {
  const { query, target } = await warmChat();
  const nativeId = query.options.sessionId!;
  const subfolder = join(root, "guide");
  await mkdir(subfolder);
  fake.save(nativeId, subfolder, [{ type: "user", uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: "Saved guide prompt" } }]);
  await launch.stop();
  await start();

  const { peer, welcome } = await connect();
  const recovered = await watch(peer, target);
  expect(recovered).toMatchObject({ state: "ready", entries: [expect.objectContaining({ text: "Saved guide prompt" })] });
  const request = command("chat.send", { effort: "default", ...target, generation: recovered.generation, text: "Resume the guide" });
  const ack = await peer.command({ ...request, serverLaunchId: welcome.serverLaunchId });
  expect(ack.status).toBe("accepted");
  const resumed = await nextQuery(1);
  expect(resumed.options).toMatchObject({ cwd: root, resume: nativeId });
  const prompt = (await resumed.nextPrompt())!;
  resumed.emit({ type: "system", subtype: "init", cwd: subfolder });
  resumed.echo(prompt);
  resumed.result();
  expect(await view(peer, (frame) => frame.turn?.id === ack.result!.turnId && frame.turn?.outcome !== "running"))
    .toMatchObject({ state: "ready", turn: { outcome: "completed" } });
});

test.each(["sibling", "outbound symlink", "replaced workspace"] as const)("a standalone chat stops when Claude reports a cwd outside the workspace (%s)", async (location) => {
  const { peer, query, send } = await warmChat();
  const outside = `${root}-outside`;
  await mkdir(outside);

  const ack = await peer.command(send("Follow up outside the workspace"));
  expect(ack.status).toBe("accepted");
  const prompt = (await query.nextPrompt())!;
  const cwd = location === "sibling" ? outside : location === "replaced workspace" ? root : join(root, "outside");
  if (location === "replaced workspace") await rename(root, `${root}-old`);
  if (location !== "sibling") await symlink(outside, cwd);
  query.emit({ type: "system", subtype: "init", cwd });
  query.echo(prompt);
  query.result();

  expect(await view(peer, (frame) => frame.turn?.id === ack.result!.turnId && frame.turn?.outcome !== "running"))
    .toMatchObject({ state: "error", message: "Claude chat opened in a different folder. Start a new chat to continue.",
      turn: { outcome: "failed" } });
  expect(query.closed).toBe(true);
});

test.each([
  ["workspace_changed", "saved conversation"],
  ["session_changed", "saved conversation"],
  ["session_changed", "metadata only"],
] as const)("keeps a %s binding stopped across restart with %s", async (reason, history) => {
  const [field, notice] = reason === "workspace_changed"
    ? ["cwd", "Claude chat opened in a different folder. Start a new chat to continue."]
    : ["session_id", SESSION_CHANGED_NOTICE];
  const cwd = reason === "workspace_changed" ? root : await mkdtemp(join(root, "project-worktree-"));
  const { peer, send, target } = await create(undefined, cwd === root ? undefined : cwd);
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit({ type: "system", subtype: "init", cwd, [field]: crypto.randomUUID() });
  query.result();
  const stopped = await view(peer, (frame) => frame.turn?.outcome !== "running" && frame.turn !== undefined);
  expect(stopped).toMatchObject({ state: "error", message: notice, turn: { outcome: "failed" },
    status: { value: "unknown", reason: "failed" } });
  expect(query.closed).toBe(true);
  const inspectStatus = (rows: Awaited<ReturnType<typeof connect>>["rows"]) =>
    rows.find((row) => row.entity === "agent" && row.value.id === target.agentId)?.value;
  expect(inspectStatus((await connect()).rows)).toMatchObject({ status: { value: "unknown", reason: "failed" } });

  const saved = { type: "user" as const, uuid: crypto.randomUUID(), session_id: query.options.sessionId!,
    parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: "Saved history" } };
  const hasConversation = history === "saved conversation";
  fake.save(saved.session_id, cwd, hasConversation ? [saved] : []);
  await launch.stop();
  // Earlier versions persisted the stop without annotating the agent status.
  const store = new StateStore(dir);
  try {
    const agent = store.get("agent", target.agentId)!;
    store.write(() => store.put({ entity: "agent", value: { ...agent, status: { ...agent.status, reason: undefined } } }));
  } finally {
    store.close();
  }
  await start();
  const { peer: next, welcome, rows } = await connect();
  expect(inspectStatus(rows)).toMatchObject({ status: { value: "unknown", reason: "failed" } });
  const recovered = await watch(next, target);
  expect(recovered).toMatchObject({
    state: "error", message: notice,
    entries: hasConversation ? [expect.objectContaining({ text: "Saved history" })] : [],
  });
  expect(recovered.canRecoverFresh).toBeUndefined();
  expect(await next.command(freshAction(welcome, recovered))).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const retry = command("chat.send", { effort: "default", ...target, generation: recovered.generation, text: "Try again" });
  expect(await next.command({ ...retry, serverLaunchId: welcome.serverLaunchId }))
    .toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(fake.queries).toHaveLength(1);
});

test("stops an initialized binding when a later frame changes session id", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  query.emit({
    type: "assistant", session_id: crypto.randomUUID(),
    message: { id: "foreign", content: [{ type: "text", text: "Foreign reply" }] },
  });
  query.result();
  const stopped = await view(peer, (frame) => frame.turn?.outcome !== "running" && frame.turn !== undefined);
  expect(stopped).toMatchObject({
    state: "error", turn: { outcome: "failed" },
    message: SESSION_CHANGED_NOTICE,
    entries: [],
  });
  expect(query.closed).toBe(true);

  await launch.stop();
  await start();
  const { peer: next } = await connect();
  expect(await watch(next, target)).toMatchObject({ state: "error", message: SESSION_CHANGED_NOTICE });
});

function savedBinding(agentId: string) {
  const db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  try {
    return db.query(`SELECT native_id, delivered, stopped, command_id, outcome, ordinal, boundary_at, fresh_intent_id
      FROM protocol_chats WHERE agent_id = ?`).get(agentId);
  } finally {
    db.close();
  }
}

test("a conversation reset frame stops the old binding with a specific notice, even without a changed-ID frame", async () => {
  const { peer, send, query, target } = await warmChat();
  const active = await peer.command(send("Trigger a reset"));
  const prompt = (await query.nextPrompt())!;
  query.echo(prompt);
  query.emit({ type: "conversation_reset", trigger: "fresh_session", new_conversation_id: crypto.randomUUID() });
  const stopped = await view(peer, (frame) => frame.turn?.id === active.result?.turnId && frame.turn?.outcome === "failed");
  expect(stopped).toMatchObject({ state: "error", message: RESET_NOTICE });
  expect(query.closed).toBe(true);
  expect(savedBinding(target.agentId)).toMatchObject({ native_id: query.options.sessionId, delivered: 1, stopped: 1 });
  const current = await watch(peer, target);
  const retry = send("Still stopped");
  expect(await peer.command({ ...retry, args: { ...retry.args, generation: current.generation } }))
    .toMatchObject({ status: "rejected", code: "UNAVAILABLE" });

  await launch.stop();
  await start();
  const { peer: next } = await connect();
  expect(await watch(next, target)).toMatchObject({ state: "error", message: RESET_NOTICE });

  await launch.stop();
  fake.sdkAvailable = false;
  await start();
  const { peer: unavailable, welcome } = await connect();
  expect(welcome.chatProfiles).toEqual([]);
  expect(await watch(unavailable, target)).toMatchObject({ state: "error", message: RESET_NOTICE });

  await launch.stop();
  fake.sdkAvailable = true;
  await writeFile(join(dir, `protocol-child-${target.agentId}.json`), "{", { mode: 0o600 });
  await start();
  const { peer: blocked } = await connect();
  expect(await watch(blocked, target)).toMatchObject({ state: "error", message: RESET_NOTICE });
});

test("refuses clear commands on an idle protocol chat and the next prompt gets a reply", async () => {
  const { peer, send, target, ready } = await create();
  const binding = savedBinding(target.agentId);
  for (const input of ["/clear", "  /clear", "\n/clear", "/clear \n", "/clear arguments", "/clear\tx", "/clear\nSay ok.", "/clear\u00a0x",
    "/reset", "/reset x", "/new arguments"]) {
    const request = send(input);
    const code = /^\/(?:clear|reset|new)$/u.test(input.trim()) ? "INVALID_COMMAND" : "CHAT_CLEAR_ARGUMENTS";
    expect(await peer.command(request)).toMatchObject({ status: "rejected", code });
  }
  expect(fake.queries).toHaveLength(0);
  expect(savedBinding(target.agentId)).toEqual(binding);
  const unchanged = await watch(peer, target);
  expect(unchanged).toMatchObject({ generation: ready.generation, status: ready.status, state: "ready", entries: [] });
  expect(unchanged.turn).toBeUndefined();

  const ack = await peer.command(send("Answer normally"));
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  query.final("normal", { type: "text", text: "Answered" });
  query.result();
  const completed = await view(peer, (frame) => frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "completed");
  expect(completed.entries.at(-1)).toMatchObject({ role: "assistant", text: "Answered" });
});

test("refuses clear during a running turn without changing the turn or its receipt", async () => {
  const { peer, send, query, target } = await warmChat();
  const running = send("In progress");
  const ack = await peer.command(running);
  const pending = (await query.nextPrompt())!;
  const before = await view(peer, (frame) => frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "running");
  const binding = savedBinding(target.agentId);
  expect(await peer.command(send("/clear"))).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(savedBinding(target.agentId)).toEqual(binding);
  expect(await peer.command({ ...running, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  const unchanged = await watch(peer, target);
  expect(unchanged).toMatchObject({ status: before.status, turn: before.turn! });
  query.echo(pending);
  query.final("running-reply", { type: "text", text: "Still answered" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "completed");
  expect(done.entries.at(-1)).toMatchObject({ role: "assistant", text: "Still answered" });
});

test("refuses clear with arguments after restart and replays the durable receipt", async () => {
  const { query, target } = await warmChat();
  await launch.stop();
  await start();
  const { peer, welcome } = await connect();
  const fresh = await watch(peer, target);
  const send = (text: string) => ({ ...command("chat.send", { effort: "default", ...target, generation: fresh.generation, text }),
    serverLaunchId: welcome.serverLaunchId });
  const binding = savedBinding(target.agentId);
  const request = send("/clear now");
  expect(await peer.command(request)).toMatchObject({ status: "rejected", code: "CHAT_CLEAR_ARGUMENTS" });
  const { peer: reader } = await connect();
  expect(await settle(reader, request.commandId)).toMatchObject({ status: "rejected", code: "CHAT_CLEAR_ARGUMENTS" });
  expect(savedBinding(target.agentId)).toEqual(binding);
  expect(fake.queries).toHaveLength(1);

  const ack = await peer.command(send("After restart"));
  const resumed = await nextQuery(1);
  expect(resumed.options.resume).toBe(query.options.sessionId!);
  resumed.init();
  resumed.echo((await resumed.nextPrompt())!);
  resumed.final("resumed-reply", { type: "text", text: "Answered after restart" });
  resumed.result();
  const done = await view(peer, (frame) => frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "completed");
  expect(done.entries.at(-1)).toMatchObject({ role: "assistant", text: "Answered after restart" });
});

test("other slash commands and nested paths still reach the Claude query verbatim", async () => {
  const { peer, send, query } = await warmChat();
  for (const input of ["/compact", "/model", "/help", "/xyz", "/kit:auto-research", "/Users/example/file", "/src/a.ts",
    "/clear/a.ts", "/clear.ts", "/cleared", "/CLEAR", "Explain /clear", "/clear:x", "/kit:clear", "/plugin:reset",
    "/clear-cache", "/clearance", "/Clear", "/reset.md", "/new/file.ts", "  /clear/a.ts"]) {
    const ack = await peer.command(send(input));
    expect(ack.status).toBe("accepted");
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe(input);
    query.echo(prompt);
    query.result();
    await view(peer, (frame) => frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "completed");
  }
});

// By default the CLI sends command_lifecycle frames, as claude 2.1.334 does.
async function warmChat(lifecycleFrames = true) {
  const created = await create();
  const request = created.send("First");
  await created.peer.command(request);
  const query = await nextQuery();
  const first = (await query.nextPrompt())!;
  if (lifecycleFrames) query.emit({ type: "command_lifecycle", command_uuid: request.commandId, state: "started" });
  query.init();
  query.echo(first);
  query.result();
  const idle = await view(created.peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(query.options.sessionId!, root, []);
  const send = (text: string) => ({
    ...created.send(text), args: { effort: "default" as const, ...created.target, generation: idle.generation, text },
  });
  return { ...created, query, idle, send };
}

test("background idle: a quiet chat still closes after five minutes", async () => {
  const { query } = await warmChat();
  clock.advance(299_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
});

test("background idle: a mode change keeps a named task and preserves its one-hour limit", async () => {
  const { peer, query, target, welcome } = await warmChat();
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "watch", task_type: "local_bash", description: "Watch tests" },
  ] });
  await drain();
  clock.advance(300_000);
  expect(query.closed).toBe(false);
  const kept = await view(peer, (frame) => frame.entries.some(({ text }) => text === "Background work is still running: Watch tests."));
  expect(kept.status.value).toBe("ready");
  expect(await peer.command({ ...command("chat.configure", { ...target, generation: kept.generation, mode: "plan" }),
    serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(query.modeChanges.at(-1)).toBe("plan");
  clock.advance(3_300_000 - 1);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  const closed = await view(peer, (frame) => frame.generation !== kept.generation);
  expect(closed.entries.at(-1)?.text).toBe("The chat reached its one-hour idle limit and is closing with background work still running.");
});

test("background idle: an own turn can finish before the chat is released", async () => {
  const { query } = await warmChat();
  clock.advance(299_999);
  query.init();
  await drain();
  clock.advance(1);
  expect(query.closed).toBe(false);
  for (let check = 0; check < 11; check++) {
    query.partial({ type: "message_start" });
    await drain();
    clock.advance(300_000);
  }
  expect(query.closed).toBe(false);
  query.result();
  await drain();
  clock.advance(300_000);
  expect(query.closed).toBe(true);
});

test("a warm chat that takes a prompt without any delivery evidence settles it as unconfirmed after 15 s", async () => {
  const { peer, query, idle, send, target } = await warmChat();
  const request = send("Quiet");
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  await query.nextPrompt();
  await view(peer, (frame) => frame.entries.some(({ id, streaming }) => id === request.commandId && streaming));
  // Non-evidence frames neither confirm the prompt nor extend its deadline.
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock.advance(14_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  const stopped = await view(peer, (frame) => frame.turn?.outcome === "failed" && frame.generation !== idle.generation);
  expect(stopped.interrupt).toBeUndefined();
  expect(stopped.entries.some(({ id }) => id === request.commandId)).toBe(false);
  expect(stopped.entries.at(-1)?.text)
    .toBe("Claude did not confirm this message within 15 seconds. It may not have been sent. Send it again to retry.");
  const retry = send("Quiet");
  const again = { ...retry, args: { ...target, generation: stopped.generation, text: "Quiet", effort: "default" as const } };
  expect(await peer.command(again)).toMatchObject({ status: "accepted" });
  expect((await (await nextQuery(1)).nextPrompt())?.message.content).toBe("Quiet");
});

test("delivery evidence before 15 s keeps a warm turn open through a long tool call", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Long tool");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  clock.advance(14_000);
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  for (let minute = 1; minute <= 11; minute++) {
    clock.advance(60_000);
    expect(query.closed).toBe(false);
    query.emit({ type: "user", parent_tool_use_id: null, uuid: crypto.randomUUID(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "long", content: "tick" }] } });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  query.result();
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.turn.id !== undefined &&
    frame.entries.some(({ id }) => id === request.commandId));
  expect(done.entries.find(({ id }) => id === request.commandId)?.streaming).toBe(false);
});

test("a cold start counts the 15 s delivery deadline from init", async () => {
  const { peer, send } = await create();
  const request = send("Cold");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  clock.advance(14_000);
  query.init();
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(14_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).entries.at(-1)?.text)
    .toContain("did not confirm this message within 15 seconds");
});

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
const lifecycle = (commandId: string, state: string) => ({ type: "command_lifecycle", command_uuid: commandId, state });

test("a cold start whose prompt hook delays init by 20 s completes after the CLI starts the prompt", async () => {
  const { peer, send } = await create();
  const request = send("Hooked");
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  // Real CLI order: queued and started at the push, then the prompt hook, then init.
  query.emit(lifecycle(request.commandId, "queued"));
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  clock.advance(20_000);
  expect(query.closed).toBe(false);
  query.init();
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  query.final("reply", { type: "text", text: "After the hook" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(done.entries.map(({ text }) => text)).toEqual(["Hooked", "After the hook"]);
});

test("a started prompt before init is bounded only by the ten-minute turn limit", async () => {
  const { peer, send } = await create();
  const request = send("Hooked");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  clock.advance(20_000);
  query.init();
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).entries.at(-1)?.text)
    .toBe("Claude chat stopped after ten minutes without a response. Send a message to retry.");
});

test("a started prompt whose prompt hook outlasts the boot budget is ended only by the turn limit", async () => {
  const { peer, send } = await create();
  const request = send("Very slow hook");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
});

test("a lifecycle frame for another command before init is not boot evidence", async () => {
  const { peer, send } = await create();
  const request = send("Hooked");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit(lifecycle(crypto.randomUUID(), "started"));
  query.emit({ ...lifecycle(request.commandId, "started"), session_id: crypto.randomUUID() });
  await drain();
  clock.advance(299_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
});

test("a cold start with no evidence waits five minutes for init, then fails the turn", async () => {
  const { peer, send } = await create();
  const request = send("Slow boot");
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  // While booting, the prompt row stays pending and the turn shows as working with Stop available.
  const pending = await view(peer, (frame) => frame.entries.some(({ id, streaming }) => id === request.commandId && streaming));
  expect(pending.interrupt).toBe("available");
  expect(pending.status.value).toBe("working");
  clock.advance(299_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).status.value).toBe("unknown");
  void prompt;
});

test("a cold start with no lifecycle frames still completes when init arrives 20 s after the push", async () => {
  const { peer, send } = await create();
  const request = send("Hooked");
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  clock.advance(20_000);
  expect(query.closed).toBe(false);
  query.init();
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(1_000);
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
});

test("a warm prompt the CLI queued behind its own work is not ended at 15 s and is not stamped applied", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Queued");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(request.commandId, "queued"));
  await drain();
  clock.advance(60_000);
  expect(query.closed).toBe(false);
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.emit(lifecycle(request.commandId, "started"));
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ id }) => id === request.commandId));
});

test("a warm turn on a CLI without lifecycle frames is not ended when a slow hook delays the echo to 21 s", async () => {
  const { peer, query, send } = await warmChat(false);
  const request = send("Hooked");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  clock.advance(21_000);
  expect(query.closed).toBe(false);
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ id }) => id === request.commandId));
  expect(done.entries.some(({ text }) => text.includes("did not confirm"))).toBe(false);
});

test("a warm turn on a CLI without lifecycle frames counts the delivery deadline from the turn's init", async () => {
  const { peer, query, send } = await warmChat(false);
  const request = send("Hooked");
  await peer.command(request);
  await query.nextPrompt();
  clock.advance(20_000);
  // The CLI emits init again for each turn, after the prompt hooks and just before the echo.
  query.init();
  await drain();
  clock.advance(14_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
});

test("a cold prompt queued before init is not ended 15 s after init", async () => {
  const { peer, send } = await create();
  const request = send("Queued");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  await drain();
  clock.advance(20_000);
  query.init();
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(60_000);
  expect(query.closed).toBe(false);
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
});

const NOT_SENT = "Not sent: Claude's prompt check stopped this message before it reached the model. Your draft was kept.";
const NEVER_STARTED = "Claude acknowledged this message but never started a turn for it. It may not have been sent. Send it again to retry.";
// The frame claude 2.1.334 sends when a UserPromptSubmit hook exits 2, with a made-up hook path.
const blockedByHook = (reason: string) => ({
  type: "system", subtype: "informational", level: "warning", prevent_continuation: true,
  content: `UserPromptSubmit operation blocked by hook:\n[/hooks/scan.sh]: ${reason}\n\n\nOriginal prompt: Secret`,
  prompt_submit_outcome: { kind: "blocked_by_hook", prompt_kept: false, reason }, uuid: crypto.randomUUID(),
});

async function expectNotSent(peer: WireClient, commandId: string, notice: string) {
  expect(await settle(peer, commandId)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  const done = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(done.entries.some(({ id }) => id === commandId)).toBe(false);
  expect(done.entries.at(-1)).toMatchObject({ role: "notice", text: notice });
  return done;
}

test("a cold prompt that a prompt hook blocks is not sent: its row goes, the draft stays and the hook's reason shows", async () => {
  const { peer, send } = await create();
  const request = send("Secret");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  // The real CLI's order: queued, started, init, informational, result success, completed. No echo, no reply.
  query.emit(lifecycle(request.commandId, "queued"));
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.init();
  query.emit(blockedByHook("secret scanner found a token"));
  query.result();
  query.emit(lifecycle(request.commandId, "completed"));
  await expectNotSent(peer, request.commandId, `${NOT_SENT} Reason: secret scanner found a token`);
  expect(query.closed).toBe(false);
});

function occupied(query: FakeQuery, id = query.options.sessionId!) {
  query.options.stderr?.(`Error: Session ID ${id.slice(0, 10)}`);
  query.options.stderr?.(`${id.slice(10)} is already in use.\n`);
  query.exit();
}

function missing(query: FakeQuery, id = query.options.resume!, diagnosticId = id) {
  query.emit({
    type: "result", subtype: "error_during_execution", is_error: true,
    session_id: id, errors: [`No conversation found with session ID: ${diagnosticId}`],
  });
  query.error();
}

test("a first blocked prompt heals on the next send after restart", async () => {
  const { peer, send, target } = await create();
  const blocked = send("Blocked first");
  await peer.command(blocked);
  const first = await nextQuery();
  await first.nextPrompt();
  first.emit(lifecycle(blocked.commandId, "started"));
  first.init();
  first.emit(blockedByHook("scratch rejected"));
  first.result();
  await expectNotSent(peer, blocked.commandId, `${NOT_SENT} Reason: scratch rejected`);
  const id = first.options.sessionId!;
  // Claude reserves the ID after the blocked prompt, even if the SDK does not list its transcript.
  await launch.stop();
  await start();
  const { peer: activePeer, welcome } = await connect();
  const activeLaunch = welcome.serverLaunchId;
  const ready = await watch(activePeer, target);
  const next = command("chat.send", { effort: "default", ...target, generation: ready.generation, text: "Next" });
  expect(await activePeer.command({ ...next, serverLaunchId: activeLaunch })).toMatchObject({ status: "accepted" });
  const retry = await nextQuery(1);
  expect(retry.options.sessionId).toBe(id);
  await retry.nextPrompt();
  occupied(retry);
  const resume = await nextQuery(2);
  expect(resume.options.resume).toBe(id);
  const prompt = (await resume.nextPrompt())!;
  expect(prompt).toMatchObject({ uuid: next.commandId, session_id: id, message: { content: "Next" } });
  resume.init();
  resume.echo(prompt);
  resume.final("reply", { type: "text", text: "Recovered" });
  resume.result();
  expect(await settle(activePeer, next.commandId)).toMatchObject({ status: "applied" });
  const completed = await view(activePeer, (frame) => frame.turn?.outcome === "completed");
  expect(completed.entries.filter(({ text }) => text === "Next")).toHaveLength(1);
  expect(await activePeer.command({ ...blocked, requestId: crypto.randomUUID(), serverLaunchId: activeLaunch }))
    .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  await launch.stop();
  const store = new StateStore(dir);
  try {
    expect(store.conversations.get(target.agentId)).toMatchObject({ nativeId: id, delivered: 1 });
  } finally {
    store.close();
  }
});

test("an existing failed chat with an unresumable metadata-only transcript takes a fresh native ID", async () => {
  const { peer, send, target, ready } = await create();
  const first = send("Previous send");
  await peer.command(first);
  const failed = await nextQuery();
  await failed.nextPrompt();
  failed.error();
  const room = await view(peer, (frame) => frame.generation !== ready.generation && frame.turn?.outcome === "failed");
  const next = { ...send("Next"), args: { effort: "default" as const, ...target, generation: room.generation, text: "Next" } };
  await peer.command(next);
  const duplicate = await nextQuery(1);
  expect(duplicate.options.sessionId).toBe(failed.options.sessionId);
  await duplicate.nextPrompt();
  occupied(duplicate);
  const resume = await nextQuery(2);
  expect(resume.options.resume).toBe(failed.options.sessionId);
  await resume.nextPrompt();
  missing(resume);
  const fresh = await nextQuery(3);
  const nativeId = fresh.options.sessionId!;
  expect(nativeId).toBeDefined();
  expect(nativeId).not.toBe(failed.options.sessionId);
  const prompt = (await fresh.nextPrompt())!;
  expect(prompt).toMatchObject({ uuid: next.commandId, session_id: nativeId, message: { content: "Next" } });
  fresh.init();
  fresh.echo(prompt);
  fresh.result();
  expect(await settle(peer, next.commandId)).toMatchObject({ status: "applied" });
  expect(await settle(peer, first.commandId)).toMatchObject({ status: "outcome_unknown" });
  await launch.stop();
  const store = new StateStore(dir);
  try {
    expect(store.conversations.get(target.agentId)).toMatchObject({ nativeId, delivered: 1 });
  } finally {
    store.close();
  }
});

test("a resumable conversation missed by history lookup stays on its existing native ID", async () => {
  const { peer, send } = await create();
  const request = send("Continue");
  await peer.command(request);
  const news = await nextQuery();
  const id = news.options.sessionId!;
  const input = await news.nextPrompt();
  occupied(news);
  const resumed = await nextQuery(1);
  expect(resumed.options.resume).toBe(id);
  const prompt = (await resumed.nextPrompt())!;
  expect(prompt).toEqual(input!);
  resumed.init();
  resumed.echo(prompt);
  resumed.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  expect(fake.queries).toHaveLength(2);
});

test("a cold resume whose conversation disappeared starts new at the same ID once", async () => {
  const { peer, send, target } = await create();
  const store = new StateStore(dir);
  const id = store.conversations.get(target.agentId)!.nativeId;
  store.close();
  fake.save(id, root, []);
  const request = send("Continue");
  await peer.command(request);
  const resumed = await nextQuery();
  expect(resumed.options.resume).toBe(id);
  const input = await resumed.nextPrompt();
  fake.sessions.delete(id);
  missing(resumed);
  const fresh = await nextQuery(1);
  expect(fresh.options.sessionId).toBe(id);
  const prompt = (await fresh.nextPrompt())!;
  expect(prompt).toEqual(input!);
  fresh.init();
  fresh.echo(prompt);
  fresh.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  expect(fake.queries).toHaveLength(2);
});

test("a missing resume after confirmed delivery fails without starting an empty conversation", async () => {
  const { peer, send, target, ready } = await create();
  const first = send("Keep this history");
  await peer.command(first);
  const original = await nextQuery();
  const prompt = (await original.nextPrompt())!;
  const id = original.options.sessionId!;
  original.init();
  original.echo(prompt);
  original.result();
  expect(await settle(peer, first.commandId)).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  original.exit();
  const cold = await view(peer, (frame) => frame.generation !== ready.generation);
  fake.save(id, root, []);

  // Let an erroneous fresh launch answer so the test can detect a false applied receipt.
  const open = fake.query.bind(fake);
  fake.query = (input) => {
    const query = open(input);
    if (query.options.sessionId === id) void query.nextPrompt().then((message) => {
      if (!message) return;
      query.init();
      query.echo(message);
      query.final("empty-reply", { type: "text", text: "Reply with no prior context" });
      query.result();
    });
    return query;
  };

  const next = { ...send(), args: { effort: "default" as const, ...target, generation: cold.generation, text: "Continue the conversation" } };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  const resume = await nextQuery(1);
  expect(resume.options.resume).toBe(id);
  await resume.nextPrompt();
  fake.sessions.delete(id);
  missing(resume);

  expect(await settle(peer, next.commandId)).toMatchObject({ status: "outcome_unknown" });
  const failed = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(failed.entries.filter(({ role }) => role === "user").map(({ id }) => id)).toEqual([first.commandId]);
  expect(fake.queries).toHaveLength(2);
  const store = new StateStore(dir);
  try {
    expect(store.conversations.get(target.agentId)).toMatchObject({ nativeId: id, delivered: 1 });
  } finally {
    store.close();
  }
});

test.each(["session ID", "diagnostic ID"] as const)("a missing-conversation result with a foreign %s does not start new", async (field) => {
  const { peer, send, target } = await create();
  const store = new StateStore(dir);
  const id = store.conversations.get(target.agentId)!.nativeId;
  store.close();
  fake.save(id, root, []);
  const request = send();
  await peer.command(request);
  const resume = await nextQuery();
  await resume.nextPrompt();
  const foreignId = crypto.randomUUID();
  missing(resume, field === "session ID" ? foreignId : id, field === "diagnostic ID" ? foreignId : id);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect(fake.queries).toHaveLength(1);
});

test.each(["other ID", "started", "queued", "initialized", "unconfirmed close"] as const)("a startup refusal does not replay after %s", async (condition) => {
  const { peer, send } = await create();
  const request = send("Do not repeat");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  if (condition === "started" || condition === "queued") {
    query.emit(lifecycle(request.commandId, condition));
    await drain();
  }
  if (condition === "initialized") {
    query.init();
    await drain();
  }
  if (condition === "unconfirmed close") query.closeError = new Error("Process still owned");
  occupied(query, condition === "other ID" ? crypto.randomUUID() : query.options.sessionId);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect(fake.queries).toHaveLength(1);
});

test("a boot timeout does not retry a CLI that printed a refusal without exiting", async () => {
  const { peer, send } = await create();
  const request = send();
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.options.stderr?.(`Error: Session ID ${query.options.sessionId} is already in use.\n`);
  clock.advance(300_000);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect(fake.queries).toHaveLength(1);
});

test("a cold-send recovery ends after trying new, resume and a fresh ID", async () => {
  const { peer, send } = await create();
  const request = send("Keep as draft");
  await peer.command(request);
  const first = await nextQuery();
  await first.nextPrompt();
  occupied(first);
  const resume = await nextQuery(1);
  await resume.nextPrompt();
  missing(resume);
  const fresh = await nextQuery(2);
  await fresh.nextPrompt();
  occupied(fresh);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect(fake.queries).toHaveLength(3);
});

test("a fresh launch that exits before reading the prompt rejects after two startup refusals", async () => {
  const { peer, send } = await create();
  const request = send("Keep as draft");
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const first = await nextQuery();
  await first.nextPrompt();
  occupied(first);
  const resume = await nextQuery(1);
  expect(resume.options.resume).toBe(first.options.sessionId);
  await resume.nextPrompt();
  missing(resume);
  const fresh = await nextQuery(2);
  expect(fresh.options.sessionId).toBeString();
  expect(fresh.options.sessionId).not.toBe(first.options.sessionId);
  fresh.error();

  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(peer, (frame) => frame.turn?.outcome === "failed");
  expect(failed.entries).toEqual([]);
  expect(fake.queries).toHaveLength(3);
});

test("Stop from the pending view still cancels during a cold-send retry", async () => {
  const { peer, send, ready, target } = await create();
  const request = send("Stop this");
  const accepted = await peer.command(request);
  const first = await nextQuery();
  await first.nextPrompt();
  occupied(first);
  const retry = await nextQuery(1);
  await retry.nextPrompt();
  const stop = command("chat.interrupt", { ...target, generation: ready.generation, turnId: accepted.result!.turnId! });
  expect(await peer.command({ ...stop, serverLaunchId: request.serverLaunchId })).toMatchObject({ status: "applied" });
  expect(retry.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  await view(peer, (frame) => frame.turn?.outcome === "cancelled");
  expect(fake.queries).toHaveLength(2);
});

test.each(["confirmed", "unconfirmed"] as const)("Stop takes precedence during startup refusal cleanup when close is %s", async (closeResult) => {
  const { peer, send, ready, target } = await create();
  const request = send("Stop while closing");
  const accepted = await peer.command(request);
  const first = await nextQuery();
  await first.nextPrompt();
  const closing = Promise.withResolvers<void>();
  const finishClose = Promise.withResolvers<void>();
  const close = first.close.bind(first);
  if (closeResult === "unconfirmed") first.closeError = new Error("Process close could not be confirmed");
  first.close = async () => {
    closing.resolve();
    await finishClose.promise;
    close();
  };

  occupied(first);
  await closing.promise;
  const stop = command("chat.interrupt", { ...target, generation: ready.generation, turnId: accepted.result!.turnId! });
  const stopping = peer.command({ ...stop, serverLaunchId: request.serverLaunchId });
  try {
    await view(peer, (frame) => frame.interrupt === "stopping");
  } finally {
    finishClose.resolve();
  }

  if (closeResult === "confirmed") {
    expect(await stopping).toMatchObject({ status: "applied" });
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
    await view(peer, (frame) => frame.turn?.outcome === "cancelled");
  } else {
    expect(await stopping).toMatchObject({ status: "outcome_unknown" });
    await view(peer, (frame) => frame.interrupt === "unconfirmed" && frame.turn?.outcome === "running");
    expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  }
  expect(fake.queries).toHaveLength(1);
});

test("a missing resume followed by an occupied ID leaves the existing history bound", async () => {
  const { peer, send, target } = await create();
  const store = new StateStore(dir);
  try {
    const id = store.conversations.get(target.agentId)!.nativeId;
    fake.save(id, root, []);
    const request = send();
    await peer.command(request);
    const resume = await nextQuery();
    expect(resume.options.resume).toBe(id);
    await resume.nextPrompt();
    missing(resume);
    const fresh = await nextQuery(1);
    await fresh.nextPrompt();
    occupied(fresh);
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
    expect(store.conversations.get(target.agentId)?.nativeId).toBe(id);
    expect(fake.queries).toHaveLength(2);
  } finally {
    store.close();
  }
});

test.each(["delivery", "stopped", "different native ID", "different turn"] as const)("a metadata-only recovery cannot replace a binding whose durable state changed to %s", async (change) => {
  const { peer, send, target } = await create();
  const request = send();
  await peer.command(request);
  const first = await nextQuery();
  await first.nextPrompt();
  occupied(first);
  const resume = await nextQuery(1);
  await resume.nextPrompt();
  const store = new StateStore(dir);
  try {
    const bound = store.conversations.get(target.agentId)!;
    const replacement = crypto.randomUUID();
    store.write(() => {
      switch (change) {
        case "delivery": store.conversations.confirm(target.agentId); break;
        case "stopped": store.conversations.stop(target.agentId); break;
        case "different native ID": store.conversations.replaceEmptyNativeId(bound, replacement); break;
        case "different turn": store.conversations.start(target.agentId, crypto.randomUUID(), crypto.randomUUID()); break;
      }
    });
    missing(resume);
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
    expect(store.conversations.get(target.agentId)).toMatchObject({
      nativeId: change === "different native ID" ? replacement : first.options.sessionId,
      delivered: change === "delivery" ? 1 : 0,
    });
    expect(fake.queries).toHaveLength(2);
  } finally {
    store.close();
  }
});

test.skipIf(process.platform !== "darwin")("a custom Claude spawn forwards its stderr before close even when the SDK reports only exit", async () => {
  await writeFile(join(dir, "claude"), "#!/bin/sh\nprintf 'scratch startup diagnostic\\n' >&2\nexit 1\n", { mode: 0o700 });
  const port = new InstalledClaude(new ClaudeProcesses(dir), { loginShellPath: dir, environment: { HOME: dir, PATH: dir } });
  const stderr: string[] = [];
  const handle = port.query({
    prompt: (async function* () {})(),
    options: { cwd: root, settingSources: [], stderr: (chunk) => stderr.push(chunk) },
    owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() },
    exited() {},
  });
  try {
    await expect(handle[Symbol.asyncIterator]().next()).rejects.toThrow();
  } finally {
    await handle.close();
  }
  expect(stderr.join("")).toBe("scratch startup diagnostic\n");
});

async function installedSdkQuery() {
  await writeFile(join(dir, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const processes = new ClaudeProcesses(dir);
  const closed = { done: true, value: undefined } as const;
  const returnQuery = mock(async () => closed);
  const port = new InstalledClaude(processes, {
    environment: { HOME: dir, PATH: dir },
    loadSdk: () => ({
      query({ prompt, options }) {
        const query = fake.query({ prompt, options, exited() {}, owner: { agentId: "", generation: "" } });
        return Object.assign(query, { return: returnQuery });
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    }),
  });
  const handle = port.query({
    prompt: (async function* () {})(), options: { cwd: root },
    owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited() {},
  });
  return { handle, returnQuery, processes, options: fake.queries[0]!.options, closed };
}

test("the SDK has time to finish a two-second graceful exit", async () => {
  const { handle, returnQuery, closed } = await installedSdkQuery();
  returnQuery.mockImplementation(async () => {
    await Bun.sleep(2000);
    return closed;
  });
  expect(await handle.close()).toBeUndefined();
});

test("the SDK cannot spawn a Claude process after close starts", async () => {
  const { handle, options, processes } = await installedSdkQuery();
  const spawn = spyOn(processes, "spawn").mockImplementation(() => { throw new Error("Unexpected process spawn"); });
  const closing = handle.close();
  try {
    expect(() => options.spawnClaudeCodeProcess!({
      command: "claude", args: [], cwd: root, env: {}, signal: new AbortController().signal,
    })).toThrow("Claude query is closing");
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    await closing;
  }
});

test("closing the same Claude query twice only returns the SDK query once", async () => {
  const { handle, returnQuery } = await installedSdkQuery();
  await handle.close();
  await handle.close();
  expect(returnQuery).toHaveBeenCalledTimes(1);
});

test("an SDK close failure without a spawned child stays unconfirmed", async () => {
  const { handle, returnQuery } = await installedSdkQuery();
  returnQuery.mockRejectedValue(new Error("SDK could not confirm exit"));
  await expect(handle.close()).rejects.toThrow("SDK could not confirm exit");
});

test("server shutdown does not post a forced Claude close notice", async () => {
  const { query } = await warmChat();
  const close = query.close.bind(query);
  const stopped = spyOn(query, "close").mockImplementation(() => {
    close();
    return "forced";
  });
  const notice = spyOn(Timeline.prototype, "notice");
  try {
    await launch.stop();
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(notice).not.toHaveBeenCalled();
  } finally {
    notice.mockRestore();
    stopped.mockRestore();
  }
});

test("an unconfirmed Claude exit keeps the chat fenced and shows how to recover", async () => {
  const { peer, target, idle, query, send } = await warmChat();
  query.closeError = new Error("Process exit could not be confirmed");
  try {
    clock.advance(300_000);
    expect(await peer.command(send("Try again"))).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    const fenced = await watch(peer, target);
    expect(fenced.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
      "Claude's exit could not be confirmed. Restart Lanehouse before sending again.",
    ]);
    expect(fenced.generation).toBe(idle.generation);
    expect(fenced.revision).toBeGreaterThan(idle.revision);
    expect(fake.queries).toHaveLength(1);
  } finally {
    query.exit();
  }
});

test.skipIf(process.platform !== "darwin")("a hung Claude close reaps the child and lets the same chat send again", async () => {
  await launch.stop();
  await writeFile(join(dir, "claude"), "#!/bin/sh\nprintf '{\"loggedIn\":true}\\n'\n", { mode: 0o700 });
  const sdkClose = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const childReady = Promise.withResolvers<number>();
  const childExited = Promise.withResolvers<void>();
  const processes = new ClaudeProcesses(dir);
  const installed = new InstalledClaude(processes, {
    environment: { HOME: dir, PATH: dir },
    loadSdk: () => ({
      query({ prompt, options }) {
        const query = fake.query({ prompt, options, exited() {}, owner: { agentId: "", generation: "" } });
        if (options.persistSession === false || fake.queries.length !== 1) return query;
        const child = options.spawnClaudeCodeProcess!({
          command: process.execPath, cwd: dir, env: { HOME: dir },
          args: ["--no-env-file", "-e", `process.on("SIGHUP", () => {});
            process.on("SIGTERM", () => {});
            console.log(process.pid);
            const tick = setInterval(() => {}, 100);
            setTimeout(() => clearInterval(tick), 15_000);`],
          signal: options.abortController!.signal,
        });
        child.stdout.once("data", (chunk: Buffer) => childReady.resolve(Number(chunk.toString().trim())));
        child.once("exit", () => childExited.resolve());
        const finish = query.close.bind(query);
        const close = async () => {
          closing.resolve();
          await sdkClose.promise;
          finish();
        };
        return Object.assign(query, {
          close: () => { void close(); },
          return: async () => {
            await close();
            return { done: true as const, value: undefined };
          },
        });
      },
      getSessionInfo: (id, options) => fake.history.info(id, options?.dir ?? root),
      getSessionMessages: async () => [],
    }),
  });
  await start(installed);
  try {
    const { peer, send, target, ready } = await create();
    const first = send();
    expect(await peer.command(first)).toMatchObject({ status: "accepted" });
    const query = await nextQuery();
    const childPid = await childReady.promise;
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    query.result();
    fake.save(query.options.sessionId!, root, []);
    await view(peer, (frame) => frame.turn?.outcome === "completed");

    clock.advance(300_000);
    await closing.promise;
    const marker = join(dir, `protocol-child-${target.agentId}.json`);
    const deadline = performance.now() + 4500;
    while (existsSync(marker) && performance.now() < deadline) await Bun.sleep(20);
    const recovered = existsSync(marker) ? ready : await view(peer, (frame) => frame.generation !== ready.generation);
    const notice = "Claude did not close in time and was stopped. Send a message to continue.";
    const next = send("Try again");
    expect(await peer.command({ ...next, args: { ...next.args, generation: recovered.generation } }))
      .toMatchObject({ status: "accepted" });
    expect(recovered.entries.filter((entry) => entry.role === "notice").map((entry) => entry.text)).toEqual([notice]);
    expect(existsSync(marker)).toBe(false);
    await childExited.promise;
    expect(processIdentity(childPid)?.zombie ?? true).toBe(true);
    expect((await (await nextQuery(1)).nextPrompt())?.message.content).toBe("Try again");
  } finally {
    sdkClose.resolve();
    // The pre-fix run also needs to finish cleanup before the test directory can go.
    await launch.stop();
    await processes.recover();
  }
}, 12_000);

test.skipIf(process.platform !== "darwin")("Claude startup exit waits for stderr written by a short-lived grandchild", async () => {
  const owner = new ClaudeProcesses(dir);
  const agentId = crypto.randomUUID();
  const fixture = fileURLToPath(new URL("./claude-process-stderr-fixture.ts", import.meta.url));
  const marker = join(dir, `protocol-child-${agentId}.json`);
  const reported = Promise.withResolvers<string>();
  let stderr = "";
  const handle = owner.spawn({
    command: process.execPath, args: ["--no-env-file", fixture, marker], cwd: dir,
    env: { HOME: dir, PATH: "/bin:/usr/bin" }, signal: new AbortController().signal,
  }, agentId, () => reported.resolve(stderr), (chunk) => { stderr += chunk; });
  const child = handle.child as ChildProcess;
  const closed = new Promise<void>((resolve) => child.stderr!.once("close", resolve));
  try {
    expect(await reported.promise).toBe("late startup diagnostic\n");
  } finally {
    await handle.close();
    await closed;
  }
});

test("a warm prompt that a prompt hook blocks is not sent, shows a capped plain-text reason, and the chat still answers", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Secret");
  await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  // started still disarms the 15 s delivery deadline while the hook runs.
  clock.advance(60_000);
  expect(query.closed).toBe(false);
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.init();
  const reason = `<b>blocked</b>\n\t${"x".repeat(1000)}`;
  query.emit(blockedByHook(reason));
  query.result();
  query.emit(lifecycle(request.commandId, "completed"));
  await expectNotSent(peer, request.commandId, `${NOT_SENT} Reason: ${`<b>blocked</b> ${"x".repeat(1000)}`.slice(0, 299)}…`);
  expect(query.closed).toBe(false);
  const next = send("Allowed");
  await peer.command(next);
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(next.commandId, "started"));
  query.echo(prompt);
  expect(await settle(peer, next.commandId)).toMatchObject({ status: "applied" });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ id }) => id === next.commandId));
});

test("a blocked prompt whose informational frame has no structured outcome shows its content, but an info line is not a reason", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Secret");
  await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  await drain();
  // started alone, with no queued, still disarms the 15 s delivery deadline armed at the push.
  clock.advance(60_000);
  expect(query.closed).toBe(false);
  query.emit({ type: "system", subtype: "informational", level: "info", content: "Status line" });
  query.emit({ type: "system", subtype: "informational", level: "warning", content: "Blocked by policy" });
  query.emit({ type: "system", subtype: "informational", level: "info", content: "Another status line" });
  query.result();
  await expectNotSent(peer, request.commandId, `${NOT_SENT} Reason: Blocked by policy`);
});

// In the real CLI's order: a prompt hook returns continue: false. The CLI echoes the prompt, so it was
// sent, but it ends the turn with no reply. Say a prompt hook stopped it, with the reason. Not when a Stop
// is in progress or the result is an error; then the cancel or failure is the turn's own end.
for (const end of ["plain", "a Stop in progress", "an error result"] as const) {
  test(`a prompt a hook stops after the echo, with ${end}, ${end === "plain" ? "completes with a notice that gives the hook's reason" : "gets no prompt-hook notice"}`, async () => {
    const { peer, send, target, welcome } = await create();
    const request = send("Say hi");
    const accepted = await peer.command(request);
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    query.emit(lifecycle(request.commandId, "queued"));
    query.emit(lifecycle(request.commandId, "started"));
    query.init();
    query.emit({
      type: "system", subtype: "informational", level: "warning", prevent_continuation: true,
      content: "Operation stopped by hook: policy stop",
      prompt_submit_outcome: { kind: "stopped_by_hook", prompt_kept: true, reason: "policy stop" }, uuid: crypto.randomUUID(),
    });
    query.echo(prompt);
    let stopped: Promise<unknown> | undefined;
    if (end === "a Stop in progress") {
      const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
      stopped = peer.command({
        ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
        serverLaunchId: welcome.serverLaunchId,
      });
      await view(peer, (frame) => frame.interrupt === "stopping");
    }
    query.emit({ type: "result", subtype: "success", is_error: end === "an error result" });
    query.emit(lifecycle(request.commandId, "completed"));
    await stopped;
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
    const done = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
    expect(done.turn?.outcome).toBe(end === "an error result" ? "failed" : "completed");
    if (end === "plain") {
      expect(done.entries.map(({ role, text }) => ({ role, text })))
        .toEqual([{ role: "user", text: "Say hi" }, { role: "notice", text: "Stopped by a prompt hook: policy stop" }]);
    } else {
      expect(done.entries.some(({ text }) => text.startsWith("Stopped by a prompt hook"))).toBe(false);
    }
  });
}

// The content claude 2.1.334 sends for a hook that exits 2, on a CLI without prompt_submit_outcome.
test("a blocked prompt's content fallback shows neither the hook script's path nor the prompt again", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Secret");
  await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  query.emit({
    type: "system", subtype: "informational", level: "warning", prevent_continuation: true,
    content: "UserPromptSubmit operation blocked by hook:\n[/Users/someone/.claude/hooks/scan.sh]: secret found\n\n\nOriginal prompt: Secret",
  });
  query.result();
  const done = await expectNotSent(peer, request.commandId,
    `${NOT_SENT} Reason: UserPromptSubmit operation blocked by hook: secret found`);
  expect(done.entries.at(-1)?.text).not.toContain("scan.sh");
  expect(done.entries.at(-1)?.text).not.toContain("Original prompt");
});

// The cap counts characters, so an emoji at the cut is kept whole, not split into a lone surrogate.
test("a blocked prompt's reason is capped by characters and keeps an emoji at the cut whole", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Secret");
  await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  query.emit(blockedByHook(`${"x".repeat(298)}😀${"y".repeat(50)}`));
  query.result();
  await expectNotSent(peer, request.commandId, `${NOT_SENT} Reason: ${"x".repeat(298)}😀…`);
});

// On a CLI without lifecycle frames a result for a prompt it never started or echoed is not proof that a
// prompt hook stopped it, so it ends as unconfirmed ("Send unconfirmed"), not as "Not sent".
test("a result with no echo on a CLI without lifecycle frames ends the prompt as unconfirmed, not as not sent", async () => {
  const { peer, query, send } = await warmChat(false);
  const request = send("Quiet");
  await peer.command(request);
  await query.nextPrompt();
  query.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  const done = await view(peer, (frame) => frame.turn?.outcome !== undefined && frame.turn.outcome !== "running" &&
    frame.turn.id !== undefined);
  expect(done.entries.some(({ text }) => text.startsWith("Not sent"))).toBe(false);
});

// A warning before the echo of a prompt the model then answers is not a hook stop.
test("a turn with a warning before its echo that the model answers gets no prompt-hook notice", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Hello");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(request.commandId, "started"));
  query.emit({ type: "system", subtype: "informational", level: "warning", content: "Model fell back" });
  query.echo(prompt);
  query.final("reply", { type: "text", text: "Answer" });
  query.result();
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "Answer"));
  expect(done.entries.some(({ role }) => role === "notice")).toBe(false);
});

// An echoed turn with no reply (/compact on a resumed session) that also got an unrelated warning
// was not stopped by a prompt hook. Only a stopped_by_hook outcome earns that notice.
test("an echoed reply-less turn with an unrelated warning gets no prompt-hook notice", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("/compact");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(request.commandId, "started"));
  query.emit({ type: "system", subtype: "informational", level: "warning", content: "Model fell back" });
  query.echo(prompt);
  query.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ id }) => id === request.commandId));
  expect(done.entries.some(({ role }) => role === "notice")).toBe(false);
});

for (const state of ["completed", "cancelled"]) {
  test(`a warm prompt the CLI ${state} before starting or echoing it ends at once as unconfirmed`, async () => {
    const { peer, query, send } = await warmChat();
    const request = send("Dropped");
    await peer.command(request);
    await query.nextPrompt();
    query.emit(lifecycle(request.commandId, "queued"));
    query.emit(lifecycle(request.commandId, state));
    // No clock advance: neither the delivery deadline nor the turn limit ends it.
    expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
    const done = await view(peer, (frame) => frame.turn?.outcome === "failed");
    expect(done.entries.some(({ id }) => id === request.commandId)).toBe(false);
    expect(done.entries.at(-1)).toMatchObject({ role: "notice", text: NEVER_STARTED });
    expect(query.closed).toBe(false);
  });
}

// Before init, a prompt the CLI completes without starting releases the uninitialised CLI and its
// start-up timer, so that timer cannot end a later turn.
test("a cold prompt completed before init and before starting releases the CLI, and its boot timer spares the next turn", async () => {
  const { peer, send, target, ready } = await create();
  const request = send("Dropped");
  await peer.command(request);
  const query = await nextQuery();
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  query.emit(lifecycle(request.commandId, "completed"));
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  const ended = await view(peer, (frame) => frame.turn?.outcome === "failed" && frame.generation !== ready.generation);
  expect(ended.entries.at(-1)).toMatchObject({ role: "notice", text: NEVER_STARTED });
  expect(query.closed).toBe(true);
  clock.advance(100_000);
  const retry = { ...send("Again"), args: { effort: "default" as const, ...target, generation: ended.generation, text: "Again" } };
  expect(await peer.command(retry)).toMatchObject({ status: "accepted" });
  const next = await nextQuery(1);
  const prompt = (await next.nextPrompt())!;
  // The first push's 300 s start-up budget would end here; the retry's own budget has 100 s left.
  clock.advance(200_000);
  expect(next.closed).toBe(false);
  expect(await peer.command({ ...retry, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  next.emit(lifecycle(retry.commandId, "started"));
  next.init();
  next.echo(prompt);
  expect(await settle(peer, retry.commandId)).toMatchObject({ status: "applied" });
  next.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
});

test("a queued prompt the user stops keeps the stop path when the CLI then cancels it", async () => {
  const { peer, query, send, target, welcome } = await warmChat();
  const request = send("Stop me");
  const accepted = await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
  const stopped = peer.command({
    ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping");
  query.emit(lifecycle(request.commandId, "cancelled"));
  query.emit({
    type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming",
  } satisfies Pick<SDKResultError, "type" | "subtype" | "is_error" | "terminal_reason">);
  expect(await stopped).toMatchObject({ status: "applied" });
  const done = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
  expect(done.turn?.outcome).toBe("cancelled");
  expect(done.entries.some(({ text }) => text.startsWith("Claude acknowledged"))).toBe(false);
});

test("a completed after a normal result, or before the result of a started prompt, does not end or change a turn", async () => {
  const { peer, send } = await create();
  const first = send("First");
  await peer.command(first);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  // The real CLI's order: completed for a prompt arrives after its result.
  query.emit(lifecycle(first.commandId, "queued"));
  query.emit(lifecycle(first.commandId, "started"));
  query.init();
  query.echo(prompt);
  query.final("reply", { type: "text", text: "Answer" });
  query.result();
  query.emit(lifecycle(first.commandId, "completed"));
  expect(await settle(peer, first.commandId)).toMatchObject({ status: "applied" });
  const idle = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(idle.entries.map(({ text }) => text)).toEqual(["First", "Answer"]);
  const second = { ...send("Second"), args: { ...first.args, generation: idle.generation, text: "Second" } };
  await peer.command(second);
  const next = (await query.nextPrompt())!;
  query.emit(lifecycle(first.commandId, "completed"));
  query.emit(lifecycle(second.commandId, "started"));
  query.emit(lifecycle(second.commandId, "completed"));
  await drain();
  expect(await peer.command({ ...second, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.echo(next);
  query.final("reply-2", { type: "text", text: "Second answer" });
  query.result();
  expect(await settle(peer, second.commandId)).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "Second answer"));
});

// In the real CLI's order: the CLI ends a turn of its own (a background task reported back) while the
// user's prompt is queued behind it. That turn's result is not this prompt's, so it must not end it as not sent.
test("a queued warm prompt is not ended by the result of the CLI's own turn and shows its own reply live", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Say the word: banana");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  // The prompt has already left the app when the CLI's wake frames arrive.
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  query.init();
  query.partial({ type: "message_start" });
  query.final("own", { type: "text", text: "finished." });
  query.partial({ type: "message_stop" });
  query.emit(lifecycle(request.commandId, "queued"));
  query.result();
  await drain();
  clock.advance(60_000);
  // The wake is shown and the prompt is still pending in the same CLI.
  expect(query.closed).toBe(false);
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  const waiting = await view(peer, (frame) => frame.turn?.outcome === "running" &&
    frame.entries.some(({ id, streaming }) => id === request.commandId && streaming) && frame.entries.some(({ text }) => text === "finished."));
  expect(waiting.entries.some(({ text }) => text === "finished.")).toBe(true);
  query.emit(lifecycle(request.commandId, "started"));
  query.init();
  query.echo(prompt);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  query.partial({ type: "message_start" });
  query.final("banana", { type: "text", text: "banana" });
  await view(peer, (frame) => frame.turn?.outcome === "running" && frame.entries.some(({ text }) => text === "banana"));
  query.result();
  query.emit(lifecycle(request.commandId, "completed"));
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "banana"));
  expect(done.entries.map(({ role, text }) => ({ role, text })).slice(-2))
    .toEqual([{ role: "user", text: "Say the word: banana" }, { role: "assistant", text: "banana" }]);
  expect(done.entries.filter(({ role }) => role === "notice")).toHaveLength(1);
});

// While the own turn runs, the queued prompt is bounded by the ten-minute turn idle limit, not by 15 s.
test("a queued warm prompt that the CLI never starts after its own turn ends at the ten-minute idle limit", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Queued");
  await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  query.result();
  await drain();
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  clock.advance(1);
  expect(query.closed).toBe(true);
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).entries.at(-1)?.text)
    .toBe("Claude chat stopped after ten minutes without a response. Send a message to retry.");
});

// In the real CLI's order: the user sends as the CLI's own turn starts. Its stream and reply arrive
// while the prompt is queued; they are not the prompt's reply and do not confirm it.
test("the CLI's own turn's stream and reply neither confirm a queued prompt nor show as its reply", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Say the word: banana");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.emit(lifecycle(request.commandId, "queued"));
  query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "finished" } });
  query.final("own", { type: "text", text: "finished" });
  query.result();
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  const waiting = await view(peer, (frame) => frame.turn?.outcome === "running" &&
    frame.entries.some(({ id, streaming }) => id === request.commandId && streaming));
  expect(waiting.entries.some(({ text }) => text.includes("finished"))).toBe(false);
  query.emit(lifecycle(request.commandId, "started"));
  query.init();
  query.echo(prompt);
  query.final("banana", { type: "text", text: "banana" });
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.turn?.outcome === "running" && frame.entries.some(({ text }) => text === "banana"));
  query.result();
  query.emit(lifecycle(request.commandId, "completed"));
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "banana"));
  expect(done.entries.some(({ text }) => text.includes("finished"))).toBe(false);
});

test("a silent turn fails after ten minutes and releases its chat and slot", async () => {
  const { peer, send, target, ready } = await create();
  const request = send();
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
  const stopped = await view(peer, (frame) => frame.generation !== ready.generation && frame.turn?.outcome === "failed");
  expect(stopped.entries.at(-1)?.text).toBe("Claude chat stopped after ten minutes without a response. Send a message to retry.");
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  fake.save(query.options.sessionId!, root, []);
  const retry = send("Try again");
  expect(await peer.command({ ...retry, args: { ...target, generation: stopped.generation, text: "Try again", effort: "default" as const } }))
    .toMatchObject({ status: "accepted" });
  expect(await nextQuery(1)).toBeDefined();
});

test("turn activity renews the no-output deadline", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  await view(peer, (frame) => frame.auth?.label === "Test plan");
  clock.advance(599_999);
  query.final("late", { type: "text", text: "Still working" });
  await view(peer, (frame) => frame.entries.some((entry) => entry.text === "Still working"));
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
});

for (const [activity, frame] of [
  ["subagent frames", {
    type: "assistant", parent_tool_use_id: "task", parent_agent_id: "worker",
    message: { id: "worker-reply", content: [{ type: "text", text: "Still working" }] },
  }],
  ["tool results", {
    type: "user", parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "task", content: "Done" }] },
  }],
] as const) {
  test(`${activity} keep an active turn open beyond ten minutes`, async () => {
    const { peer, send } = await create();
    await peer.command(send());
    const query = await nextQuery();
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    await view(peer, (frame) => frame.auth?.label === "Test plan");
    for (let minute = 1; minute <= 11; minute++) {
      clock.advance(60_000);
      expect(query.closed).toBe(false);
      query.emit({ ...frame, uuid: crypto.randomUUID() });
      // Drain the fake stream without advancing the test clock.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    query.result();
    const completed = await view(peer, (frame) => frame.turn?.outcome === "completed");
    expect(completed.entries).toEqual([expect.objectContaining({ role: "user", text: "Hello", streaming: false })]);
  });
}

test("a bad child marker blocks protocol sends while shells and terminals still start", async () => {
  const { target } = await create();
  await launch.stop();
  const marker = `protocol-child-${target.agentId}.json`;
  await writeFile(join(dir, marker), "{", { mode: 0o600 });

  for (let restart = 0; restart < 2; restart++) {
    await start();
    const { peer, welcome } = await connect();
    const room = await watch(peer, target);
    expect(room).toMatchObject({
      state: "error",
      message: "Claude chat sends are disabled because a previous chat process could not be verified.",
    });
    const send = command("chat.send", { effort: "default", ...target, generation: room.generation, text: "Blocked" });
    expect(await peer.command({ ...send, serverLaunchId: welcome.serverLaunchId }))
      .toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(fake.queries).toHaveLength(0);
    const shell = await peer.command(command("session.open", { projectRoot: root }));
    expect(shell.status).toBe("applied");
    const terminal = command("terminal.open", { sessionId: shell.result!.sessionId!, grid: { cols: 80, rows: 24 } });
    expect(await peer.command(terminal)).toMatchObject({ status: "accepted" });
    expect(await settle(peer, terminal.commandId)).toMatchObject({ status: "applied" });
    const files = await readdir(dir);
    expect(files).not.toContain(marker);
    expect(files.filter((name) => name.startsWith(marker + ".quarantined-"))).toHaveLength(1);
    await launch.stop();
  }
});

test("an unavailable SDK hides the profile and explains why an existing chat cannot open", async () => {
  const { target } = await create();
  fake.sdkAvailable = false;
  await launch.stop();
  await start();
  const { peer, welcome } = await connect();
  expect(welcome.chatProfiles).toEqual([]);
  expect(await watch(peer, target)).toMatchObject({ state: "error", message: "Claude chat unavailable." });
  expect(await peer.command(command("session.open", { projectRoot: root, profile: "conversation" })))
    .toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(await peer.command(command("session.open", { projectRoot: root }))).toMatchObject({ status: "applied" });
  expect(fake.queries).toHaveLength(0);
});

test("closing a session releases its idle query immediately", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(query.closed).toBe(false);
  expect(await peer.command(command("session.close", { sessionId: target.sessionId }))).toMatchObject({ status: "applied" });
  expect(query.closed).toBe(true);
});

test("twelve working chats refuse the next send before submission and a manual retry can use a free place", async () => {
  const [first] = await fillChatSlots({ working: 12 });
  const waiting = await create();
  const refused = waiting.send();
  expect(await waiting.peer.command(refused)).toMatchObject({ status: "rejected", code: "CAPACITY",
    detail: "12 chats are working or waiting for you. Try again when one is done." });
  expect((await watch(waiting.peer, waiting.target)).turn).toBeUndefined();
  const fresh = await create();
  expect(await fresh.peer.command(freshAction(fresh.welcome, fresh.ready))).toMatchObject({ status: "applied" });
  const armed = await view(fresh.peer, (frame) => !!frame.freshIntentId);
  expect(await fresh.peer.command(freshSend(fresh.welcome, armed, "Try with a fresh context")))
    .toMatchObject({ status: "rejected", code: "CAPACITY" });
  expect((await watch(fresh.peer, fresh.target)).freshIntentId).toBe(armed.freshIntentId);
  expect(fake.queries).toHaveLength(12);
  const idle = fake.queries[0]!;
  idle.result();
  await view(first!.peer, (frame) => frame.turn?.outcome === "completed");
  expect(await waiting.peer.command(waiting.send("Try again"))).toMatchObject({ status: "accepted" });
  expect((await (await nextQuery(12)).nextPrompt())?.message.content).toBe("Try again");
  expect(fake.queries.every((query) => !query.closed)).toBe(true);
});

test("a fresh context refused on a cold retry keeps the old turn archived", async () => {
  fake.onProbe = (query) => probeCatalog(query, "ready");
  await fillChatSlots({ unconfirmed: 5, working: 10 });
  const chat = await create();
  await chat.peer.command(chat.send("First turn"));
  const original = await nextQuery(15);
  original.init();
  original.echo((await original.nextPrompt())!);
  original.result();
  const done = await view(chat.peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(original.options.sessionId!, root, []);
  expect(await chat.peer.command(freshAction(chat.welcome, done))).toMatchObject({ status: "applied" });
  const armed = await view(chat.peer, (frame) => !!frame.freshIntentId);
  const send = freshSend(chat.welcome, armed, "New context");
  expect(await chat.peer.command(send)).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(16);
  await fresh.nextPrompt();

  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const readRealpath = fs.realpath;
  const verify = spyOn(fs, "realpath").mockImplementation(async (...args) => {
    if (args[0] === root) {
      verify.mockRestore();
      checking.resolve();
      await release.promise;
    }
    return Reflect.apply(readRealpath, fs, args);
  });
  try {
    fresh.options.stderr?.(`Error: Session ID ${fresh.options.sessionId} is already in use.`);
    fresh.exit();
    await checking.promise;
    const other = await create();
    await other.peer.command(other.send("Claim the process"));
    expect((await (await nextQuery(17)).nextPrompt())?.message.content).toBe("Claim the process");
    release.resolve();
    expect(await settle(chat.peer, send.commandId)).toMatchObject({ status: "rejected", code: "CAPACITY" });
    expect((await watch(chat.peer, chat.target)).turn).toBeUndefined();
    expect(savedBinding(chat.target.agentId)).toMatchObject({ native_id: fresh.options.sessionId, command_id: null, outcome: null });
    using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
    expect(db.query("SELECT turn_id, outcome FROM protocol_chat_segments WHERE native_id = ?").get(original.options.sessionId!))
      .toEqual({ turn_id: done.turn!.id, outcome: "completed" });
  } finally {
    verify.mockRestore();
    release.resolve();
  }
}, 10_000);

test("provider wakes can use all sixteen live children and the next prompt is refused", async () => {
  const rooms = await fillChatSlots({ background: 4, working: 12 });
  for (const { peer, query } of rooms.slice(0, 4)) {
    query.init();
    query.final(`wake-${query.options.sessionId}`, { type: "text", text: "Background result" });
    await view(peer, (frame) => frame.turn?.outcome === "running" && frame.status.value === "working");
  }
  const waiting = await create();
  const request = waiting.send();
  expect(await waiting.peer.command(request)).toMatchObject({ status: "rejected", code: "CAPACITY",
    detail: "16 chats are working or waiting for you. Try again when one is done." });
  expect(fake.queries.filter(({ closed }) => !closed)).toHaveLength(16);
});

test("a queued message refused at capacity pauses with the reason and can be resumed once", async () => {
  const [background, other, ...rooms] = await fillChatSlots({ background: 1, working: 12 });
  const owner = rooms.at(-1)!;
  const { peer, target, welcome, ready, query } = owner;
  const request = command("chat.queue", { ...target, generation: ready.generation, text: "Keep this queued", effort: "default", approvals: true });
  expect(await peer.command({ ...request, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  background!.query.init();
  background!.query.final("queue-capacity-wake", { type: "text", text: "Background result" });
  await view(background!.peer, (frame) => frame.turn?.outcome === "running");

  query.result();
  const refused = await view(peer, (frame) => !!frame.queue?.paused);
  expect(refused.queue?.items).toEqual([{ id: expect.any(String), preview: "Keep this queued" }]);
  const words = "12 chats are working or waiting for you. Try again when one is done.";
  expect(refused.entries).toContainEqual(expect.objectContaining({ role: "notice", text: words }));
  const retry = () => peer.command({ ...command("chat.queue_resume", { ...target, itemId: refused.queue!.items[0]!.id, effort: "default" }),
    serverLaunchId: welcome.serverLaunchId });
  expect(await retry()).toMatchObject({ status: "rejected", code: "CAPACITY", detail: words });
  const stillPaused = await watch(peer, target);
  expect(stillPaused.queue).toEqual(refused.queue);
  expect(stillPaused.entries.filter(({ text }) => text === words)).toHaveLength(1);

  other!.query.result();
  await view(other!.peer, (frame) => frame.turn?.outcome === "completed");
  expect(await retry()).toMatchObject({ status: "applied" });
  const prompt = (await query.nextPrompt())!;
  expect(prompt.message.content).toBe("Keep this queued");
  query.echo(prompt);
  query.result();
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && !frame.queue);
  expect(done.entries.filter(({ role, text }) => role === "user" && text === "Keep this queued")).toHaveLength(1);
}, 10_000);

test("rejects a concurrent send while the prior turn owns the chat", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  expect(await peer.command(send("Concurrent"))).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
});

test("rejects a send from a stale generation", async () => {
  const { peer, send } = await create();
  const request = send();
  expect(await peer.command({ ...request, args: { ...request.args, generation: crypto.randomUUID() } }))
    .toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(fake.queries).toHaveLength(0);
});

test("rejects a chat send for a different launch", async () => {
  const { peer, send } = await create();
  expect(await peer.command({ ...send(), serverLaunchId: crypto.randomUUID() }))
    .toMatchObject({ status: "rejected", code: "WRONG_LAUNCH" });
  expect(fake.queries).toHaveLength(0);
});

test("holds the latest live view within the 48 KiB byte budget", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  await query.nextPrompt();
  query.init();
  for (let index = 0; index < 9; index++) {
    query.final(`block-${index}`, { type: "text", text: "x".repeat(7000) });
  }
  query.result();
  const current = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(current.truncated).toBe(true);
  expect(current.entries.map((entry) => entry.id)).toEqual(Array.from({ length: 6 }, (_, index) => `block-${index + 3}:0`));
  expect(Buffer.byteLength(JSON.stringify(current.entries))).toBeLessThan(48 * 1024);
});

test("drops an interruption notice when the view budget removes its prompt", async () => {
  const { peer, send, target } = await create();
  const request = send("p".repeat(8000));
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  const sessionId = query.options.sessionId!;
  const history = { session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null };
  const replies = Array.from({ length: 6 }, (_, index) => ({
    ...history, type: "assistant" as const, uuid: crypto.randomUUID(),
    message: { id: `saved-block-${index}`, content: [{ type: "text", text: "x".repeat(7500) }] },
  }));
  fake.save(sessionId, root, [{ ...history, type: "user", uuid: request.commandId, message: prompt.message }, ...replies]);

  await launch.stop();
  await start();
  const recovered = await watch((await connect()).peer, target);
  expect(recovered.turn?.outcome).toBe("cancelled");
  expect(recovered.truncated).toBe(true);
  expect(recovered.entries.map((entry) => entry.id)).toEqual(replies.map(({ message }) => `${message.id}:0`));
});

test("keeps at most the latest 100 live entries", () => {
  const timeline = new Timeline(Date.now);
  for (let index = 0; index < 105; index++) timeline.user(`message-${index}`, `Text ${index}`);
  expect(timeline.truncated).toBe(true);
  expect(timeline.rows.map((entry) => entry.id)).toEqual(Array.from({ length: 100 }, (_, index) => `message-${index + 5}`));
});

test("uses the same entry IDs for live split finals and saved history", async () => {
  const { peer, send, target } = await create();
  const request = send();
  await peer.command(request);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  const id = query.options.sessionId!;
  query.init();
  query.echo(prompt);
  const content = [{ type: "text", text: "First block" }, { type: "text", text: "Second block" }];
  for (const block of content) query.final("split-final", block);
  query.result();
  const live = await view(peer, (frame) => frame.turn?.outcome === "completed");
  fake.save(id, root, [
    { type: "user", uuid: request.commandId, session_id: id, parent_tool_use_id: null, parent_agent_id: null, message: prompt.message },
    { type: "assistant", uuid: crypto.randomUUID(), session_id: id, parent_tool_use_id: null, parent_agent_id: null,
      message: { id: "split-final", content } },
  ]);
  await launch.stop();
  await start();
  const restored = await watch((await connect()).peer, target);
  const entryIds = [request.commandId, "split-final:0", "split-final:1"];
  expect(restored.entries.map((entry) => entry.id)).toEqual(entryIds);
  expect(live.entries.map((entry) => entry.id)).toEqual(entryIds);
});

test("matches split final frames to the unfinished block with the corresponding text prefix", () => {
  const timeline = new Timeline(Date.now);
  const turn = "turn";
  timeline.partial({ event: { type: "message_start", message: { id: "model" } } }, turn);
  for (const [index, text] of [[0, "First"], [2, "Second"]] as const) {
    timeline.partial({ event: { type: "content_block_start", index, content_block: { type: "text", text } } }, turn);
  }
  timeline.final({ id: "model", content: [{ type: "text", text: "Second complete" }] }, undefined, turn);
  timeline.final({ id: "model", content: [{ type: "text", text: "First complete" }] }, undefined, turn);
  expect(timeline.rows.map(({ id, text }) => [id, text])).toEqual([
    ["model:0", "First complete"], ["model:2", "Second complete"],
  ]);
});


// ---- Frame orders recorded from a real CLI (claude 2.1.334) ----

// The CLI's own turn's deltas were already in flight when the prompt was pushed, so they
// arrive after the push and before queued.
test("own-turn deltas that arrive after the push and before queued do not confirm the prompt", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Say the word: banana");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "1\n2\n3\n" } });
  query.emit(lifecycle(request.commandId, "queued"));
  query.final("own", { type: "text", text: "1\n2\n3\n4" });
  query.result();
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  const waiting = await view(peer, (frame) => frame.turn?.outcome === "running" &&
    frame.entries.some(({ id, streaming }) => id === request.commandId && streaming));
  expect(waiting.entries.some(({ text }) => text.includes("1\n2"))).toBe(false);
  query.emit(lifecycle(request.commandId, "started"));
  query.init();
  query.echo(prompt);
  query.final("banana", { type: "text", text: "banana" });
  query.result();
  query.emit(lifecycle(request.commandId, "completed"));
  const done = await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "banana"));
  expect(done.entries.some(({ text }) => text.includes("1\n2"))).toBe(false);
});

// The own turn's result arrives after the push and before queued.
test("an own-turn result that arrives after the push and before queued does not end the prompt", async () => {
  const { peer, query, send } = await warmChat();
  const request = send("Say the word: banana");
  await peer.command(request);
  const prompt = (await query.nextPrompt())!;
  query.result();
  query.emit(lifecycle(request.commandId, "queued"));
  await drain();
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.emit(lifecycle(request.commandId, "started"));
  query.init();
  query.echo(prompt);
  query.final("banana", { type: "text", text: "banana" });
  query.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "banana"));
});

test.each(["question", "approval"] as const)("a queued prompt survives the CLI's own %s", async (kind) => {
  const { peer, query, send, target, welcome } = await warmChat();
  const draft = send("Say the word: banana");
  const request = { ...draft, args: { ...draft.args, approvals: true as const } };
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const prompt = (await query.nextPrompt())!;
  query.emit(lifecycle(request.commandId, "queued"));
  // The callback runs in this stack while the queued lifecycle frame is still in the SDK message loop.
  if (kind === "question") {
    const reply = query.ask([{ question: "Which?", header: "Pick", multiSelect: false,
      options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
    const asked = await view(peer, (frame) => !!frame.requests?.length);
    const { id, revision } = asked.requests![0]!;
    const decline = command("question.answer", { ...target, generation: asked.generation,
      requestId: id, revision, reply: { kind: "decline" } });
    expect(await peer.command({ ...decline, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
    expect(await reply).toMatchObject({ behavior: "deny" });
  } else {
    const input = { command: "printf banana" };
    const toolUseID = "tool_cli_own_approval";
    query.final("own-approval", { type: "tool_use", id: toolUseID, name: "Bash", input });
    const reply = query.options.canUseTool!("Bash", input, {
      signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
    });
    const asked = await view(peer, (frame) => !!frame.approvals?.length);
    const { id, revision } = asked.approvals![0]!;
    const deny = command("approval.decide", { ...target, generation: asked.generation, requestId: id, revision, decision: "deny" });
    expect(await peer.command({ ...deny, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
    expect(await reply).toMatchObject({ behavior: "deny" });
  }
  query.result();
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, model: "after-cli-result" });
  await view(peer, (frame) => frame.model?.configured === "after-cli-result");
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
  query.emit(lifecycle(request.commandId, "started"));
  query.echo(prompt);
  query.final("banana", { type: "text", text: "banana" });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "banana"));
  expect(await peer.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({ status: "applied" });
});

// Stop on a queued prompt. The real CLI never cancels it: it aborts its own turn
// (assistant, synthetic "[Request interrupted by user]", result aborted_streaming) and starts the prompt 1 ms later.
test("a Stop on a queued prompt closes the CLI instead of interrupting, so the prompt cannot run", async () => {
  const { peer, query, send, target, welcome } = await warmChat();
  const request = send("Say the word: banana");
  const accepted = await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
  const stopped = peer.command({
    ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping" || (frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running"));
  // What the real CLI sends next if it is interrupted rather than closed.
  query.final("own", { type: "text", text: "1\n2\n3\n4" });
  query.emit({ type: "user", parent_tool_use_id: null, isSynthetic: false, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
  query.emit(lifecycle(request.commandId, "started"));
  await stopped;
  expect(query.interrupts).toBe(0);
  expect(query.closed).toBe(true);
  const done = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
  expect(done.turn?.outcome).toBe("cancelled");
  expect(done.entries.some(({ text }) => text.includes("1\n2"))).toBe(false);
  expect((await settle(peer, request.commandId)).status).not.toBe("applied");
});

// The same with a user Stop hook running; the own result is success / stop_hook_prevented.
test("a Stop on a queued prompt during the own turn's Stop hook ends the turn cancelled", async () => {
  const { peer, query, send, target, welcome } = await warmChat();
  const request = send("Say the word: banana");
  const accepted = await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
  const stopped = peer.command({
    ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping" || (frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running"));
  query.emit({ type: "user", parent_tool_use_id: null, isSynthetic: false, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  query.emit({ type: "result", subtype: "success", is_error: false, terminal_reason: "stop_hook_prevented" });
  query.emit(lifecycle(request.commandId, "started"));
  await stopped;
  const done = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
  expect(done.turn?.outcome).toBe("cancelled");
});

// The Stop on a queued prompt closes the CLI at once, without waiting for any frame, never shows the
// prompt as applied or answered, and the next send starts a fresh CLI that works.
test("a Stop on a queued prompt releases the CLI at once and the next send starts a fresh CLI", async () => {
  const { peer, query, send, target, welcome } = await warmChat();
  const request = send("Say the word: banana");
  const accepted = await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "queued"));
  const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
  fake.save(query.options.sessionId!, root, []);
  const stopped = await peer.command({
    ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  expect(stopped.status).not.toBe("rejected");
  expect(query.closed).toBe(true);
  expect(query.interrupts).toBe(0);
  const cold = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
  expect(cold.turn?.outcome).toBe("cancelled");
  expect(cold.entries.some(({ role, turnId }) => role === "assistant" && turnId === accepted.result!.turnId)).toBe(false);
  expect((await settle(peer, request.commandId)).status).not.toBe("applied");
  const next = { ...send("Continue"), args: { effort: "default" as const, ...target, generation: cold.generation, text: "Continue" } };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(1);
  expect(fresh.options.resume).toBe(query.options.sessionId);
  const prompt = (await fresh.nextPrompt())!;
  expect(prompt.message.content).toBe("Continue");
  fresh.emit(lifecycle(next.commandId, "started"));
  fresh.init();
  fresh.echo(prompt);
  fresh.final("answer", { type: "text", text: "Continued" });
  fresh.result();
  expect(await settle(peer, next.commandId)).toMatchObject({ status: "applied" });
  await view(peer, (frame) => frame.turn?.outcome === "completed" && frame.entries.some(({ text }) => text === "Continued"));
});

// A Stop during a slow prompt hook. The prompt is started but not echoed, and the Stop's result carries
// no echo. That is a cancel, not "Not sent", and the CLI is released so a late interrupt cannot reach the next turn.
test("a Stop on a started prompt that is not yet echoed ends cancelled and releases the CLI, not as not sent", async () => {
  const { peer, query, send, target, welcome } = await warmChat();
  const request = send("Slow hook");
  const accepted = await peer.command(request);
  await query.nextPrompt();
  query.emit(lifecycle(request.commandId, "started"));
  const running = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.interrupt === "available");
  const stopped = peer.command({
    ...command("chat.interrupt", { ...target, generation: running.generation, turnId: accepted.result!.turnId! }),
    serverLaunchId: welcome.serverLaunchId,
  });
  await view(peer, (frame) => frame.interrupt === "stopping");
  expect(query.interrupts).toBe(1);
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
  await stopped;
  const done = await view(peer, (frame) => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome !== "running");
  expect(done.turn?.outcome).toBe("cancelled");
  expect(done.entries.some(({ text }) => text.startsWith("Not sent"))).toBe(false);
  expect(query.closed).toBe(true);
  expect((await settle(peer, request.commandId)).status).not.toBe("rejected");
});

test("new Claude folders share one private user command probe before any message", async () => {
  shortCatalog();
  const probe = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = probe.resolve;
  const first = await create();
  const second = await connect();
  const workspace = await openCatalogWorkspace(second.peer, second.welcome.chatProfiles![0]!.id);
  const secondView = await watch(second.peer, workspace.target);
  const user = await Promise.race([probe.promise, Bun.sleep(800).then(() => undefined)]);
  expect(user).toBeDefined();
  expect(user!.options).toMatchObject({
    persistSession: false, settingSources: ["user"], tools: [], allowedTools: [],
    settings: { disableAllHooks: true },
  });
  expect(user!.options.cwd).not.toBe(root);
  expect(user!.options.cwd).not.toBe(workspace.cwd);
  expect((await fs.stat(user!.options.cwd!)).mode & 0o777).toBe(0o700);
  expect(await readdir(user!.options.cwd!)).toEqual([]);
  user!.emit({ type: "system", subtype: "init", cwd: user!.options.cwd, slash_commands: ["plugin:user-command"] });
  for (const [peer, watchId] of [[first.peer, first.ready.watchId], [second.peer, secondView.watchId]] as const) {
    const catalog = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.commands" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.commands" && frame.watchId === watchId && frame.rows.some(({ name }) => name === "plugin:user-command"));
    expect(catalog).toBeDefined();
  }
  expect(await user!.nextPrompt()).toBeUndefined();
  expect(fake.queries).toHaveLength(0);
  expect(fake.userProbes).toHaveLength(1);
  expect(existsSync(join(dir, "claude-commands.json"))).toBe(false);

  const nextProbe = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = nextProbe.resolve;
  first.peer.send({ type: "chat.commands.request", watchId: first.ready.watchId, refresh: true });
  const refreshed = await nextProbe.promise;
  refreshed.emit({ type: "system", subtype: "init", cwd: refreshed.options.cwd, slash_commands: ["plugin:updated"] });
  await first.peer.find((frame): frame is Extract<ServerMessage, { type: "chat.commands" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.commands" && frame.watchId === first.ready.watchId && frame.rows.some(({ name }) => name === "plugin:updated"));
  expect(fake.userProbes).toHaveLength(2);
  expect(existsSync(join(dir, "claude-commands.json"))).toBe(false);
});

test.each(["late answer", "deadline", "failure"] as const)("the short Claude catalog stays provisional until the user probe's %s", async (outcome) => {
  const startedUser = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = startedUser.resolve;
  const { peer, ready } = await create();
  await commandCatalog(peer, ready.watchId, "loading");
  let publishedReady = false;
  const firstReady = commandCatalog(peer, ready.watchId, "ready").then((catalog) => {
    publishedReady = true;
    return catalog;
  });

  const short = await fake.probe(0);
  probeCatalog(short, "builtin");
  const user = await Promise.race([
    startedUser.promise, Bun.sleep(2_000).then(() => { throw new Error("User catalog probe did not start"); }),
  ]);
  expect(short.closed).toBe(true);
  // Give the connection pump time to publish anything available while the user probe is running.
  await Bun.sleep(200);
  expect(publishedReady).toBe(false);

  if (outcome === "late answer") {
    probeCatalog(user, "plugin:review");
    expect(await firstReady).toMatchObject({ state: "ready", source: "user", rows: [{ name: "plugin:review" }] });
  } else {
    if (outcome === "deadline") clock.advance(25_000);
    else user.error();
    const fallback = await firstReady;
    expect(user.closed).toBe(true);
    expect(fallback).toMatchObject({ state: "ready", rows: [{ name: "builtin" }] });
    expect(fallback.source).toBeUndefined();
  }
  expect(existsSync(user.options.cwd!)).toBe(false);
});

test("a Claude user catalog retry goes back to loading until it settles", async () => {
  shortCatalog();
  const first = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = first.resolve;
  const { peer, ready } = await create();
  await commandCatalog(peer, ready.watchId, "loading");
  (await first.promise).error();
  const fallback = { state: "ready", rows: [{ name: "builtin" }] };
  expect(await commandCatalog(peer, ready.watchId, "ready")).toMatchObject(fallback);

  clock.advance(2_000);
  const retry = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = retry.resolve;
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  const running = await retry.promise;
  expect(await commandCatalog(peer, ready.watchId, "loading")).toMatchObject({ rows: [] });
  running.error();
  const catalog = await commandCatalog(peer, ready.watchId, "ready");
  expect(catalog).toMatchObject(fallback);
  expect(catalog.source).toBeUndefined();
});

test("stopping Lanehouse removes the private folder of an active Claude user catalog probe", async () => {
  shortCatalog();
  const started = Promise.withResolvers<FakeQuery>();
  fake.onUserProbe = started.resolve;
  await create();
  const user = await Promise.race([
    started.promise, Bun.sleep(2_000).then(() => { throw new Error("User catalog probe did not start"); }),
  ]);
  const folder = user.options.cwd!;
  expect(existsSync(folder)).toBe(true);
  await launch.stop();
  expect(user.closed).toBe(true);
  expect(existsSync(folder)).toBe(false);
});

test("a saved Claude list suppresses the user probe", async () => {
  await launch.stop();
  await writeFile(join(dir, "claude-commands.json"), JSON.stringify([[root, [{ name: "saved-command" }], false]]), { mode: 0o600 });
  fake = new FakeClaude();
  shortCatalog();
  await start();
  const { peer, ready } = await create();
  expect(await commandCatalog(peer, ready.watchId, "ready")).toMatchObject({ source: "saved", rows: [{ name: "saved-command" }] });
  await fake.probe(0);
  expect(fake.userProbes).toHaveLength(0);
});

test("shares one nonpersisting catalog probe and prefers verified live replacements", async () => {
  const { peer, target, ready, send } = await create();
  const cold = await fake.probe(0);
  const other = await create();
  expect(fake.probes).toHaveLength(1);
  expect(cold.options).toMatchObject({
    cwd: root, persistSession: false, tools: [], allowedTools: [], mcpServers: {},
    settings: { disableAllHooks: true, autoMemoryEnabled: false },
  });
  expect(cold.options.sessionId).toBeUndefined();
  cold.emit({ type: "system", subtype: "init", cwd: root, slash_commands: ["kit:auto-research", "resume"] });
  const catalog = await commandCatalog(peer, ready.watchId, "ready");
  expect(catalog.rows).toEqual([{ name: "kit:auto-research" }]);
  expect((await commandCatalog(other.peer, other.ready.watchId, "ready")).rows).toEqual(catalog.rows);
  expect(cold.closed).toBe(true);
  expect(await cold.nextPrompt()).toBeUndefined();
  expect((await peer.command(send("/resume"))).code).toBe("CHAT_COMMAND_TERMINAL");
  expect((await peer.command(send("/clear"))).code).toBe("INVALID_COMMAND");

  await peer.command(send("/context"));
  const live = await nextQuery();
  await live.nextPrompt();
  live.emit({ type: "system", subtype: "commands_changed", commands: [{ name: "live-only" }] });
  live.emit({ type: "system", subtype: "init", cwd: root, slash_commands: ["fallback"] });
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "live-only" }]);
  expect((await peer.command(command("session.close", { sessionId: target.sessionId }))).status).toBe("rejected");
});

test("an unrelated Send leaves an in-flight catalog probe running when capacity is free", async () => {
  const { peer, ready } = await create();
  const probe = await fake.probe(0);
  const other = await connect();
  const workspace = await openCatalogWorkspace(other.peer, other.welcome.chatProfiles![0]!.id);
  const watched = await watch(other.peer, workspace.target);
  const request = command("chat.send", { effort: "default", ...workspace.target, generation: watched.generation, text: "Other workspace" });
  expect(await other.peer.command({ ...request, serverLaunchId: other.welcome.serverLaunchId }))
    .toMatchObject({ status: "accepted" });
  const live = await nextQuery();
  expect((await live.nextPrompt())?.message.content).toBe("Other workspace");
  expect(probe.closed).toBe(false);
  probeCatalog(probe, "original-probe");
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "original-probe" }]);
  expect(fake.probes).toHaveLength(1);
});

test("catalog deadlines release the speculative child and allow a replacement after backoff", async () => {
  const { peer, ready } = await create();
  const first = await fake.probe(0);
  const other = await create();
  clock.advance(25_000);
  expect((await commandCatalog(peer, ready.watchId, "failed")).rows).toEqual([]);
  expect(first.closed).toBe(true);
  clock.advance(2_000);
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  probeCatalog(await fake.probe(1), "recovered-after-deadline");
  expect((await commandCatalog(other.peer, other.ready.watchId, "ready")).rows).toEqual([{ name: "recovered-after-deadline" }]);
});

function commandCatalog(peer: WireClient, watchId: string, state: "loading" | "ready" | "failed") {
  return peer.find((frame): frame is Extract<ServerMessage, { type: "chat.commands" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.commands" && frame.watchId === watchId && frame.state === state);
}

test("catalog watches stay inside authenticated chat targets", async () => {
  const denied = new WireClient({ ...launch, token: "invalid" });
  try { await expect(denied.open()).rejects.toThrow(); }
  finally { denied.socket.close(); }
  expect(fake.probes).toHaveLength(0);

  const { peer, ready, target, welcome } = await create();
  const first = await fake.probe(0);
  first.emit({ type: "system", subtype: "init", cwd: root, slash_commands: ["workspace-one"] });
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "workspace-one" }]);
  const anotherRoot = await mkdtemp(join(dir, "other-"));
  const opened = await peer.command(command("session.open", { projectRoot: anotherRoot, profile: welcome.chatProfiles![0]!.id }));
  const another = { sessionId: opened.result!.sessionId!, agentId: opened.result!.agentId! };
  const mismatch = { ...target, sessionId: another.sessionId, watchId: crypto.randomUUID() };
  peer.send({ type: "chat.watch", ...mismatch });
  expect((await commandCatalog(peer, mismatch.watchId, "failed")).rows).toEqual([]);
  expect(fake.probes).toHaveLength(1);
  const startProbe = Promise.withResolvers<FakeQuery>();
  fake.onProbe = startProbe.resolve;
  const other = await watch(peer, another);
  const second = await startProbe.promise;
  expect(second.options.cwd).toBe(anotherRoot);
  second.emit({ type: "system", subtype: "init", cwd: anotherRoot, slash_commands: ["workspace-two"] });
  expect((await commandCatalog(peer, other.watchId, "ready")).rows).toEqual([{ name: "workspace-two" }]);

  allow = false;
  const probeCount = fake.probes.length;
  peer.send({ type: "chat.commands.request", watchId: other.watchId, refresh: true });
  expect((await commandCatalog(peer, other.watchId, "failed")).rows).toEqual([]);
  expect(fake.probes).toHaveLength(probeCount);
});

test("catalog pages bound 275 UTF-8 rows including envelopes and cap overflow", async () => {
  const { peer, ready } = await create();
  const input = Array.from({ length: 275 }, (_, index) => ({
    name: "plugin:command-" + index, description: "é".repeat(90) + "\nnever displayed", argumentHint: "界".repeat(40),
  }));
  (await fake.probe(0)).emit({ type: "system", subtype: "init", cwd: root, slash_commands: input });
  const first = await commandCatalog(peer, ready.watchId, "ready");
  expect(first.rows[0]).toEqual({ name: "plugin:command-0", description: "é".repeat(80), argumentHint: "界".repeat(32) });
  expect(first.last).toBe(false);
  let page = first;
  let count = 0;
  for (let index = 0; ; index++) {
    expect(page.page).toBe(index);
    expect(page.revision).toBe(first.revision);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(48 * 1024);
    count += page.rows.length;
    if (page.last) break;
    page = await commandCatalog(peer, ready.watchId, "ready");
  }
  expect(count).toBe(275);

  const started = Promise.withResolvers<FakeQuery>();
  fake.onProbe = started.resolve;
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  const next = await started.promise;
  next.emit({ type: "system", subtype: "init", cwd: root,
    slash_commands: Array.from({ length: 513 }, (_, index) => "plugin:extra-" + index) });
  const overflow = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.commands" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.commands" && frame.overflow);
  expect(overflow.rows).toHaveLength(512);
  expect(overflow.last).toBe(true);
});

test("a cached catalog is withheld if its canonical workspace path changed", async () => {
  const { peer, target, ready } = await create();
  const probe = await fake.probe(0);
  probe.emit({ type: "system", subtype: "init", cwd: root, slash_commands: ["private-workspace-command"] });
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "private-workspace-command" }]);
  const moved = join(dir, "moved-workspace");
  await rename(root, moved);
  await symlink(moved, root);
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...target, watchId });
  const result = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.commands" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.commands" && frame.watchId === watchId && frame.state !== "loading");
  expect(result.state).toBe("failed");
  expect(result.rows).toEqual([]);
  expect(fake.probes).toHaveLength(1);
});

async function openCatalogWorkspace(peer: WireClient, profile: string) {
  const cwd = await mkdtemp(join(dir, "catalog-"));
  const opened = await peer.command(command("session.open", { projectRoot: cwd, profile }));
  expect(opened.status).toBe("applied");
  return { cwd, target: { sessionId: opened.result!.sessionId!, agentId: opened.result!.agentId! } };
}

function probeCatalog(query: FakeQuery, name: string) {
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: [name] });
}

test("a cold catalog can finish 20 seconds after the probe starts", async () => {
  const { peer, ready } = await create();
  const probe = await fake.probe(0);
  clock.advance(20_000);
  await drain();
  expect(probe.closed).toBe(false);
  probeCatalog(probe, "slow-command");
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "slow-command" }]);
});

test("after a deadline a new watch retries, and opening the menu retries after backoff", async () => {
  const { peer, target, ready } = await create();
  await fake.probe(0);
  clock.advance(25_000);
  await commandCatalog(peer, ready.watchId, "failed");

  const early = await watch(peer, target);
  await commandCatalog(peer, early.watchId, "loading");
  await commandCatalog(peer, early.watchId, "failed");
  expect(fake.probes).toHaveLength(1);

  clock.advance(2_000);
  await fake.probe(1);
  await commandCatalog(peer, early.watchId, "loading");
  clock.advance(25_000);
  await commandCatalog(peer, early.watchId, "failed");

  clock.advance(2_000);
  peer.send({ type: "chat.commands.request", watchId: early.watchId });
  peer.send({ type: "ping" });
  await peer.take("pong");
  expect(fake.probes).toHaveLength(2);

  clock.advance(2_000);
  probeCatalog(await fake.probe(2), "recovered");
  expect((await commandCatalog(peer, early.watchId, "ready")).rows).toEqual([{ name: "recovered" }]);
});

test("one catalog probe at a time keeps workspaces separate and deduplicates a shared watch", async () => {
  const first = await create();
  const probe = await fake.probe(0);
  const { peer, welcome } = await connect();
  const another = await openCatalogWorkspace(peer, welcome.chatProfiles![0]!.id);
  const other = await watch(peer, another.target);
  await commandCatalog(peer, other.watchId, "loading");
  const shared = await connect();
  const sharedWatch = await watch(shared.peer, another.target);
  await queueCatalog(shared.peer, sharedWatch.watchId);
  expect(probe.closed).toBe(false);
  expect(fake.probes).toHaveLength(1);
  probeCatalog(probe, "first-project");
  expect((await commandCatalog(first.peer, first.ready.watchId, "ready")).rows).toEqual([{ name: "first-project" }]);
  const second = await fake.probe(1);
  expect(second.options.cwd).toBe(another.cwd);
  probeCatalog(second, "second-project");
  expect((await commandCatalog(peer, other.watchId, "ready")).rows).toEqual([{ name: "second-project" }]);
  expect((await commandCatalog(shared.peer, sharedWatch.watchId, "ready")).rows).toEqual([{ name: "second-project" }]);
  expect(fake.probes).toHaveLength(2);
});

test("switching A to B to C drops B and prioritizes C over older queued watches", async () => {
  const { peer, welcome, target } = await create();
  const probe = await fake.probe(0);
  const profile = welcome.chatProfiles![0]!.id;
  const older = await connect();
  const kept = await openCatalogWorkspace(older.peer, profile);
  const b = await openCatalogWorkspace(peer, profile);
  const c = await openCatalogWorkspace(peer, profile);
  const keptView = await watch(older.peer, kept.target);
  await queueCatalog(older.peer, keptView.watchId);
  const bView = await watch(peer, b.target);
  await queueCatalog(peer, bView.watchId);
  const cView = await watch(peer, c.target);
  await queueCatalog(peer, cView.watchId);
  expect(fake.probes).toHaveLength(1);
  probeCatalog(probe, "first-project");
  const next = await fake.probe(1);
  expect(next.options.cwd).toBe(c.cwd);
  probeCatalog(next, "latest-project");
  expect((await commandCatalog(peer, cView.watchId, "ready")).rows).toEqual([{ name: "latest-project" }]);
  const last = await fake.probe(2);
  expect(last.options.cwd).toBe(kept.cwd);
  probeCatalog(last, "kept-project");
  await commandCatalog(older.peer, keptView.watchId, "ready");
  const firstAgain = await watch(peer, target);
  expect((await commandCatalog(peer, firstAgain.watchId, "ready")).rows).toEqual([{ name: "first-project" }]);
  expect(fake.probes.map(({ options }) => options.cwd)).toEqual([root, c.cwd, kept.cwd]);
});

test("closing a tab removes its queued catalog probe", async () => {
  const first = await create();
  const active = await fake.probe(0);
  const profile = first.welcome.chatProfiles![0]!.id;
  const kept = await openCatalogWorkspace(first.peer, profile);
  const remaining = await watch(first.peer, kept.target);
  await queueCatalog(first.peer, remaining.watchId);

  const tab = await connect();
  const dropped = await openCatalogWorkspace(tab.peer, profile);
  const closing = await watch(tab.peer, dropped.target);
  await queueCatalog(tab.peer, closing.watchId);
  tab.peer.socket.close(1000);
  await tab.peer.closed.promise;

  probeCatalog(active, "first-project");
  const next = await fake.probe(1);
  expect(next.options.cwd).toBe(kept.cwd);
  probeCatalog(next, "kept-project");
  await commandCatalog(first.peer, remaining.watchId, "ready");
});

async function queueCatalog(peer: WireClient, watchId: string) {
  await commandCatalog(peer, watchId, "loading");
  peer.send({ type: "chat.commands.request", watchId, refresh: true });
  await commandCatalog(peer, watchId, "loading");
}

test("a running turn in one chat leaves capacity for another workspace's cold catalog", async () => {
  const { peer, welcome, ready, send } = await create();
  probeCatalog(await fake.probe(0), "first-project");
  await commandCatalog(peer, ready.watchId, "ready");
  await peer.command(send("long running turn"));
  const live = await nextQuery();
  await live.nextPrompt();
  live.init();
  const other = await openCatalogWorkspace(peer, welcome.chatProfiles![0]!.id);
  const showing = await watch(peer, other.target);
  const second = await fake.probe(1);
  probeCatalog(second, "available-during-turn");
  expect((await commandCatalog(peer, showing.watchId, "ready")).rows).toEqual([{ name: "available-during-turn" }]);
  expect(fake.probes).toHaveLength(2);
});

test("four idle warm chats leave capacity for a catalog probe", async () => {
  for (let index = 0; index < 4; index++) {
    const { peer, send } = await create();
    await peer.command(send());
    const query = await nextQuery(index);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    query.result();
    await view(peer, (frame) => frame.turn?.outcome === "completed");
  }
  const { peer, ready } = await create();
  probeCatalog(await fake.probe(0), "cold-catalog");
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "cold-catalog" }]);
  expect(fake.queries.every(({ closed }) => !closed)).toBe(true);
});

test("only four ordinary quiet children stay warm and a child with background work is kept", async () => {
  const [background, ...quiet] = await fillChatSlots({ background: 1 });
  for (let index = 1; index <= 5; index++) {
    const room = await create();
    await room.peer.command(room.send());
    const query = await nextQuery(index);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.result();
    await view(room.peer, (frame) => frame.turn?.outcome === "completed");
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    await drain();
    quiet.push({ ...room, query });
  }
  expect(background!.query.closed).toBe(false);
  expect(quiet.map(({ query }) => query.closed)).toEqual([true, false, false, false, false]);
});

test("at the process ceiling an evicted background chat says its work ended", async () => {
  const [oldest] = await fillChatSlots({ background: 6, working: 10 });
  const waiting = await create();
  await waiting.peer.command(waiting.send("Needs a child"));
  expect((await (await nextQuery(16)).nextPrompt())?.message.content).toBe("Needs a child");
  const notice = "Background work ended when this chat was closed to free a place.";
  expect((await view(oldest!.peer, (frame) => frame.entries.some(({ text }) => text === notice))).entries)
    .toContainEqual(expect.objectContaining({ role: "notice", text: notice }));
  expect(fake.queries.filter(({ closed }) => !closed)).toHaveLength(16);
});

test("an unconfirmed close on a catalog retry reports that a restart is required", async () => {
  const { peer, ready } = await create();
  await fake.probe(0);
  clock.advance(25_000);
  expect(await commandCatalog(peer, ready.watchId, "failed")).not.toHaveProperty("restartRequired");

  clock.advance(2_000);
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  const retry = await fake.probe(1);
  await commandCatalog(peer, ready.watchId, "loading");
  retry.closeError = new Error("Close unconfirmed");
  clock.advance(25_000);
  expect(await commandCatalog(peer, ready.watchId, "failed")).toMatchObject({ rows: [], restartRequired: true });
});

test("an unconfirmed close reports that a restart is required for catalogs with stale rows", async () => {
  const { peer, welcome, ready } = await create();
  probeCatalog(await fake.probe(0), "cached-command");
  await commandCatalog(peer, ready.watchId, "ready");
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  await fake.probe(1);
  clock.advance(25_000);
  expect(await commandCatalog(peer, ready.watchId, "failed")).toMatchObject({ rows: [{ name: "cached-command" }] });

  const other = await connect();
  const workspace = await openCatalogWorkspace(other.peer, welcome.chatProfiles![0]!.id);
  await watch(other.peer, workspace.target);
  const probe = await fake.probe(2);
  probe.closeError = new Error("Close unconfirmed");
  clock.advance(25_000);
  expect(await commandCatalog(peer, ready.watchId, "failed")).toMatchObject({
    rows: [{ name: "cached-command" }], restartRequired: true,
  });
});

test("a probe whose close cannot be confirmed still counts against the process ceiling", async () => {
  const catalog = await create();
  const probe = await fake.probe(0);
  probe.closeError = new Error("Close unconfirmed");
  const queued = await connect();
  const other = await openCatalogWorkspace(queued.peer, catalog.welcome.chatProfiles![0]!.id);
  const cold = await watch(queued.peer, other.target);
  await queueCatalog(queued.peer, cold.watchId);
  clock.advance(25_000);
  expect(await commandCatalog(catalog.peer, catalog.ready.watchId, "failed"))
    .toMatchObject({ rows: [], restartRequired: true });
  expect(await commandCatalog(queued.peer, cold.watchId, "failed"))
    .toMatchObject({ rows: [], restartRequired: true });
  expect(fake.probes).toHaveLength(1);
  expect(probe.closed).toBe(false);
  await fillChatSlots({ unconfirmed: 4, working: 11 });
  const waiting = await create();
  const request = waiting.send();
  expect(await waiting.peer.command(request)).toMatchObject({ status: "accepted" });
  expect(await settle(waiting.peer, request.commandId)).toMatchObject({ status: "rejected", code: "CAPACITY" });
  expect((await watch(waiting.peer, waiting.target)).turn).toBeUndefined();
  expect(fake.queries).toHaveLength(15);
});

async function fillChatSlots({ unconfirmed = 0, quiet = 0, background = 0, working = 0 }: {
  unconfirmed?: number; quiet?: number; background?: number; working?: number;
}) {
  const rooms = [];
  for (let index = 0; index < unconfirmed + quiet + background + working; index++) {
    const room = await create();
    const { peer, send } = room;
    expect(await peer.command(send())).toMatchObject({ status: "accepted" });
    const query = await nextQuery(index);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    if (index < unconfirmed + quiet + background) {
      if (index >= unconfirmed + quiet) query.emit({ type: "system", subtype: "background_tasks_changed",
        tasks: [{ task_id: "watch", description: "Watch tests" }] });
      query.result();
      await view(peer, (frame) => frame.turn?.outcome === "completed");
    }
    if (index < unconfirmed) {
      query.closeError = new Error("Close unconfirmed");
      clock.advance(300_000);
      await view(peer, (frame) => frame.entries.some(({ text }) => text?.includes("exit could not be confirmed")));
      expect(query.closed).toBe(false);
    }
    rooms.push({ ...room, query });
  }
  return rooms;
}

test("Send preempts the catalog probe at the process ceiling and claims its slot", async () => {
  await fillChatSlots({ background: 4, working: 11 });
  const first = await create();
  const probe = await fake.probe(0);
  const next = await connect();
  const queued = await openCatalogWorkspace(next.peer, first.welcome.chatProfiles![0]!.id);
  const queuedView = await watch(next.peer, queued.target);
  await queueCatalog(next.peer, queuedView.watchId);
  const waiting = await create();
  const request = waiting.send("Use the last slot");
  const preempt = spyOn(WorkspaceCommandCatalog.prototype, "preempt");
  try {
    expect(await waiting.peer.command(request)).toMatchObject({ status: "accepted" });
    const outcome = await Promise.race([
      view(waiting.peer, (frame) => frame.turn?.outcome === "failed").then(() => "Send failed"),
      nextQuery(15).then(async (query) => (await query.nextPrompt())?.message.content),
    ]);
    expect(outcome).toBe("Use the last slot");
    expect(probe.closed).toBe(true);
    expect(fake.probes).toHaveLength(1);
    expect(preempt).toHaveBeenCalledTimes(1);
  } finally {
    preempt.mockRestore();
  }
});

test.each([[11, 0], [10, 1]] as const)("Send evicts one quiet chat without closing the probe (%i working, %i background)", async (working, background) => {
  await fillChatSlots({ quiet: 4, working, background });

  await create();
  const probe = await fake.probe(0);
  const closeStarted = Promise.withResolvers<string>();
  const resumeClose = Promise.withResolvers<void>();
  const close = probe.close.bind(probe);
  probe.close = async () => {
    closeStarted.resolve("Send tried to close the probe");
    await resumeClose.promise;
    close();
  };
  try {
    const { peer, send } = await create();
    const text = "Needs one eviction";
    expect(await peer.command(send(text))).toMatchObject({ status: "accepted" });
    const outcome = await Promise.race([
      closeStarted.promise,
      view(peer, (frame) => frame.turn?.outcome === "failed").then(() => "Send failed"),
      nextQuery(15).then(async (query) => (await query.nextPrompt())?.message.content),
    ]);
    expect(outcome).toBe(text);
    expect(fake.queries.slice(0, 4).filter((query) => query.closed)).toHaveLength(1);
    expect(fake.queries.slice(4).every(({ closed }) => !closed)).toBe(true);
    expect(probe.closed).toBe(false);
  } finally {
    resumeClose.resolve();
  }
});

test("concurrent Sends share a pending probe close and only one can claim the slot", async () => {
  fake.onProbe = (query) => probeCatalog(query, "ready");
  await fillChatSlots({ unconfirmed: 5, working: 10 });
  fake.onProbe = undefined;
  const probeIndex = fake.probes.length;
  const { peer, welcome } = await connect();
  const workspace = await openCatalogWorkspace(peer, welcome.chatProfiles![0]!.id);
  await watch(peer, workspace.target);
  const probe = await fake.probe(probeIndex);
  expect(probe.options.cwd).toBe(workspace.cwd);
  const resumeClose = Promise.withResolvers<void>();
  const close = probe.close.bind(probe);
  probe.close = async () => { await resumeClose.promise; close(); };
  const bothWaiting = Promise.withResolvers<void>();
  const preempt = WorkspaceCommandCatalog.prototype.preempt;
  let preemptions = 0;
  const spy = spyOn(WorkspaceCommandCatalog.prototype, "preempt").mockImplementation(function (this: WorkspaceCommandCatalog) {
    if (++preemptions === 2) bothWaiting.resolve();
    return preempt.call(this);
  });
  try {
    const senders = await Promise.all([create(), create()]);
    const requests = senders.map(({ send }, index) => send("Concurrent send " + index));
    await Promise.all(senders.map(({ peer }, index) => peer.command(requests[index]!)));
    await bothWaiting.promise;
    expect(fake.queries).toHaveLength(15);
    expect(probe.closed).toBe(false);
    resumeClose.resolve();
    const query = await nextQuery(15);
    const content = (await query.nextPrompt())?.message.content;
    expect(content === "Concurrent send 0" || content === "Concurrent send 1").toBe(true);
    const winner = content === "Concurrent send 0" ? 0 : 1;
    expect(await settle(senders[1 - winner]!.peer, requests[1 - winner]!.commandId))
      .toMatchObject({ status: "rejected", code: "CAPACITY" });
    expect(fake.queries).toHaveLength(16);
    expect(probe.closed).toBe(true);
  } finally {
    spy.mockRestore();
    resumeClose.resolve();
  }
}, 10_000);

test("a queued retry starts when the process ceiling frees without another request", async () => {
  const { peer, welcome } = await connect();
  const other = await openCatalogWorkspace(peer, welcome.chatProfiles![0]!.id);
  const watched = await watch(peer, other.target);
  await commandCatalog(peer, watched.watchId, "loading");
  await fake.probe(0);
  clock.advance(25_000);
  await commandCatalog(peer, watched.watchId, "failed");
  const rooms = await fillChatSlots({ background: 5, working: 11 });
  const probesAtCapacity = fake.probes.length;
  clock.advance(2_000);
  peer.send({ type: "chat.commands.request", watchId: watched.watchId, refresh: true });
  await commandCatalog(peer, watched.watchId, "loading");
  expect(fake.probes).toHaveLength(probesAtCapacity);
  const room = rooms[15]!;
  room.query.result();
  await view(room.peer, (frame) => frame.turn?.outcome === "completed");
  expect(await room.peer.command(command("session.close", { sessionId: room.target.sessionId }))).toMatchObject({ status: "applied" });
  const retry = await fake.probe(probesAtCapacity);
  expect(retry.options.cwd).toBe(other.cwd);
  probeCatalog(retry, "capacity-freed");
  expect((await commandCatalog(peer, watched.watchId, "ready")).rows).toEqual([{ name: "capacity-freed" }]);
});

test.each(["regular", "fresh", "fresh with a replaced workspace"] as const)("Send keeps a queued probe from taking the slot made by idle eviction (%s)", async (kind) => {
  const rooms = await fillChatSlots({ background: 5, working: 11 });
  const probesAtCapacity = fake.probes.length;
  const idle = rooms[15]!;
  idle.query.result();
  await view(idle.peer, (frame) => frame.turn?.outcome === "completed");

  const { peer, welcome } = await connect();
  const workspace = await openCatalogWorkspace(peer, welcome.chatProfiles![0]!.id);
  const watched = await watch(peer, workspace.target);
  await commandCatalog(peer, watched.watchId, "loading");
  peer.send({ type: "chat.commands.request", watchId: watched.watchId, refresh: true });
  await commandCatalog(peer, watched.watchId, "loading");
  expect(fake.probes).toHaveLength(probesAtCapacity);

  const waiting = await create();
  let request = waiting.send("Send before discovery");
  if (kind !== "regular") {
    expect(await waiting.peer.command(freshAction(waiting.welcome, waiting.ready))).toMatchObject({ status: "applied" });
    const armed = await view(waiting.peer, (frame) => !!frame.freshIntentId);
    request = freshSend(waiting.welcome, armed, "Send before discovery");
  }
  if (kind === "fresh with a replaced workspace") {
    const closing = Promise.withResolvers<void>();
    const resumeClose = Promise.withResolvers<void>();
    const query = idle.query;
    const close = query.close.bind(query);
    query.close = async () => { closing.resolve(); await resumeClose.promise; close(); };
    try {
      expect(await waiting.peer.command(request)).toMatchObject({ status: "accepted" });
      await closing.promise;
      const moved = join(dir, "moved-during-fresh-send");
      await rename(root, moved);
      await symlink(moved, root);
    } finally {
      resumeClose.resolve();
    }
    const outcome = await Promise.race([
      settle(waiting.peer, request.commandId),
      nextQuery(16).then(() => "Opened a query after workspace replacement"),
    ]);
    expect(outcome).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect((await watch(waiting.peer, waiting.target)).freshIntentId).toBeTruthy();
    expect(fake.queries).toHaveLength(16);
    return;
  }
  const preempt = spyOn(WorkspaceCommandCatalog.prototype, "preempt");
  const checking = Promise.withResolvers<void>();
  const resumeCheck = Promise.withResolvers<void>();
  const readRealpath = fs.realpath;
  const verify = kind === "fresh" ? spyOn(fs, "realpath").mockImplementation(async (...args) => {
    if (args[0] === root && idle.query.closed) {
      checking.resolve();
      await resumeCheck.promise;
    }
    return Reflect.apply(readRealpath, fs, args);
  }) : undefined;
  try {
    expect(await waiting.peer.command(request)).toMatchObject({ status: "accepted" });
    if (verify) {
      // Let discovery run while the fresh Send waits on its post-eviction cwd check.
      await checking.promise;
      preempt.mockClear();
      await drain();
      resumeCheck.resolve();
    }
    const outcome = await Promise.race([
      view(waiting.peer, (frame) => frame.turn?.outcome === "failed").then(() => "Send failed"),
      nextQuery(16).then(async (query) => ({ text: (await query.nextPrompt())?.message.content })),
    ]);
    expect(outcome).toEqual({ text: "Send before discovery" });
    expect(idle.query.closed).toBe(true);
    if (verify) expect(preempt).not.toHaveBeenCalled();
    expect(fake.probes).toHaveLength(probesAtCapacity);
  } finally {
    resumeCheck.resolve();
    verify?.mockRestore();
    preempt.mockRestore();
  }
});

test("a commands_changed frame for a different Claude session cannot replace the catalog", async () => {
  const { peer, ready, send } = await create();
  probeCatalog(await fake.probe(0), "cold");
  await commandCatalog(peer, ready.watchId, "ready");
  await peer.command(send());
  const live = await nextQuery();
  await live.nextPrompt();
  live.emit({ type: "system", subtype: "commands_changed", session_id: crypto.randomUUID(), commands: ["foreign"] });
  live.emit({ type: "system", subtype: "init", cwd: root, slash_commands: ["verified"] });
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([{ name: "verified" }]);
});

test("catalog refresh rejects a retired watch ID", async () => {
  const { peer, target, ready } = await create();
  probeCatalog(await fake.probe(0), "current");
  await commandCatalog(peer, ready.watchId, "ready");
  const current = await watch(peer, target);
  await commandCatalog(peer, current.watchId, "ready");
  peer.send({ type: "chat.commands.request", watchId: ready.watchId, refresh: true });
  peer.send({ type: "ping" });
  expect(await peer.find((frame): frame is Extract<ServerMessage, { type: "error" | "pong" }> =>
    !(frame instanceof Uint8Array) && (frame.type === "error" || frame.type === "pong")))
    .toEqual({ type: "error", code: "NOT_READY" });
  expect(fake.probes).toHaveLength(1);
});

test("catalog verification rechecks cwd after the asynchronous filesystem check", async () => {
  const store = new StateStore(await mkdtemp(join(dir, "catalog-race-")));
  const verified = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  const services = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, claudeChatDefaults: {} });
  const { result } = await services.run(command("session.open", { projectRoot: root, profile: "conversation" }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  let cwd = root;
  const chats = new ClaudeChats(store, fake, clock, () => ({ agent, cwd }), () => {
    started.resolve();
    return verified.promise;
  });
  try {
    const checking = chats.verifyCommandTarget(target);
    await started.promise;
    cwd = join(dir, "different");
    verified.resolve(true);
    expect(await checking).toBe(false);
  } finally {
    await chats.close();
    await services.close();
    store.close();
  }
});

test("closing a session evicts the shared workspace catalog", async () => {
  const { peer, target, ready } = await create();
  probeCatalog(await fake.probe(0), "evicted");
  await commandCatalog(peer, ready.watchId, "ready");
  expect(await peer.command(command("session.close", { sessionId: target.sessionId }))).toMatchObject({ status: "applied" });
  const next = await create();
  probeCatalog(await fake.probe(1), "new-catalog");
  expect((await commandCatalog(next.peer, next.ready.watchId, "ready")).rows).toEqual([{ name: "new-catalog" }]);
});

test("catalog rows strip format characters and keep namespaced commands beside filtered built-ins", async () => {
  const { peer, ready } = await create();
  const probe = await fake.probe(0);
  probe.emit({ type: "system", subtype: "init", cwd: root, slash_commands: [
    "resume", { name: "kit:resume", description: "safe\u202e text", argumentHint: "good\u200b hint" },
    { name: "format-test", description: "plain\u202e text", argumentHint: "plain\u200b hint" },
  ] });
  expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual([
    { name: "kit:resume", description: "safe text", argumentHint: "good hint" },
    { name: "format-test", description: "plain text", argumentHint: "plain hint" },
  ]);
});

test("terminal-only commands are refused before Claude runs and the receipt is replayable", async () => {
  const current = await create();
  const blocked = current.send("/status");
  expect(await current.peer.command(blocked)).toMatchObject({ status: "rejected", code: "CHAT_COMMAND_TERMINAL" });
  expect(fake.queries).toHaveLength(0);
  const reader = await connect();
  expect(await settle(reader.peer, blocked.commandId)).toMatchObject({ status: "rejected", code: "CHAT_COMMAND_TERMINAL" });
});

test("cold and live catalog descriptions stay private, with only live descriptions saved", async () => {
  const coldDescription = "Cold catalog fixture " + crypto.randomUUID();
  const description = "Sensitive catalog fixture " + crypto.randomUUID();
  const saved = join(dir, "claude-commands.json");
  const nested = await mkdtemp(join(dir, "retention-"));
  await writeFile(join(nested, "scan-fixture"), "file to verify recursive traversal", { mode: 0o600 });
  const capture = captureServerOutput();
  try {
    const { peer, ready, send } = await create();
    const commands = [{ name: "catalog-fixture", description }];
    const cold = [{ name: "catalog-fixture", description: coldDescription }];
    (await fake.probe(0)).emit({ type: "system", subtype: "init", cwd: root, slash_commands: cold });
    expect((await commandCatalog(peer, ready.watchId, "ready")).rows).toEqual(cold);
    await peer.command(send());
    const live = await nextQuery();
    await live.nextPrompt();
    live.emit({ type: "system", subtype: "commands_changed", commands });
    live.init();
    expect(await commandCatalog(peer, ready.watchId, "ready")).toMatchObject({ source: "live", rows: commands });
    const deadline = performance.now() + 2_000;
    while (!existsSync(saved) && performance.now() < deadline) await Bun.sleep(10);
    expect(existsSync(saved)).toBe(true);
    expect(await assertAbsentFromStateFiles(description, saved)).toEqual(expect.arrayContaining([
      "lanehouse.sqlite", "lanehouse.sqlite-wal", "scan-fixture",
    ]));
    await launch.stop();
    await assertAbsentFromStateFiles(coldDescription);
    await assertAbsentFromStateFiles(description, saved);
    expect(await fs.readFile(saved, "utf8")).toContain(description);
    expect((await fs.stat(saved)).mode & 0o777).toBe(0o600);
    expect(capture.leaks(description)).toEqual([]);
    expect(capture.leaks(coldDescription)).toEqual([]);
  } finally {
    capture.restore();
  }
});

function shortCatalog() {
  fake.onProbe = (probe) => probeCatalog(probe, "builtin");
}

async function reportCommands(room: Awaited<ReturnType<typeof create>>, names: string[], index = 0) {
  expect(await room.peer.command(room.send())).toMatchObject({ status: "accepted" });
  const query = await nextQuery(index);
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: names });
  query.echo(prompt);
  query.result();
  await view(room.peer, (frame) => frame.turn?.outcome === "completed");
  return query;
}

test("saved commands survive quiet refresh, retention, and restart", async () => {
  shortCatalog();
  const room = await create();
  await commandCatalog(room.peer, room.ready.watchId, "ready");
  const query = await reportCommands(room, ["builtin", "plugin:review"]);
  const rows = [{ name: "builtin" }, { name: "plugin:review" }];
  clock.advance(600_001);
  expect(query.closed).toBe(true);
  const quiet = await watch(room.peer, room.target);
  expect(await commandCatalog(room.peer, quiet.watchId, "ready")).toMatchObject({ source: "saved", rows });
  await (await fake.probe(1)).nextPrompt();
  await drain();
  const nextProbe = fake.probe(2);
  room.peer.send({ type: "chat.commands.request", watchId: quiet.watchId, refresh: true });
  const refreshed = await nextProbe;
  expect(refreshed.options.cwd).toBe(root);
  await refreshed.nextPrompt();
  await drain();
  expect(await commandCatalog(room.peer, (await watch(room.peer, room.target)).watchId, "ready"))
    .toMatchObject({ source: "saved", rows });

  await launch.stop();
  await start();
  const { peer } = await connect();
  expect(await commandCatalog(peer, (await watch(peer, room.target)).watchId, "ready"))
    .toMatchObject({ source: "saved", rows });
});

test("saved commands use the latest report within a project, even when its rows repeat", async () => {
  shortCatalog();
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, "-c", "core.hooksPath=/dev/null", ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "--template=");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "--no-gpg-sign", "-m", "Initial");
  const sibling = join(dir, "sibling");
  const unseen = join(dir, "unseen");
  git("worktree", "add", "--detach", sibling);
  git("worktree", "add", "--detach", unseen);
  const main = await create();
  await reportCommands(main, ["main-command"]);
  const worktree = await create("Sibling", sibling);
  await reportCommands(worktree, ["newer-worktree-command"], 1);
  await reportCommands(await create("Main again"), ["main-command"], 2);
  await launch.stop();
  await start();
  const fallback = await create("Unseen", unseen);
  expect(await commandCatalog(fallback.peer, fallback.ready.watchId, "ready"))
    .toMatchObject({ source: "saved", rows: [{ name: "main-command" }] });
  const other = await openCatalogWorkspace(fallback.peer, fallback.welcome.chatProfiles![0]!.id);
  const cold = await commandCatalog(fallback.peer, (await watch(fallback.peer, other.target)).watchId, "ready");
  expect(cold.rows).toEqual([{ name: "builtin" }]);
  expect(cold).not.toHaveProperty("source");
});

test("saved commands use the latest complete report and skip identical writes", async () => {
  shortCatalog();
  const room = await create();
  const query = await reportCommands(room, ["plugin:removed", "builtin"]);
  const rows = [{ name: "plugin:new", description: "New command", argumentHint: "topic" }, { name: "builtin" }];
  query.emit({ type: "system", subtype: "commands_changed", commands: rows });
  const updated = await watch(room.peer, room.target);
  expect(await commandCatalog(room.peer, updated.watchId, "ready"))
    .toMatchObject({ source: "live", rows });
  await launch.stop();
  const path = join(dir, "claude-commands.json");
  const before = await fs.stat(path);
  await start();
  const next = await create();
  fake.onQuery = (live) => {
    live.initializationResult = async () => ({
      commands: rows.map(({ name, description = "", argumentHint = "" }) => ({ name, description, argumentHint })),
      models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
  };
  await reportCommands(next, ["plugin:new", "builtin"], 1);
  await launch.stop();
  expect((await fs.stat(path)).ino).toBe(before.ino);
  await start();
  const restored = await create();
  expect(await commandCatalog(restored.peer, restored.ready.watchId, "ready"))
    .toMatchObject({ source: "saved", rows });
});

test("saved commands sanitize rows from disk", async () => {
  await launch.stop();
  await writeFile(join(dir, "claude-commands.json"), JSON.stringify([[root, [
    { name: "bad/command", description: "discarded" }, { name: "resume" },
    { name: "plugin:good", description: "safe\u202e text\nsecond line", argumentHint: "one\u200b hint", extra: "discarded" },
  ], false]]), { mode: 0o600 });
  shortCatalog();
  await start();
  const room = await create();
  expect(await commandCatalog(room.peer, room.ready.watchId, "ready")).toMatchObject({
    source: "saved", rows: [{ name: "plugin:good", description: "safe text", argumentHint: "one hint" }],
  });
});

test.each(["damaged", "oversized", "invalid"])("saved commands recover from a file that is %s", async (kind) => {
  await launch.stop();
  const path = join(dir, "claude-commands.json");
  const oversized = " ".repeat(8 * 1024 * 1024) + JSON.stringify([[root, [{ name: "too-large" }], false]]);
  const invalid = JSON.stringify([[root, [{ name: "not/a/command" }], false]]);
  await writeFile(path, kind === "damaged" ? "[" : kind === "invalid" ? invalid : oversized, { mode: 0o600 });
  shortCatalog();
  await start();
  const room = await create();
  expect((await commandCatalog(room.peer, room.ready.watchId, "ready")).rows).toEqual([{ name: "builtin" }]);
  await reportCommands(room, ["recovered"]);
  await launch.stop();
  expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual([[root, [{ name: "recovered" }], false]]);
});

test("saved commands evict the least recently reported folder at the 16-folder limit", async () => {
  await launch.stop();
  const path = join(dir, "claude-commands.json");
  const firstFolder = root;
  const first = [firstFolder, [{ name: "recent" }], false];
  const previous = Array.from({ length: 15 }, (_, index) => [join(dir, "folder-" + index), [{ name: "previous" }], false]);
  await writeFile(path, JSON.stringify([first, ...previous]), { mode: 0o600 });
  shortCatalog();
  await start();
  await reportCommands(await create(), ["recent"]);
  root = await mkdtemp(join(dir, "folder-17-"));
  await reportCommands(await create(), ["newest"], 1);
  await launch.stop();
  expect(JSON.parse(await fs.readFile(path, "utf8")))
    .toEqual([...previous.slice(1), first, [root, [{ name: "newest" }], false]]);
});

test("saved commands keep details for names that survive a names-only report", async () => {
  const path = join(dir, "claude-commands.json");
  const kept = { name: "plugin:review", description: "Review changes", argumentHint: "topic" };
  await launch.stop();
  await writeFile(path, JSON.stringify([[root, [kept, { name: "plugin:removed" }], false]]), { mode: 0o600 });
  shortCatalog();
  await start();
  await reportCommands(await create(), ["plugin:review", "plugin:added"]);
  await launch.stop();
  expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual([[root, [kept, { name: "plugin:added" }], false]]);
});

test("saved commands ignore an empty report for both known and cold folders", async () => {
  shortCatalog();
  const path = join(dir, "claude-commands.json");
  const firstFolder = root;
  const room = await create();
  const live = await reportCommands(room, ["plugin:review"]);
  live.emit({ type: "system", subtype: "commands_changed", commands: [] });
  await watch(room.peer, room.target);
  root = await mkdtemp(join(dir, "cold-"));
  await reportCommands(await create(), [], 1);
  await launch.stop();
  expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual([[firstFolder, [{ name: "plugin:review" }], false]]);
});

test.each(["public mode", "hard link", "symbolic link"])("saved commands reject a file with a %s", async (kind) => {
  await launch.stop();
  const path = join(dir, "claude-commands.json");
  const target = kind === "public mode" ? path : join(dir, "linked-catalog.json");
  await writeFile(target, JSON.stringify([[root, [{ name: "private-command" }], false]]),
    { mode: kind === "public mode" ? 0o644 : 0o600 });
  if (kind === "hard link") await fs.link(target, path);
  if (kind === "symbolic link") await symlink(target, path);
  shortCatalog();
  await start();
  const room = await create();
  expect((await commandCatalog(room.peer, room.ready.watchId, "ready")).rows).toEqual([{ name: "builtin" }]);
});

test("saved commands finish the pending atomic write before server shutdown", async () => {
  const path = join(dir, "claude-commands.json");
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publish = fs.rename;
  const replace = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === path) {
      writing.resolve();
      await release.promise;
    }
    return publish(from, to);
  });
  try {
    shortCatalog();
    await reportCommands(await create(), ["plugin:review"]);
    await writing.promise;
    const stopped = launch.stop();
    const outcome = await Promise.race([stopped.then(() => "stopped"), Bun.sleep(850).then(() => "writing")]);
    release.resolve();
    await stopped;
    expect(outcome).toBe("writing");
    expect(JSON.parse(await fs.readFile(path, "utf8"))).toEqual([[root, [{ name: "plugin:review" }], false]]);
  } finally {
    release.resolve();
    replace.mockRestore();
  }
});

test("a workspace that changes during a probe fails once and can retry after backoff", async () => {
  const { peer, target, ready } = await create();
  const probe = await fake.probe(0);
  const moved = join(dir, "moved-during-catalog");
  await rename(root, moved);
  await symlink(moved, root);
  probeCatalog(probe, "unverified");
  expect((await commandCatalog(peer, ready.watchId, "failed")).rows).toEqual([]);
  expect(probe.closed).toBe(true);
  expect(fake.probes).toHaveLength(1);

  await rm(root);
  await rename(moved, root);
  clock.advance(2_000);
  const rewatch = await watch(peer, target);
  probeCatalog(await fake.probe(1), "verified");
  expect((await commandCatalog(peer, rewatch.watchId, "ready")).rows).toEqual([{ name: "verified" }]);
});

test("fresh context is a shared cancelable arm and a cold first send has no boundary", async () => {
  const { peer, target, ready, send, welcome } = await create();
  const { peer: second } = await connect();
  await watch(second, target);
  const arm = () => ({ ...command("chat.fresh_context", { ...target, generation: ready.generation, action: "arm" }), serverLaunchId: welcome.serverLaunchId });
  expect((await peer.command(arm())).status).toBe("applied");
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  const freshIntentId = armed.freshIntentId!;
  expect((await view(second, (frame) => !!frame.freshIntentId)).freshIntentId).toBe(freshIntentId);
  expect((await second.command(arm())).status).toBe("applied");
  expect(await second.command(send("stale draft"))).toMatchObject({ status: "rejected", code: "STALE_FRESH_INTENT" });
  expect(await second.command({ ...command("chat.fresh_context", { ...target, generation: ready.generation,
    action: "cancel", freshIntentId: crypto.randomUUID() }), serverLaunchId: welcome.serverLaunchId })).toMatchObject({ code: "STALE_FRESH_INTENT" });
  expect(fake.queries).toHaveLength(0);
  const next = send("/synthetic:plugin");
  const request = { ...next, args: { ...next.args, freshIntentId } };
  expect((await peer.command(request)).status).toBe("accepted");
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  expect((await settle(peer, request.commandId)).status).toBe("applied");
  const finished = await view(peer, frame => frame.turn?.outcome === "completed");
  expect(finished.freshIntentId).toBeUndefined();
  expect(finished.entries.map(row => row.role)).toEqual(["user"]);
  expect(query.options.resume).toBeUndefined();
  expect((await second.command({ ...request, requestId: crypto.randomUUID() })).status).toBe("applied");
  expect((await second.command({ ...request, commandId: command("chat.send", next.args).commandId })).code).toBe("STALE_FRESH_INTENT");
  expect(fake.queries).toHaveLength(1);
});

function freshAction(welcome: { serverLaunchId: string }, current: View, freshIntentId?: string) {
  const { agentId, sessionId, generation } = current;
  const target = { agentId, sessionId, generation };
  return { ...command("chat.fresh_context", freshIntentId ? { ...target, action: "cancel", freshIntentId }
    : { ...target, action: "arm" }), serverLaunchId: welcome.serverLaunchId };
}

function freshSend(welcome: { serverLaunchId: string }, current: View, text = "/synthetic:plugin") {
  const { agentId, sessionId, generation, freshIntentId } = current;
  return { ...command("chat.send", { effort: "default", agentId, sessionId, generation, text, freshIntentId }), serverLaunchId: welcome.serverLaunchId };
}

test("a fresh session can name a placeholder chat and later clears keep that title", async () => {
  const { peer, welcome, target, send } = await create();
  const slash = send("/compact");
  expect(await peer.command(slash)).toMatchObject({ status: "accepted" });
  const original = await nextQuery();
  const slashPrompt = (await original.nextPrompt())!;
  original.init();
  original.echo(slashPrompt);
  original.result();
  const idle = await view(peer, (frame) => frame.turn?.outcome === "completed");
  expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  const originalId = original.options.sessionId!;
  fake.save(originalId, root, [{ ...slashPrompt, uuid: slash.commandId, session_id: originalId, parent_agent_id: null }]);

  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  const title = "Fix the flaky login test";
  const first = freshSend(welcome, armed, title);
  expect(await peer.command(first)).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(1);
  const freshId = fresh.options.sessionId!;
  expect(freshId).not.toBe(originalId);
  expect(fresh.options.resume).toBeUndefined();
  const firstPrompt = (await fresh.nextPrompt())!;
  expect(await storedTitle(target.sessionId)).toBe("Claude chat");
  fake.save(freshId, root, [{ ...firstPrompt, uuid: first.commandId, session_id: freshId, parent_agent_id: null }]);
  await launch.stop();
  await start();

  const reopened = await connect();
  const restored = await watch(reopened.peer, target);
  expect(await settle(reopened.peer, first.commandId)).toMatchObject({ status: "applied" });
  expect(await storedTitle(target.sessionId)).toBe(title);
  expect(restored.entries.filter(({ role }) => role === "user" || role === "session_boundary").map(({ id }) => id))
    .toEqual([slash.commandId, "session-boundary:1", "1:" + first.commandId]);

  expect(await reopened.peer.command(freshAction(reopened.welcome, restored))).toMatchObject({ status: "applied" });
  const rearmed = await view(reopened.peer, (frame) => !!frame.freshIntentId);
  const followup = freshSend(reopened.welcome, rearmed, "Investigate a different issue");
  expect(await reopened.peer.command(followup)).toMatchObject({ status: "accepted" });
  const next = await nextQuery(2);
  expect(next.options.sessionId).not.toBe(freshId);
  const followupPrompt = (await next.nextPrompt())!;
  next.init();
  next.echo(followupPrompt);
  expect(await settle(reopened.peer, followup.commandId)).toMatchObject({ status: "applied" });
  expect(await storedTitle(target.sessionId)).toBe(title);
});

function seedFreshHistory(nativeId: string, count: number, label: string) {
  const rows = Array.from({ length: count }, (_, index) => ({
    type: "user" as const, uuid: crypto.randomUUID(), session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null,
    message: { role: "user", content: label + index },
  }));
  fake.save(nativeId, root, rows);
  return rows;
}

async function freshPage(peer: WireClient, current: View, before = current.history!.before!) {
  expect(before).toBeTruthy();
  peer.send({ type: "chat.history", watchId: current.watchId, before });
  return peer.find((frame): frame is Extract<ServerMessage, { type: "chat.page" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.page" && frame.before === before);
}

async function failFirstFreshLaunch() {
  const { peer, query, idle, welcome, target } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const request = freshSend(welcome, armed, "Previous send");
  const accepted = await peer.command(request);
  expect(accepted).toMatchObject({ status: "accepted" });
  const failed = await nextQuery(1);
  expect(failed.options.resume).toBeUndefined();
  await failed.nextPrompt();
  failed.error();
  const current = await view(peer, frame => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome === "failed");
  expect(current.generation).not.toBe(armed.generation);
  return { peer, welcome, target, failed, current };
}

test("an unresumable metadata-only fresh segment takes a new native ID without a new divider", async () => {
  const { peer, welcome, target, failed, current } = await failFirstFreshLaunch();
  const boundary = current.entries.find(({ role }) => role === "session_boundary")!;
  expect(boundary.id).toBe("session-boundary:1");
  const next = freshSend(welcome, current, "Next");
  const accepted = await peer.command(next);
  expect(accepted).toMatchObject({ status: "accepted" });
  const duplicate = await nextQuery(2);
  expect(duplicate.options.sessionId).toBe(failed.options.sessionId);
  await duplicate.nextPrompt();
  occupied(duplicate);
  const resume = await nextQuery(3);
  expect(resume.options.resume).toBe(failed.options.sessionId);
  await resume.nextPrompt();
  missing(resume);
  const receipt = settle(peer, next.commandId);
  expect(await Promise.race([nextQuery(4).then(() => "query started"), receipt.then(({ status }) => status)]))
    .toBe("query started");
  const fresh = await nextQuery(4);
  expect(fresh.options.sessionId).toBeDefined();
  expect(fresh.options.sessionId).not.toBe(failed.options.sessionId);
  const prompt = (await fresh.nextPrompt())!;
  fresh.init();
  fresh.echo(prompt);
  fresh.final("recovered-reply", { type: "text", text: "Recovered reply" });
  fresh.result();
  expect(await receipt).toMatchObject({ status: "applied" });
  const finished = await view(peer, frame => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome === "completed");
  expect(finished.entries.filter(({ role }) => role === "session_boundary")).toEqual([boundary]);
  expect(finished.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Recovered reply" })]));
  expect(savedBinding(target.agentId)).toMatchObject({ native_id: fresh.options.sessionId, ordinal: 1, boundary_at: boundary.at });
});

async function expectFreshDividersWithoutGap(live: View, currentNative: string) {
  // The fake SDK does not persist replies. Save the current segment so restart loads the archive.
  seedFreshHistory(currentNative, 1, "current ");
  await launch.stop();
  await start();
  const { agentId, sessionId } = live;
  const restored = await watch((await connect()).peer, { agentId, sessionId });
  const dividerAndGapIds = ({ entries }: View) => entries
    .filter(({ role, id }) => role === "session_boundary" || id.startsWith("history-gap:"))
    .map(({ id }) => id);
  const dividers = ["session-boundary:1", "session-boundary:2"];
  expect({ live: dividerAndGapIds(live), restored: dividerAndGapIds(restored) })
    .toEqual({ live: dividers, restored: dividers });
}

test("a second clear after a metadata-only fresh launch keeps both dividers without a gap", async () => {
  const { peer, welcome, target, failed, current } = await failFirstFreshLaunch();
  const firstBoundary = current.entries.find(({ role }) => role === "session_boundary")!;
  expect(firstBoundary.id).toBe("session-boundary:1");
  fake.save(failed.options.sessionId!, root, []);
  expect(await peer.command(freshAction(welcome, current))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => frame.generation === current.generation && !!frame.freshIntentId);
  const request = freshSend(welcome, armed, "After clearing again");
  const accepted = await peer.command(request);
  expect(accepted).toMatchObject({ status: "accepted" });
  const query = await nextQuery(2);
  expect(query.options.resume).toBeUndefined();
  expect(query.options.sessionId).not.toBe(failed.options.sessionId);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("second-clear-reply", { type: "text", text: "Second clear reply" });
  query.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  const finished = await view(peer, frame => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome === "completed");
  expect(finished.entries.filter(({ role }) => role === "session_boundary")).toEqual([
    firstBoundary, expect.objectContaining({ id: "session-boundary:2" }),
  ]);
  expect(finished.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: "Second clear reply" })]));
  expect(savedBinding(target.agentId)).toMatchObject({ ordinal: 2 });
  await expectFreshDividersWithoutGap(finished, query.options.sessionId!);
});

test("a second clear after Stop before delivery keeps both dividers without a gap", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const sent = await peer.command(freshSend(welcome, armed, "Stop before delivery"));
  expect(sent.status).toBe("accepted");
  await nextQuery(1);
  await view(peer, frame => frame.generation !== armed.generation && frame.turn?.id === sent.result!.turnId &&
    frame.turn?.outcome === "running");
  const stop = command("chat.interrupt", { agentId: armed.agentId, sessionId: armed.sessionId,
    generation: armed.generation, turnId: sent.result!.turnId!, force: true });
  expect(await peer.command({ ...stop, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  const stopped = await view(peer, frame => frame.turn?.id === sent.result!.turnId && frame.turn?.outcome === "cancelled");
  expect(savedBinding(armed.agentId)).toMatchObject({ ordinal: 1, delivered: 0 });

  expect(await peer.command(freshAction(welcome, stopped))).toMatchObject({ status: "applied" });
  const rearmed = await view(peer, frame => frame.generation === stopped.generation && !!frame.freshIntentId);
  const request = freshSend(welcome, rearmed, "Second clear");
  const accepted = await peer.command(request);
  expect(accepted.status).toBe("accepted");
  const fresh = await nextQuery(2);
  const prompt = (await fresh.nextPrompt())!;
  fresh.init();
  fresh.echo(prompt);
  fresh.result();
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  const finished = await view(peer, frame => frame.turn?.id === accepted.result!.turnId && frame.turn?.outcome === "completed");
  await expectFreshDividersWithoutGap(finished, fresh.options.sessionId!);
});

test("a binding stopped while armed clears the saved fresh intent", async () => {
  const { peer, query, idle, welcome, target } = await warmChat();
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  expect(savedBinding(target.agentId)).toMatchObject({ fresh_intent_id: armed.freshIntentId });
  query.emit({ type: "conversation_reset", trigger: "clear", new_conversation_id: crypto.randomUUID() });
  const stopped = await view(peer, frame => frame.state === "error");
  expect(stopped.freshIntentId).toBeUndefined();
  expect(savedBinding(target.agentId)).toMatchObject({ stopped: 1, fresh_intent_id: null });
});

test("warm fresh rotation retains stable rows and archives across restart", async () => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const oldNative = query.options.sessionId!;
  const old = seedFreshHistory(oldNative, 150, "old ");
  const { peer: earlier } = await connect();
  await watch(earlier, target);
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, (frame) => !!frame.freshIntentId);
  expect(armed.context).toEqual(idle.context);
  expect(await earlier.command(freshSend(welcome, idle, "draft from before arming"))).toMatchObject({ code: "STALE_FRESH_INTENT" });
  for (const alias of ["/clear", "/reset", "/new"]) {
    expect(await peer.command(freshSend(welcome, armed, alias + " extra"))).toMatchObject({ code: "CHAT_CLEAR_ARGUMENTS" });
  }
  const next = freshSend(welcome, armed);
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(1);
  const native = fresh.options.sessionId!;
  expect(query.closed).toBe(true);
  expect(native).not.toBe(oldNative);
  expect(fresh.options.resume).toBeUndefined();
  const pending = await view(peer, frame => frame.entries.some(({ role }) => role === "session_boundary"));
  expect(pending.context).toBeUndefined();
  const prompt = (await fresh.nextPrompt())!;
  expect(prompt.message.content).toBe("/synthetic:plugin");
  fresh.init();
  fresh.echo(prompt);
  fresh.result();
  const done = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.outcome === "completed");
  fake.save(native, root, [{ ...prompt, uuid: prompt.uuid!, session_id: native, parent_agent_id: null }]);
  const boundary = done.entries.find(({ role }) => role === "session_boundary")!;
  expect(done.entries.at(-1)?.id).toBe("1:" + next.commandId);
  expect(done.entries.at(-3)?.id).toBe(old.at(-1)?.uuid);
  expect((await view(earlier, frame => frame.generation === done.generation)).entries)
    .toContainEqual(boundary);
  const page = await freshPage(peer, done);
  expect(page.entries.some(({ text }) => text === "old 30")).toBe(true);

  await launch.stop();
  await start();
  const restored = await watch((await connect()).peer, target);
  expect(restored.entries).toContainEqual(boundary);
  expect(restored.entries.map(({ id }) => id)).toEqual(done.entries.map(({ id }) => id));
});

test.each(["before", "after"] as const)("fresh context recovery after a shutdown %s the rotation commit", async (when) => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const oldNative = query.options.sessionId!;
  seedFreshHistory(oldNative, 1, "previous ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const auth = fake.auth;
  const preflight = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
  if (when === "before") fake.auth = () => preflight.promise;
  const request = freshSend(welcome, armed);
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  let native: string | undefined;
  if (when === "after") {
    const started = await nextQuery(1);
    native = started.options.sessionId;
    expect(native).not.toBe(oldNative);
    await started.nextPrompt();
  }
  await launch.stop();
  fake.auth = auth;
  preflight.resolve({ state: "signed_in", label: "Signed in" });
  await start();
  const reopened = await connect();
  const restored = await watch(reopened.peer, target);
  const receipt = await settle(reopened.peer, request.commandId);
  if (when === "before") {
    expect(restored.freshIntentId).toBe(armed.freshIntentId);
    expect(restored.entries.map(({ text }) => text)).toEqual(["previous 0"]);
    expect(receipt).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  } else {
    expect(restored.freshIntentId).toBeUndefined();
    expect(restored.entries.filter(({ role }) => role === "session_boundary")).toHaveLength(1);
    expect(receipt).toMatchObject({ status: "outcome_unknown" });
  }
  const count = fake.queries.length;
  // The recovered receipt remains idempotent and the pending draft never auto-replays.
  expect(await reopened.peer.command({ ...request, requestId: crypto.randomUUID(),
    serverLaunchId: reopened.welcome.serverLaunchId })).toMatchObject({ status: receipt.status });
  expect(fake.queries).toHaveLength(count);
  const retry = freshSend(reopened.welcome, restored, "deliberate retry");
  expect(await reopened.peer.command(retry)).toMatchObject({ status: "accepted" });
  const next = await nextQuery(count);
  expect(next.options.resume).toBeUndefined();
  if (when === "after") expect(next.options.sessionId).toBe(native!);
});

test("fresh rotation refuses a running turn and approval, then works after Stop releases Claude", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 2, "earlier ");
  const request = freshSend(welcome, idle, "use a tool");
  expect(await peer.command({ ...request, args: { ...request.args, approvals: true } })).toMatchObject({ status: "accepted" });
  const prompt = (await query.nextPrompt())!;
  query.echo(prompt);
  const working = await view(peer, frame => frame.turn?.outcome === "running");
  expect(await peer.command(freshAction(welcome, working))).toMatchObject({ code: "SESSION_BUSY" });
  const input = { command: "printf fixture" };
  const toolUseID = "tool_fixture_fresh";
  query.final("fixture-approval", { type: "tool_use", id: toolUseID, name: "Bash", input });
  const answer = query.options.canUseTool!("Bash", input, {
    signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
  });
  const approval = await view(peer, frame => !!frame.approvals?.length);
  expect(await peer.command(freshAction(welcome, approval))).toMatchObject({ code: "SESSION_BUSY" });
  const stop = { ...command("chat.interrupt", { agentId: idle.agentId, sessionId: idle.sessionId,
    generation: approval.generation, turnId: approval.turn!.id, force: true }), serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(stop)).toMatchObject({ status: "applied" });
  expect(await answer).toMatchObject({ behavior: "deny" });
  expect(query.closed).toBe(true);
  const stopped = await view(peer, frame => frame.turn?.outcome === "cancelled");
  expect(await peer.command(freshAction(welcome, stopped))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  expect(await peer.command(freshAction(welcome, armed, armed.freshIntentId))).toMatchObject({ status: "applied" });
  expect((await view(peer, frame => frame.revision > armed.revision)).freshIntentId).toBeUndefined();
});

test("an archived history gap preserves boundaries and can page to a reachable earlier segment", async () => {
  const { peer, query, idle, welcome, target } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 2, "reachable ");
  let current = idle;
  let pruned = "";
  for (const index of [1, 2]) {
    expect(await peer.command(freshAction(welcome, current))).toMatchObject({ status: "applied" });
    const armed = await view(peer, frame => !!frame.freshIntentId && frame.generation === current.generation);
    const request = freshSend(welcome, armed, "segment " + index);
    expect(await peer.command(request)).toMatchObject({ status: "accepted" });
    const fresh = await nextQuery(index);
    const prompt = (await fresh.nextPrompt())!;
    fresh.init();
    fresh.echo(prompt);
    fresh.result();
    current = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.outcome === "completed");
    const native = fresh.options.sessionId!;
    fake.save(native, root, [{ ...prompt, uuid: prompt.uuid!, session_id: native, parent_agent_id: null }]);
    if (index === 1) pruned = native;
  }
  fake.sessions.delete(pruned);
  await launch.stop();
  await start();
  const reopened = await connect();
  const restored = await watch(reopened.peer, target);
  expect(restored.entries.filter(({ id }) => id.startsWith("history-gap:"))).toHaveLength(1);
  expect(restored.entries.filter(({ role }) => role === "session_boundary")).toHaveLength(2);
  const page = await freshPage(reopened.peer, restored);
  expect(page.entries.map(({ text }) => text)).toEqual(["reachable 0", "reachable 1"]);
  expect(page.history.before).toBeUndefined();

  const currentNative = fake.queries[2]!.options.sessionId!;
  seedFreshHistory(currentNative, 98, "current ");
  await launch.stop();
  await start();
  const crowded = await connect();
  const bounded = await watch(crowded.peer, target);
  expect(bounded.entries).toHaveLength(99);
  expect((await freshPage(crowded.peer, bounded)).entries.map(({ role }) => role)).toEqual(["session_boundary", "notice"]);
});

test.each(["metadata", "messages"] as const)("fresh rotation archives a delivered segment with missing transcript %s", async (missingPart) => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const oldNative = query.options.sessionId!;
  if (missingPart === "metadata") {
    fake.sessions.delete(oldNative);
  } else {
    seedFreshHistory(oldNative, 1, "old ");
    const messages = fake.history.messages;
    fake.history.messages = (id, cwd, options) => {
      if (id === oldNative) fake.sessions.delete(id);
      return messages(id, cwd, options);
    };
  }
  expect(savedBinding(target.agentId)).toMatchObject({ delivered: 1 });
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const request = freshSend(welcome, armed, "After pruning");
  fake.onQuery = async (fresh) => {
    const prompt = (await fresh.nextPrompt())!;
    fresh.init();
    fresh.echo(prompt);
    fresh.result();
  };
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "applied" });
  const committed = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.outcome === "completed");
  expect(committed.entries.slice(0, 2)).toMatchObject([
    { id: "history-gap:0", role: "notice", text: "Some messages from an earlier session are unavailable." },
    { id: "session-boundary:1", role: "session_boundary" },
  ]);
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  expect(db.query("SELECT native_id, delivered FROM protocol_chat_segments WHERE agent_id = ? AND ordinal = 0")
    .get(target.agentId)).toEqual({ native_id: oldNative, delivered: 1 });
});

test.each(["/CLEAR", "/clear/file", "/reset.md", "/new\\path"])("sends literal near-match %s", async (text) => {
  const { peer, welcome, ready } = await create();
  const request = freshSend(welcome, ready, text);
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  const query = await nextQuery();
  expect((await query.nextPrompt())?.message.content).toBe(text);
});

test("a failed preflight keeps the prior binding and armed token", async () => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const native = query.options.sessionId!;
  seedFreshHistory(native, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  fake.signIn = { state: "signed_out", label: "Signed out" };
  const draft = freshSend(welcome, armed);
  expect(await peer.command(draft)).toMatchObject({ status: "accepted" });
  expect(await settle(peer, draft.commandId)).toMatchObject({ status: "rejected", code: "SIGN_IN_REQUIRED" });
  const failed = await view(peer, frame => frame.revision > armed.revision && frame.turn?.outcome !== "running");
  expect(failed.freshIntentId).toBe(armed.freshIntentId);
  expect(failed.entries.some(({ role }) => role === "session_boundary")).toBe(false);
  expect(query.closed).toBe(false);
  expect(savedBinding(target.agentId)).toMatchObject({ native_id: native });
});

test("fresh rotation refuses transcript metadata from a different workspace", async () => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const old = query.options.sessionId!;
  seedFreshHistory(old, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  expect(savedBinding(target.agentId)).toMatchObject({ native_id: old, ordinal: 0 });
  fake.sessions.get(old)!.info.cwd = await mkdtemp(join(dir, "foreign-workspace-"));
  fake.onQuery = async fresh => {
    const prompt = (await fresh.nextPrompt())!;
    fresh.init();
    fresh.echo(prompt);
    fresh.result();
  };
  const request = freshSend(welcome, armed);
  expect(await peer.command(request)).toMatchObject({ status: "accepted" });
  expect(await settle(peer, request.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(savedBinding(target.agentId)).toMatchObject({ native_id: old, ordinal: 0 });
  expect(fake.queries).toHaveLength(1);
});

test.each(["verified", "foreign", "pruned after arming"] as const)("legacy stopped recovery requires the original saved transcript in the workspace (%s)", async (transcript) => {
  const { peer, query, idle, welcome, target } = await warmChat();
  const old = query.options.sessionId!;
  const unexpected = crypto.randomUUID();
  const request = freshSend(welcome, idle, "trigger outside reset");
  await peer.command(request);
  await query.nextPrompt();
  query.emit({ type: "conversation_reset", trigger: "clear", new_conversation_id: unexpected });
  await view(peer, frame => frame.state === "error");
  seedFreshHistory(old, 2, "verified ");
  seedFreshHistory(unexpected, 2, "unclaimed ");
  if (transcript === "foreign") fake.sessions.get(old)!.info.cwd = dir;
  await launch.stop();
  {
    using db = new Database(join(dir, "lanehouse.sqlite"));
    db.run("UPDATE protocol_chats SET stop_reason = NULL WHERE agent_id = ?", [target.agentId]);
  }
  await start();
  const restarted = await connect();
  const stopped = await watch(restarted.peer, target);
  expect(stopped.state).toBe("error");
  expect(!!stopped.canRecoverFresh).toBe(transcript !== "foreign");
  if (transcript === "verified") expect(stopped.message).toBe(
    "This Claude chat was stopped after its session or folder changed. Start a fresh session to continue here.");
  const arm = await restarted.peer.command(freshAction(restarted.welcome, stopped));
  if (transcript === "foreign") {
    expect(arm).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(savedBinding(target.agentId)).toMatchObject({ native_id: old, stopped: 1 });
    return;
  }
  expect(arm.status).toBe("applied");
  const armed = await view(restarted.peer, frame => !!frame.freshIntentId);
  const next = freshSend(restarted.welcome, armed);
  if (transcript === "pruned after arming") {
    expect(savedBinding(target.agentId)).toMatchObject({ native_id: old, ordinal: 0, stopped: 1 });
    fake.sessions.delete(old);
    fake.onQuery = async fresh => {
      const prompt = (await fresh.nextPrompt())!;
      fresh.init();
      fresh.echo(prompt);
      fresh.result();
    };
    expect(await restarted.peer.command(next)).toMatchObject({ status: "accepted" });
    expect(await settle(restarted.peer, next.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(savedBinding(target.agentId)).toMatchObject({ native_id: old, ordinal: 0, stopped: 1 });
    expect(fake.queries).toHaveLength(1);
    return;
  }
  expect(await restarted.peer.command(next)).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(1);
  const display = await view(restarted.peer, frame => frame.entries.some(({ role }) => role === "session_boundary"));
  expect(display.entries.some(({ text }) => text.startsWith("verified "))).toBe(true);
  expect(display.entries.some(({ text }) => text.startsWith("unclaimed "))).toBe(false);
  expect(fresh.options.sessionId).not.toBe(unexpected);
});

test("Stop during fresh preparation releases the intent for retry, and Stop after activation uses the admission generation", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const auth = fake.auth;
  const enteringPreflight = Promise.withResolvers<void>();
  const preflight = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
  fake.auth = () => {
    enteringPreflight.resolve();
    return preflight.promise;
  };
  try {
    const preparing = await peer.command(freshSend(welcome, armed));
    expect(preparing.status).toBe("accepted");
    await enteringPreflight.promise;
    const stop = command("chat.interrupt", { agentId: armed.agentId, sessionId: armed.sessionId,
      generation: armed.generation, turnId: preparing.result!.turnId!, force: true });
    expect(await peer.command({ ...stop, serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
    expect(fake.queries).toHaveLength(1);
  } finally {
    fake.auth = auth;
    preflight.resolve(await auth());
  }
  const retained = await watch(peer, { agentId: armed.agentId, sessionId: armed.sessionId });
  expect(retained.freshIntentId).toBe(armed.freshIntentId);
  expect(retained.entries.filter(({ role }) => role === "session_boundary")).toHaveLength(0);
  const sent = await peer.command(freshSend(welcome, retained));
  expect(sent.status).toBe("accepted");
  await nextQuery(1);
  const active = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.outcome === "running");
  expect(active.turn?.id).toBe(sent.result?.turnId);
  const stop = { ...command("chat.interrupt", { agentId: armed.agentId, sessionId: armed.sessionId,
    generation: armed.generation, turnId: sent.result!.turnId!, force: true }), serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(stop)).toMatchObject({ status: "applied" });
  const stopped = await view(peer, frame => frame.turn?.outcome === "cancelled");
  expect(stopped.entries.filter(({ role }) => role === "session_boundary")).toHaveLength(1);
});

test("fresh rotation retains a saved prompt behind a filtered transcript tail", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  const native = query.options.sessionId!;
  const [old] = seedFreshHistory(native, 1, "earliest ");
  fake.save(native, root, [old!, ...Array.from({ length: 500 }, () => ({
    ...old!, uuid: crypto.randomUUID(), message: { role: "user", content: [] },
  }))]);
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  expect(await peer.command(freshSend(welcome, armed))).toMatchObject({ status: "accepted" });
  await nextQuery(1);
  const latest = await view(peer, frame => frame.generation !== armed.generation);
  expect(latest.entries.some(({ role }) => role === "session_boundary")).toBe(true);
  let before = latest.history?.before;
  let reached = false;
  for (let read = 0; before && read < 23; read++) {
    const page = await freshPage(peer, latest, before);
    expect(page.gap).toBe(false);
    reached ||= page.entries.some(({ text }) => text === "earliest 0");
    before = page.history.before;
  }
  expect(reached).toBe(true);
  expect(before).toBeUndefined();
});

test("a clipped first fresh reply keeps the new session divider visible", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "old message ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  expect(await peer.command(freshSend(welcome, armed))).toMatchObject({ status: "accepted" });
  const fresh = await nextQuery(1);
  const prompt = (await fresh.nextPrompt())!;
  fresh.init();
  fresh.echo(prompt);
  fresh.final("long-first-reply", { type: "text", text: "x".repeat(17_000) });
  fresh.result();
  const finished = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.outcome === "completed");
  expect(finished.entries.find(({ role }) => role === "session_boundary")).toBeDefined();
  expect(finished.entries.some(({ text }) => text === "old message 0")).toBe(true);
});

test("an old Claude callback cannot attach a question to a preparing fresh turn", async () => {
  const { peer, query, idle, welcome } = await warmChat();
  seedFreshHistory(query.options.sessionId!, 1, "old ");
  expect(await peer.command(freshAction(welcome, idle))).toMatchObject({ status: "applied" });
  const armed = await view(peer, frame => !!frame.freshIntentId);
  const auth = fake.auth;
  const waiting = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
  fake.auth = () => waiting.promise;
  const send = await peer.command(freshSend(welcome, armed));
  expect(send.status).toBe("accepted");
  try {
    const answer = query.ask([{ question: "Old callback?", header: "Pick", multiSelect: false, options: [
      { label: "A", description: "First" }, { label: "B", description: "Second" },
    ] }]);
    expect(await Promise.race([answer, Bun.sleep(150).then(() => "held")])).toMatchObject({ behavior: "deny" });
  } finally {
    waiting.resolve(await auth());
    fake.auth = auth;
  }
  await nextQuery(1);
  const committed = await view(peer, frame => frame.generation !== armed.generation && frame.turn?.id === send.result?.turnId);
  expect(committed.requests).toBeUndefined();
  expect(committed.approvals).toBeUndefined();
});

test("git.probe answers over the socket with the folder's git state and respects the allow-list", async () => {
  const reader = new WireClient(launch);
  peers.add(reader);
  await reader.open();
  await reader.snapshot();
  const probeId = crypto.randomUUID();
  reader.send({ type: "git.probe", probeId, projectRoot: root });
  // The CI image has no git binary, and without one the probe's answer is "unavailable". The git states
  // themselves are covered in worktrees.test.ts; this test is about the socket path and the allow-list.
  const state = Bun.which("git") ? "not_repo" : "unavailable";
  expect(await reader.take("git.probe.result")).toEqual({ type: "git.probe.result", probeId, state, root });
  allow = false;
  const denied = crypto.randomUUID();
  reader.send({ type: "git.probe", probeId: denied, projectRoot: root });
  expect(await reader.take("git.probe.result")).toEqual({ type: "git.probe.result", probeId: denied, state: "unavailable" });
});

test.each(["reply", "stop", "failure", "exit"] as const)("an announced long retry survives the idle deadline and clears on %s", async (end) => {
  const { peer, send, target, welcome } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const running = await view(peer, (frame) => frame.turn?.delivered === true);
  const retry = { type: "system", subtype: "api_retry", error: "overloaded", error_status: 529,
    attempt: 3, max_retries: 10, retry_delay_ms: 15 * 60_000, uuid: crypto.randomUUID() };
  query.emit(retry);
  const waiting = await view(peer, (frame) => !!frame.retry);
  expect(waiting.status.value).toBe("working");
  expect(waiting.interrupt).toBe("available");
  expect(waiting.retry).toMatchObject({ turnId: running.turn!.id, reason: "overloaded",
    attempt: 3, maxAttempts: 10, retryAtMs: clock.now() + 15 * 60_000 });
  query.emit({ type: "system", subtype: "future_frame", session_id: crypto.randomUUID(), data: "private" });
  clock.advance(10 * 60_000 + 1);
  const other = await connect();
  expect((await watch(other.peer, target)).retry).toEqual(waiting.retry);
  expect(query.closed).toBe(false);
  if (end === "stop") {
    const stopped = peer.command({ ...command("chat.interrupt", { ...target, generation: waiting.generation,
      turnId: waiting.turn!.id }), serverLaunchId: welcome.serverLaunchId });
    expect((await view(peer, (frame) => frame.interrupt === "stopping")).retry).toBeUndefined();
    query.emit({ ...retry, attempt: 4 });
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
    expect(await stopped).toMatchObject({ status: "applied" });
  } else if (end === "reply") {
    query.final("resumed", { type: "text", text: "Resumed answer" });
    expect((await view(peer, (frame) => frame.entries.some(({ text }) => text === "Resumed answer"))).retry).toBeUndefined();
    query.result();
  } else if (end === "exit") query.exit();
  else query.result(true);
  expect((await view(peer, (frame) => !!frame.turn && frame.turn.outcome !== "running")).retry).toBeUndefined();
});

test("review F1: a new attempt after Claude starts thinking gets a fresh long retry", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  const running = await view(peer, (frame) => !!frame.turn?.delivered);
  const retry = { type: "system", subtype: "api_retry", error: "overloaded", attempt: 1, max_retries: 10 };
  query.emit({ ...retry, retry_delay_ms: 1000 });
  const first = await view(peer, (frame) => !!frame.retry);
  clock.advance(1500);
  query.partial({ type: "message_start", message: { id: "thinking", content: [] } });
  query.partial({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } });
  expect((await view(peer, (frame) => frame.revision > first.revision)).retry).toBeUndefined();
  query.emit({ ...retry, retry_delay_ms: 15 * 60_000 });
  const second = await view(peer, (frame) => frame.revision > first.revision && !!frame.retry);
  expect(second.retry).toMatchObject({ attempt: 1, retryAtMs: clock.now() + 15 * 60_000 });
  expect(second.retry?.key).not.toBe(first.retry?.key);
  clock.advance(11 * 60_000);
  const rewatch = await watch((await connect()).peer, target);
  expect(rewatch.turn).toMatchObject({ id: running.turn!.id, outcome: "running" });
});

test("review F2: Claude clears a limit without a reset only after a later successful turn", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
  const reached = await view(peer, (frame) => !!frame.usageLimit);
  query.result(true);
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).usageLimit).toEqual(reached.usageLimit);
  const later = await peer.command(send("Try again"));
  query.echo((await query.nextPrompt())!);
  query.final("reply", { type: "text", text: "Recovered" });
  query.result();
  expect((await view(peer, (frame) => frame.turn?.id === later.result?.turnId && frame.turn?.outcome === "completed")).usageLimit)
    .toBeUndefined();
});

test.each([
  ["compaction", { type: "system", subtype: "compact_boundary", uuid: crypto.randomUUID() }],
  ["usage limit", { type: "rate_limit_event", rate_limit_info: { status: "allowed" } }],
  ["unknown frame", { type: "system", subtype: "future_activity" }],
] as const)("review F5: same-session %s renews Claude idle time", async (_, activity) => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  query.init();
  query.echo((await query.nextPrompt())!);
  await view(peer, (frame) => !!frame.turn?.delivered);
  clock.advance(9 * 60_000);
  query.emit(activity);
  await drain();
  clock.advance(2 * 60_000);
  expect((await watch((await connect()).peer, target)).turn?.outcome).toBe("running");
});

test("review F4: pre-compaction output uses the recovered history on a large transcript", async () => {
  const nativeId = crypto.randomUUID();
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  fake.save(nativeId, root, [], 40 * 1024 * 1024);
  fake.compactedHistory.set(nativeId, [
    { ...base, type: "assistant", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_use", id: "before", name: "Read" }] } },
    { ...base, type: "user", uuid: crypto.randomUUID(), message: { content: [{ type: "tool_result", tool_use_id: "before",
      content: "Complete output before compaction" }] } },
    { ...base, type: "system", uuid: crypto.randomUUID(), message: undefined, compaction: { beforeTokens: 10 } },
  ]);
  expect(await readStepResult(fake, { agentId: crypto.randomUUID(), nativeId, delivered: 1, stopped: 0, stopReason: null,
    commandId: null, turnId: null, outcome: null }, root, "before")).toEqual({ text: "Complete output before compaction" });
});

test("a usage rejection survives the result, and an allowed warning clears it without preventing a send", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  await view(peer, (frame) => frame.turn?.delivered === true);
  const resetsAt = Math.ceil(clock.now() / 1000) + 3600;
  const rate = (status: string) => query.emit({ type: "rate_limit_event", uuid: crypto.randomUUID(),
    rate_limit_info: { status, rateLimitType: "five_hour", resetsAt } });
  rate("allowed_warning");
  query.final("answer", { type: "text", text: "First part" });
  expect((await view(peer, (frame) => frame.entries.some(({ text }) => text === "First part"))).usageLimit).toBeUndefined();
  rate("rejected");
  const reached = await view(peer, (frame) => !!frame.usageLimit);
  expect(reached.usageLimit).toEqual({ kind: "five_hour", resetsAtMs: resetsAt * 1000 });
  expect(reached.status.value).toBe("working");
  query.result(true);
  expect((await view(peer, (frame) => frame.turn?.outcome === "failed")).usageLimit).toEqual(reached.usageLimit);
  expect((await peer.command(send("During the limit"))).status).toBe("accepted");
  expect((await query.nextPrompt())?.message.content).toBe("During the limit");
  rate("allowed_warning");
  expect((await view(peer, (frame) => frame.revision > reached.revision && !frame.usageLimit)).usageLimit).toBeUndefined();
});

test("a live, repeated compaction event is one ordered notice and only uses validated counts", async () => {
  const { peer, send } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("before", { type: "text", text: "Before compaction" });
  const uuid = crypto.randomUUID();
  const boundary = { type: "system", subtype: "compact_boundary", uuid,
    compact_metadata: { trigger: "auto", pre_tokens: 768002, post_tokens: -1 } };
  query.emit(boundary);
  query.emit(boundary);
  query.final("after", { type: "text", text: "After compaction" });
  const live = await view(peer, (frame) => frame.entries.some(({ text }) => text === "After compaction"));
  expect(live.entries.map(({ text }) => text)).toEqual([
    "Hello", "Before compaction", "Conversation compacted · older messages stay readable here", "After compaction",
  ]);
  expect(live.entries.find(({ id }) => id === "compact:" + uuid)?.compaction).toEqual({ beforeTokens: 768002 });
});

test("a cold chat pages through a saved compaction once and can reach the older messages", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");
  const id = query.options.sessionId!;
  const base = { session_id: id, parent_tool_use_id: null, parent_agent_id: null };
  const messages = Array.from({ length: 130 }, (_, index) => ({
    ...base, type: "user" as const, uuid: crypto.randomUUID(), message: { content: `Prompt ${index}` },
  }));
  const marker = { ...base, type: "system" as const, uuid: crypto.randomUUID(), message: undefined,
    olderReadable: true as const, compaction: { beforeTokens: 768002, afterTokens: 126497 } };
  const summary = "This session is being continued from a previous conversation.";
  const output = "<local-command-stdout>Mode changed</local-command-stdout>";
  const user = (content: string) => ({ ...messages[0]!, uuid: crypto.randomUUID(), message: { content } });
  const internal = [{ ...user(summary), isCompactSummary: true }, { ...user(output), isCompletedLocalCommand: true }];
  const prompts = [user(summary), user(output)];
  fake.save(id, root, [...internal, ...prompts, ...messages.slice(26)]);
  fake.compactedHistory.set(id, [...messages.slice(0, 26), marker, ...internal, ...prompts, ...messages.slice(26)]);
  await launch.stop();
  await start();
  const { peer: cold } = await connect();
  const head = await watch(cold, target);
  const rows = [...head.entries];
  let before = head.history?.before;
  for (let i = 0; i < 10 && before; i++) {
    cold.send({ type: "chat.history", watchId: head.watchId, before });
    const page = await cold.take("chat.page");
    expect(page.gap).toBe(false);
    const existing = new Set(rows.map((row) => row.id));
    rows.unshift(...page.entries.filter((row) => !existing.has(row.id)));
    before = page.history.before;
  }
  expect(before).toBeUndefined();
  expect(rows.filter(({ compaction }) => !!compaction)).toEqual([expect.objectContaining({
    id: "compact:" + marker.uuid, text: "Conversation compacted · older messages stay readable here", compaction: marker.compaction,
  })]);
  expect(rows[0]?.text).toBe("Prompt 0");
  expect(rows.slice(25, 30).map(({ text }) => text)).toEqual([
    "Prompt 25", "Conversation compacted · older messages stay readable here", summary, output, "Prompt 26",
  ]);
  expect(rows.filter(({ text }) => text === summary || text === output).map(({ id }) => id)).toEqual(prompts.map(({ uuid }) => uuid));
});

test("saved internal user messages leave Peek and the last reply on the real answer", async () => {
  const nativeId = crypto.randomUUID();
  const binding = { agentId: crypto.randomUUID(), nativeId, commandId: null, turnId: null, outcome: null,
    delivered: 0, stopped: 0, stopReason: null };
  const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
  const user = (text: string) => ({ ...base, uuid: crypto.randomUUID(), type: "user" as const, message: { content: text } });
  const assistant = (text: string) => ({ ...base, uuid: crypto.randomUUID(), type: "assistant" as const,
    message: { id: crypto.randomUUID(), content: [{ type: "text", text }] } });
  const real = [user("A question"), assistant("A real reply")];
  const internal = [
    { ...user("This session is being continued from a previous conversation."), isCompactSummary: true },
    { ...user("<local-command-stdout>Mode changed</local-command-stdout>"), isCompletedLocalCommand: true },
  ];
  const transcript = [...real, user("[Request interrupted by user]"), ...internal, assistant("No response requested.")];
  fake.save(nativeId, root, transcript);
  const { readHistory, readPeekHistory } = await import("../src/agents/claude/timeline.ts");
  expect((await readHistory(fake, binding, root, clock.now, () => new Map())).lastReply()?.text).toBe("A real reply");
  expect(await readPeekHistory(fake, binding, root)).toMatchObject({ state: "ready", reply: { text: "A real reply" } });
});

test("a restart during retry and a reached limit clears their transient state and keeps delivery evidence", async () => {
  const { peer, send, target } = await create();
  await peer.command(send());
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  const id = query.options.sessionId!;
  query.init();
  query.echo(prompt);
  fake.save(id, root, [{ uuid: prompt.uuid!, type: "user", session_id: id,
    parent_tool_use_id: null, parent_agent_id: null, message: prompt.message }]);
  query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected",
    rateLimitType: "five_hour", resetsAt: Math.ceil(clock.now() / 1000) + 3600 } });
  query.emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error: "rate_limit",
    error_status: 429, retry_delay_ms: 30_000 });
  await view(peer, (frame) => !!frame.retry && !!frame.usageLimit && !!frame.turn?.delivered);
  await launch.stop();
  await start();
  const { peer: cold } = await connect();
  const reopened = await watch(cold, target);
  expect(reopened.turn?.outcome).toBe("cancelled");
  expect(reopened.retry).toBeUndefined();
  expect(reopened.usageLimit).toBeUndefined();
  expect(reopened.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["Hello"]);
  expect(fake.queries).toHaveLength(1);
});
