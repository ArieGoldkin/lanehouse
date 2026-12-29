import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { shownEffort } from "../../web/src/chats/effort.ts";
import { WorkspaceCommandCatalog } from "../src/agents/claude/command-catalog.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, WireClient } from "./wire-client.ts";

// Lanehouse's own new-chat default, Opus 5.5 at medium, and context windows kept
// per model, so the compaction point follows the model a chat runs. Every new Claude chat gets the default from
// Lanehouse itself; no settings file is read or written for it.

type View = Extract<ServerMessage, { type: "chat.view" }>;
let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;
let clock: FakeClock;
const peers = new Set<WireClient>();

test("folder probing and chat creation return the same canonical project for alias spellings", async () => {
  const alias = join(dir, "Alias");
  await symlink(root, alias);
  const peer = await WireClient.page(launch);
  peers.add(peer);
  await peer.open();
  await peer.snapshot();
  const alternativeCase = join(dir, basename(root).toUpperCase());
  for (const path of [alias, root, alias + "/", alternativeCase]) {
    const probeId = crypto.randomUUID();
    peer.send({ type: "git.probe", probeId, projectRoot: path });
    const result = await peer.take("git.probe.result");
    if (path === alternativeCase && !await realpath(path).catch(() => undefined)) {
      expect(result).toEqual({ type: "git.probe.result", probeId, state: "unavailable" });
      continue;
    }
    expect(result).toMatchObject({ probeId, root });
    const opened = await peer.command(command("session.open", { projectRoot: path, profile: "conversation", mode: "default" }));
    expect(opened).toMatchObject({ status: "applied", result: { projectRoot: root } });
  }
});

// The CLI's own list on one Mac (supportedModels, CLI 2.1.353), trimmed: Default resolves to Opus 5.5 in the
// list, but a CLI started with no --model runs the user's settings model.
const level = ["low", "medium", "high"] as ("low" | "medium" | "high")[];
const cliModels = [
  { value: "default", displayName: "Default (recommended)", resolvedModel: "claude-opus-5-5", description: "",
    supportsEffort: true, supportedEffortLevels: level, supportsAutoMode: true },
  { value: "opus", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5", description: "", supportsEffort: true,
    supportedEffortLevels: level, supportsAutoMode: true },
  { value: "fable", displayName: "Fable 5.2", resolvedModel: "claude-fable-5-2", description: "", supportsEffort: true,
    supportedEffortLevels: level, supportsAutoMode: true },
  { value: "sonnet", displayName: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5", description: "", supportsEffort: true,
    supportedEffortLevels: level, supportsAutoMode: true },
];

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-default-model-")));
  root = await mkdtemp(join(dir, "workspace-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  clock = new FakeClock();
  offer(cliModels);
  await start();
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  ports?.release();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start() {
  launch = await startServer({
    stateDir: dir, webRoot: dir, holder: new FakeHolder(), ...ports.range,
    commands: { claude: fake, chatClock: clock, workspaceAllowed: () => true,
      resolveProfile: () => ({ profileId: "fixture", argv: ["/fake/terminal-agent"] }) },
  });
}

// The model list every CLI (and the workspace probe) reports; undefined: none at all.
function offer(models: readonly unknown[] | undefined) {
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => models });
  };
  const usage = fake.onQuery;
  fake.onQuery = (query) => {
    usage?.(query);
    Object.assign(query, { supportedModels: async () => models });
  };
}

// Each reading reports one more token than the last, so a test can tell a turn's own reading from an older one.
let readings = 0;
function reading(used: number, limit: number) {
  const listed = fake.onProbe;
  fake.onQuery = (query) => {
    listed?.(query);
    query.getContextUsage = async () => ({ totalTokens: used + ++readings, maxTokens: limit, autoCompactThreshold: limit - 33_000 });
  };
}

async function connect() {
  const peer = new WireClient(launch, true, 4000);
  peers.add(peer);
  const welcome = await peer.open();
  await peer.snapshot();
  return { peer, welcome };
}

function view(peer: WireClient, predicate: (view: View) => boolean) {
  return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && predicate(frame));
}

async function watch(peer: WireClient, target: { sessionId: string; agentId: string }) {
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...target, watchId });
  return view(peer, (frame) => frame.watchId === watchId && frame.state !== "loading");
}

