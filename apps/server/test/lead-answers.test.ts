import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import type { ChatActivityFrame, ChatQuestionRequest, ChatView } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { LaneService } from "../src/lanes/service.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

setDefaultTimeout(12_000);
let world: LaneWorld;
beforeEach(async () => { world = new LaneWorld(); await world.setUp("lanehouse-lead-answers-"); });
afterEach(async () => world.tearDown());

const marker = "Answered by the lead, not by the user. This is not the user's approval. ";
const options = [{ label: "A", description: "First choice" }, { label: "B", description: "Second choice" }];
const color = { question: "Which color?", header: "Color", options, multiSelect: false };
const extras = { question: "Which extras?", header: "Extras", options, multiSelect: true };
const view = (chat: Chat) => world.wire((peer) => world.view(peer, { agentId: chat.agentId, sessionId: chat.sessionId }));

async function cli(chat: Chat, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(["lane", ...args], io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function lead() {
  const chat = await world.openChat("Lead");
  await world.say(chat, "Start work");
  await world.setLead(chat, null);
  return chat;
}

async function lane(parent: Chat, name = "Worker") {
  const before = world.fake.queries.length;
  const opened = await cli(parent, "start", "--role", "build", "--here", "--name", name, "--message", "Work");
  expect(opened.code).toBe(EXIT.ok);
  const chat = await world.wire(async (_peer, _launch, rows) => {
    const row = rows.find((row) => row.entity === "lane" && row.value.title === name);
    if (row?.entity !== "lane") throw new Error(opened.out);
    return { agentId: row.value.id, sessionId: row.value.sessionId, id: row.value.id.slice(0, 8) };
  });
  const query = await world.fake.liveQuery(before);
  world.queries.set(chat.agentId, query);
  query.init();
  const prompt = (await query.nextPrompt())!;
  query.echo(prompt);
  return { ...chat, query, prompt };
}

async function running(chat: Chat) {
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, { agentId: chat.agentId, sessionId: chat.sessionId });
    expect((await peer.command({ ...command("chat.send", { ...chat, generation, text: "Still working", effort: "default" }),
      serverLaunchId })).status).toBe("accepted");
  });
  const query = world.queries.get(chat.agentId)!;
  query.echo((await query.nextPrompt())!);
  return query;
}

async function pending(chat: Chat): Promise<{ frame: ChatView; request: ChatQuestionRequest }> {
  return world.wire(async (peer) => {
    const initial = await world.view(peer, { agentId: chat.agentId, sessionId: chat.sessionId });
    const frame = initial.requests?.length ? initial : await peer.find((message): message is ChatView =>
      !(message instanceof Uint8Array) && message.type === "chat.view" && !!message.requests?.length);
    return { frame, request: frame.requests![0]! };
  });
}

function browserAnswer(chat: Chat, frame: ChatView, request: ChatQuestionRequest) {
  return world.wire((peer, serverLaunchId) => peer.command({ ...command("question.answer", {
    agentId: chat.agentId, sessionId: chat.sessionId, generation: frame.generation, requestId: request.id, revision: request.revision,
    reply: { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] },
  }), serverLaunchId }));
}

function holds() {
  return world.wire(async (peer) => {
    const activity = await peer.find((message): message is ChatActivityFrame => !(message instanceof Uint8Array) && message.type === "chat.activity");
    return activity.leadAsks ?? [];
  });
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(20);
  }
  return read();
}

const holdFor = (requestId: string, held: boolean) => until(holds, (list) =>
  list.some((item) => item.requestId === requestId && item.held) === held);

test.each(["same", "another"] as const)("wait for %s lane prints all parts, with repeat instructions and exact IDs", async (mode) => {
  const parent = await lead();
  const asking = await lane(parent);
  const awaited = mode === "same" ? asking : await lane(parent, "Other lane");
  await running(parent);
  const wait = cli(parent, "wait", awaited.id, "--timeout", "1");
  await Bun.sleep(25);
  void asking.query.ask([color, extras]);
  const { request } = await pending(asking);
  const result = await wait;
  expect(result).toMatchObject({ code: EXIT.ok });
  for (const part of [asking.id, request.id, color.question, extras.question, "First choice", "--pick q1=o1", "--pick q2=o1"]) {
    expect(result.out).toContain(part);
  }
  if (mode === "another") {
    expect(result.out).toContain(awaited.id);
    expect(result.out).toContain("still working");
  }
  expect((await cli(parent, "wait", awaited.id, "--timeout", "1")).out).toContain("answer or pass");
  expect(await holdFor(request.id, true)).toContainEqual({ agentId: asking.agentId, requestId: request.id, held: true });
});

