import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "@lanehouse/contracts";
import { LaneWorld } from "./lane-fixture.ts";
import { type FakeQuery } from "./fake-claude.ts";
import { command, type WireClient } from "./wire-client.ts";
import handbacks from "./fixtures/helper-handback.json";

let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-helper-details-");
}, 15_000);
afterEach(async () => world.tearDown(), 15_000);

function task(query: FakeQuery, id: string, description: string, kind = "local_agent", fields = {}) {
  query.emit({ type: "system", subtype: "task_started", task_id: id, run_id: `${id}-run`, task_type: kind,
    description, is_backgrounded: true, ...fields });
  world.clock.advance(1);
}
function end(query: FakeQuery, id: string, status = "completed") {
  query.emit({ type: "system", subtype: "task_notification", task_id: id, run_id: `${id}-run`, status, summary: "Done" });
}
function read(peer: WireClient, watchId: string, fields: { id?: string; version?: number; stop?: boolean } = {}) {
  peer.send({ type: "chat.helpers", requestId: crypto.randomUUID(), watchId, ...fields });
  return peer.take("chat.helpers.result");
}

function step(index: number) {
  return { type: "assistant", message: { id: `msg-${index}`, content: [
    { type: "tool_use", id: `tool-${index}`, name: "Read", input: { file_path: `shelf-${index}.txt` } },
  ] } } as SessionMessage;
}

test("three helpers including a nested helper and one command stop independently through one page", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  task(query, "one", "One");
  task(query, "two", "Two");
  task(query, "nested", "Nested", "local_agent", { parent_task_id: "one", prompt: "Inspect the last shelf" });
  task(query, "nested-command", "Wait inside nested", "local_bash", { parent_task_id: "nested", is_backgrounded: false });
  task(query, "watch", "Watch", "local_bash");
  const calls: string[] = [];
  const finishStop = Promise.withResolvers<void>();
  Object.assign(query, { stopTask: async (id: string) => {
    calls.push(id);
    await finishStop.promise;
    end(query, id, "stopped");
  } });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const { rows } = await read(peer, watchId);
    expect(rows.map(({ name }) => name)).toEqual(["Watch", "Nested", "Two", "One"]);
    expect(rows[1]).toMatchObject({ parent: rows[3]!.id });
    const id = rows[1]!.id;
    await read(peer, watchId, { id, stop: true });
    expect((await read(peer, watchId, { id, stop: true })).rows.find((row) => row.id === id)?.state).toBe("Stopping");
    end(query, "two");
    world.clock.advance(10);
    finishStop.resolve();
    await peer.find((message): message is Extract<ServerMessage, { type: "chat.view" }> =>
      !(message instanceof Uint8Array) && message.type === "chat.view" && message.entries.some(({ text }) => text.startsWith("Nested · Stopped")));
    const settled = await read(peer, watchId);
    expect(settled.rows.map(({ name }) => name)).toEqual(["Watch", "One", "Nested", "Two"]);
    expect(Object.fromEntries(settled.rows.map(({ name, state }) => [name, state])))
      .toEqual({ Watch: "Running", Nested: "Stopped", Two: "Finished", One: "Running" });
    expect((await read(peer, watchId, { id: rows[2]!.id, stop: true })).stopFailed).toBe(true);
    expect(calls).toEqual(["nested"]);
    await read(peer, watchId, { id: rows[0]!.id, stop: true });
    expect((await read(peer, watchId)).rows.find(({ id }) => id === rows[0]!.id)?.state).toBe("Stopped");
  }, true);
  expect(calls).toEqual(["nested", "watch"]);
  expect(query.interrupts).toBe(0);
  await world.say(chat, "Keep going");
});

