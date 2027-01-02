import { basename, join } from "node:path";
import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import type { StateStore } from "../store.ts";
import type { UnexpectedEnd } from "../agents/chat-core.ts";
import { CODEX_COMMITS_TEXT, CODEX_LEAD_ACCESS_TEXT, CUT_CAUSE_TEXT, CUT_WAKE_TEXT, FULL_ACCESS_LANE_TEXT, LANE_TEXT, LAST_WAKE_TEXT, LEAD_ENDED_TEXT, LEAD_TEXT, MAY_START_LANES_TEXT, NO_LANES_TEXT, REPORTS_TEXT, WAKE_TEXT } from "./texts.ts";

// A chat's role is Lanehouse data. A chat starts with none; a lane is a chat a lead started (lanes/).
export type Role = { kind: "none" } | { kind: "lead"; projectId: string; revision: number }
  | { kind: "lane"; projectId: string; role: string; parentAgentId: string | null };
export type RoleKind = Role["kind"];
// The last role notice a chat was given: none (it was told it no longer leads) or lead at a revision.
// A chat that loses the lead before it heard it led is recorded as lead too, so it still hears the not-lead notice.
export type Told = { role: RoleKind; projectId: string | null; revision: number };
// `base` is the record `due` read (null: none), which a delivery checks before it saves `told`.
export type Notice = { text: string; told: Told; base: Told | null };
// Old role receipts used bit 52 for Full access. Bit 51 records delivery in a native-mode launch.
export const FULL_ACCESS_REVISION = 2 ** 52;
export const NATIVE_MODE_REVISION = 2 ** 51;

export function roleReceiptMarker(revision: number) {
  return revision >= FULL_ACCESS_REVISION ? FULL_ACCESS_REVISION
    : revision >= NATIVE_MODE_REVISION ? NATIVE_MODE_REVISION : 0;
}

// Which notice is due. `again` is after a compaction, whose summary may have dropped the last notice:
// a lead hears its role again, and a chat that was told anything hears its current state.
export function dueNotice(current: Role, told: Told | undefined, again = false): RoleKind | undefined {
  // A lane is told once, and again after a compaction or in a fresh conversation (whose told record is dropped).
  if (current.kind === "lane") return again || told?.role !== "lane" ? "lane" : undefined;
  if (current.kind === "lead") {
    const same = told?.role === "lead" && told.projectId === current.projectId && told.revision === current.revision;
    return again || !same ? "lead" : undefined;
  }
  if (told?.role === "lead" || (again && told?.projectId)) return "none";
}

// Prompts the CLI makes itself (task notifications, wakeups, polled events); only the user's prompt takes a notice.
const MACHINE_SOURCES = new Set(["system", "loop_wakeup", "schedule_wakeup", "poll_event"]);

// Whether a UserPromptSubmit hook call is for the user's prompt this chat sent: its session, not a machine source,
// and, where the CLI leaves the source out, the same text that was sent.
export function isUserPrompt(input: HookInput, sessionId: string, sent: string | undefined) {
  if (input.hook_event_name !== "UserPromptSubmit" || input.session_id !== sessionId) return false;
  // A subagent's prompt (agent_id is set only inside one) is never the user's message.
  if (input.agent_id) return false;
  if (input.source === undefined) return sent !== undefined && input.prompt === sent;
  return !MACHINE_SOURCES.has(input.source);
}

// `cli` is the command the lead runs: the server's own shim, by path, so another `lanehouse` on the PATH is never
// the one that answers.
export function renderLead(input: { root: string; revision: number; codex?: boolean }, cli = "lanehouse") {
  return fill(LEAD_TEXT, { project: projectName(input.root), root: input.root, revision: String(input.revision), lanehouse: cli,
    reports: REPORTS_TEXT, access: input.codex ? CODEX_LEAD_ACCESS_TEXT : "" });
}

export function renderLeadEnded(input: { root?: string; revision: number; newLead?: string }) {
  const reason = input.newLead ? `"${singleLine(input.newLead)}" leads it now` : "it was stopped in the app";
  return fill(LEAD_ENDED_TEXT, {
    project: input.root ? projectName(input.root) : "unknown", revision: String(input.revision), reason,
  });
}

// `depth` 2 is a lane another lane started; `startsLanes` is a lane that may start its own. `codex` is a Codex lane.
export function renderLane(input: { role: string; root: string; lead?: string; worktree: string; depth?: 1 | 2; startsLanes?: boolean;
  codex?: boolean; fullAccess?: boolean }, cli = "lanehouse") {
  return fill(LANE_TEXT, { starter: input.depth === 2 ? "the lane" : "its lead", commits: input.codex ? CODEX_COMMITS_TEXT : input.fullAccess ? FULL_ACCESS_LANE_TEXT : "",
    lanes: input.startsLanes ? fill(MAY_START_LANES_TEXT, { lanehouse: cli, reports: REPORTS_TEXT }) : NO_LANES_TEXT,
    role: singleLine(input.role), project: projectName(input.root),
    lead: input.lead ? singleLine(input.lead) : "unknown", worktree: input.worktree });
}

