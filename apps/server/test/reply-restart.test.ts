import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SDKUserMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Command, ServerMessage } from "../../../packages/contracts/src/index.ts";
import { ClaudeChats } from "../src/agents/claude/runtime.ts";
import { CommandService } from "../src/commands.ts";
import type { FakeQuery } from "./fake-claude.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// A reply that a stop of the server cuts keeps the text the user saw: it is interrupted first, as Stop does, and the
// agent then saves what it wrote so far.

// The longest a stop may take, whatever the agents do: 2 s for interrupted replies to end, 5 s for an agent process to
// end by itself before it is killed, and 1 s for the rest.
const STOP_LIMIT_MS = 8_000;
const continueText = "Lanehouse restarted and stopped what was running in this chat. First check what was already done. Do not repeat finished steps. Then continue.";
type View = Extract<ServerMessage, { type: "chat.view" }>;
let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-reply-restart-");
});
afterEach(async () => { await world.tearDown(); });

const isView = (frame: ServerMessage | Uint8Array): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view";

async function openCodex(title: string): Promise<Chat> {
  return world.wire(async (peer) => {
    const ack = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex-chat", title }));
    expect(ack.status).toBe("applied");
    return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  });
}

// Sends `text`, lets `play` answer it, and waits until the page shows what `shows` asks for.
async function send(chat: Chat, text: string, play: () => Promise<void>, shows: (view: View) => boolean, queue: string[] = []) {
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, chat);
    const args = { ...chat, generation, effort: "default" as const, approvals: true as const };
    expect((await peer.command({ ...command("chat.send", { ...args, text }), serverLaunchId })).status).toBe("accepted");
    await play();
    await peer.find((frame): frame is View => isView(frame) && frame.agentId === chat.agentId && shows(frame));
    for (const waiting of queue) {
      expect((await peer.command({ ...command("chat.queue", { ...args, text: waiting }), serverLaunchId })).status).toBe("applied");
    }
  });
}

const streams = (text: string) => (view: View) => view.entries.some((entry) => entry.role === "assistant" && entry.streaming && entry.text === text);

// A Claude chat whose reply has streamed `text` and goes on.
async function streaming(text: string, queue: string[] = []) {
  const chat = await world.openChat(text.slice(0, 20));
  const before = world.fake.queries.length;
  let query!: FakeQuery;
  let prompt!: SDKUserMessage;
  await send(chat, "Tell me", async () => {
    query = await world.fake.liveQuery(before);
    query.init();
    prompt = (await query.nextPrompt())!;
    query.echo(prompt);
    query.partial({ type: "message_start", message: { id: "reply" } });
    query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  }, streams(text), queue);
  save(query, prompt);
  return { chat, query, prompt };
}

// The agent's saved conversation: the prompt, and the reply text it saved, if any.
function save(query: FakeQuery, prompt: SDKUserMessage, text?: string) {
  const id = query.options.sessionId ?? query.options.resume!;
  const row = (type: "user" | "assistant", uuid: string, message: unknown) =>
    ({ type, uuid, session_id: id, message, parent_tool_use_id: null, parent_agent_id: null }) as SessionMessage;
  world.fake.save(id, world.root, [row("user", String(prompt.uuid), { role: "user", content: "Tell me" }),
    ...(text === undefined ? [] : [row("assistant", crypto.randomUUID(), { id: "reply", role: "assistant", content: [{ type: "text", text }] })])]);
}

// As Claude Code does on an interrupt: it saves the partial reply, then says that the turn was aborted.
function savesWhenInterrupted({ query, prompt }: { query: FakeQuery; prompt: SDKUserMessage }, text: string) {
  query.interrupt = async () => {
    query.interrupts++;
    save(query, prompt, text);
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
    return undefined;
  };
}

async function shown(chat: Chat) { return world.wire((peer) => world.view(peer, chat)); }
const words = (view: View) => view.entries.filter(({ role }) => role === "assistant").map(({ text }) => text);

function outcome(chat: Chat) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ outcome: string }, [string]>("SELECT outcome FROM protocol_chats WHERE agent_id = ?").get(chat.agentId)?.outcome;
}

