import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import * as v from "valibot";
import {
  canRemoveWorktree, CHAT_RESTART_REPORT_LIMIT, cleanChatTitle, CommandSchema, LANE_DRAFT_LIMIT, type ChatActivityFrame, type ChatPermissionMode, type Command, type Receipt, type Worktree,
} from "../../../../packages/contracts/src/index.ts";
import { CODEX_CHAT_PROFILE, type CommandContext, type CommandService } from "../commands.ts";
import { reportPromptId } from "./report-prompt.ts";
import { plain, projectName, renderWake, shimWord } from "../roles/notices.ts";
import { AUTOMATIC_PROMPT, WORKING_AGAIN_TEXT } from "../roles/texts.ts";
import type { StateStore } from "../store.ts";
import { checkWorktreeRemoval, commitLane, laneEvidence, readChanges, WorktreeError } from "../worktrees.ts";
import { jsonSize, type SavedLaneDraft, type UnexpectedEnd } from "../agents/chat-core.ts";
import type { LastReply } from "../agents/claude/timeline.ts";
import type { AgentReply, AgentVerbs, LeadAnswer, LeadPass, StartArgs } from "./api.ts";
import type { SavedQuestion } from "../agents/conversation-state.ts";
import { chatClock, type ChatClock } from "../agents/claude/port.ts";
import type { LaneLink, LaneReport } from "./lane-state.ts";
import { laneApprovalText, USER_ANSWERS_CARD } from "./lane-approvals.ts";
import { laneState, parseReport, workingReport, type LaneState } from "./report.ts";

type RestartBatch = (NonNullable<LaneLink["restartReports"]>[number] & { laneId: string })[];
const RESTART_WAIT = "This chat is waiting for the user after a restart.";
export const WAIT_DEFAULT_S = 300;
export const WAIT_MAX_S = 540;
// How often one lane's reports may wake the same chat before the user writes there, so two agents never keep each
// other awake without end.
export const WAKE_LIMIT = 10;
const CLOSE_SETTLE_MS = 10_000;
const POLL_MS = 1000;
const WORKING_REPORT_GRACE_MS = 30_000;
const LEAD_HOLD_MS = 180_000;
type LeadAsk = {
  agentId: string; id: string; lead?: string; at: number; question?: SavedQuestion;
  turnId?: string; sending?: true; heard?: true; released?: true; unlocked?: true; pass?: Pick<LeadPass, "reason" | "suggestion">;
};
// All of a lead's drafts together: they share its chat view's frame with the messages.
const DRAFTS_BYTES = 16 * 1024;
// A terminal Codex lane still open from before Codex lanes became chats runs on in its terminal only.
const TERMINAL_LANE = "this lane is a Codex terminal from an earlier Lanehouse: use its terminal, or close it";

function sameFolder(folder: string, other: string | undefined) {
  if (other === undefined) return false;
  const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  return real(folder) === real(other);
}

// Whose lanes a caller controls. The lead: every lane of its project. A lane (`parent` set): only the ones it started.
type Scope = { projectId: string; worktreeRoot: string; parent?: string };
type Lane = { link: LaneLink; sessionId: string; worktreeRoot: string };
type Commands = Pick<CommandService, "run" | "chatView" | "chatLastReply" | "chatUnexpectedEnd" | "chatBusy" | "probeFolder" | "laneSettings" | "readLaneModels" | "laneOpened" | "claudeLaneCapacity" | "discardLaneWorktree" | "codexLaneSignedOut" |
  "laneDrafts" | "setLaneDrafts" | "chatProfiles" | "chatNotice" | "chatCommitNotice" | "canInheritFullAccess" | "runningChatMode" |
  "chatLeadAnswer" | "chatStopping" | "chatTasks" | "chatLaneApprovals">;
type CardStart = Extract<Command, { op: "lane.start" }>["args"];
// Where the `lanehouse` command is, for a Codex lane's notify setting, and what reads and types into Codex lanes.
// `tasks` is the folder for a Codex lane message too long for its prompt.
const context = { canControl: () => false };
const fail = (code: Extract<AgentReply, { ok: false }>["code"], text: string): AgentReply => ({ ok: false, code, text });
const cannotInheritMode = () => fail("FAILED", "This chat's current permission mode cannot be inherited by a lane.");

// The lane verbs, one function each. The agent CLI reaches them through the agent API; the browser reaches the
// same functions through its own commands. Every change goes through CommandService.run, the path a
// browser click takes. Only the project's current lead and a Claude lane it started may use them.
export class LaneService implements AgentVerbs {
  private readonly waiters = new Set<() => void>();
  private readonly reconciling = new Map<string, Promise<void>>();
  private readonly unsubscribe: () => void;
  private closed = false;
  private settling = false;
  // In memory: the lanes whose newest report nobody has heard yet, and how many reports of a lane each chat got
  // since the user last wrote there (chat, then lane). What was heard is saved (agent_links.heard_turn_id), so
  // recover() finds the reports not heard before a restart or crash.
  private readonly unheard = new Set<string>();
  // The reports whose message the chat took, until their turn reaches the agent (lane, then
  // the message's command id and the report's turn). Set before the message is sent (`sending` until the chat
  // answers), so the wake's own turn answering or closing the lane clears it even before that answer comes.
  private readonly owed = new Map<string, { commandId: string; reportTurnId: string; recipient: string; sending: boolean }>();
  // One waiting notice per report and recipient.
  private readonly toldWaiting = new Map<string, { recipients: Set<string>; turnId: string }>();
  private readonly wakes = new Map<string, Map<string, number>>();
  // The lanes whose saved STOPPED report ended a turn that failed or a restart cut (lane, then that turn and its
  // cause). In memory only, like the cause itself: a STOPPED report saved before this launch is never passed on.
  private readonly cuts = new Map<string, { turnId: string; cause: UnexpectedEnd }>();
  // The `lane wait` calls running now, and the lanes `lane close` is closing: no report is sent past either.
  private readonly waiting = new Set<{ caller: string; laneId: string }>();
  private readonly closing = new Set<string>();
  private readonly restartReleased = new Map<string, { commandId: string; reports: Set<string> }>();
  private readonly heldReports = new Map<string, { turnId: string; lead?: string; cancel?: () => void }>();
  // The Codex lanes whose DONE work Lanehouse is committing now (their report waits for it), and the
  // note each lane's last commit attempt left, for its report's turn. In memory: after a restart a report goes out
  // without it; the commit itself is on the branch. The commit runs beside reconcile, not in it, so lane read, list,
  // send and startup never wait for a slow `git add`; lane wait and close --remove-worktree do.
  // A lane's commits run one after another.
  private readonly commits = new Map<string, Promise<void>>();
  private readonly commitNotes = new Map<string, { turnId: string; text: string; heard?: true }>();
  // The last commit Lanehouse made for each open lane, short, for the lanes table. In memory, as the notes are.
  private readonly committed = new Map<string, string>();
  readonly dirtyAtDone = new Set<string>();
  // The drafts whose lane is starting now.
  private readonly starting = new Set<string>();

  private readonly asks = new Map<string, LeadAsk>();
  private askSequence = -1;
  private savedQuestions: SavedQuestion[] = [];
  private ready = false;

  constructor(private readonly store: StateStore, private readonly commands: Commands, private readonly launchId: string,
    private readonly clock: ChatClock = chatClock, private recovering = false) {
    this.unsubscribe = store.subscribe(() => {
      this.wake();
      this.settle();
    });
  }

  stop() {
    this.closed = true;
    this.unsubscribe();
    for (const held of this.heldReports.values()) held.cancel?.();
    this.wake();
  }

  get updateBusy() { return !!(this.starting.size || this.commits.size || this.owed.size || this.reconciling.size); }

  // After a restart, every open lane's last ended turn gets its report.
  async recover() {
    // Reports are read first, all of them; then each one its chat has not heard is passed on below.
    this.recovering = true;
    try {
      const lanes = new Set([...this.store.lanes.openLinks().map(({ agentId }) => agentId), ...this.store.lanes.unreported()]);
      await Promise.all([...lanes].map((id) => this.reconcile(id)));
    } finally {
      this.recovering = false;
    }
    for (const { agentId, report, reportTurnId } of this.store.lanes.openLinks()) {
      if (reportTurnId && isRequestReport(report) && !this.asks.has(reportTurnId)) this.trackAsk(agentId, reportTurnId, this.clock.now()).released = true;
    }
    // A report its chat had not heard when Lanehouse stopped, or first read now, is passed on as any other.
    for (const laneId of this.store.lanes.unheard()) this.unheard.add(laneId);
    // So is a turn this restart cut, or one that failed, read now.
    for (const [laneId, cut] of this.cuts) if (this.store.lanes.link(laneId)?.reportTurnId === cut.turnId) this.unheard.add(laneId);
    this.holdRestartReports(new Set([...this.unheard, ...this.store.conversations.restartCuts(),
      ...this.store.lanes.restartLinks().map(({ agentId }) => agentId)]));
    this.ready = true;
    this.settle();
  }

  // A lane's report is written when its turn ends, without anyone asking. The store listener only schedules
  // this: a write inside the listener's call stack would nest in store.write's publish loop.
  // The last logged report failure of each lane.
  private readonly reportErrors = new Map<string, string>();

  settle() {
    if (this.closed || this.settling) return;
    this.settling = true;
    queueMicrotask(() => {
      this.settling = false;
      if (this.closed || this.recovering) return;
      let due: string[];
      try {
        due = [...new Set([...this.store.lanes.unreported(), ...this.heldReports.keys()])];
      } catch (error) {
        console.warn(`Lanehouse could not list lane reports: ${message(error)}`);
        return;
      }
      this.forgetClosed();
      try {
        this.leadActivity();
        this.deliverQuestions();
        this.deliver();
      } catch (error) {
        console.warn(`Lanehouse could not pass on lane reports: ${message(error)}`);
      }
      // A read that fails leaves the lane as it is; the next wake or lane command tries again. Each lane's failure is
      // logged once until it changes or a read succeeds, as the retry runs on every publishing write.
      for (const laneId of due) {
        this.reconcile(laneId).catch((error: unknown) => {
          // A read that fails after its lane closed is not a failure of an open lane: nothing is logged
          // or kept for it.
          if (this.closed || this.stillOpen(laneId) === false) return;
          const link = this.store.lanes.link(laneId);
          const report = link?.finished?.report;
          const to = link && report?.line ? this.hears(link) : undefined;
          const agent = to ? this.store.get("agent", to) : undefined;
          if (agent && report) this.tellWaiting({ agentId: agent.id, sessionId: agent.sessionId }, laneId, report.turnId);
          const text = message(error);
          if (this.reportErrors.get(laneId) === text) return;
          this.reportErrors.set(laneId, text);
          console.warn(`Lanehouse could not read lane ${laneId.slice(0, 8)}'s report: ${text}`);
        });
      }
    });
  }

  // A lane that closes or is deleted while its read fails is never read again, so its logged failure goes with it,
  // and so does its last commit. One key lookup per logged lane, so an ordinary write with nothing logged reads nothing more.
  private forgetClosed() {
    for (const laneId of this.dirtyAtDone) if (this.stillOpen(laneId) === false) this.dirtyAtDone.delete(laneId);
    for (const kept of [this.reportErrors, this.committed, this.toldWaiting]) {
      for (const laneId of kept.keys()) if (this.stillOpen(laneId) === false) kept.delete(laneId);
    }
  }

  lastCommits() {
    return [...this.committed].map(([agentId, commit]) => ({ agentId, commit }));
  }

  // True while the lane is open, false once it is closed or gone, undefined when the store cannot say.
  private stillOpen(laneId: string): boolean | undefined {
    try {
      const facts = this.store.lanes.facts(laneId);
      return !!facts && !facts.closed;
    } catch {
      return undefined;
    }
  }

