import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { ServerMessage } from "@lanehouse/contracts";
import { runAgentCli } from "../src/lanes/cli.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { LaneWorld, type Chat } from "./lane-fixture.ts";
import { command, type WireClient } from "./wire-client.ts";

let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-codex-helpers-");
});
afterEach(async () => world.tearDown());
const marker = (name: string) => Bun.write(join(world.dir, `fake-codex-state.json.${name}`), "");
const calls = (kind: "helper-child" | "helper-stop") => fakeRecords<Record<string, unknown>>(join(world.dir, "fake-codex-state.json"), kind);

async function openCodex(title = "Garden") {
  return world.wire(async (peer): Promise<Chat> => {
    const { result, status } = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex-chat", title }));
    expect(status).toBe("applied");
    return { agentId: result!.agentId!, sessionId: result!.sessionId! };
  });
}

function read(peer: WireClient, watchId: string, id?: string, stop?: boolean) {
  peer.send({ type: "chat.helpers", requestId: crypto.randomUUID(), watchId, id, stop });
  return peer.take("chat.helpers.result");
}

async function run(peer: WireClient, launch: string, chat: Chat, text: string) {
  const view = await world.view(peer, chat);
  const { result } = await peer.command({ ...command("chat.send", { ...chat, generation: view.generation, text, effort: "default" }), serverLaunchId: launch });
  return peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === view.watchId &&
      frame.turn?.id === result?.turnId && frame.turn?.outcome === "completed");
}

test("a spawned child stays running across the parent's turn and opens one result in live and saved history", async () => {
  const chat = await openCodex();
  let resultId: string | undefined;
  await world.wire(async (peer, launch) => {
    const { watchId, helperDetails } = await run(peer, launch, chat, "Helper fixture WORKING");
    expect(helperDetails).toBe(true);
    const first = await read(peer, watchId);
    expect(first.rows).toHaveLength(1);
    expect(first.detail).toMatchObject({ name: "Shed note", kind: "helper", state: "Running", canStop: false });
    expect(first.detail?.prompt).toBeUndefined();
    expect(first.detail?.result).toBeUndefined();
    expect(first.detail?.elapsed).toBeUndefined();
    const id = first.rows[0]!.id;
    expect((await read(peer, watchId, "helper:unnamed")).detail).toBeUndefined();
    expect((await read(peer, watchId, id, true)).stopFailed).toBe(true);
    expect(calls("helper-child")).toEqual([expect.objectContaining({ threadId: "00000000-0000-4000-8000-000000000004", limit: 40 })]);
    expect(calls("helper-stop")).toEqual([]);
    await marker("helper-end");
    const visible = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.entries.some(({ helper }) => helper));
    const cards = visible.entries.filter(({ helper }) => helper);
    expect(cards).toHaveLength(1);
    resultId = cards[0]!.id;
    const ended = await read(peer, watchId, resultId);
    expect(ended.detail).toMatchObject({ state: "Finished", result: "The shed holds 9 rakes.", steps: ["Read note.txt"] });
  }, true);

  await world.launch.stop();
  await world.start();
  await world.wire(async (peer) => {
    const { watchId, entries } = await world.view(peer, chat);
    expect(entries.filter(({ helper }) => helper).map(({ id }) => id)).toEqual([resultId!]);
    const saved = await read(peer, watchId, resultId);
    expect(saved.rows.filter(({ state }) => state === "Running")).toEqual([]);
    expect(saved.detail).toMatchObject({ state: "Finished", result: "The shed holds 9 rakes." });
  }, true);
});

test("an unfinished spawn in saved history does not revive a helper after restart", async () => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId } = await run(peer, launch, chat, "Helper fixture WORKING");
    expect((await read(peer, watchId)).rows).toEqual([expect.objectContaining({ state: "Running" })]);
  }, true);
  await world.launch.stop();
  await world.start();
  await world.wire(async (peer) => {
    const { watchId, entries } = await world.view(peer, chat);
    expect(entries.some(({ helper }) => helper)).toBe(false);
    expect((await read(peer, watchId)).rows).toEqual([]);
  }, true);
});