// A lane's report as the next message of the chat that hears it. What the lane wrote stays on one line each.
// A turn with no STATUS line that failed or a restart cut (`cause`) says so instead.
export function renderWake(input: { id: string; title: string; line: string; resultPath: string | null; last: boolean }
  | { id: string; title: string; cause: UnexpectedEnd; last: boolean }, stateDir: string) {
  const text = "cause" in input
    ? fill(CUT_WAKE_TEXT, { id: input.id, title: singleLine(input.title),
      cause: typeof input.cause === "string" ? CUT_CAUSE_TEXT[input.cause] : plain(input.cause.detail).replace(/\.$/u, ""),
      lanehouse: shimWord(stateDir) })
    : fill(WAKE_TEXT, { id: input.id, title: singleLine(input.title), line: plain(input.line),
      result: input.resultPath ? `\nResult: ${plain(input.resultPath)}` : "", lanehouse: shimWord(stateDir) });
  return input.last ? `${text}\n${fill(LAST_WAKE_TEXT, { lanehouse: shimWord(stateDir) })}` : text;
}

export const plain = (text: string) => text.replace(/(?:(?![\u200c\u200d])[\s\p{Cc}\p{Cf}])+/gu, " ").trim();
export function projectName(root: string) { return singleLine(basename(root) || root); }

function singleLine(text: string) { return text.replace(/"/gu, "").replace(/\s+/gu, " ").trim().slice(0, 120); }

function fill(template: string, values: Record<string, string>) {
  return template.replace(/\{(\w+)\}/gu, (match, key: string) => values[key] ?? match);
}

// Delivery bookkeeping on the store: what the chat should hear now, and what it was last told.
export class RoleNotices {
  constructor(private readonly store: StateStore) {}

  role(agentId: string): Role {
    const lead = this.store.leadRole(agentId);
    if (lead) return { kind: "lead", ...lead };
    const link = this.store.lanes.link(agentId);
    return link ? { kind: "lane", projectId: link.projectId, role: link.role, parentAgentId: link.parentAgentId }
      : { kind: "none" };
  }

  // The notice due for this chat, or undefined. Pure read: nothing is recorded until `save`.
  due(agentId: string, again = false, fullAccess = false): Notice | undefined {
    const current = this.role(agentId);
    const base = this.store.roleTold(agentId);
    const marker = roleReceiptMarker(base?.revision ?? 0);
    const told = base && { ...base, revision: base.revision - marker };
    const kind = dueNotice(current, told, again);
    const notice = (text: string, record: Told): Notice => ({
      text, told: { ...record, revision: record.revision + marker }, base: base ?? null,
    });
    if (kind === "lead" && current.kind === "lead") {
      const project = this.store.projectLeadState(current.projectId);
      if (!project) return;
      return notice(renderLead({ root: project.root, revision: current.revision,
        codex: this.store.get("agent", agentId)?.profile === CODEX_PROFILE }, this.shim()),
        { role: "lead", projectId: current.projectId, revision: current.revision });
    }
    if (kind === "lane" && current.kind === "lane") {
      const project = this.store.get("project", current.projectId);
      const agent = this.store.get("agent", agentId);
      const worktree = agent && this.store.get("worktree", agent.worktreeId);
      if (!project || !worktree) return;
      const parent = current.parentAgentId ? this.store.get("agent", current.parentAgentId) : undefined;
      const lead = parent && this.store.get("session", parent.sessionId)?.title;
      const link = this.store.lanes.link(agentId)!;
      return notice(renderLane({ role: current.role, root: project.root, lead, worktree: worktree.root,
        depth: this.store.lanes.depth(link), startsLanes: this.store.lanes.startsLanes(link, agent.profile),
        codex: agent.profile === CODEX_PROFILE, fullAccess }, this.shim()),
        { role: "lane", projectId: current.projectId, revision: 0 });
    }
    if (kind === "none") {
      const projectId = told?.projectId ?? null;
      const project = projectId ? this.store.projectLeadState(projectId) : undefined;
      const revision = project?.revision ?? told?.revision ?? 0;
      return notice(renderLeadEnded({ root: project?.root, revision, newLead: project?.leadTitle }),
        { role: "none", projectId, revision });
    }
  }

  private shim() { return shimWord(this.store.directory); }

  // `base`: save only if the record is still what `due` read (see StateStore.saveRoleTold).
  save(agentId: string, told: Told, base?: Told | null) { return this.store.saveRoleTold(agentId, told, base); }
}

// CODEX_CHAT_PROFILE.id. commands.ts reaches this file through the chat runtimes, so it is repeated here to keep
// imports one-way; lanes-commit.test.ts checks that a Codex lane really hears the commit line.
const CODEX_PROFILE = "codex-chat";

// The server's own `lanehouse`, by path.
export function shimWord(stateDir: string) { return shellWord(join(stateDir, "bin", "lanehouse")); }

// A path as one shell word: as is when it is plain, else single-quoted.
function shellWord(path: string) { return /^[\w./-]+$/u.test(path) ? path : `'${path.replace(/'/gu, `'\\''`)}'`; }
