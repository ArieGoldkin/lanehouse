import { expect, test } from "bun:test";
import { is } from "valibot";
import { ClientMessageSchema, CommandSchema, PROTOCOL_VERSION } from "../src/index.ts";

const id = crypto.randomUUID();
const request = { type: "worktree.push", requestId: id, laneId: id, worktreeId: id, projectId: id };
const confirm = { ...request, action: "confirm", previewId: id, commit: "a".repeat(40), target: "main",
  form: { title: "A change", description: "One\n\nTwo", draft: true } };

test("the page protocol bounds and validates the browser push actions outside the command catalog", () => {
  expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(57);
  expect(is(ClientMessageSchema, { ...request, action: "preview" })).toBe(true);
  expect(is(ClientMessageSchema, confirm)).toBe(true);
  expect(is(ClientMessageSchema, { ...confirm, address: "https://elsewhere.invalid" })).toBe(false);
  expect(is(ClientMessageSchema, { ...confirm, commit: "HEAD" })).toBe(false);
  expect(is(ClientMessageSchema, { ...confirm, form: { title: "A", description: "a".repeat(16_001) } })).toBe(false);
  expect(is(ClientMessageSchema, { ...request, action: "check", previewId: id, commit: confirm.commit, target: "main" })).toBe(true);
  expect(is(ClientMessageSchema, { type: "worktree.push.cancel", previewId: id })).toBe(true);
  expect(is(CommandSchema, { type: "command", op: "worktree.push", requestId: id, commandId: id, args: confirm })).toBe(false);
});
