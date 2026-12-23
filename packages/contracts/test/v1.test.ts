import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import {
  AgentSchema, ClientMessageSchema, PROTOCOL_VERSION, ProjectSchema, ServerMessageSchema,
  decodeTerminalOutput, encodeTerminalOutput,
} from "../src/index.ts";

const id = "3a63b6b7-972f-4651-a454-e007e3bfb1f0";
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
