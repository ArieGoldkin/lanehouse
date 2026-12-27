import { STATUS_LINE as STATUS, statusToken } from "../../../../packages/contracts/src/index.ts";
import type { LaneReport, LaneReportKind } from "./lane-state.ts";

export { statusToken };
const RESULT = /^\s*Result:\s*(\S.*?)\s*$/u;
// Codex writes the path as a Markdown link: `[name](/path)`, or `[name](</path (x).md>)`.
const LINK = /^\[[^\]]*\]\((?:<([^<>]+)>|([^()"]+))(?:"[^"]*")?\)$/u;
export const LINE_UNITS = 240;

// A lane's report from its last reply: the last `STATUS: <WORD> …` line, and the last `Result: <path>` line.
// Any word is accepted; reportKind maps it, and the line keeps it as written. A reply with no STATUS line
// reports NONE ("ended without status").
export function parseReport(turnId: string, reply: string | undefined, display?: LaneReport["reply"]): LaneReport {
  let status: { kind: LaneReportKind; line: string } | undefined;
  let resultPath: string | null = null;
  for (const line of (reply ?? "").split(/\r?\n/u)) {
    const match = STATUS.exec(line);
    if (match) status = { kind: reportKind(match[1]!), line: statusLine(match[1]!, match[2]!) };
    const result = RESULT.exec(line);
    if (result) {
      const link = LINK.exec(result[1]!);
      resultPath = (link ? decoded((link[1] ?? link[2]!).trim()) : result[1]!.replace(/^`(.*)`$/u, "$1")).slice(0, 1024);
    }
  }
  const saved = display?.text ? { messageId: display.messageId, text: display.text } : undefined;
  return status ? { turnId, report: status.kind, line: status.line, resultPath, ...(saved && { reply: saved }) }
    : { turnId, report: "NONE", line: null, resultPath };
}

// A link's path may be percent-encoded; one with a stray percent sign is not.
function decoded(path: string) {
  try { return decodeURIComponent(path); } catch { return path; }
}

// A fresh STATUS line is saved normalized: "STATUS: <WORD>", then one space and the description if any. The padding
// after "STATUS:" is collapsed and only the description is clipped, so the word is always whole and a saved line can
// never end at the width limit with its word, which only a line clipped before protocol 25 does.
function statusLine(word: string, rest: string) {
  const description = rest.trim();
  return `STATUS: ${word}${description ? ` ${description}` : ""}`.slice(0, LINE_UNITS);
}

// Every word that starts with DONE is DONE, BLOCKED is BLOCKED, and every other word (NEEDS_…, CHECKPOINT, a word
// Lanehouse does not know) is CHECKPOINT: the lane waits for someone. Only these three kinds are stored.
export function reportKind(word: string): "DONE" | "CHECKPOINT" | "BLOCKED" {
  const upper = word.toUpperCase();
  if (upper.startsWith("DONE")) return "DONE";
  return upper === "BLOCKED" ? "BLOCKED" : "CHECKPOINT";
}

// The STATUS word as the lane wrote it, read back from a saved STATUS line.
export function statusWord(line: string | null | undefined): string | undefined {
  return statusToken(line)?.word;
}

export const workingReport = (line: string | null | undefined) => /^(WORKING|IN_PROGRESS)$/iu.test(statusWord(line) ?? "");

export type LaneState = "closed" | "waiting_on_you" | "working" | "starting" | "reported" | "ended_without_status" | "stopped";
export type LaneFacts = {
  closed: boolean;
  // The chat's current turn and its outcome; null before the first turn.
  turnId: string | null;
  outcome: "running" | "completed" | "failed" | "cancelled" | null;
  // The chat itself is stopped (its conversation could not go on).
  stopped: boolean;
  // A tool approval or a question waits for the user.
  pending: boolean;
  // The report saved for a turn, if any.
  report: { turnId: string | null; kind: LaneReportKind | null };
};

// The order is the rule. A closed lane is closed; a pending approval or question wins over a running turn.
export function laneState(facts: LaneFacts): LaneState {
  if (facts.closed) return "closed";
  if (facts.pending) return "waiting_on_you";
  if (facts.outcome === "running") return "working";
  if (facts.turnId === null) return facts.stopped ? "stopped" : "starting";
  if (facts.outcome === "failed" || facts.outcome === "cancelled" || facts.stopped) return "stopped";
  if (facts.report.turnId !== facts.turnId) return "working";
  switch (facts.report.kind) {
    case "DONE": case "CHECKPOINT": case "BLOCKED": return "reported";
    case "STOPPED": return "stopped";
    default: return "ended_without_status";
  }
}
