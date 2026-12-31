import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ChatEntrySchema } from "../../../packages/contracts/src/index.ts";
import { Timeline } from "../src/agents/claude/timeline.ts";
import { CodexTimeline, commandText } from "../src/agents/codex/timeline-map.ts";

const fresh = () => {
  const timeline = new Timeline(() => Date.parse("2026-12-14T12:00:00Z"));
  return { timeline, codex: new CodexTimeline(timeline) };
};

test("replayed Codex skill input shows its slash name and words without its path", () => {
  const { timeline, codex } = fresh();
  const skill = { type: "skill", name: "kit:review", path: "/private/skills/review/SKILL.md" };
  codex.item({ type: "userMessage", id: "one", content: [skill] }, "turn-one", true);
  codex.item({ type: "userMessage", id: "two", content: [
    skill, { type: "text", text: "Keep  spaces\nand lines" },
  ] }, "turn-two", true);
  codex.item({ type: "userMessage", id: "three", content: [
    skill, { type: "text", text: "\n\n    keep indentation" },
  ] }, "turn-three", true);
  expect(timeline.rows.map(({ text }) => text)).toEqual([
    "/kit:review", "/kit:review Keep  spaces\nand lines", "/kit:review\n\n    keep indentation",
  ]);
  expect(JSON.stringify(timeline.rows)).not.toContain(skill.path);
});

test("completed plans are Markdown history, never a lane reply or STATUS report", () => {
  for (const replay of [false, true]) {
    const { timeline, codex } = fresh();
    timeline.reply("message", "I have a proposal.", false, "turn");
    const item = { type: "plan", id: "p1", text: "# Garden\n\nSTATUS: DONE" };
    codex.item(item, "turn", false);
    expect(timeline.rows).toHaveLength(1);
    codex.item(item, "turn", replay, false, !replay);
    expect(timeline.rows.at(-1)).toMatchObject({ role: "assistant", text: expect.stringContaining(item.text) });
    expect(timeline.lastReply()?.full).toBe("I have a proposal.");
    expect(timeline.latestReply?.text).toBe("I have a proposal.");
  }
});

test("oversized Codex display items fit the unchanged entry schema", () => {
  const { timeline, codex } = fresh();
  const long = "Long provider text ".repeat(1200);
  const items = [
    { type: "userMessage", content: [{ text: long }] },
    { type: "agentMessage", text: long, completedAtMs: 2 },
    { type: "commandExecution", command: long, aggregatedOutput: long },
    { type: "fileChange", changes: [{ path: long, diff: long }] },
    { type: "mcpToolCall", server: "example", tool: long },
    { type: "dynamicToolCall", tool: long },
    { type: "webSearch", query: long, completedAtMs: 2 },
    { type: "contextCompaction", text: long, completedAtMs: 2 },
  ];
  for (const item of items) codex.item({ ...item, id: item.type, status: "completed" }, undefined, true);
  expect(timeline.rows).toHaveLength(items.length);
  expect(timeline.rows.filter((entry) => !safeParse(ChatEntrySchema, entry).success)).toEqual([]);
  const name = timeline.rows.find(({ id }) => id === "tool:mcpToolCall")!.tool!.name;
  expect(name).toStartWith("example.");
  expect(name).toHaveLength(128);
});

test("a streamed message becomes one assistant entry, final once completed, and is the last reply", () => {
  const { timeline, codex } = fresh();
  timeline.user("prompt-1", "Say ok", "turn-1");
  codex.delta("msg_1", "o", "turn-1");
  codex.delta("msg_1", "k", "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ id: "msg_1:0", role: "assistant", text: "ok", streaming: true });
  codex.item({ type: "agentMessage", id: "msg_1", text: "ok\nSTATUS: DONE all green", startedAtMs: 1, completedAtMs: 2 }, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ id: "msg_1:0", text: "ok\nSTATUS: DONE all green", streaming: false });
  expect(timeline.lastReply()?.text).toBe("ok\nSTATUS: DONE all green");
});

test("a command runs as a Shell row: its command without the marker, its output, its status", () => {
  const { timeline, codex } = fresh();
  const item = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'ls\n# 37386c70-5ff3-472d-b40c-65bdf1938a9b\n'",
    commandActions: [{ type: "unknown", command: "ls\n# 37386c70-5ff3-472d-b40c-65bdf1938a9b\n" }], status: "inProgress",
    aggregatedOutput: null, exitCode: null };
  codex.item(item, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ id: "tool:exec-1", role: "tool", streaming: true,
    tool: { name: "Shell", status: "running", inputSummary: "ls" } });
  expect(timeline.runningToolLabel("turn-1")).toBeDefined();
  codex.item({ ...item, status: "completed", aggregatedOutput: "a.txt\n", exitCode: 0 }, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ streaming: false, tool: { status: "succeeded", output: "a.txt\n" } });
  codex.item({ ...item, id: "exec-2", status: "completed", exitCode: 1 }, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ tool: { status: "failed" } });
  codex.item({ ...item, id: "exec-3", status: "declined" }, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ tool: { status: "failed" } });
});

