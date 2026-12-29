import type { Database } from "bun:sqlite";
import { is } from "valibot";
import { IdSchema, type Lane } from "../../../../packages/contracts/src/index.ts";
import { LINE_UNITS, laneState, reportKind, statusToken, type LaneFacts } from "./report.ts";

// A closed lane stays in the browser feed only while Lanehouse could remove its worktree, newest first.
export const CLOSED_LANES_CAP = 16;
// The SQL test for a worktree that keeps its closed lane: one Lanehouse made, still there or found gone
// (canRemoveWorktree). Used by the feed and by the session prune, so the two keep the same lanes.
export const KEPT_LANE_WORKTREE = `json_extract(worktrees.body, '$.origin') = 'lanehouse'
  AND json_extract(worktrees.body, '$.state') IN ('ready', 'missing')`;
// Old report lines start with STATUS. New rows can hold both the current report and the next finished turn.
export const REPORT_LINE_SQL = `CASE WHEN json_valid(links.report_line)
  THEN json_extract(links.report_line, '$.line') ELSE links.report_line END`;

// The lanes module's own rows: agent identities (and, later in this module, the agent tree). The store owns the
// database; this class only holds the SQL.
export class LaneState {
  constructor(private readonly db: Database) {}

  identityDigest(agentId: string): string | undefined {
    return this.db.query<{ digest: string }, [string]>(
      "SELECT token_digest AS digest FROM agent_identities WHERE agent_id = ?").get(agentId)?.digest;
  }

  saveIdentity(agentId: string, digest: string) {
    this.db.run(`INSERT INTO agent_identities (agent_id, token_digest) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET token_digest = excluded.token_digest`, [agentId, digest]);
  }

  // The agent this digest belongs to, only while its session is open.
  identityAgent(digest: string): string | undefined {
    return this.db.query<{ agentId: string }, [string]>(`
      SELECT identities.agent_id AS agentId FROM agent_identities identities
      JOIN agents ON agents.id = identities.agent_id
      JOIN sessions ON sessions.id = agents.session_id
      WHERE identities.token_digest = ? AND sessions.closed_at IS NULL`).get(digest)?.agentId;
  }

  openIdentities(): string[] {
    return this.db.query<{ agentId: string }, []>(`
      SELECT identities.agent_id AS agentId FROM agent_identities identities
      JOIN agents ON agents.id = identities.agent_id
      JOIN sessions ON sessions.id = agents.session_id
      WHERE sessions.closed_at IS NULL`).all().map((row) => row.agentId);
  }

  closedIdentities(): string[] {
    return this.db.query<{ agentId: string }, []>(`
      SELECT identities.agent_id AS agentId FROM agent_identities identities
      JOIN agents ON agents.id = identities.agent_id
      JOIN sessions ON sessions.id = agents.session_id
      WHERE sessions.closed_at IS NOT NULL`).all().map((row) => row.agentId);
  }

  dropIdentity(agentId: string) {
    this.db.run("DELETE FROM agent_identities WHERE agent_id = ?", [agentId]);
  }

  link(agentId: string): LaneLink | undefined {
    const row = this.db.query<LaneLink, [string]>(`${LINK_COLUMNS} WHERE agent_id = ?`).get(agentId);
    return row ? readLink(row) : undefined;
  }

  // The project's lanes, oldest first.
  links(projectId: string): LaneLink[] {
    return this.db.query<LaneLink, [string]>(`${LINK_COLUMNS} WHERE project_id = ? ORDER BY started_at, agent_id`)
      .all(projectId).map(readLink);
  }

  // Every lane whose session is still open (for the startup reconcile).
  openLinks(): LaneLink[] {
    return this.db.query<LaneLink, []>(`${LINK_COLUMNS} WHERE agent_id IN (
      SELECT agents.id FROM agents JOIN sessions ON sessions.id = agents.session_id WHERE sessions.closed_at IS NULL)`).all().map(readLink);
  }

