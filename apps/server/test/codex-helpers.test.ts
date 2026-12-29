import { afterEach, beforeEach, expect, test } from "bun:test";
import { rename } from "node:fs/promises";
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
const calls = (kind: "helper-child" | "helper-stop" | "helper-list") => fakeRecords<Record<string, unknown>>(join(world.dir, "fake-codex-state.json"), kind);
const childId = "00000000-0000-4000-8000-000000000004";
const childTurn = (method: string, status?: string) => ({ method, params: { threadId: childId, turn: { id: "follow-up", status } } });
const childItem = (kind: string, method = "item/started") => ({ method, params: { item:
  { type: "subAgentActivity", kind, id: `${kind}-follow-up`, agentThreadId: childId, agentPath: "/root/shed_note" } } });
// Renamed into place, since the fake reads the file as soon as it exists.
const events = async (n: number, ...frames: unknown[]) => {
  const path = join(world.dir, `fake-codex-state.json.helper-event-${n}`);
  await Bun.write(`${path}.part`, JSON.stringify(frames));
  await rename(`${path}.part`, path);
};
const nextView = (peer: WireClient, watchId: string, after: number, match = (_view: View) => true) =>
  peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
    frame.watchId === watchId && frame.revision > after && match(frame));
type View = Extract<ServerMessage, { type: "chat.view" }>;
const background = (view: View) => view.entries.find(({ id }) => id === "tool:background")?.tool;
const interaction = () => [childItem("interacted"), childItem("interacted", "item/completed")];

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

test.each(["Stop", "Stop with earlier completion", "exit", "minus one", "unsupported"] as const)("a yielded Codex command reports its exact terminal outcome (%s)", async (outcome) => {
  const stopping = outcome.startsWith("Stop");
  world.codexTerminalStop = outcome !== "unsupported";
  if (outcome === "Stop with earlier completion") await marker("terminal-exit-before-ack");
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId, revision } = await run(peer, launch, chat, "Helper fixture terminal");
    const first = await read(peer, watchId);
    expect(first.rows).toHaveLength(1);
    expect(first.detail).toMatchObject({ kind: "command", state: "Running", prompt: "printf 'fixture started'; sleep 45",
      output: "fixture started\n", canStop: outcome !== "unsupported" });
    const id = first.rows[0]!.id;
    const activity = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.activity" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.activity" && !!frame.tasks?.some(({ agentId }) => agentId === chat.agentId));
    expect(activity.tasks?.find(({ agentId }) => agentId === chat.agentId)).toMatchObject({ helpers: 0, commands: 1 });
    if (stopping) {
      expect((await read(peer, watchId, undefined, true)).stopFailed).toBe(true);
      expect((await read(peer, watchId, id, true)).stopFailed).toBe(false);
      expect(calls("helper-stop")).toEqual([{ threadId: "thread-1", processId: "80001" }]);
      const stopped = await nextView(peer, watchId, revision, (view) => background(view)?.failure?.kind === "stopped");
      expect(background(stopped)?.failure?.reason).toBe("You stopped this step.");
    } else {
      if (outcome === "unsupported") expect((await read(peer, watchId, id, true)).stopFailed).toBe(true);
      if (outcome === "minus one") await marker("terminal-minus-one");
      await marker("terminal-exit");
      await nextView(peer, watchId, revision, (view) => background(view)?.status === "failed");
    }
    let next = await read(peer, watchId, id);
    for (let i = 0; stopping && next.detail?.elapsed === undefined && i < 40; i++) {
      await Bun.sleep(15);
      next = await read(peer, watchId, id);
    }
    expect(next.detail).toMatchObject(stopping
      ? { state: "Stopped", elapsed: 4000, canStop: false }
      : { state: "Failed", exitCode: outcome === "minus one" ? -1 : 7, elapsed: 3000, output: "fixture output\n", canStop: false });
    if (stopping) expect(next.detail?.exitCode).toBeUndefined();
  }, true);
});

test.each(["terminal-missing", "terminal-error", "terminal-mismatch", "terminal-process-mismatch"] as const)("background terminal reconciliation handles %s", async (flag) => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId } = await run(peer, launch, chat, "Helper fixture terminal");
    await Bun.sleep(70);
    const atTurnEnd = calls("helper-list").length;
    await marker(flag);
    const mismatch = flag.endsWith("mismatch");
    const panel = await read(peer, watchId, "command:background", mismatch || undefined);
    if (mismatch) {
      expect(panel.stopFailed).toBe(true);
      expect(calls("helper-stop")).toEqual([]);
    } else {
      expect(panel.detail).toMatchObject({ state: flag === "terminal-error" ? "Running" : "Ended",
        output: "fixture started\n", canStop: false });
    }
    expect(atTurnEnd).toBe(1);
    expect(calls("helper-list")).toHaveLength(2);
  }, true);
});