  // `lead <project>`, `lane <role> <project> parent <lead>` or `chat`. Open to every agent.
  role(agentId: string): AgentReply {
    const lead = this.store.leadRole(agentId);
    const project = lead && this.store.get("project", lead.projectId);
    if (project) return { ok: true, text: `lead ${projectName(project.root)}` };
    const link = this.store.lanes.link(agentId);
    const laneProject = link && this.store.get("project", link.projectId);
    if (link && laneProject) {
      return { ok: true, text: `lane ${link.role} ${projectName(laneProject.root)} parent ${JSON.stringify(this.title(link.parentAgentId))}` };
    }
    return { ok: true, text: "chat" };
  }

  async start(agentId: string, args: StartArgs, isCurrent?: () => boolean): Promise<AgentReply> {
    if (this.laneChangeWaiting(agentId)) return fail("BUSY", RESTART_WAIT);
    const startId = crypto.randomUUID();
    this.starting.add(startId);
    try { return (await this.startLane(agentId, args, undefined, () => isCurrent?.() !== false && !this.laneChangeWaiting(agentId))).reply; }
    finally { this.starting.delete(startId); }
  }

  // Start lane on a card. It is `lane start` by the lead the card belongs to, with the fields as the user left
  // them. The lead's draft goes once its lane runs; a failed start keeps it, and `detail` says why in one line.
  async startCard({ leadSessionId, draftId, name, role, agent, worktree, task, model, effort, mode }: CardStart,
    isActive?: () => boolean): Promise<Receipt> {
    const leadId = this.leadOf(leadSessionId);
    if (!leadId) return { status: "rejected", code: "FORBIDDEN", detail: "this chat is not the project's lead" };
    const draft = draftId ? this.commands.laneDrafts(leadId).find(({ id }) => id === draftId) : undefined;
    if (draftId && !draft) return { status: "rejected", code: "NOT_FOUND", detail: "this card was already started or cancelled" };
    // Two open browsers show the same draft: only one start of it runs at a time.
    if (draftId && this.starting.has(draftId)) return { status: "rejected", code: "SESSION_BUSY", detail: "this lane is already starting" };
    if (!task.trim()) return { status: "rejected", code: "INVALID_COMMAND", detail: "the task is empty" };
    const startId = draftId ?? crypto.randomUUID();
    this.starting.add(startId);
    try {
      const missing = agent === "codex" ? this.commands.chatProfiles().find(({ id }) => id === CODEX_CHAT_PROFILE.id)?.unavailable : undefined;
      if (missing) return { status: "rejected", code: "UNAVAILABLE", detail: missing };
      const { reply, refused, sessionId } = await this.startLane(leadId, { role, agent, worktree, model, effort,
        // A tab or another control character goes; a name with nothing left is no name.
        ...(name && cleanChatTitle(name) && { name: cleanChatTitle(name) }),
        ...(draft?.taskFile && task === draft.task ? { task: draft.taskFile } : { message: task }) },
        { mode, draftMode: draft ? draft.mode ?? "default" : undefined, isActive });
      if (!reply.ok) return { status: "rejected", code: refused?.code ?? "UNAVAILABLE", detail: oneLine(refusedOpen(refused) ?? cardWords(reply.text)) };
      if (draftId) this.dropDraft(leadId, draftId);
      return { status: "applied", result: { sessionId } };
    } finally {
      this.starting.delete(startId);
    }
  }

  // Cancel on a card the lead drafted. One that is gone already is what Cancel asked for.
  discardDraft({ leadSessionId, draftId }: { leadSessionId: string; draftId: string }): Receipt {
    const leadId = this.leadOf(leadSessionId);
    if (!leadId) return { status: "rejected", code: "FORBIDDEN" };
    if (this.starting.has(draftId)) return { status: "rejected", code: "SESSION_BUSY" };
    this.dropDraft(leadId, draftId);
    return { status: "applied" };
  }

  private leadOf(sessionId: string) {
    const session = this.store.get("session", sessionId);
    const agent = session && this.store.conversationAgent(session.id, session.worktreeId);
    return agent && this.lead(agent.id) ? agent.id : undefined;
  }

  private dropDraft(leadId: string, draftId: string) {
    this.commands.setLaneDrafts(leadId, this.commands.laneDrafts(leadId).filter(({ id }) => id !== draftId));
  }

  // `refused`: the receipt of a chat that did not open, for the card's own words. `sessionId`: the new lane's chat,
  // which the page opens.
  private async startLane(agentId: string, args: StartArgs,
    page?: { mode?: ChatPermissionMode; draftMode?: ChatPermissionMode; isActive?: () => boolean },
    isCurrent?: () => boolean,
  ): Promise<{ reply: AgentReply; refused?: Receipt; sessionId?: string }> {
    const caller = this.scope(agentId);
    if (!caller.ok) return { reply: caller.reply };
    const { projectId, worktreeRoot } = caller.scope;
    const project = this.store.get("project", projectId)!;
    // Checked before anything opens, so a refusal leaves nothing behind. No flag: no settings, as before.
    const chosen = args.model !== undefined || args.effort !== undefined;
    const codex = args.agent === "codex";
    await this.readModels(agentId, args);
    const modeForStart = () => this.chatMode(agentId, true);
    const atRequest = modeForStart();
    if (atRequest === null && page?.mode === undefined) return { reply: cannotInheritMode() };
    let mode: ChatPermissionMode | undefined;
    const checked = chosen ? this.commands.laneSettings(agentId, { model: args.model, effort: args.effort }, codex ? "codex" : "claude")
      : undefined;
    if (typeof checked === "string") return { reply: fail("USAGE", checked) };
    const capacity = !codex && this.commands.claudeLaneCapacity();
    if (capacity && capacity.detail) return { reply: fail("BUSY", capacity.detail), refused: capacity };
    const workspace = await this.workspace(project.root, worktreeRoot, args.worktree);
    if ("error" in workspace) return { reply: fail("USAGE", workspace.error) };
    const first = args.task ? fileTask(args.task) : args.message!;
    // A Codex lane is a Codex chat: the same path as a Claude lane, on the codex-chat profile. Its link keeps
    // provider "claude", which means a chat lane; the web shows its kind from the chat's profile.
    // The caller must still be one that may start lanes when the chat is admitted (after the folder and worktree work),
    // and the chat and its link commit together.
    const opened = await this.run({ op: "session.open", args: {
      projectRoot: project.root, profile: codex ? CODEX_CHAT_PROFILE.id : "conversation", title: args.name ?? laneTitle(args.task, first),
      ...workspace.args,
    } }, {
      admit: () => {
        const now = this.scope(agentId);
        if (!now.ok || now.scope.projectId !== projectId || page?.isActive?.() === false || isCurrent?.() === false) return "FORBIDDEN";
        const current = modeForStart();
        if (page?.mode === undefined) {
          if (current === null) return "FORBIDDEN";
          if (page?.draftMode !== undefined && page.draftMode !== current) return "STALE_REQUEST";
          if (current !== atRequest && current !== "plan") return "STALE_REQUEST";
        }
        mode = page?.mode ?? current ?? undefined;
      },
      opened: (result) => {
        if (result.agentId) this.store.lanes.saveLink({ agentId: result.agentId, parentAgentId: agentId,
          projectId, provider: "claude", role: args.role, taskFile: args.task ?? null,
          startedAt: new Date().toISOString() });
        const implicitAsk = mode === "default" && !codex && page?.mode === undefined && page?.draftMode === undefined;
        const savedMode = implicitAsk ? undefined : mode;
        const session = (checked || savedMode) && result.sessionId ? this.store.get("session", result.sessionId) : undefined;
        if (session) this.store.put({ entity: "session", value: { ...session,
          chatSettings: { ...(checked?.settings ?? session.chatSettings), ...(savedMode && { mode: savedMode }) } } });
        if (checked?.models && result.agentId) this.commands.laneOpened(result.agentId, checked.models);
      },
    });
    const after = this.scope(agentId);
    // A start refused after its worktree failed says what was left behind, whoever the caller is now.
    if (opened.status !== "applied" && !after.ok) {
      const detail = opened.code === "WORKTREE_FAILED" ? opened.detail : undefined;
      return { reply: detail ? { ...after.reply, text: `${after.reply.text}. ${detail}` } : after.reply };
    }
    const sessionId = opened.result?.sessionId;
    const laneId = opened.result?.agentId;
    if (opened.status !== "applied" || !sessionId || !laneId) {
      return { reply: failed("Could not open the lane chat", opened), refused: opened };
    }
    const lane = this.lane(laneId)!;
    const signedOut = codex && await this.commands.codexLaneSignedOut({ agentId: laneId, sessionId });
    const sent: Receipt = signedOut ? { status: "rejected", code: "SIGN_IN_REQUIRED", detail: "Run codex login in the shell, then start the lane again." }
      : await this.send_(lane, first, page?.mode !== undefined ? page.isActive
        : () => page?.isActive?.() !== false && isCurrent?.() !== false && modeForStart() === mode);
    const where = `worktree: ${lane.worktreeRoot}`;
    if (sent.status !== "accepted" && sent.status !== "applied") {
      // No lane may stay in `starting` with no turn: a lane whose first message is refused is closed again.
      const closed = await this.run({ op: "session.close", args: { sessionId } });
      if (closed.status === "applied" && (signedOut || sent.code === "CAPACITY") && sent.detail) {
        const worktreeId = opened.result?.worktreeId;
        const detail = !worktreeId || await this.commands.discardLaneWorktree(worktreeId) ? sent.detail
          : `${sent.detail} The lane was closed. Worktree kept at ${lane.worktreeRoot}.`;
        return { reply: fail(signedOut ? "FAILED" : "BUSY", detail), refused: { ...sent, detail } };
      }
      const outcome = closed.status === "applied" ? "the lane was closed" : `closing the lane failed too (${closed.code ?? closed.status})`;
      return { reply: failed(`lane ${short(laneId)} (${where}): its first message was not sent; ${outcome}`, sent) };
    }
    return { sessionId, reply: { ok: true, text: `lane ${short(laneId)} started (${args.role}, ${codex ? "codex" : "claude"})\n${where}` } };
  }

  // Claude's model list for a Claude lane whose model or effort cannot be checked yet.
  private async readModels(agentId: string, { agent, model, effort }: StartArgs) {
    if (agent === "codex" || (model === undefined && effort === undefined)) return;
    if (typeof this.commands.laneSettings(agentId, { model, effort }) === "string") await this.commands.readLaneModels(agentId);
  }

  // A lane the user starts, or cancels, from a card in the lead's chat. Nothing is opened or checked here but the
  // caller's role: the card's Start does what `lane start` does.
  async draft(agentId: string, args: StartArgs, isCurrent?: () => boolean): Promise<AgentReply> {
    if (this.lead(agentId)) await this.readModels(agentId, args);
    if (isCurrent?.() === false) return fail("FAILED", "this chat's access changed meanwhile, so no card was made: run the command again");
    if (!this.lead(agentId)) {
      const caller = this.scope(agentId);
      return caller.ok ? fail("NOT_LEAD", "not lead: only the project lead's chat shows lane cards: use lanehouse lane start") : caller.reply;
    }
    const mode = this.chatMode(agentId);
    if (mode === null) return cannotInheritMode();
    const drafts = this.commands.laneDrafts(agentId);
    if (drafts.length >= LANE_DRAFT_LIMIT) {
      return fail("FAILED", `your chat already has ${drafts.length} lane drafts: the user must start or cancel one first`);
    }
    const agent = args.agent ?? "claude";
    const { model, effort } = args;
    // Checked now, so the lead can correct it; Start lane checks what the user leaves on the card.
    const checked = model !== undefined || effort !== undefined ? this.commands.laneSettings(agentId, { model, effort }, agent) : undefined;
    if (typeof checked === "string") return fail("USAGE", checked);
    const draft: SavedLaneDraft = { id: crypto.randomUUID(), ...(args.name !== undefined && { name: args.name }), role: args.role, agent,
      mode: mode ?? "default",
      // "default" (Claude Code's or Codex's own) is kept, so the card does not show the new-chat default.
      ...(model && { model }), ...(effort && { effort }),
      worktree: args.worktree ?? "new", task: args.task ? fileTask(args.task) : args.message!,
      ...(args.task && { taskFile: args.task }) };
    if (jsonSize([...drafts, draft]) > DRAFTS_BYTES) {
      return fail("FAILED", "the lane drafts in your chat would be too long together (at most 16 KiB): put the task in a file and pass --task");
    }
    if (!this.commands.setLaneDrafts(agentId, [...drafts, draft])) return fail("FAILED", "this chat cannot keep a lane draft now");
    return { ok: true, text: `draft ${short(draft.id)} is in your chat (${draft.role}, ${draft.agent}): the user edits and starts it there` };
  }

