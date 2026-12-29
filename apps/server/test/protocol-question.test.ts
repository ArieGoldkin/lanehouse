import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { link, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PermissionResult, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { CHAT_APPROVAL_FILE_BYTES, CONTROL_FRAME_BYTES } from "../../../packages/contracts/src/index.ts";
import type { ChatPermissionMode, ChatQuestionReply, ServerMessage } from "../../../packages/contracts/src/index.ts";
import { approvalForBudget, approvalReview, approvalRow } from "../src/agents/claude/approvals.ts";
import { CATALOG_DISCOVERY_MS } from "../src/agents/claude/command-catalog.ts";
import { ClaudeCompatibility } from "../src/agents/claude/compatibility.ts";
import { ConversationState } from "../src/agents/conversation-state.ts";
import { CommandService } from "../src/commands.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

type View = Extract<ServerMessage, { type: "chat.view" }>;
type Target = { sessionId: string; agentId: string };
const DECLINED = "The user declined to answer these questions.";
let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;
let clock: FakeClock;
let onWorkspaceCheck: (() => void) | undefined;
const peers = new Set<WireClient>();

const fruits = {
  question: "Which fruits do you like?", header: "Fruits", multiSelect: true,
  options: [{ label: "Apple", description: "Crisp." }, { label: "Banana", description: "Soft." },
    { label: "Cherry (Recommended)", description: "Small.", preview: "cherry" }],
};
const color = {
  question: "Which color should we use?", header: "Color", multiSelect: false,
  options: [{ label: "Red", description: "Warm." }, { label: "Blue", description: "Cool." }],
};

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-question-")));
  root = await mkdtemp(join(dir, "workspace-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  clock = new FakeClock();
  onWorkspaceCheck = undefined;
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
    commands: { claude: fake, chatClock: clock, claudeChatDefaults: {}, workspaceAllowed: () => {
      onWorkspaceCheck?.();
      return true;
    } },
  });
}

async function connect() {
  const peer = new WireClient(launch, true, 4000);
  peers.add(peer);
  const welcome = await peer.open();
  await peer.snapshot();
  return { peer, welcome };
}

async function roster() {
  const peer = new WireClient(launch, false, 4000);
  peers.add(peer);
  await peer.open();
  const { rows } = await peer.snapshot();
  peer.socket.close();
  peers.delete(peer);
  return rows;
}

function view(peer: WireClient, predicate: (view: View) => boolean) {
  return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && predicate(frame));
}

async function watch(peer: WireClient, target: Target) {
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...target, watchId });
  return view(peer, (frame) => frame.watchId === watchId && frame.state !== "loading");
}

async function nextQuery(index = 0) {
  for (let i = 0; i < 200 && !fake.queries[index]; i++) await Bun.sleep(5);
  expect(fake.queries[index]).toBeDefined();
  return fake.queries[index]!;
}

async function beginSend(approvals?: true, mode?: ChatPermissionMode, status: "accepted" | "rejected" = "accepted") {
  const { peer, welcome } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile: welcome.chatProfiles![0]!.id }));
  const target = { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  const ready = await watch(peer, target);
  if (mode) {
    expect(await peer.command({ ...command("chat.configure", { ...target, generation: ready.generation, mode }),
      serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  }
  const send = { ...command("chat.send", { effort: "default", ...target, generation: ready.generation, text: "Ask me", approvals }), serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(send)).toMatchObject({ status });
  return { peer, welcome, target, ready, send };
}

// One chat with a turn in flight: the prompt is echoed, so delivery is confirmed.
async function running({ capabilities, index = 0, approvals, mode }: {
  capabilities?: string[]; index?: number; approvals?: true; mode?: ChatPermissionMode;
} = {}) {
  const chat = await beginSend(approvals, mode);
  const query = await nextQuery(index);
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, ...(capabilities && { capabilities }) });
  query.echo(prompt);
  expect(await settle(chat.peer, chat.send.commandId)).toMatchObject({ status: "applied" });
  return { ...chat, query, prompt };
}

// Claude streams the tool_use, then asks through canUseTool, as in the probe.
function ask(query: FakeQuery, questions: unknown[], toolUseID = `toolu_${crypto.randomUUID().slice(0, 8)}`) {
  const abort = new AbortController();
  query.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: "AskUserQuestion", input: { questions } });
  return { decision: requestQuestion(query, questions, toolUseID, abort.signal), abort, toolUseID };
}

function requestQuestion(query: FakeQuery, questions: unknown[], toolUseID: string, signal = new AbortController().signal) {
  return query.options.canUseTool!("AskUserQuestion", { questions }, {
    signal, toolUseID, requestId: crypto.randomUUID(),
  } as never) as Promise<PermissionResult>;
}

function answer(target: Target, generation: string, launchId: string, requestId: string, reply: ChatQuestionReply, revision = 0) {
  return { ...command("question.answer", { ...target, generation, requestId, revision, reply, effort: "default" }), serverLaunchId: launchId };
}

async function pending(peer: WireClient) {
  const frame = await view(peer, (item) => !!item.requests?.length);
  return { frame, request: frame.requests![0]! };
}

test("a chat keeps delivering valid views while four large asks accumulate", async () => {
  const { peer, query, target } = await running();
  const second = await connect();
  await watch(second.peer, target);
  const large = {
    ...fruits,
    options: fruits.options.map(({ label }) => ({ label, description: "d".repeat(100), preview: "p".repeat(7900) })),
  };
  const final: View[] = [];
  for (let count = 1; count <= 4; count++) {
    ask(query, [large]);
    for (const client of [peer, second.peer]) {
      const frame = await view(client, (item) => item.requests?.length === count);
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(CONTROL_FRAME_BYTES);
      if (count === 4) final.push(frame);
    }
  }
  for (const frame of final) {
    expect(frame.requests![0]!.questions[0]!.options[0]!.preview).toHaveLength(7900);
    for (const added of frame.requests!.slice(1)) {
      expect(added.truncated).toBe(true);
      expect(added.questions[0]!.options[0]).toMatchObject({ description: "d".repeat(100) });
      expect(added.questions[0]!.options.every(({ preview }) => preview === undefined)).toBe(true);
    }
  }
});

test("an escaped latest entry is excerpted to fit a view with large pending asks", async () => {
  const { peer, query } = await running();
  const large = {
    ...fruits,
    options: fruits.options.map(({ label }) => ({ label, preview: "p".repeat(8000) })),
  };
  ask(query, [large]);
  await pending(peer);
  query.final("escaped", { type: "text", text: "latest " + "\u0001".repeat(16_000) });
  const shown = await view(peer, (item) => item.entries.some(({ text }) => text.startsWith("latest ")));
  const bytes = Buffer.byteLength(JSON.stringify(shown.entries)) + Buffer.byteLength(JSON.stringify(shown.requests));
  expect(bytes).toBeLessThanOrEqual(48 * 1024 + 1);
  expect(shown.truncated).toBe(true);
});

test("the view drops older entries to make room for pending requests", async () => {
  const { peer, query } = await running();
  for (let index = 0; index < 3; index++) {
    query.final(`msg_history_${index}`, { type: "text", text: `history ${index} ` + "x".repeat(12_000) });
  }
  await view(peer, (item) => item.entries.filter(({ text }) => text.startsWith("history ")).length === 3);
  const large = { ...fruits, options: fruits.options.map(({ label }) => ({ label, preview: "p".repeat(7900) })) };
  ask(query, [large]);
  const { frame } = await pending(peer);
  expect(frame.entries.filter(({ text }) => text.startsWith("history "))).toHaveLength(2);
  expect(frame.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(frame.entries)) + Buffer.byteLength(JSON.stringify(frame.requests)))
    .toBeLessThanOrEqual(48 * 1024 + 1);
});

test("a fifth ask in one chat is declined while the four waiting asks remain visible", async () => {
  const { peer, query } = await running();
  for (let count = 1; count <= 4; count++) {
    ask(query, [color]);
    await view(peer, (item) => item.requests?.length === count);
  }
  const decision = requestQuestion(query, [color], "toolu_fifth");
  const shown = await view(peer, (item) => item.entries.some(({ role }) => role === "notice"));
  expect(shown.requests).toHaveLength(4);
  expect(await decision).toMatchObject({ behavior: "deny" });
});

test("a multi-question, multi-select ask waits as needs-you and an answer with Other resumes Claude", async () => {
  const { peer, welcome, target, query } = await running({ capabilities: ["ask_user_question_unanswered_v1"] });
  const { decision, toolUseID, abort } = ask(query, [fruits, color]);
  const { frame, request } = await pending(peer);
  expect(frame.status.value).toBe("waiting_question");
  expect(request).toMatchObject({ revision: 0, state: "pending", entryId: `tool:${toolUseID}`, truncated: false });
  expect(request.questions.map(({ id, multiSelect, allowOther, options }) => ({ id, multiSelect, allowOther, options: options.map(({ id, label, recommended }) => ({ id, label, recommended })) })))
    .toEqual([
      { id: "q1", multiSelect: true, allowOther: true, options: [
        { id: "o1", label: "Apple", recommended: undefined }, { id: "o2", label: "Banana", recommended: undefined },
        { id: "o3", label: "Cherry", recommended: true }] },
      { id: "q2", multiSelect: false, allowOther: true, options: [
        { id: "o1", label: "Red", recommended: undefined }, { id: "o2", label: "Blue", recommended: undefined }] },
    ]);
  expect(frame.entries.find(({ id }) => id === `tool:${toolUseID}`)?.question).toEqual({
    requestId: request.id, state: "pending",
    items: [{ header: "Fruits", text: fruits.question }, { header: "Color", text: color.question }],
  });
  const rows = await roster();
  expect(rows.filter(({ entity }) => entity === "request").map(({ value }) => value)).toEqual([
    { id: request.id, agentId: target.agentId, generation: frame.generation, revision: 0, kind: "question", surface: "typed" },
  ]);
  expect(rows.find((row) => row.entity === "agent" && row.value.id === target.agentId)?.value)
    .toMatchObject({ status: { value: "waiting_question", source: "protocol" } });

  // Generic CLI states do not hide the question.
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  await Bun.sleep(30);
  expect((await roster()).find((row) => row.entity === "agent" && row.value.id === target.agentId)?.value)
    .toMatchObject({ status: { value: "waiting_question" } });
  const reply: ChatQuestionReply = { kind: "answers", answers: [
    { questionId: "q1", optionIds: ["o3", "o1"], other: "Mango" }, { questionId: "q2", optionIds: [], other: "Teal" },
  ] };
  const sent = answer(target, frame.generation, welcome.serverLaunchId, request.id, reply);
  expect(await peer.command(sent)).toMatchObject({ status: "applied" });
  expect(await decision).toEqual({ behavior: "allow", updatedInput: {
    questions: [fruits, color],
    answers: { [fruits.question]: "Apple, Cherry (Recommended), Mango", [color.question]: "Teal" },
  } });
  const after = await view(peer, (item) => !item.requests && item.entries.some(({ question }) => question?.state === "answered"));
  expect(after.status.value).toBe("working");
  expect(after.entries.find(({ id }) => id === `tool:${toolUseID}`)?.question).toEqual({
    requestId: request.id, state: "answered", items: [
      { header: "Fruits", text: fruits.question, answer: "Apple, Cherry (Recommended), Mango" },
      { header: "Color", text: color.question, answer: "Teal" },
    ],
  });
  // A late abort from the CLI cannot rewrite an answered ask.
  abort.abort();
  query.final("msg_after", { type: "text", text: "Thanks" });
  const later = await view(peer, (item) => item.entries.some(({ text }) => text === "Thanks"));
  expect(later.entries.find(({ id }) => id === `tool:${toolUseID}`)?.question?.state).toBe("answered");
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  // The same command again returns its saved receipt and changes nothing.
  expect(await peer.command({ ...sent, requestId: crypto.randomUUID() })).toMatchObject({ status: "applied" });
});

test("a skipped step is sent as no preference, with the unanswered mark only when the CLI advertises it", async () => {
  for (const capabilities of [["ask_user_question_unanswered_v1"], []]) {
    fake.queries.length = 0;
    const { peer, welcome, target, query } = await running({ capabilities });
    const { decision } = ask(query, [fruits, color]);
    const { frame, request } = await pending(peer);
    const skipOne: ChatQuestionReply = { kind: "answers", answers: [
      { questionId: "q1", optionIds: [], skipped: true }, { questionId: "q2", optionIds: ["o2"] }] };
    expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, skipOne))).toMatchObject({ status: "applied" });
    const result = await decision as Extract<PermissionResult, { behavior: "allow" }>;
    expect(result.updatedInput!.answers).toEqual({ [fruits.question]: "[No preference]", [color.question]: "Blue" });
    expect(result.updatedInput!.annotations).toEqual(capabilities.length ? { [fruits.question]: { unanswered: "skipped" } } : undefined);
  }
});

test("declining is an explicit outcome Claude reads, and an invalid or all-skipped reply changes nothing", async () => {
  const { peer, welcome, target, query } = await running();
  const { decision, toolUseID } = ask(query, [fruits, color]);
  const { frame, request } = await pending(peer);
  const send = (reply: ChatQuestionReply) => peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, reply));
  for (const reply of [
    { kind: "answers", answers: [{ questionId: "q1", optionIds: [], skipped: true }, { questionId: "q2", optionIds: [], skipped: true }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }, { questionId: "q2", optionIds: ["o1", "o2"] }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o9"] }, { questionId: "q2", optionIds: ["o1"] }] },
  ] as ChatQuestionReply[]) expect(await send(reply)).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect((await roster()).filter(({ entity }) => entity === "request")).toHaveLength(1);
  expect(await send({ kind: "decline" })).toMatchObject({ status: "applied" });
  expect(await decision).toEqual({ behavior: "deny", message: DECLINED });
  query.emit({ type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: toolUseID, is_error: true, content: DECLINED }] } });
  const after = await view(peer, (item) => item.entries.some(({ question, tool }) => question?.state === "declined" && tool?.status === "failed"));
  expect(after.requests).toBeUndefined();
});

test("two tabs answering at once: exactly one wins, the other and every late or stale answer get STALE_REQUEST", async () => {
  const { peer, welcome, target, query } = await running();
  const second = await connect();
  await watch(second.peer, target);
  const { decision } = ask(query, [color]);
  const { frame, request } = await pending(peer);
  const { request: seen } = await pending(second.peer);
  expect(seen.id).toBe(request.id);
  const pick = (optionId: string): ChatQuestionReply => ({ kind: "answers", answers: [{ questionId: "q1", optionIds: [optionId] }] });
  expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, pick("o1"), 1)))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(await peer.command(answer(target, crypto.randomUUID(), welcome.serverLaunchId, request.id, pick("o1"))))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  const receipts = await Promise.all([
    peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, pick("o1"))),
    second.peer.command(answer(target, frame.generation, second.welcome.serverLaunchId, request.id, pick("o2"))),
  ]);
  expect(receipts.map(({ status, code }) => code ?? status).sort()).toEqual(["STALE_REQUEST", "applied"]);
  const winner = receipts[0]!.status === "applied" ? "Red" : "Blue";
  expect(await decision).toMatchObject({ behavior: "allow", updatedInput: { answers: { [color.question]: winner } } });
  for (const client of [peer, second.peer]) await view(client, (item) => !item.requests);
  expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, { kind: "decline" })))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
});

test("a reader that connects later, or reloads, gets the pending request in full", async () => {
  const { query, target } = await running();
  ask(query, [fruits]);
  const later = await connect();
  const first = await watch(later.peer, target);
  const reloaded = first.requests?.length ? first : (await pending(later.peer)).frame;
  expect(reloaded.requests![0]!.questions[0]!.options.map(({ preview }) => preview)).toEqual([undefined, undefined, "cherry"]);
  expect(reloaded.status.value).toBe("waiting_question");
});

test("Stop while a question waits cancels it, ends Claude's ask and then the turn", async () => {
  const { peer, welcome, target, query, ready } = await running();
  const { decision, toolUseID } = ask(query, [color]);
  const { frame, request } = await pending(peer);
  const stop = { ...command("chat.interrupt", { ...target, generation: ready.generation, turnId: frame.turn!.id }), serverLaunchId: welcome.serverLaunchId };
  peer.send(stop);
  expect(await decision).toMatchObject({ behavior: "deny", interrupt: true });
  await view(peer, (item) => !item.requests && item.interrupt === "stopping");
  expect(query.interrupts).toBe(1);
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
  const done = await view(peer, (item) => item.turn?.outcome === "cancelled");
  expect(done.entries.find(({ id }) => id === `tool:${toolUseID}`)?.question?.state).toBe("cancelled");
  expect(done.status.value).toBe("ready");
  expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, { kind: "decline" })))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
});

test("an ask that arrives during Stop is denied", async () => {
  const { peer, query, target, welcome } = await running();
  const before = await view(peer, (item) => item.turn?.outcome === "running");
  peer.send({ ...command("chat.interrupt", { ...target, generation: before.generation, turnId: before.turn!.id }),
    serverLaunchId: welcome.serverLaunchId });
  await view(peer, (item) => item.interrupt === "stopping");
  const decision = requestQuestion(query, [color], "toolu_stopping");
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  expect(await decision).toMatchObject({ behavior: "deny" });
});