test("helper progress invalidates only the selected read and bounds steps and command output", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  task(query, "one", "Check", "local_agent", { prompt: "<script>check</script>\u202e" });
  task(query, "shell", "Watch", "local_bash");
  const saved = Array.from({ length: 45 }, (_, i) => step(i));
  saved[43] = { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash",
    input: { description: "Run checks", command: "a".repeat(3500) } }] } } as SessionMessage;
  const reads: string[] = [];
  Object.assign(world.fake.history, { subagentMessages: async (_session: string, agentId: string) => {
    reads.push(agentId);
    return saved;
  } });
  Object.assign(query, { taskOutput: async () => ({ output: "x".repeat(50_000) + "<end>", truncated: true }) });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const { rows } = await read(peer, watchId);
    const id = rows.find(({ name }) => name === "Check")!.id;
    world.clock.advance(3000);
    const { detail } = await read(peer, watchId, { id });
    expect(detail).toMatchObject({ prompt: "<script>check</script>", earlier: 5 });
    expect(detail!.steps).toHaveLength(40);
    expect(detail!.steps?.at(-1)).toBe("Read shelf-44.txt");
    expect(detail!.steps?.at(-2)).toMatch(/^Run checks[\s\S]+\(cut\)$/u);
    expect(detail!.steps?.at(-2)?.length).toBeLessThanOrEqual(2000);
    world.clock.advance(3000);
    expect((await read(peer, watchId, { id, version: detail!.version })).detail?.steps).toBeUndefined();
    expect(reads).toEqual(["one"]);
    saved.push(step(45));
    query.emit({ type: "system", subtype: "task_progress", task_id: "one", run_id: "one-run", last_tool_name: "Read" });
    world.clock.advance(3000);
    expect((await read(peer, watchId, { id, version: detail!.version })).detail?.steps?.at(-1)).toBe("Read shelf-45.txt");
    world.clock.advance(3000);
    expect((await read(peer, watchId, { id: rows[0]!.id })).detail?.output).toMatch(/^…[\s\S]*<end>$/u);
    expect(reads).toEqual(["one", "one"]);
  }, true);
});

test("a refused stop and a foreign or old ID never disturb another chat", async () => {
  const chat = await world.openChat();
  const other = await world.openChat("Other");
  const query = await world.say(chat, "Check the shelves");
  const foreign = await world.say(other, "Check the floor");
  task(query, "same", "Old");
  task(foreign, "same", "Other");
  const calls: string[] = [];
  Object.assign(query, { stopTask: async (id: string) => { calls.push(id); throw new Error("Unavailable"); } });
  const foreignId = await world.wire(async (peer) => (await read(peer, (await world.view(peer, other)).watchId)).rows[0]!.id, true);
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const id = (await read(peer, watchId)).rows[0]!.id;
    expect((await read(peer, watchId, { id: foreignId, stop: true })).stopFailed).toBe(true);
    const refused = await read(peer, watchId, { id, stop: true });
    expect(refused.stopFailed || (await read(peer, watchId)).stopFailed).toBe(true);
    task(query, "same", "New", "local_agent", { run_id: "same-run-2" });
    expect((await read(peer, watchId, { id, stop: true })).stopFailed).toBe(true);
  }, true);
  expect(calls).toEqual(["same"]);
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    for (const fields of [{}, { id: foreignId, stop: true }]) {
      peer.send({ type: "chat.helpers", requestId: crypto.randomUUID(), watchId, ...fields });
      expect(await peer.take("error")).toMatchObject({ code: "FORBIDDEN" });
    }
  });
});

test("restart resolves a saved result line to the server-side helper ID and has no running rows", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  const nativeId = query.options.sessionId!;
  const messages = handbacks.map((row) => ({ ...row, type: "user" as const, uuid: crypto.randomUUID(), session_id: nativeId,
    parent_tool_use_id: null, parent_agent_id: null }));
  world.fake.save(nativeId, world.root, messages as SessionMessage[]);
  const reads: string[] = [];
  Object.assign(world.fake.history, { subagentMessages: async (_session: string, id: string) => {
    reads.push(id);
    return [step(1)];
  } });
  task(query, "lost", "Running before restart");
  await world.launch.stop();
  await world.start();
  await world.wire(async (peer) => {
    const { watchId, entries } = await world.view(peer, chat);
    expect((await read(peer, watchId)).rows).toEqual([]);
    const saved = entries.find(({ id }) => id.startsWith("helper:"));
    expect(saved).toBeDefined();
    const detail = (await read(peer, watchId, { id: saved!.id })).detail;
    expect(detail?.steps).toEqual(["Read shelf-1.txt"]);
    expect(detail?.elapsed).toBeUndefined();
    expect(reads).toHaveLength(1);
    const source = messages.find((row) => "runId" in row.origin && saved!.id === `helper:${row.origin.runId}`);
    expect(reads[0]).toBe(/<task-id>([^<]+)/u.exec(String(source?.message.content))?.[1]);
  }, true);
});

