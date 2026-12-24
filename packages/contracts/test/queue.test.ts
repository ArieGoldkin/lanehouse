import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import {
  CHAT_QUEUE_LIMIT, CHAT_QUEUE_PREVIEW_UNITS, CommandSchema, PROTOCOL_VERSION, ServerMessageSchema,
} from "../src/index.ts";

const id = crypto.randomUUID();
const at = "2026-12-10T12:00:00.000Z";
const target = { sessionId: id, agentId: id };
const command = (op: string, args: unknown) =>
  ({ type: "command", requestId: "r1", commandId: Bun.randomUUIDv7(), serverLaunchId: id, op, args });
const view = (queue: unknown) => ({
  type: "chat.view", watchId: id, sessionId: id, agentId: id, generation: id, revision: 1, state: "ready",
  status: { value: "working", source: "protocol", observedAt: at }, entries: [], truncated: false, queue,
});

test("protocol 38: the queue came in 22, close-by-click takes 23, 24 makes a send, a queued message, a Resume and a recovered answer carry their effort, 25 adds the lane entity, 26 lets a chat profile be unavailable, a row approval be automatic and the chat profiles be sent again when they change, 27 adds the Start a lane card, 28 adds a draft's name and the report a chat entry is, 29 lets the Start a lane card name its lane, 30 names a context reading's model and lets a card send effort default, 31 adds a paused queue and a lane's commit to the activity frame, 32 adds worktree.changes, 33 adds unknown approval fields and the compatibility notice, 34 adds the review of a chat's changes, 36 adds chat and lane access choices and network approvals, and 37 adds browser-only lane pushes and request links, and 38 replaces handoff with chat shells", () => {
  expect(PROTOCOL_VERSION).toBe(38);
});

test("queue commands carry a chat target and nothing more than they need", () => {
  const generation = { ...target, generation: id };
  const queued = { ...generation, effort: "default" as const };
  expect(safeParse(CommandSchema, command("chat.queue", { ...queued, text: "next" })).success).toBe(true);
  expect(safeParse(CommandSchema, command("chat.queue", { ...queued, text: "next", approvals: true, effort: "high" })).success).toBe(true);
  expect(safeParse(CommandSchema, command("chat.queue_remove", { ...target, itemId: id })).success).toBe(true);
  expect(safeParse(CommandSchema, command("chat.queue_resume", { ...target, itemId: id, effort: "default" })).success).toBe(true);
  for (const [op, args] of [
    ["chat.queue", { ...target, text: "no generation", effort: "default" }],
    ["chat.queue", { ...generation, text: "no effort" }],
    ["chat.queue", { ...queued, text: "" }],
    ["chat.queue", { ...queued, text: "x".repeat(16001) }],
    ["chat.queue", { ...queued, text: "x", freshIntentId: id }],
    ["chat.queue_remove", target],
    ["chat.queue_remove", { ...target, itemId: "not-an-id" }],
    ["chat.queue_resume", target],
    ["chat.queue_resume", { ...target, itemId: id }],
  ] as const) {
    expect(safeParse(CommandSchema, command(op, args)).success).toBe(false);
  }
});

test("the view's queue is bounded in rows and preview length", () => {
  const item = { id, preview: "Then add a line about the bell." };
  expect(safeParse(ServerMessageSchema, view({ items: [item] })).success).toBe(true);
  expect(safeParse(ServerMessageSchema, view({ paused: true, items: [item, { ...item, truncated: true }] })).success).toBe(true);
  const full = Array.from({ length: CHAT_QUEUE_LIMIT }, () => ({ ...item, preview: "é".repeat(CHAT_QUEUE_PREVIEW_UNITS) }));
  expect(safeParse(ServerMessageSchema, view({ items: full })).success).toBe(true);
  for (const broken of [
    { items: [] },
    { items: [...full, item] },
    { items: [{ ...item, preview: "" }] },
    { items: [{ ...item, preview: "x".repeat(CHAT_QUEUE_PREVIEW_UNITS + 1) }] },
    { paused: false, items: [item] },
    { items: [{ ...item, text: "full text never crosses in the view" }] },
  ]) {
    expect(safeParse(ServerMessageSchema, view(broken)).success).toBe(false);
  }
});