async function stopMs() {
  const from = performance.now();
  await world.launch.stop();
  return performance.now() - from;
}

test("a stop interrupts a streaming reply once, and after the start the chat shows its text and says it was cut", async () => {
  const reply = await streaming("Once upon a time");
  savesWhenInterrupted(reply, "Once upon a time");
  expect(await stopMs()).toBeLessThan(1_500);
  expect(reply.query.interrupts).toBe(1);
  // Not recorded as a Stop: the next start finds a turn that was running and says that the restart cut it.
  expect(outcome(reply.chat)).toBe("running");
  await world.start();
  const view = await shown(reply.chat);
  expect(words(view)).toEqual(["Once upon a time"]);
  expect(view.entries.at(-1)).toMatchObject({ role: "notice", text: expect.stringContaining("This reply was interrupted") });
  expect(view.turn?.outcome).toBe("cancelled");
  expect(view.restart?.cut).toBe(view.turn?.id);
});

test("the restart mark survives two starts; competing Continue commands send once and leave the queue paused", async () => {
  const reply = await streaming("Still reading", ["Leave this queued"]);
  savesWhenInterrupted(reply, "Still reading");
  await world.launch.stop();
  await world.start();
  const mark = (await shown(reply.chat)).restart?.cut;
  expect(mark).toBeTruthy();
  await world.launch.stop();
  await world.start();
  expect((await shown(reply.chat)).restart?.cut).toBe(mark);
  const before = world.fake.queries.length;
  const commands: Extract<Command, { op: "chat.restart" }>[] = [];
  const resume = () => world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, reply.chat);
    const input = { ...command("chat.restart", {
      ...reply.chat, generation, id: mark!, action: "continue",
    }), serverLaunchId };
    commands.push(input);
    return peer.command(input);
  });
  const results = await Promise.all([resume(), resume()]);
  expect(results.map(({ status }) => status).sort()).toEqual(["accepted", "rejected"]);
  const accepted = results.find(({ status }) => status === "accepted")!;
  const replay = commands.find(({ commandId }) => commandId === accepted.commandId)!;
  await world.wire(async (peer) => {
    expect((await peer.command(replay)).result).toEqual(accepted.result);
  });
  const query = await world.fake.liveQuery(before);
  query.init();
  const prompt = (await query.nextPrompt())!;
  expect(prompt.message.content).toContain(continueText);
  query.echo(prompt);
  query.result();
  const view = await shown(reply.chat);
  expect(view.restart).toBeUndefined();
  expect(view.queue).toMatchObject({ paused: true, items: [{ preview: "Leave this queued" }] });
});

test("Dismiss and Close clear the saved mark without starting another turn", async () => {
  const first = await streaming("Dismiss this"), second = await streaming("Close this");
  savesWhenInterrupted(first, "Dismiss this");
  savesWhenInterrupted(second, "Close this");
  await world.launch.stop();
  await world.start();
  const before = world.fake.queries.length;
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, restart } = await world.view(peer, first.chat);
    expect(restart?.cut).toBeTruthy();
    expect((await peer.command({ ...command("chat.restart", {
      ...first.chat, generation, id: restart!.cut!, action: "dismiss",
    }), serverLaunchId })).status).toBe("applied");
    expect((await peer.command(command("session.close", { sessionId: second.chat.sessionId }))).status).toBe("applied");
  });
  await world.launch.stop();
  await world.start();
  expect((await shown(first.chat)).restart).toBeUndefined();
  expect(world.fake.queries).toHaveLength(before);
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  expect(db.query("SELECT restart_cut FROM protocol_chats WHERE agent_id = ?").get(second.chat.agentId))
    .toEqual({ restart_cut: null });
});

