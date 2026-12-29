import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookCallback, HookInput, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { CHAT_QUEUE_LIMIT, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, WireClient } from "./wire-client.ts";

type View = Extract<ServerMessage, { type: "chat.view" }>;
type Chat = { agentId: string; sessionId: string };
let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;
let clock: FakeClock;
const peers = new Set<WireClient>();
let gate: (root: string) => Promise<boolean> | boolean;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-queue-")));
  root = await mkdtemp(join(dir, "demo-app-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  clock = new FakeClock();
  gate = () => true;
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
    update: { checkout: root },
    commands: { claude: fake, chatClock: clock, workspaceAllowed: () => true, chatWorkspaceGate: (root) => gate(root) },
  });
}

async function connect() {
  const peer = new WireClient(launch, true, 4000);
  peers.add(peer);
  const welcome = await peer.open();
  const { rows } = await peer.snapshot();
  return { peer, launchId: welcome.serverLaunchId, rows };
}

function view(peer: WireClient, predicate: (view: View) => boolean) {
  return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && predicate(frame));
}

const queued = (frame: View) => frame.queue?.items.map(({ preview }) => preview) ?? [];
const same = (frame: View, previews: string[], paused = false) =>
  JSON.stringify(queued(frame)) === JSON.stringify(previews) && !!frame.queue?.paused === paused;

async function openChat(title = "Queue chat"): Promise<Chat> {
  const { peer } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title }));
  expect(ack.status).toBe("applied");
  peer.socket.close();
  return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
}

// A watching client on `chat`: sends, queues, removes and resumes with this launch's id.
async function client(chat: Chat) {
  const { peer, launchId, rows } = await connect();
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...chat, watchId });
  let current = await view(peer, (frame) => frame.watchId === watchId && frame.state !== "loading");
  const run = <Op extends "chat.send" | "chat.queue" | "chat.queue_remove" | "chat.queue_resume" | "chat.interrupt" | "chat.fresh_context">(
    op: Op, args: Parameters<typeof command<Op>>[1], id?: string,
  ) => peer.command({ ...command(op, args, id), serverLaunchId: launchId });
  return {
    peer, launchId, rows,
    get generation() { return current.generation; },
    get current() { return current; },
    async until(predicate: (frame: View) => boolean) {
      current = await view(peer, (frame) => frame.watchId === watchId && predicate(frame));
      return current;
    },
    send: (text: string, freshIntentId?: string) =>
      run("chat.send", { effort: "default", ...chat, generation: current.generation, text, ...(freshIntentId && { freshIntentId }) }),
    queue: (text: string, id?: string) => run("chat.queue", { effort: "default", ...chat, generation: current.generation, text }, id),
    remove: (itemId: string, id?: string) => run("chat.queue_remove", { ...chat, itemId }, id),
    // Resume names the head this tab last saw.
    resume: (itemId = current.queue?.items[0]?.id ?? crypto.randomUUID()) => run("chat.queue_resume", { effort: "default", ...chat, itemId }),
    stop: (turnId: string, generation = current.generation) => run("chat.interrupt", { ...chat, generation, turnId }),
    arm: () => run("chat.fresh_context", { ...chat, generation: current.generation, action: "arm" }),
  };
}

// The CLI for `chat`: the first send opens it; later prompts arrive on the same one.
async function cli(index = 0) {
  const query = await fake.liveQuery(index);
  query.init();
  return query;
}

function reply(query: FakeQuery, prompt: SDKUserMessage, { error = false, deliver = true } = {}) {
  if (deliver) {
    query.echo(prompt);
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "ok" });
  } else {
    query.emit({ type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" });
  }
  query.result(error);
}

// Resolves with the next prompt the CLI reads; `taken()` says whether it has arrived yet.
function nextPrompt(query: FakeQuery) {
  let arrived: SDKUserMessage | undefined;
  const promise = query.nextPrompt().then((prompt) => (arrived = prompt));
  return { promise, taken: () => arrived };
}

function text(prompt: SDKUserMessage) { return prompt.message.content; }

// Holds every chat workspace check from now until release(), then answers `allow`.
function holdWorkspace(allow = true) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  gate = async () => {
    reached.resolve();
    await released.promise;
    return allow;
  };
  return { reached: reached.promise, release: () => {
    gate = () => true;
    released.resolve();
  } };
}