test("a terminal survives turn interrupt, then settles an acknowledged Stop without a completion item", async () => {
  const chat = await openCodex();
  await marker("terminal-interrupt");
  await marker("terminal-no-completion");
  await world.wire(async (peer, launch) => {
    const { watchId, generation, revision } = await world.view(peer, chat);
    const { result } = await peer.command({ ...command("chat.send", { ...chat, generation, text: "Helper fixture terminal", effort: "default" }), serverLaunchId: launch });
    await nextView(peer, watchId, revision, (view) => background(view)?.status === "running");
    expect((await peer.command({ ...command("chat.interrupt", { ...chat, generation, turnId: result!.turnId! }),
      serverLaunchId: launch })).status).toBe("applied");
    const cancelled = await nextView(peer, watchId, revision, (view) => view.turn?.outcome === "cancelled");
    expect((await read(peer, watchId)).detail).toMatchObject({ state: "Running", canStop: true, output: "fixture started\n" });
    const surviving = background(cancelled)?.status === "running" ? cancelled :
      await nextView(peer, watchId, cancelled.revision, (view) => background(view)?.status === "running");
    expect(background(surviving)?.failure).toBeUndefined();
    const stopped = await read(peer, watchId, "command:background", true);
    expect(stopped.detail).toMatchObject({ state: "Stopped", canStop: false });
    expect(stopped.detail?.exitCode).toBeUndefined();
    await nextView(peer, watchId, surviving.revision, (view) => background(view)?.failure?.kind === "stopped");
  }, true);
});

test.each(["cancelled", "completed"] as const)("a clean restart with a running Codex command after a %s turn", async (outcome) => {
  const chat = await openCodex();
  const turnId = await world.wire(async (peer, launch) => {
    if (outcome === "completed") {
      const { watchId, turn } = await run(peer, launch, chat, "Helper fixture terminal");
      expect((await read(peer, watchId)).detail?.state).toBe("Running");
      return turn!.id;
    }
    await marker("terminal-interrupt");
    const { watchId, generation, revision } = await world.view(peer, chat);
    const { result } = await peer.command({ ...command("chat.send", { ...chat, generation, text: "Helper fixture terminal", effort: "default" }),
      serverLaunchId: launch });
    await nextView(peer, watchId, revision, (view) => background(view)?.status === "running");
    expect((await peer.command({ ...command("chat.interrupt", { ...chat, generation, turnId: result!.turnId! }),
      serverLaunchId: launch })).status).toBe("applied");
    await nextView(peer, watchId, revision, (view) => view.turn?.outcome === outcome);
    expect((await read(peer, watchId)).detail?.state).toBe("Running");
    return result!.turnId!;
  }, true);
  await world.launch.stop();
  await world.start();
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, turn, restart } = await world.view(peer, chat);
    expect(turn?.outcome).toBe(outcome);
    expect(restart?.cut).toBe(outcome === "completed" ? turnId : undefined);
    if (outcome === "cancelled") {
      expect(restart).toBeUndefined();
      expect(await peer.command({ ...command("chat.restart", { ...chat, generation, id: turnId, action: "continue" }),
        serverLaunchId })).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
    }
  }, true);
});

test("output deltas do not push the chat view", async () => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const finished = await run(peer, launch, chat, "Helper fixture terminal");
    await read(peer, finished.watchId);
    const { watchId, revision } = await world.view(peer, chat);
    await events(1, { method: "item/commandExecution/outputDelta", params: { itemId: "background", delta: "next line\n" } });
    await Bun.sleep(60);
    expect((await read(peer, watchId)).detail?.output).toBe("fixture started\nnext line\n");
    const pushed = nextView(peer, watchId, revision);
    expect(await Promise.race([pushed.then(() => "pushed"), Bun.sleep(180).then(() => "quiet")])).toBe("quiet");
  }, true);
});

test("output from before turn completion survives an empty final aggregate", async () => {
  const chat = await openCodex();
  await marker("terminal-start-snapshot");
  await marker("terminal-empty-aggregate");
  await world.wire(async (peer, launch) => {
    const { watchId, revision } = await run(peer, launch, chat, "Helper fixture terminal");
    expect((await read(peer, watchId)).detail?.output).toBe("before the first delta\nfixture started\n");
    await marker("terminal-exit");
    await nextView(peer, watchId, revision, (view) => background(view)?.status === "failed");
    expect((await read(peer, watchId)).detail?.output).toBe("before the first delta\nfixture started\n");
  }, true);
});