test("an inactive page cannot Continue or Dismiss a cut, or start a turn", async () => {
  const reply = await streaming("Keep this mark");
  savesWhenInterrupted(reply, "Keep this mark");
  await world.launch.stop();
  await world.start();
  const before = world.fake.queries.length;
  const run = CommandService.prototype.run;
  // Let the page receive a receipt while simulating revocation between frame handling and command admission.
  using revoked = spyOn(CommandService.prototype, "run").mockImplementation(function (this: CommandService, input, context) {
    return run.call(this, input, input.op === "chat.restart" && context.signedInPage ? { ...context, isActive: () => false } : context);
  });
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, restart, turn } = await world.view(peer, reply.chat);
    expect(restart?.cut).toBeTruthy();
    for (const action of ["dismiss", "continue"] as const) {
      expect(await peer.command({ ...command("chat.restart", { ...reply.chat, generation, id: restart!.cut!, action }), serverLaunchId }))
        .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    }
    expect(await shown(reply.chat)).toMatchObject({ restart, turn });
  }, true);
  expect(world.fake.queries).toHaveLength(before);
});

test("a clean stop marks a completed reply with a helper still working", async () => {
  const chat = await world.openChat("Background job");
  const before = world.fake.queries.length;
  await send(chat, "Keep a helper working", async () => {
    const query = await world.fake.liveQuery(before);
    query.init();
    const prompt = (await query.nextPrompt())!;
    query.echo(prompt);
    query.emit({ type: "system", subtype: "task_started", task_id: "helper", run_id: "helper",
      is_backgrounded: true, task_type: "local_agent", description: "Read the shelf" });
    query.final("reply", { type: "text", text: "There is still a helper working." });
    save(query, prompt, "There is still a helper working.");
    query.result();
  }, (view) => view.turn?.outcome === "completed");
  await world.launch.stop();
  await world.start();
  const view = await shown(chat);
  expect(view.turn?.outcome).toBe("completed");
  expect(view.restart?.cut).toBe(view.turn?.id);
  await world.wire(async (peer) => {
    const activity = await peer.take("chat.activity");
    expect(activity.tasks?.some(({ agentId }) => agentId === chat.agentId) ?? false).toBe(false);
  });
  const resumed = world.fake.queries.length;
  await world.wire(async (peer, serverLaunchId) => {
    expect(await peer.command({ ...command("chat.restart", {
      ...chat, generation: view.generation, id: view.restart!.cut!, action: "continue",
    }), serverLaunchId })).toMatchObject({ status: "accepted" });
  });
  const query = await world.fake.liveQuery(resumed);
  query.init();
  expect((await query.nextPrompt())!.message.content).toContain(continueText);
});

test("a Claude turn stopped by the user stays unmarked when a helper is still active at shutdown", async () => {
  const reply = await streaming("A partial reply");
  reply.query.emit({ type: "system", subtype: "task_started", task_id: "helper", run_id: "helper",
    is_backgrounded: true, task_type: "local_agent", description: "Read the shelf" });
  savesWhenInterrupted(reply, "A partial reply");
  const turnId = await world.wire(async (peer, serverLaunchId) => {
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.activity" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.activity" &&
      !!frame.tasks?.some(({ agentId, helpers }) => agentId === reply.chat.agentId && helpers === 1));
    const { generation, turn } = await world.view(peer, reply.chat);
    expect((await peer.command({ ...command("chat.interrupt", { ...reply.chat, generation, turnId: turn!.id }),
      serverLaunchId })).status).toBe("applied");
    return turn!.id;
  }, true);
  expect(outcome(reply.chat)).toBe("cancelled");

  // Claude closes its transport on Stop. Keep the helper summary visible to exercise shutdown with a lingering task.
  const liveTasks = ClaudeChats.prototype.liveTasks;
  const lingering = spyOn(ClaudeChats.prototype, "liveTasks").mockImplementation(function (this: ClaudeChats, agentId) {
    return agentId === reply.chat.agentId ? { active: { helpers: 1, commands: 0, names: ["Read the shelf"] }, lastEnd: 0, graceUntil: 0 }
      : liveTasks.call(this, agentId);
  });
  try {
    await world.launch.stop();
  } finally { lingering.mockRestore(); }
  await world.start();
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, turn, restart } = await world.view(peer, reply.chat);
    expect(turn?.outcome).toBe("cancelled");
    expect(restart).toBeUndefined();
    expect(await peer.command({ ...command("chat.restart", { ...reply.chat, generation, id: turnId, action: "continue" }),
      serverLaunchId })).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  }, true);
});