test("FIFO: queued messages wait while Claude works, a replayed queue command adds one row, each starts after a result", async () => {
  const chat = await openChat();
  const one = await client(chat);
  const two = await client(chat);
  const a = await one.send("A");
  expect(a.status).toBe("accepted");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  expect(text(first)).toBe("A");

  const bId = Bun.randomUUIDv7();
  const b = await one.queue("B", bId);
  expect(b).toMatchObject({ status: "applied", result: { entryId: bId } });
  expect((await one.queue("C")).status).toBe("applied");
  // The same command from a second tab is the same command: one row.
  expect(await two.queue("B", bId)).toMatchObject({ status: "applied", result: { entryId: bId } });
  expect((await two.queue("B changed", bId)).code).toBe("COMMAND_ID_CONFLICT");
  await two.until((frame) => same(frame, ["B", "C"]));

  const second = nextPrompt(query);
  await one.until((frame) => same(frame, ["B", "C"]));
  expect(second.taken()).toBeUndefined();

  reply(query, first);
  const b2 = await second.promise;
  expect(text(b2!)).toBe("B");
  expect(b2!.uuid as string).not.toBe(bId);
  const running = await two.until((frame) => same(frame, ["C"]) && frame.turn?.outcome === "running");
  expect(running.entries.some((entry) => entry.id === b2!.uuid && entry.role === "user")).toBe(true);

  const third = nextPrompt(query);
  reply(query, b2!);
  expect(text((await third.promise)!)).toBe("C");
  await one.until((frame) => !frame.queue && frame.turn?.outcome === "running");
  expect(fake.queries).toHaveLength(1);
});

test("Remove takes a waiting message out; once it has started, Remove finds nothing", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  const b = await tab.queue("B");
  const c = await tab.queue("C");
  const removeId = Bun.randomUUIDv7();
  expect((await tab.remove(b.result!.entryId!, removeId)).status).toBe("applied");
  expect((await tab.remove(b.result!.entryId!, removeId)).status).toBe("applied"); // the same command is not re-run
  await tab.until((frame) => same(frame, ["C"]));
  expect((await tab.remove(crypto.randomUUID())).code).toBe("NOT_FOUND");

  const next = nextPrompt(query);
  reply(query, first);
  expect(text((await next.promise)!)).toBe("C");
  expect((await tab.remove(c.result!.entryId!)).code).toBe("NOT_FOUND");
});

test("Stop pauses the queue before it interrupts, so a result racing the Stop does not start the next message", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  query.echo(first);
  await tab.queue("B");
  query.interruptResponse = new Promise(() => {}); // the CLI has not answered the interrupt yet
  const stopping = tab.stop(a.result!.turnId!);
  await tab.until((frame) => frame.interrupt === "stopping" && same(frame, ["B"], true));
  // The turn's own success result arrives before the interrupt takes effect.
  const next = nextPrompt(query);
  query.result();
  expect((await stopping).status).toBe("applied");
  await tab.until((frame) => frame.turn?.outcome !== "running" && same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();

  // The Stop released that CLI: Resume starts B on a new one.
  fake.save(query.options.sessionId!, root, []);
  expect((await tab.resume()).status).toBe("applied");
  const fresh = await cli(1);
  const b = (await fresh.nextPrompt())!;
  expect(text(b)).toBe("B");
  await tab.until((frame) => !frame.queue && frame.turn?.outcome === "running");
});

test("a failed reply pauses the queue; Resume starts the head once, a second Resume changes nothing", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  await tab.queue("C");
  const next = nextPrompt(query);
  reply(query, first, { error: true });
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B", "C"], true));
  expect(next.taken()).toBeUndefined();

  expect((await tab.resume()).status).toBe("applied");
  expect(text((await next.promise)!)).toBe("B");
  await tab.until((frame) => same(frame, ["C"]) && frame.turn?.outcome === "running");
  expect((await tab.resume()).status).toBe("applied");
  const after = nextPrompt(query);
  expect((await tab.remove(crypto.randomUUID())).code).toBe("NOT_FOUND"); // one more round trip
  expect(after.taken()).toBeUndefined();
});