test("an ask on an already aborted signal is denied", async () => {
  const { query } = await running();
  const decision = requestQuestion(query, [color], "toolu_aborted", AbortSignal.abort());
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  expect(await decision).toMatchObject({ behavior: "deny" });
});

test("the CLI withdrawing its ask (abort signal) cancels the request", async () => {
  const { peer, query } = await running();
  const { decision, abort } = ask(query, [color]);
  await pending(peer);
  abort.abort();
  expect(await decision).toMatchObject({ behavior: "deny" });
  const after = await view(peer, (item) => !item.requests && item.entries.some(({ question }) => question?.state === "cancelled"));
  expect(after.status.value).toBe("working");
  expect(after.entries.some(({ question }) => question?.state === "cancelled")).toBe(true);
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("the CLI exiting while a question waits cancels it and fails the turn", async () => {
  const { peer, query } = await running();
  const { decision } = ask(query, [color]);
  await pending(peer);
  query.exit();
  expect(await decision).toMatchObject({ behavior: "deny" });
  const done = await view(peer, (item) => item.turn?.outcome === "failed");
  expect(done.requests).toBeUndefined();
  expect(done.entries.some(({ question }) => question?.state === "cancelled")).toBe(true);
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("while a question waits no turn deadline runs; after the answer a fresh ten-minute window starts", async () => {
  const { peer, welcome, target, query } = await running();
  const { decision } = ask(query, [color]);
  const { frame, request } = await pending(peer);
  clock.advance(60 * 60_000);
  query.emit({ type: "system", subtype: "session_state_changed", state: "requires_action" });
  clock.advance(60 * 60_000);
  expect(query.closed).toBe(false);
  expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, { kind: "decline" })))
    .toMatchObject({ status: "applied" });
  await decision;
  await view(peer, (item) => !item.requests);
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  const done = await view(peer, (item) => item.turn?.outcome === "failed");
  expect(done.entries.at(-1)?.text).toContain("ten minutes");
});

test("an ask cancels the armed delivery deadline for a warm child's next prompt", async () => {
  const { peer, welcome, target, ready, query, send } = await running();
  // A started frame enables the delivery deadline on subsequent prompts from this child.
  query.emit({ type: "command_lifecycle", command_uuid: send.commandId, state: "started" });
  query.result();
  await view(peer, (item) => item.turn?.outcome === "completed");
  const next = { ...command("chat.send", { effort: "default", ...target, generation: ready.generation, text: "Ask again" }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  expect<string | undefined>((await query.nextPrompt())?.uuid).toBe(next.commandId);
  // No echo or start for the second prompt has cancelled its deadline.
  void requestQuestion(query, [color], "toolu_early");
  await pending(peer);
  clock.advance(15_000);
  expect(query.closed).toBe(false);
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(true);
});

test("questions that cannot be shown are declined at once with a notice", async () => {
  const { peer, query } = await running();
  const twice = await query.options.canUseTool!("AskUserQuestion", { questions: [color, color] }, { signal: new AbortController().signal, toolUseID: "toolu_x" } as never);
  expect(twice).toMatchObject({ behavior: "deny" });
  const shown = await view(peer, (item) => item.entries.some(({ role }) => role === "notice"));
  expect(shown.requests).toBeUndefined();
  expect(shown.status.value).not.toBe("waiting_question");
});

test.each([
  ["text", { ...color, question: "\u0007\u0008" }],
  ["label", { ...color, options: [color.options[0], { label: "\u0007\u0008" }] }],
])("control-only question %s is declined without publishing an invalid view", async (_field, question) => {
  const { peer, query } = await running();
  const { decision } = ask(query, [question]);
  // WireClient validates every frame, including any view before this notice.
  const shown = await view(peer, (item) => item.entries.some(({ role }) => role === "notice"));
  expect(shown.requests).toBeUndefined();
  expect(shown.status.value).toBe("working");
  expect(await decision).toMatchObject({ behavior: "deny", message: shown.entries.find(({ role }) => role === "notice")!.text });
});

test("four held questions leave room for more turns and all four asks stay live", async () => {
  const waiting = [];
  for (let index = 0; index < 4; index++) {
    const chat = await running({ index });
    ask(chat.query, [color]);
    await pending(chat.peer);
    waiting.push(chat);
  }
  const fifth = await running({ index: 4 });
  expect(fifth.query.closed).toBe(false);
  expect(waiting.every(({ query }) => !query.closed)).toBe(true);
});

test("held questions and approvals fill admission capacity and can still be answered", async () => {
  const waiting = [];
  for (let index = 0; index < 11; index++) {
    const chat = await running({ index });
    ask(chat.query, [color]);
    waiting.push({ chat, ...await pending(chat.peer) });
  }
  const approval = await running({ index: 11, approvals: true });
  const asked = approveTool(approval.query);
  const heldApproval = await approvalPending(approval.peer);
  const next = await beginSend(undefined, undefined, "rejected");
  const result = await watch(next.peer, next.target);
  expect(await settle(next.peer, next.send.commandId)).toMatchObject({ status: "rejected", code: "CAPACITY",
    detail: "12 chats are working or waiting for you. Try again when one is done." });
  expect(result.requests).toBeUndefined();
  expect(result.turn).toBeUndefined();
  expect(fake.queries).toHaveLength(12);
  expect(fake.queries.every(({ closed }) => !closed)).toBe(true);
  const { chat, frame, request } = waiting[0]!;
  expect(await chat.peer.command(answer(chat.target, frame.generation, chat.welcome.serverLaunchId, request.id, { kind: "decline" })))
    .toMatchObject({ status: "applied" });
  await view(chat.peer, (item) => !item.requests?.length);
  expect(await approval.peer.command(decide(approval, heldApproval.frame, heldApproval.request, "allow_once")))
    .toMatchObject({ status: "applied" });
  expect(await asked.answer).toMatchObject({ behavior: "allow" });
});

async function idleChildrenAtCeiling() {
  fake.onProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd,
    slash_commands: ["help"] });
  const waiting = [];
  for (let index = 0; index < 4; index++) {
    const chat = await running({ index });
    ask(chat.query, [color]);
    waiting.push({ chat, ...await pending(chat.peer) });
  }
  const warm = [];
  for (let index = 4; index < 8; index++) warm.push(await running({ index }));
  for (const chat of warm) {
    chat.query.result();
    await view(chat.peer, (item) => item.turn?.outcome === "completed");
    clock.advance(1);
  }
  for (const { chat, frame, request } of waiting) {
    expect(await chat.peer.command(answer(chat.target, frame.generation, chat.welcome.serverLaunchId, request.id, { kind: "decline" })))
      .toMatchObject({ status: "applied" });
    chat.query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "watch" }] });
    chat.query.result();
    await view(chat.peer, (item) => item.turn?.outcome === "completed");
    clock.advance(1);
  }
  for (let index = 8; index < 16; index++) {
    const chat = await running({ index });
    chat.query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "watch" }] });
    chat.query.result();
    await view(chat.peer, (item) => item.turn?.outcome === "completed");
  }
  expect(fake.queries.filter(({ closed }) => !closed)).toHaveLength(16);
  return warm;
}

test("at the process ceiling a new turn evicts one quiet child and keeps all background work", async () => {
  const warm = await idleChildrenAtCeiling();
  const next = await beginSend();
  const receipt = settle(next.peer, next.send.commandId);
  const started = await Promise.race([nextQuery(16), receipt]);
  if ("nextPrompt" in started) {
    started.init();
    started.echo((await started.nextPrompt())!);
  }
  expect(await receipt).toMatchObject({ status: "applied" });
  expect(warm.map(({ query }) => query.closed)).toEqual([true, false, false, false]);
  expect(fake.queries.filter(({ closed }) => !closed)).toHaveLength(16);
});

test("stopping a send during eviction leaves the other idle children alone", async () => {
  const warm = await idleChildrenAtCeiling();
  const first = warm[0]!;
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const close = first.query.close.bind(first.query);
  first.query.close = async () => {
    closing.resolve();
    await release.promise;
    close();
  };

  try {
    const next = await beginSend();
    await closing.promise;
    const pending = await view(next.peer, (item) => item.turn?.outcome === "running");
    expect(await next.peer.command({
      ...command("chat.interrupt", { ...next.target, generation: pending.generation, turnId: pending.turn!.id }),
      serverLaunchId: next.welcome.serverLaunchId,
    })).toMatchObject({ status: "applied" });
    await view(next.peer, (item) => item.turn?.outcome === "cancelled");
  } finally {
    release.resolve();
  }
  await view(first.peer, (item) => item.generation !== first.ready.generation);
  expect(first.query.closed).toBe(true);
  expect(fake.queries.filter(({ closed }) => !closed)).toHaveLength(15);
});

async function restartWithQuestion(questions: unknown[] = [color]) {
  const { peer, target, query, prompt } = await running();
  const toolUseID = "toolu_restart";
  const { decision } = ask(query, questions, toolUseID);
  const { frame, request } = await pending(peer);
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null });
  fake.save(nativeId, root, [
    saved("user", { role: "user", content: "Ask me" }, String(prompt.uuid)),
    saved("assistant", { id: "msg_1", content: [{ type: "tool_use", id: toolUseID, name: "AskUserQuestion", input: { questions } }] }),
  ]);
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  expect(await decision).toMatchObject({ behavior: "deny" });
  await start();
  const { peer: reader, welcome } = await connect();
  const reopened = await watch(reader, target);
  return { reader, welcome, target, nativeId, frame, request, reopened, toolUseID };
}

test("accepting a restored answer clears the question and starts a turn in the same Claude session", async () => {
  const { reader, welcome, target, nativeId, frame, request, reopened, toolUseID } = await restartWithQuestion();
  const rows = await roster();
  expect(rows.find(({ entity }) => entity === "request")?.value).toEqual({
    id: request.id, agentId: target.agentId, generation: reopened.generation, revision: request.revision,
    kind: "question", surface: "typed",
  });
  const db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  try {
    const batches = db.query<{ body: string }, []>("SELECT body FROM change_feed").all();
    expect(batches.some(({ body }) => body.includes(request.id))).toBe(true);
    expect(batches.some(({ body }) => body.includes(color.question))).toBe(false);
  } finally {
    db.close();
  }
  expect(rows.find((row) => row.entity === "agent" && row.value.id === target.agentId)?.value)
    .toMatchObject({ status: { value: "waiting_question" } });
  expect(reopened.generation).not.toBe(frame.generation);
  expect(reopened.requests).toEqual([request]);
  expect(reopened.entries.find(({ id }) => id === `tool:${toolUseID}`)?.question).toEqual({
    requestId: request.id, state: "pending", items: [{ header: "Color", text: color.question }],
  });
  expect(reopened.turn?.outcome).toBe("cancelled");
  const reply: ChatQuestionReply = { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o2"] }] };
  const makeAnswer = (generation: string) => answer(target, generation, welcome.serverLaunchId, request.id, reply, request.revision);
  expect(await reader.command(makeAnswer(frame.generation))).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  const winning = makeAnswer(reopened.generation);
  const reads = fake.reads.length;
  expect(await reader.command(winning)).toMatchObject({ status: "accepted" });
  // The saved question stays until the answer is delivered; a second answer meanwhile is refused as busy.
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(true);
  expect(await reader.command(makeAnswer(reopened.generation))).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  const resumed = await nextQuery(1);
  expect(resumed.options.resume).toBe(nativeId);
  const followup = (await resumed.nextPrompt())!;
  expect(followup.message.content).toContain(color.question);
  expect(followup.message.content).toContain("Blue");
  expect(fake.reads).toHaveLength(reads);
  resumed.init();
  resumed.echo(followup);
  expect(await settle(reader, winning.commandId)).toMatchObject({ status: "applied" });
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  resumed.final("after_restart", { type: "text", text: "Blue it is." });
  resumed.result();
  const done = await view(reader, (item) => item.turn?.outcome === "completed" && !item.requests);
  expect(done.entries.some(({ text }) => text === "Blue it is.")).toBe(true);
  expect(await reader.command(makeAnswer(reopened.generation))).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
});

test("a restored answer refused for its effort keeps the question and its answer, and the same answer can be sent again", async () => {
  // The refusal used to come after the saved request was consumed, so a retry was STALE_REQUEST.
  const { reader, welcome, target, request, reopened } = await restartWithQuestion();
  const reply: ChatQuestionReply = { kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: "Teal, please" }] };
  const refused = { ...answer(target, reopened.generation, welcome.serverLaunchId, request.id, reply, request.revision) };
  refused.args = { ...refused.args, effort: "max" };
  // Refused at delivery, after acceptance: the question is still there because it goes only once delivered.
  expect(await reader.command(refused)).toMatchObject({ status: "accepted" });
  expect(await settle(reader, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const kept = await view(reader, (item) => item.turn?.outcome === "failed");
  expect(kept.requests).toEqual([request]);
  expect(kept.entries.filter(({ role }) => role === "notice").at(-1)?.text).toBe("Claude's model list has not loaded, so max " +
    "effort cannot be confirmed for this chat. Send again once the menu shows the levels, or choose effort Default. Your draft was kept.");
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(true);
  expect(fake.queries).toHaveLength(1);

  const again = answer(target, kept.generation, welcome.serverLaunchId, request.id, reply, request.revision);
  expect(await reader.command(again)).toMatchObject({ status: "accepted" });
  const resumed = await nextQuery(1);
  expect((await resumed.nextPrompt())?.message.content).toContain("Teal, please");
});

// Two questions saved across a restart, with a model list whose Default takes Low, Medium and High.
async function restartWithTwoQuestions() {
  const { peer, target, query, prompt } = await running();
  const asks = [ask(query, [color], "toolu_first"), ask(query, [color], "toolu_second")];
  await view(peer, (item) => item.requests?.length === 2);
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null });
  fake.save(nativeId, root, [
    saved("user", { role: "user", content: "Ask me" }, String(prompt.uuid)),
    saved("assistant", { id: "msg_1", content: ["toolu_first", "toolu_second"].map((id) =>
      ({ type: "tool_use", id, name: "AskUserQuestion", input: { questions: [color] } })) }),
  ]);
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  for (const { decision } of asks) await decision;
  fake.onProbe = (probe) => {
    probe.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(probe, { supportedModels: async () => [{ value: "default", displayName: "Default", description: "",
      supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] }] });
  };
  await start();
  const { peer: reader, welcome } = await connect();
  const ready = (item: View) => item.requests?.length === 2 && !!item.selectedModel?.effortLevels;
  const watched = await watch(reader, target);
  const reopened = ready(watched) ? watched : await view(reader, ready);
  const [first, second] = reopened.requests!;
  const reply = (text: string): ChatQuestionReply => ({ kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: text }] });
  const send = (request: typeof first, text: string, effort: "default" | "low" | "high", generation = reopened.generation) => {
    const sent = answer(target, generation, welcome.serverLaunchId, request!.id, reply(text), request!.revision);
    return { ...sent, args: { ...sent.args, effort } };
  };
  // Answers the first question at `effort`; the resumed CLI takes it and its turn completes.
  const deliverFirst = async (effort: "low" | "high") => {
    const sent = send(first, "First answer", effort);
    expect(await reader.command(sent)).toMatchObject({ status: "accepted" });
    const resumed = await nextQuery(1);
    expect(resumed.options.effort).toBe(effort);
    const delivered = (await resumed.nextPrompt())!;
    resumed.init();
    resumed.echo(delivered);
    expect(await settle(reader, sent.commandId)).toMatchObject({ status: "applied" });
    return resumed;
  };
  return { reader, target, first: first!, second: second!, send, deliverFirst };
}

test("a recovered answer refused at delivery for background work keeps its question, and the same answer goes later", async () => {
  // The refusal came after the saved question was deleted, so the retry was STALE_REQUEST.
  const { reader, second, send, deliverFirst } = await restartWithTwoQuestions();
  const resumed = await deliverFirst("high");
  resumed.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "shell-1", task_type: "local_bash", description: "watch" }] });
  resumed.emit({ type: "system", subtype: "task_started", task_id: "shell-1", description: "watch", is_backgrounded: true });
  resumed.result();
  const idle = await view(reader, (item) => item.turn?.outcome === "completed" && item.requests?.length === 1);

  const refused = send(second, "Teal, please", "default", idle.generation);
  expect(await reader.command(refused)).toMatchObject({ status: "accepted" });
  expect(await settle(reader, refused.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const kept = await view(reader, (item) => item.turn?.outcome === "failed");
  expect(kept.requests?.map(({ id }) => id)).toEqual([second.id]);
  expect(kept.entries.filter(({ role }) => role === "notice").at(-1)?.text).toBe("Effort Default needs Claude to restart, " +
    "which would end its background work. Send again when it finishes. Your draft was kept.");
  expect((await roster()).filter(({ entity }) => entity === "request")).toHaveLength(1);

  resumed.emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  resumed.emit({ type: "system", subtype: "task_notification", task_id: "shell-1", status: "completed", output_file: "", summary: "done" });
  resumed.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  resumed.init();
  resumed.final("background-answer", { type: "text", text: "The watcher finished." });
  resumed.result();
  resumed.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  const settled = await view(reader, (item) => item.turn?.outcome === "completed" &&
    item.entries.some(({ text }) => text === "The watcher finished.") && item.requests?.some(({ id }) => id === second.id) === true);
  const again = send(second, "Teal, please", "default", settled.generation);
  expect(await reader.command(again)).toMatchObject({ status: "accepted" });
  const restarted = await nextQuery(2);
  expect(restarted.options.effort).toBeUndefined();
  const delivered = (await restarted.nextPrompt())!;
  expect(delivered.message.content).toContain("Teal, please");
  restarted.init();
  restarted.echo(delivered);
  expect(await settle(reader, again.commandId)).toMatchObject({ status: "applied" });
  await view(reader, (item) => !item.requests);
});