test("several chats stream and two agents never answer the interrupt: the others keep their text, and the stop ends within its limit", async () => {
  const replies = [await streaming("First text"), await streaming("Second text")];
  for (const [index, reply] of replies.entries()) savesWhenInterrupted(reply, ["First text", "Second text"][index]!);
  const silent = await streaming("Nobody answers");
  // A real process that ignores the interrupt and stays when its input closes.
  const codex = await openCodex("Stuck Codex");
  await send(codex, "hang stream stuck", async () => {}, streams("Half a reply"));

  const took = await stopMs();
  expect(took).toBeGreaterThan(2_000);
  expect(took).toBeLessThan(STOP_LIMIT_MS);
  expect(silent.query.interrupts).toBe(1);
  expect(silent.query.closed).toBe(true);
  await world.start();
  expect(words(await shown(replies[0]!.chat))).toEqual(["First text"]);
  expect(words(await shown(replies[1]!.chat))).toEqual(["Second text"]);
}, 30_000);

test("a chat with no text streaming is closed at once, without an interrupt", async () => {
  const chat = await world.openChat("Quiet");
  const before = world.fake.queries.length;
  let query!: FakeQuery;
  await send(chat, "Think", async () => {
    query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
  }, (view) => !!view.turn?.delivered);
  expect(await stopMs()).toBeLessThan(1_500);
  expect(query.interrupts).toBe(0);
});

test("a reply that ends by itself during the stop counts as completed, and the message queued behind it does not start", async () => {
  const { chat, query, prompt } = await streaming("All of it.", ["Next one"]);
  query.interrupt = async () => {
    save(query, prompt, "All of it.");
    query.final("reply", { type: "text", text: "All of it." });
    query.result();
    return undefined;
  };
  await world.launch.stop();
  expect(outcome(chat)).toBe("completed");
  await world.start();
  const view = await shown(chat);
  expect(words(view)).toEqual(["All of it."]);
  expect(view.queue).toMatchObject({ paused: true, items: [{ preview: "Next one" }] });
  expect(view.queue!.items[0]!.unconfirmed).toBeUndefined();
  expect(view.restart).toBeUndefined();
  expect(world.fake.queries).toHaveLength(1);
});

