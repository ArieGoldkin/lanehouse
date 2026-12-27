import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ClientMessageSchema, PROTOCOL_VERSION, ServerMessageSchema } from "../src/index.ts";

test("request reads use protocol 46, with no client control over the destination", () => {
  const laneId = crypto.randomUUID();
  expect(PROTOCOL_VERSION).toBe(46);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh" }).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh", laneId }).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh", laneId, host: "example.invalid" }).success).toBe(false);
  const result = { state: "read", checkedAt: new Date().toISOString(), request: { number: 42, state: "Open",
    url: "https://github.com/example/repository/pull/42", merge: "Merge state not known yet", different: true } };
  expect(safeParse(ServerMessageSchema, { type: "worktree.request.state", laneId, result }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { type: "worktree.request.state", laneId, result: { ...result,
    request: { ...result.request, url: "javascript:alert(1)" } } }).success).toBe(false);
});