async function create(projectRoot = root) {
  const { peer, welcome } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot, profile: "conversation" }));
  expect(ack.status).toBe("applied");
  const target = { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  let generation = (await watch(peer, target)).generation;
  const seen = new Set<string>();
  const shown = () => watch(peer, target);
  // The view once the model list has loaded.
  const listed = async () => {
    for (let tries = 0; tries < 200; tries++) {
      const frame = await shown();
      if (frame.availableModels?.length) return frame;
      await Bun.sleep(5);
    }
    throw new Error("the model list never loaded");
  };
  const configure = (patch: { model: string } | { effort: "default" | "low" | "medium" | "high" }) => peer.command({
    ...command("chat.configure", { ...target, generation, ...patch }), serverLaunchId: welcome.serverLaunchId,
  });
  let turnId: string | undefined;
  let used = 0;
  // A send as the browser builds it, at the level the chat's view shows (shownEffort).
  const send = async (text: string) => {
    const current = await shown();
    const effort = shownEffort(current.settings, current.selectedModel, current.availableModels);
    const ack = await peer.command({ ...command("chat.send", { effort, ...target, generation, text }), serverLaunchId: welcome.serverLaunchId });
    turnId = ack.result?.turnId;
    return ack;
  };
  // Answers the last send's prompt on `query` as `model`, with the window it reports, and waits for its reading.
  const answer = async (query: FakeQuery, model: string, window?: number) => {
    const prompt = (await query.nextPrompt())!;
    query.emit({ type: "system", subtype: "init", cwd: projectRoot, model });
    query.echo(prompt);
    query.partial({ type: "message_start", message: { id: `reply-${prompt.uuid}`, model } });
    query.final(`reply-${prompt.uuid}`, { type: "text", text: "OK" });
    query.emit({ type: "result", subtype: "success", ...(window && { modelUsage: { [model]: { contextWindow: window } } }) });
    const done = await view(peer, (frame) => frame.turn?.id === turnId && frame.turn?.outcome === "completed"
      && (frame.context?.used ?? 0) > used);
    used = done.context!.used;
    return done;
  };
  // The idle limit ends the CLI; the next send resumes the conversation on a new one.
  const release = async (query: FakeQuery) => {
    fake.save(query.options.sessionId ?? query.options.resume!, projectRoot, []);
    clock.advance(300_000);
    seen.add(generation);
    generation = (await view(peer, (frame) => !seen.has(frame.generation))).generation;
    expect(query.closed).toBe(true);
  };
  return { peer, welcome, target, shown, listed, configure, send, answer, release };
}

test("a new Claude chat starts on Opus at medium, set by Lanehouse, and its first send carries both", async () => {
  const chat = await create();
  const ready = await chat.listed();
  expect(ready.settings).toEqual({ model: "opus", effort: "medium" });
  expect(ready.selectedModel?.label).toStartWith("Opus 5.5");
  expect((await chat.send("Hello")).status).toBe("accepted");
  const query = await fake.liveQuery(0);
  expect(query.options).toMatchObject({ model: "opus", effort: "medium" });
  expect(query.options.settings).not.toHaveProperty("maxEffortLevel");
  expect((await query.nextPrompt())?.message.content).toBe("Hello");
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
});

test("Claude reports unfamiliar effort names alongside its supported levels, including through an alias", async () => {
  const supportedEffortLevels = ["high", "future-level", "low", "ultra", "future-level"];
  offer([
    ...cliModels.map((model) => model.value === "opus" ? { ...model, supportedEffortLevels: undefined } : model),
    { ...cliModels[1]!, value: "claude-opus-5-5", supportedEffortLevels },
  ]);
  const chat = await create();
  expect((await chat.listed()).selectedModel).toMatchObject({
    effortLevels: ["high", "low"], unavailableEffortLevels: ["future-level", "ultra"],
  });
});

test("many unfamiliar effort names leave a bounded list with a visible overflow marker", async () => {
  const unfamiliar = Array.from({ length: 12 }, (_, index) => `future-${index}-${"é".repeat(24)}`);
  offer(cliModels.map((model) => model.value === "opus"
    ? { ...model, supportedEffortLevels: ["high", ...unfamiliar] }
    : model));
  const chat = await create();
  const { selectedModel } = await chat.listed();
  expect(selectedModel?.effortLevels).toEqual(["high"]);
  expect(selectedModel?.unavailableEffortLevels).toEqual([...unfamiliar.slice(0, 3), "…"]);
});