test("an idle lead gets a question once and can answer multiple parts with apostrophes and equals signs", async () => {
  const parent = await lead();
  const child = await lane(parent);
  const decision = child.query.ask([color, extras]);
  const { request, frame } = await pending(child);
  const leadQuery = world.queries.get(parent.agentId)!;
  const next = await Promise.race([leadQuery.nextPrompt(), Bun.sleep(750)]);
  expect(next?.message.content).toContain(request.id);
  leadQuery.echo(next!);
  const result = await cli(parent, "answer", child.id, request.id, "--text", "q1=It's \"left=right\"", "--pick", "q2=o2,o1");
  expect(result).toMatchObject({ code: EXIT.ok });
  expect(await decision).toMatchObject({ behavior: "allow", updatedInput: { answers: {
    [color.question]: marker + "It's \"left=right\"", [extras.question]: marker + "A, B",
  } } });
  expect(await browserAnswer(child, frame, request)).toMatchObject({ status: "rejected", code: "QUESTION_ANSWERED" });
});

test("the browser and lead claim the same question, and an older identity cannot change a newer ask", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  const decision = child.query.ask([color]);
  const { frame, request } = await pending(child);
  const [browser, agent] = await Promise.all([
    browserAnswer(child, frame, request), cli(parent, "answer", child.id, request.id, "--pick", "q1=o2"),
  ]);
  expect([Number(browser.status === "applied") + Number(agent.code === EXIT.ok),
    browser.status === "applied" ? /already answered/i.test(agent.err) : browser.code === "QUESTION_ANSWERED"]).toEqual([1, true]);
  expect(await decision).toMatchObject({ behavior: "allow", updatedInput: { answers: {
    [color.question]: browser.status === "applied" ? "A" : marker + "B",
  } } });
  void child.query.ask([extras]);
  const newer = await pending(child);
  expect(newer.request.id).not.toBe(request.id);
  expect((await cli(parent, "answer", child.id, request.id, "--pick", "q1=o1")).err).toMatch(/already answered/i);
  expect((await pending(child)).request.id).toBe(newer.request.id);
});

test("only the hearing chat may act; pass leaves the question open and ends the lead's part", async () => {
  const parent = await lead();
  const other = await world.openChat("Other");
  const child = await lane(parent);
  await running(parent);
  const decision = child.query.ask([color]);
  const { request, frame } = await pending(child);
  expect((await cli(other, "answer", child.id, request.id, "--pick", "q1=o2")).code).toBe(EXIT.notLead);
  expect((await cli(parent, "pass", child.id, request.id, "Needs owner decision", "Choose A")).code).toBe(EXIT.ok);
  expect(await holdFor(request.id, false)).toContainEqual({ agentId: child.agentId, requestId: request.id,
    pass: { reason: "Needs owner decision", suggestion: "Choose A" } });
  expect((await cli(parent, "pass", child.id, request.id, "Again", "Choose B")).err).toMatch(/already passed/i);
  expect((await cli(parent, "answer", child.id, request.id, "--pick", "q1=o2")).err).toMatch(/already passed/i);
  expect((await browserAnswer(child, frame, request)).status).toBe("applied");
  expect(await decision).toMatchObject({ updatedInput: { answers: { [color.question]: "A" } } });
});