  async list(agentId: string): Promise<AgentReply> {
    const caller = this.scope(agentId);
    if (!caller.ok) return caller.reply;
    const lines: string[] = [];
    const links = this.links(caller.scope);
    for (const link of links) await this.reconcile(link.agentId);
    for (const link of links) {
      const lane = this.lane(link.agentId);
      if (!lane) continue;
      const state = this.state(lane);
      if (state === "closed") continue;
      // The folder stays in the fifth column, including when a waiting detail follows it.
      const folder = sameFolder(lane.worktreeRoot, this.store.get("project", link.projectId)?.root) ? "here" : lane.worktreeRoot;
      const row = [short(link.agentId), link.role, state, this.report(link.agentId)?.reportLine ?? "", folder];
      if (state === "waiting_on_you" && this.hearing(link.agentId) === agentId) {
        this.collectQuestions();
        const turnId = this.store.lanes.facts(link.agentId)?.turnId;
        const question = this.savedQuestions.some((ask) => ask.agentId === link.agentId && ask.turnId === turnId);
        const card = this.cards(agentId, lane).length > 0;
        if (card || question) row.push(card ? (question ? "permission card and question" : "permission card") : "question");
      }
      lines.push(row.join("\t"));
    }
    const now = this.scope(agentId);
    if (!now.ok) return now.reply;
    return { ok: true, text: lines.length ? lines.join("\n") : "no open lanes" };
  }

  async send(agentId: string, laneRef: string, text: string, isCurrent?: () => boolean): Promise<AgentReply> {
    if (this.laneChangeWaiting(agentId)) return fail("BUSY", RESTART_WAIT);
    const found = this.find(agentId, laneRef);
    if (!found.ok) return found.reply;
    const { lane } = found;
    await this.reconcile(lane.link.agentId);
    const stale = this.recheck(agentId, lane);
    if (stale) return stale;
    if (this.laneChangeWaiting(agentId, lane.link.agentId)) return fail("BUSY", RESTART_WAIT);
    const state = this.state(lane);
    if (state === "closed") return fail("NOT_FOUND", `lane ${short(lane.link.agentId)} is closed`);
    if (this.cards(agentId, lane).length) return fail("BUSY", USER_ANSWERS_CARD);
    // Never queued, so a restart cannot drop it. A lane in `starting` has no turn reserved (its first message
    // was refused and the close after it failed too), so it is not busy: this send starts its first turn.
    if (state === "waiting_on_you" || state === "working" && this.store.conversations.get(lane.link.agentId)?.outcome !== "completed") {
      return fail("BUSY", `lane ${short(lane.link.agentId)} is ${state}: run lanehouse lane wait first`);
    }
    const passed = () => passLocked(this.asks.get(this.report(lane.link.agentId)?.reportTurnId ?? "")) && this.hearing(lane.link.agentId) === agentId;
    if (passed()) return fail("FAILED", "This report was already passed to the user.");
    if (lane.link.provider === "terminal") return fail("USAGE", TERMINAL_LANE);
    const sent = await this.send_(lane, text, () => isCurrent?.() !== false && !this.laneChangeWaiting(agentId, lane.link.agentId) && !this.recheck(agentId, lane) && !passed(), () => {
      const link = this.store.lanes.link(lane.link.agentId);
      if (link?.finished?.held && this.hears(link) === agentId && !workingReport(link.finished.report?.line)) {
        this.store.lanes.forgetHeldReport(link.agentId);
      }
    });
    if (sent.code === "FORBIDDEN" && this.laneChangeWaiting(agentId, lane.link.agentId)) return fail("BUSY", RESTART_WAIT);
    if (sent.code === "FORBIDDEN" && passed()) return fail("FAILED", "This report was already passed to the user.");
    if (sent.code === "SESSION_BUSY") return fail("BUSY", `lane ${short(lane.link.agentId)} is busy: run lanehouse lane wait first`);
    if (sent.status !== "accepted" && sent.status !== "applied") return failed("The message was not sent", sent);
    // The caller also hears the lane's saved report when it is their report to hear.
    this.heard(lane.link.agentId, agentId, this.store.lanes.link(lane.link.agentId));
    return { ok: true, text: `sent to lane ${short(lane.link.agentId)}` };
  }

  async answer(agentId: string, args: LeadAnswer, isCurrent: () => boolean): Promise<AgentReply> {
    if (this.laneChangeWaiting(agentId)) return fail("BUSY", RESTART_WAIT);
    const target = this.find(agentId, args.lane);
    if (!target.ok) return target.reply;
    const { sessionId, link } = target.lane;
    const authorized = () => isCurrent() && !this.laneChangeWaiting(agentId) && this.hearing(link.agentId) === agentId;
    if (!authorized()) return this.wrongHearer(link.agentId);
    const passed = () => this.asks.get(args.request)?.agentId === link.agentId && passLocked(this.asks.get(args.request));
    if (passed()) return fail("FAILED", "This question was already passed to the user.");
    const view = this.commands.chatView({ sessionId, agentId: link.agentId, watchId: link.agentId });
    if (!view) return fail("NOT_FOUND", "No open question in this lane.");
    const receipt = await this.commands.chatLeadAnswer({ sessionId, agentId: link.agentId, requestId: args.request,
      generation: view.generation, revision: 0, reply: { kind: "answers", answers: args.answers } }, () => authorized() && !passed());
    if (receipt.status === "applied") return { ok: true, text: "Answered the lane's question." };
    if (receipt.code === "QUESTION_ANSWERED") return fail("FAILED", "This question was already answered.");
    if (receipt.code === "STALE_REQUEST") return fail("NOT_FOUND", this.cards(agentId, target.lane).length
      ? USER_ANSWERS_CARD : view.requests?.some(({ id }) => id === args.request)
      ? "If the question is still open, answer it in the lane's chat." : "This question is no longer pending.");
    if (passed()) return fail("FAILED", "This question was already passed to the user.");
    if (!authorized()) return this.laneChangeWaiting(agentId) ? fail("BUSY", RESTART_WAIT)
      : isCurrent() && this.scope(agentId).ok ? this.wrongHearer(link.agentId) : notLead();
    return failed("The answer was refused", receipt);
  }

  pass(agentId: string, args: LeadPass): AgentReply {
    if (this.laneChangeWaiting(agentId)) return fail("BUSY", RESTART_WAIT);
    const target = this.find(agentId, args.lane);
    if (!target.ok) return target.reply;
    const { agentId: laneId } = target.lane.link;
    if (this.hearing(laneId) !== agentId) return this.wrongHearer(laneId);
    this.leadActivity();
    const report = this.store.lanes.link(laneId);
    const isReport = report?.reportTurnId === args.request && isRequestReport(report.report) && this.state(target.lane) === "reported";
    const ask = this.asks.get(args.request) ?? (isReport ? this.trackAsk(laneId, args.request, this.clock.now()) : undefined);
    if (!ask || ask.agentId !== laneId || !this.askOpen(ask)) return fail("NOT_FOUND", this.cards(agentId, target.lane).length
      ? USER_ANSWERS_CARD : "This request is no longer pending.");
    if (ask.pass) return fail("FAILED", "This request was already passed to the user.");
    ask.pass = { reason: args.reason, suggestion: args.suggestion };
    ask.released = true;
    if (isReport) this.heard(laneId, agentId, report);
    return { ok: true, text: "Passed to the user." };
  }

  // `signal` aborts when the waiting command is gone: nobody hears this wait any more.
  async wait(agentId: string, laneRef: string, timeoutS = WAIT_DEFAULT_S, signal?: AbortSignal): Promise<AgentReply> {
    const found = this.find(agentId, laneRef);
    if (!found.ok) return found.reply;
    const wait = { caller: agentId, laneId: found.lane.link.agentId };
    this.waiting.add(wait);
    try {
      return await this.waitFor(agentId, found.lane, timeoutS, signal);
    } finally {
      this.waiting.delete(wait);
      this.settle();
    }
  }

  private async waitFor(agentId: string, lane: Lane, timeoutS: number, signal?: AbortSignal): Promise<AgentReply> {
    const deadline = Date.now() + Math.min(Math.max(timeoutS, 1), WAIT_MAX_S) * 1000;
    const changed = () => this.changed(Math.min(POLL_MS, deadline - Date.now())).then(() => false);
    for (;;) {
      // The deadline also covers reading the lane's reply, which can be slow (its history loads from disk).
      const read = await Promise.race([this.reconcile(lane.link.agentId).then(() => true), changed()]);
      const stale = this.recheck(agentId, lane);
      if (stale) return stale;
      const state = this.state(lane);
      const ask = !signal?.aborted && !this.laneChangeWaiting(agentId) && this.waitQuestion(agentId);
      if (ask) return this.waitQuestionReply(ask, agentId, lane, state);
      if (this.closed) return fail("UNAVAILABLE", "Lanehouse is stopping: run lanehouse lane wait again");
      if (signal?.aborted) return fail("TIMEOUT", "the waiting command is gone");
      if (!read && Date.now() < deadline) continue;
      if (!read) return fail("TIMEOUT", `lane ${short(lane.link.agentId)} is still ${state}`);
      // Only a running turn is waited on. `starting` means no turn is reserved, so nothing would end it.
      if (state !== "working") {
        // And Lanehouse's commit of its work, so the answer can say what was committed.
        const commit = this.commits.get(lane.link.agentId);
        if (commit && !(await Promise.race([commit.then(() => true), changed()]))) {
          if (Date.now() < deadline) continue;
          const ask = !signal?.aborted && !this.laneChangeWaiting(agentId) && this.waitQuestion(agentId);
          if (ask) return this.waitQuestionReply(ask, agentId, lane, state);
          return fail("TIMEOUT", `lane ${short(lane.link.agentId)} is ${state}; Lanehouse is still committing its work`);
        }
        if (!signal?.aborted && !this.laneChangeWaiting(agentId)) {
          const request = this.asks.get(this.report(lane.link.agentId)?.reportTurnId ?? "");
          if (request?.lead === agentId) this.received(request);
          this.heard(lane.link.agentId, agentId);
        }
        const cards = signal?.aborted ? "" : laneApprovalText(this.cards(agentId, lane));
        return { ok: true, text: this.summary(lane, this.state(lane)) + cards };
      }
      if (Date.now() >= deadline) return fail("TIMEOUT", `lane ${short(lane.link.agentId)} is still ${state}`);
      await this.changed(Math.min(POLL_MS, deadline - Date.now()));
    }
  }