test("while paused and idle, a typed message sends now and the queue stays paused", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  reply(query, first, { error: true });
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B"], true));

  const typed = await tab.send("Typed");
  expect(typed.status).toBe("accepted");
  const prompt = (await query.nextPrompt())!;
  expect(text(prompt)).toBe("Typed");
  const next = nextPrompt(query);
  reply(query, prompt);
  await tab.until((frame) => frame.turn?.id === typed.result!.turnId && frame.turn?.outcome === "completed" && same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();

  // With no turn in progress there is nothing to wait behind: a queue command is refused (the client sends instead).
  expect((await tab.queue("Now")).code).toBe("STALE_REQUEST");
  await tab.until((frame) => same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
});

test("the queue refuses an eleventh message, a stale generation, a reset command, and Start a fresh session", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  await cli();
  for (let index = 1; index <= CHAT_QUEUE_LIMIT; index++) expect((await tab.queue(`Q${index}`)).status).toBe("applied");
  expect((await tab.queue("Q11")).code).toBe("CAPACITY");
  expect((await tab.queue("/clear")).code).toBe("INVALID_COMMAND");
  expect((await tab.arm()).code).toBe("SESSION_BUSY");
  const { peer, launchId } = await connect();
  const stale = await peer.command({
    ...command("chat.queue", { effort: "default", ...chat, generation: crypto.randomUUID(), text: "stale" }), serverLaunchId: launchId,
  });
  expect(stale.code).toBe("NOT_FOUND");
  const long = "word ".repeat(100) + "é".repeat(300);
  const view = await tab.until((frame) => (frame.queue?.items.length ?? 0) === CHAT_QUEUE_LIMIT);
  expect(view.queue!.items[0]!.preview).toBe("Q1");
  expect((await tab.remove(view.queue!.items[0]!.id)).status).toBe("applied");
  expect((await tab.queue(long)).status).toBe("applied");
  const row = (await tab.until((frame) => queued(frame).at(-1)?.endsWith("…") ?? false)).queue!.items.at(-1)!;
  expect(row.truncated).toBe(true);
  expect(row.preview.length).toBeLessThanOrEqual(200);
});

test("the queue outlives a restart, paused, and the new launch refuses the old launch's queue commands", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  await query.nextPrompt();
  const b = await tab.queue("B");
  await tab.until((frame) => same(frame, ["B"]));
  const oldLaunch = tab.launchId;
  for (const peer of peers) peer.socket.close();
  peers.clear();
  fake.save(query.options.sessionId!, root, []);
  await launch.stop();
  await start();

  const after = await client(chat);
  expect(after.launchId).not.toBe(oldLaunch);
  const frame = after.current;
  expect(frame.state).toBe("ready");
  expect(same(frame, ["B"], true)).toBe(true);
  // The same message, so the page that queued it can still edit it.
  expect(frame.queue!.items[0]!.id).toBe(b.result!.entryId!);
  const { peer } = await connect();
  for (const old of [
    command("chat.queue_remove", { ...chat, itemId: b.result!.entryId! }),
    command("chat.queue_resume", { effort: "default", ...chat, itemId: b.result!.entryId! }),
    command("chat.queue", { effort: "default", ...chat, generation: frame.generation, text: "late" }),
  ]) {
    expect((await peer.command({ ...old, serverLaunchId: oldLaunch })).code).toBe("WRONG_LAUNCH");
  }
});