test("a recovered answer whose effort setter fails keeps its question, and the same answer goes on the retry", async () => {
  const { reader, second, send, deliverFirst } = await restartWithTwoQuestions();
  const resumed = await deliverFirst("low");
  resumed.result();
  const idle = await view(reader, (item) => item.turn?.outcome === "completed" && item.requests?.length === 1);
  const apply = resumed.applyFlagSettings;
  resumed.applyFlagSettings = async () => { throw new Error("refused"); };

  const failed = send(second, "Teal, please", "high", idle.generation);
  expect(await reader.command(failed)).toMatchObject({ status: "accepted" });
  expect(await settle(reader, failed.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const kept = await view(reader, (item) => item.turn?.outcome === "failed");
  expect(kept.requests?.map(({ id }) => id)).toEqual([second.id]);

  resumed.applyFlagSettings = apply;
  const again = send(second, "Teal, please", "high", kept.generation);
  expect(await reader.command(again)).toMatchObject({ status: "accepted" });
  const delivered = (await resumed.nextPrompt())!;
  expect(delivered.message.content).toContain("Teal, please");
  expect(resumed.flagChanges.at(-1)).toEqual({ effortLevel: "high", maxEffortLevel: "high" });
});

test("declining a restored question clears Needs you without opening Claude", async () => {
  const { reader, welcome, target, request, reopened } = await restartWithQuestion();
  expect(await reader.command(answer(target, reopened.generation, welcome.serverLaunchId, request.id,
    { kind: "decline" }, request.revision))).toMatchObject({ status: "applied" });
  await view(reader, (item) => item.status.value === "ready" && !item.requests);
  expect(fake.queries).toHaveLength(1);
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("a restored answer rejected after acceptance keeps its question for another answer", async () => {
  const { reader, welcome, target, request, reopened } = await restartWithQuestion();
  const reply: ChatQuestionReply = { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] };
  const makeAnswer = () => answer(target, reopened.generation, welcome.serverLaunchId, request.id, reply, request.revision);
  fake.signIn = { state: "signed_out", label: "Signed out" };
  const first = makeAnswer();
  expect(await reader.command(first)).toMatchObject({ status: "accepted" });
  expect(await settle(reader, first.commandId)).toMatchObject({ status: "rejected", code: "SIGN_IN_REQUIRED" });
  const failed = await view(reader, (item) => item.turn?.outcome === "failed");
  // Nothing was delivered, so the question stays, like the draft of a typed send.
  expect(failed.activeRequestId).toBe(request.id);
  fake.signIn = { state: "signed_in", label: "Signed in" };
  expect(await reader.command(makeAnswer())).toMatchObject({ status: "accepted" });
});

test("an unconfirmed answer keeps its question, which survives a restart, and a second answer reads no transcript", async () => {
  const { reader, welcome, target, request, reopened } = await restartWithQuestion();
  const reply: ChatQuestionReply = { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o2"] }] };
  const first = answer(target, reopened.generation, welcome.serverLaunchId, request.id, reply);
  expect(await reader.command(first)).toMatchObject({ status: "accepted" });
  const query = await nextQuery(1);
  expect(await query.nextPrompt()).toBeDefined();
  query.init();
  query.exit();
  expect(await settle(reader, first.commandId)).toMatchObject({ status: "outcome_unknown" });
  const failed = await view(reader, (item) => item.turn?.outcome === "failed" && item.generation !== reopened.generation);
  // The accepted trade-off: delivery is not confirmed, so the question stays, as an
  // unconfirmed typed send keeps its draft; an answer can then be sent twice.
  expect(failed.requests?.map(({ id }) => id)).toEqual([request.id]);
  const reads = fake.reads.length;
  const second = await reader.command(answer(target, failed.generation, welcome.serverLaunchId, request.id, reply));
  expect(second).toMatchObject({ status: "accepted" });
  expect(fake.reads).toHaveLength(reads);
  reader.socket.close();
  peers.delete(reader);
  await launch.stop();
  await start();
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(true);
});

test("a restart that finds the answer in the transcript removes its question with the confirmation", async () => {
  // Recovery marked the answer applied but restored its question as pending.
  const { reader, welcome, target, request, reopened } = await restartWithQuestion();
  const reply: ChatQuestionReply = { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o2"] }] };
  const first = answer(target, reopened.generation, welcome.serverLaunchId, request.id, reply);
  expect(await reader.command(first)).toMatchObject({ status: "accepted" });
  const query = await nextQuery(1);
  const prompt = (await query.nextPrompt())!;
  const id = query.options.resume ?? query.options.sessionId!;
  fake.save(id, root, [{ type: "user", uuid: first.commandId, session_id: id, parent_tool_use_id: null,
    parent_agent_id: null, message: prompt.message }]);
  reader.socket.close();
  peers.delete(reader);
  await launch.stop();
  await start();
  expect((await roster()).some((row) => row.entity === "request" && row.value.id === request.id)).toBe(false);
  const { peer: next, welcome: after } = await connect();
  const current = await watch(next, target);
  expect(await settle(next, first.commandId)).toMatchObject({ status: "applied" });
  expect(current.requests).toBeUndefined();
  const followup = command("chat.send", { effort: "default", ...target, generation: current.generation, text: "Continue" });
  expect(await next.command({ ...followup, serverLaunchId: after.serverLaunchId })).toMatchObject({ status: "accepted" });
});

test.each([false, true])("a restored answer fails as a chat send when native history is missing (delivered=%s)", async (delivered) => {
  const { peer, target, send } = await beginSend();
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  query.init();
  if (delivered) {
    query.echo(prompt);
    expect(await settle(peer, send.commandId)).toMatchObject({ status: "applied" });
  }
  const decision = requestQuestion(query, [color], "toolu_restart_unconfirmed");
  const { request } = await pending(peer);
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  expect(await decision).toMatchObject({ behavior: "deny" });
  const db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  try {
    expect(new ConversationState(db).get(target.agentId)?.delivered).toBe(Number(delivered));
  } finally { db.close(); }
  await start();
  expect((await roster()).some((row) => row.entity === "request" && row.value.id === request.id)).toBe(true);
  const { peer: reader, welcome } = await connect();
  const reopened = await watch(reader, target);
  expect(reopened.activeRequestId).toBe(request.id);
  const makeAnswer = () => answer(target, reopened.generation, welcome.serverLaunchId, request.id,
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] });
  const first = makeAnswer();
  expect(await reader.command(first)).toMatchObject({ status: "accepted" });
  expect(await settle(reader, first.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  const failed = await view(reader, (item) => item.turn?.outcome === "failed");
  expect(failed.requests).toBeUndefined();
  expect(await reader.command(makeAnswer())).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(fake.queries).toHaveLength(1);
});

test("saved history shows answered and declined asks with what was asked", async () => {
  const { peer, query, target, prompt } = await running();
  query.result();
  await view(peer, (item) => item.turn?.outcome === "completed");
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null });
  const use = (id: string) => saved("assistant", { id: `msg_${id}`, content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions: [color] } }] });
  const result = (id: string, content: string, error = false) =>
    saved("user", { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(error && { is_error: true }) }] });
  fake.save(nativeId, root, [
    saved("user", { role: "user", content: "Ask me" }, String(prompt.uuid)),
    use("toolu_a"), result("toolu_a", `The user answered: "${color.question}"="Red".`),
    use("toolu_d"), result("toolu_d", DECLINED, true),
    use("toolu_c"), result("toolu_c", "The user doesn't want to proceed with this tool use.", true),
  ]);
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  await start();
  const { peer: reader } = await connect();
  const reopened = await watch(reader, target);
  const state = (id: string) => reopened.entries.find((entry) => entry.id === `tool:${id}`)?.question?.state;
  expect([state("toolu_a"), state("toolu_d"), state("toolu_c")]).toEqual(["answered", "declined", "cancelled"]);
  expect(reopened.entries.find(({ id }) => id === "tool:toolu_a")?.tool?.output).toContain('"Red"');
});

test("full tool input fills the question items on a row created from partial input", async () => {
  const { peer, query } = await running();
  const id = "toolu_partial";
  const tool = { type: "tool_use", id, name: "AskUserQuestion" };
  query.partial({ type: "message_start", message: { id: "msg_partial" } });
  query.partial({ type: "content_block_start", index: 0, content_block: { ...tool, input: {} } });
  const partial = await view(peer, (item) => item.entries.some((entry) => entry.id === `tool:${id}`));
  expect(partial.entries.find((entry) => entry.id === `tool:${id}`)?.question).toEqual({ state: "pending", items: [] });
  query.final("msg_partial", { ...tool, input: { questions: [color] } });
  const full = await view(peer, (item) => item.entries.some((entry) => entry.id === `tool:${id}` && entry.text.includes(color.question)));
  expect(full.entries.find((entry) => entry.id === `tool:${id}`)?.question).toEqual({
    state: "pending", items: [{ header: color.header, text: color.question }],
  });
});

test("a question row header never cuts an emoji in half", async () => {
  const { peer, query } = await running();
  const fit = "a".repeat(62) + "😀";
  const split = "b".repeat(63);
  query.final("msg_headers", { type: "tool_use", id: "toolu_headers", name: "AskUserQuestion",
    input: { questions: [{ ...color, header: fit + "z" }, { ...fruits, header: split + "😀" }] } });
  const shown = await view(peer, (item) => item.entries.some(({ id }) => id === "tool:toolu_headers"));
  expect(shown.entries.find(({ id }) => id === "tool:toolu_headers")?.question?.items.map(({ header }) => header))
    .toEqual([fit, split]);
});

test("request rows left by a crashed server are removed at startup", async () => {
  const { peer, target } = await running();
  const otherAgent = crypto.randomUUID();
  const otherRequest = crypto.randomUUID();
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  const store = new StateStore(dir);
  const agent = store.get("agent", target.agentId)!;
  store.write(() => {
    store.put({ entity: "agent", value: { ...agent, id: otherAgent } });
    store.put({ entity: "request", value: {
      id: crypto.randomUUID(), agentId: target.agentId, generation: crypto.randomUUID(), revision: 0, kind: "question", surface: "typed",
    } });
    store.put({ entity: "request", value: {
      id: otherRequest, agentId: otherAgent, generation: crypto.randomUUID(), revision: 0, kind: "question", surface: "typed",
    } });
    store.put({ entity: "agent", value: { ...agent, status: { value: "waiting_question", source: "protocol", observedAt: new Date().toISOString() } } });
  });
  store.close();
  await start();
  const rows = await roster();
  expect(rows.filter(({ entity }) => entity === "request").map(({ value }) => value.id)).toEqual([otherRequest]);
  expect(rows.find((row) => row.entity === "agent" && row.value.id === target.agentId)?.value)
    .toMatchObject({ status: { value: "ready" } });
});

test("a question the roster cannot carry (request cap) is declined at once and the turn deadline keeps running", async () => {
  const { peer, query, target } = await running();
  const other = new StateStore(dir);
  other.write(() => {
    for (let index = 0; index < 128; index++) other.put({ entity: "request", value: {
      id: crypto.randomUUID(), agentId: target.agentId, generation: crypto.randomUUID(), revision: 0, kind: "question", surface: "typed",
    } });
  });
  other.close();
  // Invoke only the permission callback. A later CLI frame could re-arm the deadline on its own.
  const decision = requestQuestion(query, [color], "toolu_full_roster");
  expect(await decision).toMatchObject({ behavior: "deny" });
  const shown = await view(peer, (item) => item.entries.some(({ role }) => role === "notice"));
  expect(shown.requests).toBeUndefined();
  expect(shown.status.value).toBe("working");
  clock.advance(600_000);
  expect((await view(peer, (item) => item.turn?.outcome === "failed")).entries.at(-1)?.text).toContain("ten minutes");
});

const bashInput = { command: "printf 'reviewed\\n'", description: "Print a line" };

function approveTool(query: FakeQuery, tool = "Bash", input: Record<string, unknown> = bashInput,
  metadata: Record<string, unknown> = {}) {
  const abort = new AbortController();
  const toolUseID = `toolu_${crypto.randomUUID()}`;
  query.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: tool, input });
  const answer = query.options.canUseTool!(tool, input, {
    ...metadata, signal: abort.signal, toolUseID, requestId: crypto.randomUUID(),
  });
  return { abort, toolUseID, answer };
}

async function approvalPending(peer: WireClient, count = 1) {
  const frame = await view(peer, (item) => item.approvals?.length === count);
  return { frame, request: frame.approvals![0]! };
}

test("sandbox network requests can be allowed for a host without a port", async () => {
  const chat = await running({ approvals: true });
  const input = { host: "example.test" };
  const result = chat.query.options.canUseTool!("SandboxNetworkAccess", input, {
    signal: new AbortController().signal, toolUseID: "toolu_network", defaultToNo: true,
    suggestions: [{ type: "addRules", destination: "session", behavior: "allow", rules: [{ toolName: "WebFetch", ruleContent: "domain:example.test" }] }],
  } as never);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, defaultToNo: true, actions: ["allow_once", "deny"], summary: { kind: "network", ...input } });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await result).toEqual({ behavior: "allow", toolUseID: "toolu_network", updatedInput: input });
});

test("ambiguous sandbox network requests cannot be allowed", () => {
  for (const host of ["*.example.test", "examp\u200ble.test", "еxample.test", "example.test:443", "0x7f000001", "xn--abc.test"]) {
    expect(approvalReview("SandboxNetworkAccess", { host, port: 443 }, {}).body).toMatchObject({ reviewable: false });
  }
});

function decide(chat: Pick<Awaited<ReturnType<typeof beginSend>>, "target" | "welcome">, frame: View, request: NonNullable<View["approvals"]>[number],
  decision: "allow_once" | "deny", change: { generation?: string; revision?: number; reason?: string } = {}) {
  return { ...command("approval.decide", {
    ...chat.target, generation: frame.generation, requestId: request.id, revision: request.revision, decision, ...change,
  }), serverLaunchId: chat.welcome.serverLaunchId };
}

test("pages a proposed plan and approves in Ask permissions", async () => {
  const chat = await running({ approvals: true, mode: "plan" });
  const { peer, query, target, welcome } = chat;
  expect(query.options.permissionMode).toBe("plan");
  const plan = "# Proposed plan\n\n" + "- Review the existing configuration.\n".repeat(320);
  const input = { plan, planFilePath: "/unused/plan.md", allowedPrompts: [] };
  const callback = approveTool(query, "ExitPlanMode", input,
    { suggestions: [{ type: "setMode", mode: "bypassPermissions", destination: "session" }] });
  const { frame, request } = await approvalPending(peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan",
    plan: { units: plan.length, bytes: Buffer.byteLength(plan) } } });
  expect(frame.settings?.mode).toBe("default");

  let reconstructed = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    peer.send({ type: "chat.approval.detail", watchId: frame.watchId, generation: frame.generation,
      requestId: request.id, revision: request.revision, field: "plan", offset });
    const { approvalDetail } = await peer.take("chat.page");
    if (approvalDetail?.state !== "ready") throw new Error("Plan page was unavailable");
    reconstructed += approvalDetail.text;
    offset = approvalDetail.nextOffset;
  }
  expect(reconstructed).toBe(plan);

  expect(await peer.command(decide(chat, frame, request, "allow_once", { revision: request.revision + 1 })))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(await peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({
    behavior: "allow", updatedInput: input, toolUseID: callback.toolUseID,
    updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
  });
  await view(peer, (item) => !item.activeRequestId && item.settings?.mode === "default");

  query.result();
  await view(peer, (item) => item.turn?.outcome === "completed");
  expect(await peer.command({ ...command("chat.send", { effort: "default", ...target, generation: frame.generation, text: "Continue" }),
    serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "accepted" });
  expect((await query.nextPrompt())?.message.content).toBe("Continue");
  expect(query.modeChanges.at(-1)).toBe("default");
});