test.each(["Stop", "exit", "unsupported"] as const)("a yielded Codex command reports its exact terminal outcome (%s)", async (outcome) => {
  world.codexTerminalStop = outcome !== "unsupported";
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId } = await run(peer, launch, chat, "Helper fixture terminal");
    const first = await read(peer, watchId);
    expect(first.rows).toHaveLength(1);
    expect(first.detail).toMatchObject({ kind: "command", state: "Running", prompt: "printf 'fixture started'; sleep 45",
      output: "fixture started\n", canStop: outcome !== "unsupported" });
    const id = first.rows[0]!.id;
    const activity = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.activity" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.activity" && !!frame.tasks?.some(({ agentId }) => agentId === chat.agentId));
    expect(activity.tasks?.find(({ agentId }) => agentId === chat.agentId)).toMatchObject({ helpers: 0, commands: 1 });
    if (outcome === "Stop") {
      expect((await read(peer, watchId, undefined, true)).stopFailed).toBe(true);
      await marker("terminal-mismatch");
      expect((await read(peer, watchId, id, true)).stopFailed).toBe(true);
      expect(calls("helper-stop")).toEqual([]);
      await Bun.file(join(world.dir, "fake-codex-state.json.terminal-mismatch")).delete();
      expect((await read(peer, watchId, id, true)).stopFailed).toBe(false);
      expect(calls("helper-stop")).toEqual([{ threadId: "thread-1", processId: "80001" }]);
    } else {
      if (outcome === "unsupported") expect((await read(peer, watchId, id, true)).stopFailed).toBe(true);
      await marker("terminal-exit");
    }
    let next = await read(peer, watchId, id);
    for (let i = 0; next.detail?.exitCode === undefined && i < 40; i++) {
      await Bun.sleep(15);
      next = await read(peer, watchId, id);
    }
    expect(next.detail).toMatchObject(outcome === "Stop"
      ? { state: "Stopped", exitCode: -1, elapsed: 4000, canStop: false }
      : { state: "Failed", exitCode: 7, elapsed: 3000, output: "fixture output\n", canStop: false });
  }, true);
});

test.each(["WORKING", "DONE", "BLOCKED"] as const)("a quiet Codex lane reports %s through the shared hold rules", async (word) => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Plan the work");
  await world.setLead(lead, null);
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", `Helper fixture ${word}`], io)).toBe(0);
  const lane = await world.wire(async (_peer, _launch, rows) => {
    const link = rows.find((row) => row.entity === "lane");
    if (link?.entity !== "lane") throw new Error("Lane missing");
    return { sessionId: link.value.sessionId, agentId: link.value.id };
  });
  await world.wire(async (peer) => {
    const initial = await world.view(peer, lane);
    const { watchId } = initial;
    const finished = initial.turn?.outcome === "completed" ? initial :
      await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> =>
        !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && frame.turn?.outcome === "completed");
    expect(finished.helperDetails).toBe(true);
    if (word === "WORKING") {
      const report = query.nextPrompt();
      world.clock.advance(40_000);
      expect(await Promise.race([report, Bun.sleep(100).then(() => "held")])).toBe("held");
      await marker("helper-end");
      await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> =>
        !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && frame.entries.some(({ helper }) => helper));
      world.clock.advance(29_000);
      expect(await Promise.race([report, Bun.sleep(100).then(() => "held")])).toBe("held");
      world.clock.advance(1000);
      expect(JSON.stringify((await report)?.message.content)).toContain("STATUS: WORKING");
    } else {
      expect(JSON.stringify((await query.nextPrompt())?.message.content)).toContain(`STATUS: ${word}`);
    }
  }, true);
}, 12_000);
