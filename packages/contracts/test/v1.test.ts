import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import {
  AgentSchema, ChatEntrySchema, ClientMessageSchema, DictationFrameSchema, LaneSchema, PROTOCOL_VERSION, ProjectSchema, ServerMessageSchema,
  decodeTerminalOutput, encodeTerminalOutput,
} from "../src/index.ts";

const id = "3a63b6b7-972f-4651-a454-e007e3bfb1f0";

test("step data and saved output pages accept only bounded values and no paths", () => {
  const tool = { name: "Shell", description: "Check totals", action: "run", status: "failed",
    failure: { kind: "exit", reason: "Exit code 1: Totals differ" }, output: "Totals differ", omittedLines: 12 };
  const entry = { id: "tool:call", role: "tool", text: "", streaming: false, tool };
  expect(safeParse(ChatEntrySchema, entry).success).toBe(true);
  expect(safeParse(ChatEntrySchema, { ...entry, tool: { ...tool, description: "x".repeat(401) } }).success).toBe(false);
  expect(safeParse(ChatEntrySchema, { ...entry, tool: { ...tool, omittedLines: -1 } }).success).toBe(false);
  const request = { type: "chat.step.output", watchId: id, requestId: id, entryId: entry.id, offset: 8192 };
  expect(safeParse(ClientMessageSchema, request).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...request, path: "outside.txt" }).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { ...request, offset: 256 * 1024 + 1 }).success).toBe(false);
  const response = { ...request, type: "chat.step.output.page", sessionId: id, agentId: id, state: "ready", text: "Totals differ" };
  expect(safeParse(ServerMessageSchema, response).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { ...response, text: "x".repeat(8193) }).success).toBe(false);
});
const agent = {
  id, sessionId: id, worktreeId: id, role: "lead", profile: "default",
  status: { value: "ready", source: "lifecycle", observedAt: "2026-12-02T12:00:00.000Z" },
};

test("a project lead carries its session and display name", () => {
  const project = { id, root: "/project" };
  const lead = { sessionId: id, name: "Workbench" };
  expect(safeParse(ProjectSchema, project).success).toBe(true);
  expect(safeParse(ProjectSchema, { ...project, lead }).success).toBe(true);
  expect(safeParse(ProjectSchema, { ...project, lead: { name: lead.name } }).success).toBe(false);
  expect(safeParse(ProjectSchema, { ...project, lead: { ...lead, agentId: id } }).success).toBe(false);
});

test("terminal- and protocol-shaped agents share one status vocabulary", () => {
  expect(safeParse(AgentSchema, { ...agent, mode: "terminal", capabilities: ["terminal"] }).success).toBe(true);
  expect(safeParse(AgentSchema, {
    ...agent, mode: "protocol", capabilities: ["timeline", "typed_question"], activeTurnId: id,
  }).success).toBe(true);
  expect(safeParse(AgentSchema, { ...agent, mode: "terminal", capabilities: [], providerField: "private" }).success)
    .toBe(false);
});

test("v1 schemas distinguish terminal attachments, ACKs and command results", () => {
  const request = { type: "terminal.attach", holderEpoch: id, terminalId: id, access: "control", afterSeq: 0 };
  expect(safeParse(ClientMessageSchema, request).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...request, afterSeq: -1 }).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { type: "terminal.ack", subscriptionId: 1, seq: 2 }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, {
    type: "command.ack", requestId: "req-1", commandId: id,
    status: "applied", result: { sessionId: id },
  }).success).toBe(true);
});

test("terminal output uses a big-endian subscription and sequence header", () => {
  const bytes = Uint8Array.of(0, 255, 65);
  const frame = encodeTerminalOutput(4, 2 ** 32 + 10, bytes);
  expect([...frame]).toEqual([0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 10, 0, 255, 65]);
  expect(decodeTerminalOutput(frame)).toEqual({ subscriptionId: 4, seq: 2 ** 32 + 10, bytes });
  expect(() => decodeTerminalOutput(frame.subarray(0, 11))).toThrow();
  expect(() => encodeTerminalOutput(0, 1, bytes)).toThrow();
  expect(() => encodeTerminalOutput(1, 1, new Uint8Array(16385))).toThrow();
});

