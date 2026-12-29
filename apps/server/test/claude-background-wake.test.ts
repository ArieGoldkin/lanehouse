import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionMessages, type Options, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { projectHistory } from "../src/agents/claude/timeline.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { laneState } from "../src/lanes/report.ts";
import { LaneService } from "../src/lanes/service.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import recordings from "./fixtures/background-wake.json";
import handbacks from "./fixtures/helper-handback.json";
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
const taskNotice = 'Background task finished: "Check the fixture".';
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
  const index = fake.queries.length;
  const { result } = await commands.run(command("session.open", { projectRoot: root, profile: "conversation" }), context);
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const watchId = crypto.randomUUID();
  const view = () => commands.chatView({ ...target, watchId })!;
  const run = (text: string, id: string) => commands.run({ ...command("chat.send", {
    ...target, generation: view().generation, text, effort: "default", approvals: true,
  }, id), serverLaunchId: launchId }, context);
  const frames = events(name);
  expect((await run("Initial prompt", frames[0]!.value.uuid as string)).status).toBe("accepted");
  const query = await fake.liveQuery(index);
  const prompt = (await query.nextPrompt())!;
  emit(query, frames.slice(1, through));
  await drain();
  const nativeId = query.options.sessionId!;
  return { target, view, run, query, frames, prompt, nativeId };
}

async function ready(check: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  expect(check()).toBe(true);
}

function promptState(query: FakeQuery, id: string, state: string) {
  query.emit({ type: "command_lifecycle", command_uuid: id, state });
}

test("recorded background wake shows a tool approval, live status and an unread reply", async () => {
  const { target, view, query, frames, nativeId } = await open("approval", 15);
  const previous = store.get("session", target.sessionId)?.latestReply?.turnId;
  emit(query, frames.slice(15, 22));
  await drain();
  expect(view().turn?.outcome).toBe("running");
  expect(store.get("agent", target.agentId)?.activeTurnId).toBe(view().turn?.id);
  expect(view().entries.filter((row) => row.role === "notice").map((row) => row.text)).toEqual([taskNotice]);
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
  expect(view().entries.some(({ text }) => text === taskNotice)).toBe(true);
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
  expect(view().entries.some(({ text }) => text === taskNotice)).toBe(true);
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
  const notices = rows.filter((row) => row.role === "notice" && [defaultNotice, taskNotice, monitorNotice].includes(row.text));
  expect(notices).toHaveLength(count);
  if (count) expect(notices[0]?.id).toBe(marker?.uuid);
});