  async read(agentId: string, laneRef: string): Promise<AgentReply> {
    const found = this.find(agentId, laneRef);
    if (!found.ok) return found.reply;
    const { lane } = found;
    await this.reconcile(lane.link.agentId);
    if (lane.link.provider === "terminal") return fail("USAGE", TERMINAL_LANE);
    // The git evidence first, so the state and report below are read after it and the one returned is the one heard.
    // A report saved meanwhile may come with work the evidence missed, so it is read again; after two tries the
    // read says the evidence may be older than the report.
    const reportTurn = () => this.store.lanes.link(lane.link.agentId)?.reportTurnId;
    let evidence: string[] = [];
    let reply: LastReply | undefined;
    let readFor: string | undefined;
    for (let tries = 1; ; tries++) {
      const seen = reportTurn();
      evidence = await this.evidence(lane.sessionId);
      const current = this.report(lane.link.agentId);
      readFor = current?.reportLine ? current.reportTurnId ?? undefined : undefined;
      reply = await this.commands.chatLastReply({ sessionId: lane.sessionId, agentId: lane.link.agentId,
        ...(readFor && { report: { turnId: readFor, messageId: current?.reply?.messageId } }) });
      if (reportTurn() === seen) break;
      if (tries === 2) {
        evidence.push("git: this evidence may be older than the report below; read the lane again.");
        break;
      }
    }
    const stale = this.recheck(agentId, lane);
    if (stale) return stale;
    const link = this.store.lanes.link(lane.link.agentId)!;
    const state = this.state(lane);
    const turnId = this.store.conversations.get(link.agentId)?.turnId;
    const current = this.report(link.agentId);
    // A chat lane is named by its agent: a Codex chat lane is codex, as lane start says.
    const kind = this.store.get("agent", link.agentId)?.profile === CODEX_CHAT_PROFILE.id ? "codex" : "claude";
    const lines = [`lane: ${short(link.agentId)} (${link.role}, ${kind})`, `state: ${state}`,
      ...(link.restartReports ?? []).flatMap(({ line, heard }) => line && !heard ? [`held report: ${line}`] : []),
      `worktree: ${lane.worktreeRoot}`, ...evidence];
    const active = this.commands.chatTasks(link.agentId)?.active;
    if (active) {
      const counts = [active.helpers && `${active.helpers} helper${active.helpers === 1 ? "" : "s"}`,
        active.commands && `${active.commands} command${active.commands === 1 ? "" : "s"}`].filter(Boolean);
      lines.push(`Still running: ${counts.join(" and ")} · ${active.names.join(", ")}`);
    }
    if (link.taskFile) lines.push(`task: ${link.taskFile}`);
    const cards = laneApprovalText(this.cards(agentId, lane));
    if (cards) lines.push(cards.trimStart());
    this.collectQuestions();
    if (this.hears(link) === agentId) for (const question of this.savedQuestions) {
      if (question.agentId === link.agentId) lines.push(this.questionPrompt({ agentId: link.agentId, id: question.id, question }));
    }
    if (isRequestReport(current?.report) && this.hears(link) === agentId) lines.push(`Request: ${current?.reportTurnId}`);
    if (current?.reportLine) lines.push(`status: ${current.reportLine}`);
    if (current?.resultPath) lines.push(`result: ${current.resultPath}`);
    const note = this.commitNote(current);
    if (note) lines.push(`commit: ${note}`);
    const reported = readFor === current?.reportTurnId ? reply?.reported : undefined;
    if (reported?.text) {
      lines.push(`reply:\n${reported.text}`);
      if (reply?.text && reply.position !== undefined && reported.position !== undefined && reply.position > reported.position) {
        lines.push(`later reply:\n${reply.text}`);
      }
    } else if (current?.reply?.text) {
      lines.push(`reply (saved excerpt):\n${current.reply.text}`);
      if (reply?.text && reply.messageId && reply.messageId !== current.reply.messageId) {
        lines.push(`last saved reply (turn unconfirmed):\n${reply.text}`);
      }
    } else if (reply?.text && !current?.reportLine && reply.turnId === turnId) lines.push(`reply:\n${reply.text}`);
    else if (reply?.text && current) lines.push(`last saved reply (turn unconfirmed):\n${reply.text}`);
    else lines.push("reply: (none)");
    // While Lanehouse still commits the lane's work, this read lacks the commit's note, so the report still comes.
    if (!this.commits.has(link.agentId) && !this.laneChangeWaiting(agentId)) {
      const ask = this.asks.get(current?.reportTurnId ?? "");
      if (ask?.lead === agentId) this.received(ask);
      this.heard(link.agentId, agentId, current);
    }
    return { ok: true, text: lines.join("\n") };
  }

  async close(agentId: string, laneRef: string, removeWorktree?: true): Promise<AgentReply> {
    if (this.laneChangeWaiting(agentId)) return fail("BUSY", RESTART_WAIT);
    const found = this.find(agentId, laneRef);
    if (!found.ok) return found.reply;
    const { lane } = found;
    if (this.laneChangeWaiting(agentId, lane.link.agentId)) return fail("BUSY", RESTART_WAIT);
    const target = { sessionId: lane.sessionId, agentId: lane.link.agentId };
    const id = short(lane.link.agentId);
    const session = removeWorktree && this.store.get("session", lane.sessionId);
    const removing = session && this.store.get("worktree", session.worktreeId);
    const folder = (removing && removing.checkout) || lane.worktreeRoot;
    const alreadyClosed = async (): Promise<AgentReply> => {
      const text = `lane ${id} was already closed`;
      if (!removeWorktree) return { ok: true, text };
      const exists = await stat(folder).then((found) => found.isDirectory(), () => false);
      return fail("FAILED", exists ? `${text}. Worktree kept at ${folder}.` : text);
    };
    if (this.state(lane) === "closed") return alreadyClosed();
    if (removeWorktree && (!removing || !canRemoveWorktree(removing))) return fail("FAILED", `lane ${id} has no removable worktree`);
    if (removing) {
      // A commit of the lane's work that is still running decides whether the worktree is clean.
      await this.commits.get(lane.link.agentId);
      const project = this.store.get("project", removing.projectId);
      if (!project) return fail("FAILED", `lane ${id} has no removable worktree`);
      try {
        await checkWorktreeRemoval(removing, project.root);
      } catch (error) {
        if (!(error instanceof WorktreeError)) throw error;
        return failed("Could not remove the lane's worktree", { status: "rejected", code: error.code, detail: error.detail });
      }
      const stale = this.recheck(agentId, lane);
      if (stale) return stale;
      if (this.state(lane) === "closed") return alreadyClosed();
      if (this.store.openSessionsIn(folder).some(({ id }) => id !== lane.sessionId)) {
        return fail("BUSY", "another chat still uses this worktree");
      }
    }
    this.closing.add(target.agentId);
    try {
      const reply = await this.closeLane(agentId, lane, target, removing || undefined);
      // A lane its listener closed has no report left to send it.
      const link = this.store.lanes.link(target.agentId);
      if (reply.ok && !link?.finished?.held && !link?.deliverAfterClose) this.heard(target.agentId, agentId, link);
      return reply;
    } finally {
      this.closing.delete(target.agentId);
      this.settle();
    }
  }

  closedChat(agentId: string | undefined, closer?: string) {
    const link = agentId ? this.store.lanes.link(agentId) : undefined;
    if (link && (link.finished?.held || link.deliverAfterClose === 1)) {
      const recipient = this.hears(link);
      this.store.lanes.closeReport(link, closer === recipient ? undefined : recipient);
    }
  }

  private async closeLane(agentId: string, lane: Lane, target: { sessionId: string; agentId: string },
    removing: Worktree | undefined): Promise<AgentReply> {
    if (this.laneChangeWaiting(agentId, target.agentId)) return fail("BUSY", RESTART_WAIT);
    const id = short(lane.link.agentId);
    const binding = this.store.conversations.get(lane.link.agentId);
    if (binding?.outcome === "running" && binding.turnId) {
      const view = this.view(lane);
      if (view) await this.run({ op: "chat.interrupt", args: { ...target, generation: view.generation, turnId: binding.turnId } });
    }
    // A Codex lane's process is stopped through the holder, by its terminal, before its session can close.
    const terminal = lane.link.provider === "terminal" ? this.store.terminalForAgent(lane.link.agentId) : undefined;
    if (terminal && terminal.lifecycle !== "exited") {
      await this.run({ op: "agent.stop", args: { agentId: lane.link.agentId, generation: terminal.holderEpoch } });
    }
    for (const shell of this.store.activeTerminals()) {
      if (shell.sessionId !== lane.sessionId || shell.agentId) continue;
      await this.run({ op: "terminal.stop", args: { terminalId: shell.id, holderEpoch: shell.holderEpoch } });
    }
    const deadline = Date.now() + CLOSE_SETTLE_MS;
    const busy = () => this.commands.chatBusy(lane.sessionId) ||
      this.store.activeTerminals().some((active) => active.sessionId === lane.sessionId);
    while (busy() && Date.now() < deadline) await this.changed(100);
    const stale = this.recheck(agentId, lane) ??
      (this.laneChangeWaiting(agentId, target.agentId) ? fail("BUSY", RESTART_WAIT) : undefined);
    if (stale) return stale;
    if (removing) {
      const removed = await this.run({ op: "worktree.remove", args: { worktreeId: removing.id, sessionId: lane.sessionId } }, { laneCloser: agentId });
      if (removed.code === "SESSION_BUSY") return fail("BUSY", `lane ${id} or another chat still uses this worktree`);
      if (removed.status !== "applied") return failed("Could not remove the lane's worktree", removed);
      return { ok: true, text: `lane ${id} closed. Its worktree was removed (branch ${removing.branch} kept).` };
    }
    const closed = await this.run({ op: "session.close", args: { sessionId: lane.sessionId } }, { laneCloser: agentId });
    if (closed.code === "SESSION_BUSY") return fail("BUSY", `lane ${id} did not stop in time; try again`);
    if (closed.status !== "applied") return failed("Could not close the lane", closed);
    // Only a folder Lanehouse made is "its worktree", and only once no other open chat uses it: a --here lane runs in
    // the project's own checkout, and a lane opened in another lane's worktree (or its promoted lead's) shares it.
    // A folder already gone (state `missing`, which the web may still remove) is not "kept", nor is one removed
    // during this launch that no reconcile has marked yet, so the disk is checked now.
    const agent = this.store.get("agent", lane.link.agentId);
    const worktree = agent ? this.store.get("worktree", agent.worktreeId) : undefined;
    if (!worktree || !canRemoveWorktree(worktree) || worktree.state !== "ready"
      || this.store.openSessionsIn(worktree.checkout ?? worktree.root).length
      || !await stat(worktree.checkout ?? worktree.root).then((found) => found.isDirectory(), () => false)) {
      return { ok: true, text: `lane ${id} closed.` };
    }
    const branch = worktree?.branch ? ` (branch ${worktree.branch})` : "";
    return { ok: true, text: `lane ${id} closed. Its worktree is kept at ${worktree?.checkout ?? lane.worktreeRoot}${branch}.` };
  }

  // The caller's project if it leads one now, with its own worktree root.
  private lead(agentId: string) {
    const lead = this.store.leadRole(agentId);
    const agent = this.store.get("agent", agentId);
    const worktree = agent && this.store.get("worktree", agent.worktreeId);
    return lead && worktree ? { projectId: lead.projectId, worktreeRoot: worktree.root } : undefined;
  }

