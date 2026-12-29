import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatView } from "../../../packages/contracts/src/index.ts";
import { AcpConnection } from "../src/agents/acp/connection.ts";
import { AcpText } from "../src/agents/acp/timeline.ts";
import { Timeline } from "../src/agents/claude/timeline.ts";
import { parseReport } from "../src/lanes/report.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

const PROFILE = "acp-test";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function fixture(scenario = "chat") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-acp-chat-")));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const root = await mkdtemp(join(dir, "project-"));
  const events = join(dir, "requests");
  const history = join(dir, "history.json");
  const ports = await reserveTestPorts();
  cleanup.push(async () => ports.release());
  const log = () => readFile(events, "utf8").then((text) => text.trim().split("\n"), (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const boot = async (inject = true, agentScenario = scenario) => {
    const server = await startServer({ stateDir: join(dir, "state"), webRoot: dir, holder: new FakeHolder(), ...ports.range,
      commands: { claude: new FakeClaude(), ...(inject && { acpTest: {
        command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "fake-acp.ts"), agentScenario, events, history], env: {},
      } }) },
    });
    cleanup.push(() => server.stop());
    // Stop alone may take its 2 s grace, before the process closes.
    const peer = new WireClient(server, true, 6_000);
    cleanup.push(async () => peer.socket.close());
    const welcome = await peer.open();
    expect(welcome.chatProfiles?.some(({ id }) => id === PROFILE)).not.toBe(true);
    await peer.snapshot();
    const open = () => peer.command(command("session.open", { projectRoot: root, profile: PROFILE, title: "ACP chat" }));
    const watch = (target: { sessionId: string; agentId: string }) => {
      const watchId = crypto.randomUUID();
      peer.send({ type: "chat.watch", ...target, watchId });
      const until = (check: (view: ChatView) => boolean) => peer.find((frame): frame is ChatView =>
        !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && check(frame));
      const send = (generation: string, text: string) => peer.command({
        ...command("chat.send", { ...target, generation, text, effort: "default" }), serverLaunchId: welcome.serverLaunchId,
      });
      const interrupt = (view: ChatView) => peer.command({
        ...command("chat.interrupt", { ...target, generation: view.generation, turnId: view.turn!.id }), serverLaunchId: welcome.serverLaunchId,
      });
      const queue = (view: ChatView, text: string) => peer.command({ ...command("chat.queue", {
        ...target, generation: view.generation, text, effort: "default" }), serverLaunchId: welcome.serverLaunchId });
      const resume = (itemId: string) => peer.command({ ...command("chat.queue_resume", { ...target, itemId, effort: "default" }),
        serverLaunchId: welcome.serverLaunchId });
      const page = (before: string) => {
        peer.send({ type: "chat.history", watchId, before });
        return peer.take("chat.page");
      };
      return { until, send, interrupt, queue, resume, page };
    };
    const closeSession = (sessionId: string) => peer.command(command("session.close", { sessionId }));
    return { open, watch, peer, closeSession, stop: () => server.stop() };
  };
  return { boot, log, history };
}

test("streams text once and replays only when watched after restart", async () => {
  const { boot, log } = await fixture();
  const first = await boot();
  expect(await log()).toEqual([]);
  const opened = await first.open();
  expect(opened.status).toBe("applied");
  const target = { sessionId: opened.result!.sessionId!, agentId: opened.result!.agentId! };
  const chat = first.watch(target);
  const { generation } = await chat.until(({ state }) => state === "ready");
  expect(await log()).toEqual([]);
  const sent = await chat.send(generation, "ask first");
  expect(sent.status).toBe("accepted");
  await chat.until(({ entries }) => entries.some(({ role, streaming }) => role === "assistant" && streaming));
  const live = await chat.until(({ turn }) => turn?.outcome === "completed");
  expect(live.entries.filter(({ role }) => role === "user" || role === "assistant").map(({ text }) => text))
    .toEqual(["ask first", "Hello from ACP"]);
  expect(live.entries.some(({ text }) => text.includes("refused"))).toBe(true);
  expect((await settle(first.peer, sent.commandId)).status).toBe("applied");
  await first.stop();
  const prior = ["initialize", "session/new", "session/prompt", "deny-once"];
  expect(await log()).toEqual(prior);

  const second = await boot();
  expect(await log()).toEqual(prior);
  const requests = spyOn(AcpConnection.prototype, "request");
  const replay = await second.watch(target).until(({ state }) => state === "ready").finally(() => {
    const load = requests.mock.calls.find(([method]) => method === "session/load");
    requests.mockRestore();
    expect(load?.[2]).toBeGreaterThan(5_000);
  });
  expect(replay.turn).toEqual(live.turn);
  expect(replay.entries.map(({ text }) => text)).toEqual(["ask first", "Hello from ACP"]);
  expect(replay.entries.every(({ streaming }) => !streaming)).toBe(true);
  expect(await log()).toEqual([...prior, "initialize", "session/load"]);
});

