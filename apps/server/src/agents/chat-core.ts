import type {
  Agent, ChatActivity, ChatApprovalPage, ChatApprovalRequest, ChatAuth, ChatEntry, ChatEntryApproval, ChatEntryQuestion,
  ChatPage, ChatPeekSummary, ChatQuestionRequest, ChatTurnOutcome, ChatUsage, ChatView, ChatQueue, LaneDraft,
  ChatModel, ChatRetry, ChatSettings, ChatStepOutputPage, ChatUsageLimit, ClientMessage, Command, ErrorCode, Receipt, SentEffort, Status,
} from "../../../../packages/contracts/src/index.ts";
import { CHAT_APPROVAL_PAGE_BYTES, CHAT_APPROVAL_PAGE_UNITS, CHAT_STEP_OUTPUT_BYTES, CHAT_QUEUE_LIMIT, CHAT_QUEUE_PREVIEW_UNITS, cleanChatTitle, CONVERSATION_PLACEHOLDER_TITLE, LEAD_ANSWER,
  LABEL_MAX_LENGTH, slashCommandTreatment } from "../../../../packages/contracts/src/index.ts";
import { reportOf } from "../lanes/report-prompt.ts";
import { parseReport } from "../lanes/report.ts";
import type { StateStore } from "../store.ts";
import type { Binding, BindingStopReason, CurrentBinding, QueuedMessage, SavedPlan, SavedQuestion } from "./conversation-state.ts";
import type { ChatClock } from "./claude/port.ts";
import type { ClaudeModelCatalog } from "./claude/command-catalog.ts";
import { replyAnswers, type HeldQuestions } from "./claude/requests.ts";
import { approvalPageText, type approvalReview, type ApprovalBody } from "./claude/approvals.ts";
import { roleReceiptMarker, type Told } from "../roles/notices.ts";
import { INTERRUPTED_WITHOUT_PROMPT, questionItems, limit, stepText, Timeline, type HistoryAnchor, type KeptNotice, type LastReply, type ReportReplyRef } from "./claude/timeline.ts";

// The chat core: a room per chat, its turn, the queue, asks (approvals and questions), Stop, the view and its
// history pages, and recovery after a restart. A driver subclass runs one kind of agent behind the calls declared
// at the end of ChatCore; ClaudeChats (claude/runtime.ts) is the first.

export const INTERRUPT_MS = 5_000;
// How long a stop of the server waits for the replies it interrupts to end, all chats together.
const CLOSE_REPLIES_MS = 2_000;
export const VIEW_BYTES = 48 * 1024;
// How far drafted lanes may take a view past that, which still leaves room in the 64 KiB frame for its other fields.
const DRAFTS_OVER_BYTES = 4 * 1024;
export const PENDING_REQUEST_BYTES = 40 * 1024; // Leave at least 8 KiB of the view budget for entries.
const HISTORY_CURSORS = 64;
const PEEK_READ_SLOTS = 2;