test("a chat that waits for an answer is not interrupted, so its question is still there after the start", async () => {
  const { chat, query } = await streaming("Before I go on");
  await world.wire(async (peer) => {
    await world.view(peer, chat);
    void query.ask([{ question: "Which one?", header: "Pick", multiSelect: false,
      options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
    await peer.find((frame): frame is View => isView(frame) && !!frame.requests?.length);
  });
  await world.launch.stop();
  expect(query.interrupts).toBe(0);
  await world.start();
  expect((await shown(chat)).requests).toMatchObject([{ questions: [{ text: "Which one?" }] }]);
  expect((await shown(chat)).restart?.cut).toBeTruthy();
});

test("a Codex reply gets the same interrupt, and its turn counts as cut by the restart", async () => {
  const codex = await openCodex("Codex");
  await send(codex, "hang stream", async () => {}, streams("Half a reply"));
  expect(await stopMs()).toBeLessThan(1_500);
  expect(readFileSync(join(world.dir, "fake-codex-state.json.log"), "utf8").match(/"kind":"interrupt"/gu)).toHaveLength(1);
  expect(outcome(codex)).toBe("running");
  await world.start();
  await world.wire(async (peer) => {
    expect((await peer.take("chat.activity")).restartCuts).toContain(codex.agentId);
  });
});

// Stops the server while a Claude chat streams and never answers its interrupt, so the stop waits its full time;
// `during` runs inside that wait, `before` just before the stop.
async function stopWhile(during: () => Promise<void> | void, before?: () => Promise<void>) {
  const { query } = await streaming("Nobody answers");
  await before?.();
  const stopped = world.launch.stop();
  while (!query.interrupts) await Bun.sleep(5);
  await during();
  await stopped;
}

test("a send still being prepared when the server stops starts no agent, also when its sign-in check answers during the wait", async () => {
  const chat = await world.openChat("Late");
  await shown(chat);
  const { auth } = world.fake;
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  await stopWhile(() => answered.resolve(), async () => {
    world.fake.auth = async () => {
      asked.resolve();
      await answered.promise;
      return auth();
    };
    await send(chat, "late prompt", () => asked.promise, (view) => view.turn?.outcome === "running");
  });
  expect(world.fake.queries).toHaveLength(1);
});

test("a turn that fails during the stop has ended: a later result of the same agent does not make it completed", async () => {
  const chat = await world.openChat("Fails");
  const before = world.fake.queries.length;
  let query!: FakeQuery;
  await send(chat, "Think", async () => {
    query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
  }, (view) => !!view.turn?.delivered);
  await stopWhile(() => {
    query.result(true);
    query.result();
  });
  expect(outcome(chat)).toBe("failed");
  await world.start();
  expect((await shown(chat)).restart).toBeUndefined();
});

test("a Codex chat's queue outlives a restart too, and only Resume sends it", async () => {
  const codex = await openCodex("Codex queue");
  await send(codex, "hang", async () => {}, (view) => !!view.turn?.delivered, ["after the restart"]);
  await world.launch.stop();
  const starts = () => readFileSync(join(world.dir, "fake-codex-state.json.log"), "utf8").match(/"kind":"start"/gu)!.length;
  const sent = starts();
  await world.start();
  await world.wire(async (peer, serverLaunchId) => {
    expect((await peer.take("chat.activity")).paused).toEqual([codex.agentId]);
    // From the table: the wire refuses the fake Codex's turn ids in a view that was read again.
    using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
    const rows = db.query<{ id: string; text: string }, []>("SELECT id, text FROM protocol_chat_queue").all();
    expect(rows).toMatchObject([{ text: "after the restart" }]);
    expect(starts()).toBe(sent);
    const resumed = await peer.command({ ...command("chat.queue_resume", { ...codex, itemId: rows[0]!.id, effort: "default" }), serverLaunchId });
    expect(resumed.status).toBe("applied");
  });
  for (let i = 0; i < 200 && outcome(codex) !== "completed"; i++) await Bun.sleep(10);
  expect(outcome(codex)).toBe("completed");
  expect(starts()).toBe(sent + 1);
});

test("a reply that streams while an approval waits is interrupted too, and keeps its text", async () => {
  const reply = await streaming("Still writing");
  savesWhenInterrupted(reply, "Still writing");
  let answer!: Promise<unknown>;
  await world.wire(async (peer) => {
    await world.view(peer, reply.chat);
    answer = reply.query.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal,
      toolUseID: `toolu_${crypto.randomUUID()}`, requestId: crypto.randomUUID(), agentID: "helper" } as never);
    const view = await peer.find((frame): frame is View => isView(frame) && !!frame.approvals?.length);
    expect(streams("Still writing")(view)).toBe(true);
  });
  await world.launch.stop();
  expect(reply.query.interrupts).toBe(1);
  expect(await answer).toMatchObject({ behavior: "deny" });
  expect(outcome(reply.chat)).toBe("running");
  await world.start();
  const view = await shown(reply.chat);
  expect(words(view)).toEqual(["Still writing"]);
  expect(view.approvals).toBeUndefined();
  expect(view.restart?.cut).toBeTruthy();
});

test("a turn with no text on screen that ends while another chat holds the stop is completed, and its queue does not start", async () => {
  const chat = await world.openChat("Quiet end");
  const before = world.fake.queries.length;
  let query!: FakeQuery;
  let prompt!: SDKUserMessage;
  await send(chat, "Think", async () => {
    query = await world.fake.liveQuery(before);
    query.init();
    prompt = (await query.nextPrompt())!;
    query.echo(prompt);
  }, (view) => !!view.turn?.delivered, ["Next one"]);
  await stopWhile(() => {
    save(query, prompt, "Done.");
    query.final("reply", { type: "text", text: "Done." });
    query.result();
  });
  expect(query.interrupts).toBe(0);
  expect(outcome(chat)).toBe("completed");
  await world.start();
  const { queue } = await shown(chat);
  expect(queue).toMatchObject({ paused: true, items: [{ preview: "Next one" }] });
  expect(queue!.items[0]!.unconfirmed).toBeUndefined();
});