test.each(["failed", "stopped"])("a %s task uses the same notice live and in saved history", async (status) => {
  const { view, query, frames, nativeId } = await open("approval", 15);
  const notification = frames.find(({ value }) => value.subtype === "task_notification")!;
  notification.value.status = status;
  emit(query, frames.slice(15, 22));
  await drain();
  const expected = `Background task ${status}: "Check the fixture".`;
  expect(view().entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([expected]);

  const messages = saved("approval", nativeId);
  const marker = messages.find((row) => "origin" in row)!;
  const message = marker.message as { content: string };
  marker.message = { ...message, content: message.content.replace('" completed', `" ${status}`) };
  const rows = projectHistory(messages, 0, {
    agentId: "fixture", nativeId, stopped: 0, stopReason: null, delivered: 1,
    commandId: messages[0]!.uuid, turnId: messages[0]!.uuid, outcome: "completed",
  }, Date.now, () => new Map()).rows;
  expect(rows.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([expected]);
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

test("a saved helper result gets its notice on the result's page even when the call is earlier", () => {
  const promptId = crypto.randomUUID();
  const resultId = crypto.randomUUID();
  const base = { session_id: session, parent_tool_use_id: null, parent_agent_id: null };
  const messages = [
    { ...base, type: "user" as const, uuid: promptId, message: { content: "Check the labels" } },
    { ...base, type: "assistant" as const, uuid: crypto.randomUUID(), message: { id: "helpers", content: [
      { type: "tool_use", id: "helper-call", name: "Agent", input: { description: "Count the labels" } },
    ] } },
    { ...base, type: "user" as const, uuid: resultId, message: { content: [
      { type: "tool_result", tool_use_id: "helper-call", content: "There are six labels." },
    ] }, toolUseResult: { status: "completed", content: "There are six labels." } },
  ];
  const binding = { agentId: "fixture", nativeId: session, stopped: 0, stopReason: null, delivered: 1,
    commandId: promptId, turnId: promptId, outcome: "completed" as const };
  const page = (start: number, end: number) => projectHistory(messages, 0, binding, Date.now, () => new Map(), false,
    undefined, undefined, undefined, undefined, { start, end });
  expect(page(0, 2).rows.map(({ id }) => id)).toEqual([promptId, "tool:helper-call"]);
  const result = page(2, 3);
  expect(result.rows.map(({ id, text }) => [id, text])).toEqual([["helper:helper-call", "Count the labels · Finished · There are six labels."]]);
  expect(result.origin("helper:helper-call")).toEqual({ offset: 2, uuid: resultId });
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

test.each(["no STATUS", "failed", "stopped", "restart", "new STATUS"] as const)("an unheard lane report after a wake with %s", async (ending) => {
  const lead = await open("approval", 15);
  const lane = await open("approval", 15);
  const projectId = store.get("session", lane.target.sessionId)!.projectId;
  const leadChoice = await commands.run(command("project.set_lead", { projectId, sessionId: lead.target.sessionId,
    expectedSessionId: null }), context);
  expect(leadChoice.status).toBe("applied");
  const service = new LaneService(store, commands, launchId);
  try {
    store.write(() => store.lanes.saveLink({ agentId: lane.target.agentId, projectId, parentAgentId: lead.target.agentId,
      provider: "claude", role: "build", taskFile: null, startedAt: new Date(clock.now()).toISOString() }));
    expect((await lead.run("Keep working", Bun.randomUUIDv7())).status).toBe("accepted");
    lead.query.echo((await lead.query.nextPrompt())!);
    expect((await lane.run("Do the work", Bun.randomUUIDv7())).status).toBe("accepted");
    lane.query.echo((await lane.query.nextPrompt())!);
    lane.query.final("first-report", { type: "text", text: "STATUS: DONE original report" });
    lane.query.result();
    const report = () => store.lanes.link(lane.target.agentId)!;
    await ready(() => report().reportLine === "STATUS: DONE original report");
    const originalId = report().reportTurnId;
    emit(lane.query, lane.frames.slice(15, 20));
    lane.query.final("wake-report", { type: "text", text: ending === "new STATUS" ? "STATUS: CHECKPOINT newer report" : "Nothing to do." });
    await ready(() => lane.view().turn?.outcome === "running");
    if (ending === "restart") {
      service.stop();
      await commands.close();
      store.close();
      start();
      await commands.recover();
      const restored = new LaneService(store, commands, launchId);
      try {
        await restored.recover();
        expect(report().reportTurnId).toBe(originalId);
        expect(store.lanes.unheard()).toContain(lane.target.agentId);
        const batch = restored.restartBatches().get(lead.target.agentId)!;
        expect(batch).toEqual([expect.objectContaining({ id: originalId }), expect.objectContaining({ cut: true })]);
        expect(restored.restartPrompt(batch, "").text).toContain("STATUS: DONE original report");
        expect(restored.restartPrompt(batch, "").text).toContain("a Lanehouse restart stopped it");
        expect(laneState(store.lanes.facts(lane.target.agentId)!)).toBe("reported");
      } finally { restored.stop(); }
      return;
    }
    const stop = ending === "stopped" ? commands.run({ ...command("chat.interrupt", {
      ...lane.target, generation: lane.view().generation, turnId: lane.view().turn!.id,
    }), serverLaunchId: launchId }, { ...context, signedInPage: true }) : undefined;
    if (stop) await ready(() => lane.query.interrupts === 1);
    lane.query.emit({ type: "result", subtype: ending === "failed" || stop ? "error_during_execution" : "success",
      ...(stop && { terminal_reason: "aborted_tools" }) });
    lane.query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    if (stop) expect((await stop).status).toBe("applied");
    await ready(() => lane.view().turn?.outcome !== "running");
    const line = ending === "new STATUS" ? "STATUS: CHECKPOINT newer report" : "STATUS: DONE original report";
    await ready(() => report().reportLine === line && laneState(store.lanes.facts(lane.target.agentId)!) === "reported");
    if (ending !== "new STATUS") expect(report().reportTurnId).toBe(originalId);
    expect(report().heardTurnId).not.toBe(report().reportTurnId);
    const laneRow = () => store.snapshot().rows.find((row) => row.entity === "lane" && row.value.id === lane.target.agentId)?.value;
    if (stop) expect(laneRow()).toHaveProperty("stoppedByUser", true);

    lead.query.final("lead-answer", { type: "text", text: "Ready" });
    lead.query.result();
    const prompt = (await lead.query.nextPrompt())!;
    expect(prompt.message.content).toContain(line);
    lead.query.echo(prompt);
    lead.query.result();
    await ready(() => report().heardTurnId === report().reportTurnId);
    expect(laneRow()).not.toHaveProperty("stoppedByUser");
    expect(lead.view().entries.filter(({ role, text }) => role === "user" && text.includes(line))).toHaveLength(1);
  } finally { service.stop(); }
});

test.each(["bare", "tracked"] as const)("a %s task notification cannot hold a quiet process", async (kind) => {
  const { query } = await open("approval", 15);
  if (kind === "tracked") query.emit({ type: "system", subtype: "task_started", task_id: "foreground", is_backgrounded: true });
  query.emit({ type: "system", subtype: "task_notification", task_id: "foreground", status: "completed" });
  await drain();
  for (let step = 0; step < 100; step++) clock.advance(60_000);
  expect(query.closed).toBe(true);
});

test("a cancelled held send leaves its wake open for approval and a reply", async () => {
  const { target, view, query, frames, run } = await open("approval", 15);
  const id = Bun.randomUUIDv7();
  expect((await run("Keep this draft", id)).status).toBe("accepted");
  await query.nextPrompt();
  emit(query, frames.slice(15, 22));
  promptState(query, id, "cancelled");
  await ready(() => store.receipt(id)?.receipt.status !== "accepted");
  expect(view().turn?.outcome).toBe("running");
  const { input, tool, toolUseID } = frames[22]!.value;
  const approval = query.options.canUseTool!(tool as string, input as Record<string, unknown>, {
    signal: new AbortController().signal, toolUseID,
  } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  await drain();
  const request = view().approvals?.[0];
  expect(request).toBeDefined();
  expect(await commands.run({ ...command("approval.decide", { ...target, generation: view().generation,
    requestId: request!.id, revision: request!.revision, decision: "allow_once" }), serverLaunchId: launchId }, context))
    .toMatchObject({ status: "applied" });
  expect(await approval).toMatchObject({ behavior: "allow" });
  emit(query, frames.slice(23));
  await ready(() => view().turn?.outcome === "completed");
});

test("a late subagent cannot attach its approval to an empty wake", async () => {
  const { view, query } = await open("approval", 15);
  const ended = view().turn!.id;
  query.init();
  await ready(() => view().turn?.outcome === "running");
  const decision = await query.options.canUseTool!("Write", { file_path: join(root, "fixture.txt"), content: "fixture" }, {
    signal: new AbortController().signal, toolUseID: "toolu_late_subagent", agentID: "aaaaaaaaaaaaaaaa",
  } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  const message = "Subagent tool declined because the main turn ended.";
  expect(decision).toMatchObject({ behavior: "deny", message });
  expect(view().entries).toContainEqual(expect.objectContaining({ role: "notice", text: message, turnId: ended }));
  expect(view().approvals ?? []).toEqual([]);
});

test("an empty wake after a refused send restores the last ended binding", async () => {
  const { target, view, query, frames, run } = await open("approval", 15);
  const previous = store.conversations.get(target.agentId)!;
  const id = Bun.randomUUIDv7();
  expect((await run("Keep this draft", id)).status).toBe("accepted");
  await query.nextPrompt();
  emit(query, frames.slice(15, 20));
  promptState(query, id, "cancelled");
  query.emit({ type: "result", subtype: "success", num_turns: 0 });
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  await drain();
  expect(store.receipt(id)?.receipt.status).toBe("outcome_unknown");
  expect(store.conversations.get(target.agentId)).toMatchObject({ turnId: previous.turnId, outcome: "completed" });
  expect(view().status.value).toBe("ready");
});

test("a settings refusal settles the send while its wake still answers", async () => {
  const { view, query, frames, run } = await open("approval", 15);
  const applying = Promise.withResolvers<void>();
  const mode = Promise.withResolvers<never>();
  query.setPermissionMode = async () => { applying.resolve(); return mode.promise; };
  query.emit({ type: "system", subtype: "status", permissionMode: "plan", status: null });
  await drain();
  const id = Bun.randomUUIDv7();
  expect((await run("Keep this draft", id)).status).toBe("accepted");
  await applying.promise;
  emit(query, frames.slice(15, 22));
  await ready(() => view().entries.some(({ text }) => text === taskNotice));
  mode.reject(new Error("Fixture refused requested settings"));
  await ready(() => store.receipt(id)?.receipt.status !== "accepted");
  expect(store.receipt(id)?.receipt.status).toBe("rejected");
  expect(view().turn?.outcome).toBe("running");
  emit(query, frames.slice(23));
  await ready(() => view().turn?.outcome === "completed");
});

test.each(["blocked", "answered"] as const)("an empty wake hands the held prompt back before it is %s", async (ending) => {
  const { view, query, frames, run } = await open("twoTasks", 19);
  const id = Bun.randomUUIDv7();
  expect((await run("Held message", id)).status).toBe("accepted");
  const prompt = (await query.nextPrompt())!;
  emit(query, frames.slice(19, 28));
  promptState(query, id, "started");
  query.init();
  if (ending === "answered") {
    query.echo(prompt);
    query.final("held-answer", { type: "text", text: "The held answer" });
  }
  query.result();
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  await drain();
  expect(store.receipt(id)?.receipt.status).toBe(ending === "blocked" ? "rejected" : "applied");
  expect(view().turn?.outcome).toBe(ending === "blocked" ? "failed" : "completed");
  expect(view().entries.some(({ text }) => text === defaultNotice || text === monitorNotice)).toBe(false);
});

test("an established wake result settles if the provider never sends idle", async () => {
  const { view, query, frames } = await open("monitor", 58);
  emit(query, frames.slice(58, -1));
  await drain();
  clock.advance(600_000);
  expect(view().turn?.outcome).toBe("completed");
});

test("the four preview names keep child helpers with their parent and skip nested commands", async () => {
  const { target, query } = await open("approval", 7);
  for (const [id, description, task_type, parent_task_id] of [
    ["oldest", "Read the fence", "local_agent", undefined],
    ["path", "Check the path", "local_agent", undefined],
    ["watch", "Watch the gate", "local_bash", undefined],
    ["shed", "Check the shed", "local_agent", undefined],
    ["shelf", "Check the shelf", "local_agent", "shed"],
    ["nested", "Watch the shelf", "local_bash", "shelf"],
  ] as const) {
    clock.advanceWithoutTimers(1);
    query.emit({ type: "system", subtype: "task_started", task_id: id, description, task_type, parent_task_id, is_backgrounded: true });
  }
  await drain();
  expect(commands.chatActivity()).toMatchObject({ tasks: [{ agentId: target.agentId, helpers: 4, commands: 2,
    names: ["Check the shed", "Check the shelf", "Watch the gate", "Check the path"] }] });
});

test("three background helpers and a command survive the reply, then helpers settle once per run", async () => {
  const { nativeId, target, view, query, frames } = await open("approval", 7);
  emit(query, frames.slice(9, 12));
  const first = { task_id: "first", run_id: "run-1", task_type: "local_agent", description: "Check\u202e receipts\nnext line" };
  const second = { ...first, task_id: "second", run_id: "run-2", description: "<Review margins>" };
  const third = { ...first, task_id: "third", run_id: "run-3", description: "Count sheets" };
  const shell = { task_id: "shell", task_type: "local_bash", description: "Build" };
  for (const task of [first, second, third, { ...third, task_id: "ambient", ambient: true },
      { ...shell, task_id: "watch", task_type: "local_monitor" }]) {
    query.emit({ type: "system", subtype: "task_started", ...task, is_backgrounded: false });
  }
  const activity = () => commands.chatActivity();
  const running = { tasks: [{ agentId: target.agentId, helpers: 3, commands: 1,
    names: ["Build", "Count sheets", "<Review margins>", "Check receipts"] }] };
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [first, second, third, shell] });
  await drain();
  expect(activity()).toMatchObject(running);
  emit(query, frames.slice(12, 16));
  await drain();
  expect(view().turn?.outcome).toBe("completed");
  expect(activity()).toMatchObject(running);

  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await drain();
  expect(activity()).toMatchObject(running);
  for (const [task, status] of [[first, "completed"], [second, "failed"], [third, "stopped"]] as const) {
    const frame = { type: "system", subtype: "task_notification", ...task, status, summary: "Reviewed the workbook" };
    query.emit(frame);
    query.emit(frame);
    query.emit({ type: "system", subtype: "task_started", ...task, is_backgrounded: true });
  }
  query.emit({ type: "system", subtype: "task_notification", ...shell, status: "completed" });
  await drain();
  expect(activity()).not.toHaveProperty("tasks");
  const notices = () => view().entries.filter(({ role }) => role === "notice").map(({ text }) => text);
  expect(notices()).toEqual([
    "Check receipts · Finished · Reviewed the workbook", "<Review margins> · Failed · Reviewed the workbook",
    "Count sheets · Stopped · Reviewed the workbook",
  ]);
  const reload = commands.chatView({ ...target, watchId: crypto.randomUUID() })!;
  expect(reload.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual(notices());

  const messages = saved("approval", nativeId).filter((row) => !("origin" in row));
  for (const [task, status] of [[first, "completed"], [second, "failed"], [third, "stopped"]] as const) {
    const name = task === first ? "Check receipts" : task.description;
    messages.push({ type: "user", uuid: crypto.randomUUID(), session_id: nativeId,
      message: { role: "user", content: `<task-notification>\n<summary>Agent "${name}" ${status}</summary>\n</task-notification>` },
      origin: { kind: "task-notification", producer: "session-task", runId: task.run_id }, parent_tool_use_id: null, parent_agent_id: null } as SessionMessage);
  }
  fake.save(nativeId, root, messages);
  await commands.close();
  store.close();
  start();
  await ready(() => notices().length === 3);
  expect(notices()).toEqual(["Check receipts · Finished", "<Review margins> · Failed", "Count sheets · Stopped"]);
  expect(activity()).not.toHaveProperty("tasks");
});

test("the foreground Agent tool result closes its activity and can be restored without a notification", async () => {
  const { nativeId, view, query, frames } = await open("approval", 7);
  const tool_use_id = "toolu_foreground";
  const task = { task_id: "foreground", run_id: "foreground-1", task_type: "local_agent", tool_use_id,
    description: "Check sums", is_backgrounded: false };
  const tool = { type: "tool_use", id: tool_use_id, name: "Agent", input: { description: task.description } };
  const result = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id, content: "Sums agree" }] },
    tool_use_result: { status: "completed", content: [{ type: "text", text: "Sums agree" }] } };
  query.final("msg_agent", tool);
  query.emit({ type: "system", subtype: "task_started", ...task });
  await drain();
  expect(commands.chatActivity()).toHaveProperty("tasks");
  query.emit(result);
  query.emit({ type: "system", subtype: "task_notification", ...task, status: "completed" });
  await drain();
  expect(commands.chatActivity()).not.toHaveProperty("tasks");
  const notices = () => view().entries.filter(({ role }) => role === "notice").map(({ text }) => text);
  expect(notices()).toEqual(["Check sums · Finished · Sums agree"]);

  const messages = saved("approval", nativeId).slice(0, 1);
  const withIds = (row: object) => ({ ...row, uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null } as SessionMessage);
  messages.push(withIds({ type: "assistant", message: { id: "msg_agent", role: "assistant", content: [tool] } }), withIds(result));
  fake.save(nativeId, root, messages);
  emit(query, frames.slice(12, 15));
  await drain();
  await commands.close();
  store.close();
  start();
  await ready(() => notices().length === 1);
  expect(notices()).toEqual(["Check sums · Finished · Sums agree"]);
});

test("a missing terminal edge clears after wake grace, and a terminal frame can arrive before its label", async () => {
  const { query, view } = await open("approval", 7);
  const task = { task_id: "helper", run_id: "late-1", task_type: "local_agent", description: "Check sums" };
  const level = (tasks: object[]) => query.emit({ type: "system", subtype: "background_tasks_changed", tasks });
  level([task]);
  await drain();
  expect(commands.chatActivity()).toHaveProperty("tasks");
  level([]);
  await drain();
  expect(commands.chatActivity()).toHaveProperty("tasks");
  clock.advance(1_000);
  expect(commands.chatActivity()).not.toHaveProperty("tasks");
  query.emit({ type: "system", subtype: "task_notification", task_id: task.task_id, run_id: "late-2",
    status: "failed", summary: "Found an error" });
  level([{ ...task, run_id: "late-2" }]);
  await drain();
  expect(commands.chatActivity()).not.toHaveProperty("tasks");
  expect(view().entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Check sums · Failed · Found an error",
  ]);
});

test("H1 progress can suggest a name but cannot replace a helper’s name", async () => {
  const { query, view } = await open("approval", 7);
  const progress = { task_id: "garden", run_id: "garden-1", subagent_type: "general-purpose" };
  const task = { ...progress, task_type: "local_agent" };
  const names = () => commands.chatActivity().tasks?.[0]?.names;
  query.emit({ type: "system", subtype: "task_progress", ...progress, description: "Inspect the boards" });
  await drain();
  expect(names()).toEqual(["Inspect the boards"]);
  query.emit({ type: "system", subtype: "task_started", ...task, description: "Check the shelf" });
  query.emit({ type: "system", subtype: "task_progress", ...progress, description: "Running the level check" });
  await drain();
  expect(names()).toEqual(["Check the shelf"]);
  query.emit({ type: "system", subtype: "task_updated", ...task, patch: { description: "Check both shelves" } });
  query.emit({ type: "system", subtype: "task_progress", ...progress, description: "Measure the second shelf" });
  await drain();
  expect(names()).toEqual(["Check both shelves"]);
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ ...task, description: "Check the display shelves" }] });
  query.emit({ type: "system", subtype: "task_notification", ...task, status: "completed", description: "Final step" });
  await drain();
  expect(view().entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual(["Check the display shelves · Finished"]);
});

