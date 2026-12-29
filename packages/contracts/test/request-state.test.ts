import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ClientMessageSchema, PROTOCOL_VERSION, ServerMessageSchema } from "../src/index.ts";

test("request reads use protocol 58, with no client control over the destination", () => {
  const laneId = crypto.randomUUID();
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh" }).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh", laneId }).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { type: "worktree.requests.refresh", laneId, host: "example.invalid" }).success).toBe(false);
  const result = { state: "read", checkedAt: new Date().toISOString(), request: { number: 42, state: "Open",
    url: "https://github.com/example/repository/pull/42", merge: "Merge state not known yet", different: true } };
  expect(safeParse(ServerMessageSchema, { type: "worktree.request.state", laneId, result }).success).toBe(true);
  expect(safeParse(ServerMessageSchema, { type: "worktree.request.state", laneId, result: { ...result,
    request: { ...result.request, url: "javascript:alert(1)" } } }).success).toBe(false);
});

test("the request wire accepts bounded check summaries and rejects unsafe failure entries", () => {
  const checks = { passed: 3, failed: 1, running: 0, waiting: 0, cancelled: 0, old: true,
    failures: [{ name: "build\\u{202E}", url: "https://github.com/example/repository/actions/runs/7?check=on" }] };
  const parse = (value: unknown) => safeParse(ServerMessageSchema, { type: "worktree.request.state", laneId: crypto.randomUUID(), result: {
    state: "read", checkedAt: new Date().toISOString(), request: { number: 42, state: "Open", url: "https://github.com/example/repository/pull/42", checks: value },
  } }).success;
  expect(parse(checks)).toBe(true);
  expect(parse({ ...checks, incomplete: true })).toBe(true);
  expect(parse({ ...checks, incomplete: false })).toBe(false);
  expect(parse({ ...checks, failures: Array(11).fill(checks.failures[0]) })).toBe(false);
  expect(parse({ ...checks, failures: [{ name: "bad\u202e" }] })).toBe(false);
  expect(parse({ ...checks, failures: [{ name: "build", url: "http://github.com/example" }] })).toBe(false);
  expect(parse({ ...checks, failures: [{ name: "build", url: "https://elsewhere.test/example" }] })).toBe(false);
});
