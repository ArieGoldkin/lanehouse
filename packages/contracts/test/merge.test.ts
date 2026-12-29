import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ClientMessageSchema, CommandSchema, PROTOCOL_VERSION, ServerMessageSchema } from "../src/index.ts";

const id = crypto.randomUUID();
const frame = { type: "worktree.merge", projectId: id, laneId: id, worktreeId: id, requestId: id, number: 42 };
const shown = { previewId: id, commit: "a".repeat(40) };

test("protocol 57 carries only the browser merge actions with server-owned destination and identity", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(safeParse(ClientMessageSchema, { ...frame, action: "preview" }).success).toBe(true);
  for (const action of ["confirm", "check"]) {
    const input = { ...frame, ...shown, action };
    expect(safeParse(ClientMessageSchema, input).success).toBe(true);
    expect(safeParse(ClientMessageSchema, { ...input, commit: "bad" }).success).toBe(false);
    for (const key of ["account", "address", "url", "method", "token", "bypass_rules", "merge_action"]) {
      expect(safeParse(ClientMessageSchema, { ...input, [key]: "value" }).success).toBe(false);
    }
  }
  expect(safeParse(ClientMessageSchema, { ...frame, action: "cancel" }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...frame, action: "confirm" }).success).toBe(false);
});

test("merge results exclude credentials and require a valid merge commit for success", () => {
  const response = { type: "worktree.merge.result", requestId: id };
  expect(safeParse(ServerMessageSchema, { ...response, result: { state: "merged", commit: shown.commit } }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { ...response, result: { state: "merged" } }).success).toBe(false);
  expect(safeParse(ServerMessageSchema, { ...response, result: { state: "unknown", token: "secret" } }).success).toBe(false);
  expect(safeParse(ServerMessageSchema, { ...response, result: { state: "unknown", lost: true } }).success).toBe(true);
});

test("merge preview uses the same account bounds as the request reader", () => {
  const result = { ...shown, state: "preview", number: 42, url: "https://github.com/example/repo/pull/42",
    repository: "github.com/example/repo", title: "Review", target: "main", subject: "Fixture", passed: 1,
    method: "squash", login: "gh", otherPushLogin: false, changesRequested: true };
  const parse = (account: string) => safeParse(ServerMessageSchema, {
    type: "worktree.merge.result", requestId: id, result: { ...result, account },
  }).success;
  expect(parse("a".repeat(56) + "_company")).toBe(true);
  expect(parse("a".repeat(57) + "_company")).toBe(false);
  expect(parse("account K")).toBe(false);
});

test("GitLab preview carries the approved method and login without adding writable client options", () => {
  const result = { ...shown, state: "preview", number: 42, url: "https://gitlab.example.test/a/b/-/merge_requests/42",
    repository: "gitlab.example.test/a/b", title: "Review", target: "main", subject: "Fixture", passed: 1,
    method: "ff-squash", login: "glab", account: "fixture", otherPushLogin: false };
  const response = { type: "worktree.merge.result", requestId: id, result };
  expect(safeParse(ServerMessageSchema, response).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { ...response, result: { ...result, token: "fixture" } }).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { ...frame, ...shown, action: "confirm", squash: true }).success).toBe(false);
});
