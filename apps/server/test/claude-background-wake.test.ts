import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { projectHistory } from "../src/agents/claude/timeline.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import recordings from "./fixtures/background-wake.json";
import { command } from "./wire-client.ts";

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
function events(name: keyof typeof recordings) {
  const frames = recordings[name].events as { kind: string; value: Record<string, unknown> }[];
  let replay = JSON.stringify(frames);
  for (const { kind, value } of frames) if (kind === "sent") replay = replay.replaceAll(value.uuid as string, Bun.randomUUIDv7());
  return JSON.parse(replay) as typeof frames;
}
const session = "00000000-0000-4000-8000-000000000001";
const saved = (name: keyof typeof recordings, nativeId = session) => recordings[name].saved.map((row) => ({
  ...row, session_id: nativeId, parent_agent_id: null,
})) as SessionMessage[];
const defaultNotice = "Background work finished.";
const monitorNotice = "A watched command reported something.";

let dir: string;
let root: string;
let store: StateStore;
let commands: CommandService;
let fake: FakeClaude;
let clock: FakeClock;
let launchId: string;
const context = { canControl: () => false };

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lh-wake-")));
  root = await mkdtemp(join(dir, "workspace-"));
  fake = new FakeClaude();
  clock = new FakeClock();
  start();
});

function start() {
  store = new StateStore(dir);
  launchId = crypto.randomUUID();
  commands = new CommandService(store, new HolderProjection(store), launchId, { claude: fake, chatClock: clock, claudeChatDefaults: {} });
}