test("in a fresh project whose model list has not loaded, the default medium is sent, not refused", async () => {
  offer(undefined);
  const chat = await create();
  const ready = await chat.shown();
  expect(ready.availableModels ?? []).toEqual([]);
  expect(ready.settings).toEqual({ model: "opus", effort: "medium" });
  // The browser shows and sends the default's own level while no list can confirm it.
  expect(shownEffort(ready.settings, ready.selectedModel, ready.availableModels)).toBe("medium");
  expect((await chat.send("First message")).status).toBe("accepted");
  const query = await fake.liveQuery(0);
  expect(query.options).toMatchObject({ model: "opus", effort: "medium" });
  const prompt = (await query.nextPrompt())!;
  expect(prompt.message.content).toBe("First message");
  query.init();
  query.echo(prompt);
  query.result();
  const done = await view(chat.peer, (frame) => frame.turn?.outcome !== undefined && frame.turn.outcome !== "running");
  expect(done.turn?.outcome).toBe("completed");
  expect(done.entries.filter(({ role }) => role === "notice")).toEqual([]);
});

test("the first Opus Medium prompt still goes out when the model list arrives during the ceiling wait", async () => {
  offer(undefined);
  const applying = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<void>();
  fake.onQuery = (query) => {
    Object.assign(query, { supportedModels: async () => [{ value: "default", displayName: "Default", description: "" }] });
    const apply = query.applyFlagSettings.bind(query);
    query.applyFlagSettings = async (settings) => {
      applying.resolve();
      await confirmed.promise;
      await apply(settings);
    };
  };
  const chat = await create();
  const ready = await chat.shown();
  expect(ready.availableModels ?? []).toEqual([]);
  expect(shownEffort(ready.settings, ready.selectedModel, ready.availableModels)).toBe("medium");
  const accepted = await chat.send("First message");
  expect(accepted.status).toBe("accepted");
  const query = await fake.liveQuery(0);
  await applying.promise;
  expect(query.options).toMatchObject({ model: "opus", effort: "medium" });
  query.init();
  const listed = await view(chat.peer, (frame) => !!frame.availableModels?.length);
  expect(listed.availableModels?.map(({ id }) => id)).toEqual(["default"]);
  expect(listed.selectedModel?.effortLevels ?? []).toEqual([]);
  confirmed.resolve();
  const prompt = await query.nextPrompt();
  expect(prompt?.message.content).toBe("First message");
  expect(query.flagChanges).toEqual([{ effortLevel: "medium", maxEffortLevel: "medium" }]);
  query.echo(prompt!);
  query.result();
  const done = await view(chat.peer, (frame) => frame.turn?.id === accepted.result?.turnId && frame.turn?.outcome === "completed");
  expect(done.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["First message"]);
  expect(fake.queries).toHaveLength(1);
});

test("a new chat starts at 80% of a 1M window another chat measured, from its first CLI start", async () => {
  reading(10_000, 400_000);
  const first = await create();
  await first.listed();
  expect((await first.send("Measure")).status).toBe("accepted");
  await first.answer(await fake.liveQuery(0), "claude-opus-5-5", 1_000_000);
  // Once measured, the menu names the window: "Opus 5.5 1M" (Default, Claude Code's own model, never gets one).
  const named = await first.listed();
  expect(named.selectedModel?.label).toBe("Opus 5.5 1M");
  expect(named.availableModels?.map(({ id, label }) => [id, label])).toEqual([["default", "Default (recommended)"],
    ["opus", "Opus 5.5 1M"], ["fable", "Fable 5.2"], ["sonnet", "Sonnet 5.5"]]);
  // A fresh project: its folder has no model list yet, but the model is Lanehouse's default (opus).
  offer(undefined);
  reading(10_000, 800_000);
  const fresh = await mkdtemp(join(dir, "fresh-"));
  const second = await create(fresh);
  expect((await second.send("Hello")).status).toBe("accepted");
  const query = await fake.liveQuery(1);
  expect(query.options.model).toBe("opus");
  expect(query.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
});

test("a switch keeps each model's window for the chat; Default keeps the one of the model it ran", async () => {
  reading(10_000, 400_000);
  const chat = await create();
  await chat.listed();
  // Claude Code's own setting runs Fable here (the user's settings), not the list's resolved Default (Opus).
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const first = await fake.liveQuery(0);
  expect(first.options.model).toBeUndefined();
  await chat.answer(first, "claude-fable-5-2", 1_000_000);
  await chat.release(first);
  expect((await chat.configure({ model: "sonnet" })).status).toBe("applied");
  expect((await chat.send("On Sonnet")).status).toBe("accepted");
  const second = await fake.liveQuery(1);
  await chat.answer(second, "claude-sonnet-5-5", 200_000);
  await chat.release(second);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("Back on the setting")).status).toBe("accepted");
  const third = await fake.liveQuery(2);
  expect(third.options.model).toBeUndefined();
  expect(third.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
});

