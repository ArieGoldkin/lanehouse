import { expect, test } from "bun:test";
import { laneState, parseReport, reportKind, statusWord, type LaneFacts } from "../src/lanes/report.ts";

test.each([
  ["no reply", undefined, { report: "NONE", line: null, resultPath: null }],
  ["a reply with no STATUS line", "Hey!", { report: "NONE", line: null, resultPath: null }],
  ["DONE with a result", "Wrote it.\nResult: `/r/x.md`\nSTATUS: DONE all good",
    { report: "DONE", line: "STATUS: DONE all good", resultPath: "/r/x.md" }],
  ["the last STATUS line wins", "STATUS: CHECKPOINT a\nmore\n  STATUS: BLOCKED b  ", { report: "BLOCKED", line: "STATUS: BLOCKED b", resultPath: null }],
  ["an unknown word is a checkpoint, kept as written", "STATUS: FINISHED", { report: "CHECKPOINT", line: "STATUS: FINISHED", resultPath: null }],
  ["NEEDS_CONTEXT is a checkpoint", "Read it.\nSTATUS: NEEDS_CONTEXT need a decision",
    { report: "CHECKPOINT", line: "STATUS: NEEDS_CONTEXT need a decision", resultPath: null }],
  ["DONE_WITH_CONCERNS is done", "STATUS: DONE_WITH_CONCERNS one flaky test", { report: "DONE", line: "STATUS: DONE_WITH_CONCERNS one flaky test", resultPath: null }],
  ["STATUS with no word is no status", "STATUS:   ", { report: "NONE", line: null, resultPath: null }],
  ["a word over 32 characters is no status", `STATUS: ${"A".repeat(33)}`, { report: "NONE", line: null, resultPath: null }],
  ["a word may not start with a digit", "STATUS: 2DONE", { report: "NONE", line: null, resultPath: null }],
  ["STATUS mid-line is no status", "I will write STATUS: DONE later", { report: "NONE", line: null, resultPath: null }],
  ["a result written as a Markdown link", "Result: [watering plan.md](/lanes/a/watering.md)\nSTATUS: DONE",
    { report: "DONE", line: "STATUS: DONE", resultPath: "/lanes/a/watering.md" }],
  ["a result link with an escaped space and a title", 'Result: [a](/lanes/a%20b.md "The plan")\nSTATUS: DONE',
    { report: "DONE", line: "STATUS: DONE", resultPath: "/lanes/a b.md" }],
  ["a result link with a stray percent sign", "Result: [a](/lanes/100%.md)\nSTATUS: DONE",
    { report: "DONE", line: "STATUS: DONE", resultPath: "/lanes/100%.md" }],
  ["a result link in angle brackets", "Result: [a](</lanes/a b/(x).md>)\nSTATUS: DONE",
    { report: "DONE", line: "STATUS: DONE", resultPath: "/lanes/a b/(x).md" }],
] as const)("parseReport: %s", (_name, reply, expected) => {
  expect(parseReport("t", reply)).toEqual({ turnId: "t", ...expected });
});

test.each([
  ["DONE", "DONE"], ["done", "DONE"], ["DONE_WITH_CONCERNS", "DONE"], ["BLOCKED", "BLOCKED"], ["blocked", "BLOCKED"],
  ["CHECKPOINT", "CHECKPOINT"], ["NEEDS_CONTEXT", "CHECKPOINT"], ["NEEDS_INPUT", "CHECKPOINT"], ["FINISHED", "CHECKPOINT"],
  ["BLOCKED_ON_CI", "CHECKPOINT"],
] as const)("reportKind: %s maps to %s", (word, kind) => {
  expect(reportKind(word)).toBe(kind);
});

test.each([
  ["STATUS: NEEDS_CONTEXT need a decision", "NEEDS_CONTEXT"],
  ["  STATUS:Done_with_concerns x", "Done_with_concerns"],
  ["no status here", undefined],
  [null, undefined],
] as const)("statusWord reads the word back as written: %s", (line, word) => {
  expect(statusWord(line)).toBe(word);
});

test("a long STATUS line keeps its word and clips only the description", () => {
  const spaced = parseReport("t", `STATUS:${" ".repeat(240)}BLOCKED`);
  expect(spaced).toMatchObject({ report: "BLOCKED", line: "STATUS: BLOCKED" });
  expect(statusWord(spaced.line)).toBe("BLOCKED");
  const long = parseReport("t", `  STATUS: NEEDS_CONTEXT ${"why ".repeat(100)}`);
  expect(long.line).toHaveLength(240);
  expect(long.line).toStartWith("STATUS: NEEDS_CONTEXT why why");
  expect(statusWord(long.line)).toBe("NEEDS_CONTEXT");
});

test("a STATUS line is saved normalized: one space each side of the word, the description as written", () => {
  expect(parseReport("t", "STATUS:Done_with_concerns  two  spaces").line).toBe("STATUS: Done_with_concerns two  spaces");
  expect(parseReport("t", `  STATUS:${" ".repeat(228)}CHECK  `).line).toBe("STATUS: CHECK");
});

test("a STATUS line is cut to 240 characters", () => {
  expect(parseReport("t", `STATUS: DONE ${"x".repeat(400)}`).line).toHaveLength(240);
});

const base: LaneFacts = { closed: false, turnId: "t", outcome: "completed", stopped: false, pending: false,
  report: { turnId: "t", kind: "DONE" } };

test.each([
  ["closed wins over everything", { closed: true, pending: true, outcome: "running" }, "closed"],
  ["a pending question wins over a running turn", { pending: true, outcome: "running" }, "waiting_on_you"],
  ["a running turn", { outcome: "running" }, "working"],
  ["no turn yet", { turnId: null, outcome: null, report: { turnId: null, kind: null } }, "starting"],
  ["a stopped chat with no turn", { turnId: null, outcome: null, stopped: true }, "stopped"],
  ["a failed turn", { outcome: "failed" }, "stopped"],
  ["a cancelled turn", { outcome: "cancelled" }, "stopped"],
  ["an ended turn not yet reported", { report: { turnId: "old", kind: "DONE" } }, "working"],
  ["DONE", {}, "reported"],
  ["CHECKPOINT", { report: { turnId: "t", kind: "CHECKPOINT" } }, "reported"],
  ["BLOCKED", { report: { turnId: "t", kind: "BLOCKED" } }, "reported"],
  ["no STATUS line", { report: { turnId: "t", kind: "NONE" } }, "ended_without_status"],
] as const)("laneState: %s", (_name, facts, expected) => {
  expect(laneState({ ...base, ...facts } as LaneFacts)).toBe(expected);
});