test.each(["expiry", "turn end", "Stop", "failed", "closed", "replaced"] as const)("lead hold ends on %s", async (cause) => {
  const parent = await lead();
  const child = await lane(parent);
  const query = await running(parent);
  const wait = cli(parent, "wait", child.id, "--timeout", "1");
  await Bun.sleep(25);
  const decision = child.query.ask([color]);
  const { request } = await pending(child);
  expect((await wait).out).toContain(request.id);
  expect(await holdFor(request.id, true)).toContainEqual({ agentId: child.agentId, requestId: request.id, held: true });
  if (cause === "expiry") {
    world.clock.advance(179_999);
    expect(await holds()).toContainEqual({ agentId: child.agentId, requestId: request.id, held: true });
    world.clock.advance(1);
  }
  if (cause === "turn end") query.result();
  if (cause === "failed") query.error();
  if (cause === "Stop") {
    const stopped = world.wire(async (peer, serverLaunchId) => {
      const { generation, turn } = await world.view(peer, parent);
      expect((await peer.command({ ...command("chat.interrupt", { ...parent, generation, turnId: turn!.id }),
        serverLaunchId })).status).toBe("applied");
    }, true);
    expect(await until(async () => query.interrupts, (count) => count > 0)).toBe(1);
    expect((await holdFor(request.id, false)).some((item) => item.requestId === request.id && item.held)).toBe(false);
    query.result(true);
    await stopped;
  }
  if (cause === "closed") {
    query.result();
    await until(() => view(parent), (frame) => frame.turn?.outcome === "completed");
    await world.closeChat(parent);
  }
  if (cause === "replaced") await world.setLead(await world.openChat("Next lead"), parent);
  expect((await holdFor(request.id, false)).every((item) => !item.held || item.requestId !== request.id)).toBe(true);
  if (cause === "expiry" || cause === "turn end") {
    expect((await cli(parent, "answer", child.id, request.id, "--pick", "q1=o2")).code).toBe(EXIT.ok);
    expect(await decision).toMatchObject({ updatedInput: { answers: { [color.question]: marker + "B" } } });
  }
});

test("an idle lead at capacity yields the question to the user immediately", async () => {
  const parent = await lead();
  const child = await lane(parent);
  const original = CommandService.prototype.claudeLaneCapacity;
  let checked = false;
  CommandService.prototype.claudeLaneCapacity = () => { checked = true; return { status: "rejected", code: "CAPACITY" }; };
  try {
    void child.query.ask([color]);
    const { request } = await pending(child);
    expect(await holdFor(request.id, false)).toEqual([]);
    expect(checked).toBe(true);
  } finally {
    CommandService.prototype.claudeLaneCapacity = original;
  }
});

test("a passed report loses its hold and the usual send still answers a later report", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  child.query.final("msg_blocked", { type: "text", text: "STATUS: BLOCKED need a choice" });
  child.query.result();
  const waited = await cli(parent, "wait", child.id);
  const report = await view(child);
  const request = report.turn!.id;
  expect(waited.out).toContain(request);
  expect(await holdFor(request, true)).toContainEqual({ agentId: child.agentId, requestId: request, held: true });
  expect((await cli(parent, "pass", child.id, request, "Outside our brief", "Ask the owner")).code).toBe(EXIT.ok);
  expect(await holdFor(request, false)).toContainEqual({ agentId: child.agentId, requestId: request,
    pass: { reason: "Outside our brief", suggestion: "Ask the owner" } });
  expect((await cli(parent, "send", child.id, "Proceed")).err).toMatch(/already passed/i);
  await world.say({ agentId: child.agentId, sessionId: child.sessionId }, "More work", "STATUS: CHECKPOINT another question");
  expect((await holdFor(request, false)).every((item) => item.requestId !== request)).toBe(true);
  expect((await cli(parent, "send", child.id, "Proceed")).code).toBe(EXIT.ok);
});