afterEach(async () => {
  await commands.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function emit(query: FakeQuery, frames: ReturnType<typeof events>) {
  for (const { kind, value } of frames) if (kind === "frame") query.emit(value.subtype === "init" ? { ...value, cwd: root } : value);
}

async function open(name: keyof typeof recordings, through: number) {
  const { result } = await commands.run(command("session.open", { projectRoot: root, profile: "conversation" }), context);
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const watchId = crypto.randomUUID();
  const view = () => commands.chatView({ ...target, watchId })!;
  const run = (text: string, id: string) => commands.run({ ...command("chat.send", {
    ...target, generation: view().generation, text, effort: "default", approvals: true,
  }, id), serverLaunchId: launchId }, context);
  const frames = events(name);
  expect((await run("Initial prompt", frames[0]!.value.uuid as string)).status).toBe("accepted");
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  emit(query, frames.slice(1, through));
  await drain();
  const nativeId = query.options.sessionId!;
  return { target, view, run, query, frames, prompt, nativeId };
}

test("recorded background wake shows a tool approval, live status and an unread reply", async () => {
  const { target, view, query, frames, nativeId } = await open("approval", 15);
  const previous = store.get("session", target.sessionId)?.latestReply?.turnId;
  emit(query, frames.slice(15, 22));
  await drain();
  expect(view().turn?.outcome).toBe("running");
  expect(store.get("agent", target.agentId)?.activeTurnId).toBe(view().turn?.id);
  expect(view().entries.filter((row) => row.role === "notice").map((row) => row.text)).toEqual(["Check the fixture finished."]);
  const { input, tool, toolUseID } = frames[22]!.value;
  const approval = query.options.canUseTool!(tool as string, input as Record<string, unknown>, {
    signal: new AbortController().signal, toolUseID,
  } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  await drain();
  const request = view().approvals?.[0];
  expect(request).toBeDefined();
  expect(view().status.value).toBe("waiting_approval");
  expect(await commands.run({ ...command("approval.decide", { ...target, generation: view().generation,
    requestId: request!.id, revision: request!.revision, decision: "allow_once", }), serverLaunchId: launchId }, context)).toMatchObject({ status: "applied" });
  expect(await approval).toMatchObject({ behavior: "allow" });
  fake.save(nativeId, root, saved("approval", nativeId));
  emit(query, frames.slice(23));
  await drain();
  expect(view().turn?.outcome).toBe("completed");
  expect(view().entries.some((row) => row.role === "tool" && row.tool?.status === "succeeded")).toBe(true);
  expect(store.get("session", target.sessionId)?.latestReply).toMatchObject({ turnId: view().turn?.id, seen: false });
  expect(view().turn?.id).not.toBe(previous);
});

test("recorded simultaneous completions have one wake and no unread stamp for the zero-work result", async () => {
  const { target, view, query, frames } = await open("twoTasks", 19);
  const previous = store.get("session", target.sessionId)?.latestReply?.turnId;
  emit(query, frames.slice(19, 28));
  await drain();
  expect(view().turn?.outcome).toBe("running");
  expect(view().entries.filter(({ role }) => role === "notice")).toHaveLength(0);
  expect(store.get("session", target.sessionId)?.latestReply?.turnId).toBe(previous);
  emit(query, frames.slice(28));
  await drain();
  expect(view().turn?.outcome).toBe("completed");
  expect(view().entries.filter(({ role }) => role === "notice")).toHaveLength(1);
});

test("recorded monitor init opens a wake before its result and renews the hour on completion", async () => {
  const { view, query, frames } = await open("monitor", 58);
  clock.advance(299_999);
  emit(query, frames.slice(58, 69));
  await drain();
  expect(view().turn?.outcome).toBe("running");
  expect(view().entries.some(({ role, text }) => role === "notice" && text === monitorNotice)).toBe(true);
  clock.advance(1);
  expect(query.closed).toBe(false);
  emit(query, frames.slice(69));
  await drain();
  expect(view().turn?.outcome).toBe("completed");
  clock.advance(3_599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  expect(query.closed).toBe(true);
});

test("recorded wake absorbs the already pushed message exactly once and shows the wake before the echo", async () => {
  const { view, query, frames, run } = await open("absorbed", 14);
  const id = frames[20]!.value.uuid as string;
  const receipt = await run("Second prompt", id);
  expect(receipt.status).toBe("accepted");
  expect(await query.nextPrompt()).toMatchObject({ uuid: id });
  emit(query, frames.slice(14, 25));
  await drain();
  expect(store.receipt(id)?.receipt.status).toBe("accepted");
  expect(view().entries.some(({ text }) => text === "Check the fixture finished.")).toBe(true);
  emit(query, frames.slice(25));
  await drain();
  const rows = view().entries;
  expect(rows.filter((row) => row.id === id)).toHaveLength(1);
  expect(rows.findIndex(({ role }) => role === "notice")).toBeLessThan(rows.findIndex((row) => row.id === id));
  expect(store.receipt(id)?.receipt.status).toBe("applied");
  expect(view().turn).toMatchObject({ id: receipt.result!.turnId, outcome: "completed" });
});

test("a separate wake result leaves the held send pending until its echo, even without an intervening idle", async () => {
  const { view, query, frames, run } = await open("absorbed", 14);
  const id = frames[20]!.value.uuid as string;
  const receipt = await run("Second prompt", id);
  expect(receipt.status).toBe("accepted");
  await query.nextPrompt();
  emit(query, frames.slice(14, 25));
  query.emit({ type: "result", subtype: "success", num_turns: 1 });
  await drain();
  expect(store.receipt(id)?.receipt.status).toBe("accepted");
  emit(query, frames.slice(25));
  await drain();
  const rows = view().entries;
  expect(rows.find(({ role }) => role === "notice")?.turnId).not.toBe(receipt.result!.turnId);
  expect(rows.find((row) => row.id === id)).toMatchObject({ turnId: receipt.result!.turnId, streaming: false });
  expect(store.receipt(id)?.receipt.status).toBe("applied");
});

test("recorded Stop closes a wake with held input before the held prompt can start", async () => {
  const { target, view, query, frames, run } = await open("stop", 45);
  const id = frames[61]!.value.uuid as string;
  expect(frames.find(({ kind }) => kind === "interrupt answered")?.value.still_queued).toEqual([id]);
  expect((await run("Keep my draft", id)).status).toBe("accepted");
  await query.nextPrompt();
  emit(query, frames.slice(45, 66));
  await drain();
  const turnId = view().turn!.id;
  expect(view().entries.some(({ text }) => text === "Check the fixture finished.")).toBe(true);
  expect(await commands.run({ ...command("chat.interrupt", { ...target, generation: view().generation, turnId }),
    serverLaunchId: launchId }, context)).toMatchObject({ status: "applied" });
  expect(query.closed).toBe(true);
  expect(query.interrupts).toBe(0);
  emit(query, frames.slice(68));
  await drain();
  expect(store.receipt(id)?.receipt.status).toBe("outcome_unknown");
  expect(view().turn?.outcome).toBe("cancelled");
  expect(view().entries.filter((row) => row.id === id)).toHaveLength(0);
});

test.each([
  ["approval", 1], ["twoTasks", 1], ["inside", 0], ["absorbed", 1], ["monitor", 1], ["stop", 1],
] as const)("recorded history %s uses one safe wake row for each standalone wake", (name, count) => {
  const messages = saved(name);
  const marker = messages.find((row) => "origin" in row);
  const rows = projectHistory(messages, 0, {
    agentId: "fixture", nativeId: session, stopped: 0, stopReason: null, delivered: 1,
    commandId: messages[0]!.uuid, turnId: messages[0]!.uuid, outcome: "completed",
  }, Date.now, () => new Map()).rows;
  expect(rows.filter((row) => row.role === "user").some((row) => row.text.includes("<task-notification>"))).toBe(false);
  const notices = rows.filter((row) => row.role === "notice" && [defaultNotice, "Check the fixture finished.", monitorNotice].includes(row.text));
  expect(notices).toHaveLength(count);
  if (count) expect(notices[0]?.id).toBe(marker?.uuid);
});

test("paging can match the live notice by either recorded task when a saved page starts in the batch", () => {
  const history = saved("twoTasks");
  const markers = history.filter((row) => "origin" in row);
  const second = markers[1]!;
  const key = (second as SessionMessage & { origin: { runId: string } }).origin.runId;
  const live = crypto.randomUUID();
  const offset = history.indexOf(second);
  const page = projectHistory(history.slice(offset), offset, {
    agentId: "fixture", nativeId: session, stopped: 0, stopReason: null, delivered: 1,
    commandId: null, turnId: null, outcome: "completed",
  }, Date.now, () => new Map(), false, undefined, (runId) => runId === key ? live : undefined);
  expect(page.rows.filter((row) => row.role === "notice").map(({ id }) => id)).toEqual([live]);
  expect(page.origin(live)).toEqual({ offset, uuid: second.uuid });
});

test("restart rebuilds the monitor notice and its replies once from saved history", async () => {
  const { target, nativeId, view, query, frames } = await open("monitor", 58);
  const history = saved("monitor", nativeId);
  fake.save(nativeId, root, history);
  emit(query, frames.slice(58));
  await drain();
  const visible = () => view().entries.filter(({ role, text }) => role === "notice" || role === "assistant" && text);
  const live = visible().map(({ role, text }) => [role, text]);
  expect(live.filter(([role]) => role === "notice")).toEqual([["notice", monitorNotice]]);
  await commands.close();
  store.close();
  start();
  for (let i = 0; i < 100 && !visible().length; i++) await Bun.sleep(10);
  expect(visible().map(({ role, text }) => [role, text])).toEqual(live);
  expect(visible().find(({ role }) => role === "notice")?.id).toBe(history.find((row) => "origin" in row)?.uuid);
  expect(store.get("session", target.sessionId)?.latestReply?.seen).toBe(false);
});

test("a question belongs to a wake and Stop completes it without an idle frame", async () => {
  const { target, view, query, frames } = await open("approval", 15);
  emit(query, frames.slice(15, 20));
  await drain();
  const question = query.ask([{ question: "Which option?", header: "Choice", multiSelect: false,
    options: [{ label: "One", description: "First" }, { label: "Two", description: "Second" }] }]);
  await drain();
  expect(view().requests?.[0]?.turnId).toBe(view().turn?.id);
  expect(view().requests?.[0]?.questions[0]?.text).toBe("Which option?");
  const stop = commands.run({ ...command("chat.interrupt", { ...target, generation: view().generation, turnId: view().turn!.id }),
    serverLaunchId: launchId }, context);
  for (let i = 0; i < 100 && !query.interrupts; i++) await Bun.sleep(10);
  expect(query.interrupts).toBe(1);
  query.emit({ type: "result", subtype: "error_during_execution", terminal_reason: "aborted_tools", is_error: true });
  expect(await stop).toMatchObject({ status: "applied" });
  expect(await question).toMatchObject({ behavior: "deny" });
  expect(view().turn?.outcome).toBe("cancelled");
});