test("the browser hears which chats have a paused queue, from any page, until Resume or Remove ends it", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  // A page that does not watch this chat.
  const { peer: home } = await connect();
  const marks = (done: (paused: string[] | undefined) => boolean) => home.find((frame): frame is Extract<ServerMessage, { type: "chat.activity" }> =>
    !(frame instanceof Uint8Array) && frame.type === "chat.activity" && done(frame.paused));
  expect((await home.take("chat.activity")).paused).toBeUndefined();
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  // A queue that moves on by itself is not said.
  await tab.until((frame) => same(frame, ["B"]));
  expect((await home.take("chat.activity")).paused).toBeUndefined();
  reply(query, first, { error: true });
  expect((await marks((paused) => !!paused)).paused).toEqual([chat.agentId]);
  await tab.until((frame) => same(frame, ["B"], true));
  expect((await tab.remove(tab.current.queue!.items[0]!.id)).status).toBe("applied");
  expect((await marks((paused) => !paused)).paused).toBeUndefined();
});

test("Close is refused while a paused queue holds a message; once it is removed, Close applies", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  reply(query, first, { error: true });
  // The reply failed: the chat is idle and the queue is paused, holding B.
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B"], true));
  const { peer } = await connect();
  expect(await peer.command(command("session.close", { sessionId: chat.sessionId })))
    .toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(queued(tab.current)).toEqual(["B"]);
  expect((await tab.remove(tab.current.queue!.items[0]!.id)).status).toBe("applied");
  await tab.until((frame) => !frame.queue);
  expect((await peer.command(command("session.close", { sessionId: chat.sessionId }))).status).toBe("applied");
});

// Known limit: a queued message that becomes a turn carries a pending role notice exactly as a typed one
// does, and exactly once.
function promptHook(query: FakeQuery): HookCallback {
  const hook = query.options.hooks?.UserPromptSubmit?.[0]?.hooks[0];
  if (!hook) throw new Error("No UserPromptSubmit hook");
  return hook;
}

async function hookContext(query: FakeQuery, prompt: SDKUserMessage) {
  const output = await promptHook(query)({
    // As the CLI sends it for a prompt Lanehouse pushed through the SDK (the hook checks both).
    session_id: query.options.sessionId ?? query.options.resume!, source: "sdk",
    transcript_path: "/t", cwd: root, hook_event_name: "UserPromptSubmit", prompt: text(prompt),
  } as HookInput, undefined, { signal: new AbortController().signal });
  return (output as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
}

async function makeLead(chat: Chat) {
  const { peer, rows } = await connect();
  const project = rows.find((row) => row.entity === "project" && row.value.root === root);
  if (project?.entity !== "project") throw new Error("Missing project");
  const receipt = await peer.command(command("project.set_lead", {
    projectId: project.value.id, sessionId: chat.sessionId, expectedSessionId: null,
  }));
  expect(receipt.status).toBe("applied");
}

const LEAD = /^## Lanehouse role: project lead\n/u;

test("a role notice rides on the first prompt only, while queued messages wait behind it", async () => {
  const chat = await openChat("Lead chat");
  const tab = await client(chat);
  await tab.send("Warm");
  const query = await cli();
  const warm = (await query.nextPrompt())!;
  reply(query, warm);
  await tab.until((frame) => frame.turn?.outcome === "completed");

  await makeLead(chat);
  await tab.send("A");
  const a = (await query.nextPrompt())!;
  await tab.queue("B");
  await tab.queue("C");
  // The CLI runs the prompt hook for A, then again before A is confirmed (a second hook call for the same turn).
  expect(await hookContext(query, a)).toMatch(LEAD);
  expect(await hookContext(query, a)).toBeUndefined();
  const next = nextPrompt(query);
  reply(query, a);
  const b = (await next.promise)!;
  expect(text(b)).toBe("B");
  expect(await hookContext(query, b)).toBeUndefined();
  const last = nextPrompt(query);
  reply(query, b);
  const c = (await last.promise)!;
  expect(await hookContext(query, c)).toBeUndefined();
});

test("a notice on a prompt that never reached the model rides on the next queued message, once", async () => {
  const chat = await openChat("Lead chat");
  const tab = await client(chat);
  await makeLead(chat);
  await tab.send("A");
  const query = await cli();
  const a = (await query.nextPrompt())!;
  await tab.queue("B");
  await tab.queue("C");
  expect(await hookContext(query, a)).toMatch(LEAD);
  // A prompt hook blocks A: no echo, no reply. The failure pauses the queue.
  reply(query, a, { deliver: false });
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B", "C"], true));
  expect((await tab.resume()).status).toBe("applied");
  const b = (await query.nextPrompt())!;
  expect(text(b)).toBe("B");
  expect(await hookContext(query, b)).toMatch(LEAD);
  const next = nextPrompt(query);
  reply(query, b);
  const c = (await next.promise)!;
  expect(await hookContext(query, c)).toBeUndefined();
});

test("a message queued while Stop is in progress waits paused, even when the reply finished first", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  query.echo(first);
  query.interruptResponse = new Promise(() => {});
  const stopping = tab.stop(a.result!.turnId!);
  await tab.until((frame) => frame.interrupt === "stopping");
  // A second tab with an older view still queues during the Stop.
  expect((await tab.queue("B")).status).toBe("applied");
  const next = nextPrompt(query);
  query.final("msg_done", { type: "text", text: "done" });
  query.result(); // a success result: the reply ended before the interrupt reached the CLI
  expect((await stopping).status).toBe("applied");
  await tab.until((frame) => frame.turn?.outcome !== "running" && same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
});

test("a refused Stop holds nothing: after a stale-generation Stop or a refused workspace check the queue runs on", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  const turnId = a.result!.turnId!;
  expect((await tab.stop(turnId, crypto.randomUUID())).code).toBe("NOT_FOUND");
  gate = () => false;
  expect((await tab.stop(turnId)).code).toBe("FORBIDDEN");
  gate = () => true;
  await tab.until((frame) => frame.turn?.outcome === "running" && same(frame, ["B"]));
  reply(query, first);
  expect(text((await query.nextPrompt())!)).toBe("B");
  await tab.until((frame) => !frame.queue && frame.turn?.outcome === "running");
});