test("a late Stop refusal cannot clear a newer Stop, and a terminal event clears the failure", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  task(query, "one", "Check");
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let calls = 0;
  Object.assign(query, { stopTask: () => (++calls === 1 ? first : second).promise });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const id = (await read(peer, watchId)).rows[0]!.id;
    await read(peer, watchId, { id, stop: true });
    world.clock.advance(10_000);
    expect((await read(peer, watchId, { id })).stopFailed).toBe(true);
    await read(peer, watchId, { id, stop: true });
    first.reject(new Error("Earlier provider refusal"));
    expect((await read(peer, watchId, { id })).detail?.state).toBe("Stopping");
    second.reject(new Error("Provider refusal"));
    expect((await read(peer, watchId, { id })).stopFailed).toBe(true);
    end(query, "one", "stopped");
    const page = await read(peer, watchId, { id });
    expect(page.detail?.state).toBe("Stopped");
    expect(page.stopFailed).toBe(false);
  }, true);
});

test("oversized multibyte summaries and hostile text fit in a single details response", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  const unpaired = "\ud800".repeat(2000);
  for (let index = 0; index < 40; index++) task(query, `one${index}`, "棚".repeat(128), "local_agent", { prompt: unpaired });
  query.emit({ type: "system", subtype: "task_notification", task_id: "one39", status: "completed", summary: unpaired });
  Object.assign(world.fake.history, { subagentMessages: async () => Array.from({ length: 45 }, () => ({
    type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "棚".repeat(1980) } }] },
  })) });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const page = await read(peer, watchId);
    expect(page.rows).toHaveLength(40);
    expect(page.detail?.earlier).toBeGreaterThan(5);
    expect(page.detail?.prompt?.isWellFormed()).toBe(true);
  }, true);
});

test("details shows the helper's report instead of the delivery notice", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  task(query, "one", "Check");
  query.emit({ type: "user", message: { role: "user", content: "Internal delivery" }, origin: { kind: "peer",
    senderTaskId: "one", handback: true, handbackReportText: "Shelves checked\nOne needs repair." } });
  query.emit({ type: "system", subtype: "task_notification", task_id: "one", status: "completed",
    summary: "This agent's report was delivered to the main chat." });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    expect((await read(peer, watchId)).detail?.result).toBe("Shelves checked\nOne needs repair.");
  }, true);
});

test("a helper missing from the full provider list cannot be stopped during the wake grace", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Check the shelves");
  task(query, "one", "Check");
  const calls: string[] = [];
  Object.assign(query, { stopTask: async (id: string) => { calls.push(id); } });
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const id = (await read(peer, watchId)).rows[0]!.id;
    query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    expect((await read(peer, watchId, { id, stop: true })).stopFailed).toBe(true);
  }, true);
  expect(calls).toEqual([]);
});

test("a background launch links the chat command even when its events omit the tool ID, and empty output is unavailable", async () => {
  const chat = await world.openChat();
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, watchId } = await world.view(peer, chat);
    expect((await peer.command({ ...command("chat.send", { ...chat, generation, text: "Check output", effort: "default" }),
      serverLaunchId })).status).toBe("accepted");
    const query = await world.fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.final("msg-command", { type: "tool_use", name: "Bash", id: "toolu-command", input: { command: "printf shelf" } });
    query.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu-command", content: "Running in background" }] },
      tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "background" } });
    task(query, "background", "Print result", "local_bash");
    task(query, "foreground", "Internal wait", "local_bash", { is_backgrounded: false });
    Object.assign(query, { taskOutput: async () => ({ output: "", truncated: false }) });
    const page = await read(peer, watchId);
    const selected = await read(peer, watchId, { id: page.rows.find(({ name }) => name === "Print result")!.id });
    expect(selected.detail).toMatchObject({ name: "Print result", prompt: "printf shelf", state: "Running" });
    expect(selected.detail?.output).toBeUndefined();
    expect(page.rows.map(({ name }) => name)).toEqual(["Print result"]);
  }, true);
});

test("a stopped helper keeps the elapsed time Lanehouse observed, even when Claude reports a shorter duration", async () => {
  const chat = await world.openChat();
  const query = await world.say(chat, "Watch the shelf");
  task(query, "shelf", "Shelf helper");
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, chat);
    const { id } = (await read(peer, watchId)).rows[0]!;
    world.clock.advance(14_000);
    expect((await read(peer, watchId, { id })).detail?.elapsed).toBe(14_000);
    query.emit({ type: "system", subtype: "task_notification", task_id: "shelf", status: "stopped", usage: { duration_ms: 4000 } });
    expect((await read(peer, watchId, { id })).detail).toMatchObject({ state: "Stopped", elapsed: 14_000 });
  }, true);
});