test("an app-server exit ends the background command in the step and the panel", async () => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const first = await run(peer, launch, chat, "Helper fixture terminal");
    expect((await read(peer, first.watchId)).detail).toMatchObject({ state: "Running", canStop: true });
    const running = await world.view(peer, chat);
    expect(background(running)?.status).toBe("running");
    await marker("app-exit");
    const ended = await nextView(peer, running.watchId, running.revision, (view) => view.generation !== running.generation);
    expect(background(ended)).toMatchObject({ status: "ended", output: "fixture started\n" });
    expect(background(ended)?.failure).toBeUndefined();
    const panel = await read(peer, running.watchId, "command:background");
    expect(panel.detail).toMatchObject({ state: "Ended", output: "fixture started\n", canStop: false });
    expect(panel.detail?.exitCode).toBeUndefined();
  }, true);
});

test.each(["app-server exit", "turn end", "Stop", "completion"] as const)(
  "an evicted background step stays out of the live chat after %s", async (outcome) => {
    const chat = await openCodex();
    if (outcome === "Stop") await marker("terminal-no-completion");
    await world.wire(async (peer, launch) => {
      const first = await run(peer, launch, chat, "Helper fixture terminal");
      expect((await read(peer, first.watchId)).detail?.state).toBe("Running");
      await events(1, ...Array.from({ length: 120 }, (_, index) => ({
        method: "item/completed", params: { item: { type: "commandExecution", id: `later-${index}`, command: "true", status: "completed", exitCode: 0 } },
      })));
      const offscreen = await nextView(peer, first.watchId, first.revision, (view) => view.entries.some(({ id }) => id === "tool:later-119"));
      expect(offscreen.entries).toHaveLength(100);
      expect(background(offscreen)).toBeUndefined();

      let watchId = offscreen.watchId;
      if (outcome === "app-server exit") {
        await marker("app-exit");
        await nextView(peer, watchId, offscreen.revision, (view) => view.generation !== offscreen.generation);
      } else if (outcome === "turn end") {
        const checks = calls("helper-list").length;
        await marker("terminal-missing");
        ({ watchId } = await run(peer, launch, chat, "Check the existing command"));
        for (let i = 0; i < 40 && calls("helper-list").length === checks; i++) await Bun.sleep(15);
        expect(calls("helper-list")).toHaveLength(checks + 1);
      } else if (outcome === "Stop") {
        expect((await read(peer, watchId, "command:background", true)).stopFailed).toBe(false);
      } else {
        await marker("terminal-exit");
        await nextView(peer, watchId, offscreen.revision);
      }

      const panel = await read(peer, watchId, "command:background");
      expect(panel.detail).toMatchObject({
        state: outcome === "Stop" ? "Stopped" : outcome === "completion" ? "Failed" : "Ended",
        canStop: false,
      });
      expect(background(await world.view(peer, chat))).toBeUndefined();
    }, true);
  },
);

test("a follow-up interaction leaves the helper finished until the child starts a new turn", async () => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId, revision } = await run(peer, launch, chat, "Helper fixture WORKING");
    await marker("helper-end");
    const ended = await nextView(peer, watchId, revision, (view) => view.entries.some(({ helper }) => helper));
    const id = (await read(peer, watchId)).rows[0]!.id;
    await events(1, ...interaction());
    await Bun.sleep(60);
    expect((await read(peer, watchId, id)).rows).toEqual([expect.objectContaining({ id, state: "Finished" })]);
    await events(2, childTurn("turn/started"));
    await Bun.sleep(60);
    expect((await read(peer, watchId, id)).rows).toEqual([expect.objectContaining({ id, state: "Running" })]);
    await events(3, ...interaction());
    await Bun.sleep(60);
    expect((await read(peer, watchId, id)).rows).toEqual([expect.objectContaining({ id, state: "Running" })]);
    await marker("child-more");
    await events(4, childItem("completed"), childTurn("turn/completed", "completed"), childItem("completed", "item/completed"));
    await Bun.sleep(60);
    expect((await read(peer, watchId, id)).detail).toMatchObject({ state: "Finished", result: "There are 10 rakes.", moreSteps: true });
    expect(ended.entries.filter(({ helper }) => helper)).toHaveLength(1);
  }, true);
});