test("H2 live hand-backs supply the result, with one notice for each resumed run", async () => {
  const { query, view, frames } = await open("approval", 7);
  emit(query, frames.slice(9, 15));
  await drain();
  const userRows = () => view().entries.filter(({ role }) => role === "user");
  const userCount = userRows().length;
  const results = () => view().entries.filter(({ role }) => role === "notice").map(({ text }) => text);
  for (const [index, row] of handbacks.entries()) {
    if (row.origin.kind === "peer") continue;
    const peer = handbacks[index - 1]!;
    if (peer.origin.kind !== "peer") continue;
    const task = { task_id: peer.origin.senderTaskId, run_id: row.origin.runId, task_type: "local_agent", is_backgrounded: true };
    query.emit({ ...task, type: "system", subtype: "task_started", description: peer.origin.name });
    query.emit({ ...peer, uuid: crypto.randomUUID() });
    const pointer = /<result>([\s\S]*?)<\/result>/u.exec(row.message.content)![1]!;
    query.emit({ ...task, type: "system", subtype: "task_notification", status: "completed", summary: pointer });
  }
  const task = { task_id: "fixture-agent-1", task_type: "local_agent", is_backgrounded: true };
  for (const run_id of ["fixture-run-11", "fixture-run-12"]) {
    query.emit({ ...task, run_id, type: "system", subtype: "task_started", description: "Sort the cards" });
    const stopped = { ...task, run_id, type: "system", subtype: "task_notification", status: "stopped",
      summary: "This agent's report was delivered to you as a message from a helper." };
    query.emit(stopped);
    query.emit(stopped);
  }
  await drain();
  expect(results()).toEqual([
    "Sort the cards · Finished · Cards sorted by color.", "Count the sheets · Finished · Found six sheets.",
    "Check the shelf · Finished · The shelf is level.", "Sort the cards · Stopped", "Sort the cards · Stopped",
  ]);
  expect(userRows()).toHaveLength(userCount);
});