async function waitForLog(log: () => Promise<string[]>, event: string, count = 1) {
  const deadline = performance.now() + 6_000;
  while (performance.now() < deadline) {
    if ((await log()).filter((method) => method === event).length >= count) return;
    await Bun.sleep(10);
  }
  throw new Error(`The fake agent did not receive ${event}`);
}

async function openChat(launch: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["boot"]>>) {
  const { result, status } = await launch.open();
  expect(status).toBe("applied");
  const target = { sessionId: result!.sessionId!, agentId: result!.agentId! };
  const chat = launch.watch(target);
  const view = await chat.until(({ state }) => state === "ready");
  return { target, chat, view };
}

test.each(["send", "new watch", "resume"])("%s works after a Stop forces the ACP process to close", async (method) => {
  const { boot, log } = await fixture("close-window");
  const launch = await boot();
  const { target, chat, view } = await openChat(launch);
  const sent = await chat.send(view.generation, "left waiting");
  const working = await chat.until(({ turn }) => turn?.id === sent.result?.turnId && turn?.outcome === "running");
  await waitForLog(log, "session/prompt");
  const item = method === "resume" ? await chat.queue(working, "after Stop") : undefined;
  const stop = chat.interrupt(working);
  await waitForLog(log, "closing");
  const next = method === "send" ? chat : launch.watch(target);
  if (next !== chat) await next.until(() => true);
  expect((await stop).status).toBe("applied");
  const stopped = await next.until(({ turn }) => turn?.id === working.turn?.id && turn?.outcome === "cancelled");
  if (item) expect((await next.resume(item.result!.entryId!)).status).toBe("applied");
  else expect((await next.send(stopped.generation, "after Stop")).status).toBe("accepted");
  const completed = await next.until(({ turn, entries }) => turn?.outcome !== "running" && entries.some(({ text }) => text === "after Stop"));
  expect(completed.turn?.outcome).toBe("completed");
  expect((await log()).filter((event) => event === "session/new" || event === "session/load")).toEqual(["session/new", "session/load"]);
}, 12_000);

test.each(["stop", "close"])("%s during history loading leaves no history failure or prompt", async (action) => {
  const { boot, log } = await fixture();
  const first = await boot();
  const { target, chat, view } = await openChat(first);
  await chat.send(view.generation, "one saved prompt");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  await first.stop();

  const next = await boot(true, "slow-load");
  const loading = next.watch(target);
  const opened = await loading.until(({ state }) => state === "loading");
  await waitForLog(log, "session/load");
  if (action === "close") expect((await next.closeSession(target.sessionId)).status).toBe("applied");
  else {
    const sent = await loading.send(opened.generation, "stop before sending");
    const working = await loading.until(({ turn }) => turn?.id === sent.result?.turnId && turn?.outcome === "running");
    expect((await loading.interrupt(working)).status).toBe("applied");
    const stopped = await loading.until(({ turn }) => turn?.id === working.turn?.id && turn?.outcome === "cancelled");
    expect(stopped.message ?? "").not.toContain("reload the saved conversation");
    expect(stopped.state).toBe("ready");
  }
  expect((await log()).filter((method) => method === "session/prompt")).toHaveLength(1);
}, 12_000);

test("history paging reaches the oldest held row and keeps consecutive idless users separate", async () => {
  const { boot, history } = await fixture();
  const first = await boot();
  const { target, chat, view } = await openChat(first);
  await chat.send(view.generation, "bind the session");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  await first.stop();
  const update = (role: string, text: string) => ({ method: "session/update", params: { sessionId: "fake-session", update: {
    sessionUpdate: `${role}_message_chunk`, content: { type: "text", text },
  } } });
  await Bun.write(history, JSON.stringify([update("user", "first"), update("user", "second"), update("agent", "x".repeat(17_000))]));
  const next = await boot();
  const replay = next.watch(target);
  const ready = await replay.until(({ state }) => state === "ready");
  expect(ready.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["first", "second"]);
  expect(ready.history?.before).toBeString();
  const page = await replay.page(ready.history!.before!);
  expect(page.gap).toBe(false);
  expect(page.entries).toEqual([]);
  expect(page.history).toEqual({ revision: ready.history!.revision });
}, 12_000);