  // The lanes this caller controls, or why it controls none. The lead: all of its project's. An open Claude lane the
  // lead started: its own children. A lane at depth 2 and a Codex lane start none, so they control none.
  private scope(agentId: string): { ok: true; scope: Scope } | { ok: false; reply: AgentReply } {
    const lead = this.lead(agentId);
    if (lead) return { ok: true, scope: lead };
    const lane = this.lane(agentId);
    if (!lane || this.state(lane) === "closed") return { ok: false, reply: notLead() };
    if (!this.store.lanes.startsLanes(lane.link, this.store.get("agent", agentId)?.profile)) {
      return { ok: false, reply: fail("NOT_LEAD", this.store.lanes.depth(lane.link) === 2
        ? "depth limit: a lane started by a lane cannot start lanes" : "not lead: a Codex lane cannot start lanes") };
    }
    return { ok: true, scope: { projectId: lane.link.projectId, worktreeRoot: lane.worktreeRoot, parent: agentId } };
  }

  private links({ projectId, parent }: Scope) {
    return this.store.lanes.links(projectId).filter((link) => !parent || link.parentAgentId === parent);
  }

  // A pending selection cannot grant a caller more access than its current process or turn.
  private chatMode(agentId: string, atLaneStart = false): ChatPermissionMode | null | undefined {
    const agent = this.store.get("agent", agentId);
    if (!agent) return;
    const running = this.commands.runningChatMode(agentId, atLaneStart);
    if (running === null) return null;
    const mode = running ??
      this.commands.chatView({ sessionId: agent.sessionId, agentId, watchId: agentId })?.settings?.mode ?? "default";
    return mode === "bypass" && !this.commands.canInheritFullAccess(agentId) ? "default" : mode;
  }

  private lane(laneId: string): Lane | undefined {
    const link = this.store.lanes.link(laneId);
    const agent = this.store.get("agent", laneId);
    const worktree = agent && this.store.get("worktree", agent.worktreeId);
    return link && agent && worktree ? { link, sessionId: agent.sessionId, worktreeRoot: worktree.root } : undefined;
  }

  // A lane the caller controls, by id or a unique prefix of at least 8 characters.
  private find(agentId: string, ref: string): { ok: true; lane: Lane } | { ok: false; reply: AgentReply } {
    const caller = this.scope(agentId);
    if (!caller.ok) return caller;
    const matches = this.links(caller.scope).filter((link) => link.agentId.startsWith(ref.toLowerCase()));
    const lane = matches.length === 1 ? this.lane(matches[0]!.agentId) : undefined;
    if (lane) return { ok: true, lane };
    const where = caller.scope.parent ? "among the lanes you started" : "in this project";
    return { ok: false, reply: fail("NOT_FOUND", matches.length > 1 ? `lane id ${ref} is ambiguous` : `no lane ${ref} ${where}`) };
  }

  // The caller's control is checked again where a delayed change is admitted: after an await the caller may no longer control the lane, or the lane
  // may have been made project lead, and the command must not reach the chat that now holds that place.
  private recheck(agentId: string, lane: Lane): AgentReply | undefined {
    if (!this.store.lanes.link(lane.link.agentId)) return promoted(lane);
    const found = this.find(agentId, lane.link.agentId);
    return found.ok ? undefined : found.reply;
  }

  // The same facts and order the browser feed uses.
  private state(lane: Lane): LaneState {
    const facts = this.store.lanes.facts(lane.link.agentId);
    return facts ? laneState(facts) : "closed";
  }

  private cards(caller: string, lane: Lane) {
    const { agentId } = lane.link;
    return this.state(lane) === "waiting_on_you" && this.hearing(agentId) === caller
      ? this.commands.chatLaneApprovals({ agentId, sessionId: lane.sessionId }) : [];
  }

  private summary(lane: Lane, state: LaneState) {
    const report = this.report(lane.link.agentId);
    const line = report?.reportLine;
    const note = line ? this.commitNote(report) : undefined;
    const request = isRequestReport(report?.report) ? `\nRequest: ${report?.reportTurnId}` : "";
    return `${short(lane.link.agentId)} ${state}${line ? `\n${line}` : ""}${request}${note ? `\n${note}` : ""}`;
  }

  // The lane's saved report, only when it is the report of the chat's current turn: read, wait and list never show
  // an earlier turn's report.
  private report(laneId: string): LaneLink | undefined {
    const link = this.store.lanes.link(laneId);
    const turnId = this.store.lanes.facts(laneId)?.turnId;
    return link && turnId && link.reportTurnId === turnId ? link : undefined;
  }

  private view(lane: Lane) {
    return this.commands.chatView({ sessionId: lane.sessionId, agentId: lane.link.agentId, watchId: lane.link.agentId });
  }

  private clearHeldReport(laneId: string) {
    const held = this.heldReports.get(laneId);
    held?.cancel?.();
    this.heldReports.delete(laneId);
    return held;
  }

  // Held reports:
  // - Hold checkpoints during helper work or wake grace. A current WORKING or IN_PROGRESS also waits for commands and quiet time.
  // - A newer STATUS replaces the held report. After a silent turn, only helpers and wake grace extend the hold.
  // - When the inherited hold ends, send the old ask and drop WORKING or IN_PROGRESS.
  // - A failed turn that inherits WORKING or IN_PROGRESS skips the hold and reports the failure.
  // - Release on a recipient change, close or restart. A closed report goes only to the recipient at closure.
  // - Only the recipient's lane send answers a held ask. The recipient hears a held report by closing and a saved report by reading or waiting.
  private holdReport(lane: Lane, report: LaneReport, failed = false) {
    const laneId = lane.link.agentId;
    const held = this.clearHeldReport(laneId);
    const staged = lane.link.finished;
    const inherited = !report.line && staged?.held ? staged.report : undefined;
    if ((report.report !== "CHECKPOINT" && !inherited) || this.recovering) return false;
    if (failed && workingReport(inherited?.line)) return false;
    const session = this.store.get("session", lane.sessionId);
    if (!session || session.closedAt) return false;
    const lead = this.hears(lane.link);
    const tasks = this.commands.chatTasks(laneId);
    const heldTurnId = inherited?.turnId ?? report.turnId;
    if (!tasks || (held?.turnId === heldTurnId && held.lead !== lead)) return false;
    const working = !inherited && workingReport(report.line);
    const now = this.clock.now();
    const grace = working ? Math.max(Date.parse(session.updatedAt), tasks.lastEnd) + WORKING_REPORT_GRACE_MS : 0;
    const deadline = Math.max(grace, tasks.graceUntil);
    const running = !!tasks.active?.helpers || (working && !!("holdCommands" in tasks ? tasks.holdCommands : tasks.active?.commands));
    if (!running && now >= deadline) return false;
    const cancel = running ? undefined : this.clock.after(deadline - now, () => { this.wake(); this.settle(); });
    this.heldReports.set(laneId, { turnId: heldTurnId, lead, cancel });
    if (lane.link.finished?.turnId === report.turnId && !lane.link.finished.held) {
      this.store.write(() => this.store.lanes.markHeld(laneId));
    }
    return true;
  }

  // Writes the report of the lane's last ended turn once: STATUS line, none, or stopped.
  private reconcile(laneId: string): Promise<void> {
    const running = this.reconciling.get(laneId);
    if (running) return running;
    let exhausted = false;
    let ended = false;
    let work: Promise<void> | undefined;
    // The in-flight entry is released inside the work, in the step it ends, not in a promise step after it: a turn
    // that ends in between would otherwise join a finished check. A work that ends before
    // it is stored, because it had nothing to read, is never stored.
    const release = () => {
      ended = true;
      if (work && this.reconciling.get(laneId) === work) this.reconciling.delete(laneId);
      // After the entry is released, so the next settle starts a new reconcile instead of joining this one.
      if (exhausted) this.settle();
    };
    work = (async () => {
      try {
        // A newer turn can end while an older turn's reply is being read. That read's report is then stale and is
        // dropped, so the loop looks again and reads the newer turn too. Each pass either saves the
        // current turn's report or finds a newer turn. The bound keeps one call from running forever; when it is
        // reached, a fresh reconcile is scheduled once this one is released, so the latest turn still gets its report.
        for (let pass = 0; pass < 8; pass++) {
          const lane = this.lane(laneId);
          const binding = this.store.conversations.get(laneId);
          const overlap = lane?.link.finished;
          if (lane && overlap?.overlap && overlap.report && lane.link.reportTurnId !== overlap.turnId &&
              binding?.turnId !== overlap.turnId && !overlap.held && !this.holdReport(lane, overlap.report)) {
            const saved = this.saveReport(laneId, overlap.turnId, "completed", overlap.report);
            if (saved?.access === "full" && overlap.report.report === "DONE" && overlap.report.line) {
              this.queueCommit(laneId, overlap.turnId, overlap.report.line, false);
            }
            continue;
          }
          if (!lane || !binding?.turnId) this.clearHeldReport(laneId);
          if (!lane || !binding?.turnId || binding.outcome === "running" || binding.outcome === null) return this.succeeded(laneId);
          if (lane.link.reportTurnId === binding.turnId) {
            // A completed Codex plan can still need the user's decision. On the first lane
            // command after restart, verify its saved reference before summarizing the card.
            const agent = this.store.get("agent", laneId);
            if (!this.recovering && agent?.profile === "codex-chat" && agent.status.value === "waiting_approval") {
              await this.commands.chatLastReply({ sessionId: lane.sessionId, agentId: laneId });
            }
            return this.succeeded(laneId);
          }
          if (binding.outcome !== "completed") {
            const cause = this.commands.chatUnexpectedEnd(laneId, binding.turnId);
            const report: LaneReport = { turnId: binding.turnId, report: "STOPPED", line: null, resultPath: null };
            if (this.holdReport(lane, report, binding.outcome === "failed")) return this.succeeded(laneId);
            this.saveReport(laneId, binding.turnId, "failed", report, cause);
            continue;
          }
          const finished = lane.link.finished?.turnId === binding.turnId ? lane.link.finished : undefined;
          const staged = finished?.report;
          const closed = finished?.held && this.store.get("session", lane.sessionId)?.closedAt;
          const reply = staged && (this.recovering || closed) ? undefined
            : await this.commands.chatLastReply({ sessionId: lane.sessionId, agentId: laneId });
          const current = this.store.conversations.get(laneId);
          if (current?.turnId !== binding.turnId || current.outcome !== binding.outcome) continue;
          // Only the ended turn's own reply makes its report. When the history does not reach that turn (a restart
          // before the transcript was written, or its rows were evicted), the turn ends without status: never an
          // earlier turn's report, and never a lane stuck in working.
          const report = reply?.turnId === binding.turnId ? parseReport(binding.turnId, reply.full, reply)
            : staged ?? { turnId: binding.turnId, report: "NONE" as const, line: null, resultPath: null };
          if (this.holdReport(lane, report)) return this.succeeded(laneId);
          // Limited Codex lanes need Lanehouse to commit their DONE work. Only the call that saves the report can
          // queue the commit. Report delivery waits for it.
          const saved = this.saveReport(laneId, binding.turnId, "completed", report);
          if (saved && report.report === "DONE" && report.line) {
            const agent = this.store.get("agent", laneId);
            const codex = agent?.profile === CODEX_CHAT_PROFILE.id;
            if (codex || saved.access === "full") this.queueCommit(laneId, binding.turnId, report.line,
              codex && saved.access === "sandboxed");
          }
        }
        exhausted = true;
        this.succeeded(laneId);
      } finally {
        release();
      }
    })();
    if (!ended) this.reconciling.set(laneId, work);
    return work;
  }

  private queueCommit(laneId: string, turnId: string, line: string, mayCommit: boolean) {
    const work = (this.commits.get(laneId) ?? Promise.resolve()).then(() => this.commitWork(laneId, turnId, line, mayCommit))
      .catch(() => undefined).finally(() => {
        if (this.commits.get(laneId) === work) this.commits.delete(laneId);
        this.settle();
      });
    this.commits.set(laneId, work);
  }