test("a switch to a model with another compaction point restarts the running CLI on the next send, resuming", async () => {
  reading(10_000, 400_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const first = await fake.liveQuery(0);
  await chat.answer(first, "claude-fable-5-2", 1_000_000);
  await chat.release(first);
  expect((await chat.configure({ model: "sonnet" })).status).toBe("applied");
  expect((await chat.send("On Sonnet")).status).toBe("accepted");
  const sonnet = await fake.liveQuery(1);
  await chat.answer(sonnet, "claude-sonnet-5-5", 200_000);
  fake.save(sonnet.options.sessionId ?? sonnet.options.resume!, root, []);
  // The next send on Sonnet keeps this CLI (its window is now known: 160k), then Default's is 800k.
  expect((await chat.send("Sonnet again")).status).toBe("accepted");
  const restartedForSonnet = await fake.liveQuery(2);
  await chat.answer(restartedForSonnet, "claude-sonnet-5-5", 200_000);
  expect(restartedForSonnet.options.settings).toMatchObject({ autoCompactWindow: 160_000 });
  fake.save(restartedForSonnet.options.resume ?? restartedForSonnet.options.sessionId!, root, []);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  const pending = await chat.shown();
  // The meter's reading is still Sonnet's: the change waits for the next message.
  expect(pending.context?.model).toBe("sonnet");
  expect((await chat.send("Back on the setting")).status).toBe("accepted");
  const restarted = await fake.liveQuery(3);
  expect(restartedForSonnet.closed).toBe(true);
  expect(restarted.options.resume).toBe(restartedForSonnet.options.resume ?? restartedForSonnet.options.sessionId);
  expect(restarted.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
});

test("going back to Claude Code's setting restarts the CLI; it never asks the running one for 'the default model'", async () => {
  reading(10_000, 800_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.send("Measure Opus")).status).toBe("accepted");
  const measuring = await fake.liveQuery(0);
  await chat.answer(measuring, "claude-opus-5-5", 1_000_000);
  await chat.release(measuring);
  // This CLI starts with Opus's window, and the list resolves Default to Opus too: no window change asks for a
  // restart, only the model does.
  expect((await chat.send("On Opus")).status).toBe("accepted");
  const opus = await fake.liveQuery(1);
  expect(opus.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
  await chat.answer(opus, "claude-opus-5-5", 1_000_000);
  const session = opus.options.resume!;
  fake.save(session, root, []);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const restarted = await fake.liveQuery(2);
  expect(opus.modelChanges).toEqual([]);
  expect(opus.closed).toBe(true);
  expect(restarted.options.model).toBeUndefined();
  expect(restarted.options.resume).toBe(session);
});

// A model list without "opus" (another provider's ids) never leaves a chat on a model it cannot send to.
const withoutOpus = cliModels.filter(({ value }) => value !== "opus");

test("with a list that lacks opus, a chat falls back to Claude Code's setting and its sends go out", async () => {
  offer(withoutOpus);
  // Opened before its list is known: saved on the default, which falls back once the list shows no opus.
  const early = await create();
  const shown = await early.listed();
  expect(shown.settings).toBeUndefined();
  expect((await early.send("Hello")).status).toBe("accepted");
  const query = await fake.liveQuery(0);
  expect(query.options.model).toBeUndefined();
  expect(query.options.effort).toBeUndefined();
  // Opened once the list is known: no default saved at all.
  const later = await create();
  expect((await later.shown()).settings).toBeUndefined();
});

test("a chat that started on the default before its list loaded moves to Claude Code's setting once the list lacks opus", async () => {
  // No list for the folder; the chat's own CLI then reports one without opus.
  fake.onProbe = (query) => { Object.assign(query, { supportedModels: async () => undefined }); };
  fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => withoutOpus }); };
  const chat = await create();
  expect((await chat.shown()).settings).toEqual({ model: "opus", effort: "medium" });
  expect((await chat.send("Before the list")).status).toBe("accepted");
  const first = await fake.liveQuery(0);
  expect(first.options).toMatchObject({ model: "opus", effort: "medium" });
  await chat.answer(first, "claude-opus-5-5");
  fake.save(first.options.sessionId!, root, []);
  // The list has no opus: the chat now shows Claude Code's setting, and its next send restarts on it, resuming.
  const fallen = await chat.listed();
  expect(fallen.settings).toBeUndefined();
  expect((await chat.send("After the list")).status).toBe("accepted");
  const second = await fake.liveQuery(1);
  expect(first.closed).toBe(true);
  expect(second.options.model).toBeUndefined();
  expect(second.options.effort).toBeUndefined();
  expect(second.options.resume).toBe(first.options.sessionId);
});