test("H2 saved SDK history joins reports by task and keeps notification-only results", async () => {
  const stop = { type: "user" as const, origin: { kind: "task-notification", runId: "fixture-run-12" },
    message: { role: "user", content: '<task-notification>\n<task-id>fixture-agent-1</task-id>\n<summary>Agent "Sort the cards" stopped</summary>\n<result>Interrupted after sorting blue.</result>\n</task-notification>' } };
  let parentUuid: string | null = null;
  const raw = [{ type: "user", message: { role: "user", content: "Sort the supplies" } }, ...handbacks, stop, stop].map((value) => {
    const uuid = crypto.randomUUID();
    const row = { ...value, uuid, sessionId: session, parentUuid, timestamp: "2026-01-01T00:00:00.000Z" };
    parentUuid = uuid;
    return row;
  });
  const messages = await getSessionMessages(session, { dir: root,
    sessionStore: { load: async () => raw, append: async () => { throw Error("read-only fixture"); } } });
  const binding = { agentId: "fixture", nativeId: session, stopped: 0, stopReason: null, delivered: 1,
    commandId: raw[0]!.uuid, turnId: raw[0]!.uuid, outcome: "completed" as const };
  const timeline = projectHistory(messages, 0, binding, Date.now, () => new Map());
  expect(timeline.rows.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["Sort the supplies"]);
  expect(timeline.rows.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Sort the cards · Finished · Cards sorted by color.", "Count the sheets · Finished · Found six sheets.",
    "Check the shelf · Finished · The shelf is level.", "Sort the cards · Stopped · Interrupted after sorting blue.",
  ]);
});