test("a Stop still in its workspace check when the reply ends holds a queue made meanwhile, then settles it", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  const hold = holdWorkspace();
  const stopping = tab.stop(a.result!.turnId!);
  await hold.reached;
  // The queue did not exist when the Stop arrived.
  expect((await tab.queue("B")).status).toBe("applied");
  const next = nextPrompt(query);
  reply(query, first);
  await tab.until((frame) => frame.turn?.outcome === "completed" && same(frame, ["B"]));
  hold.release();
  // The reply had ended, so there was nothing to stop; the Stop still holds the queue it was sent ahead of.
  expect((await stopping).code).toBe("NOT_FOUND");
  await tab.until((frame) => same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
  const b = await tab.resume();
  expect(b.status).toBe("applied");
  const second = (await next.promise)!;
  expect(text(second)).toBe("B");
  const bTurn = b.result!.turnId!;
  await tab.until((frame) => !frame.queue && frame.turn?.id === bTurn && frame.turn.outcome === "running");

  // The same race with a refused workspace check: the hold is released and C starts.
  const refused = holdWorkspace(false);
  const stoppingB = tab.stop(bTurn);
  await refused.reached;
  expect((await tab.queue("C")).status).toBe("applied");
  const after = nextPrompt(query);
  reply(query, second);
  await tab.until((frame) => frame.turn?.id === bTurn && frame.turn.outcome === "completed" && same(frame, ["C"]));
  refused.release();
  expect((await stoppingB).code).toBe("FORBIDDEN");
  expect(text((await after.promise)!)).toBe("C");
  await tab.until((frame) => !frame.queue && frame.turn?.outcome === "running");
});

test("while a fresh session is prepared, the queue refuses a message written for the outgoing context", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  reply(query, (await query.nextPrompt())!);
  await tab.until((frame) => frame.turn?.outcome === "completed");
  expect((await tab.arm()).status).toBe("applied");
  const armed = await tab.until((frame) => !!frame.freshIntentId);
  const hold = holdWorkspace();
  expect((await tab.send("Fresh", armed.freshIntentId)).status).toBe("accepted");
  await hold.reached;
  await tab.until((frame) => frame.generation === armed.generation && frame.turn?.outcome === "running");
  expect((await tab.queue("Old context")).code).toBe("SESSION_BUSY");
  await tab.until((frame) => !frame.queue);
  hold.release();
});

