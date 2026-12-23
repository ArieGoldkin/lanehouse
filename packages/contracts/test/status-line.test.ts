import { expect, test } from "bun:test";
import { statusDescription, statusToken } from "../src/index.ts";

// One STATUS-line parser for the server and the browser.
test("a STATUS line gives its token and the description after it", () => {
  expect(statusToken("STATUS: NEEDS_CONTEXT need a decision")).toEqual({ word: "NEEDS_CONTEXT", rest: " need a decision" });
  expect(statusDescription("STATUS: NEEDS_CONTEXT need a decision")).toBe("need a decision");
  expect(statusToken("no status here")).toBeUndefined();
  expect(statusDescription(undefined)).toBe("");
});

test("only the line's own token counts, never the same word in its description", () => {
  const line = `STATUS: NEEDS_CONTEXT ${"x".repeat(200)} NEEDS_CONTEXT`;
  expect(statusToken(line)?.word).toBe("NEEDS_CONTEXT");
  expect(statusDescription(line)).toBe(`${"x".repeat(200)} NEEDS_CONTEXT`);
});

test("a line an old parser clipped keeps its clipped token and has no description", () => {
  const clipped = `STATUS:${" ".repeat(230)}BLOCKED`.slice(0, 240); // ends "BLO"
  expect(statusToken(clipped)?.word).toBe("BLO");
  expect(statusDescription(clipped)).toBe("");
});

test("a token is a letter and then at most 31 letters, digits or underscores", () => {
  expect(statusToken(`STATUS: A${"B".repeat(31)}`)?.word).toBe(`A${"B".repeat(31)}`);
  expect(statusToken(`STATUS: A${"B".repeat(32)}`)).toBeUndefined();
  expect(statusToken("STATUS: 9LIVES")).toBeUndefined();
});