async function planAfterMode(mode: Exclude<ChatPermissionMode, "plan">, selfEntered = false, model?: string) {
  fake.onProbe = (query) => {
    query.initializationResult = async () => ({ commands: [], agents: [], output_style: "", available_output_styles: [], account: {},
      models: [{ value: "default", resolvedModel: "model", displayName: "Model", description: "", supportsAutoMode: true },
        { value: "small", displayName: "Small", description: "" }] });
  };
  const peer = await WireClient.page(launch);
  peers.add(peer);
  const welcome = await peer.open();
  await peer.snapshot();
  const opened = await peer.command(command("session.open", { projectRoot: root, profile: welcome.chatProfiles![0]!.id }));
  const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  const ready = await watch(peer, target);
  const chat = { peer, welcome, target, ready };
  const hasAutoModel = (frame: View) => !!frame.availableModels?.some(({ supportsAutoMode }) => supportsAutoMode);
  if (mode === "auto" && !hasAutoModel(ready)) await view(peer, hasAutoModel);
  expect(await pickMode(chat, mode)).toMatchObject({ status: "applied" });
  if (!selfEntered) expect(await pickMode(chat, "plan")).toMatchObject({ status: "applied" });
  if (model) expect(await peer.command({ ...command("chat.configure", { ...target, generation: ready.generation, model }),
    serverLaunchId: welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  const query = await sendPlan(chat, 0);
  return { ...chat, query };
}

function pickMode({ peer, target, ready, welcome }: Pick<Awaited<ReturnType<typeof beginSend>>, "peer" | "target" | "ready" | "welcome">,
  mode: ChatPermissionMode) {
  return peer.command({ ...command("chat.configure", { ...target, generation: ready.generation, mode }), serverLaunchId: welcome.serverLaunchId });
}

async function sendPlan({ peer, target, ready, welcome }: Parameters<typeof pickMode>[0], index: number) {
  const send = { ...command("chat.send", { ...target, generation: ready.generation, text: "Make a plan", effort: "default", approvals: true }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(send)).toMatchObject({ status: "accepted" });
  const query = await nextQuery(index);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  expect(await settle(peer, send.commandId)).toMatchObject({ status: "applied" });
  return query;
}

test.each([
  ["bypass", "bypassPermissions"], ["auto", "auto"], ["acceptEdits", "acceptEdits"], ["default", "default"],
] as const)("approving Plan restores the selected %s mode", async (mode, permission) => {
  const chat = await planAfterMode(mode);
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once")))
    .toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "setMode", mode: permission, destination: "session" }] });
  await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === mode);
});

test.each(["before", "after"] as const)("provider-entered Plan reported %s review admission survives a server restart", async (order) => {
  const chat = await planAfterMode("acceptEdits", true);
  const enterPlan = () => {
    chat.query.emit({ type: "system", subtype: "status", status: null, permissionMode: "default" });
    chat.query.emit({ type: "system", subtype: "status", status: null, permissionMode: "plan" });
  };
  if (order === "before") {
    enterPlan();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const original = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const pending = await approvalPending(chat.peer);
  if (order === "after") enterPlan();
  await view(chat.peer, (frame) => !!frame.approvals?.length && frame.settings?.mode === "acceptEdits" &&
    (order === "before" || frame.revision > pending.frame.revision));
  expect((await roster()).find((row) => row.entity === "session" && row.value.id === chat.target.sessionId))
    .toMatchObject({ value: { chatSettings: { mode: "plan" } } });
  fake.save(chat.query.options.sessionId!, root, []);
  await launch.stop();
  expect(await original.answer).toMatchObject({ behavior: "deny" });
  await start();

  const { peer, welcome } = await connect();
  const ready = await watch(peer, chat.target);
  expect(ready.settings?.mode).toBe("plan");
  const reopened = { peer, welcome, ready, target: chat.target };
  const query = await sendPlan(reopened, 1);
  expect(query.options.permissionMode).toBe("plan");
  const callback = approveTool(query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(peer);
  expect(await peer.command(decide(reopened, frame, request, "allow_once")))
    .toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "acceptEdits" }] });
});

test("a mode picked during plan review wins without changing the running mode before approval", async () => {
  const chat = await planAfterMode("acceptEdits");
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(await pickMode(chat, "auto")).toMatchObject({ status: "applied" });
  expect(chat.query.modeChanges).toEqual([]);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once")))
    .toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "auto" }] });
  await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "auto");
});

test("a Full access pick for a Plan process without bypass capability approves in Ask permissions", async () => {
  const chat = await planAfterMode("acceptEdits");
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(await pickMode(chat, "bypass")).toMatchObject({ status: "applied" });
  const shown = await watch(chat.peer, chat.target);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
  const done = await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "default");
  expect(done.entries.filter(({ text }) => text === "Full access could not be set while this reply runs. This chat is in Ask permissions.")).toHaveLength(1);
  expect(shown.settings?.mode).toBe("default");
  expect(chat.query.closed).toBe(false);
});

test.each(["restored", "picked"] as const)("a %s Auto mode uses Ask for the currently selected model without Auto", async (kind) => {
  const chat = await planAfterMode(kind === "restored" ? "auto" : "default", false, kind === "restored" ? "small" : undefined);
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  if (kind === "picked") {
    expect(await pickMode(chat, "auto")).toMatchObject({ status: "applied" });
    expect(await chat.peer.command({ ...command("chat.configure", { ...chat.target, generation: frame.generation, model: "small" }),
      serverLaunchId: chat.welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  }
  const shown = await watch(chat.peer, chat.target);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
  expect(shown.settings?.mode).toBe("default");
  expect((await watch(chat.peer, chat.target)).settings?.mode).toBe("default");
  const session = (await roster()).find((row) => row.entity === "session" && row.value.id === chat.target.sessionId);
  expect(session).toMatchObject({ value: { chatSettings: { mode: "default" } } });
});

test.each(["restored", "picked"] as const)("a %s Auto mode uses Ask while the running model lacks Auto", async (kind) => {
  const chat = await planAfterMode(kind === "restored" ? "auto" : "default", false, "small");
  expect(chat.query.options.model).toBe("small");
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(await chat.peer.command({ ...command("chat.configure", { ...chat.target, generation: frame.generation, model: "default" }),
    serverLaunchId: chat.welcome.serverLaunchId })).toMatchObject({ status: "applied" });
  if (kind === "picked") expect(await pickMode(chat, "auto")).toMatchObject({ status: "applied" });

  const preview = await watch(chat.peer, chat.target);
  expect(preview.selectedModel?.supportsAutoMode).toBe(true);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
  expect(chat.query.modelChanges).toEqual([]);
  expect(preview.settings?.mode).toBe("default");
  expect((await watch(chat.peer, chat.target)).settings?.mode).toBe("default");
  const session = (await roster()).find((row) => row.entity === "session" && row.value.id === chat.target.sessionId);
  expect(session).toMatchObject({ value: { chatSettings: { model: "default", mode: "default" } } });
});

test.each(["refused", "stopped"] as const)("a %s plan drops the mode picked for it", async (ending) => {
  const chat = await planAfterMode("default");
  let query = chat.query;
  const callback = approveTool(query, "ExitPlanMode", { plan: "# First plan" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(await pickMode(chat, "acceptEdits")).toMatchObject({ status: "applied" });
  if (ending === "stopped") {
    fake.save(query.options.sessionId!, root, []);
    const stop = chat.peer.command({ ...command("chat.interrupt", { ...chat.target, generation: frame.generation, turnId: frame.turn!.id }),
      serverLaunchId: chat.welcome.serverLaunchId });
    expect(await callback.answer).toMatchObject({ behavior: "deny" });
    query.emit({ type: "result", subtype: "error_during_execution", terminal_reason: "aborted_tools", is_error: true });
    expect(await stop).toMatchObject({ status: "applied" });
    const ready = await view(chat.peer, (item) => item.generation !== frame.generation && item.state === "ready");
    query = await sendPlan({ ...chat, ready }, 1);
  } else {
    expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
    expect(await callback.answer).toMatchObject({ behavior: "deny" });
    await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "plan");
  }
  const next = approveTool(query, "ExitPlanMode", { plan: "# Revised plan" });
  const nextFrame = await view(chat.peer, (item) => item.approvals?.some(({ entryId }) => entryId === `tool:${next.toolUseID}`) === true);
  const nextRequest = nextFrame.approvals!.find(({ entryId }) => entryId === `tool:${next.toolUseID}`)!;
  expect(await chat.peer.command(decide(chat, nextFrame, nextRequest, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await next.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
  expect(nextFrame.settings?.mode).toBe("default");
});

test("a plan's picked mode survives server restart until review is reissued", async () => {
  const chat = await planAfterMode("acceptEdits");
  const original = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  await approvalPending(chat.peer);
  expect(await pickMode(chat, "default")).toMatchObject({ status: "applied" });
  fake.save(chat.query.options.sessionId!, root, []);
  await launch.stop();
  expect(await original.answer).toMatchObject({ behavior: "deny" });
  await start();
  const { peer, welcome } = await connect();
  const ready = await watch(peer, chat.target);
  const reopened = { peer, welcome, ready, target: chat.target };
  const query = await sendPlan(reopened, 1);
  const reissued = approveTool(query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(peer);
  expect(await peer.command(decide(reopened, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await reissued.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
});

test.each(["policy", "refused", "settings timeout", "mode timeout"] as const)("Full access after Plan uses current settings with %s", async (kind) => {
  const chat = await planAfterMode("bypass");
  const checked = Promise.withResolvers<void>();
  const lateMode = Promise.withResolvers<{ mode: "bypassPermissions" }>();
  const applyMode = chat.query.setPermissionMode;
  chat.query.getSettings = async () => {
    if (kind === "settings timeout") {
      checked.resolve();
      return new Promise(() => {});
    }
    const settings = { permissions: { disableBypassPermissionsMode: "disable" } };
    return kind === "policy" ? { effective: settings, sources: [{ source: "policySettings", settings }] } : { effective: {}, sources: [] };
  };
  if (kind === "refused") chat.query.setPermissionMode = async () => ({ mode: "plan" });
  if (kind === "mode timeout") chat.query.setPermissionMode = (mode) => {
    if (mode !== "bypassPermissions") return applyMode(mode);
    checked.resolve();
    return lateMode.promise;
  };
  const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
  const { frame, request } = await approvalPending(chat.peer);
  const approval = chat.peer.command(decide(chat, frame, request, "allow_once"));
  if (kind.endsWith("timeout")) {
    await Promise.race([checked.promise, approval]);
    clock.advance(10_000);
  }
  expect(await approval).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: kind === "policy" ? "auto" : "default" }] });
  if (kind === "policy") expect(chat.query.modeChanges).toEqual(["auto"]);
  const done = await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === (kind === "policy" ? "bypass" : "default"));
  if (kind !== "policy") expect(done.entries.filter(({ text }) => text.includes("earlier mode could not be set"))).toHaveLength(1);
  if (kind === "mode timeout") {
    expect(chat.query.modeChanges).toEqual(["default"]);
    lateMode.resolve({ mode: "bypassPermissions" });
    chat.query.final("continued", { type: "text", text: "Plan implementation continues" });
    chat.query.result();
    await view(chat.peer, (frame) => frame.turn?.outcome === "completed" && frame.settings?.mode === "default");
  }
  expect(chat.query.closed).toBe(false);
});

test.each([undefined, "Keep the config format and add tests."])(
  "keeps Plan selected and returns the optional reason %s", async (reason) => {
    const chat = await running({ approvals: true, mode: "plan" });
    const callback = approveTool(chat.query, "ExitPlanMode", { plan: "# Proposed plan" });
    const { frame, request } = await approvalPending(chat.peer);
    expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan" } });
    expect(await chat.peer.command(decide(chat, frame, request, "deny", reason ? { reason } : {})))
      .toMatchObject({ status: "applied" });
    expect(await callback.answer).toMatchObject({ behavior: "deny", toolUseID: callback.toolUseID,
      message: `The user declined this tool call. ${reason ?? "The user chose to keep planning."}` });
    await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "plan");
  });

test("a plan without Markdown cannot be approved and plan feedback only applies to plan reviews", async () => {
  const chat = await running({ approvals: true, mode: "plan" });
  const invalid = approveTool(chat.query, "ExitPlanMode", { planFilePath: "/not/read.md" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: false, cause: "unsupported_input" });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once")))
    .toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  expect(await invalid.answer).toMatchObject({ behavior: "deny" });

  const ordinary = approveTool(chat.query);
  const next = await view(chat.peer, (item) => !!item.approvals?.some(({ tool }) => tool === "Bash"));
  const ordinaryRequest = next.approvals!.find(({ tool }) => tool === "Bash")!;
  expect(await chat.peer.command(decide(chat, next, ordinaryRequest, "deny", { reason: "Plan feedback" })))
    .toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, next, ordinaryRequest, "deny"))).toMatchObject({ status: "applied" });
  expect(await ordinary.answer).toMatchObject({ behavior: "deny", message: "The user declined this tool call." });
});

async function plansDirectory() {
  const plans = join(dir, "home", ".claude", "plans");
  await mkdir(plans, { recursive: true });
  fake.plansDirectory = plans;
  return plans;
}

async function readPlanPages(peer: WireClient, frame: View, request: NonNullable<View["approvals"]>[number]) {
  let text = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    peer.send({ type: "chat.approval.detail", watchId: frame.watchId, generation: frame.generation,
      requestId: request.id, revision: request.revision, field: "plan", offset });
    const { approvalDetail } = await peer.take("chat.page");
    if (approvalDetail?.state !== "ready") throw new Error("Plan page was unavailable");
    text += approvalDetail.text;
    offset = approvalDetail.nextOffset;
  }
  return text;
}

// Claude streams a Write/Edit tool_use, the tool runs (or is denied), and its result comes back.
async function writePlan(chat: Awaited<ReturnType<typeof running>>, name: "Write" | "Edit", file_path: string,
  failed = false) {
  const id = `toolu_${crypto.randomUUID().slice(0, 8)}`;
  chat.query.final(`msg_${id}`, { type: "tool_use", id, name, input: name === "Write"
    ? { file_path, content: "x" } : { file_path, old_string: "a", new_string: "b" } });
  chat.query.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id,
    content: failed ? "Denied" : "ok", ...(failed && { is_error: true }) }] } });
  await view(chat.peer, (item) => ["succeeded", "failed"].includes(item.entries.find((entry) => entry.id === `tool:${id}`)
    ?.tool?.status ?? ""));
}

test("an ExitPlanMode without plan text shows the plan file this chat wrote and approves it as asked", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const plan = "# Plan from file\n\n" + "- Step from the plan file.\n".repeat(200);
  const ours = join(plans, "les-plan-something-small.md");
  await Bun.write(ours, plan);
  await writePlan(chat, "Write", ours);
  await writePlan(chat, "Edit", join(root, "README.md"));
  // Another Claude session on this Mac writes a newer plan to the shared folder. It must not be shown.
  await Bun.write(join(plans, "another-session-plan.md"), "# Another session's plan");
  const callback = approveTool(chat.query, "ExitPlanMode", {});
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan",
    plan: { units: plan.length, bytes: Buffer.byteLength(plan) } } });
  expect(await readPlanPages(chat.peer, frame, request)).toBe(plan);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  // A plan read from its file is approved with an empty input: no plan text is added.
  expect(await callback.answer).toEqual({
    behavior: "allow", updatedInput: {}, toolUseID: callback.toolUseID,
    updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
  });
  await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "default");
});

test("a denied edit of another plan is ignored; the named plan keeps planning with a reason", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const planFilePath = join(plans, "named-plan.md");
  const other = join(plans, "another-session-plan.md");
  await Bun.write(planFilePath, "# Named plan");
  await Bun.write(other, "# Another session's plan");
  await writePlan(chat, "Edit", other, true);
  const callback = approveTool(chat.query, "ExitPlanMode", { planFilePath });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan", plan: { excerpt: "# Named plan" } } });
  expect(await chat.peer.command(decide(chat, frame, request, "deny", { reason: "Add tests first." })))
    .toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "deny", message: "The user declined this tool call. Add tests first." });
  await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "plan");
});