test("a queued message that fails before delivery goes back to the head of the paused queue, and Resume sends it again", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  await tab.queue("C");
  reply(query, first);
  const b = (await query.nextPrompt())!;
  expect(text(b)).toBe("B");
  // While B is being sent it is not shown as waiting.
  await tab.until((frame) => frame.turn?.outcome === "running" && same(frame, ["C"]));
  // The CLI started B, but its prompt check stopped it before the model saw it.
  reply(query, b, { deliver: false });
  const failed = await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B", "C"], true));
  expect(failed.queue!.items[0]!.id).not.toBe(b.uuid);
  const next = nextPrompt(query);
  expect((await tab.resume()).status).toBe("applied");
  const again = (await next.promise)!;
  expect(text(again)).toBe("B");
  expect(again.uuid).not.toBe(b.uuid);
  query.echo(again);
  await tab.until((frame) => frame.turn?.outcome === "running" && same(frame, ["C"]));
  // Delivered: a failure now leaves B in the transcript, not in the queue.
  query.result(true);
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["C"], true));
});

test("Resume while a Stop is still in its workspace check is refused, and the queue stays paused", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  await tab.queue("B");
  reply(query, (await query.nextPrompt())!, { error: true });
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B"], true));
  const typed = await tab.send("Typed");
  const prompt = (await query.nextPrompt())!;
  const hold = holdWorkspace();
  const stopping = tab.stop(typed.result!.turnId!);
  await hold.reached;
  // The room is fenced while the Stop is checked: Resume is refused and the queue stays paused.
  expect((await tab.resume()).code).toBe("SESSION_BUSY");
  const next = nextPrompt(query);
  reply(query, prompt);
  await tab.until((frame) => frame.turn?.id === typed.result!.turnId && frame.turn?.outcome === "completed" && same(frame, ["B"], true));
  hold.release();
  expect((await stopping).code).toBe("NOT_FOUND");
  await tab.until((frame) => same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
});

test("a queued message that ends with no delivery evidence pauses the queue, back at the head marked may-have-been-sent", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  await tab.queue("C");
  reply(query, first);
  const b = (await query.nextPrompt())!;
  expect(text(b)).toBe("B");
  const sending = await tab.until((frame) => frame.turn?.outcome === "running" && same(frame, ["C"]));
  expect(sending.turn!.delivered).toBeUndefined();
  // A CLI without lifecycle frames ends B with a bare success: no echo, stream or reply.
  const next = nextPrompt(query);
  query.result();
  const ended = await tab.until((frame) => frame.turn?.outcome !== "running" && same(frame, ["B", "C"], true));
  expect(ended.queue!.items[0]!.unconfirmed).toBe(true);
  expect(ended.queue!.items[1]!.unconfirmed).toBeUndefined();
  expect((await tab.remove(crypto.randomUUID())).code).toBe("NOT_FOUND"); // one more round trip
  expect(next.taken()).toBeUndefined();
  // Resume sends it again; delivery is shown on the view's turn.
  expect((await tab.resume()).status).toBe("applied");
  const again = (await next.promise)!;
  expect(text(again)).toBe("B");
  query.echo(again);
  const delivered = await tab.until((frame) => frame.turn?.delivered === true && same(frame, ["C"]));
  expect(delivered.queue!.items[0]!.unconfirmed).toBeUndefined();
});

// The collision itself needs the live receipt to expire (five minutes of wall-clock time) before a durable command
// reuses the id, so this checks its cause: a queued turn never uses the client's command id as its prompt id.
test("a queued message runs under a prompt id the server makes, never under the queue command's id", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  const bId = Bun.randomUUIDv7();
  expect((await tab.queue("B", bId)).status).toBe("applied");
  reply(query, first);
  const b = (await query.nextPrompt())!;
  expect(text(b)).toBe("B");
  expect(b.uuid).not.toBe(bId);
  reply(query, b);
  await tab.until((frame) => frame.turn?.outcome === "completed" && !frame.queue);
});