test("file changes, MCP calls, web searches and Lanehouse tools are rows; reasoning is not", () => {
  const { timeline, codex } = fresh();
  codex.item({ type: "fileChange", id: "p1", status: "completed", changes: [{ path: "a.ts", kind: "update", diff: "+x" }] });
  codex.item({ type: "mcpToolCall", id: "m1", server: "docs", tool: "search", status: "completed" });
  codex.item({ type: "webSearch", id: "w1", query: "bun", completedAtMs: 5 });
  codex.item({ type: "dynamicToolCall", id: "d1", tool: "lane_read", status: "completed" });
  codex.item({ type: "reasoning", id: "r1", summary: [], content: [] });
  expect(timeline.rows.map((row) => [row.tool?.name, row.tool?.inputSummary, row.tool?.status])).toEqual([
    ["Edit", "a.ts", "succeeded"], ["docs.search", undefined, "succeeded"], ["Web search", "bun", "succeeded"],
    ["Lanehouse", "lane_read", "succeeded"],
  ]);
});

test("failed edits and tool calls retain a visible reason and edits count their files", () => {
  const { timeline, codex } = fresh();
  codex.item({ type: "fileChange", id: "edit", status: "failed", changes: [
    { path: "a.ts" }, { path: "b.ts" }, { path: "a.ts" }, { path: "c.ts" },
  ] });
  codex.item({ type: "mcpToolCall", id: "connector", server: "docs", tool: "search", status: "failed",
    error: { message: "Connection lost" } });
  codex.item({ type: "dynamicToolCall", id: "dynamic", tool: "lane_read", status: "failed" });
  expect(timeline.rows.map(({ tool }) => tool?.failure)).toEqual([
    { kind: "failed", reason: "The step failed." },
    { kind: "failed", reason: "Connection lost" },
    { kind: "failed", reason: "The step failed." },
  ]);
  expect(timeline.rows[0]?.tool).toMatchObject({ action: "edit", fileCount: 3 });
});

test("live Stop replaces a bare failure only after confirmation and preserves completed outcomes", () => {
  const { timeline, codex } = fresh();
  const turnId = "turn-1";
  const item = { type: "commandExecution", command: "sleep 60" };
  codex.item({ ...item, id: "sleep", status: "inProgress" }, turnId);
  codex.item({ ...item, id: "sleep", status: "failed" }, turnId);
  codex.item({ ...item, id: "exit", status: "failed", exitCode: 1 }, turnId);
  codex.item({ ...item, id: "done", status: "completed" }, turnId);
  codex.item({ type: "mcpToolCall", id: "connector", status: "failed", error: { message: "Connection lost" } }, turnId);
  expect(timeline.rows[0]?.tool?.failure?.kind).toBe("failed");
  timeline.stopTools(turnId, codex.unfinishedSteps);
  expect(timeline.rows.map(({ tool }) => tool?.failure?.kind)).toEqual(["stopped", "exit", undefined, "failed"]);
});

test("user messages show only in a replay; reroutes, errors and compaction are notices", () => {
  const { timeline, codex } = fresh();
  const user = { type: "userMessage", id: "u1", content: [{ type: "text", text: "hello", text_elements: [] }] };
  codex.item(user, "t1");
  expect(timeline.rows).toEqual([]);
  codex.item(user, "t1", true);
  expect(timeline.rows.at(-1)).toMatchObject({ role: "user", text: "hello" });
  codex.rerouted({ fromModel: "gpt-a", toModel: "gpt-b" }, "t1");
  codex.error({ error: { message: "rate limited" }, willRetry: true }, "t1");
  codex.error({ error: { message: "stream closed" }, willRetry: false }, "t1");
  codex.item({ type: "contextCompaction", id: "c1", completedAtMs: 9 }, "t1");
  expect(timeline.rows.filter((row) => row.role === "notice").map((row) => row.text)).toEqual([
    "This turn ran on gpt-b instead of gpt-a.", "Codex reported an error: stream closed",
    "Conversation compacted",
  ]);
  codex.item({ type: "contextCompaction", id: "c1", completedAtMs: 9 }, "t1", true);
  expect(timeline.rows.filter(({ compaction }) => compaction)).toEqual([
    expect.objectContaining({ id: "compact:c1", compaction: {} }),
  ]);
});