test("history paging keeps the notice of a stopped reply", async () => {
  const { boot } = await fixture();
  const { chat, view } = await openChat(await boot());
  await chat.send(view.generation, "stop");
  const asked = await chat.until(({ approvals }) => !!approvals?.length);
  expect((await chat.interrupt(asked)).status).toBe("applied");
  let latest = await chat.until(({ turn }) => turn?.outcome === "cancelled");
  for (const mark of ["a", "b", "c", "d"]) {
    const { result } = await chat.send(latest.generation, mark.repeat(15_000));
    latest = await chat.until(({ turn }) => turn?.id === result?.turnId && turn?.outcome === "completed");
  }
  const notice = { role: "notice", text: expect.stringContaining("This reply was interrupted") };
  expect(latest.entries).not.toContainEqual(expect.objectContaining(notice));
  const older = await chat.page(latest.history!.before!);
  expect(older.gap).toBe(false);
  expect(older.entries).toContainEqual(expect.objectContaining({ role: "user", text: "stop" }));
  expect(older.entries).toContainEqual(expect.objectContaining(notice));
}, 12_000);

test.each(["live", "replay"])("%s retains a STATUS line past the display limit", (source) => {
  const timeline = new Timeline(Date.now);
  const turn = crypto.randomUUID();
  const projection = new AcpText(timeline, source === "live" ? turn : undefined);
  projection.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(140_000) } });
  projection.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\nSTATUS: DONE Ready" } });
  projection.finish();
  const reply = timeline.lastReply();
  expect(reply?.text).toHaveLength(16_000);
  expect(reply?.full.length).toBeLessThanOrEqual(128 * 1024);
  expect(parseReport(turn, reply?.full).line).toBe("STATUS: DONE Ready");
});

test("a failed history load is visible and never replaces the saved session", async () => {
  const { boot, log, history } = await fixture();
  const first = await boot();
  const { result } = await first.open();
  const target = { sessionId: result!.sessionId!, agentId: result!.agentId! };
  const chat = first.watch(target);
  const { generation } = await chat.until(({ state }) => state === "ready");
  await chat.send(generation, "save me");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  await first.stop();
  await unlink(history);
  const second = await boot();
  const reopened = second.watch(target);
  const failed = await reopened.until(({ state }) => state === "error");
  expect(failed.message).toContain("reload the saved conversation");
  expect(failed.message).toContain("Start a new chat");
  const sent = await reopened.send(failed.generation, "try again");
  expect((await settle(second.peer, sent.commandId)).status).toBe("rejected");
  expect((await log()).filter((method) => method === "session/new" || method === "session/prompt"))
    .toEqual(["session/new", "session/prompt"]);
});

test("replayed text does not settle an interrupted send as delivered", async () => {
  const { boot, log, history } = await fixture();
  const first = await boot();
  const { result } = await first.open();
  const target = { sessionId: result!.sessionId!, agentId: result!.agentId! };
  const chat = first.watch(target);
  const { generation } = await chat.until(({ state }) => state === "ready");
  const sent = await chat.send(generation, "left waiting");
  const saved = Bun.file(history);
  const deadline = performance.now() + 2_000;
  while (!await saved.exists() && performance.now() < deadline) await Bun.sleep(10);
  expect(await saved.exists()).toBe(true);
  await first.stop();

  const second = await boot();
  expect(await log()).toEqual(["initialize", "session/new", "session/prompt"]);
  expect((await settle(second.peer, sent.commandId)).status).toBe("outcome_unknown");
  const replay = await second.watch(target).until(({ state }) => state === "ready");
  expect(replay.entries.map(({ text }) => text)).toEqual(["left waiting", "Saved without a live reply"]);
  expect(replay.turn?.outcome).toBe("cancelled");
  expect((await settle(second.peer, sent.commandId)).status).toBe("outcome_unknown");
  expect(await log()).toEqual(["initialize", "session/new", "session/prompt", "initialize", "session/load"]);
});

test("the test profile requires injection and the agent must advertise saved history", async () => {
  const { boot, log } = await fixture("no-history");
  const plain = await boot(false);
  expect((await plain.open()).code).toBe("UNSUPPORTED_OPERATION");
  await plain.stop();
  const injected = await boot();
  const { result } = await injected.open();
  const chat = injected.watch({ sessionId: result!.sessionId!, agentId: result!.agentId! });
  const { generation } = await chat.until(({ state }) => state === "ready");
  const sent = await chat.send(generation, "hello");
  expect((await settle(injected.peer, sent.commandId)).status).toBe("rejected");
  expect(await log()).toEqual(["initialize"]);
});