test.each(["notification", "history", "missing"])("H4 keeps one live result line with the report in %s", async (source) => {
  const { query, view, nativeId } = await open("approval", 7);
  const gate = Promise.withResolvers<void>();
  const read = fake.history.messages;
  fake.history.messages = async (...args) => {
    await gate.promise;
    return read(...args);
  };
  const messages = handbacks.map((row) => ({
    ...row, type: "user" as const, uuid: crypto.randomUUID(), session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null,
  }));
  fake.save(nativeId, root, [...saved("approval", nativeId).slice(0, 1), ...messages]);
  const task = { task_id: "fixture-agent-1", run_id: source === "missing" ? "fixture-run-11" : "fixture-run-01",
    task_type: "local_agent", is_backgrounded: true };
  const ended = { ...task, type: "system", subtype: "task_notification", status: "completed",
    summary: "This agent's report was delivered to you as a message from a helper.",
    ...(source === "notification" && { handback: "send", handback_report: { text: "Cards sorted by color." } }) };
  const notices = () => view().entries.filter(({ role }) => role === "notice");
  const liveText = "Sort the color cards · Finished";
  const result = liveText + " · Cards sorted by color.";
  try {
    query.emit({ ...task, type: "system", subtype: "task_started", description: "Sort the color cards" });
    query.emit(ended);
    await drain();
    expect(notices().map(({ text }) => text)).toEqual([source === "notification" ? result : liveText]);
    const first = notices()[0]!;
    gate.resolve();
    if (source !== "notification") await ready(() => fake.reads.length === 1);
    if (source === "history") await ready(() => notices()[0]?.text === result);
    query.emit(ended);
    clock.advance(5_000);
    await drain();
    expect(notices()).toEqual([{ ...first, text: source === "missing" ? liveText : result }]);
    expect(fake.reads).toHaveLength(source === "notification" ? 0 : 1);
  } finally {
    gate.resolve();
  }
});