test("going back to Claude Code's model while the CLI runs its own turn says so, and keeps the draft", async () => {
  reading(10_000, 800_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.send("On Opus")).status).toBe("accepted");
  const opus = await fake.liveQuery(0);
  await chat.answer(opus, "claude-opus-5-5", 1_000_000);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  opus.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await chat.send("Keep this draft")).status).toBe("accepted");
  const failed = await view(chat.peer, (frame) => frame.entries.some(({ role, text }) => role === "notice" && text.includes("Claude Code's own model")));
  expect(failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Going back to Claude Code's own model needs Claude to restart, which would stop the turn it is running on its own. "
      + "Send again when it finishes. Your draft was kept.",
  ]);
  expect(opus.closed).toBe(false);
  expect(opus.modelChanges).toEqual([]);
});

// Seen with a real CLI: a resumed session keeps the model it last ran, so a restart with no --model ran Sonnet or Opus,
// never the user's settings model. Measured on CLI 2.1.353: a fresh CLI with no --model and no prompt reports that model
// in getContextUsage (claude-fable-5-2 here), with no model call; a resumed one reports the session's. The folder's model
// probe asks, and "Claude Code's setting" passes that model by name.
function settingsModel(model: string) {
  const listed = fake.onProbe;
  fake.onProbe = (query) => {
    listed?.(query);
    query.getContextUsage = async () => ({ totalTokens: 0, maxTokens: 200_000, model } as never);
  };
}

test("Claude Code's setting runs the model the CLI reports from the user's settings, also after another model ran", async () => {
  settingsModel("claude-fable-5-2");
  reading(10_000, 800_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.send("On Opus")).status).toBe("accepted");
  const opus = await fake.liveQuery(0);
  await chat.answer(opus, "claude-opus-5-5", 1_000_000);
  fake.save(opus.options.sessionId!, root, []);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const restarted = await fake.liveQuery(1);
  expect(restarted.options.resume).toBe(opus.options.sessionId);
  expect(restarted.options.model).toBe("claude-fable-5-2");
  expect(opus.modelChanges).toEqual([]);
});