  // Commits the Codex lane's worktree with Lanehouse's guarded git and keeps what happened for its report.
  private async commitWork(laneId: string, turnId: string, line: string, mayCommit: boolean) {
    const agent = this.store.get("agent", laneId);
    const worktree = this.store.get("worktree", agent?.worktreeId ?? "");
    const project = worktree && this.store.get("project", worktree.projectId);
    // Only the worktree Lanehouse made for this very lane, so its first chat. In any other folder the lane's
    // work may be someone else's: no commit, and a note only when there is work.
    const first = worktree && this.store.worktreeSessions(worktree.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    // Checked first and again just before the branch moves.
    const busy = () => worktree && agent ? this.busyFolder(laneId, agent.sessionId, worktree.id, turnId) : undefined;
    const owned = first?.id === agent?.sessionId;
    const now = owned && mayCommit ? busy() : undefined;
    const changes = !mayCommit && worktree && project ? await readChanges(worktree, project.root) : undefined;
    const dirty = changes?.state === "read" && changes.uncommitted > 0;
    if (dirty) this.dirtyAtDone.add(laneId);
    else this.dirtyAtDone.delete(laneId);
    const result = !mayCommit ? { state: "observed" as const }
      : !worktree || !project ? { state: "refused" as const, reason: "Lanehouse could not find the lane's worktree." }
      : now ? { state: "refused" as const, reason: now }
      : await commitLane(worktree, project.root, line, { owned, beforeUpdate: busy });
    const text = result.state === "committed" ? `Lanehouse committed ${result.commit} on ${result.branch}: ${filesNote(result)}.`
      : result.state === "refused" ? `Lanehouse made no commit: ${result.reason}`
      : result.state === "unsure" ? `Lanehouse may have committed on ${worktree!.branch}; check that branch: ${result.reason}`
      : dirty ? "Files left uncommitted." : undefined;
    if (result.state === "committed") this.committed.set(laneId, result.commit);
    // The lane's own chat says it too.
    if (text && agent) this.commands.chatCommitNotice({ sessionId: agent.sessionId, agentId: laneId }, text);
    // A note whose report nobody heard (a newer turn ended first) rides on the newer report, so no commit goes untold.
    const earlier = this.commitNotes.get(laneId);
    const carried = earlier && !earlier.heard ? earlier.text : undefined;
    const joined = [carried, text].filter(Boolean).join("\n");
    // A newer report saved while the commit ran, and not heard yet, carries the note: it is the one the lead gets next.
    const latest = this.report(laneId)?.reportTurnId;
    const key = latest && latest !== turnId && this.unheard.has(laneId) ? latest : turnId;
    if (joined) this.commitNotes.set(laneId, { turnId: key, text: joined });
    else this.commitNotes.delete(laneId);
  }

  // Another chat with a turn running in the lane's folder may be halfway through its own work; an idle open chat
  // does not block. A new turn of the lane itself may be writing files the finished turn did not make.
  private busyFolder(laneId: string, sessionId: string, worktreeId: string, turnId: string) {
    if (this.store.conversations.get(laneId)?.turnId !== turnId) {
      return "a new turn of the lane started before Lanehouse committed; a later turn ending STATUS: DONE commits its work.";
    }
    for (const session of this.store.worktreeSessions(worktreeId)) {
      if (session.id === sessionId) continue;
      const other = this.store.conversationAgent(session.id, worktreeId);
      if (other && this.store.conversations.get(other.id)?.outcome === "running") {
        return `chat "${session.title}" (${short(other.id)}) has a turn running in that folder; Lanehouse commits only while no other chat works there.`;
      }
    }
  }

  // The lane's head, diff and clean or dirty, the same for a Claude and a Codex lane.
  private evidence(sessionId: string) {
    const worktree = this.store.get("worktree", this.store.get("session", sessionId)?.worktreeId ?? "");
    const project = worktree && this.store.get("project", worktree.projectId);
    return project ? laneEvidence(worktree, project.root) : Promise.resolve(["git: not shown; Lanehouse could not find the lane's project."]);
  }

  // The commit note of the lane's saved report, if Lanehouse tried to commit for it.
  private commitNote(link: LaneLink | undefined) {
    const note = link && this.commitNotes.get(link.agentId);
    return note && note.turnId === link.reportTurnId ? note.text : undefined;
  }

  // Any successful read, from a wake or a lane command, clears the lane's logged failure.
  private succeeded(laneId: string) {
    this.reportErrors.delete(laneId);
  }

  // Inside store.write, and only while the chat is still on that ended turn with the same kind of outcome.
  private saveReport(laneId: string, turnId: string, ended: "completed" | "failed", report: LaneReport, cause?: UnexpectedEnd) {
    let saved: { access: LaneLink["reportAccess"] } | undefined;
    this.store.write(() => {
      const now = this.store.conversations.get(laneId);
      const link = this.store.lanes.link(laneId);
      if (!link || link.reportTurnId === turnId) return;
      const overlap = ended === "completed" && link.finished?.overlap && link.finished.turnId === turnId;
      if (!overlap && (now?.turnId !== turnId || (ended === "completed" ? now.outcome !== "completed"
        : now.outcome === "running" || now.outcome === "completed"))) return;
      const access = link.finished?.turnId === turnId ? link.finished.access : undefined;
      const held = link.finished?.held && link.finished.turnId !== turnId && link.finished.report;
      if (!report.line && held && !workingReport(held.line)) {
        report = { ...held, turnId };
        cause = undefined;
      }
      this.store.lanes.saveReport(laneId, report, access);
      if ((!this.recovering || link.finished?.held) && this.stillOpen(laneId) && isRequestReport(report.report)) {
        const observedAt = !link.finished?.held && this.store.get("agent", laneId)?.status.observedAt;
        this.trackAsk(laneId, turnId, observedAt ? Math.min(Date.parse(observedAt), this.clock.now()) : this.clock.now());
      }
      saved = { access };
    });
    if (!saved) return;
    // A commit note nobody heard moves to the newer report, so the lead still hears of that commit.
    const note = this.commitNotes.get(laneId);
    if (note && !note.heard) note.turnId = turnId;
    // A STOPPED report whose turn failed, or that a restart cut, is passed on once, as a report is.
    if (cause) this.cuts.set(laneId, { turnId, cause });
    else this.cuts.delete(laneId);
    if (this.recovering) return saved;
    // Only the newest turn's report is passed on, and a turn with no STATUS line has none, unless it failed or a
    // restart cut it.
    if (report.line || cause) this.unheard.add(laneId);
    else this.unheard.delete(laneId);
    this.settle();
    return saved;
  }

  // The chat that hears this lane's reports: the agent that started it while that agent controls it, else the
  // project's current lead (a closed parent's lanes are the lead's).
  private hears(link: LaneLink): string | undefined {
    const recipient = link.deliverAfterClose;
    if (recipient === null) return;
    // Keep the saved recipient while open. If it closes, fall back so its held report can reach the current lead.
    const session = typeof recipient === "string" && this.store.get("session", this.store.get("agent", recipient)?.sessionId ?? "");
    if (typeof recipient === "string" && session && !session.closedAt) return recipient;
    const parent = link.parentAgentId ? this.scope(link.parentAgentId) : undefined;
    if (parent?.ok && parent.scope.projectId === link.projectId) return link.parentAgentId!;
    const lead = this.store.projectLeadSession(link.projectId);
    return lead && this.leadOf(lead.id);
  }

  private hearing(laneId: string) {
    const link = this.store.lanes.link(laneId);
    return link && this.hears(link);
  }

  private wrongHearer(laneId: string) {
    const to = this.hearing(laneId);
    return fail("FAILED", `This request goes to ${to ? `"${this.title(to)}" (${short(to)})` : "the user"}.`);
  }

  private trackAsk(agentId: string, id: string, at: number, question?: SavedQuestion) {
    const lead = this.hearing(agentId);
    const ask: LeadAsk = { agentId, id, lead, at, question, ...(!lead && { released: true }) };
    this.asks.set(id, ask);
    return ask;
  }

  private askOpen(ask: LeadAsk) {
    const facts = this.store.lanes.facts(ask.agentId);
    return facts?.closed === false && (ask.question ? facts.turnId === ask.question.turnId && facts.outcome === "running"
      && !!this.store.get("request", ask.id)
      : facts.report.turnId === ask.id && facts.turnId === ask.id);
  }

  private collectQuestions() {
    const { seq } = this.store.head();
    if (seq === this.askSequence) return;
    this.askSequence = seq;
    this.savedQuestions = this.store.conversations.savedQuestions();
    for (const question of this.savedQuestions) {
      if (this.asks.has(question.id) || !this.store.lanes.link(question.agentId)) continue;
      const turn = this.store.conversations.get(question.agentId);
      if (turn?.outcome === "running" && turn.turnId === question.turnId) {
        this.trackAsk(question.agentId, question.id, Date.parse(question.askedAt), question);
      }
    }
  }

  leadActivity(): NonNullable<ChatActivityFrame["leadAsks"]> {
    if (!this.ready) return [];
    this.collectQuestions();
    const marks: NonNullable<ChatActivityFrame["leadAsks"]> = [];
    for (const [id, ask] of this.asks) {
      if (!this.askOpen(ask)) {
        this.asks.delete(id);
        continue;
      }
      const lead = ask.lead && this.store.conversations.get(ask.lead);
      if (lead && ask.heard && !ask.turnId && lead.outcome === "running" && lead.turnId) ask.turnId = lead.turnId;
      if (this.clock.now() >= ask.at + LEAD_HOLD_MS || this.hearing(ask.agentId) !== ask.lead ||
          !lead || lead.stopped || lead.outcome === "failed" || lead.outcome === "cancelled" ||
          this.commands.chatStopping(ask.lead!) ||
          (ask.turnId && (lead.turnId !== ask.turnId || lead.outcome !== "running"))) ask.released = true;
      marks.push({ agentId: ask.agentId, requestId: id,
        ...(ask.pass ? { pass: ask.pass } : !ask.released && { held: true }) });
    }
    for (const { id, agentId } of this.savedQuestions) {
      if (!this.asks.has(id) && this.store.lanes.facts(agentId)?.closed === false) marks.push({ agentId, requestId: id });
    }
    return marks;
  }

  private received(ask: LeadAsk, turnId?: string | null) {
    ask.heard = true;
    if (turnId === undefined && ask.lead) {
      const current = this.store.conversations.get(ask.lead);
      if (current?.outcome === "running") turnId = current.turnId;
    }
    if (turnId) ask.turnId = turnId;
  }

  private waitQuestion(agentId: string) {
    this.leadActivity();
    const turn = this.store.conversations.get(agentId);
    const ask = [...this.asks.values()].find((item) => item.question && item.lead === agentId &&
      this.hearing(item.agentId) === agentId && !item.pass && !item.sending &&
      (!item.heard || !item.turnId || item.turnId === turn?.turnId && turn?.outcome === "running"));
    if (ask) this.received(ask, turn?.outcome === "running" ? turn.turnId : null);
    return ask;
  }

  private waitQuestionReply(ask: LeadAsk, caller: string, lane: Lane, state: LaneState): AgentReply {
    const laneId = lane.link.agentId;
    const cards = ask.agentId === laneId ? laneApprovalText(this.cards(caller, lane)) : "";
    return { ok: true, text: this.questionPrompt(ask, laneId, state) + cards };
  }

  // Codex ends the planning turn before the user decides. Automatic messages must wait too.
  private awaitingApproval(agentId: string) {
    return this.store.get("agent", agentId)?.status.value === "waiting_approval";
  }

  private deliverQuestions() {
    const sending = new Set([...this.asks.values()].filter(({ sending }) => sending).map(({ lead }) => lead));
    for (const ask of this.asks.values()) {
      if (!ask.question || ask.released || ask.sending || ask.heard || !ask.lead) continue;
      const to = ask.lead;
      const agent = this.store.get("agent", to);
      if (this.restartWaiting(to)) {
        ask.released = true;
        continue;
      }
      if (sending.has(to) || [...this.waiting].some((wait) => wait.caller === to) ||
          this.store.conversations.get(to)?.outcome === "running" || this.awaitingApproval(to)) continue;
      const sent = this.wakes.get(to)?.get(ask.agentId) ?? 0;
      if (!agent || this.closing.has(to) || sent >= WAKE_LIMIT || this.commands.chatBusy(agent.sessionId) ||
          (agent.profile === "conversation" && this.commands.claudeLaneCapacity())) {
        ask.released = true;
        continue;
      }
      const target = { sessionId: agent.sessionId, agentId: to };
      const text = this.questionPrompt(ask);
      ask.sending = true;
      sending.add(to);
      const allowed = () => !ask.released && this.clock.now() < ask.at + LEAD_HOLD_MS &&
        this.askOpen(ask) && this.hearing(ask.agentId) === to;
      let charged = false;
      const deliver = () => {
        if (!allowed()) return false;
        const wakes = this.wakes.get(to) ?? new Map<string, number>();
        if (!charged) this.wakes.set(to, wakes.set(ask.agentId, (wakes.get(ask.agentId) ?? 0) + 1));
        charged = true;
        return true;
      };
      void this.say(target, text, reportPromptId(text), allowed, { deliver }).catch(() => undefined).then((receipt) => {
        delete ask.sending;
        if (receipt?.status === "accepted" && receipt.result?.turnId) {
          this.received(ask, receipt.result.turnId);
        } else if (receipt?.code !== "SESSION_BUSY" ||
            (this.store.conversations.get(to)?.outcome !== "running" && !this.awaitingApproval(to))) ask.released = true;
        this.settle();
      });
    }
  }

  // `by` read this lane's report itself, or answered or closed the lane, so it is not sent it again.
  private heard(laneId: string, by: string, link = this.report(laneId)) {
    if (link && this.hears(link) === by) {
      // A newer report saved since this one was read is still owed to the lead.
      if (this.store.lanes.link(laneId)?.reportTurnId !== link.reportTurnId) return;
      this.unheard.delete(laneId);
      this.owed.delete(laneId);
      this.toldWaiting.delete(laneId);
      if (link.reportTurnId) this.saveHeard(laneId, link.reportTurnId);
      if (link.restartReports?.length) this.store.write(() => this.store.lanes.saveRestartReports(laneId,
        link.restartReports!.filter(({ line }) => line)));
      const note = this.commitNotes.get(laneId);
      if (note && note.turnId === link.reportTurnId) note.heard = true;
    }
  }

  // Kept across a restart. Only ever the turn of the report heard, never its text: two equal reports are two.
  private saveHeard(laneId: string, reportTurnId: string) {
    this.store.write(() => this.store.lanes.saveHeard(laneId, reportTurnId));
  }

  private holdRestartReports(lanes: Iterable<string>) {
    this.store.write(() => {
      for (const laneId of lanes) {
        const link = this.store.lanes.link(laneId);
        if (!link) continue;
        const reports = [...link.restartReports ?? []];
        const cut = this.store.conversations.restartCut(laneId);
        for (const id of [link.reportTurnId, cut === this.store.conversations.get(laneId)?.turnId ? undefined : cut]) {
          if (!id || id === link.heardTurnId || reports.some((report) => report.id === id)) continue;
          const restart = cut === id && (id !== link.reportTurnId || link.report === "STOPPED");
          const session = this.store.get("agent", laneId)?.sessionId;
          if (restart || link.reportLine) reports.push({ id, at: this.store.get("session", session ?? "")?.updatedAt ?? link.startedAt,
            ...(restart && { cut: true }) });
        }
        if (reports.length) this.store.lanes.saveRestartReports(laneId, reports);
      }
    });
  }

  private laneChangeWaiting(agentId: string, laneId?: string) {
    return (!this.store.conversations.confirmedThisLaunch.has(agentId) && this.scope(agentId).ok) || this.restartWaiting(agentId, laneId);
  }
  private restartWaiting(agentId: string, laneId?: string) {
    return this.store.conversations.get(agentId)?.outcome !== "running" &&
      (this.store.conversations.restartCut(agentId) || this.restartBatches().has(agentId) || laneId && this.store.conversations.restartCut(laneId));
  }

  restartBatches(includeClaims = false) {
    const batches = new Map<string, RestartBatch>();
    for (const link of this.store.lanes.restartLinks()) {
      const to = (typeof link.deliverAfterClose === "string" || this.stillOpen(link.agentId)) && this.hears(link);
      const working = this.store.conversations.get(link.agentId)?.outcome === "running";
      const renderable = link.reportLine !== null || this.cuts.get(link.agentId)?.turnId === link.reportTurnId;
      const pending = link.restartReports?.filter(({ id, commandId, heard, cut, line }) =>
        (includeClaims || !commandId) && !heard && (cut ? !working : line || renderable && id === link.reportTurnId));
      if (to && pending?.length) batches.set(to, [...batches.get(to) ?? [],
        ...pending.map((report) => ({ ...report, laneId: link.agentId }))].sort((a, b) => a.at.localeCompare(b.at)));
    }
    return batches;
  }

  restartPrompt(batch: RestartBatch, intro: string) {
    let text = intro;
    const first = [];
    for (const report of batch.slice(0, CHAT_RESTART_REPORT_LIMIT)) {
      const link = this.store.lanes.link(report.laneId);
      if (this.commits.has(report.laneId)) break;
      if (!link) continue;
      const part = this.wakeText(report.line ? { ...link, reportTurnId: report.id, report: null,
        reportLine: report.line, resultPath: report.resultPath ?? null } : link, 0, report.cut ? "restart" : undefined);
      if (!part) continue;
      if (text.length + part.length + 2 > 16_000) break;
      first.push(report);
      text = text ? text + "\n\n" + part : part;
    }
    return { first, text };
  }

  claimRestart(batch: { laneId: string; id: string }[], commandId: string) {
    for (const laneId of new Set(batch.map((report) => report.laneId))) {
      const reports = this.store.lanes.link(laneId)?.restartReports ?? [];
      this.store.lanes.saveRestartReports(laneId, reports.map((report) =>
        batch.some(({ id }) => id === report.id) ? { ...report, commandId } : report));
    }
  }

  private reportBlocked(agentId: string, laneId: string) {
    return this.closing.has(agentId) || this.awaitingApproval(agentId) ||
      [...this.waiting].some((wait) => wait.caller === agentId && wait.laneId === laneId);
  }

  private deliverRestart() {
    for (const link of this.store.lanes.restartLinks()) {
      const reports = link.restartReports ?? [];
      if (!reports.some(({ commandId }) => commandId && this.store.receipt(commandId)?.receipt.status !== "accepted")) continue;
      this.store.write(() => this.store.lanes.saveRestartReports(link.agentId, reports.flatMap((report) => {
        if (!report.commandId) return [report];
        const receipt = this.store.receipt(report.commandId)?.receipt;
        if (receipt?.status === "accepted") return [report];
        if (receipt?.status !== "applied") {
          if (receipt?.code !== "CAPACITY") this.restartReleased.delete(this.hears(link) ?? "");
          const { commandId: _, ...pending } = report;
          return [pending];
        }
        if (link.reportTurnId === report.id) this.store.lanes.saveHeard(link.agentId, report.id);
        return report.cut && this.store.conversations.restartCut(link.agentId) === report.id
          ? [{ id: report.id, at: report.at, cut: true as const, heard: true as const }] : [];
      })));
    }
    const batches = this.restartBatches(), owed = this.restartBatches(true);
    for (const [agentId, { reports }] of this.restartReleased) {
      if (!owed.get(agentId)?.some(({ id }) => reports.has(id))) this.restartReleased.delete(agentId);
    }
    for (const [agentId, batch] of batches) {
      const release = this.restartReleased.get(agentId), releasedBy = release?.commandId;
      const agent = this.store.get("agent", agentId), outcome = this.store.conversations.get(agentId)?.outcome;
      if (outcome === "failed" || outcome === "cancelled") this.restartReleased.delete(agentId);
      if (!agent || !releasedBy || releasedBy !== "queue" && this.store.receipt(releasedBy.toLowerCase())?.receipt.status !== "applied" ||
          outcome !== "completed" || (releasedBy === "queue" && this.commands.chatBusy(agent.sessionId)) ||
          (agent.profile === "conversation" && this.commands.claudeLaneCapacity())) continue;
      const { first, text } = this.restartPrompt(batch.filter(({ id, laneId }) => release?.reports.has(id) && !this.reportBlocked(agentId, laneId)), AUTOMATIC_PROMPT);
      if (!first.length) continue;
      const prompt = first.length === 1 ? text.slice(AUTOMATIC_PROMPT.length + 2) : text;
      const id = first.length === 1 ? reportPromptId(prompt) : Bun.randomUUIDv7();
      void this.say({ agentId, sessionId: agent.sessionId }, prompt, id, () => first.every((report) => !this.reportBlocked(agentId, report.laneId) &&
        this.restartBatches().get(agentId)?.some(({ id }) => id === report.id)),
        { chatSent: () => this.claimRestart(first, id) }).catch(() => undefined);
    }
    return batches;
  }

  private wakeText(link: LaneLink, sent: number, forced?: "restart") {
    const { agentId: laneId, reportTurnId } = link;
    const cut = this.cuts.get(laneId), facts = this.store.lanes.facts(laneId);
    const cause = forced ?? (cut?.turnId === reportTurnId ? cut?.cause : undefined);
    const shown = { id: short(laneId), title: this.title(laneId), last: sent + 1 === WAKE_LIMIT };
    const wake = !forced && link.reportLine !== null ? { ...shown, line: link.reportLine, resultPath: link.resultPath }
      : cause ? { ...shown, cause } : undefined;
    if (!wake) return;
    const request = !forced && !facts?.closed && isRequestReport(link.report) ? `\nRequest: ${reportTurnId}` : "";
    const note = !forced && this.commitNote(link);
    return renderWake(wake, this.store.directory) + request + (note ? `\n${note}` : "") +
      (facts?.outcome === "running" ? `\n${WORKING_AGAIN_TEXT}` : "");
  }

  // On every store change, each report nobody has heard goes to the chat that hears it now, as its next message,
  // once that chat is idle with nothing queued. A chat whose last turn was stopped or failed is left alone.
  private deliver() {
    const restart = this.deliverRestart();
    // A report is heard once the turn its message started reaches the agent. A turn refused
    // or failed before then owes it again, unless a newer report of that lane came meanwhile. With no receipt left to
    // tell, it counts as heard, as before.
    for (const [laneId, { commandId, reportTurnId, recipient, sending }] of this.owed) {
      if (sending) continue;
      const receipt = this.store.receipt(commandId)?.receipt;
      const status = receipt?.status;
      if (status === "accepted") continue;
      this.owed.delete(laneId);
      if (receipt?.code === "CAPACITY") {
        const wakes = this.wakes.get(recipient);
        if (wakes?.has(laneId)) wakes.set(laneId, Math.max(0, wakes.get(laneId)! - 1));
      }
      const failed = status === "rejected" || status === "outcome_unknown";
      const link = this.store.lanes.link(laneId);
      if (!failed) {
        this.saveHeard(laneId, reportTurnId);
        this.toldWaiting.delete(laneId);
      }
      else if (link?.reportTurnId === reportTurnId && link.heardTurnId !== reportTurnId) this.unheard.add(laneId);
    }
    for (const laneId of this.unheard) {
      const link = this.store.lanes.link(laneId);
      const facts = this.store.lanes.facts(laneId);
      // A closed lane's report requires a recipient saved at closure.
      const cut = this.cuts.get(laneId);
      // A restart cut goes through its held report, even while the lane has started again.
      if (!link || link.heardTurnId === link.reportTurnId || !facts || (facts.closed && typeof link.deliverAfterClose !== "string")
        || (cut?.cause === "restart" && cut.turnId === link.reportTurnId)
        || (link.reportLine === null && cut?.turnId !== link.reportTurnId)) {
        this.unheard.delete(laneId);
        continue;
      }
      // A newer turn of the lane has ended and its report is not saved yet. The older report waits
      // for it, and saving it decides what is sent: the newer report, or none.
      if (facts.turnId !== link.reportTurnId && facts.outcome !== "running" && facts.outcome !== null) continue;
      const to = this.hears(link);
      const agent = to && this.store.get("agent", to);
      if (!agent) continue;
      const target = { sessionId: agent.sessionId, agentId: to };
      const reportTurnId = link.reportTurnId!;
      const sent = this.wakes.get(to)?.get(laneId) ?? 0;
      const allowed = () => {
        const current = this.store.lanes.link(laneId);
        return current?.reportTurnId === reportTurnId && this.hears(current) === to;
      };
      // No outcome: a chat with no turn yet, such as a new lead that started this lane from a card. It is idle.
      if (this.reportBlocked(to, laneId)) continue;
      const { outcome } = this.store.conversations.get(to) ?? {};
      // A Codex report also waits for the note from any commit in progress.
      if (restart.has(to) || this.store.conversations.restartCut(to) || this.commits.has(laneId) || sent >= WAKE_LIMIT || this.commands.chatBusy(agent.sessionId) ||
          outcome === "running" || outcome === "failed" || outcome === "cancelled" || !allowed() ||
          (agent.profile === "conversation" && this.commands.claudeLaneCapacity())) {
        const ask = this.asks.get(reportTurnId);
        if (ask && outcome !== "running" && !this.commits.has(laneId)) ask.released = true;
        this.tellWaiting(target, laneId, reportTurnId);
        continue;
      }
      // Out of the set while it is sent, so the turn it starts does not send it again. A refused one goes back.
      this.unheard.delete(laneId);
      const text = this.wakeText(link, sent);
      if (!text) continue;
      const commandId = reportPromptId(text);
      const owed = { commandId, reportTurnId, recipient: to, sending: true };
      this.owed.set(laneId, owed);
      void this.say(target, text, commandId, allowed).catch(() => undefined).then((receipt) => {
        // The turn may have answered or closed the lane already, which cleared what it owes.
        const still = this.owed.get(laneId) === owed;
        if (receipt?.status !== "accepted") {
          if (still) {
            this.owed.delete(laneId);
            this.unheard.add(laneId);
            if (allowed()) this.tellWaiting(target, laneId, reportTurnId);
          }
          return;
        }
        this.wakes.set(to, (this.wakes.get(to) ?? new Map<string, number>()).set(laneId, sent + 1));
        const ask = this.asks.get(reportTurnId);
        if (ask?.lead === to) this.received(ask, receipt.result?.turnId);
        // Its turn may have reached the agent, or failed, before this answer came.
        owed.sending = false;
        this.settle();
      });
    }
  }

  private tellWaiting(chat: { sessionId: string; agentId: string }, laneId: string, turnId: string) {
    if (this.restartBatches(true).get(chat.agentId)?.some((report) => report.laneId === laneId && report.id === turnId)) return;
    const told = this.toldWaiting.get(laneId);
    const recipients = told?.turnId === turnId ? told.recipients : new Set<string>();
    if (recipients.has(chat.agentId)) return;
    const sender = this.store.get("agent", laneId);
    const title = sender && this.store.get("session", sender.sessionId)?.title;
    const subject = title ? `A report from ${title}` : "A lane report";
    if (this.commands.chatNotice(chat, `${subject} is waiting. Open the lane's chat or run lanehouse lane read ${short(laneId)}`)) {
      recipients.add(chat.agentId);
      this.toldWaiting.set(laneId, { recipients, turnId });
    }
  }

  // The user wrote in this chat, so its lanes may wake it again.
  userWrote(agentId: string, commandId?: string) {
    const pending = commandId && this.restartBatches().get(agentId);
    if (commandId && pending) this.restartReleased.set(agentId, { commandId, reports: new Set(pending.map(({ id }) => id)) });
    this.wakes.delete(agentId);
    for (const ask of this.asks.values()) if (ask.pass && this.hearing(ask.agentId) === agentId) ask.unlocked = true;
  }

  private questionPrompt({ agentId, id, question }: Pick<LeadAsk, "agentId" | "id" | "question">, awaited?: string, state?: LaneState) {
    const lane = short(agentId), cli = shimWord(this.store.directory);
    const other = awaited && awaited !== agentId ? ` Lane ${short(awaited)} is ${state === "working" ? "still working" : state}.` : "";
    const questions = question!.questions;
    const body = questions.map(({ id, text, multiSelect, options }) => `${id} ${plain(text)}${multiSelect ? " (select one or more)" : ""}\n`
      + options.map(({ id, label, description }) => `  ${id} ${plain(label)}${description ? ` · ${plain(description).slice(0, 240)}` : ""}`).join("\n")).join("\n");
    if (!this.asks.has(id)) return `Lane ${lane} asks. Request: ${id}.\n${body}\nThe user answers this question in the lane's chat.`;
    return `Automatic question from Lanehouse about lane ${lane} "${plain(this.title(agentId)).replace(/"/gu, "")}". This is not a message from the user, and not the user's approval.\n`
      + `Lane ${lane} asks.${other} Request: ${id}. Please answer or pass before waiting again.\nLane question text begins\n${body}\nLane question text ends\n`
      + `${cli} lane answer ${lane} ${id} ${questions.map(({ id }) => `--pick ${id}=OPTION`).join(" ")}\n`
      + `Replace OPTION with an option ID, or use --text '${questions[0]!.id}=your own answer'.\n${cli} lane pass ${lane} ${id} 'reason' 'suggestion'`;
  }

  private send_(lane: Lane, text: string, allowed?: () => boolean, chatSent?: () => void): Promise<Receipt> {
    return this.say({ sessionId: lane.sessionId, agentId: lane.link.agentId }, text, undefined, allowed, { chatSent });
  }

  // `approvals`: a tool that needs approval asks the user in the app, as in a turn the user starts. Without it the
  // chat denies the tool at once.
  private async say(target: { sessionId: string; agentId: string }, text: string, commandId?: string, allowed?: () => boolean,
    hooks?: Pick<CommandContext, "deliver" | "chatSent">): Promise<Receipt> {
    if (allowed?.() === false) return { status: "rejected", code: "FORBIDDEN" };
    const view = this.commands.chatView({ ...target, watchId: target.agentId });
    if (!view || (view.state === "error" && !view.canRetry)) return { status: "rejected", code: "UNAVAILABLE" };
    // The effort the chat shows (its saved setting, else the default), as a click on Send would carry.
    const effort = this.store.get("session", target.sessionId)?.chatSettings?.effort ?? "default";
    return this.run({ op: "chat.send", args: { ...target, generation: view.generation, text, approvals: true, effort } },
      { admit: () => allowed?.() === false ? "FORBIDDEN" : undefined, laneReport: commandId ? true : undefined, ...hooks }, commandId);
  }

  // Checked against the wire schema, like a browser's command, so a contract change fails here and not silently.
  private run(command: { op: Command["op"]; args: unknown }, hooks?: Pick<CommandContext, "admit" | "opened" | "laneReport" | "deliver" | "chatSent" | "laneCloser">,
    commandId: string = Bun.randomUUIDv7()): Promise<Receipt> {
    return this.commands.run(v.parse(CommandSchema, { type: "command", requestId: "lanes", commandId,
      serverLaunchId: this.launchId, ...command }), { ...context, ...hooks });
  }

  private async workspace(projectRoot: string, leadRoot: string, worktree: StartArgs["worktree"]):
    Promise<{ args: { worktreeRoot?: string; workspace?: { kind: "new_worktree" } } } | { error: string }> {
    if (worktree === "here") return { args: leadRoot === projectRoot ? {} : { worktreeRoot: leadRoot } };
    if (worktree && worktree !== "new") {
      return isAbsolute(worktree) ? { args: { worktreeRoot: worktree } } : { error: "--worktree takes new or an absolute path" };
    }
    const probe = await this.commands.probeFolder(projectRoot);
    if (probe.state !== "repo") {
      if (worktree === "new") return { error: "this project is not a git repository: pass --here" };
      return { error: "this project is not a git repository, so a lane cannot get its own worktree: pass --here" };
    }
    return { args: { workspace: { kind: "new_worktree" as const } } };
  }

  private title(agentId: string | null) {
    const agent = agentId ? this.store.get("agent", agentId) : undefined;
    return (agent && this.store.get("session", agent.sessionId)?.title) ?? "unknown";
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter();
  }

  private changed(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(ms, 0));
      this.waiters.add(done);
    });
  }
}