test("approving a named plan file answers an empty input", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const planFilePath = join(plans, "named-plan.md");
  await Bun.write(planFilePath, "# Named plan");
  await writePlan(chat, "Write", planFilePath);
  const callback = approveTool(chat.query, "ExitPlanMode", { planFilePath, plan: "" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan", plan: { excerpt: "# Named plan" } } });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedInput: {} });
  expect((await callback.answer as { updatedInput: object }).updatedInput).toEqual({});
});

test("a plan file that changes after review is not approved and the card falls back", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const planFilePath = join(plans, "changing-plan.md");
  await Bun.write(planFilePath, "# Reviewed plan");
  await writePlan(chat, "Write", planFilePath);
  const callback = approveTool(chat.query, "ExitPlanMode", {});
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan", plan: { excerpt: "# Reviewed plan" } } });
  expect(await pickMode(chat, "acceptEdits")).toMatchObject({ status: "applied" });
  await Bun.write(planFilePath, "# Changed after review");
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once")))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  const after = await view(chat.peer, (item) => item.approvals?.[0]?.reviewable === false);
  const fallen = after.approvals![0]!;
  // A new revision, so a client that settled the old one shows the fallback card instead of hiding it.
  expect(fallen).toMatchObject({ id: request.id, revision: request.revision + 1, cause: "unsupported_input",
    actions: ["deny"] });
  expect(await chat.peer.command(decide(chat, after, request, "deny")))
    .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(await chat.peer.command(decide(chat, after, fallen, "allow_once")))
    .toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, after, fallen, "deny"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "deny" });
  await view(chat.peer, (item) => !item.activeRequestId && item.settings?.mode === "plan");
  const next = approveTool(chat.query, "ExitPlanMode", { plan: "# Revised plan" });
  const nextFrame = await view(chat.peer, (item) => item.approvals?.some(({ entryId }) => entryId === `tool:${next.toolUseID}`) === true);
  expect(await chat.peer.command(decide(chat, nextFrame, nextFrame.approvals![0]!, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await next.answer).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "default" }] });
});

test("a plan file over the review cap gives the too-large card", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const planFilePath = join(plans, "huge-plan.md");
  await Bun.write(planFilePath, "# Huge plan\n" + "x".repeat(CHAT_APPROVAL_FILE_BYTES));
  await writePlan(chat, "Write", planFilePath);
  const callback = approveTool(chat.query, "ExitPlanMode", {});
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: false, cause: "too_large" });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "deny" });
});

test.each(["outside", "outside write", "symlink", "hard link", "other session", "earlier turn", "conflict",
  "unknown key", "allowed prompts"] as const)(
  "an ExitPlanMode plan file that cannot be identified safely keeps the fallback (%s)", async (kind) => {
    const plans = await plansDirectory();
    const outside = join(dir, "outside");
    await mkdir(outside);
    const outsidePlan = join(outside, "plan.md");
    await Bun.write(outsidePlan, "# Not a Claude plan");
    let input: Record<string, unknown> = {};
    const chat = await running({ approvals: true, mode: "plan" });
    if (kind === "earlier turn") {
      const earlier = join(plans, "earlier.md");
      await Bun.write(earlier, "# Written in the previous turn");
      await writePlan(chat, "Write", earlier);
      chat.query.result();
      await view(chat.peer, (item) => item.turn?.outcome === "completed");
      expect(await chat.peer.command({ ...command("chat.send", { effort: "default", ...chat.target, generation: chat.ready.generation,
        text: "Ready?", approvals: true }), serverLaunchId: chat.welcome.serverLaunchId })).toMatchObject({ status: "accepted" });
      chat.query.echo((await chat.query.nextPrompt())!);
    }
    if (kind === "outside") input = { planFilePath: outsidePlan };
    if (kind === "outside write") await writePlan(chat, "Write", outsidePlan);
    if (kind === "symlink") {
      await symlink(outsidePlan, join(plans, "escape.md"));
      input = { planFilePath: join(plans, "escape.md") };
    }
    if (kind === "hard link") {
      await link(outsidePlan, join(plans, "linked.md"));
      input = { planFilePath: join(plans, "linked.md") };
    }
    if (kind === "conflict") {
      await Bun.write(join(plans, "written.md"), "# Written");
      await Bun.write(join(plans, "named.md"), "# Named");
      await writePlan(chat, "Write", join(plans, "written.md"));
      input = { planFilePath: join(plans, "named.md") };
    }
    if (kind === "other session") await Bun.write(join(plans, "another-session-plan.md"), "# Another session's plan");
    if (kind === "unknown key") {
      await Bun.write(join(plans, "readable.md"), "# Readable plan");
      await writePlan(chat, "Write", join(plans, "readable.md"));
      input = { futureKey: true };
    }
    if (kind === "allowed prompts") {
      await Bun.write(join(plans, "readable.md"), "# Readable plan");
      await writePlan(chat, "Write", join(plans, "readable.md"));
      input = { allowedPrompts: [{ tool: "Bash", prompt: "Install dependencies" }] };
    }
    const callback = approveTool(chat.query, "ExitPlanMode", input);
    const { frame, request } = await approvalPending(chat.peer);
    expect(request).toMatchObject({ reviewable: false, cause: "unsupported_input" });
    if (kind === "unknown key") expect(request).toMatchObject({ unknownFields: [{ source: "input", name: "futureKey" }] });
    expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
    expect(await callback.answer).toMatchObject({ behavior: "deny" });
  });

test.each(["question", "approval"] as const)("a CLI-owned %s does not confirm our queued prompt", async (kind) => {
  const chat = await running({ approvals: true });
  const { peer, query, send, target, ready, welcome } = chat;
  query.emit({ type: "command_lifecycle", command_uuid: send.commandId, state: "started" });
  query.result();
  await view(peer, (frame) => frame.turn?.outcome === "completed");

  const next = { ...command("chat.send", { effort: "default", ...target, generation: ready.generation, text: "Queued", approvals: true }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  expect<string | undefined>((await query.nextPrompt())?.uuid).toBe(next.commandId);
  query.emit({ type: "command_lifecycle", command_uuid: next.commandId, state: "queued" });

  if (kind === "question") {
    const callback = requestQuestion(query, [color], "toolu_cli_question");
    const { frame, request } = await pending(peer);
    expect(await peer.command(answer(target, frame.generation, welcome.serverLaunchId, request.id, { kind: "decline" })))
      .toMatchObject({ status: "applied" });
    expect(await callback).toMatchObject({ behavior: "deny" });
  } else {
    const callback = approveTool(query);
    const { frame, request } = await approvalPending(peer);
    expect(await peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
    expect(await callback.answer).toMatchObject({ behavior: "deny" });
  }
  query.result();
  // Init is visible even when the preceding result belongs to the CLI's own work.
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, model: "after-cli-result" });
  await view(peer, (frame) => frame.model?.configured === "after-cli-result");
  expect(await peer.command({ ...next, requestId: crypto.randomUUID() })).toMatchObject({ status: "accepted" });
});

test("holds an approval with its exact command and one cross-tab winner", async () => {
  const chat = await running({ approvals: true });
  const { peer, target, query } = chat;
  const second = await connect();
  await watch(second.peer, target);
  const callback = approveTool(query);
  const { frame, request } = await approvalPending(peer);
  expect((await approvalPending(second.peer)).request).toEqual(request);
  expect(frame.status.value).toBe("waiting_approval");
  expect(frame.activeRequestId).toBe(request.id);
  expect(request).toMatchObject({
    tool: "Bash", reviewable: true, summary: { kind: "command", ...bashInput }, actions: ["allow_once", "deny"],
  });
  const rows = await roster();
  expect(rows).toContainEqual({ entity: "request", value: {
    id: request.id, agentId: target.agentId, generation: frame.generation,
    revision: request.revision, kind: "approval", surface: "typed",
  } });
  for (const change of [{ revision: request.revision + 1 }, { generation: crypto.randomUUID() }]) {
    expect(await peer.command(decide(chat, frame, request, "allow_once", change)))
      .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  }
  const first = decide(chat, frame, request, "allow_once");
  const secondDecision = decide(chat, frame, request, "allow_once");
  const receipts = await Promise.all([peer.command(first), second.peer.command(secondDecision)]);
  expect(receipts.map((receipt) => receipt.status).sort()).toEqual(["applied", "rejected"]);
  expect(receipts.find((receipt) => receipt.status === "rejected")?.code).toBe("STALE_REQUEST");
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: bashInput, toolUseID: callback.toolUseID });
  await view(peer, (item) => item.entries.some((entry) => entry.approval?.state === "allowed"));
  callback.abort.abort();
  query.final("msg_after_abort", { type: "text", text: "Continued" });
  const after = await view(peer, (item) => item.entries.some(({ text }) => text === "Continued"));
  expect(after.entries.find(({ id }) => id === request.entryId)?.approval?.state).toBe("allowed");
  expect(await peer.command(first)).toEqual(receipts[0]!);
});

test("unknown approval options wait for a click and return the reviewed nested input", async () => {
  const chat = await running({ approvals: true });
  const option = { entries: [true, { text: "<code>literal</code>" }], label: "  spaced  " };
  const reviewed = { ...bashInput, futureOption: structuredClone(option) };
  const callback = approveTool(chat.query, "Bash", { ...bashInput, futureOption: option }, { futureHint: false });
  let answered = false;
  void callback.answer.then(() => { answered = true; });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, unknownFields: [
    { source: "metadata", name: "futureHint", value: "false" },
    { source: "input", name: "futureOption", value: JSON.stringify(option) },
  ] });
  expect(answered).toBe(false);
  option.entries.push(false);
  option.label = "changed after display";
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: reviewed, toolUseID: callback.toolUseID });
});

test("an unknown metadata field on a file-backed plan keeps Approve and the empty reply", async () => {
  const plans = await plansDirectory();
  const chat = await running({ approvals: true, mode: "plan" });
  const planFilePath = join(plans, "proposed.md");
  await Bun.write(planFilePath, "# Proposed plan");
  await writePlan(chat, "Write", planFilePath);
  const callback = approveTool(chat.query, "ExitPlanMode", { planFilePath }, { futureHint: "review this" });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "plan" },
    unknownFields: [{ source: "metadata", name: "futureHint", value: '"review this"' }] });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect((await callback.answer as { updatedInput: object }).updatedInput).toEqual({});
});

test("unknown approval fields fit the joint count and text limits exactly", () => {
  const name = "n".repeat(512);
  const text = "v".repeat(510);
  const review = approvalReview("Bash", { ...bashInput, [name]: text, b: null, c: 1 }, { d: [], e: {} });
  expect(review.body).toMatchObject({ reviewable: true, unknownFields: [
    { name: "d", value: "[]" }, { name: "e", value: "{}" }, { name, value: JSON.stringify(text) },
    { name: "b", value: "null" }, { name: "c", value: "1" },
  ] });
  const overCount = approvalReview("Bash", { ...bashInput, a: 1, b: 2, c: 3, last: 4 }, { d: 5, e: 6 });
  expect(overCount.body).toMatchObject({ reviewable: false, moreUnknownFields: true,
    unknownFields: expect.arrayContaining([{ source: "input", name: "last" }]) });
});

test("the six forwarded approval metadata fields are known and preserve Allow", async () => {
  const chat = await running({ approvals: true });
  const approvalFacts = {
    planFloorAskOnly: true, askOnlyFalseCause: "prompt policy", protectedFile: "/tmp/settings",
    commandReason: "The command writes settings.", askRuleSource: "local", plugin: "fixture",
  };
  const callback = approveTool(chat.query, "Bash", bashInput, approvalFacts);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, facts: approvalFacts, actions: ["allow_once", "deny"] });
  expect(request).not.toHaveProperty("unknownFields");
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", updatedInput: bashInput });
});

test.each([
  ["planFloorAskOnly", "yes"], ["askOnlyFalseCause", false], ["protectedFile", 1],
  ["commandReason", false], ["askRuleSource", {}], ["plugin", ["fixture"]],
] as const)("approval still rejects the wrong type for forwarded metadata %s", (key, value) => {
  expect(approvalReview("Bash", bashInput, { [key]: value }).body).toMatchObject({ reviewable: false });
});

test("ordinary approvals with SDK labels omit the unknown field box", () => {
  const { body } = approvalReview("Bash", bashInput, { planFloorAskOnly: false, askRuleSource: "project", plugin: "fixture" });
  expect(body).toMatchObject({ reviewable: true, facts: { askRuleSource: "project", plugin: "fixture" } });
  expect(body).not.toHaveProperty("unknownFields");
});

test("CLI compatibility uses a plain bounded notice key", () => {
  const compatibility = new ClaudeCompatibility();
  const started = compatibility.start("2.1.358");
  const name = "x".repeat(512);
  compatibility.unknownField(started, { source: "input", name });
  expect(compatibility.notices()).toEqual([{
    id: "claude:2.1.358:input:" + name,
    message: "Claude Code 2.1.358 sent an unknown tool option named " + name + ".",
  }]);
});

test("CLI compatibility reports an unsupported Codex and keeps check failures in the picker", () => {
  const notices = (unavailable?: string) => CommandService.prototype.cliCompatibilityNotices.call(
    Object.create(CommandService.prototype) as CommandService, [{ id: "codex-chat", label: "Codex", unavailable }],
  );
  expect(notices("Codex not found")).toEqual([]);
  expect(notices("Checking Codex…")).toEqual([]);
  expect(notices("Could not check Codex")).toEqual([]);
  expect(notices()).toEqual([]);
  expect(notices("Codex 0.177.4 not supported yet")).toMatchObject([{ message: "Codex 0.177.4 not supported yet" }]);
});

test("unknown approval options may share a name with another tool's known field", () => {
  expect(approvalReview("Bash", { ...bashInput, prompt: { note: "sample" } }, {}).body)
    .toMatchObject({ reviewable: true, unknownFields: [{ name: "prompt", value: '{"note":"sample"}' }] });
  expect(approvalReview("WebFetch", { url: "https://example.test", prompt: "", command: true }, {}).body)
    .toMatchObject({ reviewable: true, unknownFields: [{ name: "command", value: "true" }] });
});

test("approval row uses the reviewed file path when an unknown option is named command", () => {
  const input = { file_path: "/tmp/sample", content: "Sample", command: "An unfamiliar option" };
  expect(approvalRow("Write", input, "pending")).toMatchObject({ summary: input.file_path });
});

test("approval fallback preserves the safe names that fit when the frame is crowded", () => {
  const { body } = approvalReview("Bash", { ...bashInput, urgent: "\u202e", other: true, long: true }, {});
  const namesThatFit = (candidate: typeof body) => (candidate.unknownFields?.length ?? 0) <= 2;
  expect(approvalForBudget(body, namesThatFit)).toMatchObject({ reviewable: false, moreUnknownFields: true,
    unknownFields: [{ source: "input", name: "urgent" }, { source: "input", name: "other" }] });
});

test.each([
  ["an oversized value", "v".repeat(511)],
  ["hidden nested string", { array: ["x\u200By"] }],
  ["directional nested name", { "x\u202ey": true }],
  ["a nested value lost by JSON", { missing: undefined }],
  ["a non-finite number", { value: Infinity }],
] as const)("unknown approval options fall back for %s and identify the safe name", (_label, futureKey) => {
  expect(approvalReview("Write", { file_path: "/tmp/file", content: "ok", futureKey }, {}).body)
    .toMatchObject({ reviewable: false, actions: ["deny"],
      unknownFields: [{ source: "input", name: "futureKey" }] });
});

test("unknown approval fallback omits an unsafe name and preserves the original known-field checks", () => {
  expect(approvalReview("Bash", { ...bashInput, ["x\u202ey"]: true }, {}).body)
    .toMatchObject({ reviewable: false, moreUnknownFields: true });
  const { body } = approvalReview("Bash", { ...bashInput, timeout: "slow" }, { futureHint: true });
  expect(body).toMatchObject({ reviewable: false, unknownFields: [{ source: "metadata", name: "futureHint" }] });
});

test("CLI compatibility reports missing catalogs only when discovery settles and clears a recovered command list", async () => {
  const metadata = Promise.withResolvers<undefined>();
  fake.onQuery = (query) => {
    query.initializationResult = () => metadata.promise as unknown as ReturnType<NonNullable<typeof query.initializationResult>>;
  };
  const chat = await beginSend(true);
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, claude_code_version: "2.1.358" });
  query.echo(prompt);
  await settle(chat.peer, chat.send.commandId);
  metadata.resolve(undefined);
  const missing = await compatibilityNotices(chat.peer, (notices) => notices.length === 2);
  expect(missing.map(({ message }) => message).sort()).toEqual([
    "Claude Code 2.1.358 did not send its command list.",
    "Claude Code 2.1.358 did not send its model list.",
  ]);
  query.emit({ type: "system", subtype: "commands_changed", commands: [] });
  expect(await compatibilityNotices(chat.peer, (notices) => notices.length === 1))
    .toEqual([expect.objectContaining({ message: "Claude Code 2.1.358 did not send its model list." })]);
});

test("CLI compatibility reports an unreadable version using plain app text", async () => {
  const chat = await beginSend(true);
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd,
    claude_code_version: "<img src=x>\u202E", slash_commands: [] });
  query.echo(prompt);
  await settle(chat.peer, chat.send.commandId);
  const notices = await compatibilityNotices(chat.peer, (items) => items.some(({ message }) => message.includes("version")));
  expect(notices.map(({ message }) => message)).toContain("Claude Code did not report a readable version.");
  expect(JSON.stringify(notices)).not.toContain("<img");
});

test("CLI compatibility reports an absent command list when the existing discovery deadline expires", async () => {
  fake.onQuery = (query) => {
    query.initializationResult = () => new Promise(() => {});
    Object.assign(query, { supportedModels: async () => [{ value: "default", displayName: "Default", description: "" }] });
  };
  const chat = await beginSend(true);
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, claude_code_version: "2.1.358" });
  query.echo(prompt);
  await settle(chat.peer, chat.send.commandId);
  await view(chat.peer, (item) => item.availableModels?.[0]?.id === "default");
  clock.advance(CATALOG_DISCOVERY_MS);
  const notices = await compatibilityNotices(chat.peer, (items) => items.some(({ message }) => message.includes("command list")));
  expect(notices).toEqual([expect.objectContaining({ message: "Claude Code 2.1.358 did not send its command list." })]);
});