test("a chat on Claude Code's setting starts with the window measured for the settings model", async () => {
  settingsModel("claude-fable-5-2");
  reading(10_000, 400_000);
  const first = await create();
  await first.listed();
  expect((await first.configure({ model: "fable" })).status).toBe("applied");
  expect((await first.send("Measure Fable")).status).toBe("accepted");
  await first.answer(await fake.liveQuery(0), "claude-fable-5-2", 1_000_000);
  const second = await create();
  await second.listed();
  expect((await second.configure({ model: "default" })).status).toBe("applied");
  expect((await second.send("Hello")).status).toBe("accepted");
  const query = await fake.liveQuery(1);
  // A fresh session: no --model needed, Claude Code applies its setting itself.
  expect(query.options.model).toBeUndefined();
  expect(query.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
});

// The settings model a folder's probe reports is that folder's only.
async function catalogFor(cliFor: (cwd: string) => { model?: string; fails?: boolean }) {
  const probeFake = new FakeClaude();
  const clock = new FakeClock(0);
  probeFake.onProbe = (query) => {
    const cli = cliFor(String(query.options.cwd));
    query.initializationResult = async () => ({ commands: [], models: [], agents: [], output_style: "default",
      available_output_styles: [], account: {} }) as never;
    Object.assign(query, { supportedModels: async () => cliModels });
    query.getContextUsage = async () => {
      if (cli.fails) throw new Error("getContextUsage failed");
      return { totalTokens: 0, maxTokens: 1_000_000, ...(cli.model && { model: cli.model }) } as never;
    };
  };
  const catalog = new WorkspaceCommandCatalog(probeFake, clock, () => true);
  let order = 0;
  const probe = async (cwd: string, refresh?: boolean) => {
    const index = probeFake.probes.length;
    catalog.request({}, { cwd, order: order++, ...(refresh !== undefined && { refresh }), eligible: () => true, verify: async () => true });
    await probeFake.probe(index);
    for (let tries = 0; tries < 50 && catalog.active; tries++) await new Promise<void>((resolve) => setTimeout(resolve, 2));
  };
  return { catalog, probe, clock };
}

test("a folder whose probe reported no settings model gets none, never another folder's", async () => {
  const other = await mkdtemp(join(dir, "other-"));
  const { catalog, probe } = await catalogFor((cwd) => cwd === root ? { model: "claude-fable-5-2" } : { fails: true });
  try {
    await probe(root);
    await probe(other);
    expect(catalog.settingsModel(root)).toBe("claude-fable-5-2");
    expect(catalog.settingsModel(other)).toBeUndefined();
  } finally {
    await catalog.close();
  }
});

test("a refresh whose model question fails keeps the folder's settings model", async () => {
  let fails = false;
  const { catalog, probe, clock } = await catalogFor(() => fails ? { fails: true } : { model: "claude-fable-5-2" });
  try {
    await probe(root);
    expect(catalog.settingsModel(root)).toBe("claude-fable-5-2");
    fails = true;
    // A refresh well within the cache's retention, as a chat's watch asks for one.
    clock.advance(60_000);
    await probe(root, true);
    expect(catalog.models(root)?.latest.length).toBeGreaterThan(0);
    expect(catalog.settingsModel(root)).toBe("claude-fable-5-2");
  } finally {
    await catalog.close();
  }
});

test("when the probe cannot say its model, a chat on Claude Code's setting resumes as before, with no --model", async () => {
  fake.onProbe = (query) => {
    Object.assign(query, { supportedModels: async () => cliModels });
    query.getContextUsage = async () => { throw new Error("getContextUsage failed"); };
  };
  reading(10_000, 800_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.send("On Opus")).status).toBe("accepted");
  const opus = await fake.liveQuery(0);
  await chat.answer(opus, "claude-opus-5-5", 1_000_000);
  fake.save(opus.options.sessionId!, root, []);
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const restarted = await fake.liveQuery(1);
  expect(restarted.options.resume).toBe(opus.options.sessionId);
  expect(restarted.options.model).toBeUndefined();
});

// Measured on CLI 2.1.353: with an "opus[1m]" setting a fresh CLI reports the bare "claude-opus-5-5". A chat
// on Claude Code's setting that already ran the 1M variant keeps that variant's window, not the bare id's.
test("Claude Code's setting keeps the [1m] window the chat measured over the bare id the CLI reports", async () => {
  settingsModel("claude-opus-5-5");
  reading(10_000, 400_000);
  // Another chat measured the standard variant at 200k.
  const standard = await create();
  await standard.listed();
  expect((await standard.send("Standard")).status).toBe("accepted");
  await standard.answer(await fake.liveQuery(0), "claude-opus-5-5", 200_000);
  const chat = await create();
  await chat.listed();
  expect((await chat.configure({ model: "default" })).status).toBe("applied");
  expect((await chat.send("On the setting")).status).toBe("accepted");
  const first = await fake.liveQuery(1);
  await chat.answer(first, "claude-opus-5-5[1m]", 1_000_000);
  await chat.release(first);
  expect((await chat.send("Again")).status).toBe("accepted");
  const resumed = await fake.liveQuery(2);
  expect(resumed.options.settings).toMatchObject({ autoCompactWindow: 800_000 });
});
