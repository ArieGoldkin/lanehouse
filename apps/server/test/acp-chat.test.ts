import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatView } from "../../../packages/contracts/src/index.ts";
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
  const boot = async (inject = true) => {
    const server = await startServer({ stateDir: join(dir, "state"), webRoot: dir, holder: new FakeHolder(), ...ports.range,
      commands: { claude: new FakeClaude(), ...(inject && { acpTest: {
        command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "fake-acp.ts"), scenario, events, history], env: {},
      } }) },
    });
    cleanup.push(() => server.stop());
    const peer = new WireClient(server, true);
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
      return { until, send };
    };
    return { open, watch, peer, stop: () => server.stop() };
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
  const replay = await second.watch(target).until(({ state }) => state === "ready");
  expect(replay.turn).toEqual(live.turn);
  expect(replay.entries.map(({ text }) => text)).toEqual(["ask first", "Hello from ACP"]);
  expect(replay.entries.every(({ streaming }) => !streaming)).toBe(true);
  expect(await log()).toEqual([...prior, "initialize", "session/load"]);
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
