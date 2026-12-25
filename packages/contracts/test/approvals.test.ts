import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import {
  CHAT_APPROVAL_FILE_BYTES, CHAT_APPROVAL_PAGE_UNITS, ChatApprovalRequestSchema, ChatApprovalPageSchema,
  ClientMessageSchema,
} from "../src/index.ts";

const identity = {
  id: crypto.randomUUID(), turnId: crypto.randomUUID(), revision: 0, state: "pending",
  askedAt: new Date().toISOString(), tool: "Write",
};

test("approval actions must match whether the complete input is available", () => {
  const request = { ...identity, reviewable: false, cause: "too_large", actions: ["deny"] };
  expect(safeParse(ChatApprovalRequestSchema, request).success).toBe(true);
  expect(safeParse(ChatApprovalRequestSchema, { ...request, actions: ["allow_once", "deny"] }).success).toBe(false);
  expect(safeParse(ChatApprovalRequestSchema, { ...request, revision: 65536 }).success).toBe(false);
  const summary = { kind: "file_write", path: "/tmp/test.txt",
    content: { bytes: CHAT_APPROVAL_FILE_BYTES, units: CHAT_APPROVAL_FILE_BYTES, excerpt: "preview" } };
  const reviewable = { ...identity, reviewable: true, summary, actions: ["allow_once", "deny"] };
  expect(safeParse(ChatApprovalRequestSchema, reviewable).success).toBe(true);
  expect(safeParse(ChatApprovalRequestSchema, { ...reviewable, summary: {
    ...summary, content: { ...summary.content, bytes: CHAT_APPROVAL_FILE_BYTES + 1 },
  } }).success).toBe(false);
});

test("a network approval carries its exact host and port", () => {
  const request = { ...identity, tool: "SandboxNetworkAccess", reviewable: true, actions: ["allow_once", "deny"],
    summary: { kind: "network", host: "example.test", port: 8443 } };
  expect(safeParse(ChatApprovalRequestSchema, request).success).toBe(true);
  expect(safeParse(ChatApprovalRequestSchema, { ...request, summary: { ...request.summary, port: 65536 } }).success).toBe(false);
});

test("unknown approval fields require complete values on an allow card and only names on a fallback", () => {
  const field = { source: "input", name: "futureOption", value: '{"value":true}' };
  const allow = { ...identity, reviewable: true, summary: { kind: "command", command: "printf sample" },
    actions: ["allow_once", "deny"] };
  const fallback = { ...identity, reviewable: false, cause: "unsupported_input", actions: ["deny"] };
  expect(safeParse(ChatApprovalRequestSchema, { ...allow, unknownFields: [field] }).success).toBe(true);
  const { value: _, ...name } = field;
  for (const unknownFields of [[name], Array(6).fill(field), [{ ...field, value: "x".repeat(513) }]]) {
    expect(safeParse(ChatApprovalRequestSchema, { ...allow, unknownFields }).success).toBe(false);
  }
  expect(safeParse(ChatApprovalRequestSchema, { ...fallback, unknownFields: [name], moreUnknownFields: true }).success).toBe(true);
  expect(safeParse(ChatApprovalRequestSchema, { ...fallback, unknownFields: [field] }).success).toBe(false);
});

test("approval details validate bounded offsets and exact decision commands", () => {
  const watch = { watchId: crypto.randomUUID(), generation: crypto.randomUUID(), requestId: identity.id, revision: 0 };
  const detail = { ...watch, type: "chat.approval.detail", field: "content", offset: 0 };
  expect(safeParse(ClientMessageSchema, detail).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...detail, offset: CHAT_APPROVAL_FILE_BYTES + 1 }).success).toBe(false);
  const { watchId: _, ...correlation } = watch;
  const page = { ...correlation, field: "content", offset: 0, state: "ready", text: "x".repeat(CHAT_APPROVAL_PAGE_UNITS) };
  expect(safeParse(ChatApprovalPageSchema, page).success).toBe(true);
  expect(safeParse(ChatApprovalPageSchema, { ...page, text: page.text + "x" }).success).toBe(false);
  const command = { type: "command", op: "approval.decide", commandId: crypto.randomUUID(), requestId: "a",
    args: { agentId: crypto.randomUUID(), sessionId: crypto.randomUUID(), ...correlation, decision: "allow_once" } };
  expect(safeParse(ClientMessageSchema, command).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...command, args: { ...command.args, decision: "always_allow" } }).success).toBe(false);
});

test("the approval wire carries command scope, reason previews, and typed refusal causes", () => {
  const request = { ...identity, tool: "Program input", reviewable: true, reason: "Some reason", reasonTruncated: true,
    summary: { kind: "command", command: '"exit\\n"', cwd: "/sample/launch", runningProgram: "printf sample",
      permissions: [{ access: "read", path: "/sample/in" }, { access: "network" }] },
    actions: ["allow_once", "deny"] };
  expect(safeParse(ChatApprovalRequestSchema, request).success).toBe(true);
  expect(safeParse(ChatApprovalRequestSchema, { ...request, summary: { ...request.summary,
    permissions: [{ access: "write" }] } }).success).toBe(false);
  expect(safeParse(ChatApprovalRequestSchema, { ...identity, reviewable: false, cause: "grant_root", actions: ["deny"] }).success).toBe(true);
});