async function compatibilityNotices(peer: WireClient, matches: (notices: { id: string; message: string }[]) => boolean) {
  type NoticeFrame = Extract<ServerMessage, { type: "cli.compatibility" }>;
  return (await peer.find((frame): frame is NoticeFrame =>
    !(frame instanceof Uint8Array) && frame.type === "cli.compatibility" && matches(frame.notices))).notices;
}

test.each([
  ["WebFetch", { url: "https://example.invalid/", prompt: "Find the title" },
    { kind: "url", url: "https://example.invalid/", prompt: "Find the title" }],
  ["Bash", bashInput, { kind: "command", ...bashInput }],
] as const)("a subagent %s request shows its origin and allows the exact input", async (tool, input, summary) => {
  const chat = await running({ approvals: true });
  const agentID = "a0fb0a2a38a81d0b3";
  const callback = approveTool(chat.query, tool, input, { agentID, decisionReasonType: "other", defaultToNo: true });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, subagent: agentID, summary });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: input, toolUseID: callback.toolUseID });
});

const SUBAGENT_ENDED_NOTICE = "Subagent tool declined because the main turn ended.";

function subagentWrite(query: FakeQuery, toolUseID: string) {
  const input = { file_path: "/tmp/subagent.txt", content: "Subagent file body" };
  const agentID = "a086454e6dfffe36d";
  query.emit({ type: "assistant", parent_tool_use_id: "tool_main_agent",
    message: { id: `msg_${toolUseID}`, content: [{ type: "tool_use", id: toolUseID, name: "Write", input }] } });
  return query.options.canUseTool!("Write", input, {
    agentID, signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
  });
}

test("the main result withdraws a subagent approval with a cancelled row and notice", async () => {
  const chat = await running({ approvals: true });
  const toolUseID = "tool_subagent_pending";
  const callback = subagentWrite(chat.query, toolUseID);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, subagent: "a086454e6dfffe36d", entryId: `tool:${toolUseID}` });
  chat.query.result();
  const done = await view(chat.peer, (item) => item.turn?.outcome === "completed");
  expect(done.approvals ?? []).toEqual([]);
  expect(done.entries.find(({ id }) => id === request.entryId))
    .toMatchObject({ streaming: false, approval: { requestId: request.id, state: "cancelled" } });
  expect(await callback).toEqual({ behavior: "deny", message: SUBAGENT_ENDED_NOTICE, toolUseID, interrupt: true });
  expect(done.entries).toContainEqual(expect.objectContaining({
    role: "notice", text: SUBAGENT_ENDED_NOTICE, turnId: done.turn!.id,
  }));
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
});

test("only the late subagent callback gets a turn-end notice after the main result", async () => {
  const { peer, query } = await running({ approvals: true });
  query.result();
  const done = await view(peer, (item) => item.turn?.outcome === "completed");
  const main = approveTool(query);
  expect(await main.answer).toEqual({ behavior: "deny",
    message: "Tool declined because this turn cannot take an approval." });
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, model: "task-notification" });
  const followUp = await view(peer, (item) => item.model?.configured === "task-notification");
  expect(followUp.entries).toEqual(done.entries);
  expect(followUp.approvals ?? []).toEqual([]);
  const toolUseID = "tool_subagent_late";
  expect(await subagentWrite(query, toolUseID)).toMatchObject({ behavior: "deny", message: SUBAGENT_ENDED_NOTICE });
  query.result();
  const shown = await view(peer, (item) => item.entries.some(({ role, text, turnId }) =>
    role === "notice" && text === SUBAGENT_ENDED_NOTICE && turnId === done.turn!.id));
  expect(shown.approvals ?? []).toEqual([]);
  expect(shown.entries.some(({ id }) => id === `tool:${toolUseID}`)).toBe(false);
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("malformed subagent IDs and unvalidated callback metadata are not reviewable", () => {
  for (const agentID of [42, "", "bad\nlabel", "bad\n", "a".repeat(129), "agent\u3164"]) {
    const { body } = approvalReview("Bash", bashInput, { agentID });
    expect(body).toMatchObject({ reviewable: false, cause: "unsupported_input" });
    expect(body).not.toHaveProperty("subagent");
  }
  for (const metadata of [
    { defaultToNo: "yes" },
    { serverPolicyAskOnly: "yes" },
    { matchedAskRule: { source: "project", toolName: "Bash", ruleContent: 42 } },
  ]) {
    expect(approvalReview("Bash", bashInput, metadata).body)
      .toMatchObject({ reviewable: false, cause: "unsupported_input" });
  }
  expect(approvalReview("Bash", bashInput, { newMetadata: "unreviewed" }).body)
    .toMatchObject({ reviewable: true, unknownFields: [{ name: "newMetadata", value: '"unreviewed"' }] });
});

// What Claude Code 2.1.356 sends with a command that an ask rule matched.
test.each([false, true])("a card offers Allow when Claude Code marks who may answer the ask: %s", (serverPolicyAskOnly) => {
  expect(approvalReview("Bash", bashInput, {
    decisionReasonType: "rule", serverPolicyAskOnly, displayName: "Bash", description: "Create a file",
    toolUseID: "toolu_1", requestId: "request_1",
  }).body).toMatchObject({ reviewable: true, actions: ["allow_once", "deny"] });
});

// Claude Code 2.1.356 marks every plan this way. On another tool the mark can stand for a warning that only its own
// terminal shows, so that card offers no Allow.
test("a plan that needs the user's answer can be approved, another tool with that mark cannot", () => {
  const metadata = { displayName: "ExitPlanMode", toolUseID: "toolu_1", requestId: "request_1", requiresUserInteraction: true };
  expect(approvalReview("ExitPlanMode", { plan: "Add a line.", planFilePath: "/tmp/plan.md" }, metadata).body)
    .toMatchObject({ reviewable: true, actions: ["allow_once", "deny"] });
  expect(approvalReview("Bash", bashInput, metadata).body).toMatchObject({ reviewable: false, cause: "unsupported_input" });
  expect(approvalReview("Bash", bashInput, { requiresUserInteraction: false, decisionReasonCode: "code", managedRulesOnly: true }).body)
    .toMatchObject({ reviewable: true });
});

test.each([
  ["a relative file path", "Write", { file_path: "relative.txt", content: "body" }, {}],
  ["a whitespace-only command", "Bash", { command: " \t\n " }, {}],
  ["a reason over 512 units", "Bash", bashInput, { decisionReason: "r".repeat(513) }],
  ["a non-boolean replace_all", "Edit", {
    file_path: "/tmp/file", old_string: "before", new_string: "after", replace_all: "true",
  }, {}],
] as const)("approval review refuses %s", (_name, tool, input, metadata) => {
  const { body } = approvalReview(tool, input, metadata);
  expect(body).toMatchObject({ reviewable: false, cause: "unsupported_input" });
  expect(body.reason).toBeUndefined();
});

test("approval review preserves a reason of exactly 512 units", () => {
  const decisionReason = "r".repeat(512);
  expect(approvalReview("Bash", bashInput, { decisionReason }).body)
    .toMatchObject({ reviewable: true, reason: decisionReason });
});

test.each(["file:///tmp/example.txt", "javascript:1"])("WebFetch cannot review the URL %s", (url) => {
  expect(approvalReview("WebFetch", { url, prompt: "Find the title" }, {}).body)
    .toMatchObject({ reviewable: false, cause: "unsupported_input", actions: ["deny"] });
});

test.each([
  ["Hangul filler", "\u3164"], ["variation selector", "\uFE0F"], ["supplementary variation selector", "\u{E0100}"],
  ["combining grapheme joiner", "\u034F"], ["Khmer inherent vowel", "\u17B5"],
  ["line separator", "\u2028"], ["paragraph separator", "\u2029"], ["mark run", "a\u0301\u0302\u0303\u0304"],
  ["ZWJ", "\u200D"],
])("unsafe approval text rejects %s in every reviewed field", (_name, unsafeText) => {
  const value = `before${unsafeText}after`;
  for (const [tool, input, metadata] of [
    ["Bash", { command: value }, {}],
    ["Bash", { ...bashInput, description: value }, {}],
    ["Bash", bashInput, { decisionReason: value }],
    ["Bash", bashInput, { blockedPath: `/tmp/${value}` }],
    ["Bash", bashInput, { agentID: value }],
    ["WebFetch", { url: `https://example.invalid/${value}`, prompt: "" }, {}],
    ["WebFetch", { url: "https://example.invalid/", prompt: value }, {}],
    ["Write", { file_path: `/tmp/${value}`, content: "" }, {}],
    ["Write", { file_path: "/tmp/file", content: value }, {}],
    ["Edit", { file_path: "/tmp/file", old_string: value, new_string: "" }, {}],
    ["Edit", { file_path: "/tmp/file", old_string: "", new_string: value }, {}],
  ] as const) {
    const { body } = approvalReview(tool, input, metadata);
    expect({ tool, field: Object.keys(input).join(","), reviewable: body.reviewable })
      .toMatchObject({ reviewable: false });
  }
});

test("ordinary multilingual source and emoji remain reviewable without normalization", () => {
  const content = '// café, cafe\u0301, 中文, 😀\r\n\tconst answer = "✅";\n';
  const review = approvalReview("Write", { file_path: "/tmp/café.ts", content }, {});
  expect(review.body).toMatchObject({ reviewable: true });
  expect(review.file).toEqual({ content });
});

test("well-formed emoji sequences remain exact in reviewed Write and Edit bodies", () => {
  const content = "⚠️ ✔️ ❤️ 👨‍👩‍👧 👍🏽 1️⃣ #️⃣ *️⃣ 🇬🇧 🏳️‍🌈";
  const write = approvalReview("Write", { file_path: "/tmp/file", content }, {});
  expect(write.body).toMatchObject({ reviewable: true, summary: { content: { excerpt: content } } });
  expect(write.file).toEqual({ content });
  const edit = approvalReview("Edit", { file_path: "/tmp/file", old_string: content, new_string: "Updated " + content }, {});
  expect(edit.body).toMatchObject({ reviewable: true });
  expect(edit.file).toEqual({ oldText: content, newText: "Updated " + content });
});

test.each([
  ["a digit in an identifier", "const user1 = 1; const user1\uFE0F = 2;"],
  ["a letter", "a\uFE0F"],
  ["a bare hash", "#\uFE0F"],
  ["a bare asterisk", "*\uFE0F"],
  ["a regional indicator", "🇬\uFE0F"],
  ["a skin-tone modifier", "🏽\uFE0F"],
])("file body review refuses an emoji selector after %s", (_name, text) => {
  const file_path = "/tmp/file.ts";
  const unsupported = { body: { reviewable: false, cause: "unsupported_input" } };
  expect(approvalReview("Write", { file_path, content: text }, {})).toMatchObject(unsupported);
  expect(approvalReview("Edit", { file_path, old_string: text, new_string: "safe" }, {})).toMatchObject(unsupported);
  expect(approvalReview("Edit", { file_path, old_string: "safe", new_string: text }, {})).toMatchObject(unsupported);
});

