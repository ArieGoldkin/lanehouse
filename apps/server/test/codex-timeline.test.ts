import { expect, test } from "bun:test";
import { Timeline } from "../src/agents/claude/timeline.ts";
import { CodexTimeline, commandText } from "../src/agents/codex/timeline-map.ts";

const fresh = () => {
  const timeline = new Timeline(() => Date.parse("2026-12-14T12:00:00Z"));
  return { timeline, codex: new CodexTimeline(timeline) };
};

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
    "Codex compacted the conversation's context.",
  ]);
});

test("commandText falls back to the raw command and keeps ordinary comments", () => {
  expect(commandText({ command: "echo hi # not a marker" })).toBe("echo hi # not a marker");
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