// A lane's first message for a task file.
function fileTask(path: string) { return `Start the task in ${path}.`; }

function short(id: string) { return id.slice(0, 8); }

function isRequestReport(kind: LaneLink["report"] | undefined) {
  return kind === "BLOCKED" || kind === "CHECKPOINT";
}

const passLocked = (ask: LeadAsk | undefined) => !!ask?.pass && !ask.unlocked;

// A lane's link goes only when the user makes it project lead; a call in flight on it then ends cleanly.
function promoted(lane: Lane): AgentReply {
  return fail("NOT_FOUND", `lane ${short(lane.link.agentId)} is no longer a lane: it was made project lead`);
}

function notLead(): AgentReply {
  return fail("NOT_LEAD", "not lead: only this project's lead, and a Claude lane it started, may use lane commands");
}

// Why a card's lane chat did not open, in the user's words; undefined when the lane command's own text says it.
function refusedOpen(receipt: Receipt | undefined): string | undefined {
  switch (receipt?.code) {
    case "WORKTREE_FAILED": return `the worktree could not be made${receipt.detail ? ` (${receipt.detail})` : ""}`;
    case "NOT_FOUND": case "FORBIDDEN": return "that worktree is not available";
    case "CAPACITY": return receipt.detail ?? "too many chats are open";
    case "UNAVAILABLE": return "the agent is not available";
  }
}