test.each([
  ["England", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"],
  ["Scotland", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"],
  ["Wales", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}"],
])("file body review preserves the %s subdivision flag", (_name, content) => {
  expect(approvalReview("Write", { file_path: "/tmp/file", content }, {}))
    .toMatchObject({ body: { reviewable: true }, file: { content } });
});

const unknownFlag = "\u{1F3F4}\u{E0061}\u{E0062}\u{E0063}\u{E007F}";
test.each([
  ["with unexpected tags", unknownFlag],
  ["with unexpected tags repeated ten times", unknownFlag.repeat(10)],
  ["with seven tags", "\u{1F3F4}\u{E0061}" + "\u{E0062}".repeat(6) + "\u{E007F}"],
])("file body review refuses a black flag %s", (_name, content) => {
  expect(approvalReview("Write", { file_path: "/tmp/file", content }, {}))
    .toMatchObject({ body: { reviewable: false, cause: "unsupported_input" } });
});

const unsafeFileSamples = {
  bidi: "rm -rf /tmp/x\u202E", zwsp: "a\u200Bb", shy: "a\u00ADb", bareCR: "ok\rbad", nul: "a\u0000b",
  hangul: "/a/\u3164b", fillerFlood: "\u3164".repeat(5000), ls: "a\u2028b", ps: "a\u2029b", cgj: "a\u034Fb",
  vs1: "a\uFE00b", vs16NoBase: "a\uFE0Fb", vs16AfterSpace: " \uFE0F", vsSup: "a\u{E0100}b", marks: "e\u0301\u0301\u0301\u0301",
  khmer: "a\u17B5b", bom: "\uFEFFx", zwjBetweenLetters: "a\u200Db", zwjLeading: "\u200D👨", zwjTrailing: "👨\u200D",
  zwjHidesAscii: "👨\u200Dx", tagSmuggle: "hi\u{E0072}\u{E006D}", flagTagNoTerm: "🏴\u{E0067}\u{E0062}",
  doubleVS: "❤️\uFE0F", zwjChainVS: "👨\u200D\uFE0F",
};

test.each(Object.entries(unsafeFileSamples))("file body review still refuses %s", (_name, content) => {
  expect(approvalReview("Write", { file_path: "/tmp/file", content }, {}).body)
    .toMatchObject({ reviewable: false, cause: "unsupported_input" });
});

test.each([
  ["well-formed emoji with U+FE0F", "⚠️"], ["emoji joined by ZWJ", "👨‍👩‍👧"], ["private use", "\uE000"],
  ["supplementary private use", "\u{F0000}"], ["unassigned code point", "\u0378"],
])("approval fields outside the file body refuse %s", (_name, text) => {
  for (const [tool, input, metadata] of [
    ["Bash", { command: text }, {}],
    ["Bash", { ...bashInput, description: text }, {}],
    ["Bash", bashInput, { decisionReason: text }],
    ["Bash", bashInput, { blockedPath: "/tmp/" + text }],
    ["Bash", bashInput, { agentID: "agent" + text }],
    ["WebFetch", { url: "https://example.invalid/" + text }, {}],
    ["WebFetch", { url: "https://example.invalid/", prompt: text }, {}],
    ["Write", { file_path: "/tmp/" + text, content: "" }, {}],
  ] as const) {
    const { body } = approvalReview(tool, input, metadata);
    expect({ tool, input, metadata, reviewable: body.reviewable }).toMatchObject({ reviewable: false });
    expect(body.reason).toBeUndefined();
    expect(body.blockedPath).toBeUndefined();
    expect(body.subagent).toBeUndefined();
    expect(body.reviewable === false && body.excerpt?.includes(text)).toBeFalsy();
  }
  expect(approvalReview("mcp_" + text, {}, {}).body.tool).toBe("Tool");
});

test("private-use and unassigned code points remain exact in file bodies", () => {
  const content = "\uE000\u{F0000}\u0378";
  const review = approvalReview("Write", { file_path: "/tmp/file", content }, {});
  expect(review.body).toMatchObject({ reviewable: true });
  expect(review.file).toEqual({ content });
});

test("approval file bodies have independent combined UTF-16 unit and UTF-8 byte caps", () => {
  const write = (content: string) => approvalReview("Write", { file_path: "/tmp/file", content }, {});
  expect(write("Ā".repeat(128 * 1024)).body).toMatchObject({ reviewable: true });
  expect(write("a".repeat(128 * 1024 + 1))).toMatchObject({ body: { reviewable: false, cause: "too_large" } });
  expect(write("字".repeat(88 * 1024))).toMatchObject({ body: { reviewable: false, cause: "too_large" } });
  const edit = approvalReview("Edit", {
    file_path: "/tmp/file", old_string: "a".repeat(64 * 1024), new_string: "b".repeat(64 * 1024 + 1),
  }, {});
  expect(edit.body).toMatchObject({ reviewable: false, cause: "too_large" });
  expect(edit.file).toBeUndefined();
});

test("bare CR is unsafe, but CRLF is reviewed unchanged", () => {
  const review = (command: string) => approvalReview("Bash", { command }, {}).body;
  expect(review("first\rsecond")).toMatchObject({ reviewable: false, cause: "unsafe_characters" });
  expect(review("first\r\nsecond")).toMatchObject({ reviewable: true, summary: { command: "first\r\nsecond" } });
});

test("a tool callback before the SDK takes the prompt cannot hold an approval", async () => {
  const chat = await beginSend(true);
  const query = await nextQuery();
  const callback = approveTool(query);
  const nextTick = new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting")));
  expect(await Promise.race([callback.answer, nextTick])).toMatchObject({ behavior: "deny" });
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  expect<string | undefined>((await query.nextPrompt())?.uuid).toBe(chat.send.commandId);
});

test("ordinary tool rows have the same previews with and without approval opt-in", async () => {
  const ordinary = await running();
  const optedIn = await running({ index: 1, approvals: true });
  const fixtures = [
    ["Read", { file_path: "/tmp/notes.txt", offset: 3 }, "/tmp/notes.txt"],
    ["Grep", { pattern: "heading", glob: "*.md" }, "pattern: heading · glob: *.md"],
    ["mcp__fixture__search", { query: "notes", limit: 5 }, "query: notes · limit: 5"],
  ] as const;
  const blocks = fixtures.map(([name, input], index) => ({ type: "tool_use", id: `tool_ordinary_${index}`, name, input }));
  const toolRows = async ({ peer, query }: typeof ordinary) => {
    query.final("ordinary-tools", ...blocks);
    const shown = await view(peer, (item) => item.entries.some(({ id }) => id === "tool:tool_ordinary_2"));
    return blocks.map(({ id }) => {
      const row = shown.entries.find((entry) => entry.id === `tool:${id}`);
      return { text: row?.text, name: row?.tool?.name, summary: row?.tool?.inputSummary };
    });
  };
  const baseline = await toolRows(ordinary);
  expect(baseline).toEqual(fixtures.map(([name, input, summary]) => ({
    name, text: JSON.stringify(name === "Read" ? { offset: input.offset } : input), summary,
  })));
  expect(await toolRows(optedIn)).toEqual(baseline);
});

test.each([["without opt-in", undefined], ["with opt-in", true]] as const)(
  "reviewable tool previews %s before an approval callback", async (_mode, approvals) => {
    const { peer, query } = await running({ approvals });
    const fixtures = [
      ["Bash", { command: "echo marker", description: "Print a marker" }, "echo marker"],
      ["WebFetch", { url: "https://example.test/", prompt: "Find a marker" }, "https://example.test/",
        "url: https://example.test/ · prompt: Find a marker"],
      ["Edit", { file_path: "/tmp/edit", old_string: "old marker", new_string: "new marker" }, "/tmp/edit"],
      ["Write", { file_path: "/tmp/write", content: "raw-body-marker" }, "/tmp/write"],
    ] as const;
    query.final("reviewable-tools", ...fixtures.map(([name, input]) => ({ type: "tool_use", id: `tool_review_${name}`, name, input })));
    const shown = await view(peer, (item) => item.entries.some(({ id }) => id === "tool:tool_review_Write"));
    for (const [name, input, summary, ordinarySummary = summary] of fixtures) {
      const row = shown.entries.find(({ id }) => id === `tool:tool_review_${name}`);
      expect(row).toMatchObject({
        text: approvals ? "" : JSON.stringify(input),
        tool: { name, inputSummary: approvals ? summary : ordinarySummary },
      });
      expect(row?.approval).toBeUndefined();
    }
  },
);

test.each(["mcp__fixture__search", "constructor", "toString"])("%s becomes summary-only on a non-reviewable approval", async (name) => {
  const chat = await running({ approvals: true });
  const { peer, query } = chat;
  const block = { type: "tool_use", id: "tool_custom_approval", name, input: { query: "notes", limit: 5 } };
  const entryId = `tool:${block.id}`;
  query.final("ordinary-tool", block);
  const ordinary = await view(peer, (item) => item.entries.some(({ id }) => id === entryId));
  expect(ordinary.entries.find(({ id }) => id === entryId)?.text).toBe(JSON.stringify(block.input));

  const callback = query.options.canUseTool!(block.name, block.input, {
    signal: new AbortController().signal, toolUseID: block.id, requestId: crypto.randomUUID(),
  });
  const { frame, request } = await approvalPending(peer);
  expect(request).toMatchObject({ entryId, reviewable: false, cause: "unsupported_input" });
  expect(frame.entries.find(({ id }) => id === entryId))
    .toMatchObject({ text: "", approval: { state: "pending" } });

  query.final("repeated-tool", block, { type: "text", text: "Tool frame received again" });
  const repeated = await view(peer, (item) => item.entries.some(({ text }) => text === "Tool frame received again"));
  const row = repeated.entries.find(({ id }) => id === entryId);
  expect(row).toMatchObject({ text: "", approval: { state: "pending" }, tool: { name: block.name } });
  expect(row?.tool?.inputSummary).toBeUndefined();
  expect(await peer.command(decide(chat, repeated, request, "deny"))).toMatchObject({ status: "applied" });
  expect(await callback).toMatchObject({ behavior: "deny" });
});

test.each([["bidi override", "\u202E"], ["zero-width space", "\u200B"], ["Hangul filler", "\u3164"]])(
  "a tool name with %s uses the safe approval label when approval is requested", async (_name, character) => {
    const { peer, query } = await running({ approvals: true });
    const tool = "mcp_unsafe" + character;
    const toolUseID = "tool_unsafe_name";
    const entryId = "tool:" + toolUseID;
    query.final("unsafe-name", { type: "tool_use", id: toolUseID, name: tool, input: {} });
    const shown = await view(peer, (frame) => frame.entries.some(({ id }) => id === entryId));
    expect(shown.entries.find(({ id }) => id === entryId)?.tool?.name).toBe("mcp_unsafe");
    const abort = new AbortController();
    const callback = query.options.canUseTool!(tool, {}, {
      signal: abort.signal, toolUseID, requestId: crypto.randomUUID(),
    });
    const { frame, request } = await approvalPending(peer);
    expect(request).toMatchObject({ tool: "Tool", reviewable: false, cause: "unsupported_input" });
    expect(frame.entries.find(({ id }) => id === entryId))
      .toMatchObject({ tool: { name: "Tool" }, approval: { tool: "Tool" } });
    expect(JSON.stringify(frame)).not.toContain(character);
    abort.abort();
    expect(await callback).toMatchObject({ behavior: "deny" });
  },
);

test.each([["without opt-in", undefined], ["with opt-in", true]] as const)(
  "tool labels %s keep visible characters and fall back when empty", async (_mode, approvals) => {
    const { peer, query } = await running({ approvals });
    query.final("tool-labels",
      { type: "tool_use", id: "tool_visible_name", name: "mcp_\u202E\u200B\u3164search", input: {} },
      { type: "tool_use", id: "tool_empty_name", name: "\u202E\u200B\u3164", input: {} },
      { type: "tool_use", id: "tool_bom_name", name: "\uFEFF", input: {} },
      { type: "text", text: "Tool labels received" },
    );
    const shown = await view(peer, (frame) => frame.entries.some(({ text }) => text === "Tool labels received"));
    expect(shown.entries.find(({ id }) => id === "tool:tool_visible_name")?.tool?.name).toBe("mcp_search");
    expect(shown.entries.find(({ id }) => id === "tool:tool_empty_name")?.tool?.name).toBe("Tool");
    expect(shown.entries.find(({ id }) => id === "tool:tool_bom_name")?.tool?.name).toBe("Tool");
  },
);

async function pendingWriteDetail() {
  const chat = await running({ approvals: true });
  approveTool(chat.query, "Write", { file_path: "/tmp/detail.txt", content: "detail body" });
  const { frame, request } = await approvalPending(chat.peer);
  return { ...chat, frame, request, detail: { type: "chat.approval.detail" as const, watchId: frame.watchId,
    generation: frame.generation, requestId: request.id, revision: request.revision, field: "content" as const, offset: 0 } };
}

function detailResponse(peer: WireClient) {
  return peer.find((frame): frame is Extract<ServerMessage, { type: "error" | "chat.page" }> =>
    !(frame instanceof Uint8Array) && (frame.type === "error" || frame.type === "chat.page"));
}

test.each(["decision", "detail read"] as const)("an approval %s rechecks a workspace that moved during verification", async (operation) => {
  const chat = await pendingWriteDetail();
  const movedRoot = await mkdtemp(join(dir, "moved-workspace-"));
  const store = new StateStore(dir);
  try {
    const agent = store.get("agent", chat.target.agentId)!;
    const worktree = store.get("worktree", agent.worktreeId)!;
    onWorkspaceCheck = () => {
      onWorkspaceCheck = undefined;
      // Change the live worktree record after the old root has been selected.
      // Keep the old directory canonical so only the recheck can catch the move.
      queueMicrotask(() => store.write(() => {
        store.put({ entity: "worktree", value: { ...worktree, root: movedRoot } });
      }));
    };
    if (operation === "decision") {
      expect(await chat.peer.command(decide(chat, chat.frame, chat.request, "allow_once")))
        .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    } else {
      chat.peer.send(chat.detail);
      expect(await detailResponse(chat.peer)).toMatchObject({ type: "error", code: "UNAVAILABLE" });
    }
    expect(store.get("worktree", agent.worktreeId)?.root).toBe(movedRoot);
  } finally {
    onWorkspaceCheck = undefined;
    store.close();
  }
});

test("a peer can have only one approval detail read in flight", async () => {
  const { peer, detail } = await pendingWriteDetail();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = CommandService.prototype.chatApprovalDetail;
  const read = spyOn(CommandService.prototype, "chatApprovalDetail").mockImplementationOnce(async function (
    this: CommandService, target,
  ) {
    entered.resolve();
    await release.promise;
    return original.call(this, target);
  });
  try {
    peer.send(detail);
    await entered.promise;
    peer.send({ ...detail, offset: 1 });
    expect(await detailResponse(peer)).toMatchObject({ type: "error", code: "CAPACITY" });
    release.resolve();
    expect(await peer.take("chat.page")).toMatchObject({ approvalDetail: { state: "ready", offset: 0 } });
  } finally {
    release.resolve();
    read.mockRestore();
  }
});

test("an approval detail read must name the peer's current watch", async () => {
  const { peer, detail } = await pendingWriteDetail();
  peer.send({ ...detail, watchId: crypto.randomUUID() });
  expect(await detailResponse(peer)).toMatchObject({ type: "error", code: "NOT_READY" });
  peer.send(detail);
  expect(await peer.take("chat.page")).toMatchObject({ approvalDetail: { state: "ready", text: "detail body" } });
});

test("approvals and questions share arrival order, and Deny leaves siblings pending", async () => {
  const chat = await running({ approvals: true });
  const first = approveTool(chat.query);
  ask(chat.query, [color]);
  const last = approveTool(chat.query, "WebFetch", { url: "https://example.com/path", prompt: "Read the heading" });
  const mixed = await view(chat.peer, (frame) => frame.approvals?.length === 2 && frame.requests?.length === 1);
  const [oldest, newest] = mixed.approvals!;
  const question = mixed.requests![0]!;
  expect(mixed.activeRequestId).toBe(oldest!.id);
  expect(await chat.peer.command(decide(chat, mixed, oldest!, "deny"))).toMatchObject({ status: "applied" });
  expect(await first.answer).toEqual({ behavior: "deny", message: "The user declined this tool call.", toolUseID: first.toolUseID });
  expect(await view(chat.peer, (frame) => frame.activeRequestId === question.id))
    .toMatchObject({ status: { value: "waiting_question" } });
  expect(await chat.peer.command(answer(chat.target, mixed.generation, chat.welcome.serverLaunchId, question.id, { kind: "decline" })))
    .toMatchObject({ status: "applied" });
  const waiting = await view(chat.peer, (frame) => frame.activeRequestId === newest!.id);
  expect(waiting.status.value).toBe("waiting_approval");
  expect(await chat.peer.command(decide(chat, waiting, newest!, "deny"))).toMatchObject({ status: "applied" });
  expect(await last.answer).toMatchObject({ behavior: "deny" });
});

test("a long write pages exact live content within the frame budget, then can be approved", async () => {
  const chat = await running({ approvals: true });
  const input = { file_path: join(root, "large.txt"), content: "字".repeat(8191) + "😀" + "foo\n".repeat(12_000) };
  const callback = approveTool(chat.query, "Write", input);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: {
    kind: "file_write", path: input.file_path, content: { bytes: Buffer.byteLength(input.content), units: input.content.length },
  } });
  expect(JSON.stringify(frame)).not.toContain(input.content);
  const other = await connect();
  const opened = await other.peer.command(command("session.open", { projectRoot: root, profile: other.welcome.chatProfiles![0]!.id }));
  const foreign = await watch(other.peer, { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! });
  const detail = { type: "chat.approval.detail" as const, watchId: frame.watchId, generation: frame.generation,
    requestId: request.id, revision: request.revision, field: "content" as const, offset: 0 };
  other.peer.send({ ...detail, watchId: foreign.watchId });
  expect((await other.peer.take("chat.page")).approvalDetail).toMatchObject({ state: "unavailable", code: "STALE_REQUEST" });
  chat.peer.send({ ...detail, offset: 8192 });
  expect((await chat.peer.take("chat.page")).approvalDetail).toMatchObject({ state: "unavailable", code: "INVALID_COMMAND" });
  chat.peer.send({ ...detail, revision: request.revision + 1 });
  expect((await chat.peer.take("chat.page")).approvalDetail).toMatchObject({ state: "unavailable", code: "STALE_REQUEST" });
  let reconstructed = "";
  let offset: number | undefined = 0;
  let pages = 0;
  while (offset !== undefined) {
    chat.peer.send({ ...detail, offset });
    const frame = await chat.peer.take("chat.page");
    const page = frame.approvalDetail;
    expect(page?.state).toBe("ready");
    if (page?.state !== "ready") throw new Error("Approval page was unavailable");
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(26 * 1024);
    expect(page.text.isWellFormed()).toBe(true);
    reconstructed += page.text;
    offset = page.nextOffset;
    pages++;
  }
  expect(pages).toBeGreaterThan(2);
  expect(reconstructed).toBe(input.content);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: input, toolUseID: callback.toolUseID });
  chat.peer.send(detail);
  expect((await chat.peer.take("chat.page")).approvalDetail).toMatchObject({ state: "unavailable", code: "STALE_REQUEST" });
});

test.each([
  ["Write", { file_path: "/tmp/file", content: "é".repeat(128 * 1024 + 1) }, "too_large"],
  ["Edit", { file_path: "/tmp/file", old_string: "a".repeat(140 * 1024), new_string: "b".repeat(140 * 1024) }, "too_large"],
  ["Write", { file_path: "/tmp/file", content: "start\u202eend" }, "unsupported_input"],
  ["WebFetch", { url: "https://example.test/", prompt: "x".repeat(4097) }, "too_large"],
  ["Bash", { command: "echo harmless", extra: "unreviewed\u202e" }, "unsupported_input"],
] as const)("%s offers denial for input that cannot be reviewed", async (tool, input, cause) => {
  const chat = await running({ approvals: true });
  const callback = approveTool(chat.query, tool, input);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: false, cause, actions: ["deny"] });
  if (cause === "too_large") {
    await view(chat.peer, (item) => item.entries.some(({ role, text }) =>
      role === "notice" && text === "This tool request is too large to approve here."));
  }
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  const reason = cause === "too_large" ? "The request is too long to review." : "The tool or its input could not be reviewed.";
  expect(await callback.answer).toEqual({ behavior: "deny", message: `The user declined this tool call. ${reason}`, toolUseID: callback.toolUseID });
});

test.each([
  ["4,097 characters", "#".padEnd(4097, "a")],
  ["6,011 characters", "#".padEnd(6011, "b")],
  ["4,000 quotes", "# " + '"'.repeat(4000)],
  ["4,000 CJK characters", "# " + "字".repeat(4000)],
  ["a hook-added line", "# checked by the pre-execution hook\n" + "#".padEnd(4086, "c")],
  ["the file size limit in ASCII", "#".padEnd(CHAT_APPROVAL_FILE_BYTES, "d")],
  ["the file size limit with a surrogate across a page boundary", "#".padEnd(8191, "e") + "😀" +
    "f".repeat(CHAT_APPROVAL_FILE_BYTES - 8195)],
] as const)("a long command with %s is paged and applies the reviewed input", async (_label, commandText) => {
  const chat = await running({ approvals: true });
  const input = { command: commandText, description: "Sample command" };
  const callback = approveTool(chat.query, "Bash", input);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: { kind: "command", command: {
    units: commandText.length, bytes: Buffer.byteLength(commandText), excerpt: commandText.slice(0, 400),
  } } });
  input.command = "echo changed";
  expect(await readCommandPages(chat.peer, frame, request)).toBe(commandText);
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: { ...input, command: commandText }, toolUseID: callback.toolUseID });
});

async function readCommandPages(peer: WireClient, frame: View, request: NonNullable<View["approvals"]>[number]) {
  let text = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    peer.send({ type: "chat.approval.detail", watchId: frame.watchId, generation: frame.generation,
      requestId: request.id, revision: request.revision, field: "command", offset });
    const { approvalDetail } = await peer.take("chat.page");
    if (approvalDetail?.state !== "ready") throw new Error("Command page was unavailable");
    text += approvalDetail.text;
    offset = approvalDetail.nextOffset;
  }
  return text;
}