test("command receipts can still decode persisted clear refusals", () => {
  const ack = { type: "command.ack", requestId: "req-1", commandId: id, status: "rejected" };
  expect(safeParse(ServerMessageSchema, { ...ack, code: "CHAT_CLEAR_UNAVAILABLE" }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { ...ack, code: "UNKNOWN_FUTURE_CODE" }).success).toBe(false);
});

test("hello and welcome require one numeric protocol version", () => {
  const hello = { type: "hello", version: PROTOCOL_VERSION, cursor: { streamId: id, afterSeq: 0 } };
  expect(safeParse(ClientMessageSchema, hello).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...hello, version: PROTOCOL_VERSION + 1 }).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...hello, version: 1.5 }).success).toBe(false);
  const welcome = { type: "welcome", version: PROTOCOL_VERSION, serverLaunchId: id };
  expect(safeParse(ServerMessageSchema, { ...welcome, chatProfiles: [] }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, welcome).success).toBe(false);
});
test("CLI compatibility notices carry bounded plain text and can be cleared", () => {
  const notice = { id: "claude:2.1.358:models", message: "Claude Code 2.1.358 did not send its model list." };
  expect(safeParse(ServerMessageSchema, { type: "cli.compatibility", notices: [notice] }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { type: "cli.compatibility", notices: [] }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { type: "cli.compatibility", notices: [{ ...notice, message: "x".repeat(701) }] }).success)
    .toBe(false);
});

test("protocol 58 carries the optional user Stop marker on lane rows", () => {
  const lane = { id, sessionId: id, projectId: id, worktreeId: id, title: "Build", role: "build", provider: "claude",
    state: "stopped", startedAt: "2026-05-10T12:00:00Z" };
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(safeParse(LaneSchema, lane).success).toBe(true);
  expect(safeParse(LaneSchema, { ...lane, stoppedByUser: true }).success).toBe(true);
  expect(safeParse(LaneSchema, { ...lane, stoppedByUser: false }).success).toBe(false);
});

test("protocol 58 bounds retry, limit and compaction in chat views and history pages", () => {
  const target = { watchId: id, agentId: id, sessionId: id };
  const compaction = { id: "compact:1", role: "notice", text: "Conversation compacted", streaming: false,
    compaction: { beforeTokens: 768002, afterTokens: 0 } };
  const retry = { turnId: id, key: id, reason: "overloaded", retryAtMs: 253402300799999, attempt: 3, maxAttempts: 10 };
  const usageLimit = { kind: "five_hour", resetsAtMs: 1798212000000 };
  const view = { type: "chat.view", ...target, generation: id, revision: 1, status: agent.status,
    state: "ready", entries: [compaction], truncated: false, turn: { id, outcome: "running" }, retry, usageLimit };
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(safeParse(ServerMessageSchema, view).success).toBe(true);
  for (const change of [{ attempt: 0 }, { attempt: 11 }, { maxAttempts: 10001 }, { maxAttempts: undefined },
    { retryAtMs: 253402300800000 }, { reason: "raw provider prose" }, { payload: "unknown" }]) {
    expect(safeParse(ServerMessageSchema, { ...view, retry: { ...retry, ...change } }).success).toBe(false);
  }
  expect(safeParse(ServerMessageSchema, { ...view, usageLimit: { ...usageLimit, resetsAtMs: -1 } }).success).toBe(false);
  const page = { type: "chat.page", ...target, before: id, history: { revision: id }, entries: [compaction], gap: false };
  expect(safeParse(ServerMessageSchema, page).success).toBe(true);
  for (const entry of [{ ...compaction, streaming: true }, { ...compaction, role: "assistant" },
    { ...compaction, compaction: { beforeTokens: Number.MAX_SAFE_INTEGER + 1 } }]) {
    expect(safeParse(ServerMessageSchema, { ...page, entries: [entry] }).success).toBe(false);
  }
});

test("protocol 58 advertises on-device dictation and bounds speech socket frames", () => {
  expect(safeParse(ClientMessageSchema, { type: "dictation.prepare" }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { type: "dictation.available" }).success).toBe(true);
  expect(safeParse(DictationFrameSchema, { text: "a revised phrase" }).success).toBe(true);
  expect(safeParse(DictationFrameSchema, { text: "a".repeat(16001) }).success).toBe(false);
  expect(safeParse(DictationFrameSchema, { text: "a phrase", audio: "more" }).success).toBe(false);
});