test("a queue command reaching an idle chat is refused: ten paused messages stay ten, and nothing starts", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  for (let index = 1; index <= CHAT_QUEUE_LIMIT; index++) expect((await tab.queue(`Q${index}`)).status).toBe("applied");
  // The tab still shows A running when its queue command arrives just after A ended.
  const stale = tab.generation;
  const next = nextPrompt(query);
  reply(query, first, { error: true });
  await tab.until((frame) => frame.turn?.outcome === "failed" && (frame.queue?.items.length ?? 0) === CHAT_QUEUE_LIMIT);
  const { peer, launchId } = await connect();
  const late = await peer.command({ ...command("chat.queue", { effort: "default", ...chat, generation: stale, text: "Eleventh" }), serverLaunchId: launchId });
  expect(late.code).toBe("STALE_REQUEST");
  expect((await tab.remove(crypto.randomUUID())).code).toBe("NOT_FOUND"); // one more round trip
  expect(next.taken()).toBeUndefined();
  const view = (await client(chat)).current;
  expect(view.queue?.paused).toBe(true);
  expect(view.queue!.items.length).toBe(CHAT_QUEUE_LIMIT);
  expect(view.turn?.outcome).toBe("failed");
});

test("while a Stop is unresolved in the room no new turn starts: a typed send is refused until the Stop settles", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  const hold = holdWorkspace();
  const stopping = tab.stop(a.result!.turnId!);
  await hold.reached;
  const next = nextPrompt(query);
  reply(query, first);
  await tab.until((frame) => frame.turn?.outcome === "completed" && same(frame, ["B"]));
  // A's Stop is still being checked: a typed message must not start Y, whose own Stop could then release the queue.
  expect((await tab.send("Y")).code).toBe("SESSION_BUSY");
  hold.release();
  expect((await stopping).code).toBe("NOT_FOUND");
  await tab.until((frame) => same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
  // Settled: typing works again, and the queue stays paused behind it.
  const y = await tab.send("Y");
  expect(y.status).toBe("accepted");
  expect(text((await next.promise)!)).toBe("Y");
});

test("a message that may have been sent keeps the mark when a later attempt is clearly refused", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  reply(query, first);
  const b = (await query.nextPrompt())!;
  await tab.until((frame) => frame.turn?.outcome === "running" && !frame.queue);
  query.result(); // no delivery evidence: B may have reached Claude
  const marked = await tab.until((frame) => frame.turn?.outcome !== "running" && same(frame, ["B"], true));
  expect(marked.queue!.items[0]!.unconfirmed).toBe(true);
  expect(b.uuid).toBeDefined();
  const next = nextPrompt(query);
  expect((await tab.resume()).status).toBe("applied");
  const again = (await next.promise)!;
  // The second attempt is refused before the model sees it: the first one is still unknown.
  reply(query, again, { deliver: false });
  const after = await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B"], true));
  expect(after.queue!.items[0]!.unconfirmed).toBe(true);
});

test("a Resume for a head that has changed is refused: a late tab cannot resend a message it never saw marked", async () => {
  const chat = await openChat();
  const one = await client(chat);
  const two = await client(chat);
  await one.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await one.queue("B");
  reply(query, first, { error: true });
  const seen = (await two.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["B"], true))).queue!.items[0]!.id;
  await one.until((frame) => same(frame, ["B"], true));
  // Tab one resumes; B ends with no delivery evidence and comes back marked, under a new id.
  const b = nextPrompt(query);
  expect((await one.resume()).status).toBe("applied");
  await b.promise;
  query.result();
  const marked = await one.until((frame) => frame.turn?.outcome !== "running" && same(frame, ["B"], true));
  expect(marked.queue!.items[0]!.unconfirmed).toBe(true);
  // Tab two's Resume for the pause it saw arrives late.
  const again = nextPrompt(query);
  expect((await two.resume(seen)).code).toBe("STALE_REQUEST");
  expect((await one.remove(crypto.randomUUID())).code).toBe("NOT_FOUND"); // one more round trip
  expect(again.taken()).toBeUndefined();
  // Resuming the head it now shows works.
  expect((await one.resume()).status).toBe("applied");
  expect(text((await again.promise)!)).toBe("B");
});