  restartLinks() {
    return this.db.query<LaneLink, []>(`${LINK_COLUMNS} WHERE CASE WHEN json_valid(report_line)
      THEN json_array_length(report_line, '$.restartReports') > 0 END`).all().map(readLink);
  }

  saveRestartReports(agentId: string, reports: RestartReport[]) {
    this.db.run(`UPDATE agent_links SET report_line = json_set(CASE WHEN json_valid(report_line)
      THEN report_line ELSE json_object('line', report_line) END, '$.restartReports', json(?)) WHERE agent_id = ?`,
    [JSON.stringify(reports), agentId]);
  }

  saveLink(link: Pick<LaneLink, "agentId" | "parentAgentId" | "projectId" | "provider" | "role" | "taskFile" | "startedAt">) {
    this.db.run(`INSERT INTO agent_links (agent_id, parent_agent_id, project_id, provider, role, task_file, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [link.agentId, link.parentAgentId, link.projectId, link.provider, link.role, link.taskFile, link.startedAt]);
  }

  // 1 for a lane a lead started, 2 for a lane another lane started. Read from the parent link, never stored. A lane
  // whose parent's record is gone counts as 2, so a third level can never appear.
  depth(link: Pick<LaneLink, "parentAgentId">): 1 | 2 {
    return link.parentAgentId && !this.link(link.parentAgentId) ? 1 : 2;
  }

  // Only a Claude chat lane at depth 1 starts lanes. A Codex lane cannot start lanes, and
  // Full access, which can, does not change the rule. The lane commands and the role notice both ask here.
  startsLanes(link: Pick<LaneLink, "parentAgentId" | "provider">, profile: string | undefined) {
    return link.provider === "claude" && profile === "conversation" && this.depth(link) === 1;
  }

  // A lane made project lead stops being a lane: it leads, and the lanes it started are then a lead's lanes.
  dropLink(agentId: string) {
    this.db.run("DELETE FROM agent_links WHERE agent_id = ?", [agentId]);
  }

  // Everything a lane's state is computed from, read from the database in one query. The lane commands and the
  // browser feed both use it, so they cannot disagree. "Pending" is the agent's saved status, written in the same
  // transaction as the approval or question row.
  facts(agentId: string): LaneFacts | undefined {
    const row = this.db.query<FactsRow, [string]>(`${FACTS_COLUMNS} WHERE links.agent_id = ?`).get(agentId);
    return row ? laneFacts(row) : undefined;
  }

  // The browser feed's lane rows: every open lane, and the closed lanes whose worktree Lanehouse could still remove. The state comes from the same
  // facts and order as the lane commands.
  rows(): Lane[] {
    // Open lanes are found from the lanes themselves (agent_links), so an open chat's ended agents are
    // never walked; closed lanes walk the sessions index newest first, LIMIT 16, bounded by the 30-day prune. There is
    // no agent_links index for these two walks. The rest are primary-key lookups.
    const open = this.db.query<LaneRowData, []>(`${ROW_SELECT} ${OPEN_ROW_FROM} WHERE sessions.closed_at IS NULL`).all()
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
    const closed = this.db.query<LaneRowData, [number]>(`${ROW_SELECT} ${ROW_FROM}
      WHERE sessions.closed_at IS NOT NULL AND ${KEPT_LANE_WORKTREE}
      ORDER BY sessions.closed_at DESC LIMIT ?`).all(CLOSED_LANES_CAP);
    return [...open, ...closed].map(laneRow);
  }

  // Open lanes whose last turn has ended with no report saved for it yet: the reports to write now.
  unreported(): string[] {
    // From the lanes, with key lookups, kept to open sessions.
    return this.db.query<{ agentId: string }, []>(`SELECT links.agent_id AS agentId FROM agent_links links
      CROSS JOIN agents CROSS JOIN sessions CROSS JOIN protocol_chats chats
      WHERE agents.id = links.agent_id AND sessions.id = agents.session_id
        AND (sessions.closed_at IS NULL OR CASE WHEN json_valid(links.report_line)
          THEN json_extract(links.report_line, '$.finished.held') = 1 END)
        AND chats.agent_id = links.agent_id AND (
          (chats.turn_id IS NOT NULL AND chats.outcome IN ('completed', 'failed', 'cancelled') AND links.report_turn_id IS NOT chats.turn_id)
          OR CASE WHEN json_valid(links.report_line) THEN json_extract(links.report_line, '$.finished.overlap') = 1
            AND links.report_turn_id IS NOT json_extract(links.report_line, '$.finished.turnId') END)`)
      .all().map((row) => row.agentId);
  }

  // Open lanes whose newest report has a STATUS line the chat that hears them has not heard: sent after a restart.
  unheard(): string[] {
    return this.db.query<{ agentId: string }, []>(`SELECT links.agent_id AS agentId FROM agent_links links
      CROSS JOIN agents CROSS JOIN sessions
      WHERE agents.id = links.agent_id AND sessions.id = agents.session_id
        AND (sessions.closed_at IS NULL OR CASE WHEN json_valid(links.report_line)
          THEN json_type(links.report_line, '$.deliverAfterClose') = 'text' END)
        AND (${REPORT_LINE_SQL}) IS NOT NULL AND links.report_turn_id IS NOT links.heard_turn_id`).all().map((row) => row.agentId);
  }

  // The hearing chat heard the report of this turn. Written inside store.write.
  saveHeard(agentId: string, turnId: string) {
    this.db.run(`UPDATE agent_links SET heard_turn_id = ?1, report_line = CASE
      WHEN (CASE WHEN json_valid(report_line) THEN json_extract(report_line, '$.userStop') END) = ?1
      THEN json_remove(report_line, '$.userStop') ELSE report_line END WHERE agent_id = ?2`, [turnId, agentId]);
  }

  // A stopped wake can restore the previous report. The Stop remains visible until that report is heard.
  noteWakeStop(agentId: string, turnId: string | null) {
    if (turnId) this.db.run(`UPDATE agent_links SET report_line = json_set(CASE WHEN json_valid(report_line)
      THEN report_line ELSE json_object('line', report_line) END, '$.userStop', ?) WHERE agent_id = ?`, [turnId, agentId]);
    else this.db.run(`UPDATE agent_links SET report_line = json_remove(report_line, '$.userStop')
      WHERE agent_id = ? AND json_valid(report_line)`, [agentId]);
  }

  // Whether a Codex lane's user has typed text not yet sent. Written inside store.write.
  unsentTyping(agentId: string): boolean {
    return this.db.query<{ value: number | null }, [string]>(
      "SELECT unsent_typing AS value FROM agent_links WHERE agent_id = ?").get(agentId)?.value === 1;
  }

  saveUnsentTyping(agentId: string, value: boolean) {
    this.db.run("UPDATE agent_links SET unsent_typing = ? WHERE agent_id = ?", [value ? 1 : 0, agentId]);
  }

  // Runs in the transaction that ends the turn. Keep the previous report intact until reconciliation replaces it.
  finishTurn(agentId: string, turnId: string, access: LaneAccess, report?: LaneReport,
    { overlap, userStop }: { overlap?: boolean; userStop?: boolean } = {}) {
    const prior = this.link(agentId);
    if (!prior) return;
    const held = !report?.line && prior.finished?.held && prior.finished;
    const line = JSON.stringify({ line: prior.reportLine, access: prior.reportAccess, reply: prior.reply, restartReports: prior.restartReports, ...(userStop && { userStop: turnId }),
      finished: held || { turnId, access, report, ...(overlap && report && { overlap: true }) } });
    this.db.run("UPDATE agent_links SET report_line = ? WHERE agent_id = ?", [line, agentId]);
  }

  markHeld(agentId: string) {
    this.db.run("UPDATE agent_links SET report_line = json_set(report_line, '$.finished.held', 1) WHERE agent_id = ?", [agentId]);
  }

  forgetHeldReport(agentId: string) {
    this.db.run("UPDATE agent_links SET report_line = json_remove(report_line, '$.finished') WHERE agent_id = ?", [agentId]);
  }

  closeReport(link: LaneLink, recipient?: string) {
    this.db.run("UPDATE agent_links SET report_line = json_set(report_line, '$.deliverAfterClose', ?) WHERE agent_id = ?", [recipient ?? null, link.agentId]);
    if (!recipient && link.reportTurnId) this.saveHeard(link.agentId, link.reportTurnId);
  }

  // Runs inside store.write, so the browser feed carries the change.
  saveReport(agentId: string, report: LaneReport, access?: LaneAccess) {
    const link = this.link(agentId);
    const userStop = report.report === "STOPPED" && link?.userStop === report.turnId ? report.turnId : undefined;
    const deliverAfterClose = report.report === "CHECKPOINT" && link
      ? link.deliverAfterClose === undefined ? link.finished?.held : link.deliverAfterClose : undefined;
    const restartReports = link?.restartReports?.flatMap((held): RestartReport[] => {
      if (held.id === report.turnId) return [held];
      if (report.line || held.cut || held.heard) return [];
      if (held.line) return [held];
      return held.id === link.reportTurnId && link.reportLine ? [{ ...held, line: link.reportLine, resultPath: link.resultPath }] : [];
    });
    const line = access || userStop || report.reply || deliverAfterClose || restartReports?.length
      ? JSON.stringify({ line: report.line, access, userStop, reply: report.reply, deliverAfterClose, restartReports }) : report.line;
    this.db.run(`UPDATE agent_links SET report_turn_id = ?, report = ?, report_line = ?, result_path = ?
      WHERE agent_id = ?`, [report.turnId, report.report, line, report.resultPath, agentId]);
    if (deliverAfterClose === null) this.saveHeard(agentId, report.turnId);
  }
}

export type LaneReportKind = "DONE" | "CHECKPOINT" | "BLOCKED" | "NONE" | "STOPPED";
type ReportReply = { messageId?: string; text: string };
export type LaneReport = { turnId: string; report: LaneReportKind; line: string | null; resultPath: string | null; reply?: ReportReply };
type LaneAccess = "full" | "sandboxed";
type FinishedTurn = { turnId: string; access: LaneAccess; report?: LaneReport; overlap?: true; held?: 1 };
type RestartReport = { id: string; at: string; cut?: true; commandId?: string; heard?: true; line?: string; resultPath?: string | null };
export type LaneLink = {
  restartReports?: RestartReport[];
  agentId: string; parentAgentId: string | null; projectId: string; provider: "claude" | "terminal"; role: string;
  taskFile: string | null; startedAt: string;
  reportTurnId: string | null; report: LaneReportKind | null; reportLine: string | null; resultPath: string | null;
  heardTurnId: string | null;
  userStop?: string;
  reply?: ReportReply;
  reportAccess?: LaneAccess;
  finished?: FinishedTurn;
  deliverAfterClose?: string | 1 | null;
};
function readLink(row: LaneLink): LaneLink {
  if (!row.reportLine?.startsWith("{")) return row;
  try {
    const { line, access, finished, userStop, reply, deliverAfterClose, restartReports: saved } = JSON.parse(row.reportLine) as
      { line: string | null; access?: LaneAccess; finished?: FinishedTurn; userStop?: string; reply?: ReportReply; deliverAfterClose?: string | 1 | null; restartReports?: Partial<RestartReport>[] };
    const restartReports = Array.isArray(saved) ? saved.flatMap((item) => item && is(IdSchema, item.id) ? [{
      id: item.id, at: typeof item.at === "string" ? item.at : row.startedAt,
      ...(item.cut === true && { cut: true as const }),
      ...(typeof item.line === "string" && { line: item.line, resultPath: typeof item.resultPath === "string" ? item.resultPath : null }),
      ...(item.heard === true && { heard: true as const }), ...(is(IdSchema, item.commandId) && { commandId: item.commandId }),
    }] : []) : undefined;
    return { ...row, reportLine: typeof line === "string" ? line : null, reportAccess: access, finished, userStop, reply, deliverAfterClose, restartReports };
  } catch {
    return { ...row, reportLine: null };
  }
}
const LINK_COLUMNS = `SELECT agent_id AS agentId, parent_agent_id AS parentAgentId, project_id AS projectId, provider,
  role, task_file AS taskFile, started_at AS startedAt, report_turn_id AS reportTurnId, report,
  report_line AS reportLine, result_path AS resultPath, heard_turn_id AS heardTurnId FROM agent_links`;

type FactsRow = {
  closedAt: string | null; status: string | null; turnId: string | null; outcome: LaneFacts["outcome"];
  stopped: number | null; reportTurnId: string | null; report: LaneReportKind | null;
};
// A chat lane's turn is its protocol chat's. A terminal lane (Codex) has none: its running turn is the agent's
// activeTurnId, which Lanehouse sets when it gives Codex a task and clears at the turn end (notify), and its last
// ended turn is the saved report's. A terminal lane whose turn ended with no report at all (exited, or interrupted
// before its first report) is stopped; one that exits mid-turn
// gets a STOPPED report (lanes/service.ts), so it is stopped by its report.
const TURN_COLUMNS = `CASE WHEN links.provider = 'terminal'
    THEN COALESCE(json_extract(agents.body, '$.activeTurnId'), links.report_turn_id) ELSE chats.turn_id END AS turnId,
  CASE WHEN links.provider = 'terminal' THEN CASE
      WHEN json_extract(agents.body, '$.activeTurnId') IS NOT NULL THEN 'running'
      WHEN links.report_turn_id IS NOT NULL THEN 'completed' END
    ELSE chats.outcome END AS outcome,
  CASE WHEN links.provider = 'terminal'
    THEN json_extract(agents.body, '$.activeTurnId') IS NULL AND links.report_turn_id IS NULL
    ELSE chats.stopped END AS stopped`;
const FACTS_COLUMNS = `SELECT sessions.closed_at AS closedAt, json_extract(agents.body, '$.status.value') AS status,
  ${TURN_COLUMNS}, links.report_turn_id AS reportTurnId, links.report AS report
  FROM agent_links links
  JOIN agents ON agents.id = links.agent_id
  JOIN sessions ON sessions.id = agents.session_id
  LEFT JOIN protocol_chats chats ON chats.agent_id = links.agent_id`;

function laneFacts(row: FactsRow): LaneFacts {
  return {
    closed: row.closedAt !== null, turnId: row.turnId, outcome: row.outcome ?? null, stopped: !!row.stopped,
    pending: row.status === "waiting_approval" || row.status === "waiting_question",
    report: { turnId: row.reportTurnId, kind: row.report },
  };
}

type LaneRowData = FactsRow & {
  id: string; sessionId: string; projectId: string; worktreeId: string; parentAgentId: string | null; title: string;
  role: string; provider: "claude" | "terminal"; startedAt: string; reportLine: string | null; resultPath: string | null;
  userStop: string | null;
};
// The parent is sent while it means something to the page: a lane, open or closed, or an open chat. A closed chat
// that was no lane (a former lead) is left out, so a page never takes it for a closed parent lane.
const ROW_SELECT = `SELECT links.agent_id AS id, agents.session_id AS sessionId, links.project_id AS projectId,
  agents.worktree_id AS worktreeId,
  CASE WHEN EXISTS (SELECT 1 FROM agent_links parents WHERE parents.agent_id = links.parent_agent_id)
    OR EXISTS (SELECT 1 FROM agents starters CROSS JOIN sessions started ON started.id = starters.session_id
      WHERE starters.id = links.parent_agent_id AND started.closed_at IS NULL)
    THEN links.parent_agent_id END AS parentAgentId,
  json_extract(sessions.body, '$.title') AS title, links.role AS role, links.provider AS provider,
  links.started_at AS startedAt, (${REPORT_LINE_SQL}) AS reportLine, links.result_path AS resultPath,
  CASE WHEN json_valid(links.report_line) THEN json_extract(links.report_line, '$.userStop') END AS userStop,
  sessions.closed_at AS closedAt, json_extract(agents.body, '$.status.value') AS status,
  ${TURN_COLUMNS}, links.report_turn_id AS reportTurnId, links.report AS report`;
// Lanes first, then key lookups; CROSS JOIN keeps that order.
const OPEN_ROW_FROM = `FROM agent_links links
  CROSS JOIN agents ON agents.id = links.agent_id
  CROSS JOIN sessions ON sessions.id = agents.session_id
  CROSS JOIN worktrees ON worktrees.id = agents.worktree_id
  LEFT JOIN protocol_chats chats ON chats.agent_id = links.agent_id`;
// Sessions first (walked by sessions_by_closed_at), then key lookups; CROSS JOIN keeps that order.
const ROW_FROM = `FROM sessions
  CROSS JOIN agents ON agents.session_id = sessions.id
  CROSS JOIN agent_links links ON links.agent_id = agents.id
  CROSS JOIN worktrees ON worktrees.id = agents.worktree_id
  LEFT JOIN protocol_chats chats ON chats.agent_id = links.agent_id`;

function laneRow(row: LaneRowData): Lane {
  const report = currentReport(row);
  const resultPath = row.resultPath && visible(row.resultPath);
  const state = laneState(laneFacts(row));
  const stoppedByUser = !row.closedAt && row.outcome !== "running" && row.userStop !== null && row.userStop === row.turnId;
  return {
    id: row.id, sessionId: row.sessionId, projectId: row.projectId, worktreeId: row.worktreeId,
    ...(row.parentAgentId && { parentAgentId: row.parentAgentId }),
    title: row.title, role: row.role, provider: row.provider, state,
    ...(stoppedByUser && { stoppedByUser: true as const }),
    ...(report && { report: { kind: report.kind, word: shownWord(report.line, report.kind),
      line: visible(report.line), ...(resultPath && { resultPath }) } }),
    startedAt: row.startedAt, ...(row.closedAt && { closedAt: row.closedAt }),
  };
}

// Only the current turn's report, as the lane commands show it; NONE and STOPPED are states, not reports.
function currentReport(row: LaneRowData): { kind: "DONE" | "CHECKPOINT" | "BLOCKED"; line: string } | undefined {
  if (row.reportTurnId === null || row.reportTurnId !== row.turnId || !row.reportLine) return undefined;
  const kind = row.report;
  if (kind !== "DONE" && kind !== "CHECKPOINT" && kind !== "BLOCKED") return undefined;
  return { kind, line: row.reportLine };
}

// The STATUS word to show. A line saved before protocol 25 was clipped as a whole, so its word may be missing or cut:
// the saved kind is then the word. Only the parsed status token is judged, never a word in the
// description: its spelling must map to the saved kind, and it counts as cut only when it ends a full-width line
// and is a prefix of the kind, the only words the protocol-24 parser wrote.
function shownWord(line: string, kind: "DONE" | "CHECKPOINT" | "BLOCKED") {
  const status = statusToken(line);
  if (!status || reportKind(status.word) !== kind) return kind;
  const cut = line.length >= LINE_UNITS && status.rest.trim() === "" && kind.startsWith(status.word);
  return cut ? kind : status.word;
}

// Text a lane wrote, made safe for one line on the wire.
function visible(text: string) {
  return text.replace(/[\x00-\x1f\x7f]/gu, " ");
}
