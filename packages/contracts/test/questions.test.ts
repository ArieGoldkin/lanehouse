import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ChatEntrySchema, ChatQuestionRequestSchema, ClientMessageSchema, ServerMessageSchema } from "../src/index.ts";

const id = "3a63b6b7-972f-4651-a454-e007e3bfb1f0";
const at = "2026-12-04T12:00:00.000Z";
const question = {
  id: "q1", text: "Which fruits do you like?", header: "Fruits", multiSelect: true, allowOther: true,
  options: [
    { id: "o1", label: "Apple", description: "Crisp.", recommended: true },
    { id: "o2", label: "Banana", preview: "```\nbanana\n```" },
  ],
};
const request = { id, revision: 0, turnId: id, entryId: "tool:toolu_1", state: "pending", askedAt: at, questions: [question], truncated: false };
const target = { sessionId: id, agentId: id, generation: id };
const answer = (reply: unknown) => ({
  type: "command", requestId: "r1", commandId: id, op: "question.answer",
  args: { ...target, requestId: id, revision: 0, reply },
});

test("a pending question request is a bounded, vendor-neutral shape", () => {
  expect(safeParse(ChatQuestionRequestSchema, request).success).toBe(true);
  const view = {
    type: "chat.view", watchId: id, sessionId: id, agentId: id, generation: id, revision: 3, state: "ready",
    status: { value: "waiting_question", source: "protocol", observedAt: at }, entries: [], truncated: false,
    requests: [request],
  };
  expect(safeParse(ServerMessageSchema, view).success).toBe(true);
  for (const broken of [
    { ...request, questions: [] },
    { ...request, questions: Array(5).fill(question) },
    { ...request, questions: [{ ...question, options: Array(5).fill(question.options[0]) }] },
    { ...request, questions: [{ ...question, text: "x".repeat(1001) }] },
    { ...request, questions: [{ ...question, header: "h".repeat(65) }] },
    { ...request, questions: [{ ...question, options: [{ id: "o1", label: "l".repeat(201) }] }] },
    { ...request, questions: [{ ...question, options: [{ id: "o1", label: "a", description: "d".repeat(1001) }] }] },
    { ...request, questions: [{ ...question, options: [{ id: "o1", label: "a", preview: "p".repeat(8001) }] }] },
    { ...request, questions: [{ ...question, options: [{ id: "Option 1", label: "a" }] }] },
    { ...request, questions: [{ ...question, options: [{ id: "o1", label: "a", recommended: false }] }] },
    { ...request, revision: 65536 },
    { ...request, extra: true },
  ]) expect(safeParse(ChatQuestionRequestSchema, broken).success).toBe(false);
});

test("a tool row can carry a compact question record with its outcome", () => {
  const entry = { id: "tool:toolu_1", role: "tool", text: "", streaming: false, tool: { name: "Question", status: "succeeded" } };
  const asked = { requestId: id, state: "answered", items: [{ header: "Fruits", text: "Which fruits?", answer: "Apple, Banana" }] };
  expect(safeParse(ChatEntrySchema, { ...entry, question: asked }).success).toBe(true);
  expect(safeParse(ChatEntrySchema, { ...entry, question: { state: "ended", items: [] } }).success).toBe(true);
  expect(safeParse(ChatEntrySchema, { ...entry, question: { ...asked, state: "expired" } }).success).toBe(false);
  expect(safeParse(ChatEntrySchema, { ...entry, question: { ...asked, items: [{ text: "t".repeat(301) }] } }).success).toBe(false);
});

test("an answer names server-made question and option IDs, Other text, skips or an explicit decline", () => {
  const valid = [
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1", "o2"] }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: "Teal" }, { questionId: "q2", optionIds: [], skipped: true }] },
    { kind: "decline" },
  ];
  for (const reply of valid) expect(safeParse(ClientMessageSchema, answer(reply)).success).toBe(true);
  for (const reply of [
    { kind: "answers", answers: [] },
    { kind: "answers", answers: Array(5).fill({ questionId: "q1", optionIds: [] }) },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: "" }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: "x".repeat(2001) }] },
    { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1", "o2", "o3", "o4", "o5"] }] },
    { kind: "decline", reason: "no" },
    { kind: "skip" },
  ]) expect(safeParse(ClientMessageSchema, answer(reply)).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { ...answer({ kind: "decline" }), args: { agentId: id, generation: id, requestId: id, revision: 0, answer: "text" } }).success).toBe(false);
});

test("a stale answer gets its own rejection code", () => {
  const ack = { type: "command.ack", requestId: "r1", commandId: id, status: "rejected", code: "STALE_REQUEST" };
  expect(safeParse(ServerMessageSchema, ack).success).toBe(true);
});