test("a Stop whose workspace check throws releases the room fence and leaves the queue paused", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  gate = () => { throw new Error("metadata lookup failed"); };
  expect((await tab.stop(a.result!.turnId!)).status).toBe("outcome_unknown");
  gate = () => true;
  // The Stop's outcome is unknown: B waits paused. The chat can still send.
  const next = nextPrompt(query);
  reply(query, first);
  await tab.until((frame) => frame.turn?.outcome === "completed" && same(frame, ["B"], true));
  expect(next.taken()).toBeUndefined();
  expect((await tab.send("Typed")).status).toBe("accepted");
});

test("a Stop whose workspace check never returns gives up at the interrupt deadline; a late answer changes nothing", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  await tab.queue("B");
  const hold = holdWorkspace();
  const stopping = tab.stop(a.result!.turnId!);
  await hold.reached;
  clock.advance(5_000); // INTERRUPT_MS
  expect((await stopping).status).toBe("outcome_unknown");
  const next = nextPrompt(query);
  reply(query, first);
  await tab.until((frame) => frame.turn?.outcome === "completed" && same(frame, ["B"], true));
  hold.release(); // the stalled check answers late
  expect((await tab.send("Typed")).status).toBe("accepted");
  expect(text((await next.promise)!)).toBe("Typed");
  await tab.until((frame) => frame.turn?.outcome === "running" && same(frame, ["B"], true));
});

test("a typed message Claude had ends, and the waiting queue moves on", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  await tab.send("A");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  query.echo(first); // Claude has A, so B can wait
  await tab.until((frame) => frame.turn?.delivered === true);
  await tab.queue("B");
  query.result(); // A ends with no reply, but Claude had it: the queue moves on
  expect(text((await query.nextPrompt())!)).toBe("B");
  await tab.until((frame) => frame.turn?.outcome === "running" && !frame.queue);
});

test("a typed message whose delivery is unknown when it ends holds the queue paused", async () => {
  const chat = await openChat();
  const tab = await client(chat);
  const a = await tab.send("A");
  const query = await cli();
  await query.nextPrompt();
  // Another tab's view showed A delivered (a stale stream); here the server queues behind the running turn.
  const { peer, launchId } = await connect();
  expect((await peer.command({ ...command("chat.queue", { effort: "default", ...chat, generation: tab.generation, text: "B" }), serverLaunchId: launchId })).status).toBe("applied");
  const next = nextPrompt(query);
  query.result(); // a bare success: no echo, stream or reply for A
  await tab.until((frame) => frame.turn?.id === a.result!.turnId && frame.turn?.outcome !== "running" && same(frame, ["B"], true));
  expect((await tab.remove(crypto.randomUUID())).code).toBe("NOT_FOUND"); // one more round trip
  expect(next.taken()).toBeUndefined();
});

test("an authenticated update refuses to stop a chat with work running or queued", async () => {
  const tab = await client(await openChat());
  expect((await tab.send("First")).status).toBe("accepted");
  const query = await cli();
  const first = (await query.nextPrompt())!;
  const ask = (method: string) => fetch(new URL("/api/update", launch.url), { method, headers: {
    authorization: `Bearer ${launch.token}`, "x-lanehouse-checkout": encodeURIComponent(root),
  } });
  expect((await ask("GET")).status).toBe(409);
  expect((await tab.queue("Second")).status).toBe("applied");
  reply(query, first, { error: true });
  await tab.until((frame) => frame.turn?.outcome === "failed" && same(frame, ["Second"], true));
  expect((await ask("POST")).status).toBe(409);
  expect((await tab.remove(tab.current.queue!.items[0]!.id)).status).toBe("applied");
  expect((await ask("GET")).status).toBe(200);
});
