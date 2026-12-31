import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ChatCommandPageSchema, ChatModelSchema, ChatSettingsSchema, CommandSchema, PROTOCOL_VERSION, slashCommandTreatment, validProjectFolderName } from "../src/index.ts";

test("Close came in protocol 23", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(23);
});

test("project lead changes identify the project, new session, and expected current session", () => {
  const projectId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const frame = { type: "command", op: "project.set_lead", requestId: "req", commandId: Bun.randomUUIDv7() };
  for (const args of [
    { projectId, sessionId, expectedSessionId: null },
    { projectId, sessionId, expectedSessionId: crypto.randomUUID() },
    { projectId, sessionId: null, expectedSessionId: sessionId },
  ]) {
    expect(safeParse(CommandSchema, { ...frame, args }).success).toBe(true);
  }
  for (const args of [
    { projectId, sessionId },
    { projectId, expectedSessionId: null },
    { projectId, sessionId: "unknown", expectedSessionId: null },
    { projectId, sessionId, expectedSessionId: "unknown" },
    { projectId, sessionId, expectedSessionId: null, agentId: sessionId },
  ]) {
    expect(safeParse(CommandSchema, { ...frame, args }).success).toBe(false);
  }
});

test("only Lanehouse chat permission modes cross the wire", () => {
  const id = crypto.randomUUID();
  const base = { type: "command", op: "chat.configure", requestId: id, commandId: id, serverLaunchId: id };
  const target = { sessionId: id, agentId: id, generation: id };
  for (const mode of ["default", "acceptEdits", "plan", "auto", "bypass"]) {
    expect(safeParse(CommandSchema, { ...base, args: { ...target, mode } }).success).toBe(true);
  }
  for (const mode of ["bypassPermissions", "dontAsk", "full-access", ""]) {
    expect(safeParse(CommandSchema, { ...base, args: { ...target, mode } }).success).toBe(false);
  }
  expect(safeParse(CommandSchema, { ...base, args: { ...target, model: "opus" } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...base, args: { ...target, model: "opus", mode: "plan" } }).success).toBe(false);
});

test("a conversation can open with a saved permission mode", () => {
  const frame = { type: "command", op: "session.open", requestId: "r", commandId: Bun.randomUUIDv7() };
  const args = { projectRoot: "/tmp/project", mode: "bypass" };
  for (const profile of ["conversation", "codex-chat"]) {
    expect(safeParse(CommandSchema, { ...frame, args: { ...args, profile } }).success).toBe(true);
  }
  expect(safeParse(CommandSchema, { ...frame, args }).success).toBe(false);
});

test("command pages validate complete target metadata and bound fields in UTF-8", () => {
  const id = crypto.randomUUID();
  const page = { type: "chat.commands", watchId: id, agentId: id, sessionId: id, revision: 1,
    page: 0, last: true, state: "ready", overflow: false, rows: [{ name: "kit:auto-research", description: "é".repeat(80) }] };
  expect(safeParse(ChatCommandPageSchema, page).success).toBe(true);
  expect(safeParse(ChatCommandPageSchema, { ...page, rows: [{ name: "x", description: "é".repeat(81) }] }).success).toBe(false);
  expect(safeParse(ChatCommandPageSchema, { ...page, rows: [{ name: "x", argumentHint: "x".repeat(97) }] }).success).toBe(false);
  expect(safeParse(ChatCommandPageSchema, { ...page, rows: [{ name: "a/b" }] }).success).toBe(false);
  expect(safeParse(ChatCommandPageSchema, { ...page, rows: [{ name: "x", description: "a\nb" }] }).success).toBe(false);
  expect(safeParse(ChatCommandPageSchema, { ...page, rows: Array.from({length: 513}, () => ({ name: "x" })) }).success).toBe(false);
});

test("protocol 61 distinguishes live, saved and user command pages", () => {
  const id = crypto.randomUUID();
  const page = { type: "chat.commands", watchId: id, agentId: id, sessionId: id, revision: 1,
    page: 0, last: true, state: "ready", overflow: false, rows: [{ name: "plugin:review" }] };
  for (const source of ["live", "saved", "user"]) {
    expect(safeParse(ChatCommandPageSchema, { ...page, source }).success).toBe(true);
  }
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(61);
});

test("only exact terminal-owned tokens and management forms are refused", () => {
  for (const draft of ["/resume something", "/login", "/permissions", "/tui", "/mcp reconnect", "/rename title", " /plan"]) {
    expect(slashCommandTreatment(draft)).toBe("terminal");
  }
  for (const draft of ["/resume/path", "/login.txt", "/kit:resume-session", "/mcp", "/context", "/model opus", "https://foo/plan", "/CLEAR"]) {
    expect(slashCommandTreatment(draft)).toBeUndefined();
  }
  expect(slashCommandTreatment("/kit:resume")).toBeUndefined();
  expect(slashCommandTreatment("/new")).toBe("reset");
  expect(slashCommandTreatment("/help")).toBe("help");
});