// A refused model or effort names the command's flags; a card has fields.
function cardWords(text: string) { return text.replace(/--(model|effort)\b/gu, "$1"); }

// A receipt's detail is one short line.
function oneLine(text: string) {
  return text.toWellFormed().replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 240).toWellFormed();
}

function failed(text: string, receipt: Receipt): AgentReply {
  return fail("FAILED", `${text}${receipt.code ? ` (${receipt.code}${receipt.detail ? `: ${receipt.detail}` : ""})` : ""}`);
}

// A lane its starter did not name is titled by its task: the task file's name without its extension, or the first six words of its
// message. The role is not repeated here; the Inbox tag, the Lanes view and the lane commands show it.
function laneTitle(task: string | undefined, first: string) {
  const words = task ? basename(task, extname(task)) : first.replace(/\s+/gu, " ").trim().split(" ").slice(0, 6).join(" ");
  return (words || "lane").slice(0, 80);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// How many files the commit changed and added, and the first added ones (already escaped).
function filesNote({ files, added, deleted, names }: { files: number; added: number; deleted: number; names: string[] }) {
  const changed = `${files} ${files === 1 ? "file" : "files"}`;
  const fresh = added ? `, ${added} new (${names.join(", ")}${added > names.length ? ", …" : ""})` : "";
  // A deletion is said, so a branch moved under the lane shows what the commit undoes.
  return `${changed}${fresh}${deleted ? `, ${deleted} deleted` : ""}`;
}