function stepOutputText(output: SavedStepOutput, offset?: number) {
  const bytes = Buffer.from(stepText(output.text));
  const bound = Math.max(0, bytes.length - CHAT_STEP_OUTPUT_BYTES);
  let first = bound;
  while (first < bytes.length && (bytes[first]! & 0xc0) === 0x80) first++;
  const text = bytes.subarray(first).toString("utf8");
  const end = offset ?? text.length;
  if (end > text.length || /^[\uDC00-\uDFFF]/u.test(text[end] ?? "")) return;
  let start = Math.max(0, end - CHAT_APPROVAL_PAGE_UNITS);
  if (/^[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start++;
  return { text: text.slice(start, end), previous: start || undefined, partial: bound > 0 ? "limit" as const : output.partial,
    totalBytes: output.totalBytes ?? (bound > 0 ? bytes.length : undefined) };
}
const PEEK_ABANDONED_LIMIT = 4;
const PEEK_READ_MS = 750;
const BINDING_STOP_REASONS = {
  conversation_reset: "The conversation was reset outside this chat.",
  workspace_changed: "Claude chat opened in a different folder.",
  session_changed: "This chat's Claude session changed and it can no longer send messages.",
} satisfies Record<BindingStopReason, string>;
export function bindingStopMessage(reason: BindingStopReason | null, fresh = false) {
  const detail = reason ? BINDING_STOP_REASONS[reason] : "This Claude chat was stopped after its session or folder changed.";
  const nextStep = fresh ? "Start a fresh session to continue here." : "Start a new chat to continue.";
  return `${detail} ${nextStep}`;
}
const RECOVERY_BLOCKED = "Claude chat sends are disabled because a previous chat process could not be verified.";
export const MODE_ACCESS = { plan: 0, default: 1, acceptEdits: 2, auto: 3, bypass: 4 } as const;
export type PlanParent = {
  runningMode(id: string, atLaneStart: boolean): ChatSettings["mode"] | null;
  canInheritFullAccess(id: string): boolean;
};
export type Workspace = { agent: Agent; cwd: string };
export type Target = { agentId: string; sessionId: string };
type PeekRead = { result: ChatPeekSummary; key: string };
export type FreshContext = Extract<Command, { op: "chat.fresh_context" }>["args"];
export type Send = Extract<Command, { op: "chat.send" }>["args"];
type Enqueue = Extract<Command, { op: "chat.queue" }>["args"];
type QueueRemove = Extract<Command, { op: "chat.queue_remove" }>["args"];
type QueueResume = Extract<Command, { op: "chat.queue_resume" }>["args"];
// A message waiting for the next turn. Its id is the queue command's id. The turn it becomes gets a prompt id the
// server makes, so it can never meet a durable command's receipt that reuses a client id after the live one expired.
// `turnId` marks the message being sent: it stays (hidden) until the model has it, so a failure cannot lose it.
// Its preview is made once, so a watched view never rescans the waiting text.
type QueueItem = QueuedMessage & { sessionId: string } & ReturnType<typeof queuePreview>;
export type SendAttempt = { receipt: Receipt; chatTitle?: string; dispatch?: () => void; turn?: Turn };
export type HistoryCut = { ordinal: number; at?: HistoryAnchor | { entryId: string }; boundary?: true };
type SegmentPreview = { binding: CurrentBinding; timeline?: Timeline };
export type Answer = Extract<Command, { op: "question.answer" }>["args"];
export type Decide = Extract<Extract<Command, { op: "approval.decide" }>["args"], { sessionId: string }>;
export type ApprovalDetail = Extract<ClientMessage, { type: "chat.approval.detail" }>;
export type StepOutputRequest = Extract<ClientMessage, { type: "chat.step.output" }>;
export type SavedStepOutput = { text: string; partial?: "provider" | "limit" | "missing"; totalBytes?: number };
export type RequestIdentity = Pick<ChatQuestionRequest, "id" | "revision" | "turnId" | "entryId" | "askedAt">;
// What the core reads of a driver's live process.
export type CoreRuntime = { closing?: Promise<void>; initialized: boolean; timeout?: () => void; interrupted?: boolean };
// Live callbacks belong to their runtime. Saved questions support a later chat message.
type Pending<R, Res> = RequestIdentity & {
  runtime: R;
  unbind(): void;
  resolve(result: Res): void;
};
export type Ask<R, Res> = Pending<R, Res> & ({
  kind: "question";
  input: Record<string, unknown>;
  held: HeldQuestions;
} | {
  kind: "approval";
  input?: Record<string, unknown>;
  body: ApprovalBody;
  file?: ReturnType<typeof approvalReview>["file"];
  // For a plan read from its file: true while the file still holds the reviewed text.
  planUnchanged?: () => boolean;
  fromSubagent: boolean;
  row: ChatEntryApproval;
  toolUseID: string;
  laneReasonType?: "hook" | "rule";
  hideLaneCommand?: boolean;
  programInput?: { itemId: string; command?: string | null; sessionId?: string };
});
export type LaneApproval = {
  body: ApprovalBody; reasonType?: "hook" | "rule"; command?: string; programInput: boolean; fromSubagent: boolean; hideCommand?: boolean;
};
export type AskState = "answered" | "declined" | "cancelled" | "allowed" | "denied";
type NativeStop = { turnId: string; unfinishedSteps: ReadonlySet<string> };
// A finished turn has no live callback. Rebuild its approval details from the thread on load.
type CompletedPlan = { ref: SavedPlan; review?: ReturnType<typeof approvalReview> };

export type Turn = {
  retry?: ChatRetry;
  id: string;
  commandId: string;
  restartCut?: string;
  // The effort the chat showed when this prompt was sent; it goes out at exactly this level or not at all.
  effort: SentEffort;
  startedAt: string;
  resumeOnly?: boolean;
  title?: string;
  submitted: boolean;
  own?: true;
  waking?: true;
  laneReport?: true;
  deliver?(): boolean;
  userStop?: true;
  beforeSend?: CurrentBinding;
  beforeWake?: Binding;
  // Plans-folder Write/Edit calls this turn by tool_use id, until their results arrive.
  planWrites?: Map<string, string>;
  // The last plans-folder file this chat wrote or edited successfully in this turn (its ExitPlanMode plan).
  planWrite?: string;
  proposal?: CompletedPlan;
  approvedPlan?: true;
  settings?: ChatSettings;
  approvals?: true;
  preparingFresh?: true;
  nativeModeNotice?: string;
  // The saved question this prompt answers; removed only once the prompt is delivered.
  recovered?: SavedQuestion;
  freshAdmissionGeneration?: string;
  // The CLI has the prompt (started, echo or stream): the delivery deadline no longer applies.
  confirmed?: boolean;
  // The prompt reached the model (echo, stream or reply): only this stamps applied.
  delivered?: boolean;
  // Delivery has been recorded (receipt, binding, transcript) for this turn.
  applied?: boolean;
  queued?: boolean;
  // The role notice the prompt hook added to this prompt; saved as told once the prompt is delivered.
  roleTold?: Told;
  // The told record the hook read when it chose roleTold (null: none); delivery saves only if it is unchanged.
  roleBase?: Told | null;
  // roleTold was saved. Every delivery frame confirms the turn; the notice is saved on the first only, so a later
  // frame cannot overwrite a newer notice a compaction saved meanwhile.
  roleSaved?: boolean;
  // The text pushed to the CLI, so the prompt hook can tell the user's prompt from one the CLI made.
  promptText?: string;
  // The plain-text reason the CLI gave when its own prompt check stopped this prompt.
  blockReason?: string;
  // prompt_submit_outcome.kind of the frame that gave the reason (blocked_by_hook, stopped_by_hook), if any.
  blockKind?: string;
  // The model answered: a stream or assistant frame for this turn.
  replied?: boolean;
  // The model named by this turn's own reply, the one its result's modelUsage window is measured on.
  answeredModel?: string;
  cancelDelivery?: () => void;
  interrupt?: {
    result: PromiseWithResolvers<Receipt>;
    cancelDeadline: () => void;
    state: "stopping" | "unconfirmed";
  };
};
// `taskFile`: the file a --task draft names, so an unedited card starts the lane with its file link.
export type SavedLaneDraft = LaneDraft & { taskFile?: string };
export type Room<R, Res> = {
  binding: CurrentBinding;
  // A compaction notice given and not yet heard; the next message tells it again if that CLI does not go on.
  roleCompact?: { runtime: R; told: Told; base: Told | null };
  // A message since this server started carried the role, or none was due. Until then a chat that was ever told
  // a role hears it again: a compaction resend pending at a restart is not kept (a duplicate is harmless).
  roleChecked?: true;
  cwd?: string;
  generation: string;
  modeChange?: { from: NonNullable<ChatSettings["mode"]> | null; to: NonNullable<ChatSettings["mode"]>; awaitingBypass?: true };
  revision: number;
  state: ChatView["state"];
  message?: string;
  status: Status;
  timeline: Timeline;
  auth?: ChatAuth;
  // The opaque id of the account last signed in for this chat, never shown: store-wide windows are per account.
  account?: string;
  configuredModel?: string;
  shownModels?: ChatModel[];
  shownSelectedModel?: ChatModel;
  shownUltracodeAvailable?: boolean;
  // The last list a live CLI reported, with the count of workspace refreshes completed when it came. It is newer than
  // the workspace list, so it outlives its CLI and wins, for the view and effortGate alike, until another live report
  // or any completed workspace refresh supersedes it. Nothing brings it back.
  liveModels?: { models: ClaudeModelCatalog; refreshes: number };
  modelDiscoveryFailed?: boolean;
  context?: ChatView["context"];
  usage?: ChatUsage;
  usageLimit?: ChatUsageLimit;
  usageLimitTurnId?: string;
  history: { revision: string; cursors: Map<string, HistoryCut> };
  loading?: Promise<void>;
  // A failed load that may be tried again: by a watch this room has not seen yet (the browser
  // reopening the chat, or the first watch after a load with none open) or by a send; never by the repeated polls
  // of watches it has seen.
  loadFailed?: boolean;
  watchIds?: Set<string>;
  preview?: { revision: number; entries: ChatEntry[]; truncated: boolean; before?: HistoryCut };
  previous?: SegmentPreview;
  runtime?: R;
  turn?: Turn;
  asks: Map<string, Ask<R, Res>>;
  recoveredQuestions: Map<string, SavedQuestion>;
  plan?: CompletedPlan;
  legacyRestored?: true;
  // Messages queued while Claude works. Paused after Stop, a failure or a restart. The items change only together with
  // their rows in the store (setQueue, admitHead, confirm, finish), so a restart or a crash finds the same queue.
  queue?: { items: QueueItem[]; paused?: true };
  // Notices that outlive a reading of the history, each with its place. In memory, as the queue is.
  keptNotices?: KeptNotice[];
  // "Start a lane" cards this chat drafted as project lead, in server memory for this launch only. They stay with the
  // chat when it stops being lead: only the lead's room shows them, and only the lead's start is accepted.
  laneDrafts?: SavedLaneDraft[];
  // Stops for this room's running turn that are still in their workspace check. While any is unresolved, no new
  // turn is reserved: not a typed send, not a queued message, not Resume.
  stopsPending?: number;
  // Bumped for each context reading, so only the latest one is kept.
  contextReading?: number;
};
type AnyRoom = Room<CoreRuntime, unknown>;
// Why a turn ended with no reply of its own when nobody chose that: it failed, or a restart cut it.
export type UnexpectedEnd = "failed" | "restart" | { detail: string };

export abstract class ChatCore<R extends CoreRuntime, Res> {
  protected readonly rooms = new Map<string, Room<R, Res>>();
  private readonly peekReads = new Map<string, PeekRead>();
  private pendingPeekReads = 0;
  private abandonedPeekReads = 0;
  protected closed = false;
  // The server is stopping: running replies may still end, and nothing new starts.
  private stopping = false;
  // Each chat's last turn that ended for a cause nobody chose (chat, then that turn and its cause). In memory
  // only: a turn that ended before this launch has no known cause, so nobody is told about it.
  private readonly unexpectedEnds = new Map<string, { turnId: string; cause: UnexpectedEnd }>();

  constructor(
    protected readonly store: StateStore,
    protected readonly clock: ChatClock,
    protected readonly workspace: (target: Target) => Workspace | undefined,
    protected readonly verifyWorkspace: (cwd: string) => Promise<boolean>,
    protected readonly recoveryBlocked?: () => boolean,
    // A chat whose worktree Remove is deleting: nothing new starts there, queued messages included.
    protected readonly sessionBlocked?: (sessionId: string) => boolean,
  ) {}


  protected runs(agentId: string) {
    return this.store.get("agent", agentId)?.profile === this.profile;
  }

  async recover() {
    this.store.write(() => this.store.conversations.expireRequests());
    for (const pending of this.store.conversations.pendingFresh()) {
      if (!this.runs(pending.agentId)) continue;
      this.store.write(() => {
        this.store.conversations.dropFreshReservation(pending.agentId, pending.turnId);
        this.updateReceipt(pending.commandId, reject("UNAVAILABLE"));
        this.putStatus(pending.agentId, this.status("ready", "lifecycle"));
      });
    }
    for (const binding of this.store.conversations.pending()) {
      if (!this.runs(binding.agentId)) continue;
      const agent = this.store.get("agent", binding.agentId);
      const target = agent && { agentId: agent.id, sessionId: agent.sessionId };
      const space = target && this.workspace(target);
      let confirmed = false;
      if (binding.commandId && space && await this.verifyWorkspace(space.cwd)) {
        try { confirmed = await this.hasSavedPrompt(binding, space.cwd); } catch {}
      }
      const { turnId, commandId } = binding;
      if (!agent || !turnId) continue;
      const priorWake = !commandId && !binding.stopped ? this.beforeWakeReport(binding) : undefined;
      // The restart cut this turn; its end is not a Stop the user gave. A chat stopped before the restart (a reset,
      // a moved folder or session) was not cut by it, so its turn's end keeps no known cause.
      if (!binding.stopped && !priorWake) this.unexpectedEnds.set(agent.id, { turnId, cause: "restart" });
      this.store.write(() => {
        if (!binding.stopped && !this.store.get("session", agent.sessionId)?.closedAt) {
          this.store.conversations.markRestart(agent.id, turnId);
        }
        if (priorWake) this.store.conversations.restoreTurn(priorWake, turnId);
        else this.store.conversations.finish(agent.id, turnId, "cancelled", this.profile === "codex-chat" ? null : turnId);
        if (confirmed && commandId) {
          this.confirmDelivery(binding, this.store.receipt(commandId)?.chatTitle);
          if (!binding.delivered) this.store.recordNativeMode(agent.id);
          this.store.conversations.removeAnswered(commandId);
        }
        // The agent has this queued message, so it is not sent again.
        if (confirmed) this.store.conversations.dropDelivered(turnId);
        if (commandId) this.updateReceipt(commandId, confirmed ? { status: "applied" } : uncertain());
        this.putStatus(agent.id, this.status("ready", "lifecycle"));
      });
    }
    this.store.write(() => {
      for (const { agentId } of this.store.conversations.stopped()) {
        const agent = this.store.get("agent", agentId);
        if (agent && this.runs(agentId) && agent.status.reason !== "failed") this.putStatus(agentId, this.stoppedStatus());
      }
      for (const question of this.store.conversations.savedQuestions()) {
        if (!this.runs(question.agentId)) continue;
        const agent = this.store.get("agent", question.agentId);
        const room = agent && this.room(agent);
        if (!room || room.binding.stopped || room.binding.nativeId !== question.nativeId) continue;
        room.recoveredQuestions.set(question.id, question);
        this.store.conversations.saveQuestion(question, room.generation);
        room.status = this.status("waiting_question", "protocol");
        this.putStatus(question.agentId, room.status);
      }
      if (this.profile === "codex-chat") for (const ref of this.store.conversations.savedPlans()) {
        const agent = this.store.get("agent", ref.agentId);
        const room = agent && this.runs(agent.id) && this.room(agent);
        if (!room) continue;
        room.plan = { ref };
        this.store.conversations.savePlan(ref, room.generation);
        room.status = this.status("waiting_approval", "protocol");
        this.putStatus(ref.agentId, room.status);
      }
      this.recoverQueues();
    });
  }

  // Every queue comes back paused: nothing is sent until the user presses Resume queue. A message whose delivery had
  // begun, with no proof in the saved conversation that it arrived, may have been sent.
  private recoverQueues() {
    this.store.conversations.dropClosedQueues();
    for (const { agentId } of this.store.conversations.queuedChats()) {
      const agent = this.runs(agentId) ? this.store.get("agent", agentId) : undefined;
      const room = agent && this.room(agent);
      if (!room) continue;
      const items = this.store.conversations.queue(agentId).map((saved): QueueItem => {
        const item = { ...saved, sessionId: agent.sessionId, ...queuePreview(saved.text) };
        return item.turnId ? putBack(item, true) : item;
      });
      this.store.conversations.saveQueue(agentId, items);
      room.queue = { items, paused: true };
    }
  }

  // The cause of this chat's turn end when nobody chose it; undefined for a Stop, a reply, or an unknown cause.
  unexpectedEnd(agentId: string, turnId: string): UnexpectedEnd | undefined {
    const end = this.unexpectedEnds.get(agentId);
    return end?.turnId === turnId ? end.cause : undefined;
  }

  // A watch ended: its id is forgotten, so the room keeps only live watches.
  unwatch(target: { agentId: string; watchId: string }) {
    this.rooms.get(target.agentId)?.watchIds?.delete(target.watchId);
  }

  matchesGeneration({ agentId, generation }: Pick<Send, "agentId" | "generation">) {
    return this.rooms.get(agentId)?.generation === generation;
  }

  view(target: Target & { watchId: string }): ChatView {
    const space = this.workspace(target);
    const room = space && this.room(space.agent);
    if (!room || this.closed) {
      return {
        type: "chat.view", watchId: target.watchId, agentId: target.agentId, sessionId: target.sessionId,
        generation: target.watchId, revision: 0, state: "error", status: this.status("unknown", "lifecycle"),
        entries: [], truncated: false, message: "Conversation unavailable in this workspace.",
      };
    }
    if (this.store.conversations.handoff(room.binding.agentId)) {
      return {
        type: "chat.view", watchId: target.watchId, sessionId: target.sessionId, agentId: target.agentId,
        generation: room.generation, revision: room.revision,
        state: "error", status: room.status, entries: [], truncated: false, legacyTerminal: "blocked",
      };
    }
    const newWatch = !(room.watchIds ??= new Set()).has(target.watchId);
    room.watchIds.add(target.watchId);
    if (!room.loading || (room.loadFailed && newWatch)) this.startLoad(room, space.cwd);
    const { models, selectedModel, settings, stillRuns, accessReview, ultracodeAvailable, ultracodeRefused } = this.viewSettings(room, space.cwd, target.sessionId,
      target.watchId === target.agentId ? undefined : newWatch);
    if ((models !== room.shownModels && JSON.stringify(models) !== JSON.stringify(room.shownModels)) ||
        JSON.stringify(selectedModel) !== JSON.stringify(room.shownSelectedModel) ||
        ultracodeAvailable !== room.shownUltracodeAvailable) {
      room.shownModels = models;
      room.shownSelectedModel = selectedModel;
      room.shownUltracodeAvailable = ultracodeAvailable;
      room.revision++;
    }
    const pending = publicRequests(room);
    const queue = publicQueue(room);
    const retry = room.turn?.interrupt ? undefined : room.turn?.retry;
    const usageLimit = this.liveUsageLimit(room);
    if (room.usageLimit && !usageLimit) { this.setUsageLimit(room); room.revision++; }
    const fixed = jsonSize(pending) + (queue ? jsonSize(queue) : 0) + (models ? jsonSize(models) : 0) +
      (selectedModel ? jsonSize(selectedModel) : 0) + jsonSize({ retry, usageLimit }) - 2;
    // Pending questions and approvals come first: drafts that would push the view past its frame wait until those are
    // answered, or the room would get no view at all.
    const drafts = room.laneDrafts?.map(({ taskFile: _taskFile, ...draft }) => draft);
    const laneDrafts = drafts && fixed + jsonSize(drafts) <= VIEW_BYTES + DRAFTS_OVER_BYTES ? drafts : undefined;
    if (room.preview?.revision !== room.revision) {
      const budget = VIEW_BYTES - fixed - (laneDrafts ? jsonSize(laneDrafts) : 0);
      room.preview = { revision: room.revision, ...this.visibleHistory(room, Math.max(0, budget)) };
    }
    const { entries, truncated, before } = room.preview;
    const { turnId, outcome } = room.turn?.preparingFresh
      ? { turnId: room.turn.id, outcome: "running" as const } : room.binding;
    const canRecoverFresh = this.recoverable(room.binding) && room.timeline.hasSavedHistory
      && !room.runtime?.closing && !this.recoveryBlocked?.();
    const blocked = !room.binding.stopped && room.state !== "loading" && this.recoveryBlocked?.();
    const state = blocked ? "error" : room.state;
    return {
      type: "chat.view", watchId: target.watchId, agentId: target.agentId, sessionId: target.sessionId,
      generation: room.generation, revision: room.revision, state, status: room.status, auth: room.auth,
      turn: turnId && outcome ? { id: turnId, outcome, usage: room.usage,
        ...(room.turn?.id === turnId && (room.turn.delivered || room.turn.waking) && { delivered: true as const }) } : undefined,
      retry,
      usageLimit,
      freshIntentId: room.binding.freshIntentId ?? undefined,
      canRecoverFresh: canRecoverFresh ? true : undefined,
      // A send tries a failed load again, so the browser and a lane send may make one.
      canRetry: state === "error" && !blocked && room.loadFailed ? true : undefined,
      model: room.configuredModel || room.timeline.model
        ? { configured: room.configuredModel, actual: room.timeline.model } : undefined,
      settings,
      availableModels: models,
      selectedModel,
      ultracodeAvailable,
      ultracodeRefused,
      stillRuns,
      accessReview,
      context: room.context,
      ...(room.legacyRestored && { legacyTerminal: "restored" as const }),
      history: {
        revision: room.history.revision,
        before: historyCursor(room, before),
      },
      interrupt: room.turn?.interrupt?.state ?? (room.runtime?.interrupted ? "stopping" : room.turn ? "available" : undefined),
      queue,
      laneDrafts,
      entries, truncated,
      ...pending,
      message: blocked ? RECOVERY_BLOCKED
        : canRecoverFresh ? bindingStopMessage(room.binding.stopReason, true)
        : room.message ?? (state === "error" ? "Saved conversation unavailable. Start a new chat to continue." : undefined),
    };
  }

  protected liveUsageLimit(room: Room<R, Res>) {
    const limit = room.usageLimit;
    if (limit && (limit.resetsAtMs ?? Infinity) > this.clock.now()) return limit;
  }

  protected setUsageLimit(room: Room<R, Res>, limit?: ChatUsageLimit) {
    room.usageLimit = limit;
    room.usageLimitTurnId = limit ? room.turn?.id : undefined;
  }

  activity(): ChatActivity[] {
    const active: ChatActivity[] = [];
    if (this.closed) return active;
    for (const { binding, status, timeline, turn } of this.rooms.values()) {
      if (!turn || turn.interrupt || status.value !== "working" ||
          (binding.stopped && !turn.preparingFresh)) continue;
      const tool = turn.confirmed ? timeline.runningToolLabel(turn.id) : undefined;
      active.push({ agentId: binding.agentId, turnId: turn.id, startedAt: turn.startedAt, tool });
    }
    return active;
  }

  stoppingTurn(agentId: string) {
    const turn = this.rooms.get(agentId)?.turn;
    return turn?.interrupt ? turn.id : undefined;
  }

  // The chats with messages waiting in a paused queue, for pages that do not watch them.
  pausedQueues(): string[] {
    return this.closed ? [] : [...this.rooms.values()].flatMap((room) => room.queue?.paused && publicQueue(room) ? [room.binding.agentId] : []);
  }

  peek(target: Target) {
    let current: PeekRead | undefined;
    return (): { key: string; summary: ChatPeekSummary } => {
      const space = this.workspace(target);
      const binding = space && this.store.conversations.get(space.agent.id);
      if (this.closed || !space || !binding || binding.stopped) {
        current = undefined;
        return { key: "", summary: { state: "unavailable", reason: "TARGET_UNAVAILABLE" } };
      }
      const native = JSON.stringify([binding.agentId, binding.nativeId, space.cwd]);
      const loaded = this.rooms.get(binding.agentId);
      const room = loaded?.binding.nativeId === binding.nativeId ? loaded : undefined;
      const generation = room?.generation ?? native;
      if (this.store.conversations.handoff(binding.agentId)) {
        return { key: "", summary: { state: "unavailable", reason: "TARGET_UNAVAILABLE" } };
      }
      const context = this.store.conversations.context(binding.agentId);
      if (room?.state === "ready") {
        current = undefined;
        const lastReply = room.timeline.latestReply;
        const summary: ChatPeekSummary = !lastReply && room.timeline.peekHistoryReason
          ? { state: "unavailable", reason: room.timeline.peekHistoryReason } : { state: "ready", reply: lastReply, context };
        return { key: generation, summary };
      }
      const key = JSON.stringify([native, generation, binding.delivered]);
      if (current?.key !== key) {
        current = this.coldPeek(key, binding, space.cwd);
      }
      if (!current) return { key, summary: { state: "unavailable", reason: "CAPACITY" } };
      const summary = current.result;
      if (summary.state === "ready") {
        return { key, summary: { ...summary, context } };
      }
      return { key, summary };
    };
  }

  protected coldPeek(key: string, binding: Binding, cwd: string): PeekRead | undefined {
    const active = this.peekReads.get(key);
    if (active) return active;
    // Reserve room for each pending read to time out without exceeding the abandoned limit.
    if (this.pendingPeekReads >= PEEK_READ_SLOTS ||
      this.abandonedPeekReads + this.pendingPeekReads >= PEEK_ABANDONED_LIMIT) return;
    const read: PeekRead = { key, result: { state: "loading" } };
    this.peekReads.set(key, read);
    this.pendingPeekReads++;
    const started = this.clock.monotonicNow();
    const expired: ChatPeekSummary = { state: "unavailable", reason: "HISTORY_TIMEOUT" };
    const releaseSlot = () => {
      if (this.peekReads.get(key) === read) this.peekReads.delete(key);
      this.pendingPeekReads--;
    };
    const cancelDeadline = this.clock.after(PEEK_READ_MS, () => {
      read.result = expired;
      this.abandonedPeekReads++;
      releaseSlot();
    });
    void this.verifiedPeekHistory(binding, cwd).then((result) => {
      cancelDeadline();
      if (read.result === expired) {
        this.abandonedPeekReads--;
        return;
      }
      read.result = this.clock.monotonicNow() - started >= PEEK_READ_MS ? expired : result;
      releaseSlot();
    });
    return read;
  }

  async historyPage(target: Target & { watchId: string; before: string }): Promise<ChatPage | undefined> {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    if (!space || !room || this.closed) return;
    const history = room.history;
    const cut = history.cursors.get(target.before);
    const response = { type: "chat.page" as const, ...target };
    const gap = () => ({ ...response, history: { revision: room.history.revision }, entries: [], gap: true });
    if (!cut) {
      room.revision++;
      return gap();
    }
    if ((room.state !== "ready" && !this.recoverable(room.binding)) || !await this.verifyWorkspace(space.cwd)) return gap();
    if (this.store.conversations.handoff(room.binding.agentId)) return gap();
    try {
      const archived = cut.ordinal !== room.binding.ordinal;
      const binding = archived ? this.store.conversations.segment(room.binding.agentId, cut.ordinal) : room.binding;
      if (!binding) return gap();
      const projection = await this.segmentPage(binding, cut, space.cwd);
      if (!await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return gap();
      if (this.closed || room.history !== history || this.store.conversations.handoff(room.binding.agentId)) return gap();
      if (!projection) {
        if (!archived) {
          this.resetHistory(room);
          return gap();
        }
        return { ...response, history: { revision: history.revision, before: historyCursor(room, previousCut(binding)) },
          entries: archiveGap(binding), gap: false };
      }
      return { ...response, history: { revision: history.revision, before: historyCursor(room, projection.before) },
        entries: projection.entries, gap: false };
    } catch {
      return gap();
    }
  }

  protected visibleHistory(room: Room<R, Res>, budget: number) {
    const current = segmentTail(room.timeline, room.binding, budget);
    const previous = room.previous;
    if (!previous || current.before?.ordinal !== previous.binding.ordinal) return current;
    const remaining = budget - jsonSize(current.entries);
    const limit = 100 - current.entries.length;
    if (remaining < 512 || !limit) return current;
    const older = previous.timeline
      ? segmentTail(previous.timeline, previous.binding, remaining, limit)
      : { entries: archiveGap(previous.binding), before: previousCut(previous.binding) };
    if (older.entries.length > limit || jsonSize(older.entries) > remaining) return current;
    return { entries: [...older.entries, ...current.entries], before: older.before, truncated: !!older.before };
  }

  protected resetHistory(room: Room<R, Res>) {
    room.history = { revision: crypto.randomUUID(), cursors: new Map() };
    if (!room.turn) {
      room.loading = undefined;
      room.state = "loading";
    }
    room.revision++;
  }

  // The first valid answer for the current revision wins; the claim is synchronous after the workspace check.
  async answer(target: Answer, leadAllowed?: () => boolean): Promise<Receipt> {
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd ||
        leadAllowed?.() === false) return reject("FORBIDDEN");
    const room = this.room(space.agent);
    if (this.closed || !room) return reject("NOT_FOUND");
    const ask = room.asks.get(target.requestId);
    if (ask?.kind !== "question" || room.generation !== target.generation || ask.revision !== target.revision) {
      const question = room.timeline.rows.findLast(({ question }) => question?.requestId === target.requestId)?.question;
      const answered = room.generation === target.generation && target.revision === 0 && question?.state === "answered" &&
        (leadAllowed || question.items.some(({ answer }) => answer?.startsWith(LEAD_ANSWER)));
      if (answered) return reject("QUESTION_ANSWERED");
      return reject("STALE_REQUEST");
    }
    if (target.reply.kind === "decline") {
      return this.settle(room, ask, "declined") ? { status: "applied" } : reject("UNAVAILABLE");
    }
    const mapped = this.questionAnswer(ask, target.reply, !!leadAllowed);
    if (mapped === "INVALID_COMMAND") return reject("INVALID_COMMAND");
    const settled = this.settle(room, ask, "answered", mapped.result, mapped.items);
    return settled ? { status: "applied" } : reject("UNAVAILABLE");
  }

  hasRecoveredQuestion(target: Answer) {
    return this.rooms.get(target.agentId)?.recoveredQuestions.has(target.requestId) ?? false;
  }

  async checkRecoveredAnswer(target: Answer) {
    const space = this.workspace(target);
    return space && await this.verifyWorkspace(space.cwd) ? space.cwd : undefined;
  }

  reserveRecoveredAnswer(target: Answer, commandId: string, verifiedCwd?: string): SendAttempt {
    const space = this.workspace(target);
    if (!space || space.cwd !== verifiedCwd) return { receipt: reject("FORBIDDEN") };
    const room = this.rooms.get(space.agent.id);
    const question = room?.recoveredQuestions.get(target.requestId);
    if (!room || !question || room.generation !== target.generation || question.revision !== target.revision ||
        question.nativeId !== room.binding.nativeId) return { receipt: reject("STALE_REQUEST") };
    if (this.freshBusy(room)) return { receipt: reject("SESSION_BUSY") };
    if (target.reply.kind === "decline") {
      this.store.conversations.removeRequest(question.id);
      const status = this.status(room.recoveredQuestions.size > 1 ? "waiting_question" : "ready", "protocol");
      this.putStatus(space.agent.id, status);
      return { receipt: { status: "applied" }, dispatch: () => {
        this.settleRecovered(room, question, "declined");
        room.status = status;
      } };
    }
    const mapped = replyAnswers({ ...question, originals: question.questions.map(({ id }, index) =>
      ({ text: id, labels: question.answerLabels[index]! })) }, target.reply, false);
    if (mapped === "INVALID_COMMAND") return { receipt: reject("INVALID_COMMAND") };
    const text = "Answers to your earlier questions:\n\n" + question.questions
      .map(({ id, text }) => `${text}\nAnswer: ${mapped.answers[id]}`).join("\n\n");
    // The answers go out as a new prompt, so they carry the effort the chat showed, like a send.
    if (!target.effort) return { receipt: reject("INVALID_COMMAND") };
    // The saved question stays until the answer is delivered (confirm), like the draft of a typed send, so a
    // refusal or failure on the way leaves it and its typed answer to be sent again. While an answer to it is
    // in flight, another is refused.
    if (room.turn?.recovered?.id === question.id && room.binding.outcome === "running") return { receipt: reject("SESSION_BUSY") };
    return this.reserve({ ...target, text, effort: target.effort }, commandId, true, question);
  }

  // The turn's conversation is proven gone, so the saved question it answers can never be answered: it goes, as
  // it did when an accepted answer removed it.
  protected dropRecovered(room: Room<R, Res>, turn: Turn) {
    const question = turn.recovered;
    if (!question) return;
    this.store.write(() => this.store.conversations.removeRequest(question.id));
    this.settleRecovered(room, question, "answered");
  }

  protected settleRecovered(room: Room<R, Res>, question: SavedQuestion, state: "answered" | "declined") {
    room.recoveredQuestions.delete(question.id);
    if (question.entryId) room.timeline.ask(question.entryId, { requestId: question.id, state, items: [] }, question.turnId);
    room.revision++;
  }

  // A reviewable card's file text, a page at a time, for the browser's edit and write cards (both drivers).
  async approvalDetail(target: Target & ApprovalDetail): Promise<ChatPage | undefined> {
    const { agentId, sessionId, watchId, generation, requestId, revision, field, offset } = target;
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return;
    const room = this.rooms.get(space.agent.id);
    if (!room) return;
    const envelope = { type: "chat.page" as const, agentId, sessionId, watchId, before: requestId,
      history: { revision: room.history.revision }, entries: [], gap: false };
    const header = { generation, requestId, revision, field, offset };
    const unavailable = (code: Extract<ChatApprovalPage, { state: "unavailable" }>["code"]): ChatPage =>
      ({ ...envelope, approvalDetail: { ...header, state: "unavailable", code } });
    if (this.closed || this.recoveryBlocked?.()) return unavailable("UNAVAILABLE");
    const ask = this.liveApproval(room, target) ?? this.planApproval(room, target);
    if (!ask) return unavailable("STALE_REQUEST");
    const detail = approvalPageText(ask.file, field, offset);
    if (!detail) return unavailable("INVALID_COMMAND");
    const page = { ...envelope, approvalDetail: { ...header, ...detail, state: "ready" as const } };
    return jsonSize(page) <= CHAT_APPROVAL_PAGE_BYTES ? page : unavailable("UNAVAILABLE");
  }

  async stepOutput(target: Target & StepOutputRequest, preview?: ChatEntry["tool"]): Promise<ChatStepOutputPage> {
    const { sessionId, agentId, watchId, requestId, entryId, offset } = target;
    const response = { type: "chat.step.output.page" as const, sessionId, agentId, watchId, requestId, entryId, offset };
    const unavailable = { ...response, state: "unavailable" as const };
    const space = this.workspace(target);
    const room = space && this.rooms.get(agentId);
    const row = /^(?:(\d+):)?tool:([a-zA-Z0-9_-]{1,159})$/u.exec(entryId);
    if (!row || !space || !room || !room.watchIds?.has(watchId) || this.closed) return unavailable;
    const ordinal = Number(row[1] ?? 0);
    if (!Number.isSafeInteger(ordinal) || this.store.conversations.handoff(agentId)) return unavailable;
    const binding = ordinal === room.binding.ordinal ? room.binding : this.store.conversations.segment(agentId, ordinal);
    if (!binding) return unavailable;
    const history = room.history;
    try {
      if (!await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return unavailable;
      const saved = await this.savedStepOutput(binding, space.cwd, row[2]!);
      if (!await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd ||
          this.closed || room.history !== history || !room.watchIds?.has(watchId)) return unavailable;
      const output = saved ?? (preview?.output !== undefined
        ? { text: preview.output, partial: "missing" as const, totalBytes: preview.totalBytes } : undefined);
      if (!output) return unavailable;
      const detail = stepOutputText(output, offset);
      if (!detail) return unavailable;
      const page = { ...response, state: "ready" as const, ...detail };
      return jsonSize(page) <= CHAT_APPROVAL_PAGE_BYTES ? page : unavailable;
    } catch {
      return unavailable;
    }
  }

  protected liveApproval(room: Room<R, Res>, target: Pick<Decide, "requestId" | "generation" | "revision">) {
    const ask = room.asks.get(target.requestId);
    if (ask?.kind === "approval" && room.generation === target.generation && ask.revision === target.revision &&
        room.turn?.id === ask.turnId && !room.turn.interrupt && room.runtime === ask.runtime && !ask.runtime.closing &&
        !room.binding.stopped && !this.store.conversations.handoff(room.binding.agentId)) return ask;
  }

  protected planApproval(room: Room<R, Res>, target: Pick<Decide, "requestId" | "generation" | "revision">) {
    const plan = room.plan;
    if (plan && room.state === "ready" && !room.turn && !room.binding.stopped && room.generation === target.generation &&
        target.revision === 0 && plan.ref.id === target.requestId && room.binding.turnId === plan.ref.turnId &&
        room.binding.nativeId === plan.ref.nativeId && !this.store.conversations.handoff(room.binding.agentId)) return plan.review;
  }

  laneApprovals(target: Target): LaneApproval[] {
    const room = this.rooms.get(target.agentId);
    if (!room || this.closed || this.stopping || room.stopsPending || !this.workspace(target) || this.recoveryBlocked?.()) return [];
    const cards: LaneApproval[] = [];
    if (room.plan?.review) cards.push({ body: room.plan.review.body, programInput: false, fromSubagent: false });
    for (const { id, revision } of room.asks.values()) {
      const ask = this.liveApproval(room, { requestId: id, generation: room.generation, revision });
      if (!ask || !this.store.get("request", id)) continue;
      cards.push({ body: ask.body, reasonType: ask.laneReasonType, programInput: !!ask.programInput, fromSubagent: ask.fromSubagent,
        hideCommand: ask.hideLaneCommand, command: ask.programInput || ask.hideLaneCommand ? undefined : ask.file?.command?.toString("utf8", 0, 4_000) });
    }
    return cards;
  }

  async interrupt(target: Extract<Command, { op: "chat.interrupt" }>["args"], signedInPage?: boolean): Promise<Receipt> {
    // A Stop for the running turn fences the room from before the workspace check until it settles, so a result that
    // arrives during the check cannot let the next message, or a typed one, start. A refused Stop lifts the fence.
    const early = this.rooms.get(target.agentId);
    const targeted = (room: Room<R, Res> | undefined): room is Room<R, Res> & { turn: Turn } => room?.turn?.id === target.turnId &&
      (room.generation === target.generation || room.turn.freshAdmissionGeneration === target.generation);
    const fenced = targeted(early) ? early : undefined;
    if (fenced) fenced.stopsPending = (fenced.stopsPending ?? 0) + 1;
    // The fence is released exactly once, whatever happens below. `honoured` pauses the queue: also when the Stop's
    // outcome is unknown, so waiting work never starts against a Stop that may have been valid.
    let released = false;
    const settle = (honoured: boolean) => {
      if (released || !fenced) return;
      released = true;
      this.settleStop(fenced, honoured);
    };
    try {
      const space = this.workspace(target);
      // A workspace check that never answers gives up at the interrupt deadline; its late answer is ignored.
      const late = Promise.withResolvers<"late">();
      const cancel = this.clock.after(INTERRUPT_MS, () => late.resolve("late"));
      const verdict = space ? await Promise.race([this.verifyWorkspace(space.cwd), late.promise]).finally(cancel) : false;
      if (verdict === "late") {
        settle(true);
        return uncertain();
      }
      if (!verdict) {
        settle(false);
        return reject("FORBIDDEN");
      }
      const room = this.rooms.get(target.agentId);
      if (this.closed || !targeted(room)) {
        // The turn ended during the check: nothing to stop, but the queue it was sent ahead of stays paused.
        settle(!this.closed && room === fenced);
        return reject("NOT_FOUND");
      }
      const { turn } = room;
      if (turn.interrupt?.state === "stopping" || (turn.interrupt && !target.force)) {
        settle(false);
        return reject("SESSION_BUSY");
      }
      settle(true);
      if (signedInPage) turn.userStop = true;
      return this.stopTurn(room, turn, target.force);
    } catch {
      settle(true);
      return uncertain();
    } finally {
      settle(true);
    }
  }

  protected stopTurn(room: Room<R, Res> & { turn: Turn }, turn: Turn, force?: boolean) {

    const result = Promise.withResolvers<Receipt>();
    const runtime = room.runtime;
    turn.interrupt = {
      result, state: "stopping",
      cancelDeadline: this.clock.after(INTERRUPT_MS, () => this.unconfirmedInterrupt(room, turn)),
    };
    runtime?.timeout?.();
    for (const ask of [...room.asks.values()]) this.settle(room, ask, "cancelled");
    room.revision++;
    this.stopRuntime(room, turn, runtime, force);
    return result.promise;
  }

  protected unconfirmedInterrupt(room: Room<R, Res>, turn: Turn) {
    if (!this.active(room, turn) || !turn.interrupt || turn.interrupt.state === "unconfirmed") return;
    turn.interrupt.cancelDeadline();
    turn.interrupt.state = "unconfirmed";
    turn.interrupt.result.resolve(uncertain());
    room.revision++;
  }

  protected async closeInterrupted(room: Room<R, Res>, runtime: R, turn: Turn, nativeStop?: NativeStop) {
    await this.release(room, runtime, turn.preparingFresh);
    if (!this.active(room, turn)) return;
    if (room.runtime === runtime) return this.unconfirmedInterrupt(room, turn);
    this.finish(room, "cancelled", turn.submitted ? uncertain() : reject("UNAVAILABLE"), undefined, undefined, nativeStop);
  }

  protected recoverable(binding: CurrentBinding) {
    return !!binding.stopped && (binding.stopReason === "conversation_reset" || binding.stopReason === null);
  }

  protected freshBusy(room: Room<R, Res>) {
    return !!room.turn || !!room.runtime?.closing || !!room.asks.size || this.store.conversations.handoff(room.binding.agentId) ||
      !!room.stopsPending;
  }

  // Null means the provider reports a mode that a lane cannot inherit.
  runningMode(agentId: string, _atLaneStart = false): ChatSettings["mode"] | null {
    const room = this.rooms.get(agentId);
    // A finished Codex plan still limits access. The page previews what approval would allow.
    if (room?.plan) return "plan";
    const turn = room?.turn;
    return turn ? turn.settings?.mode ?? "default" : undefined;
  }

  reserve(target: Send & Pick<Turn, "laneReport" | "deliver"> & { automatic?: true }, commandId: string, resumeOnly = false, recovered?: SavedQuestion): SendAttempt {
    const space = this.workspace(target);
    if (!space) return { receipt: reject("FORBIDDEN") };
    const room = this.room(space.agent);
    if (!room) return { receipt: reject("NOT_FOUND") };
    if (room.modeChange || (room.plan && target.laneReport)) return { receipt: reject("SESSION_BUSY") };
    const treatment = slashCommandTreatment(target.text);
    if (treatment === "reset") {
      return { receipt: reject(/^\/(?:clear|reset|new)$/u.test(target.text.trim()) ? "INVALID_COMMAND" : "CHAT_CLEAR_ARGUMENTS") };
    }
    const intent = room.binding.freshIntentId;
    if ((target.freshIntentId ?? null) !== intent) return { receipt: reject("STALE_FRESH_INTENT") };
    if (room.generation !== target.generation) return { receipt: reject("NOT_FOUND") };
    if (treatment === "terminal") return { receipt: reject("CHAT_COMMAND_TERMINAL") };
    if ((!intent && room.binding.stopped) || this.recoveryBlocked?.() || !this.available()) return { receipt: reject("UNAVAILABLE") };
    if (this.freshBusy(room) || (!resumeOnly && room.recoveredQuestions.size)) return { receipt: reject("SESSION_BUSY") };
    if (!target.text.trim()) return { receipt: reject("INVALID_COMMAND") };
    const capacity = this.workingCapacity?.(room, target);
    if (capacity) return { receipt: capacity };
    const turn: Turn = { id: crypto.randomUUID(), commandId, startedAt: room.timeline.timestamp(),
      resumeOnly, submitted: false, approvals: target.approvals, effort: target.effort, recovered, beforeSend: room.binding,
      laneReport: target.laneReport, deliver: target.deliver, settings: this.store.get("session", target.sessionId)?.chatSettings,
      // A lane's report is not what this chat is about.
      title: target.automatic || target.laneReport || reportOf(commandId, target.text) ? undefined : promptTitle(target.text) };
    if (room.binding.delivered && !roleReceiptMarker(this.store.roleTold(space.agent.id)?.revision ?? 0)) {
      turn.nativeModeNotice = this.nativeModeNotice(turn.settings?.mode);
    }
    if (intent) return this.reserveFresh!(room, target, space.cwd, turn, intent);
    turn.restartCut = this.store.conversations.restartCut(space.agent.id);
    if (turn.restartCut && !target.laneReport) this.store.conversations.markRestart(space.agent.id, null);
    if (room.plan) this.discardPlan(room, target.sessionId);
    this.store.conversations.start(space.agent.id, turn.id, commandId);
    // So a restart that finds this prompt in the transcript removes the question with the confirmation.
    if (recovered) this.store.conversations.markAnswer(recovered.id, commandId);
    this.putStatus(space.agent.id, this.status("working", "lifecycle"), turn.id);
    const receipt: Receipt = {
      status: "accepted", result: { ...targetIds(target), turnId: turn.id, entryId: commandId },
    };
    return { receipt, chatTitle: turn.title, turn, dispatch: () => {
      room.plan = undefined;
      room.turn = turn;
      room.usage = undefined;
      room.binding = { ...room.binding, turnId: turn.id, commandId, outcome: "running" };
      room.status = this.status("working", "lifecycle");
      room.timeline.user(commandId, target.text, turn.id, turn.startedAt, true);
      room.revision++;
      void this.send(room, target, space.cwd, turn).catch(() => {
        if (this.active(room, turn)) this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"));
      });
    } };
  }

  // While Claude works the message waits in the room until the turn ends (a paused queue stays paused: only Resume
  // releases it).
  enqueue(target: Enqueue, commandId: string): Receipt {
    const space = this.workspace(target);
    if (!space) return reject("FORBIDDEN");
    const room = this.room(space.agent);
    if (this.closed || !room || room.generation !== target.generation) return reject("NOT_FOUND");
    if (this.sessionBlocked?.(target.sessionId)) return reject("SESSION_BUSY");
    // Only a running turn has a queue to wait behind. A tab whose view is stale sends instead, so every accepted
    // message goes through the one queue path (retention, capacity, pause).
    if (!room.turn) return reject("STALE_REQUEST");
    if (this.profile === "codex-chat" && room.auth?.state === "signed_out") return reject("SIGN_IN_REQUIRED");
    const treatment = slashCommandTreatment(target.text);
    if (treatment === "reset") {
      return reject(/^\/(?:clear|reset|new)$/u.test(target.text.trim()) ? "INVALID_COMMAND" : "CHAT_CLEAR_ARGUMENTS");
    }
    if (treatment === "terminal") return reject("CHAT_COMMAND_TERMINAL");
    if (!target.text.trim()) return reject("INVALID_COMMAND");
    if (room.binding.stopped || this.recoveryBlocked?.() || !this.available()) return reject("UNAVAILABLE");
    // While a fresh session is prepared the chat still shows the outgoing context's generation: a message written
    // for it must not run in the new one.
    if (this.store.conversations.handoff(room.binding.agentId) || room.turn?.preparingFresh) return reject("SESSION_BUSY");
    const items = room.queue?.items ?? [];
    if (items.length >= CHAT_QUEUE_LIMIT) return reject("CAPACITY");
    this.setQueue(room, [...items, { id: commandId, sessionId: target.sessionId, text: target.text, effort: target.effort,
      approvals: target.approvals, ...queuePreview(target.text) }]);
    return { status: "applied", result: { ...targetIds(target), entryId: commandId } };
  }

  // Rows first: a write that fails leaves the queue as it was.
  private setQueue(room: Room<R, Res>, items: QueueItem[]) {
    this.store.write(() => this.store.conversations.saveQueue(room.binding.agentId, items));
    room.queue = items.length ? { ...room.queue, items } : undefined;
    room.revision++;
  }

  removeQueued(target: QueueRemove): Receipt {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    const items = room?.queue?.items;
    const index = items?.findIndex(({ id, turnId }) => id === target.itemId && !turnId) ?? -1;
    if (this.closed || !room || !items || index < 0) return reject("NOT_FOUND");
    this.setQueue(room, items.toSpliced(index, 1));
    return { status: "applied" };
  }

  laneDrafts(agentId: string): readonly SavedLaneDraft[] {
    return this.rooms.get(agentId)?.laneDrafts ?? [];
  }

  // False when the chat has no room to keep them in (it closed).
  setLaneDrafts(agentId: string, drafts: SavedLaneDraft[]): boolean {
    const agent = this.store.get("agent", agentId);
    const room = agent && !this.closed ? this.room(agent) : undefined;
    if (!room) return false;
    room.laneDrafts = drafts.length ? drafts : undefined;
    room.revision++;
    return true;
  }

  // Resume after Stop or a failure: start the head now, or after the turn in progress if there is one.
  resumeQueue(target: QueueResume, resumed?: () => void): Receipt {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    if (this.closed || !room?.queue) return reject("NOT_FOUND");
    // Resume releases the queue the user saw: if its head has changed (a message came back marked, or was removed),
    // the user looks again first.
    if (room.queue.items.find(({ turnId }) => !turnId)?.id !== target.itemId) return reject("STALE_REQUEST");
    if (!room.queue.paused) return { status: "applied" };
    // The stopped turn has not ended yet, so its end would pause the queue again.
    if (room.turn?.interrupt || room.runtime?.closing || room.stopsPending || room.modeChange) return reject("SESSION_BUSY");
    // The level is the one the user sees when they act, so a head refused for its level can go at another one.
    this.setQueue(room, room.queue.items.map((item) => item.id === target.itemId ? { ...item, effort: target.effort } : item));
    if (room.turn) {
      delete room.queue.paused;
      room.revision++;
      resumed?.();
      return { status: "applied" };
    }
    const result = this.admitHead(room, true);
    if (result.status === "applied") resumed?.();
    return result;
  }

  // The next queued message becomes a turn through the same reservation as a send, so every check a send gets
  // (stopped chat, terminal owner, fresh intent, recovered question, capacity) applies to it. A refusal pauses.
  protected admitHead(room: Room<R, Res>, resuming = false): Receipt {
    const [item, ...rest] = room.queue?.items ?? [];
    if (!item || room.turn || room.stopsPending || this.closed || this.stopping) return reject("NOT_FOUND");
    const target = { sessionId: item.sessionId, agentId: room.binding.agentId, generation: room.generation,
      text: item.text, effort: item.effort, ...(item.approvals && { approvals: item.approvals }) };
    let attempt: SendAttempt;
    try {
      attempt = this.sessionBlocked?.(item.sessionId) ? { receipt: reject("SESSION_BUSY") }
        : this.store.write(() => {
          const made = this.reserve(target, crypto.randomUUID());
          const items = [{ ...item, turnId: made.turn?.id }, ...rest];
          if (made.receipt.status === "accepted") this.store.conversations.saveQueue(room.binding.agentId, items);
          return { ...made, items };
        }, (made) => {
          if (made.receipt.status !== "accepted") return;
          room.queue = { items: made.items };
          made.dispatch?.();
        });
    } catch {
      attempt = { receipt: reject("UNAVAILABLE") };
    }
    if (attempt.receipt.status === "accepted") return { status: "applied", result: attempt.receipt.result };
    if (room.queue) room.queue.paused = true;
    const { code, detail } = attempt.receipt;
    if (code === "CAPACITY" && detail && room.timeline.rows.at(-1)?.text !== detail) room.timeline.notice(detail);
    room.revision++;
    return resuming ? attempt.receipt : { status: "applied" };
  }

  // After a completed turn, the next queued message starts unless the queue is paused or a Stop is still checked.
  protected advance(room: Room<R, Res>) {
    if (room.queue && !room.queue.paused && !room.turn && !room.stopsPending && !room.modeChange) this.admitHead(room);
  }

  // A Stop finished its checks. An accepted one pauses the queue (also when its turn already ended); when the last
  // one settles, the fence lifts and a queue that is not paused moves on.
  protected settleStop(room: Room<R, Res>, honoured: boolean) {
    room.stopsPending = Math.max(0, (room.stopsPending ?? 1) - 1) || undefined;
    if (honoured && room.queue && !room.queue.paused) {
      room.queue.paused = true;
      room.revision++;
    }
    if (!room.stopsPending) this.advance(room);
  }

  // Close and Remove worktree refuse a busy chat: a turn, a terminal handoff, or queued messages (closing would
  // drop a paused queue's messages).
  busy(sessionId: string) {
    return [...this.rooms.values()].some((room) => (room.turn || room.queue?.items.length) &&
      this.store.get("agent", room.binding.agentId)?.sessionId === sessionId) || this.store.conversations.sessionHasHandoff(sessionId);
  }

  async restoreLegacy(target: Target) {
    const space = this.workspace(target);
    const room = space && this.room(space.agent);
    if (!space || !room || this.closed || this.recoveryBlocked?.()) return;
    await this.startLoad(room, space.cwd);
    if (!this.workspace(target)) {
      if (room.runtime) await this.release(room, room.runtime);
      return;
    }
    if (this.closed || (room.state !== "ready" && !room.timeline.hasSavedHistory)) return;
    room.legacyRestored = true;
    room.revision++;
  }

  // A notice in the chat, in memory like the chat's other notices. It goes after the chat's history
  // has loaded, which replaces the timeline. False when the chat has no room here.
  // `keep`: it is put back in its place when the history is read again, such as when the provider reloads.
  laneNotice(target: Target, text: string, keep = false): boolean {
    const space = this.workspace(target);
    const room = space && !this.closed ? this.room(space.agent) : undefined;
    if (!space || !room) return false;
    if (this.store.conversations.handoff(room.binding.agentId)) return false;
    const loading = room.loading ?? this.startLoad(room, space.cwd);
    void loading.catch(() => undefined).then(() => {
      if (this.closed) return;
      if (keep) (room.keptNotices ??= []).push(room.timeline.keptNotice(text));
      else room.timeline.notice(text);
      room.revision++;
    });
    return true;
  }

  protected startLoad(room: Room<R, Res>, cwd: string) {
    room.loadFailed = false;
    return room.loading = this.load(room, cwd).then(() => {
      if (!room.keptNotices) return;
      room.timeline.restore(room.keptNotices);
      room.revision++;
    });
  }

  // Read only, for lanes: the text of the chat's last assistant message after its last user message (≤16k
  // characters), from the same history the chat view shows. Loads the chat's history if no view has yet.
  async lastReply(target: Target & { report?: ReportReplyRef }): Promise<LastReply | undefined> {
    const space = this.workspace(target);
    const room = space && this.room(space.agent);
    if (!room || this.closed || this.store.conversations.handoff(room.binding.agentId)) return;
    if (!room.loading) this.startLoad(room, space.cwd);
    await room.loading;
    const latest = room.timeline.lastReply();
    if (!target.report) return latest;
    const { messageId, turnId } = target.report;
    // A recovered standalone wake can inherit the older report's turn ID. A legacy report needs a real prompt anchor.
    const prompt = room.binding.turnId === turnId && room.binding.commandId;
    const reported = messageId ? room.timeline.lastReply(undefined, messageId) : prompt ? room.timeline.lastReply(turnId) : undefined;
    return reported?.text ? { ...(latest ?? reported), reported } : latest;
  }

  async forget(sessionId: string) {
    this.forgetSession?.(sessionId);
    for (const [agentId, room] of this.rooms) {
      if (this.store.get("agent", agentId)?.sessionId !== sessionId) continue;
      if (room.queue) this.setQueue(room, []);
      if (room.laneDrafts) {
        room.laneDrafts = undefined;
        room.revision++;
      }
      if (room.turn) continue;
      if (room.plan) {
        this.store.write(() => this.discardPlan(room, sessionId));
        room.plan = undefined;
      }
      if (room.cwd) this.forgetWorkspace?.(room.cwd);
      if (room.runtime) await this.release(room, room.runtime);
      if (!room.runtime) this.rooms.delete(agentId);
    }
  }

  // The agent saves what it wrote of a reply only when it is interrupted, so a stop interrupts each reply whose text is
  // on screen, as Stop does, and waits a bounded time for them to end. Any other turn has no text to lose. A turn that
  // waits for an answer to a question is left alone: an interrupt would drop the saved question.
  private async endReplies() {
    const streaming = (room: Room<R, Res>): room is Room<R, Res> & { turn: Turn } => !!room.turn &&
      ![...room.asks.values()].some(({ kind }) => kind === "question") &&
      room.timeline.rows.some(({ role, streaming, text, turnId }) => role === "assistant" && streaming && text && turnId === room.turn!.id);
    const ending = [...this.rooms.values()].filter(streaming)
      .map((room) => room.turn.interrupt?.result.promise ?? this.stopTurn(room, room.turn));
    if (!ending.length) return;
    // The real clock: a stop must end whatever the chats' clock does.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(ending), new Promise((resolve) => { timer = setTimeout(resolve, CLOSE_REPLIES_MS); })]);
    clearTimeout(timer);
  }

  async close() {
    this.stopping = true;
    await this.endReplies();
    this.store.write(() => {
      for (const [id, { binding, turn }] of this.rooms) {
        if (!turn && !binding.stopped && binding.outcome === "completed" && binding.turnId && this.liveTasks(id)?.active)
          this.store.conversations.markRestart(id, binding.turnId);
      }
    });
    this.closed = true;
    for (const room of this.rooms.values()) {
      for (const ask of room.asks.values()) {
        if (ask.kind === "question") {
          room.asks.delete(ask.id);
          ask.unbind();
          ask.resolve(this.endResult(ask, "cancelled"));
        } else this.settle(room, ask, "cancelled", undefined, undefined, true);
      }
    }
    // Side by side, so their time limits do not add up.
    await Promise.all([this.closeDriver?.(), ...[...this.rooms.values()].map((room) => room.runtime && this.release(room, room.runtime))]);
    this.rooms.clear();
  }

  protected room(agent: Agent): Room<R, Res> | undefined {
    const current = this.rooms.get(agent.id);
    if (current) return current;
    const binding = this.store.conversations.get(agent.id);
    if (!binding) return;
    const room: Room<R, Res> = {
      binding, generation: crypto.randomUUID(), revision: 0, state: "loading", status: agent.status,
      timeline: new Timeline(this.clock.now),
      message: binding.stopped ? bindingStopMessage(binding.stopReason) : undefined,
      usage: binding.turnId ? this.store.conversations.usage(agent.id, binding.turnId) : undefined,
      context: this.store.conversations.context(agent.id),
      history: { revision: crypto.randomUUID(), cursors: new Map() },
      asks: new Map(),
      recoveredQuestions: new Map(),
    };
    this.rooms.set(agent.id, room);
    return room;
  }

  protected liveCallback(room: Room<R, Res>, runtime: R, signal: AbortSignal) {
    return !this.closed && room.runtime === runtime && !runtime.closing && !room.turn?.interrupt &&
      !room.turn?.preparingFresh && !signal.aborted ? room.turn : undefined;
  }

  protected requestIdentity(turn: Turn, toolUseID: string, room: Room<R, Res>): RequestIdentity {
    return {
      id: crypto.randomUUID(), revision: 0, turnId: turn.id, askedAt: room.timeline.timestamp(),
      entryId: typeof toolUseID === "string" && toolUseID.length > 0 && toolUseID.length < 160
        ? "tool:" + toolUseID : undefined,
    };
  }

  protected hold(room: Room<R, Res>, ask: Ask<R, Res>, turn: Turn, signal: AbortSignal, save?: () => void): "held" | "duplicate" | "unavailable" {
    const priorStatus = room.status;
    try {
      const admitted = this.store.write(() => {
        if (ask.kind === "approval" && !this.store.conversations.registerApproval(room.binding, ask.toolUseID)) return false;
        save?.();
        this.store.put({ entity: "request", value: {
          id: ask.id, agentId: room.binding.agentId, generation: room.generation, revision: ask.revision,
          kind: ask.kind, surface: "typed",
          ...(ask.kind === "approval" && ask.programInput && { programInput: true }),
        } });
        if (ask.kind === "question") {
          const { id, revision, turnId, entryId, askedAt, held: { questions, truncated } } = ask;
          const answerLabels = ask.held.originals.map(({ labels }) => {
            const bounded = labels.map((label) => limit(label.replace(/[\p{Cc}\s]+/gu, " ").trim(), 200));
            return bounded.map((label, index) => bounded.indexOf(label) === bounded.lastIndexOf(label)
              ? label : `Option ${index + 1}: ${label}`);
          });
          this.store.conversations.saveQuestion({ id, revision, turnId, entryId, askedAt, questions, truncated,
            answerLabels, state: "pending", agentId: room.binding.agentId, nativeId: room.binding.nativeId }, room.generation);
        }
        room.asks.set(ask.id, ask);
        room.status = this.requestStatus(room);
        room.revision++;
        this.putStatus(room.binding.agentId, room.status, turn.id);
        if (ask.entryId) {
          if (ask.kind === "approval") room.timeline.approval(ask.entryId, ask.row, turn.id);
          else room.timeline.ask(ask.entryId, { requestId: ask.id, state: "pending", items: questionItems(ask.input) }, turn.id);
        }
        return true;
      });
      if (!admitted) return "duplicate";
    } catch {
      // A roster write that could not commit must not leave a hidden callback waiting.
      room.asks.delete(ask.id);
      room.status = priorStatus;
      if (ask.entryId) {
        if (ask.kind === "approval") room.timeline.approval(ask.entryId, { ...ask.row, state: "cancelled" }, turn.id);
        else room.timeline.ask(ask.entryId, { requestId: ask.id, state: "cancelled", items: [] }, turn.id);
      }
      return "unavailable";
    }

    // The CLI can ask about its own work while our prompt is still queued.
    turn.cancelDelivery?.();
    ask.runtime.timeout?.();
    ask.runtime.timeout = undefined;
    const abort = () => this.settle(room, ask, "cancelled");
    ask.unbind = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    return "held";
  }

  protected requestStatus(room: Room<R, Res>, settled?: Ask<R, Res>) {
    const oldest = [...room.asks.values()].find((ask) => ask !== settled);
    return this.status(oldest?.kind === "approval" ? "waiting_approval" : oldest ? "waiting_question" : "working", "protocol");
  }

  // Quiet settles leave status and timers to the caller that ends the turn.
  protected settle(room: Room<R, Res>, ask: Ask<R, Res>, state: AskState,
    result?: Res, items: ChatEntryQuestion["items"] = [], quiet = false) {
    if (room.asks.get(ask.id) !== ask) return false;
    const turn = quiet ? undefined : room.turn;
    const status = turn && this.requestStatus(room, ask);
    try {
      this.store.write(() => {
        if (ask.kind === "approval" && state === "cancelled") {
          this.store.conversations.settleApproval(room.binding, ask.toolUseID, state);
        }
        if (!this.stopping && ask.kind === "approval" && (state === "denied" || state === "cancelled")) {
          this.discardedApproval?.(room, ask);
        }
        this.store.conversations.removeRequest(ask.id);
        if (status) this.putStatus(room.binding.agentId, status, turn?.id);
      });
    } catch {
      // Keep an explicit question answer retryable if its removal could not commit.
      if (state === "answered" || state === "declined") return false;
    }
    room.asks.delete(ask.id);
    ask.unbind();
    if (ask.kind === "approval") {
      if (ask.entryId && (state === "allowed" || state === "denied" || state === "cancelled")) {
        room.timeline.approval(ask.entryId, { ...ask.row, state }, ask.turnId, !!ask.programInput);
      }
    } else if (ask.entryId && (state === "answered" || state === "declined" || state === "cancelled")) {
      room.timeline.ask(ask.entryId, { requestId: ask.id, state, items }, ask.turnId);
    }
    ask.resolve(result ?? this.endResult(ask, state));
    if (status) room.status = status;
    room.revision++;
    if (turn && !room.asks.size && room.runtime === ask.runtime && !ask.runtime.closing) {
      this.watchTurn?.(room, ask.runtime);
    }
    return true;
  }

  // A queued prompt has reached the CLI, which runs it after its own work, so the delivery
  // deadline no longer applies; it is not applied until the CLI starts or echoes it.
  protected queued(turn: Turn) {
    turn.queued = true;
    turn.cancelDelivery?.();
  }

  protected started(turn: Turn) {
    turn.confirmed = true;
    turn.cancelDelivery?.();
  }

  protected confirm(room: Room<R, Res>, turn: Turn) {
    this.started(turn);
    turn.delivered = true;
    this.store.conversations.confirmedThisLaunch.add(room.binding.agentId);
    this.saveRoleTold?.(room, turn);
    // A queued message has no saved receipt (its queue command is live), so the turn records its own delivery.
    const saved = this.store.receipt(turn.commandId);
    if (turn.applied || (saved && saved.receipt.status !== "accepted")) return;
    turn.applied = true;
    this.store.write(() => {
      this.confirmDelivery(room.binding, turn.title);
      this.store.recordNativeMode(room.binding.agentId);
      this.updateReceipt(turn.commandId, { status: "applied" });
      const reports = turn.restartCut && this.store.lanes.link(room.binding.agentId)?.restartReports;
      if (reports && reports.length) this.store.lanes.saveRestartReports(room.binding.agentId, reports.filter(({ cut }) => !cut));
      if (turn.recovered) this.store.conversations.removeRequest(turn.recovered.id);
      this.store.conversations.dropDelivered(turn.id);
    });
    this.dropAdmitted(room, turn);
    if (turn.recovered) this.settleRecovered(room, turn.recovered, "answered");
    room.binding.delivered = 1;
    if (turn.nativeModeNotice && !turn.preparingFresh) room.timeline.notice(turn.nativeModeNotice, turn.id, turn.commandId);
    room.timeline.settlePrompt(turn.commandId, true);
    if (room.status.value !== "working" || room.status.source !== "protocol") this.observe(room, "working");
  }

  // The model has a queued message: it leaves the queue (it is in the transcript now).
  protected dropAdmitted(room: Room<R, Res>, turn: Turn) {
    const items = room.queue?.items;
    const index = items?.findIndex(({ turnId }) => turnId === turn.id) ?? -1;
    if (!items || index < 0) return;
    items.splice(index, 1);
    if (!items.length) room.queue = undefined;
    room.revision++;
  }

  protected confirmDelivery(binding: Binding, title: string | undefined) {
    this.store.conversations.confirm(binding.agentId);
    if (!title) return;
    const agent = this.store.get("agent", binding.agentId);
    const session = agent && this.store.get("session", agent.sessionId);
    // Older web clients supply the profile label when the user leaves the title blank.
    if (session?.title === CONVERSATION_PLACEHOLDER_TITLE) {
      this.store.put({ entity: "session", value: { ...session, title, updatedAt: new Date(this.clock.now()).toISOString() } });
    }
  }

  protected observe(room: Room<R, Res>, value: Status["value"]) {
    // An active question outranks the CLI's generic requires_action and running states.
    if (room.asks.size || (!room.turn && room.recoveredQuestions.size)) return;
    if (room.status.value === value && room.status.source === "protocol") return;
    room.status = this.status(value, "protocol");
    room.revision++;
    this.store.write(() => this.putStatus(room.binding.agentId, room.status, room.turn?.id));
  }

  // A lane may restore only what it had before Plan and its parent still permits.
  protected returnMode(room: Room<R, Res>, sessionId: string, provider?: (id: string) => PlanParent | undefined) {
    const saved = this.store.planReturn(sessionId);
    const earlier = saved?.mode ?? "default";
    let wanted = saved?.picked ?? earlier;
    const parentId = this.store.lanes.link(room.binding.agentId)?.parentAgentId;
    if (parentId) {
      const parent = this.store.get("agent", parentId);
      const chats = provider?.(parentId);
      const live = chats?.runningMode(parentId, true);
      const inherited = live === null ? "plan" : live ?? (parent && this.store.get("session", parent.sessionId)?.chatSettings?.mode) ?? "default";
      const limit = inherited === "plan" || (inherited === "bypass" && !chats?.canInheritFullAccess(parentId)) ? "default" : inherited;
      const permitted = MODE_ACCESS[earlier] < MODE_ACCESS[limit] ? earlier : limit;
      if (MODE_ACCESS[wanted] > MODE_ACCESS[permitted]) wanted = permitted;
    }
    return wanted === "plan" ? "default" : wanted;
  }

  protected savePlanDecisionMode(sessionId: string, mode: NonNullable<ChatSettings["mode"]>) {
    const session = this.store.get("session", sessionId);
    if (!session || session.closedAt) throw new Error("Plan approval chat is unavailable");
    const saved = mode === "plan" ? this.store.planReturn(sessionId) : undefined;
    if (session.chatSettings?.mode === mode && !saved?.picked) return;
    this.store.put({ entity: "session", value: { ...session, chatSettings: { ...session.chatSettings, mode } } }, saved && { mode: saved.mode });
  }

  protected discardPlan(room: Room<R, Res>, sessionId: string) {
    if (!room.plan) return;
    const { id } = room.plan.ref;
    this.store.conversations.settleApproval(room.binding, id, "cancelled");
    this.store.conversations.removeRequest(id);
    const saved = this.store.planReturn(sessionId);
    const session = saved?.picked && this.store.get("session", sessionId);
    if (session) this.store.put({ entity: "session", value: session }, { mode: saved.mode });
  }

  protected finish(room: Room<R, Res>, outcome: Exclude<ChatTurnOutcome, "running">, fallback: Receipt,
    source?: "lost" | "result", pending?: Turn, nativeStop?: NativeStop) {
    const turn = room.turn;
    if (!turn) return;
    if (outcome === "completed" && room.usageLimit && room.usageLimit.resetsAtMs === undefined && room.usageLimitTurnId !== turn.id) {
      this.setUsageLimit(room);
    }
    const keepWake = pending?.own === true;
    // A turn the stop of the server cuts stays running in the store, so the next start finds it cut by a restart,
    // not by a Stop the user gave.
    if (this.stopping && outcome !== "completed" && (source !== "result" || (turn.interrupt && !turn.userStop))) {
      turn.interrupt?.cancelDeadline();
      turn.interrupt?.result.resolve({ status: "applied" });
      room.turn = undefined;
      return;
    }
    for (const ask of keepWake ? [] : room.asks.values()) {
      this.settle(room, ask, "cancelled", this.endingResult?.(room, ask, turn, source), undefined, true);
    }
    const plan = outcome === "completed" && !turn.interrupt && !room.binding.stopped && !pending ? turn.proposal : undefined;
    const status = room.binding.stopped ? this.stoppedStatus()
      : plan ? this.status("waiting_approval", "protocol")
      : keepWake ? this.requestStatus(room)
      : pending ? this.status("working", "protocol")
      : room.recoveredQuestions.size ? this.status("waiting_question", "protocol")
      : source === "lost" ? this.status("unknown", "lifecycle")
      : this.status("ready", room.runtime?.initialized ? "protocol" : "lifecycle");
    // A failure is unexpected only when no Stop was asked for this turn: a Stop can still end it as failed.
    const reply = outcome === "completed" ? room.timeline.lastReply(turn.own ? turn.id : undefined) : undefined;
    const report = reply?.turnId === turn.id ? parseReport(turn.id, reply.full, reply) : undefined;
    // Preserve an idle chat's outcome on an unsent capacity refusal. Lanes report the failure unless the
    // refused prompt was itself a lane report, which must remain eligible for automatic delivery.
    const staleWake = !!turn.deliver && fallback.code === "STALE_REQUEST" && !turn.submitted;
    const refusedBeforeSend = fallback.code === "CAPACITY" || staleWake;
    const unsent = refusedBeforeSend && !turn.submitted && !turn.interrupt && !pending && !room.binding.stopped &&
      (turn.laneReport || !this.store.lanes.link(room.binding.agentId)) ? turn.beforeSend : undefined;
    const prior = unsent ?? (turn.own && !pending && !report?.line && !room.binding.stopped &&
      !this.store.lanes.link(room.binding.agentId)?.finished?.held ? this.beforeWakeReport(room.binding, turn.beforeWake) : undefined);
    const userStop = turn.userStop && outcome !== "completed" && !pending && !turn.preparingFresh;
    if (outcome === "failed" && !turn.interrupt && !turn.preparingFresh && !keepWake && !prior) {
      this.unexpectedEnds.set(room.binding.agentId, { turnId: turn.id,
        cause: fallback.detail ? { detail: fallback.detail } : "failed" });
    }
    // A queued message that never reached the model goes back to the head of the paused queue, as a new message.
    // With no clear refusal it may have reached Claude after all, and the strip says so. The mark stays through later
    // attempts: a refusal of a retry says nothing about the first one. Only delivery or Remove ends it.
    const returned = room.queue?.items.some(({ turnId }) => turnId === turn.id)
      ? room.queue.items.map((item) => item.turnId === turn.id ? putBack(item, fallback.status === "outcome_unknown") : item) : undefined;
    this.store.write(() => {
      if (turn.restartCut && !turn.delivered && fallback.status !== "applied")
        this.store.conversations.markRestart(room.binding.agentId, turn.restartCut);
      if (returned) this.store.conversations.saveQueue(room.binding.agentId, returned);
      if (turn.preparingFresh) this.store.conversations.dropFreshReservation(room.binding.agentId, turn.id);
      else if (keepWake) this.store.conversations.start(room.binding.agentId, pending.id, null);
      else {
        if (prior) this.store.conversations.restoreTurn(prior, turn.id);
        else if (!pending) this.store.conversations.finish(room.binding.agentId, turn.id, outcome,
          this.profile === "codex-chat" ? nativeStop?.turnId ?? null : turn.id);
        if (prior && turn.own) this.store.lanes.noteWakeStop(room.binding.agentId, userStop ? prior.turnId : null);
        if ((!prior && userStop) || ((!turn.own || report?.line) && (outcome === "completed" || turn.submitted))) {
          this.store.lanes.finishTurn(room.binding.agentId, turn.id, turn.settings?.mode === "bypass" ? "full" : "sandboxed",
            report, { overlap: turn.waking, userStop });
        }
        if (room.usage) this.store.conversations.saveUsage(room.binding.agentId, turn.id, room.usage);
        const agent = this.store.get("agent", room.binding.agentId);
        const session = agent && this.store.get("session", agent.sessionId);
        // The inbox sorts by updatedAt, so a chat moves up when its turn ends, not on each event of the turn.
        if (session && !session.closedAt) this.store.put({ entity: "session", value: { ...session,
          updatedAt: new Date(this.clock.now()).toISOString(),
          ...(outcome === "completed" && (!turn.own || reply?.text) && {
            latestReply: { agentId: room.binding.agentId, turnId: turn.id, seen: false, revision: 0 },
          }),
        } });
      }
      if (plan) {
        const { id, agentId } = plan.ref;
        this.store.conversations.registerApproval(room.binding, id);
        this.store.put({ entity: "request", value: { id, agentId, generation: room.generation, revision: 0, kind: "approval", surface: "typed" } });
        this.store.conversations.savePlan(plan.ref, room.generation);
      }
      if (!turn.own) this.updateReceipt(turn.commandId, fallback);
      this.putStatus(room.binding.agentId, status, pending?.id);
    });
    room.plan = plan;
    room.turn = pending;
    room.status = status;
    if (returned) room.queue = { items: returned, paused: true };
    // Stop or a failure holds the rest of the queue until Resume.
    // A Stop ends the turn as completed when the reply finished first; it still pauses.
    // So does a turn that ends with no sign Claude had its prompt: what happened to it is unknown.
    if (!staleWake && (outcome !== "completed" || turn.interrupt || !turn.delivered) && room.queue) room.queue.paused = true;
    if (turn.preparingFresh) {
      turn.interrupt?.cancelDeadline();
      turn.interrupt?.result.resolve({ status: "applied" });
      room.revision++;
      return;
    }
    if (keepWake) room.binding = { ...room.binding, turnId: pending.id, commandId: null, outcome: "running" };
    else if (unsent) room.binding = { ...room.binding, turnId: unsent.turnId, commandId: unsent.commandId, outcome: unsent.outcome };
    else if (!pending) room.binding.outcome = outcome;
    room.timeline.settlePrompt(turn.commandId, false);
    if (turn.interrupt && outcome === "cancelled") {
      // Lane closure sends the same interrupt command as the page. The turn carries no actor.
      const userStop = this.profile !== "conversation" || !this.store.lanes.link(room.binding.agentId);
      room.timeline.stopTools(turn.id, nativeStop?.unfinishedSteps, userStop);
    }
    if (!keepWake) room.timeline.settle(turn.id);
    if (outcome === "cancelled") room.timeline.interrupted(turn.id,
      room.timeline.rows.some(({ id }) => id === turn.commandId) ? "after-prompt" : "standalone");
    turn.interrupt?.cancelDeadline();
    turn.interrupt?.result.resolve({ status: "applied" });
    room.revision++;
  }

  private beforeWakeReport(binding: Binding, previous?: Binding): Binding | undefined {
    const lane = this.store.lanes.link(binding.agentId);
    if (!lane) return;
    if (previous && previous.outcome !== "running") return previous;
    const staged = lane.finished?.report?.line ? lane.finished.turnId : undefined;
    const latest = staged ?? lane.reportTurnId;
    return { ...binding, turnId: latest, commandId: null,
      outcome: latest === null ? null : !staged && lane.report === "STOPPED" ? "failed" : "completed" };
  }

  protected updateReceipt(id: string, receipt: Receipt) {
    const prior = this.store.receipt(id);
    if (prior?.receipt.status === "accepted") this.store.saveReceipt({
      ...prior, receipt: { ...receipt, result: prior.receipt.result },
    });
  }

  protected putStatus(id: string, status: Status, activeTurnId?: string) {
    const agent = this.store.get("agent", id);
    if (agent) this.store.put({ entity: "agent", value: { ...agent, status, activeTurnId } });
  }

  protected status(value: Status["value"], source: Status["source"]): Status {
    return { value, source, observedAt: new Date(this.clock.now()).toISOString() };
  }

  protected stoppedStatus(): Status {
    return { ...this.status("unknown", "lifecycle"), reason: "failed" };
  }

  // Once the server is stopping, a turn whose prompt the agent does not have yet goes no further: no agent starts for it.
  protected active(room: Room<R, Res>, turn: Turn) {
    return !this.closed && room.turn === turn && (!this.stopping || turn.submitted);
  }

  protected rotateGeneration(room: Room<R, Res>) {
    room.generation = crypto.randomUUID();
    if (!this.closed && (room.recoveredQuestions.size || room.plan)) {
      this.store.write(() => {
        if (room.plan) this.store.conversations.savePlan(room.plan.ref, room.generation);
        this.store.conversations.rebindQuestions(room.binding, room.generation);
      });
    }
  }

  // The driver: what a kind of agent provides. Required.
  // The chat profile this driver runs; recovery after a restart touches only its own chats.
  protected abstract readonly profile: string;
  // Whether the agent can run here at all.
  protected abstract available(): boolean;
  protected workingCapacity?(room: Room<R, Res>, target: Send): Receipt | undefined;
  // History: read the chat's history into the room, one page of a segment, the peek, whether the history exists,
  // and whether a prompt reached it before a restart.
  protected abstract load(room: Room<R, Res>, cwd: string): Promise<void>;
  protected abstract segmentPage(binding: CurrentBinding, cut: HistoryCut, cwd: string):
    Promise<{ entries: ChatEntry[]; before: HistoryCut | undefined } | undefined>;
  protected abstract verifiedPeekHistory(binding: Binding, cwd: string): Promise<ChatPeekSummary>;
  protected abstract savedStepOutput(binding: Binding, cwd: string, toolUseId: string): Promise<SavedStepOutput | undefined>;
  protected abstract hasSavedPrompt(binding: Binding, cwd: string): Promise<boolean>;
  // Open or resume the agent and start the reserved turn with this text.
  protected abstract send(room: Room<R, Res>, target: Target & { text: string }, cwd: string, turn: Turn): Promise<void>;
  // Stop the running turn (Stop was accepted and the turn's asks are cancelled).
  protected abstract stopRuntime(room: Room<R, Res> & { turn: Turn }, turn: Turn, runtime: R | undefined,
    force: boolean | undefined): void;
  // Answers to a held request: the user's answer to a question, and the answer for a request that ends unanswered.
  protected abstract questionAnswer(ask: Extract<Ask<R, Res>, { kind: "question" }>,
    reply: Exclude<Answer["reply"], { kind: "decline" }>, lead?: boolean): { result: Res; items: ChatEntryQuestion["items"] } | "INVALID_COMMAND";
  protected abstract endResult(ask: Ask<R, Res>, state: AskState): Res;
  // The model and mode the chat shows, with the model list.
  protected abstract viewSettings(room: Room<R, Res>, cwd: string, sessionId: string, newWatch?: boolean):
    { models: ChatView["availableModels"]; selectedModel: ChatView["selectedModel"]; settings: ChatView["settings"];
      stillRuns?: ChatView["stillRuns"]; accessReview?: ChatView["accessReview"]; ultracodeAvailable?: boolean; ultracodeRefused?: true };
  // End the agent's process for this room.
  protected abstract release(room: Room<R, Res>, runtime: R, preserveGeneration?: boolean, unconfirmed?: string): Promise<void>;
  protected abstract nativeModeNotice(mode: ChatSettings["mode"]): string | undefined;

  // Optional: only an agent that has the feature provides it.
  // Fresh context (a new session in the same chat).
  protected reserveFresh?(room: Room<R, Res>, target: Send, cwd: string, turn: Turn, intent: string): SendAttempt;
  // The turn idle limit, renewed once no ask is held.
  protected watchTurn?(room: Room<R, Res>, runtime: R): void;
  // Role notices: record the notice a delivered prompt carried.
  protected saveRoleTold?(room: Room<R, Res>, turn: Turn): void;
  // The answer for an ask cancelled because its turn ended, when it differs from endResult.
  protected endingResult?(room: Room<R, Res>, ask: Ask<R, Res>, turn: Turn, source?: "lost" | "result"): Res | undefined;
  protected discardedApproval?(room: Room<R, Res>, ask: Extract<Ask<R, Res>, { kind: "approval" }>): void;
  // State a driver keeps per session, forgotten when the session closes.
  protected forgetSession?(sessionId: string): void;
  // The slash-command catalog: forget a workspace's, and close it.
  protected forgetWorkspace?(cwd: string): void;
  abstract liveTasks(agentId: string): { active?: unknown } | undefined;
  protected closeDriver?(): Promise<void>;
}


export function targetIds({ sessionId, agentId }: Target) { return { sessionId, agentId }; }
const titleSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const TITLE_GRAPHEME_LIMIT = 60;
export const TITLE_WORD_BOUNDARY_MIN = 30;
export const TITLE_TOKEN_LIMIT = 40;
export const TITLE_MARK_LIMIT = 3;

export function promptTitle(prompt: string) {
  const [firstLine = "", nextLine] = prompt.replace(/\u0085/gu, "\n").trimEnd().split(/[\n\r\u2028\u2029]/u, 2);
  const title = cleanChatTitle(firstLine.replace(/\s/gu, " ")).replace(/ +/gu, " ");
  if (!title || (nextLine === undefined && /^\/[\w:-]+(?: |$)/u.test(title))) return;
  const singleToken = !title.includes(" ");
  const url = singleToken ? URL.parse(title) : null;
  if (url && !url.host) return;
  const graphemes = Array.from(titleSegmenter.segment(url?.host ?? title), ({ segment }) => {
    let marks = 0;
    return segment.replace(/\p{M}/gu, (mark) => ++marks <= TITLE_MARK_LIMIT ? mark : "");
  });
  if (singleToken && !url && graphemes.length >= TITLE_TOKEN_LIMIT) return;
  const bounded = graphemes.join("");
  if (graphemes.length <= TITLE_GRAPHEME_LIMIT && bounded.length <= LABEL_MAX_LENGTH) return bounded;

  let prefix = "";
  let wordBoundary: string | undefined;
  for (const [index, grapheme] of graphemes.entries()) {
    if (index >= TITLE_WORD_BOUNDARY_MIN && grapheme === " ") wordBoundary = prefix;
    if (index === TITLE_GRAPHEME_LIMIT - 1 || prefix.length + grapheme.length >= LABEL_MAX_LENGTH) break;
    prefix += grapheme;
  }
  const excerpt = cleanChatTitle(wordBoundary ?? prefix);
  if (excerpt) return excerpt + "…";
}
export const reject = (code: ErrorCode): Receipt => ({ status: "rejected", code });
export const uncertain = (): Receipt => ({ status: "outcome_unknown", code: "OUTCOME_UNKNOWN" });

export function jsonSize(value: unknown) { return Buffer.byteLength(JSON.stringify(value)); }

// At most `units` UTF-16 units, never splitting a surrogate pair.
export function clip(text: string, units: number) {
  let out = "";
  for (const point of text) {
    if (out.length + point.length > units) break;
    out += point;
  }
  return out;
}

// A message whose delivery ended without the model having it, as a new message.
function putBack({ turnId: _turnId, ...item }: QueueItem, unconfirmed: boolean): QueueItem {
  return { ...item, id: crypto.randomUUID(), ...(unconfirmed && { unconfirmed: true as const }) };
}

export function queuePreview(text: string): { preview: string; truncated?: true } {
  const flat = text.toWellFormed().replace(/[\s\p{Cc}]+/gu, " ").trim();
  const preview = flat.length > CHAT_QUEUE_PREVIEW_UNITS ? clip(flat, CHAT_QUEUE_PREVIEW_UNITS - 1).trimEnd() + "…" : flat;
  return { preview: preview || "…", ...(preview !== flat && { truncated: true as const }) };
}

export function publicQueue(room: AnyRoom): ChatQueue | undefined {
  const waiting = room.queue?.items.filter(({ turnId }) => !turnId);
  if (!room.queue || !waiting?.length) return;
  const items = waiting.map(({ id, preview, truncated, unconfirmed }) =>
    ({ id, preview, ...(truncated && { truncated }), ...(unconfirmed && { unconfirmed }) }));
  return { ...(room.queue.paused && { paused: true as const }), items };
}

export function publicRequests(room: AnyRoom, question?: ChatQuestionRequest, approval?: ChatApprovalRequest) {
  const requests: ChatQuestionRequest[] = [];
  const approvals: ChatApprovalRequest[] = [];
  if (room.state === "ready" && room.plan?.review) {
    const { id, turnId, askedAt } = room.plan.ref;
    approvals.push({ id, turnId, askedAt, revision: 0, state: "pending", ...room.plan.review.body });
  }
  for (const ask of room.asks.values()) {
    const { id, revision, turnId, entryId, askedAt } = ask;
    const envelope = { id, revision, turnId, entryId, askedAt, state: "pending" as const };
    if (ask.kind === "question") requests.push({ ...envelope, questions: ask.held.questions, truncated: ask.held.truncated });
    else approvals.push({ ...envelope, ...ask.body });
  }
  const recovered = room.state === "ready" ? room.recoveredQuestions : undefined;
  if (recovered) {
    for (const { id, revision, turnId, entryId, askedAt, state, questions, truncated } of recovered.values()) {
      requests.push({ id, revision, turnId, entryId, askedAt, state, questions, truncated });
    }
  }
  if (question) requests.push(question);
  if (approval) approvals.push(approval);
  return {
    requests: requests.length ? requests : undefined,
    approvals: approvals.length ? approvals : undefined,
    activeRequestId: room.asks.values().next().value?.id ?? recovered?.keys().next().value ?? question?.id ?? approvals[0]?.id,
  };
}

export function viewEntries(timeline: Pick<Timeline, "rows" | "truncated" | "origin">, budget: number, binding: CurrentBinding,
  boundary?: ChatEntry, limit = 100) {
  const entries: ChatEntry[] = [];
  let bytes = 0;
  let truncated = timeline.truncated;
  const rows = timeline.rows.reverse();
  if (boundary) rows.push(boundary);
  for (const row of rows) {
    const entry = row === boundary || binding.ordinal === 0 ? row : { ...row, id: `${binding.ordinal}:${row.id}` };
    // A saved interruption can need the longer ID once we know which prompts fit.
    const extra = row.id.startsWith("interrupted:") && timeline.origin(row.id)?.interruptMarker
      ? INTERRUPTED_WITHOUT_PROMPT.length - "interrupted:".length : 0;
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1 + extra;
    if (bytes + size > budget || entries.length >= limit) {
      if (!entries.length) {
        const excerpt = entryExcerpt(entry, budget);
        if (excerpt) entries.push(excerpt);
      }
      truncated = true;
      break;
    }
    entries.push(entry);
    bytes += size;
  }
  const prompts = new Set(entries.filter(({ role }) => role === "user").map(({ turnId }) => turnId));
  return {
    entries: entries.reverse().flatMap((entry) => {
      const id = unscopedEntryId(binding, entry.id);
      if (id !== `interrupted:${entry.turnId}` || prompts.has(entry.turnId)) return [entry];
      return timeline.origin(id)?.interruptMarker
        ? [{ ...entry, id: entry.id.replace("interrupted:", INTERRUPTED_WITHOUT_PROMPT) }] : [];
    }),
    truncated,
  };
}

export function entryExcerpt(entry: ChatEntry, budget: number) {
  const excerpt = { ...entry, text: entry.text.slice(0, 6000).replace(/[\uD800-\uDBFF]$/u, "") };
  if (Buffer.byteLength(JSON.stringify(excerpt)) + 1 <= budget) return excerpt;
  const room = budget - Buffer.byteLength(JSON.stringify({ ...entry, text: "" })) - 1;
  // JSON escapes can take six bytes per UTF-16 unit.
  if (room >= 0) return { ...entry, text: excerpt.text.slice(0, Math.floor(room / 6)).replace(/[\uD800-\uDBFF]$/u, "") };
}

export function segmentBoundary(binding: CurrentBinding): ChatEntry | undefined {
  if (binding.boundaryAt) return { id: `session-boundary:${binding.ordinal}`, role: "session_boundary",
    text: "New session", at: binding.boundaryAt, streaming: false };
}

export function archiveGap(binding: CurrentBinding): ChatEntry[] {
  const boundary = segmentBoundary(binding);
  if (!binding.delivered) return boundary ? [boundary] : [];
  const gap: ChatEntry = { id: `history-gap:${binding.ordinal}`, role: "notice",
    text: "Some messages from an earlier session are unavailable.", streaming: false };
  return boundary ? [boundary, gap] : [gap];
}

export function previousCut(binding: CurrentBinding): HistoryCut | undefined {
  if (binding.ordinal > 0) return { ordinal: binding.ordinal - 1 };
}

export function beforeSegment(binding: CurrentBinding, entries: ChatEntry[]): HistoryCut | undefined {
  if (binding.boundaryAt && !entries.some(({ role }) => role === "session_boundary")) {
    return { ordinal: binding.ordinal, boundary: true };
  }
  return previousCut(binding);
}

export function segmentTail(timeline: Timeline, binding: CurrentBinding, budget: number, limit = 100) {
  const { entries, truncated } = viewEntries(timeline, budget, binding,
    timeline.hasEarlierRows ? undefined : segmentBoundary(binding), limit);
  const first = earliestOrigin(timeline, entries, binding);
  let before: HistoryCut | undefined;
  if (first && first.offset > 0) before = { ordinal: binding.ordinal, at: first };
  else if (!first && timeline.hasEarlierRows && timeline.historyHead && !entries.length) {
    before = { ordinal: binding.ordinal, at: timeline.historyHead };
  } else if (!first && truncated && entries[0] && entries[0].role !== "session_boundary") {
    const id = unscopedEntryId(binding, entries[0].id);
    before = { ordinal: binding.ordinal, at: { entryId: id } };
  } else before = beforeSegment(binding, entries);
  return { entries, truncated: truncated || !!before, before };
}

export function unscopedEntryId(binding: CurrentBinding, id: string) {
  return binding.ordinal > 0 && id.startsWith(`${binding.ordinal}:`) ? id.slice(String(binding.ordinal).length + 1) : id;
}

export function earliestOrigin(timeline: Timeline, entries: readonly ChatEntry[], binding: CurrentBinding) {
  for (const entry of entries) {
    const origin = timeline.origin(unscopedEntryId(binding, entry.id));
    if (origin) return origin;
  }
}

export function historyCursor(room: AnyRoom, anchor: HistoryCut | undefined) {
  if (!anchor) return;
  const { cursors } = room.history;
  const key = JSON.stringify(anchor);
  for (const [id, existing] of cursors) {
    if (JSON.stringify(existing) === key) return id;
  }
  if (cursors.size >= HISTORY_CURSORS) cursors.delete(cursors.keys().next().value!);
  const id = crypto.randomUUID();
  cursors.set(id, anchor);
  return id;
}