test("an answered question's saved result keeps attribution after a server restart", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  const decision = child.query.ask([color]);
  const { request } = await pending(child);
  const entry = request.entryId!.slice("tool:".length);
  expect((await cli(parent, "answer", child.id, request.id, "--text", "q1=It's \"left=right\"")).code).toBe(EXIT.ok);
  const result = await decision;
  expect(result).toMatchObject({ behavior: "allow", updatedInput: { answers: { [color.question]: marker + "It's \"left=right\"" } } });
  const native = child.query.options.sessionId!;
  const toolResult = `The user answered: "${color.question}"="${marker}It's \"left=right\"".`;
  world.fake.save(native, world.root, [
    { type: "user" as const, uuid: child.prompt.uuid!, session_id: native, message: child.prompt.message },
    { type: "assistant" as const, uuid: crypto.randomUUID(), session_id: native,
      message: { id: "msg_ask", content: [{ type: "tool_use", id: entry, name: "AskUserQuestion", input: { questions: [color] } }] } },
    { type: "user" as const, uuid: crypto.randomUUID(), session_id: native,
      message: { content: [{ type: "tool_result", tool_use_id: entry, content: toolResult }] } },
  ].map((message) => ({ ...message, parent_tool_use_id: null, parent_agent_id: null })));
  child.query.result();
  await until(() => view(child), (frame) => frame.turn?.outcome === "completed");
  await world.launch.stop();
  await world.start();
  const after = await view(child);
  expect(after.entries.find(({ id }) => id === request.entryId)?.tool?.output).toContain(marker);
});

test("a pending permission stays with the user while the lead can see the question", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  const wait = cli(parent, "wait", child.id, "--timeout", "1");
  await Bun.sleep(25);
  void child.query.ask([color]);
  const permission = { command: "printf 'permission text only'", description: "Print a line" };
  void child.query.options.canUseTool!("Bash", permission, {
    signal: new AbortController().signal, toolUseID: "toolu_permission", requestId: crypto.randomUUID(),
  });
  const waitResult = await wait;
  expect(waitResult.out).toContain(color.question);
  expect(waitResult.out).not.toContain(permission.command);
  const mixed = await until(() => view(child), (frame) => !!frame.approvals?.length);
  expect(mixed.requests?.length).toBe(1);
  expect(mixed.approvals?.length).toBe(1);
  expect((await cli(parent, "answer", child.id, mixed.approvals![0]!.id, "--pick", "q1=o1")).code).toBe(EXIT.notFound);
});

test("a recovered pending question is immediately the user's even if the lead had it before restart", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  const wait = cli(parent, "wait", child.id, "--timeout", "1");
  await Bun.sleep(25);
  void child.query.ask([color]);
  const { request } = await pending(child);
  expect((await wait).out).toContain(request.id);
  expect(await holdFor(request.id, true)).toContainEqual({ agentId: child.agentId, requestId: request.id, held: true });
  const native = child.query.options.sessionId!;
  world.fake.save(native, world.root, [
    { type: "user", uuid: child.prompt.uuid!, session_id: native, message: child.prompt.message, parent_tool_use_id: null, parent_agent_id: null },
    { type: "assistant", uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
      message: { id: "msg_question", content: [{ type: "tool_use", id: request.entryId!.slice(5), name: "AskUserQuestion", input: { questions: [color] } }] } },
  ]);
  await world.launch.stop();
  await world.start();
  expect((await pending(child)).request.id).toBe(request.id);
  expect(await holds()).toEqual([]);
});

test("two hearing chats waiting at once receive only their own lanes' questions", async () => {
  const parent = await lead();
  const nestedLead = await lane(parent, "Parent lane");
  const leaf = await lane(nestedLead, "Nested lane");
  const sibling = await lane(parent, "Sibling lane");
  await running(parent);
  const parentWait = cli(parent, "wait", sibling.id, "--timeout", "1");
  const nestedWait = cli(nestedLead, "wait", leaf.id, "--timeout", "1");
  await Bun.sleep(25);
  void leaf.query.ask([extras]);
  void sibling.query.ask([color]);
  const [parentReply, nestedReply] = await Promise.all([parentWait, nestedWait]);
  expect(parentReply.out).toContain(color.question);
  expect(parentReply.out).not.toContain(extras.question);
  expect(nestedReply.out).toContain(extras.question);
  expect(nestedReply.out).not.toContain(color.question);
});

test("with no hearing lead an open question stays on the user's normal answer path", async () => {
  const former = await lead();
  const child = await lane(former);
  await world.setLead(null, former);
  const decision = child.query.ask([color]);
  const { request, frame } = await pending(child);
  expect(await holds()).toEqual([]);
  expect((await cli(former, "answer", child.id, request.id, "--pick", "q1=o2")).code).toBe(EXIT.notLead);
  expect((await browserAnswer(child, frame, request)).status).toBe("applied");
  expect(await decision).toMatchObject({ behavior: "allow", updatedInput: { answers: { [color.question]: "A" } } });
});