test("validates fresh-context arm, token-bound cancellation and fresh sends", () => {
  const id = crypto.randomUUID();
  const target = { agentId: id, sessionId: id, generation: id };
  const frame = { type: "command", requestId: id, commandId: id, serverLaunchId: id };
  expect(safeParse(CommandSchema, { ...frame, op: "chat.fresh_context", args: { ...target, action: "arm" } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...frame, op: "chat.fresh_context", args: { ...target, action: "cancel" } }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...frame, op: "chat.fresh_context", args: { ...target, action: "cancel", freshIntentId: id } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...frame, op: "chat.send", args: { ...target, text: "hello", freshIntentId: id, effort: "default" } }).success).toBe(true);
});

test("effort crosses the wire as a supported level or default, alone", () => {
  const id = crypto.randomUUID();
  const base = { type: "command", op: "chat.configure", requestId: id, commandId: id, serverLaunchId: id };
  const target = { sessionId: id, agentId: id, generation: id };
  for (const effort of ["default", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
    expect(safeParse(CommandSchema, { ...base, args: { ...target, effort } }).success).toBe(true);
  }
  for (const effort of ["ultrathink", "auto", "", 3, null]) {
    expect(safeParse(CommandSchema, { ...base, args: { ...target, effort } }).success).toBe(false);
  }
  expect(safeParse(CommandSchema, { ...base, args: { ...target, effort: "high", model: "opus" } }).success).toBe(false);
  expect(safeParse(ChatSettingsSchema, { model: "opus", mode: "plan", effort: "max" }).success).toBe(true);
  expect(safeParse(ChatSettingsSchema, { model: "gpt-a", effort: "persistent" }).success).toBe(true);
  expect(safeParse(ChatSettingsSchema, { effort: "default" }).success).toBe(false);
});

test("Ultracode crosses the wire as a chat setting independent of effort", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(59);
  const id = crypto.randomUUID();
  const frame = { type: "command", op: "chat.configure", requestId: id, commandId: id, serverLaunchId: id };
  const target = { sessionId: id, agentId: id, generation: id };
  for (const ultracode of [true, false]) {
    expect(safeParse(CommandSchema, { ...frame, args: { ...target, ultracode } }).success).toBe(true);
    expect(safeParse(ChatSettingsSchema, { effort: "medium", ultracode }).success).toBe(true);
  }
  expect(safeParse(CommandSchema, { ...frame, args: { ...target, ultracode: "on" } }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...frame, args: { ...target, ultracode: true, effort: "medium" } }).success).toBe(false);
});

test("a model's effort levels are known levels, listed once", () => {
  const model = { id: "opus", label: "Opus 5.5" };
  expect(safeParse(ChatModelSchema, { ...model, effortLevels: ["low", "medium", "high", "xhigh", "max"] }).success).toBe(true);
  expect(safeParse(ChatModelSchema, model).success).toBe(true);
  expect(safeParse(ChatModelSchema, { id: "gpt-a", label: "GPT A",
    effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    unavailableEffortLevels: ["future-level"],
  }).success).toBe(true);
  for (const effortLevels of [[], ["high", "high"], ["minimal"], ["low", "medium", "high", "xhigh", "max", "low"]]) {
    expect(safeParse(ChatModelSchema, { ...model, effortLevels }).success).toBe(false);
  }
});

test("a send carries the effort the chat showed: a level or default, never missing", () => {
  const id = crypto.randomUUID();
  const base = { type: "command", op: "chat.send", requestId: id, commandId: id, serverLaunchId: id };
  const args = { sessionId: id, agentId: id, generation: id, text: "hello" };
  for (const effort of ["default", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]) {
    expect(safeParse(CommandSchema, { ...base, args: { ...args, effort } }).success).toBe(true);
  }
  expect(safeParse(CommandSchema, { ...base, args }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...base, args: { ...args, effort: "minimal" } }).success).toBe(false);
  const answer = { ...base, op: "question.answer", args: { sessionId: id, agentId: id, generation: id, requestId: id,
    revision: 1, reply: { kind: "decline" } } };
  expect(safeParse(CommandSchema, answer).success).toBe(true);
  expect(safeParse(CommandSchema, { ...answer, args: { ...answer.args, effort: "high" } }).success).toBe(true);
});

test("project creation is an explicitly confirmed conversation in a valid folder", () => {
  const root = "/tmp/Garden Notes";
  const args = { projectRoot: root, profile: "conversation", workspace: { kind: "new_project", confirmedRoot: root } };
  const frame = { type: "command", op: "session.open", requestId: "open", commandId: crypto.randomUUID(), args };
  expect(safeParse(CommandSchema, frame).success).toBe(true);
  expect(safeParse(CommandSchema, { ...frame, args: { ...args, profile: "first-chat" } }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...frame, args: { ...args, worktreeRoot: "/tmp/other" } }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...frame, args: { ...args, workspace: { kind: "new_project" } } }).success).toBe(false);

  for (const name of ["Garden Notes", "garden.v2", "Mixed_Case-2", "Café", "e\u0301", "庭".repeat(80)]) {
    expect(validProjectFolderName(name)).toBe(true);
  }
  for (const name of ["", ".", "..", "-garden", ".garden", "garden.", "garden/", "garden\\path", "garden\n",
    "a\u200bb", "a\ufe0fb", "a".repeat(81), "𐐀".repeat(61)]) {
    expect(validProjectFolderName(name)).toBe(false);
  }
});