test("H3 a helper result that only repeats its name is omitted", async () => {
  const { query, view } = await open("approval", 7);
  const task = { task_id: "paint", run_id: "paint-1", task_type: "local_agent" };
  query.emit({ ...task, type: "system", subtype: "task_started", description: "Paint the trim" });
  query.emit({ ...task, type: "system", subtype: "task_notification", status: "stopped", summary: "Paint the trim" });
  await drain();
  expect(view().entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual(["Paint the trim · Stopped"]);
});

test("F3 restart restores queued notifications and the provider’s stopped and failed wording", async () => {
  const recorded = handbacks.find((row) => row.message.content.includes('<summary>Agent "Check the shelf" finished</summary>'))!;
  const endings = [
    { word: "finished", status: "completed", result: "Receipt filed.", expected: "Finished · Receipt filed.", isQueuedCommand: true },
    { word: "was stopped", status: "stopped", result: "", expected: "Stopped" },
    { word: "was stopped by user", status: "stopped", result: "", expected: "Stopped" },
    { word: "was stopped by Claude", status: "stopped", result: "", expected: "Stopped" },
    { word: "failed: Shelf moved", status: "failed", result: "", expected: "Failed · Shelf moved" },
  ];
  const { frames, query, nativeId, view } = await open("approval", 7);
  emit(query, frames.slice(9, 15));
  const messages = saved("approval", nativeId).filter((row) => !("origin" in row));
  for (const [index, ending] of endings.entries()) {
    const content = recorded.message.content.replace(" finished</summary>", ` ${ending.word}</summary>`)
      .replace(/<status>.*<\/status>/u, `<status>${ending.status}</status>`)
      .replace(/<result>[\s\S]*?<\/result>/u, ending.result ? `<result>${ending.result}</result>` : "");
    const message = { ...recorded, type: "user" as const, message: { role: "user", content }, uuid: crypto.randomUUID(),
      session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null, isQueuedCommand: ending.isQueuedCommand,
      origin: { ...recorded.origin, runId: `fixture-restart-${index}` } };
    messages.push(message);
  }
  fake.save(nativeId, root, messages);
  await commands.close();
  store.close();
  start();
  await ready(() => view().state === "ready");
  expect(view().entries.filter(({ role }) => role === "notice").map(({ text }) => text))
    .toEqual(endings.map(({ expected }) => `Check the shelf · ${expected}`));
});

test("F9 an ended turn clears foreground helpers with missing end frames", async () => {
  const { query, view, frames } = await open("approval", 7);
  const names = () => commands.chatActivity().tasks?.[0]?.names;
  for (const [id, background] of [["foreground", false], ["background", true]] as const) {
    query.emit({ type: "system", subtype: "task_started", task_id: id, run_id: id,
      task_type: "local_agent", description: id, is_backgrounded: background });
  }
  await drain();
  expect(names()).toEqual(["background", "foreground"]);
  emit(query, frames.slice(9, 15));
  await ready(() => view().turn?.outcome === "completed");
  expect(names()).toEqual(["background"]);
  query.emit({ type: "system", subtype: "task_progress", task_id: "foreground", run_id: "foreground", description: "Late step" });
  await drain();
  expect(names()).toEqual(["background"]);
});