test("a completed child turn writes one finished card before its parent item", async () => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId, revision } = await run(peer, launch, chat, "Helper fixture WORKING");
    await events(1, childTurn("turn/completed", "completed"));
    const finished = await nextView(peer, watchId, revision, (view) => view.entries.some(({ helper }) => helper));
    const cards = finished.entries.filter(({ helper }) => helper);
    expect(cards.map(({ text }) => text)).toEqual(["Shed note · Finished"]);
    expect((await read(peer, watchId)).detail?.state).toBe("Finished");
    await events(2, childItem("completed"), childItem("completed", "item/completed"));
    await Bun.sleep(60);
    expect((await world.view(peer, chat)).entries.filter(({ helper }) => helper)).toEqual(cards);
  }, true);
});

test.each(["failed", "interrupted", "parent interrupted", "release"] as const)("a named child settles correctly on %s", async (signal) => {
  const chat = await openCodex();
  await world.wire(async (peer, launch) => {
    const { watchId, revision } = await run(peer, launch, chat, "Helper fixture WORKING");
    if (signal === "release") await marker("app-exit");
    else if (signal === "parent interrupted") await events(1, childItem("interrupted"));
    else if (signal === "interrupted") await events(1, childItem("completed"), childTurn("turn/completed", signal));
    else await events(1, childTurn("turn/completed", signal), childItem("completed"));
    await nextView(peer, watchId, revision, (view) => view.entries.some(({ helper }) => helper));
    expect((await read(peer, watchId)).detail?.state).toBe(signal === "failed" ? "Failed" : "Stopped");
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

test("an unverified terminal cannot hold a WORKING report beyond the normal grace", async () => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Plan the work");
  await world.setLead(lead, null);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--agent", "codex",
    "--message", "Helper fixture terminal WORKING"], world.io(lead))).toBe(0);
  await world.wire(async (peer, _launch, rows) => {
    const link = rows.find((row) => row.entity === "lane");
    if (link?.entity !== "lane") throw new Error("Lane missing");
    const initial = await world.view(peer, { sessionId: link.value.sessionId, agentId: link.value.id });
    if (initial.turn?.outcome !== "completed") await nextView(peer, initial.watchId, initial.revision, (view) => view.turn?.outcome === "completed");
    expect((await read(peer, initial.watchId)).detail).toMatchObject({ state: "Running", canStop: true });
    world.clock.advance(30_000);
    const report = query.nextPrompt();
    expect(await Promise.race([report, Bun.sleep(100).then(() => "held")])).toBe("held");
    await marker("terminal-error");
    expect((await read(peer, initial.watchId)).detail).toMatchObject({ state: "Running", canStop: false });
    expect(JSON.stringify((await report)?.message.content)).toContain("STATUS: WORKING");
  }, true);
}, 12_000);

test.each(["message only", "follow-up turn"] as const)("the recorded %s controls the WORKING hold", async (signal) => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Plan the work");
  await world.setLead(lead, null);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--agent", "codex",
    "--message", "Helper fixture WORKING"], world.io(lead))).toBe(0);
  await world.wire(async (peer, _launch, rows) => {
    const link = rows.find((row) => row.entity === "lane");
    if (link?.entity !== "lane") throw new Error("Lane missing");
    const initial = await world.view(peer, { sessionId: link.value.sessionId, agentId: link.value.id });
    const { watchId, revision } = initial.turn?.outcome === "completed" ? initial :
      await nextView(peer, initial.watchId, initial.revision, (view) => view.turn?.outcome === "completed");
    await marker("helper-end");
    const finished = await nextView(peer, watchId, revision, (view) => view.entries.some(({ helper }) => helper));
    await events(1, ...interaction(), ...(signal === "follow-up turn" ? [childTurn("turn/started")] : []));
    await Bun.sleep(60);
    expect((await read(peer, watchId)).rows).toEqual([expect.objectContaining({ state: signal === "message only" ? "Finished" : "Running" })]);
    const report = query.nextPrompt();
    world.clock.advance(29_000);
    expect(await Promise.race([report, Bun.sleep(100).then(() => "held")])).toBe("held");
    world.clock.advance(1000);
    if (signal === "follow-up turn") {
      expect(await Promise.race([report, Bun.sleep(100).then(() => "held")])).toBe("held");
      await events(2, childItem("completed"));
      await Bun.sleep(60);
      expect((await read(peer, watchId)).detail?.state).toBe("Finished");
      world.clock.advance(30_000);
    }
    expect(JSON.stringify((await report)?.message.content)).toContain("STATUS: WORKING");
    expect(finished.entries.filter(({ helper }) => helper)).toHaveLength(1);
  }, true);
}, 12_000);