test("a question answered after wake admission never reaches the lead's input", async () => {
  const parent = await lead();
  const child = await lane(parent);
  const previous = (await view(parent)).turn!.id;
  void child.query.ask([color]);
  const { request, frame } = await pending(child);
  const wake = await until(() => view(parent), (leadView) =>
    leadView.turn?.id !== previous && leadView.entries.some(({ text }) => text.includes(request.id)));
  expect(wake.turn?.outcome).toBe("running");
  expect((await browserAnswer(child, frame, request)).status).toBe("applied");
  const input = world.queries.get(parent.agentId)!.nextPrompt();
  expect(await Promise.race([input, Bun.sleep(350)])).toBeUndefined();
  expect((await view(parent)).turn?.id).toBe(previous);
});

test("a different lane can ask while the awaited lane is still committing", async () => {
  const parent = await lead();
  const finishing = await lane(parent, "Finishing");
  const asking = await lane(parent, "Asking");
  await running(parent);
  finishing.query.final("msg_finish", { type: "text", text: "STATUS: DONE Finished." });
  finishing.query.result();
  await until(() => view(finishing), (frame) => frame.turn?.outcome === "completed");
  const commit = Promise.withResolvers<void>();
  const original = LaneService.prototype.wait;
  LaneService.prototype.wait = function (...args) {
    const service = this as unknown as { commits: Map<string, Promise<void>> };
    service.commits.set(finishing.agentId, commit.promise);
    return original.apply(this, args);
  };
  try {
    const waiting = cli(parent, "wait", finishing.id, "--timeout", "1");
    await Bun.sleep(50);
    void asking.query.ask([color]);
    const { request } = await pending(asking);
    expect((await waiting).out).toContain(request.id);
  } finally {
    LaneService.prototype.wait = original;
    commit.resolve();
  }
});

test("a concurrent sibling question does not hide that the user won the exact ask", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  void child.query.ask([color]);
  const first = await pending(child);
  void child.query.ask([extras]);
  expect((await until(() => view(child), (frame) => frame.requests?.length === 2)).requests).toHaveLength(2);
  expect((await browserAnswer(child, first.frame, first.request)).status).toBe("applied");
  expect((await cli(parent, "answer", child.id, first.request.id, "--pick", "q1=o2")).err).toMatch(/already answered/i);
  expect((await pending(child)).request.questions[0]?.text).toBe(extras.question);
});

test("every question text is a literal answer key", async () => {
  const parent = await lead();
  const child = await lane(parent);
  await running(parent);
  const decision = child.query.ask([{ ...color, question: "__proto__" }, extras]);
  const { request } = await pending(child);
  expect((await cli(parent, "answer", child.id, request.id, "--pick", "q1=o1", "--pick", "q2=o2")).code).toBe(EXIT.ok);
  const result = await decision;
  const answers = result?.behavior === "allow" ? result.updatedInput?.answers : undefined;
  if (!answers || typeof answers !== "object") throw new Error("Question was refused");
  expect(Object.hasOwn(answers, "__proto__")).toBe(true);
  expect(Reflect.get(answers, "__proto__")).toBe(marker + "A");
});

test("canceling an unsent wake leaves the lead's queued user message unpaused", async () => {
  const parent = await lead();
  const child = await lane(parent);
  void child.query.ask([color]);
  const { request, frame } = await pending(child);
  const wake = await until(() => view(parent), (leadView) =>
    leadView.turn?.outcome === "running" && leadView.entries.some(({ text }) => text.includes(request.id)));
  expect(wake.turn?.outcome).toBe("running");
  const text = "Proceed with the user's next task.";
  const receipt = await world.wire((peer, serverLaunchId) => peer.command({ ...command("chat.queue",
    { ...parent, generation: wake.generation, text, effort: "default" }), serverLaunchId }));
  expect(receipt.status).toBe("applied");
  expect((await browserAnswer(child, frame, request)).status).toBe("applied");
  const prompt = await Promise.race([world.queries.get(parent.agentId)!.nextPrompt(), Bun.sleep(750)]);
  expect(prompt?.message.content).toBe(text);
});
