import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { CHANGED_FILES_LIMIT, ClientMessageSchema, ServerMessageSchema } from "../src/index.ts";

const id = "3a63b6b7-972f-4651-a454-e007e3bfb1f0";
const request = { type: "worktree.changes", readId: id, worktreeId: id };
const file = { path: "src/a.ts", change: "changed", added: 3, deleted: 1 };
const read = { type: "worktree.changes.result", readId: id, state: "read", base: { ref: "main", commit: "845dc49" },
  files: 1, uncommitted: 0, added: 3, deleted: 1, list: [file] };
const server = (frame: unknown) => safeParse(ServerMessageSchema, frame).success;

test("a page asks for a folder's changes by its id, never by a path", () => {
  expect(safeParse(ClientMessageSchema, request).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...request, worktreeId: "/project" }).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { ...request, root: "/project" }).success).toBe(false);
});

test("the answer is the files and their counts, a folder that is gone, or a reason", () => {
  expect(server(read)).toBe(true);
  const { base: _base, ...shared } = read;
  expect(server({ ...shared, shared: true, uncounted: 2, uncommitted: 1, list: [{ path: "a.png", change: "new", binary: true, uncommitted: true }] })).toBe(true);
  expect(server({ ...read, elsewhere: {}, unchecked: 1, list: [{ path: "a", change: "unchecked" }, { ...file, unchecked: true }] })).toBe(true);
  expect(server({ ...read, elsewhere: { branch: "side" } })).toBe(true);
  expect(server({ ...read, elsewhere: { branch: "a\u202Eb" } })).toBe(false);
  expect(server({ type: read.type, readId: id, state: "gone" })).toBe(true);
  expect(server({ type: read.type, readId: id, state: "unavailable", detail: "Git took too long." })).toBe(true);
  expect(server({ ...read, folder: "/project" })).toBe(false);
  expect(server({ ...read, list: [{ ...file, text: "secret" }] })).toBe(false);
  expect(server({ ...read, list: [{ ...file, change: "exploded" }] })).toBe(false);
});

test("a name with a raw control or direction character, and a list over the limit, are refused", () => {
  for (const path of ["a\nb", "a\u202Eb", "a\u200Bb", "a\u2028b"]) expect(server({ ...read, list: [{ ...file, path }] })).toBe(false);
  expect(server({ ...read, list: [{ ...file, path: "a\\u{202E}b <b>x</b>" }] })).toBe(true);
  expect(server({ ...read, list: Array(CHANGED_FILES_LIMIT).fill(file) })).toBe(true);
  expect(server({ ...read, list: Array(CHANGED_FILES_LIMIT + 1).fill(file) })).toBe(false);
});

test("review requests name an indexed row of a fresh inventory, never a filesystem path", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const request = { type: "worktree.review", readId: id, worktreeId: id, view: "branch", file: { inventory: "a".repeat(64), index: 0, offset: 0 } };
  expect(safeParse(ClientMessageSchema, request).success).toBe(true);
  expect(safeParse(ClientMessageSchema, { ...request, file: { ...request.file, path: "README.md" } }).success).toBe(false);
  expect(safeParse(ClientMessageSchema, { ...request, file: { ...request.file, index: 200 } }).success).toBe(false);
});

test("Review patch lines preserve tabs and backslashes but reject other raw controls", () => {
  const page = { type: "worktree.review.result", readId: id, state: "patch", hash: "a".repeat(64) };
  expect(server({ ...page, lines: ["+\tpath\\name"] })).toBe(true);
  for (const char of ["\r", "\n", "\u0001", "\u202e"]) expect(server({ ...page, lines: ["+a" + char] })).toBe(false);
});

test("Review lists only expose the safe previous name and omit the unused shared flag", () => {
  const list = { type: "worktree.review.result", readId: id, state: "list", inventory: "a".repeat(64),
    list: [{ ...file, pathKey: "b".repeat(24), change: "renamed" }] };
  expect(server({ ...list, shared: true })).toBe(false);
  const page = { type: "worktree.review.result", readId: id, state: "patch", hash: "a".repeat(64), lines: [] };
  expect(server({ ...page, previousPath: "old.ts" })).toBe(true);
  expect(server({ ...page, previousPath: "old\u202e.ts" })).toBe(false);
});
