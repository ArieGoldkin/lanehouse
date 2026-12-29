import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { CommandSchema, LANE_DRAFT_LIMIT, ServerMessageSchema } from "../src/index.ts";

const id = crypto.randomUUID();
const card = { role: "build", agent: "codex", worktree: "new", task: "Do it" };
const command = (op: string, args: unknown) =>
  ({ type: "command", requestId: "r1", commandId: Bun.randomUUIDv7(), serverLaunchId: id, op, args });
const view = (laneDrafts: unknown) => ({
  type: "chat.view", watchId: id, sessionId: id, agentId: id, generation: id, revision: 1, state: "ready",
  status: { value: "working", source: "protocol", observedAt: "2026-12-16T12:00:00.000Z" }, entries: [], truncated: false, laneDrafts,
});

test("lane.start carries the card's fields; a card opened by hand has no draft", () => {
  for (const args of [{ ...card }, { ...card, draftId: id }, { ...card, worktree: "here" }, { ...card, worktree: "/tmp/wt", agent: "claude" },
    { ...card, model: "gpt-a", effort: "ultra" }, { ...card, model: "gpt-a", effort: "persistent" }, { ...card, mode: "bypass" }]) {
    expect(safeParse(CommandSchema, command("lane.start", { leadSessionId: id, ...args })).success).toBe(true);
  }
  for (const args of [{ ...card, task: "" }, { ...card, task: "x".repeat(16001) }, { ...card, agent: "other" }, { ...card, worktree: "relative" },
    { ...card, role: undefined }, { ...card, model: "" }, { ...card, effort: "future-level" }]) {
    expect(safeParse(CommandSchema, command("lane.start", { leadSessionId: id, ...args })).success).toBe(false);
  }
  expect(safeParse(CommandSchema, command("lane.start", card)).success).toBe(false);
});

test("lane.draft_discard names the lead's chat and the draft", () => {
  expect(safeParse(CommandSchema, command("lane.draft_discard", { leadSessionId: id, draftId: id })).success).toBe(true);
  expect(safeParse(CommandSchema, command("lane.draft_discard", { leadSessionId: id })).success).toBe(false);
});

test("the view's drafts are bounded", () => {
  const drafts = (count: number) => Array.from({ length: count }, () => ({ id, ...card }));
  expect(safeParse(ServerMessageSchema, view(drafts(LANE_DRAFT_LIMIT))).success).toBe(true);
  expect(safeParse(ServerMessageSchema, view(undefined)).success).toBe(true);
  expect(safeParse(ServerMessageSchema, view([])).success).toBe(false);
  expect(safeParse(ServerMessageSchema, view(drafts(LANE_DRAFT_LIMIT + 1))).success).toBe(false);
});

test("the Codex profile carries its model list once it is known", () => {
  const profiles = (models?: unknown) => ({ type: "chat.profiles", chatProfiles: [{ id: "codex-chat", label: "Codex", models }] });
  expect(safeParse(ServerMessageSchema, profiles()).success).toBe(true);
  expect(safeParse(ServerMessageSchema, profiles([{ id: "default", label: "Default" }, { id: "gpt-a", label: "GPT A", effortLevels: ["low"] }])).success).toBe(true);
  expect(safeParse(ServerMessageSchema, profiles([{ id: "gpt-a" }])).success).toBe(false);
});