test("commandText falls back to the raw command and keeps ordinary comments", () => {
  expect(commandText({ command: "echo hi # not a marker" })).toBe("echo hi # not a marker");
});

test("a long Codex command marks the end of its bounded excerpt", () => {
  const { timeline, codex } = fresh();
  codex.item({ type: "commandExecution", id: "long", command: "echo " + "x".repeat(2000), status: "completed" });
  const command = timeline.rows.at(-1)?.tool?.command;
  expect(command).toHaveLength(1200);
  expect(command?.endsWith("…")).toBe(true);
});

test("a parsed command keeps the provider target, exit and output tail in live and saved steps", () => {
  const { timeline, codex } = fresh();
  const replay = fresh();
  const item = { type: "commandExecution", id: "exec-step", command: "cat src/total.ts",
    commandActions: [{ type: "read", command: "cat src/total.ts", name: "total.ts", path: "src/total.ts" }] };
  codex.item({ ...item, status: "inProgress" }, "turn-1");
  expect(timeline.rows.at(-1)?.tool).toMatchObject({ description: "Read src/total.ts", action: "read", status: "running" });
  const result = { ...item, status: "completed", exitCode: 1,
    aggregatedOutput: "Unimportant heading\n".repeat(150) + "Error: File moved\n" };
  codex.item(result, "turn-1");
  replay.codex.item(result, "turn-1", true);
  const tool = timeline.rows.at(-1)?.tool;
  expect(tool).toMatchObject({ command: item.command, failure: { kind: "exit", reason: "Exit code 1: Error: File moved" } });
  expect(tool?.omittedLines).toBeGreaterThan(0);
  expect(tool?.output?.endsWith("Error: File moved\n")).toBe(true);
  expect(replay.timeline.rows.at(-1)?.tool).toEqual(tool);
});

test("a provider omission is recorded even when the remaining Codex text fits inline", () => {
  const { timeline, codex } = fresh();
  codex.item({ type: "commandExecution", id: "clipped", command: "check", status: "completed",
    aggregatedOutput: "begin\n... command output truncated for persistence ...\nend" }, "turn-1", true);
  expect(timeline.rows.at(-1)?.tool).toMatchObject({ partial: true, output: expect.stringContaining("end") });
});

test("a request Codex's own review decided marks its row as reviewed automatically", () => {
  const { timeline, codex } = fresh();
  codex.item({ type: "commandExecution", id: "exec-9", command: "ls", status: "inProgress" }, "turn-1");
  codex.reviewed({ targetItemId: "exec-9", review: { status: "approved" } }, "turn-1");
  expect(timeline.rows.at(-1)).toMatchObject({ id: "tool:exec-9", approval: { state: "allowed", automatic: true, tool: "Shell" } });
  codex.reviewed({ targetItemId: "exec-9", review: { status: "inProgress" } }, "turn-1");
  expect(timeline.rows.at(-1)?.approval?.state).toBe("allowed");
});

test("a hunk line that starts with --- or +++ is a changed line, not a header", async () => {
  const { diffSide } = await import("../src/agents/codex/runtime.ts");
  const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,4 @@\n keep\n---removed content\n--- comment\n+++added content\n+ordinary";
  expect(diffSide(diff, "-")).toBe("keep\n--removed content\n-- comment");
  expect(diffSide(diff, "+")).toBe("keep\n++added content\nordinary");
});

// Codex gives a prompt and a notice another id when the history is read again; a reply and a tool row keep theirs.
test("a kept notice goes back under the reply it stood after when the history is read again, once, and never without that reply", () => {
  const live = new Timeline(() => 0);
  live.reply("msg-1", "Done.", false, "turn-1");
  live.notice("Codex compacted the conversation's context.");
  live.user("command-2", "And now?", "turn-2");
  const kept = [live.keptNotice("First line."), live.keptNotice("Second line.")];
  const read = new Timeline(() => 0);
  read.reply("msg-1", "Done.", false, "turn-1");
  read.user("item-2", "And now?", "turn-2");
  read.restore(kept);
  read.restore(kept);
  expect(read.rows.map(({ text }) => text)).toEqual(["Done.", "First line.", "Second line.", "And now?"]);
  const later = new Timeline(() => 0);
  later.reply("msg-2", "More.", false, "turn-2");
  later.restore(kept);
  expect(later.rows.map(({ text }) => text)).toEqual(["More."]);
});
