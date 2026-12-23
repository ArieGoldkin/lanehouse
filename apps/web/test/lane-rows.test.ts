import { expect, test } from "bun:test";
import type { ChatEntry, Lane } from "@lanehouse/contracts";
import { threadRows } from "../src/chats/conversation.ts";
import { lanesStartedBy, placeLaneRows } from "../src/chats/lane-rows.ts";
import type { ChatProject } from "../src/chats/model.ts";

// One row per lane in the lead's thread, placed by the lane's start among the entries' times.
const entry = (id: string, at: string | undefined, role: ChatEntry["role"] = "user", turnId?: string) =>
  ({ id, role, text: id, ...(at && { at: `2026-12-13T12:${at}:00.000Z` }), ...(turnId && { turnId }),
    ...(role === "tool" && { tool: { name: "Bash", status: "completed" } }) }) as unknown as ChatEntry;
const lane = (id: string, minute: string) =>
  ({ id, sessionId: `s-${id}`, startedAt: `2026-12-13T12:${minute}:00.000Z` }) as unknown as Lane;
const order = (rows: ReturnType<typeof placeLaneRows>) => rows.map((row) => row.kind === "lane" ? `lane ${row.lane.id}` : row.id);

test("a lane's row goes after the last entry from before it started", () => {
  const rows = threadRows([entry("ask", "00"), entry("t1", "01", "tool", "turn"), entry("t2", "03", "tool", "turn"), entry("reply", "05", "assistant")]);
  // The two tool rows are one work row, timed by its first step (12:01): both lanes start after it.
  expect(order(placeLaneRows(rows, [lane("b", "04"), lane("a", "02")]))).toEqual(["ask", "t1", "lane a", "lane b", "reply"]);
});

test("a lane older than the loaded page is at the top; one newer than every entry is at the end", () => {
  const rows = threadRows([entry("ask", "10"), entry("reply", "20", "assistant")]);
  expect(order(placeLaneRows(rows, [lane("late", "30"), lane("early", "01")]))).toEqual(["lane early", "ask", "reply", "lane late"]);
});

test("an entry with no time never moves a lane; no lanes leave the rows as they are", () => {
  const rows = threadRows([entry("ask", "10"), entry("notice", undefined, "notice"), entry("reply", "20", "assistant")]);
  expect(order(placeLaneRows(rows, [lane("mid", "15")]))).toEqual(["ask", "notice", "lane mid", "reply"]);
  expect(placeLaneRows(rows, [])).toEqual(rows);
});

test("only the lead's own room gets rows, for the lanes its agent started, open or kept closed", () => {
  const mine = { id: "mine", parentAgentId: "lead-agent" } as unknown as Lane;
  const kept = { id: "kept", parentAgentId: "lead-agent", state: "closed" } as unknown as Lane;
  const other = { id: "other", parentAgentId: "someone-else" } as unknown as Lane;
  const project = { leadChat: { id: "lead-chat" }, lanes: [{ lane: mine }, { lane: other }], closedLanes: [{ lane: kept }] } as unknown as ChatProject;
  expect(lanesStartedBy(project, "lead-chat", "lead-agent").map(({ id }) => id)).toEqual(["mine", "kept"]);
  expect(lanesStartedBy(project, "plain-chat", "lead-agent")).toEqual([]);
  expect(lanesStartedBy(project, "lead-chat", undefined)).toEqual([]);
});

// Times are compared as instants. "12:00:01Z" sorts before "12:00:00.500Z" as text, but is later.
test("a whole-second time and a millisecond time are compared as instants", () => {
  const at = (stamp: string) => ({ id: stamp, role: "user", text: stamp, at: stamp }) as unknown as ChatEntry;
  const rows = threadRows([at("2026-12-13T12:00:00.500Z"), at("2026-12-13T12:00:01.500Z")]);
  const whole = { id: "whole", sessionId: "s", startedAt: "2026-12-13T12:00:01Z" } as unknown as Lane;
  expect(order(placeLaneRows(rows, [whole]))).toEqual(["2026-12-13T12:00:00.500Z", "lane whole", "2026-12-13T12:00:01.500Z"]);
  const lanes = [{ id: "b", startedAt: "2026-12-13T12:00:01Z" }, { id: "a", startedAt: "2026-12-13T12:00:00.900Z" }] as unknown as Lane[];
  expect(order(placeLaneRows([], lanes))).toEqual(["lane a", "lane b"]);
});

// Date.parse keeps milliseconds only; finer digits break the tie.
test("times that tie to the millisecond order by their finer digits, both ways", () => {
  const at = (stamp: string) => ({ id: stamp, role: "user", text: stamp, at: stamp }) as unknown as ChatEntry;
  const lane = (startedAt: string) => ({ id: "fine", sessionId: "s", startedAt }) as unknown as Lane;
  const rows = threadRows([at("2026-12-13T12:00:00.500Z"), at("2026-12-13T12:00:00.500002Z")]);
  expect(order(placeLaneRows(rows, [lane("2026-12-13T12:00:00.500001Z")])))
    .toEqual(["2026-12-13T12:00:00.500Z", "lane fine", "2026-12-13T12:00:00.500002Z"]);
  expect(order(placeLaneRows(threadRows([at("2026-12-13T12:00:00.500001Z")]), [lane("2026-12-13T12:00:00.500Z")])))
    .toEqual(["lane fine", "2026-12-13T12:00:00.500001Z"]);
  const lanes = [{ id: "b", startedAt: "2026-12-13T12:00:00.500001Z" }, { id: "a", startedAt: "2026-12-13T12:00:00.5Z" }] as unknown as Lane[];
  expect(order(placeLaneRows([], lanes))).toEqual(["lane a", "lane b"]);
});