test.each([
  ["multibyte text over the byte limit", "字".repeat(Math.floor(CHAT_APPROVAL_FILE_BYTES / 3) + 1), "too_large", "The request is too long to review."],
  ["a hidden character at the end", "#".padEnd(6010, "d") + "\u202e", "unsafe_characters", "The request contains characters that cannot be shown."],
  ["a joiner at the end", "#".padEnd(6010, "d") + "👨‍👩‍👧", "unsafe_characters", "The request contains characters that cannot be shown."],
] as const)("a long command with %s is denied with a reason and the turn continues", async (_label, text, cause, reason) => {
  const chat = await running({ approvals: true });
  const callback = approveTool(chat.query, "Bash", { command: text });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: false, cause, actions: ["deny"] });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "deny", toolUseID: callback.toolUseID,
    message: `The user declined this tool call. ${reason} ` +
      "Use smaller steps or write the text to a file with your file tool." });
  expect(chat.query.closed).toBe(false);
  chat.query.final("after-denial", { type: "text", text: "Continuing in smaller steps" });
  await view(chat.peer, ({ entries }) => entries.some(({ text }) => text === "Continuing in smaller steps"));
});

test.each([8191, 8192, 17_000])("a hidden character at offset %i blocks approval of the full command", async (offset) => {
  const chat = await running({ approvals: true });
  const length = 17_001;
  const commandText = "#".padEnd(offset, "x") + "\u202e" + "x".repeat(length - offset - 1);
  const callback = approveTool(chat.query, "Bash", { command: commandText });
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: false, cause: "unsafe_characters", actions: ["deny"] });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "deny" });
});

test("two long pending commands serve their own full text", async () => {
  const chat = await running({ approvals: true });
  const first = { command: "#".padEnd(9500, "x") };
  const second = { command: "#".padEnd(11000, "y") };
  const asks = [approveTool(chat.query, "Bash", first), approveTool(chat.query, "Bash", second)];
  const { frame } = await approvalPending(chat.peer, 2);
  expect(frame.approvals).toHaveLength(2);
  for (const [i, input] of [first, second].entries()) {
    const request = frame.approvals!.find(({ entryId }) => entryId === `tool:${asks[i]!.toolUseID}`)!;
    expect(request.reviewable).toBe(true);
    expect(await readCommandPages(chat.peer, frame, request)).toBe(input.command);
    expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
    expect(await asks[i]!.answer).toMatchObject({ behavior: "allow", updatedInput: input });
  }
});

test("a native tool approval can be accepted from the page without a send hint", async () => {
  const chat = await running();
  const callback = approveTool(chat.query);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, actions: ["allow_once", "deny"] });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toMatchObject({ behavior: "allow", toolUseID: callback.toolUseID });
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("a pending approval suspends boot, remains in Needs you through generic signals, and resumes idle timing", async () => {
  const chat = await beginSend(true);
  const query = await nextQuery();
  const prompt = (await query.nextPrompt())!;
  const callback = approveTool(query);
  const { frame, request } = await approvalPending(chat.peer);
  clock.advance(600_001);
  expect(query.closed).toBe(false);
  query.init();
  query.echo(prompt);
  expect(await settle(chat.peer, chat.send.commandId)).toMatchObject({ status: "applied" });
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  clock.advance(600_001);
  expect(query.closed).toBe(false);
  expect((await roster()).find((row) => row.entity === "agent" && row.value.id === chat.target.agentId)?.value)
    .toMatchObject({ status: { value: "waiting_approval" } });
  expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  await callback.answer;
  clock.advance(599_999);
  expect(query.closed).toBe(false);
  clock.advance(1);
  const done = await view(chat.peer, (item) => item.turn?.outcome === "failed");
  expect(done.entries.at(-1)?.text).toContain("ten minutes");
});

test("a pending approval cancels the warm delivery deadline and does not rearm it after denial", async () => {
  const chat = await running({ approvals: true });
  const { peer, query, target, ready, send, welcome } = chat;
  query.emit({ type: "command_lifecycle", command_uuid: send.commandId, state: "started" });
  query.result();
  await view(peer, (item) => item.turn?.outcome === "completed");
  const next = { ...command("chat.send", { effort: "default", ...target, generation: ready.generation, text: "Ask again", approvals: true }),
    serverLaunchId: welcome.serverLaunchId };
  expect(await peer.command(next)).toMatchObject({ status: "accepted" });
  expect<string | undefined>((await query.nextPrompt())?.uuid).toBe(next.commandId);
  const callback = approveTool(query);
  const { frame, request } = await approvalPending(peer);
  clock.advance(15_001);
  expect(query.closed).toBe(false);
  expect(await peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
  await callback.answer;
  query.init();
  await view(peer, (item) => item.revision > frame.revision && !item.approvals);
  clock.advance(15_001);
  expect(query.closed).toBe(false);
});

test.each(["stop", "abort", "failure", "exit"] as const)("%s ends a pending approval", async (event) => {
  const chat = await running({ approvals: true });
  const { query, peer, target, welcome } = chat;
  const callback = approveTool(query);
  const { frame, request } = await approvalPending(peer);
  let finish: ReturnType<WireClient["command"]> | undefined;
  if (event === "abort") callback.abort.abort();
  if (event === "failure") query.result(true);
  if (event === "exit") query.exit();
  if (event === "stop") {
    const args = { ...target, generation: frame.generation, turnId: frame.turn!.id };
    finish = peer.command({
      ...command("chat.interrupt", args),
      serverLaunchId: welcome.serverLaunchId,
    });
  }
  expect(await callback.answer).toMatchObject({ behavior: "deny", interrupt: true, toolUseID: callback.toolUseID });
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  expect(db.query("SELECT outcome FROM protocol_tool_approvals WHERE tool_use_id = ?").get(callback.toolUseID))
    .toEqual({ outcome: "cancelled" });
  if (finish) {
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    expect(await finish).toMatchObject({ status: "applied" });
  }
  const done = await view(peer, (item) => item.entries.some(({ approval }) => approval?.state === "cancelled"));
  expect(done.approvals).toBeUndefined();
  expect(await peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
});

test("approval outcomes hydrate from the provider transcript and only markers survive restart", async () => {
  const chat = await running({ approvals: true });
  const { peer, target, query, prompt } = chat;
  const allowedInput = { file_path: join(root, "secret.txt"), content: "body known only to the provider" };
  const allowed = approveTool(query, "Write", allowedInput);
  const denied = approveTool(query);
  const pending = approveTool(query, "Edit", { file_path: join(root, "pending.txt"), old_string: "a", new_string: "b" });
  const { frame } = await approvalPending(peer, 3);
  expect(await peer.command(decide(chat, frame, frame.approvals![0]!, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await peer.command(decide(chat, frame, frame.approvals![1]!, "deny"))).toMatchObject({ status: "applied" });
  expect(await allowed.answer).toMatchObject({ behavior: "allow" });
  expect(await denied.answer).toMatchObject({ behavior: "deny" });
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null });
  fake.save(nativeId, root, [
    saved("user", { role: "user", content: "Ask me" }, String(prompt.uuid)),
    saved("assistant", { id: "msg_history", content: [
      { type: "tool_use", id: allowed.toolUseID, name: "Write", input: allowedInput },
      { type: "tool_use", id: denied.toolUseID, name: "Bash", input: bashInput },
      { type: "tool_use", id: pending.toolUseID, name: "Edit", input: { file_path: "/tmp/pending.txt" } },
      { type: "tool_use", id: "toolu_settings", name: "Bash", input: { command: "echo settings" } },
    ] }),
    saved("user", { role: "user", content: [
      { type: "tool_result", tool_use_id: allowed.toolUseID, is_error: true, content: "Execution failed" },
      { type: "tool_result", tool_use_id: denied.toolUseID, is_error: true, content: "Denied" },
    ] }),
  ]);
  peer.socket.close();
  peers.delete(peer);
  await launch.stop();
  expect(await pending.answer).toMatchObject({ behavior: "deny" });
  await start();
  expect((await roster()).some(({ entity }) => entity === "request")).toBe(false);
  const reader = await connect();
  const history = await watch(reader.peer, target);
  expect(history.status.value).toBe("ready");
  expect(history.approvals).toBeUndefined();
  expect(history.entries.find(({ id }) => id === `tool:${allowed.toolUseID}`)).toMatchObject({
    text: "", approval: { state: "allowed", summary: allowedInput.file_path }, tool: { status: "failed" },
  });
  expect(history.entries.find(({ id }) => id === `tool:${denied.toolUseID}`)?.approval?.state).toBe("denied");
  expect(history.entries.find(({ id }) => id === `tool:${pending.toolUseID}`)?.approval?.state).toBe("cancelled");
  expect(history.entries.find(({ id }) => id === "tool:toolu_settings")?.approval).toBeUndefined();
  expect(JSON.stringify(history)).not.toContain(allowedInput.content);
});

test("the fake provider applies project settings before considering the approval callback", async () => {
  const config = join(root, ".claude");
  await mkdir(config);
  const configPath = join(config, "settings.json");
  await Bun.write(configPath, JSON.stringify({ permissions: { allow: ["Bash(echo allowed)"], deny: ["Bash(echo denied)"] } }));
  const { peer, query } = await running({ approvals: true });
  expect(query.options.permissionMode).toBe("default");
  expect(query.options.settingSources).toEqual(["user", "project", "local"]);
  // The fake boundary models the CLI's rule evaluation. Lanehouse should only see the remaining ask.
  const { permissions } = await Bun.file(configPath).json();
  for (const [toolUseId, value] of [["toolu_allow", "echo allowed"], ["toolu_deny", "echo denied"]]) {
    const rule = `Bash(${value})`;
    const isError = permissions.deny.includes(rule);
    expect(isError || permissions.allow.includes(rule)).toBe(true);
    query.final(`msg_${toolUseId}`, { type: "tool_use", id: toolUseId, name: "Bash", input: { command: value } });
    query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError }] } });
  }
  const frame = await view(peer, (item) => item.entries.some(({ id, tool }) => id === "tool:toolu_deny" && tool?.status === "failed"));
  expect(frame.approvals).toBeUndefined();
  expect(frame.entries.find(({ id }) => id === "tool:toolu_allow")?.tool?.status).toBe("succeeded");
  expect(frame.entries.every(({ approval }) => approval === undefined)).toBe(true);
});

test("an edit exposes both complete paged fields and applies only the reviewed input", async () => {
  const chat = await running({ approvals: true });
  const original = { file_path: join(root, "edit.txt"), old_string: "old".repeat(3000), new_string: "new".repeat(3000), replace_all: true };
  const input = { ...original };
  const callback = approveTool(chat.query, "Edit", input);
  const { frame, request } = await approvalPending(chat.peer);
  expect(request).toMatchObject({ reviewable: true, summary: {
    kind: "file_edit", path: original.file_path, replaceAll: true,
    oldText: { units: original.old_string.length }, newText: { units: original.new_string.length },
  } });
  input.new_string = "Changed after the tool requested permission";
  for (const [field, expected] of [["oldText", original.old_string], ["newText", original.new_string]] as const) {
    let reconstructed = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      chat.peer.send({ type: "chat.approval.detail", watchId: frame.watchId, generation: frame.generation,
        requestId: request.id, revision: request.revision, field, offset });
      const { approvalDetail } = await chat.peer.take("chat.page");
      if (approvalDetail?.state !== "ready") throw new Error("Approval page was unavailable");
      reconstructed += approvalDetail.text;
      offset = approvalDetail.nextOffset;
    }
    expect(reconstructed).toBe(expected);
  }
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await callback.answer).toEqual({ behavior: "allow", updatedInput: original, toolUseID: callback.toolUseID });
});

test("the shared four-request capacity refuses another approval without disturbing current requests", async () => {
  const chat = await running({ approvals: true });
  ask(chat.query, [color]);
  for (let i = 0; i < 3; i++) approveTool(chat.query);
  const { frame } = await approvalPending(chat.peer, 3);
  expect(frame.requests).toHaveLength(1);
  const refused = approveTool(chat.query);
  expect(await refused.answer).toMatchObject({ behavior: "deny", message: "Tool declined because the approval queue is full." });
  const latest = await view(chat.peer, (item) => item.entries.some(({ role, text }) =>
    role === "notice" && text === "Tool declined because the approval queue is full."));
  expect(latest.activeRequestId).toBe(frame.requests![0]!.id);
  expect(latest.approvals).toHaveLength(3);
  expect(latest.requests).toHaveLength(1);
});

test("a repeated native tool callback cannot take a second approval", async () => {
  const chat = await running({ approvals: true });
  const first = approveTool(chat.query);
  const { frame, request } = await approvalPending(chat.peer);
  const duplicate = chat.query.options.canUseTool!("Bash", bashInput, {
    signal: new AbortController().signal, toolUseID: first.toolUseID, requestId: crypto.randomUUID(),
  });
  expect(await duplicate).toMatchObject({ behavior: "deny", message: "Tool declined because this approval was already requested." });
  expect(await chat.peer.command(decide(chat, frame, request, "allow_once"))).toMatchObject({ status: "applied" });
  expect(await first.answer).toMatchObject({ behavior: "allow" });
});

test("a non-string approval tool ID is declined before registration", async () => {
  const { query } = await running({ approvals: true });
  const register = spyOn(ConversationState.prototype, "registerApproval");
  try {
    const response = await query.options.canUseTool!("Bash", bashInput, {
      signal: new AbortController().signal, toolUseID: undefined as unknown as string, requestId: crypto.randomUUID(),
    });
    expect(register).not.toHaveBeenCalled();
    expect(response).toMatchObject({ behavior: "deny", message: "Tool declined because its approval ID is invalid." });
  } finally {
    register.mockRestore();
  }
});

test("an opted-in request whose approval marker cannot be written gets a refusal notice", async () => {
  const { peer, query } = await running({ approvals: true });
  const register = spyOn(ConversationState.prototype, "registerApproval").mockImplementationOnce(() => {
    throw new Error("Approval write failed");
  });
  try {
    const { answer } = approveTool(query);
    const notice = "Tool declined because its approval could not be recorded.";
    expect(await answer).toMatchObject({ behavior: "deny", message: notice });
    const shown = await view(peer, (item) => item.entries.some(({ role, text }) => role === "notice" && text === notice));
    expect(shown.approvals).toBeUndefined();
  } finally {
    register.mockRestore();
  }
});

test("a decision write failure returns UNAVAILABLE and the pending approval can still be decided", async () => {
  const chat = await running({ approvals: true });
  const callback = approveTool(chat.query);
  const { frame, request } = await approvalPending(chat.peer);
  const settleMarker = spyOn(ConversationState.prototype, "settleApproval").mockImplementationOnce(() => {
    throw new Error("Decision write failed");
  });
  try {
    expect(await chat.peer.command(decide(chat, frame, request, "allow_once")))
      .toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(await chat.peer.command(decide(chat, frame, request, "deny"))).toMatchObject({ status: "applied" });
    expect(await callback.answer).toMatchObject({ behavior: "deny" });
  } finally {
    settleMarker.mockRestore();
  }
});

test("ExitPlanMode review uses a plan file only when no plan text is given", () => {
  const file = { plan: "# From file", path: "/plans/a.md" };
  expect(approvalReview("ExitPlanMode", {}, {}, file).body).toMatchObject({ reviewable: true,
    summary: { kind: "plan", plan: { excerpt: "# From file" } } });
  expect(approvalReview("ExitPlanMode", { plan: "  " }, {}, file).body).toMatchObject({ reviewable: true });
  expect(approvalReview("ExitPlanMode", { plan: "# Inline" }, {}, file).body)
    .toMatchObject({ summary: { kind: "plan", plan: { excerpt: "# Inline" } } });
  expect(approvalReview("ExitPlanMode", { plan: 7 }, {}, file).body).toMatchObject({ cause: "unsupported_input" });
  expect(approvalReview("ExitPlanMode", {}, {}, "too_large").body).toMatchObject({ cause: "too_large" });
  expect(approvalReview("ExitPlanMode", {}, {}).body).toMatchObject({ cause: "unsupported_input" });
  expect(approvalReview("ExitPlanMode", {}, { agentID: "sub_1" }, file).body).toMatchObject({ cause: "unsupported_input" });
  expect(approvalReview("ExitPlanMode", { futureKey: 1 }, {}, file).body).toMatchObject({ cause: "unsupported_input" });
  const prompts = [{ tool: "Bash", prompt: "Install dependencies" }];
  expect(approvalReview("ExitPlanMode", { plan: "# Inline", allowedPrompts: prompts }, {}).body)
    .toMatchObject({ cause: "unsupported_input" });
  expect(approvalReview("ExitPlanMode", { plan: "# Inline", allowedPrompts: [] }, {}).body)
    .toMatchObject({ reviewable: true });
  expect(approvalReview("ExitPlanMode", { plan: "# Inline", futureKey: 1 }, {}).body)
    .toMatchObject({ reviewable: true, unknownFields: [{ source: "input", name: "futureKey", value: "1" }] });
  expect(approvalReview("Write", { file_path: "/tmp/file", content: "x", futureKey: 1 }, {}).body)
    .toMatchObject({ reviewable: true, unknownFields: [{ source: "input", name: "futureKey", value: "1" }] });
});
