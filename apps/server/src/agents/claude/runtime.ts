import type { CanUseTool, EffortLevel as ClaudeEffortLevel, HookCallback, PermissionResult, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { is } from "valibot";
import type {
  ChatAuth, ChatModel, ChatPeekSummary, ChatTurnOutcome, ChatUsage, ChatView,
  ChatCommandCatalog, ChatHelpers, ChatSettings, Command, EffortLevel, ErrorCode, Receipt, SentEffort,
} from "../../../../../packages/contracts/src/index.ts";
import { CHAT_MODEL_LIMIT, ChatPermissionModeSchema, CLAUDE_CHAT_DEFAULT, ClaudeEffortLevelSchema, FULL_ACCESS_REVIEW_DESCRIPTION, isClaudeChatDefault } from "../../../../../packages/contracts/src/index.ts";
import type { StateStore } from "../../store.ts";
import { isWorkspaceCwd } from "../../workspace.ts";
import type { Binding, BindingStopReason, CurrentBinding } from "../conversation-state.ts";
import { ChatCore, MODE_ACCESS, beforeSegment, bindingStopMessage, earliestOrigin, jsonSize, PENDING_REQUEST_BYTES,
  previousCut, publicRequests, reject, segmentBoundary, segmentTail, targetIds, uncertain, VIEW_BYTES, viewEntries,
  type Answer, type ApprovalDetail, type Ask as CoreAsk, type AskState, type Decide, type FreshContext, type HistoryCut,
  type Room as CoreRoom, type Send, type SendAttempt, type Target, type Turn, type Workspace,
} from "../chat-core.ts";
import type { AuthStatus, ChatClock, ClaudePort, QueryHandle } from "./port.ts";
import { CATALOG_DISCOVERY_MS, CLAUDE_SETTING_SOURCES, providerCatalog, queryCatalogMetadata,
  selectedProviderModel, WorkspaceCommandCatalog, type ClaudeModelCatalog } from "./command-catalog.ts";
import { FAILED_COMMANDS, LOADING_COMMANDS } from "../command-catalog.ts";
import { SavedCommands } from "./saved-commands.ts";
import { CLAUDE_UNAVAILABLE } from "./sdk.ts";
import { knownClaudeMessage } from "./sdk-messages.ts";
import { claudeRetry, claudeUsageLimit, compactionCounts, isRetryProgress } from "./waiting.ts";
import { DECLINED, heldQuestions, replyAnswers } from "./requests.ts";
import { appliedUltracode, chatPermissionMode, readUltracode, sdkPermissionMode } from "./settings.ts";
import { APPROVAL_BYTES, APPROVAL_REFUSAL, approvalDenial, approvalExcerpt, approvalForBudget, approvalReview, approvalRow, approvalSubagent, approvalToolName,
  fallback, hasInlinePlan, PLAN_EXIT_TOOL, type ApprovalBody } from "./approvals.ts";
import { isPlanChild, planHash, readPlanFile } from "./plan-file.ts";
import { ClaudeCompatibility, type CompatibilityStart, type UnknownApprovalName } from "./compatibility.ts";
import { windowKey } from "./compact-settings.ts";
import { isUserPrompt, RoleNotices } from "../../roles/notices.ts";
import { LANEHOUSE_CONTRACT } from "../../roles/texts.ts";
import { BACKGROUND_WAKE_GRACE_MS, HelperActivity, helperRow, type Task } from "./helper-activity.ts";
import { helperExcerpt, helperSteps, readHelperProvider } from "./helper-details.ts";
import { BACKGROUND_WAKE, MONITOR_WAKE, backgroundTaskNotice, displayMessages, hasSavedEcho, QUESTION_TOOL, questionItems, isPeekFinal, isInterruptPlaceholder, label, locateHistory, MissingHistoryError, projectHistory, providerTimestamp, readHelperReport, readHistory, readPeekHistory, readSavedHelper, readStepResult, record, stepText, textContent, Timeline } from "./timeline.ts";

// Keep a few quiet children for quick reuse. At roughly 200 MB per child, twelve
// admitted turns leave room for tools. Held requests use the place they already have.
// The provider can wake its own idle children above twelve. The ceiling includes
// those children, catalogue probes, and processes whose exit is unconfirmed.
const WARM_SLOTS = 4;
const WORKING_SLOTS = 12;
const PROCESS_CEILING = 16;
const MAX_ASKS = 4;
const IDLE_MS = 300_000;
// Give background jobs time to report back without holding a warm slot indefinitely.
const BACKGROUND_IDLE_MS = 60 * 60_000;
// Compaction point as a share of the model's context window; Claude Code refuses windows under 100,000.
const COMPACT_SHARE = 0.8;
const MIN_COMPACT_WINDOW = 100_000;
// Push to init covers process boot, MCP start-up and the user's prompt hooks. Boot gets five
// minutes because it can take about a minute on a heavily loaded host; the CLI waits up to 30 s
// per MCP server and a prompt hook may run for 60 s. Meanwhile the prompt row shows "Pending", the
// chat shows "working" and Stop stays available. A started lifecycle frame ends this budget early.
export const STARTUP_MS = 300_000;
const STARTUP_EXIT = "The chat process exited before it was ready.";
const STARTUP_FAILED = "Claude could not start the chat. Your draft was kept.";
const SETTINGS_REFUSED = "Claude could not apply this chat’s model, effort and mode. Your draft was kept.";
const ULTRACODE_REFUSED = "Claude did not turn on Ultracode.";
const TURN_IDLE_MS = 600_000;
// A warm or freshly initialized provider must show delivery evidence for a prompt this soon.
const DELIVERY_MS = 15_000;
const STARTUP_STDERR_CHARS = 4096;
const REASON_CHARS = 300;
const NOT_SENT = "Not sent: Claude's prompt check stopped this message before it reached the model. Your draft was kept.";
const NEVER_STARTED = "Claude acknowledged this message but never started a turn for it. It may not have been sent. Send it again to retry.";
const CONFIGURE_MS = 10_000;
const HISTORY_MESSAGES = 24;
const EXIT_UNCONFIRMED = "Claude's exit could not be confirmed. Restart Lanehouse before sending again.";
const ACCESS_BUSY = "Wait for Claude to finish before changing access.";
const ACCESS_REFUSED = "Claude could not confirm Full access. Check Claude's settings or choose Ask permissions. Your draft was kept.";
const MODE_REFUSED = "Claude could not confirm the selected permission mode. Your draft was kept.";
const AUTO_REFUSED = "Claude cannot use Auto with the current model or settings. Choose another model or mode in the picker. Your draft was kept.";
const RESTART_FAILED = "Claude could not restart to apply the new compaction window: its exit could not be confirmed. "
  + "Restart Lanehouse before sending again.";
const EFFORT_RESTART_FAILED = "Claude could not restart to apply this chat's effort level: its exit could not be confirmed. "
  + "Restart Lanehouse before sending again.";
// Shown, never sent: a restart to Claude Code's own level would drop the model typed with /model.
const EFFORT_AFTER_MODEL = "Effort Default needs Claude to restart, which would undo the model you chose with /model. " +
  "Choose the model in the menu, then send. Your draft was kept.";
const EFFORT_BUSY = "Effort Default needs Claude to restart, which would end its background work. " +
  "Send again when it finishes. Your draft was kept.";
// Claude Code's own model is the one its settings name. A running CLI asked for "the default
// model" (setModel with none) runs the SDK's built-in default instead, so going back to it restarts the CLI.
const MODEL_RESTART_FAILED = "Claude could not restart to go back to Claude Code's own model: its exit could not be " +
  "confirmed. Restart Lanehouse before sending again.";
const MODEL_AFTER_TYPED = "Going back to Claude Code's own model needs Claude to restart, which would undo the model you " +
  "chose with /model. Choose the model in the menu, then send. Your draft was kept.";
const MODEL_BUSY = "Going back to Claude Code's own model needs Claude to restart, which would end its background work. " +
  "Send again when it finishes. Your draft was kept.";
// The CLI's own turn (after a task reported back) is not background work; say what a restart would stop.
const MODEL_OWN_TURN = "Going back to Claude Code's own model needs Claude to restart, which would stop the turn it is " +
  "running on its own. Send again when it finishes. Your draft was kept.";
const effortUnconfirmed = (level: EffortLevel) => `The model you chose with /model may not take ${level} effort. ` +
  "Choose the model in the menu, or choose effort Default. Your draft was kept.";
const modelChanged = (model: string, level: EffortLevel) => `The chat's model changed to ${model}, which does not take ` +
  `${level} effort. Check the effort in the menu, then send again. Your draft was kept.`;
const effortUnlisted = (level: EffortLevel) => `Claude's model list has not loaded, so ${level} effort cannot be ` +
  "confirmed for this chat. Send again once the menu shows the levels, or choose effort Default. Your draft was kept.";
const UNAVAILABLE_AUTH: ChatAuth = { state: "unavailable", label: "Sign-in status unavailable" };
const SIGN_IN_POLL_MS = 10_000;
const NO_MODELS: NonNullable<ChatView["availableModels"]> = [];
const SUBAGENT_ENDED = "Subagent tool declined because the main turn ended.";
const QUESTION_DENIAL = "Claude asked a question the app cannot show, so it was declined. Ask the user to switch this chat to Full access if the task can continue there.";
const ASK_ENDED = "The question was withdrawn before the user answered.";
type CommandWatch = Target & { watchId: string };
type Configure = Extract<Command, { op: "chat.configure" }>["args"];
type FreshCheck = { nativeId: string; verifiedRecovery: boolean } | ErrorCode;
type Callback = Parameters<CanUseTool>[2];
type Room = CoreRoom<Runtime, PermissionResult> & { checkAccess?: boolean; accessReview?: ChatView["accessReview"];
  planPreview?: ChatSettings["mode"]; helperRows?: Map<string, Task>; signInCheckedAt?: number; checkingSignIn?: boolean };
type Ask = CoreAsk<Runtime, PermissionResult>;
type Wake = { previous: CurrentBinding; notice?: string; result?: Record<string, unknown>; key?: string; text: string;
  ended?: PromiseWithResolvers<void> };
type Runtime = {
  input: PromptInput;
  abort: AbortController;
  handle?: QueryHandle;
  startup: {
    exited: PromiseWithResolvers<boolean>;
    processExited?: true;
    stderr: string;
    missing: boolean;
  };
  initialized: boolean;
  model?: string;
  modelNeedsApply?: boolean;
  // The model's context window reported by this runtime's last result, for the current model.
  window?: number;
  // The canonical name of the model that window was measured on, which user modelSettings are keyed by.
  windowModel?: string;
  // The autoCompactWindow this CLI was started with. A running CLI does not take a new one (CLI 2.1.337).
  compactWindow?: number;
  // The effort level this CLI last acknowledged. Undefined: no Lanehouse ceiling has been acknowledged.
  effort?: ClaudeEffortLevel;
  // Set when the model changes, cleared only once the level is applied on the new model: a refused level leaves it,
  // so the retry applies it again. The mode works the same way through permissionMode = undefined.
  effortNeedsApply?: boolean;
  ultracode: boolean | "unconfirmed";
  // An enable request can outlive an unsupported model or a typed /model.
  ultracodeRequested: boolean;
  // Null means the live query has already been asked but did not report availability.
  ultracodeAvailable?: boolean | null;
  ultracodeRefusedFor?: string;
  ultracodeRead?: ReturnType<typeof readUltracode>;
  // The model the last reply came from, cleared by a typed /model until a reply names the new one.
  answeredModel?: string;
  // Background tasks of this CLI: the latest background_tasks_changed level, and backgrounded tasks not yet
  // settled by their task_notification or a final task_updated (an empty level can come before it).
  helpers: HelperActivity;
  backgroundLevel: Set<string>;
  backgroundOpen: Map<string, string | undefined>;
  settledTasks?: Map<string, string | undefined>;
  wakeTasks?: Map<string, string>;
  wakeGraceUntil?: number;
  wake?: Wake;
  lastBinding?: CurrentBinding;
  approvals?: true;
  quietSince?: number;
  // Running and requires_action stay busy until idle. A notification alone does not open a turn.
  cliState?: string;
  // The last context reading said auto-compact is off: no window applies, so none is worth a restart.
  autoCompactOff?: boolean;
  // The account this CLI was started under, which its measured window is saved for.
  account: string;
  permissionMode?: string;
  bypassEnabled: boolean;
  fullAccess: boolean;
  fullAccessMode?: "bypassPermissions" | "auto";
  models?: ClaudeModelCatalog | null;
  cancelModelDiscovery?: () => void;
  catalog?: ChatCommandCatalog;
  commandUpdate?: ChatCommandCatalog;
  compatibilityStart?: CompatibilityStart;
  compatibilityBeforeInit?: (UnknownApprovalName | undefined)[];
  // The CLI has sent a command_lifecycle frame for one of this runtime's prompts.
  lifecycle?: boolean;
  lastUsed: number;
  timeout?: () => void;
  closing?: Promise<void>;
  interrupted?: boolean;
  // The CLI accepts annotations[question].unanswered on an answer.
  unanswered?: boolean;
};

// The Claude driver of the chat core: the Claude Agent SDK's query, its frames, hooks and transcript.
export class ClaudeChats extends ChatCore<Runtime, PermissionResult> {
  protected readonly profile = "conversation";
  private readonly catalogs: WorkspaceCommandCatalog;
  private readonly savedCommands: SavedCommands;
  private readonly compatibility = new ClaudeCompatibility();
  private reported?: ClaudeModelCatalog;
  private readonly roles: RoleNotices;
  // laneOpened: a lane's checked model list, until a list of its own is reported.
  private readonly laneLists = new Map<string, ClaudeModelCatalog>();

  constructor(
    store: StateStore,
    private readonly port: ClaudePort,
    clock: ChatClock,
    workspace: (target: Target) => Workspace | undefined,
    verifyWorkspace: (cwd: string) => Promise<boolean>,
    recoveryBlocked?: () => boolean,
    // A chat whose worktree Remove is deleting: nothing new starts there, queued messages included.
    sessionBlocked?: (sessionId: string) => boolean,
    private readonly capacityFreed?: () => void,
  ) {
    super(store, clock, workspace, verifyWorkspace, recoveryBlocked, sessionBlocked);
    this.catalogs = new WorkspaceCommandCatalog(port, clock, (reserved) => this.hasSpace(reserved));
    this.savedCommands = new SavedCommands(store.directory);
    this.roles = new RoleNotices(store);
  }

  protected available() {
    return this.port.available();
  }

  protected nativeModeNotice() {
    return "This chat now runs on your Mac like a terminal: your logins, tools and network.";
  }

  compatibilityNotices() {
    return this.compatibility.notices();
  }

  protected hasSavedPrompt(binding: Binding, cwd: string) {
    return hasSavedEcho(this.port, binding, cwd);
  }

  // Whether a known model list lacks a model id (no list known anywhere: false).
  modelUnlisted(cwd: string, id: string) {
    const catalog = this.catalogs.models(cwd) ?? this.reported ?? this.catalogs.anyModels();
    return !!catalog && !catalog.full.some(({ model }) => model.id === id);
  }

  // A chat saved on Lanehouse's default model whose model list turns out not to have it (another provider's
  // ids) falls back to Claude Code's own model and level, for good, so no send is refused for a model it never chose.
  private settledSettings(room: Room, cwd: string, sessionId: string): ChatSettings | undefined {
    const session = this.store.get("session", sessionId);
    const saved = session?.chatSettings;
    if (!session || saved?.model !== CLAUDE_CHAT_DEFAULT.model) return saved;
    const catalog = this.availableModels(room, cwd);
    if (!catalog || catalog.full.some(({ model }) => model.id === saved.model)) return saved;
    const { model: _model, effort: _effort, ...rest } = saved;
    const settings = Object.keys(rest).length ? rest : undefined;
    this.store.write(() => this.store.put({ entity: "session", value: { ...session, chatSettings: settings } }));
    return settings;
  }

  protected viewSettings(room: Room, cwd: string, sessionId: string, newWatch?: boolean) {
    if (newWatch !== undefined) this.checkSignIn(room, cwd, sessionId);
    const catalog = this.availableModels(room, cwd);
    const savedSettings = this.settledSettings(room, cwd, sessionId);
    const selected = selectedProviderModel(catalog, savedSettings?.model);
    // A named model says its window once this account has measured it ("Opus 5.5 1M"). Claude Code's own
    // model ("default") does not: the list's resolved Default is not always the model it runs.
    const withWindow = <M extends ChatModel>(model: M): M => {
      const resolved = model.id === "default" ? undefined : resolvedModel(catalog, model.id);
      const window = resolved === undefined ? undefined : this.store.conversations.modelWindow(room.account ?? "", resolved);
      return window ? { ...model, label: windowLabel(model.label, window) } : model;
    };
    const models = catalog?.latest.map(withWindow) ?? this.emptyModelChoices(room, cwd);
    const selectedModel = selected && withWindow(selected);
    const wakeMode = room.runtime?.permissionMode && room.turn?.waking && (room.turn.own || !room.turn.delivered)
      ? liveMode(room.runtime) : undefined;
    const afterPlan = savedSettings?.mode === "plan" && this.waitingPlan(room) ? this.planMode(room, sessionId, cwd) : undefined;
    const preview = afterPlan === "bypass" && !room.runtime?.bypassEnabled ? "default" : afterPlan;
    if (preview !== room.planPreview) {
      room.planPreview = preview;
      room.revision++;
    }
    const selectedSettings = preview ? { ...savedSettings, mode: preview } : savedSettings?.mode === "auto"
      ? { ...savedSettings, mode: chatPermissionMode(savedSettings, selectedModel) } : savedSettings;
    const settings = !preview && wakeMode && wakeMode !== selectedSettings?.mode ? { ...selectedSettings, mode: wakeMode } : selectedSettings;
    const ultracodeRefused = settings?.ultracode && room.runtime?.ultracodeRefusedFor === (sdkModel(settings) ?? "default")
      ? true as const : undefined;
    return { models, selectedModel, settings, ultracodeAvailable: this.ultracodeAvailable(room, cwd),
      ultracodeRefused, accessReview: savedSettings?.mode === "bypass" ? room.accessReview : undefined };
  }

  private ultracodeAvailable(room: Room, cwd: string) {
    return room.runtime?.ultracodeAvailable ?? this.catalogs.ultracodeAvailable(cwd);
  }

  protected questionAnswer(ask: Extract<Ask, { kind: "question" }>, reply: Exclude<Answer["reply"], { kind: "decline" }>, lead?: boolean) {
    const mapped = replyAnswers(ask.held, reply, !!ask.runtime.unanswered, lead);
    if (mapped === "INVALID_COMMAND") return mapped;
    const result: PermissionResult = { behavior: "allow", updatedInput: {
      questions: ask.input.questions, answers: mapped.answers, ...(mapped.annotations && { annotations: mapped.annotations }),
    } };
    return { result, items: mapped.items };
  }

  protected endResult(ask: Ask, state: AskState): PermissionResult {
    return state === "declined" ? { behavior: "deny", message: DECLINED }
      : ask.kind === "approval" ? { behavior: "deny", message: APPROVAL_REFUSAL.ended, toolUseID: ask.toolUseID, interrupt: true }
      : { behavior: "deny", message: ASK_ENDED, interrupt: true };
  }

  protected endingResult(room: Room, ask: Ask, turn: Turn, source?: "lost" | "result"): PermissionResult | undefined {
    if (source === "result" && ask.kind === "approval" && ask.fromSubagent) {
      room.timeline.notice(SUBAGENT_ENDED, turn.id);
      return { behavior: "deny", message: SUBAGENT_ENDED, toolUseID: ask.toolUseID, interrupt: true };
    }
  }

  protected stopRuntime(room: Room & { turn: Turn }, turn: Turn, runtime: Runtime | undefined, force: boolean | undefined) {
    if (!runtime?.handle) {
      this.finish(room, "cancelled", reject("UNAVAILABLE"));
    } else if (!turn.submitted || !runtime.initialized || force || (turn.queued && !turn.confirmed) ||
        (turn.waking && !turn.own && !turn.delivered)) {
      // A queued prompt is not stopped by an interrupt: the CLI aborts only its own turn and then starts the
      // prompt. Closing the CLI before it starts the prompt keeps it out of the transcript.
      void this.closeInterrupted(room, runtime, turn);
    } else {
      try {
        void runtime.handle.interrupt().catch(() => this.unconfirmedInterrupt(room, turn));
      } catch {
        this.unconfirmedInterrupt(room, turn);
      }
    }
  }

  protected forgetSession(sessionId: string) {
    for (const agentId of this.laneLists.keys()) {
      if (this.store.get("agent", agentId)?.sessionId === sessionId) this.laneLists.delete(agentId);
    }
  }

  protected forgetWorkspace(cwd: string) {
    this.catalogs.forget(cwd);
  }

  protected async closeDriver() {
    await Promise.all([this.catalogs.close(), this.savedCommands.close()]);
  }

  commandCatalog(target: Target) {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    if (!space || !room || this.closed || room.binding.stopped || this.recoveryBlocked?.() || !this.port.available()) {
      return FAILED_COMMANDS;
    }
    const live = room.runtime && !room.runtime.closing ? room.runtime.catalog : undefined;
    if (live) return live;
    const saved = this.savedCommandCatalog(target, space.cwd);
    if (saved) return saved;
    const user = this.catalogs.userCommands();
    if (user?.rows.length) return user;
    if (this.catalogs.userCommandsPending()) return LOADING_COMMANDS;
    return this.catalogs.get(space.cwd) ?? (user?.state === "failed" ? user : LOADING_COMMANDS);
  }

  private savedCommandCatalog(target: Target, cwd: string) {
    const projectId = this.store.get("session", target.sessionId)?.projectId;
    return this.savedCommands.get(cwd, (folder) => !!projectId && (
      !!this.store.findWorktree(projectId, folder) || this.store.get("project", projectId)?.root === folder));
  }

  async verifyCommandTarget(target: Target, probeCwd?: string) {
    const space = this.workspace(target);
    if (!space || this.closed || (probeCwd !== undefined && probeCwd !== space.cwd)) return false;
    if (!await this.verifyWorkspace(space.cwd).catch(() => false)) {
      // A probe discovering an invalid path must publish failure instead of cancelling itself.
      this.catalogs.forget(space.cwd, probeCwd === undefined);
      return false;
    }
    return !this.closed && this.workspace(target)?.cwd === space.cwd;
  }

  requestCommands(target: CommandWatch, order: number, refresh?: boolean) {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    if (!space || !room) return;
    const eligible = () => !this.closed && !room.runtime && !this.store.conversations.handoff(room.binding.agentId)
      && !room.binding.stopped && !this.recoveryBlocked?.() && this.port.available()
      && this.workspace(target)?.cwd === space.cwd;
    if (!eligible()) return;
    room.cwd = space.cwd;
    const verify = () => this.verifyCommandTarget(target, space.cwd);
    const saved = this.savedCommandCatalog(target, space.cwd);
    // Keep workspace model discovery first, so opening another probe cannot delay the first turn's model metadata.
    if (!refresh || saved || !this.catalogs.userCommands()?.rows.length) {
      this.catalogs.request(target, { cwd: space.cwd, order, refresh, eligible, verify });
    }
    if (!saved) {
      this.catalogs.requestUser(target, {
        order, refresh, verify,
        eligible: () => eligible() && !this.savedCommandCatalog(target, space.cwd),
      });
    }
  }

  pumpCommands() {
    this.catalogs.pump();
  }

  unwatchCommands(target: CommandWatch) {
    this.catalogs.unwatch(target);
  }

  protected async verifiedPeekHistory(binding: Binding, cwd: string): Promise<ChatPeekSummary> {
    try {
      if (this.port.available() && await this.verifyWorkspace(cwd)) {
        const summary = await readPeekHistory(this.port, binding, cwd);
        if (await this.verifyWorkspace(cwd)) return summary;
      }
    } catch {
      // Provider errors may include path or transcript data.
    }
    return { state: "unavailable", reason: "HISTORY_UNAVAILABLE" };
  }

  protected savedStepOutput(binding: Binding, cwd: string, toolUseId: string) {
    return readStepResult(this.port, binding, cwd, toolUseId);
  }

  protected async segmentPage(binding: CurrentBinding, cut: HistoryCut, cwd: string) {
    if (cut.boundary) {
      const boundary = segmentBoundary(binding);
      return { entries: boundary ? [boundary] : [], before: previousCut(binding) };
    }
    if (!cut.at) {
      const timeline = await this.readArchive(binding, cwd);
      if (timeline) return segmentTail(timeline, binding, VIEW_BYTES);
      return;
    }

    try {
      const info = await locateHistory(this.port, binding, cwd);
      if (!info?.cwd) return;
      const anchor = "entryId" in cut.at ? await this.resolveHistoryAnchor(binding, cut.at.entryId, cwd) : cut.at;
      if (!anchor) return;
      const start = Math.max(0, anchor.offset - HISTORY_MESSAGES);
      const saved = await displayMessages(this.port, binding.nativeId, cwd, info.cwd);
      const last = saved[anchor.offset];
      if (last?.uuid !== anchor.uuid || last.session_id !== binding.nativeId) return;
      const page = projectHistory(saved, 0, binding, this.clock.now,
        (ids) => this.store.conversations.interrupted(binding.agentId, ids), false,
        (ids) => this.store.conversations.approvals(binding, ids),
        (key) => this.rooms.get(binding.agentId)?.timeline.wakeAlias(key), this.plainStop(binding), cwd,
        // An interruption marker contributes one notice, already shown before this cursor.
        { start, end: anchor.offset + (anchor.interruptMarker ? 0 : 1) });
      const boundary = start === 0 ? segmentBoundary(binding) : undefined;
      const rendered = viewEntries(page, VIEW_BYTES, binding, boundary);
      const first = earliestOrigin(page, rendered.entries, binding);
      const next = first && first.offset < anchor.offset ? first : saved[start] && { offset: start, uuid: saved[start].uuid };
      return { entries: rendered.entries, before: next && next.offset > 0 ? { ordinal: binding.ordinal, at: next }
        : beforeSegment(binding, rendered.entries) };
    } catch {
      return;
    }
  }

  private async resolveHistoryAnchor(binding: CurrentBinding, entryId: string, cwd: string) {
    const saved = await this.readSegment(binding, cwd);
    return saved.origin(entryId) ?? saved.historyHead;
  }

  private async readArchive(binding: CurrentBinding, cwd: string) {
    try {
      const timeline = await this.readSegment(binding, cwd);
      if (timeline.hasSavedHistory) return timeline;
    } catch {
      // Retention and workspace changes can make a previous segment unavailable.
    }
  }

  async decide(target: Decide, isActive?: () => boolean): Promise<Receipt> {
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) {
      return reject("FORBIDDEN");
    }
    if (isActive?.() === false || this.closed || this.recoveryBlocked?.()) return reject("UNAVAILABLE");
    const room: Room | undefined = this.rooms.get(space.agent.id);
    const ask = room && this.liveApproval(room, target);
    if (!room || !ask) return reject("STALE_REQUEST");
    const plan = ask.body.reviewable && ask.body.summary.kind === "plan";
    const applyPlanMode = plan && (!ask.runtime.fullAccess || ask.runtime.permissionMode === "plan");
    if (plan && room.modeChange) return reject("SESSION_BUSY");
    const outcome = target.decision === "allow_once" ? "allowed" : "denied";
    if (outcome === "allowed" && (!ask.body.reviewable || !ask.input)) return reject("INVALID_COMMAND");
    if (target.reason !== undefined && (!plan || outcome !== "denied")) return reject("INVALID_COMMAND");
    const planMode = () => this.planMode(room, target.sessionId, space.cwd);
    const selected = applyPlanMode ? outcome === "denied" ? "plan" : planMode() : undefined;
    const pickedFull = selected === "bypass" && this.store.planReturn(target.sessionId)?.picked === "bypass";
    const current = () => isActive?.() !== false && !this.closed && !this.recoveryBlocked?.() &&
      this.workspace(target)?.cwd === space.cwd && this.liveApproval(room, target) === ask;
    const full = selected === "bypass" && (!ask.planUnchanged || ask.planUnchanged())
      ? await this.confirmPlanAccess(room, ask.runtime, space.cwd, target.sessionId,
        () => current() && planMode() === "bypass" && (!ask.planUnchanged || ask.planUnchanged()))
      : false;
    if (!current()) {
      if (full) void this.releaseModeProcess(room, ask.runtime);
      return reject("STALE_REQUEST");
    }
    if (outcome === "allowed" && ask.planUnchanged && !ask.planUnchanged()) {
      if (full) void this.releaseModeProcess(room, ask.runtime);
      // The CLI runs the plan file as it is at approval. Text the user did not review is never approved.
      // The request takes a new revision so clients replace the plan card with the fallback card.
      const revision = ask.revision + 1;
      try {
        this.store.write(() => this.store.put({ entity: "request", value: {
          id: ask.id, agentId: room.binding.agentId, generation: room.generation, revision, kind: ask.kind, surface: "typed",
        } }));
      } catch {
        return reject("UNAVAILABLE");
      }
      ask.revision = revision;
      ask.body = fallback(ask.body, "unsupported_input");
      ask.input = ask.file = ask.planUnchanged = undefined;
      room.revision++;
      return reject("STALE_REQUEST");
    }
    const confirmedMode = selected === "bypass" ? planMode() : selected;
    const restore = confirmedMode === "bypass" && !full ? "default" : confirmedMode;
    // Save the user's decision before resolving the live callback. The subsequent tool result
    // reports execution independently, and a reload can recover the decision without tool input.
    try {
      if (!this.store.write(() => {
        if (!this.store.conversations.settleApproval(room.binding, ask.toolUseID, outcome)) return false;
        if (restore) this.savePlanDecisionMode(target.sessionId, restore);
        return true;
      })) {
        if (full) void this.releaseModeProcess(room, ask.runtime);
        return reject("STALE_REQUEST");
      }
    } catch {
      if (full) void this.releaseModeProcess(room, ask.runtime);
      return reject("UNAVAILABLE");
    }
    if (restore && outcome === "allowed") {
      ask.runtime.fullAccess = restore === "bypass";
      if (!ask.runtime.fullAccess) ask.runtime.fullAccessMode = room.accessReview = undefined;
      if (room.turn) room.turn.settings = { ...room.turn.settings, mode: restore };
      if (selected === "bypass" && !full) room.timeline.notice(pickedFull
        ? "Full access could not be set while this reply runs. This chat is in Ask permissions."
        : "The earlier mode could not be set. This chat is in Ask permissions.", room.turn?.id);
    }
    this.settle(room, ask, outcome, outcome === "allowed"
      ? { behavior: "allow", updatedInput: ask.file?.command ? { ...ask.input, command: ask.file.command.toString("utf8") } : ask.input,
          toolUseID: ask.toolUseID,
          ...(restore && { updatedPermissions: [{ type: "setMode",
            mode: restore === "bypass" ? ask.runtime.fullAccessMode! : restore, destination: "session" }] }) }
      : { behavior: "deny", message: approvalDenial(ask.body, plan ? target.reason?.trim() || "The user chose to keep planning." : undefined),
          toolUseID: ask.toolUseID });
    return { status: "applied" };
  }

  private planMode(room: Room, sessionId: string, cwd: string) {
    const wanted = this.returnMode(room, sessionId, () => this);
    const catalog = this.availableModels(room, cwd);
    const chosen = selectedProviderModel(catalog, this.store.get("session", sessionId)?.chatSettings?.model);
    const mode = chatPermissionMode({ mode: wanted }, chosen);
    return chatPermissionMode({ mode }, selectedProviderModel(catalog, room.runtime?.model));
  }

  private async confirmPlanAccess(room: Room, runtime: Runtime, cwd: string, sessionId: string, current: () => boolean) {
    if (!runtime.bypassEnabled) return false;
    const settings = this.store.get("session", sessionId)?.chatSettings;
    const change = { from: "plan", to: "bypass" } as const;
    let requested = false;
    room.modeChange = change;
    try {
      const model = selectedProviderModel(this.availableModels(room, cwd), settings?.model);
      const confirmed = await this.applyIdleMode(room, runtime, change, model, () => (requested = current()));
      // The SDK cannot cancel a sent setter. Queue a restrictive mode before answering the callback.
      if (!confirmed && requested && !runtime.closing) void runtime.handle!.setPermissionMode(current() ? "default" : "plan").catch(() => {});
      return confirmed;
    } finally {
      room.modeChange = undefined;
    }
  }

  protected discardedApproval(room: Room, ask: Extract<Ask, { kind: "approval" }>) {
    if (ask.body.tool !== PLAN_EXIT_TOOL) return;
    const agent = this.store.get("agent", room.binding.agentId);
    if (agent && this.store.planReturn(agent.sessionId)?.picked) this.savePlanDecisionMode(agent.sessionId, "plan");
  }

  async checkFreshContext(target: FreshContext): Promise<FreshCheck> {
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return "FORBIDDEN";
    const binding = this.store.conversations.get(space.agent.id);
    if (!binding) return "NOT_FOUND";
    if (target.action === "arm" && binding.stopped) {
      if (!this.recoverable(binding)) return "UNAVAILABLE";
      try {
        if (!(await this.readSegment(binding, space.cwd)).hasSavedHistory) return "UNAVAILABLE";
      } catch {
        return "UNAVAILABLE";
      }
    }
    return { nativeId: binding.nativeId, verifiedRecovery: !!binding.stopped };
  }

  freshContext(target: FreshContext, checked?: FreshCheck) {
    if (typeof checked === "string" || !checked) return { receipt: reject(checked ?? "UNAVAILABLE") };
    const space = this.workspace(target);
    const room = space && this.room(space.agent);
    if (!room) return { receipt: reject("NOT_FOUND") };
    const { binding } = room;
    if (target.action === "cancel" && target.freshIntentId !== binding.freshIntentId) {
      return { receipt: reject("STALE_FRESH_INTENT") };
    }
    if (room.generation !== target.generation || checked.nativeId !== binding.nativeId) return { receipt: reject("NOT_FOUND") };
    if (this.freshBusy(room) || room.recoveredQuestions.size) return { receipt: reject("SESSION_BUSY") };
    // A queued message must not land in a fresh session it was not written for: remove it first.
    if (target.action === "arm" && room.queue) return { receipt: reject("SESSION_BUSY") };
    if (target.action === "arm" && (this.recoveryBlocked?.() || !this.port.available() ||
        (binding.stopped && (!this.recoverable(binding) || !checked.verifiedRecovery)))) return { receipt: reject("UNAVAILABLE") };
    const intent = target.action === "arm" ? binding.freshIntentId ?? crypto.randomUUID() : null;
    if (intent === binding.freshIntentId) return { receipt: { status: "applied" } satisfies Receipt };
    if (intent) this.store.conversations.armFresh(binding.agentId, intent);
    else if (target.action === "cancel" && !this.store.conversations.cancelFresh(binding.agentId, target.freshIntentId)) {
      return { receipt: reject("STALE_FRESH_INTENT") };
    }
    return { receipt: { status: "applied" } satisfies Receipt, dispatch: () => {
      room.binding.freshIntentId = intent;
      room.revision++;
    } };
  }

  // Lanes: the chat settings a new lane starts with, checked by chat.configure's rules against the lead's own
  // list (laneModels). A flag left out takes Lanehouse's default: its model when the list has it, its level
  // when the lane's model takes it; "default" is Claude Code's own and needs no list, and --model default keeps Claude
  // Code's own level too. A string refuses; `models` is the list checked against, for laneOpened.
  laneSettings(leadAgentId: string, wanted: { model?: string; effort?: SentEffort }, defaults: ChatSettings = CLAUDE_CHAT_DEFAULT):
    { settings: ChatSettings; models?: ClaudeModelCatalog } | string {
    const named = (value: string | undefined) => value === undefined || value === "default" ? undefined : value;
    const model = named(wanted.model);
    const effort = wanted.effort === "default" ? undefined : wanted.effort;
    const catalog = this.laneModels(leadAgentId);
    if ((model !== undefined || effort !== undefined) && !catalog) {
      // Lanehouse's own default pair needs no list: a Start a lane card names it as it starts.
      const pair = { model: model ?? (wanted.model === undefined ? defaults.model : undefined),
        effort: effort ?? (wanted.effort === undefined && wanted.model !== "default" ? defaults.effort : undefined) };
      if (isClaudeChatDefault(pair)) return { settings: pair };
      return "Claude's model list has not loaded yet: try again in a moment, or start the lane without --model and --effort";
    }
    const settings: ChatSettings = {};
    if (model !== undefined) {
      if (!catalog!.full.some((entry) => entry.model.id === model)) {
        const ids = catalog!.full.map((entry) => entry.model.id).filter((id) => id !== "default");
        return `--model ${model} is not in Claude's model list (${ids.join(", ") || "none listed"})`;
      }
      settings.model = model;
    } else if (wanted.model === undefined && defaults.model !== undefined &&
      (!catalog || catalog.full.some((entry) => entry.model.id === defaults.model))) {
      settings.model = defaults.model;
    }
    if (effort !== undefined) {
      const selected = selectedProviderModel(catalog!, settings.model);
      const levels = selected?.effortLevels ?? [];
      if (!levels.includes(effort)) {
        return `${selected?.label ?? settings.model ?? "the default model"} does not take --effort ${effort}` +
          ` (it takes ${levels.join(", ") || "no level"})`;
      }
      settings.effort = effort;
    } else if (wanted.effort === undefined && wanted.model !== "default" && defaults.effort !== undefined && (catalog
      ? selectedProviderModel(catalog, settings.model)?.effortLevels?.includes(defaults.effort)
      : isClaudeChatDefault({ model: settings.model, effort: defaults.effort }))) {
      settings.effort = defaults.effort;
    }
    return { settings, ...(catalog && { models: catalog }) };
  }

  // A lane opened with a model or level keeps the list it was checked against until its own CLI reports one: its
  // folder may have none yet, or a narrower cached one, and effortGate refuses a level it cannot confirm.
  laneOpened(laneAgentId: string, models: ClaudeModelCatalog) {
    this.laneLists.set(laneAgentId, models);
  }

  // The lead's own list: its chat's, else its workspace's cached one, so a lead with no chat open (after a restart)
  // is still checked. Never another chat's or workspace's list, except for a Codex lead, which has none of its own:
  // without a cached one it gets the newest Claude reported.
  private laneModels(leadAgentId: string) {
    const agent = this.store.get("agent", leadAgentId);
    const space = agent && this.workspace({ agentId: leadAgentId, sessionId: agent.sessionId });
    if (!space) return;
    if (agent.profile !== this.profile) return this.catalogs.models(space.cwd) ?? this.reported ?? this.catalogs.anyModels();
    const lead = this.rooms.get(leadAgentId);
    return lead ? this.availableModels(lead, space.cwd) : this.catalogs.models(space.cwd);
  }

  // For a lead that runs no Claude itself: with no list known yet, its folder's is read now. A Claude lead's own chat
  // reports one.
  async readLaneModels(leadAgentId: string) {
    const agent = this.store.get("agent", leadAgentId);
    const target = { agentId: leadAgentId, sessionId: agent?.sessionId ?? "" };
    const space = this.workspace(target);
    if (!space || space.agent.profile === this.profile || this.laneModels(leadAgentId)) return;
    await this.catalogs.read({ cwd: space.cwd, order: 0, refresh: true,
      eligible: () => !this.closed && !this.recoveryBlocked?.() && this.port.available(),
      verify: () => this.verifyCommandTarget(target, space.cwd) });
  }

  // The newest list any chat's CLI reported, else one a workspace check found, so the project list can name a
  // chat's model while that chat is closed. Absent until Claude has reported one.
  listedModels(): ChatModel[] | undefined {
    return (this.reported ?? this.catalogs.anyModels())?.full.map(({ model }) => model).slice(0, CHAT_MODEL_LIMIT);
  }

  // A lane made lead is an ordinary chat from then on: the list it borrowed at its start goes.
  laneDropped(agentId: string) {
    if (!this.laneLists.delete(agentId)) return;
    const room = this.rooms.get(agentId);
    if (room) room.revision++;
  }

  private availableModels(room: Room, cwd: string) {
    const workspace = this.catalogs.models(cwd);
    // Superseded for good once any workspace refresh completes after it was kept.
    const retained = room.liveModels?.refreshes === this.catalogs.refreshes(cwd) ? room.liveModels.models : undefined;
    // A lane's checked list holds until its own CLI reports one, over a cached list for its folder.
    return room.runtime?.models ?? this.laneLists.get(room.binding.agentId) ?? retained ?? workspace;
  }

  private setLiveCommands(runtime: Runtime, cwd: string, catalog: ChatCommandCatalog | undefined) {
    if (!catalog) return;
    runtime.catalog = this.savedCommands.record(cwd, catalog);
  }

  private discoverLiveCatalog(room: Room, runtime: Runtime, cwd: string) {
    if (!runtime.handle) return;
    const current = () => room.runtime === runtime && !runtime.closing;
    if (runtime.ultracodeAvailable === undefined) this.discoverLiveUltracode(room, runtime);
    const metadata = queryCatalogMetadata(runtime.handle);
    let modelsSettled = false;
    let commandsSettled = false;
    const cancel = runtime.cancelModelDiscovery = this.clock.after(CATALOG_DISCOVERY_MS, () => {
      if (!current()) return;
      if (!modelsSettled) {
        runtime.models = null;
        this.compatibility.catalog(runtime.compatibilityStart, "model", false);
      }
      if (!commandsSettled) {
        if (!runtime.commandUpdate) this.setLiveCommands(runtime, cwd, runtime.catalog);
        this.compatibility.catalog(runtime.compatibilityStart, "command", !!runtime.catalog);
      }
    });
    // A list that arrives after the deadline still wins over the "no list" the deadline set, and goes
    // out at once: no other event may follow to carry it.
    void metadata.models.then((models) => {
      if (!current() || (runtime.models !== undefined && (runtime.models !== null || !models))) return;
      this.compatibility.catalog(runtime.compatibilityStart, "model", !!models);
      this.store.write(() => {
        runtime.models = models ?? null;
        if (models) {
          this.reported = models;
          room.liveModels = { models, refreshes: this.catalogs.refreshes(room.cwd ?? "") };
          this.laneLists.delete(room.binding.agentId);
        }
        room.revision++;
      });
    }).finally(() => {
      modelsSettled = true;
      if (commandsSettled) cancel();
    });
    void metadata.commands.then((commands) => {
      if (!current()) return;
      if (!runtime.commandUpdate) this.setLiveCommands(runtime, cwd, providerCatalog(commands, "live") ?? runtime.catalog);
      this.compatibility.catalog(runtime.compatibilityStart, "command", !!runtime.catalog);
    }).finally(() => {
      commandsSettled = true;
      if (modelsSettled) cancel();
    });
  }

  private discoverLiveUltracode(room: Room, runtime: Runtime) {
    const read = runtime.ultracodeRead = readUltracode(runtime.handle!);
    void read.then(({ available, enabled }) => {
      if (runtime.ultracodeRead !== read) return;
      runtime.ultracodeRead = undefined;
      if (room.runtime === runtime && !runtime.closing) {
        runtime.ultracodeAvailable = available ?? null;
        runtime.ultracode = enabled ?? runtime.ultracode;
      }
    });
  }

  // The existing optional array is absent during discovery and empty after a failed lookup.
  private emptyModelChoices(room: Room, cwd: string) {
    if (room.binding.stopped || room.state === "error" || this.recoveryBlocked?.()) return NO_MODELS;
    if (room.runtime) return room.runtime.models === null ? NO_MODELS : undefined;
    const state = this.catalogs.modelDiscovery(cwd);
    if (state === "unavailable" || (state === "idle" && room.modelDiscoveryFailed)) return NO_MODELS;
  }

  configure(target: Configure): SendAttempt {
    const space = this.workspace(target);
    if (!space) return { receipt: reject("FORBIDDEN") };
    const room: Room | undefined = this.room(space.agent);
    const session = this.store.get("session", target.sessionId);
    if (this.closed || !session || !room || room.generation !== target.generation) {
      return { receipt: reject("NOT_FOUND") };
    }
    if (this.store.conversations.handoff(room.binding.agentId)) return { receipt: reject("SESSION_BUSY") };
    const catalog = this.availableModels(room, space.cwd);
    const settings = { ...session.chatSettings };
    if ("model" in target) {
      if (target.model !== "default" && target.model !== settings.model &&
          !catalog?.full.some(({ model }) => model.id === target.model)) return { receipt: reject("INVALID_COMMAND") };
      settings.model = target.model;
      const selected = selectedProviderModel(catalog, settings.model);
      if (settings.mode === "auto") settings.mode = chatPermissionMode(settings, selected);
      // The level stays when the new model takes it; otherwise the chat goes back to Claude Code's own. While the
      // model list is unknown the saved level stays: it is not sent until the list says the model takes it.
      if (settings.effort && catalog && !selected?.effortLevels?.includes(settings.effort)) delete settings.effort;
    } else if ("effort" in target) {
      if (target.effort === "default") delete settings.effort;
      else if (!selectedProviderModel(catalog, settings.model)?.effortLevels?.includes(target.effort)) {
        return { receipt: reject("INVALID_COMMAND") };
      } else settings.effort = target.effort;
    } else if ("ultracode" in target) {
      if (target.ultracode && !this.ultracodeAvailable(room, space.cwd)) return { receipt: reject("INVALID_COMMAND") };
      settings.ultracode = target.ultracode;
    } else {
      if (target.mode === "auto" && !selectedProviderModel(catalog, settings.model)?.supportsAutoMode) {
        return { receipt: reject("INVALID_COMMAND") };
      }
      if (this.waitingPlan(room)) {
        const earlier = this.store.planReturn(session.id)?.mode ?? "default";
        this.store.put({ entity: "session", value: session }, { mode: earlier, picked: target.mode === "plan" ? undefined : target.mode });
        return { receipt: { status: "applied" }, dispatch: () => { room.revision++; } };
      }
      settings.mode = target.mode;
    }
    // A wake can start while the provider acknowledges a change that began in an idle chat.
    if (settings.mode !== session.chatSettings?.mode && room.turn && !(room.turn.own && room.modeChange?.to === settings.mode)) {
      return { receipt: reject("SESSION_BUSY") };
    }
    if ("mode" in target && target.mode !== "bypass") room.accessReview = undefined;
    const before = session.chatSettings?.mode;
    this.store.put({ entity: "session", value: { ...session, chatSettings: settings } },
      settings.mode === "plan" && before !== "plan" ? { mode: before ?? "default" } : undefined);
    return { receipt: { status: "applied" }, dispatch: () => {
      if ("ultracode" in target && room.runtime) room.runtime.ultracodeRefusedFor = undefined;
      room.revision++;
    } };
  }

  private waitingPlan(room: Room) {
    return [...room.asks.values()].some((ask) => ask.kind === "approval" && ask.body.reviewable && ask.body.summary.kind === "plan") &&
      room.runtime?.permissionMode === "plan";
  }

  async closeForAccessChange(target: Configure, save: () => SendAttempt): Promise<SendAttempt> {
    const space = this.workspace(target);
    if (!space) return save();
    const room = this.rooms.get(space.agent.id);
    if (!room || room.generation !== target.generation) return save();
    if (room.modeChange) return { receipt: reject("SESSION_BUSY") };
    if ("mode" in target && this.waitingPlan(room)) return save();
    const runtime = room.runtime;
    if (!runtime) return save();
    const settings = this.store.get("session", target.sessionId)?.chatSettings;
    const catalog = this.availableModels(room, space.cwd);
    let mode: ChatSettings["mode"];
    if ("mode" in target) {
      if (target.mode === "auto" && !selectedProviderModel(catalog, settings?.model)?.supportsAutoMode) return save();
      mode = target.mode;
    } else if ("model" in target && settings?.mode === "auto") {
      if (target.model !== "default" && target.model !== settings.model &&
        !catalog?.full.some(({ model }) => model.id === target.model)) return save();
      if (!selectedProviderModel(catalog, target.model)?.supportsAutoMode) mode = "default";
    }
    if (!mode || (mode === settings?.mode && runtime.permissionMode === (mode === "bypass" ? runtime.fullAccessMode : mode))) return save();
    if (room.turn || this.store.conversations.handoff(room.binding.agentId) ||
        (mode === "bypass" && (busy(runtime) || this.pendingBackgroundWake(runtime)))) {
      return { receipt: reject("SESSION_BUSY") };
    }

    const previous = liveMode(runtime);
    const change: NonNullable<Room["modeChange"]> = { from: previous === undefined ? "default" : previous, to: mode };
    room.modeChange = change;
    runtime.timeout?.();
    let confirmed = false;
    let saved = false;
    try {
      let widening: SendAttempt | undefined;
      if (previous == null || MODE_ACCESS[mode] > MODE_ACCESS[previous]) {
        // The provider can start work as soon as it accepts a wider mode. Save the choice first.
        widening = save();
        if (widening.receipt.status !== "applied") return widening;
        saved = true;
      }
      if (mode === "bypass" && !runtime.bypassEnabled) {
        // Claude needs its bypass capability enabled at launch. The next turn starts the process with it.
        await this.release(room, runtime, true);
      } else {
        confirmed = await this.applyIdleMode(room, runtime, change, selectedProviderModel(catalog, settings?.model));
        if (!confirmed) {
          await this.releaseModeProcess(room, runtime);
          if (!room.runtime) {
            room.timeline.notice("Claude could not confirm the new mode, so its process was stopped. Send a message to continue.");
            room.revision++;
          }
        }
      }
      if (widening) return widening;
      if (room.runtime?.closing) return { receipt: reject("UNAVAILABLE") };
      const result = save();
      saved = result.receipt.status === "applied";
      return result;
    } finally {
      if (confirmed && !saved && room.runtime === runtime) await this.releaseModeProcess(room, runtime);
      room.modeChange = undefined;
      if (room.runtime === runtime && !runtime.closing) this.idle(room, runtime, false);
      this.advance(room);
    }
  }

  private async applyIdleMode(room: Room, runtime: Runtime, change: NonNullable<Room["modeChange"]>, model: ChatModel | undefined,
    current = () => true) {
    if (runtime.closing) return false;
    const deadline = Promise.withResolvers<undefined>();
    const cancel = this.clock.after(CONFIGURE_MS, () => deadline.resolve(undefined));
    try {
      const fullAccess = change.to === "bypass";
      let review: ChatView["accessReview"];
      if (fullAccess) {
        review = fullAccessReview(await Promise.race([runtime.handle!.getSettings?.(), deadline.promise]));
        if (room.runtime !== runtime || runtime.closing || (review && model && !model.supportsAutoMode)) return false;
      }
      const permission = change.to === "bypass" ? review ? "auto" : "bypassPermissions" : change.to;
      if (!current()) return false;
      if (permission === "bypassPermissions") change.awaitingBypass = true;
      const applied = await Promise.race([runtime.handle!.setPermissionMode(permission), deadline.promise]);
      if (applied?.mode !== permission || room.runtime !== runtime || runtime.closing) return false;
      runtime.permissionMode = permission;
      runtime.fullAccess = fullAccess;
      runtime.fullAccessMode = fullAccess ? review ? "auto" : "bypassPermissions" : undefined;
      if (room.turn?.own) room.turn.settings = { mode: liveMode(runtime) ?? undefined };
      if (review && room.accessReview !== review) room.timeline.notice(FULL_ACCESS_REVIEW_DESCRIPTION[review], room.turn?.id);
      room.accessReview = review;
      room.revision++;
      return true;
    } catch {
      return false;
    } finally {
      cancel();
    }
  }

  private async releaseModeProcess(room: Room, runtime: Runtime) {
    if (room.runtime !== runtime) return;
    if (room.turn?.own) this.finish(room, "failed", uncertain(), "lost");
    await this.release(room, runtime, true);
  }

  runningMode(agentId: string, atLaneStart = false): ChatSettings["mode"] | null {
    const mode = super.runningMode(agentId);
    const room = this.rooms.get(agentId);
    const runtime = room?.runtime;
    const pending = room?.modeChange;
    const effective = runtime && liveMode(runtime);
    if (effective === null || pending?.from === null || (runtime && effective === undefined && ownTurn(runtime))) return null;
    if (pending) {
      if (effective === "plan" || pending.from === "plan" || pending.to === "plan") return "plan";
      if (pending.to === "bypass") return effective && effective !== "bypass" ? effective : pending.from;
      if ((effective ?? pending.from) === "bypass") return pending.to;
    }
    const managedFullAccess = !pending && usesManagedFullAccess(room);
    if (effective && (atLaneStart || managedFullAccess)) {
      const agent = this.store.get("agent", agentId);
      const saved = (agent && this.store.get("session", agent.sessionId)?.chatSettings?.mode) ?? "default";
      const inherited = managedFullAccess ? "bypass" : effective;
      return MODE_ACCESS[saved] < MODE_ACCESS[inherited] ? saved : inherited;
    }
    if (!mode && runtime?.fullAccessMode === "auto") {
      const agent = this.store.get("agent", agentId);
      if (agent && this.store.get("session", agent.sessionId)?.chatSettings?.mode === "bypass") return "auto";
    }
    if (!runtime?.permissionMode || (!mode && !pending && !busy(runtime))) return mode;
    return effective;
  }

  canInheritFullAccess(agentId: string) {
    const room = this.rooms.get(agentId);
    if (room?.modeChange) return false;
    const runtime = room?.runtime;
    return !runtime || (!runtime.closing && runtime.fullAccess &&
      (runtime.permissionMode === "bypassPermissions" || usesManagedFullAccess(room)));
  }

  protected reserveFresh(room: Room, target: Send, cwd: string, turn: Turn, intent: string) {
    const { commandId } = turn;
    turn.preparingFresh = true;
    turn.freshAdmissionGeneration = room.generation;
    this.store.conversations.reserveFresh(room.binding.agentId, turn.id, commandId);
    const status = this.status("working", "lifecycle");
    this.putStatus(room.binding.agentId, status, turn.id);
    const receipt: Receipt = {
      status: "accepted", result: { ...targetIds(target), turnId: turn.id, entryId: commandId },
    };
    return { receipt, chatTitle: turn.title, dispatch: () => {
      room.turn = turn;
      room.status = status;
      room.revision++;
      void this.activateFresh(room, target, cwd, turn, intent).catch(() => {
        if (this.active(room, turn)) this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"));
      });
    } };
  }

  private async activateFresh(room: Room, target: Send, cwd: string, turn: Turn, intent: string) {
    const old = room.binding;
    const runtime = room.runtime;
    if (!await this.verifyWorkspace(cwd)) throw new Error("Workspace changed");
    const auth = await this.port.auth(cwd).catch(() => UNAVAILABLE_AUTH);
    if (!this.active(room, turn)) return;
    if (auth.state !== "signed_in") {
      return this.finish(room, "failed", reject(auth.state === "signed_out" ? "SIGN_IN_REQUIRED" : "UNAVAILABLE"));
    }
    if (!this.port.available() || this.recoveryBlocked?.()) throw new Error("Provider unavailable");
    const saved = await this.readSegment(old, cwd).catch((error: unknown) => {
      if (!(error instanceof MissingHistoryError)) throw error;
    });
    if (old.stopped && (!this.recoverable(old) || !saved?.hasSavedHistory)) throw new Error("Unverified stopped conversation");
    // Keep a prior divider even if its first send failed, and keep a delivered segment with pruned history.
    const archive = !!(saved?.hasSavedHistory || old.boundaryAt || old.delivered);
    if (!this.active(room, turn) || turn.interrupt) return;
    // Before the old CLI is released, so a refusal keeps it and the fresh-context choice; sendCold checks again
    // before the launch. The new CLI is cold, so no warm runtime is passed.
    const refusal = this.sendGate(room, cwd, turn);
    if (refusal) return this.refuseTurn(room, turn, refusal);
    if (runtime) {
      await this.release(room, runtime, true);
      if (room.runtime === runtime) throw new Error("Previous query did not close");
    }
    await this.sendCold(room, target, cwd, turn, false, () => {
      if (this.workspace(target)?.cwd !== cwd) throw new Error("Workspace changed");
      if (room.generation !== target.generation || room.binding !== old || room.asks.size || !this.port.available() ||
          this.recoveryBlocked?.()) throw new Error("Binding changed");
      const binding = this.store.write(() => this.store.conversations.rotateFresh(old, intent,
        crypto.randomUUID(), turn.id, turn.commandId, room.timeline.timestamp(), archive));
      if (!binding) throw new Error("Fresh reservation changed");
      delete turn.preparingFresh;
      turn.beforeSend = { ...binding, turnId: null, commandId: null, outcome: null };
      room.binding = binding;
      room.generation = crypto.randomUUID();
      room.history = { revision: crypto.randomUUID(), cursors: new Map() };
      this.setAuth(room, auth);
      room.context = undefined;
      room.usage = undefined;
      room.message = undefined;
      room.state = "ready";
      room.loading = Promise.resolve();
      if (archive) room.previous = { binding: old, timeline: saved?.hasSavedHistory ? saved : undefined };
      room.timeline = new Timeline(this.clock.now, undefined, cwd);
      room.timeline.user(turn.commandId, target.text, turn.id, turn.startedAt, true);
      room.revision++;
    });
  }

  private readSegment(binding: Binding, cwd: string) {
    return readHistory(this.port, binding, cwd, this.clock.now,
      (ids) => this.store.conversations.interrupted(binding.agentId, ids),
      (ids) => this.store.conversations.approvals(binding, ids), this.plainStop(binding));
  }

  private plainStop(binding: Binding) {
    const lane = !!this.store.lanes.link(binding.agentId);
    return (turnId: string) => lane || this.unexpectedEnd(binding.agentId, turnId) === "restart";
  }

  protected async load(room: Room, cwd: string) {
    const history = room.history;
    if (!this.port.available()) {
      room.state = "error";
      room.message ??= CLAUDE_UNAVAILABLE;
      room.revision++;
      return;
    }
    try {
      if (!await this.verifyWorkspace(cwd)) throw new Error("Workspace changed");
      const auth = this.port.auth(cwd).catch(() => UNAVAILABLE_AUTH);
      const timeline = await this.readSegment(room.binding, cwd).catch((error) => {
        // A saved question can render on its own. Its answer uses the usual delivery checks.
        if (!room.recoveredQuestions.size) throw error;
        return new Timeline(this.clock.now, undefined, cwd);
      });
      const previous = room.binding.ordinal > 0
        ? this.store.conversations.segment(room.binding.agentId, room.binding.ordinal - 1) : undefined;
      const archived = previous && await this.readArchive(previous, cwd);
      if (this.closed || room.history !== history) return;
      room.previous = previous && { binding: previous, timeline: archived };
      const pending = room.timeline.rows.find((entry) => entry.role === "user" && entry.streaming);
      if (pending) timeline.user(pending.id, pending.text, pending.turnId, pending.at, true);
      for (const { id, entryId, turnId, questions } of room.recoveredQuestions.values()) {
        if (entryId) timeline.ask(entryId, {
          requestId: id, state: "pending", items: questionItems({ questions: questions.map(({ text, header }) => ({ question: text, header })) }),
        }, turnId);
      }
      room.timeline = timeline;
      const account = await auth;
      if (this.closed || room.history !== history) return;
      this.setAuth(room, account);
      room.state = room.binding.stopped ? "error" : "ready";
      room.revision++;
    } catch {
      if (this.closed || room.history !== history) return;
      room.state = "error";
      room.revision++;
    }
  }

  protected async send(room: Room, target: Target & { text: string }, cwd: string, turn: Turn) {
    room.loading ??= this.load(room, cwd);
    await room.loading;
    if (!this.active(room, turn)) return;
    // A send built on the default before the list showed it missing goes on Claude Code's own settings.
    const sent = turn.settings;
    if (sent?.model === CLAUDE_CHAT_DEFAULT.model) {
      const settled = this.settledSettings(room, cwd, target.sessionId);
      if (settled?.model !== CLAUDE_CHAT_DEFAULT.model) {
        if (turn.effort === sent.effort) turn.effort = "default";
        turn.settings = { ...settled, ultracode: sent.ultracode };
      }
    }
    if (room.state === "error" || !this.workspace(target) || !await this.verifyWorkspace(cwd)) {
      return this.finish(room, "failed", reject("UNAVAILABLE"));
    }

    if (!this.active(room, turn)) return;
    const prior = room.runtime;
    const enableBypass = prior && !prior.bypassEnabled && turn.settings?.mode === "bypass";
    if (prior && this.pendingBackgroundWake(prior) && (enableBypass || this.restartFor(room, prior, cwd, turn))) {
      const queued = room.queue?.items.some((item) => item.turnId === turn.id);
      const detail = queued ? "Queue paused while a background reply may be starting. Resume when the chat is ready."
        : "Wait for the current reply to finish.";
      return this.finish(room, "failed", { ...reject("SESSION_BUSY"), detail });
    }
    if (enableBypass) {
      if (busy(prior)) return this.refuseTurn(room, turn, ACCESS_BUSY);
      room.checkAccess = true;
      await this.release(room, prior, true);
      if (!this.active(room, turn) || turn.interrupt) return;
      if (room.runtime) return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    const restart = room.runtime && this.restartFor(room, room.runtime, cwd, turn);
    if (restart) {
      const old = room.runtime!;
      await this.release(room, old, true, restart);
      if (!this.active(room, turn)) return;
      // The old CLI did not confirm its exit and still holds the chat: the restart failed, so stop here.
      if (room.runtime === old) return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    if (room.runtime) return this.sendWarm(room, room.runtime, turn, target.text, cwd);

    const auth = await this.port.auth(cwd).catch(() => UNAVAILABLE_AUTH);
    this.setAuth(room, auth);
    room.revision++;
    if (!this.active(room, turn)) return;
    if (auth.state === "signed_out") return this.finish(room, "failed", reject("SIGN_IN_REQUIRED"));
    let resume: boolean;
    // Idle eviction and process failures can happen after the initial history read.
    try {
      resume = !!await locateHistory(this.port, room.binding, cwd);
    } catch (error) {
      if (!this.active(room, turn)) return;
      if (error instanceof MissingHistoryError) this.dropRecovered(room, turn);
      if (!room.recoveredQuestions.size) room.state = "error";
      return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    if (turn.resumeOnly && !resume) {
      this.dropRecovered(room, turn);
      return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    await this.sendCold(room, target, cwd, turn, resume);
  }

  private async sendCold(room: Room, target: Target & { text: string }, cwd: string, turn: Turn, resume: boolean,
    prepareFresh?: () => void) {
    for (let attempt = 0; ; attempt++) {
      if (!this.active(room, turn)) return;
      const startFresh = attempt === 0 ? prepareFresh : undefined;
      if (!startFresh && (!this.workspace(target) || !await this.verifyWorkspace(cwd))) {
        if (this.active(room, turn)) this.finish(room, "failed", { ...reject("FORBIDDEN"), detail: "The workspace is unavailable." });
        return;
      }
      let recheckEffort = false;
      const resumeCatalogs = startFresh && this.catalogs.pause();
      try {
        while (true) {
          const foundSpace = await this.makeSpace(room, turn);
          if (!this.active(room, turn) || (startFresh && turn.interrupt)) return;
          if (this.hasSpace()) {
            if (startFresh) {
              if (!await this.verifyWorkspace(cwd)) throw new Error("Workspace changed");
              if (!this.active(room, turn) || turn.interrupt) return;
              if (!this.hasSpace()) continue;
            }
            // From here to the launch below nothing awaits, so the list checked is the one the launch meets.
            const refusal = this.sendGate(room, cwd, turn);
            if (refusal) return this.refuseTurn(room, turn, refusal);
            // A send admitted without a list keeps the default pair it showed when sent.
            recheckEffort = turn.effort !== "default" && !!this.availableModels(room, cwd);
            startFresh?.();
            break;
          }
          // Another Send can claim the slot while this turn waits for a shared close.
          if (!foundSpace) return this.finish(room, "failed", this.processCapacity(room));
        }
      } finally {
        // Keep discovery paused through the fresh workspace check and the synchronous open below.
        if (resumeCatalogs) setImmediate(resumeCatalogs);
      }
      if (attempt === 2) {
        // A metadata-only file can reserve the old ID without holding a resumable conversation.
        // Preserve the file and switch the chat's ID only while there is no proven delivery.
        const nativeId = crypto.randomUUID();
        if (!this.store.write(() => this.store.conversations.replaceEmptyNativeId(room.binding, nativeId))) {
          return this.finish(room, "failed", uncertain());
        }
        room.binding.nativeId = nativeId;
      }

      const id = room.binding.nativeId;
      let runtime: Runtime;
      try {
        runtime = this.open(room, cwd, resume, turn.settings, turn.effort);
      } catch (error) {
        if (turn.settings?.mode !== "bypass") throw error;
        return this.refuseTurn(room, turn, ACCESS_REFUSED);
      }
      turn.submitted = false;
      if (runtime.fullAccess || room.checkAccess) {
        if (!await this.confirmAccess(room, runtime, turn, cwd)) return;
        room.checkAccess = false;
      }
      const effort = turn.effort === "default" ? undefined : turn.effort;
      const ultracode = turn.settings?.ultracode || (runtime.ultracodeRequested || runtime.ultracode !== false ? false : undefined);
      const setupFailure = effort === undefined && ultracode === undefined ? undefined
        : await this.confirmInitialFlags(room, runtime, turn, effort, ultracode);
      if (!this.active(room, turn) || turn.interrupt) return;
      const failure = runtime.closing ? undefined : setupFailure;
      if (!runtime.closing) {
        const refusal = failure?.notice ?? (recheckEffort ? this.sendGate(room, cwd, turn) : undefined);
        if (refusal) {
          // A rejected SDK request can precede process exit. Closing drains the final startup diagnostics.
          void this.release(room, runtime, true);
          if (!failure?.checkExit) return this.refuseTurn(room, turn, refusal);
        } else {
          // A notice added for a CLI that then refused the prompt was never heard: add it again on this attempt.
          turn.roleTold = turn.roleBase = undefined;
          this.push(room, runtime, turn, target.text);
        }
      }
      if (!failure && !await runtime.startup.exited.promise) return;
      await runtime.closing;
      if (!this.active(room, turn) || turn.interrupt) return;

      const { stderr, missing } = runtime.startup;
      const diagnostic = resume ? missingConversation(id) : `Error: Session ID ${id} is already in use.`;
      const refused = (resume && missing) || stderr.split(/\r?\n/u).includes(diagnostic);
      if (failure && !refused) return this.refuseTurn(room, turn, failure.notice);
      // A failed resume must preserve the conversation after a confirmed delivery.
      // For an undelivered chat, rotate only after NEW was refused, then RESUME reported no conversation.
      if (room.runtime === runtime || !refused || (resume && (room.binding.delivered || turn.resumeOnly)) ||
          attempt === 2 || (attempt === 1 && !resume)) {
        if (!room.runtime) this.rotateGeneration(room);
        const fallback = turn.submitted ? uncertain() : reject("UNAVAILABLE");
        return this.finish(room, "failed", runtime.startup.processExited ? { ...fallback, detail: STARTUP_EXIT } : fallback, "lost");
      }
      turn.submitted = false;
      resume = !resume;
    }
  }

  private async confirmInitialFlags(room: Room, runtime: Runtime, turn: Turn, effort?: EffortLevel, ultracode?: boolean) {
    let notice = STARTUP_FAILED;
    const unavailable = Promise.withResolvers<{ notice: string; checkExit?: true } | undefined>();
    const timedOut = () => unavailable.resolve({ notice });
    const stop = () => unavailable.resolve(undefined);
    let cancel = this.clock.after(STARTUP_MS, timedOut);
    const { signal } = runtime.abort;
    signal.addEventListener("abort", stop, { once: true });
    void runtime.startup.exited.promise.then((exited) => { if (exited) stop(); });
    const configure = async () => {
      // The SDK snapshots supportedModels() in its initialize response. Let Claude build that list
      // from its own settings before applying our ceiling. The SDK reuses the response for discovery.
      await runtime.handle!.initializationResult?.();
      if (!this.active(room, turn) || turn.interrupt || runtime.closing) return undefined;
      notice = SETTINGS_REFUSED;
      cancel();
      cancel = this.clock.after(CONFIGURE_MS, timedOut);
      await this.applyFlags(room, runtime, turn, effort, ultracode);
      return undefined;
    };
    try {
      return await Promise.race([configure(), unavailable.promise]);
    } catch {
      return { notice, checkExit: true as const };
    } finally {
      cancel();
      signal.removeEventListener("abort", stop);
    }
  }

  private async confirmAccess(room: Room, runtime: Runtime, turn: Turn, cwd: string) {
    const deadline = Promise.withResolvers<never>();
    const cancel = this.clock.after(STARTUP_MS, () => deadline.reject(new Error("Permission mode timed out")));
    const selected = selectedProviderModel(this.availableModels(room, cwd), turn.settings?.model);
    let review: ChatView["accessReview"];
    const fullAccess = turn.settings?.mode === "bypass";
    const configure = async () => {
      if (fullAccess) {
        runtime.ultracodeRead = undefined;
        runtime.ultracodeAvailable ??= null;
        const settings = await runtime.handle!.getSettings?.();
        review = fullAccessReview(settings);
        if (!this.active(room, turn) || turn.interrupt || runtime.closing) throw new Error("Claude is closing");
        const { available, enabled } = appliedUltracode(settings);
        runtime.ultracodeAvailable = available ?? null;
        runtime.ultracode = enabled ?? runtime.ultracode;
        if (review && selected && !selected.supportsAutoMode) throw new Error("Auto is unavailable for this model");
      }
      const mode = fullAccess ? review ? "auto" : "bypassPermissions" : sdkPermissionMode(chatPermissionMode(turn.settings, selected));
      if ((await runtime.handle!.setPermissionMode(mode))?.mode !== mode) throw new Error("Claude refused the permission mode");
      return mode;
    };
    try {
      const mode = await Promise.race([configure(), deadline.promise]);
      if (!this.active(room, turn) || turn.interrupt) return false;
      if (room.runtime !== runtime || runtime.closing) throw new Error("Claude refused the permission mode");
      runtime.permissionMode = mode;
      runtime.fullAccess = fullAccess;
      runtime.fullAccessMode = fullAccess ? review ? "auto" : "bypassPermissions" : undefined;
      if (review && room.accessReview !== review) {
        room.timeline.notice(FULL_ACCESS_REVIEW_DESCRIPTION[review], turn.id);
        room.revision++;
      }
      room.accessReview = review;
      return true;
    } catch {
      if (this.active(room, turn) && !turn.interrupt) {
        this.refuseTurn(room, turn, review ? AUTO_REFUSED : fullAccess ? ACCESS_REFUSED : MODE_REFUSED);
        void this.release(room, runtime, true);
      }
      return false;
    } finally {
      cancel();
    }
  }

  private push(room: Room, runtime: Runtime, turn: Turn, text: string) {
    room.timeline.approvalTurn = turn.approvals || runtime.fullAccess ? turn.id : undefined;
    if (runtime.initialized) {
      this.watchTurn(room, runtime);
      // The 15 s from the push relies on the CLI sending command_lifecycle started (or queued) as
      // soon as it reads the prompt, before its prompt hooks run; claude 2.1.334 does. A CLI that
      // has not sent any is silent until its hooks finish, so the deadline starts at the init it
      // emits for each turn after them, and a provider that stays silent is ended by the turn idle limit.
      // Minimum CLI: claude 2.1.334, the version checked to send both lifecycle frames and a per-turn
      // init. An older CLI that sends neither has only the ten-minute turn idle limit for a warm prompt it drops.
      if (runtime.lifecycle) this.watchDelivery(room, runtime, turn);
    } else {
      runtime.timeout = this.clock.after(STARTUP_MS, () =>
        this.lost(room, runtime, false, "The chat process did not become ready in time."));
    }
    runtime.input.push({
      type: "user", uuid: turn.commandId as SDKUserMessage["uuid"], session_id: room.binding.nativeId,
      message: { role: "user", content: text }, parent_tool_use_id: null,
    }, () => {
      if (turn.deliver) {
        if (!this.active(room, turn) || turn.interrupt) return false;
        if (!turn.deliver()) {
          this.finish(room, "failed", reject("STALE_REQUEST"));
          if (runtime.initialized) {
            this.idle(room, runtime, false);
            this.advance(room);
          } else void this.release(room, runtime, true).then(() => this.advance(room));
          return false;
        }
      }
      turn.submitted = true;
      turn.promptText = text;
      runtime.lastUsed = this.clock.now();
      if (isModelCommand(text)) {
        runtime.modelNeedsApply = true;
        if (runtime.ultracode !== false) runtime.ultracode = "unconfirmed";
        runtime.ultracodeAvailable = undefined;
        runtime.ultracodeRead = undefined;
        runtime.ultracodeRefusedFor = undefined;
        runtime.window = runtime.windowModel = undefined;
        runtime.answeredModel = undefined;
      }
    });
  }

  private async sendWarm(room: Room, runtime: Runtime, turn: Turn, text: string, cwd: string): Promise<void> {
    if (runtime.wake) {
      await (runtime.wake.ended ??= Promise.withResolvers<void>()).promise;
      if (!this.active(room, turn) || turn.interrupt || runtime.closing) return;
      return this.sendWarm(room, runtime, turn, text, cwd);
    }
    runtime.timeout?.();
    // Checked before the setters, so a refused level is never applied, and again just before the push, since the
    // model list can change while a setter is pending.
    const before = this.sendGate(room, cwd, turn, runtime);
    if (before) {
      this.refuseTurn(room, turn, before);
      if (room.runtime === runtime && !runtime.closing) this.idle(room, runtime, false);
      return;
    }
    if (turn.settings?.mode === "bypass" && !runtime.fullAccess && !await this.confirmAccess(room, runtime, turn, cwd)) return;
    try {
      await this.applySettings(room, runtime, turn, cwd);
    } catch {
      if (!this.active(room, turn) || turn.interrupt) return;
      if (runtime.fullAccessMode === "auto") this.refuseTurn(room, turn, AUTO_REFUSED);
      else {
        room.timeline.notice(SETTINGS_REFUSED, turn.id);
        this.finish(room, "failed", reject("UNAVAILABLE"));
      }
      if (room.runtime === runtime && !runtime.closing) this.idle(room, runtime, false);
      return;
    }
    if (!this.active(room, turn) || turn.interrupt) return;
    if (room.runtime !== runtime || runtime.closing) return this.finish(room, "failed", reject("UNAVAILABLE"));
    if (runtime.wake) return this.sendWarm(room, runtime, turn, text, cwd);
    const after = this.sendGate(room, cwd, turn, runtime);
    if (after) {
      this.refuseTurn(room, turn, after);
      this.idle(room, runtime, false);
      return;
    }
    room.checkAccess = false;
    runtime.fullAccess = turn.settings?.mode === "bypass";
    if (!runtime.fullAccess) runtime.fullAccessMode = undefined;
    this.push(room, runtime, turn, text);
  }

  private async applyFlags(room: Room, runtime: Runtime, turn: Turn, effort?: EffortLevel, ultracode?: boolean) {
    if (effort !== undefined && !is(ClaudeEffortLevelSchema, effort)) throw new Error(SETTINGS_REFUSED);
    const handle = runtime.handle!;
    // The level is also a ceiling, so a skill's own effort cannot raise it. A refusal leaves both unchanged.
    const apply = async (level: ClaudeEffortLevel | undefined, value?: boolean) => {
      if (level !== undefined || value !== undefined) {
        await handle.applyFlagSettings({
          ...(level !== undefined && { effortLevel: level, maxEffortLevel: level }),
          ...(value !== undefined && { ultracode: value }),
        });
      }
      if (value === false) runtime.ultracodeRequested = false;
      if (level !== undefined) {
        runtime.effort = level;
        runtime.effortNeedsApply = false;
      }
    };
    if (ultracode === undefined) return apply(effort);
    runtime.ultracodeRead = undefined;
    runtime.ultracodeAvailable ??= null;
    const current = () => this.active(room, turn) && !turn.interrupt && !runtime.closing;
    let enabling = ultracode;
    const wasRequested = runtime.ultracodeRequested;
    const wasOff = !wasRequested && runtime.ultracode === false;
    if (ultracode) runtime.ultracodeRequested = true;
    try {
      await apply(effort, ultracode);
    } catch (error) {
      if (!ultracode) throw error;
      runtime.ultracodeRequested = wasRequested;
      if (!current()) throw error;
      // A rejected overlay is atomic. Try the ceiling again, switching off if this CLI could still be on.
      enabling = false;
      await apply(effort, wasOff ? undefined : false);
    }
    if (enabling) runtime.ultracode = "unconfirmed";
    if (!current()) return;
    let applied = enabling || !wasOff ? await readUltracode(handle, this.clock) : undefined;
    if (!current()) return;
    if (enabling && applied?.enabled === undefined) {
      // Without usable readback, an accepted enable must be followed by an acknowledged disable.
      await apply(undefined, false);
      applied = await readUltracode(handle, this.clock);
      enabling = false;
    }
    if (!current()) return;
    runtime.ultracode = applied?.enabled === true;
    if (!enabling && runtime.ultracode) throw new Error(SETTINGS_REFUSED);
    runtime.ultracodeAvailable = applied?.available ?? runtime.ultracodeAvailable;
    const refused = ultracode && !runtime.ultracode ? sdkModel(turn.settings) ?? "default" : undefined;
    if (refused !== undefined && refused !== runtime.ultracodeRefusedFor) room.timeline.notice(ULTRACODE_REFUSED, turn.id);
    runtime.ultracodeRefusedFor = refused;
    room.revision++;
  }

  private async applySettings(room: Room, runtime: Runtime, turn: Turn, cwd: string) {
    const model = sdkModel(turn.settings);
    const selected = selectedProviderModel(this.availableModels(room, cwd), turn.settings?.model);
    const fullAccess = turn.settings?.mode === "bypass";
    if (fullAccess && runtime.fullAccessMode === "auto" && selected && !selected.supportsAutoMode) throw new Error("Auto is unavailable for this model");
    const permissionMode = fullAccess ? runtime.permissionMode === "plan" ? "plan" : runtime.fullAccessMode!
      : sdkPermissionMode(chatPermissionMode(turn.settings, selected));
    const updateModel = runtime.model !== model || (!!turn.settings?.model && runtime.modelNeedsApply);
    const updateMode = updateModel || runtime.permissionMode !== permissionMode || permissionMode === "plan";
    // A level goes through the CLI's session flag layer, never a settings file. It is sent again after a model
    // change in case the CLI resets it. Default is never sent live: null would mean the model's default, not
    // Claude Code's own setting, so going back to Default restarts the CLI instead (restartFor). The level is
    // the one the prompt was sent with, never worked out again from a catalog.
    const effort = turn.effort === "default" ? undefined : turn.effort;
    const updateEffort = effort !== undefined && (updateModel || runtime.effortNeedsApply || runtime.effort !== effort);
    const ultracode = turn.settings?.ultracode === true;
    const alreadyRefused = ultracode && runtime.ultracode === false && runtime.ultracodeRefusedFor === (model ?? "default");
    const updateUltracode = ultracode
      ? updateModel || (!alreadyRefused && (updateEffort || runtime.ultracode !== true))
      : runtime.ultracodeRequested || runtime.ultracode !== false;
    if (!updateMode && !updateEffort && !updateUltracode) return;
    // Back to Claude Code's own model always restarts (restartFor); setModel with none would run another model.
    if (updateModel && model === undefined && runtime.model !== undefined) throw new Error("Claude Code's own model needs a restart");
    const deadline = Promise.withResolvers<void>();
    const cancel = this.clock.after(CONFIGURE_MS, () => {
      if (!runtime.closing) void this.release(room, runtime, true);
      deadline.reject(new Error("Claude chat settings timed out"));
    });
    const apply = async () => {
      if (updateModel) {
        runtime.modelNeedsApply = true;
        runtime.effortNeedsApply = true;
        if (runtime.ultracode !== false) runtime.ultracode = "unconfirmed";
        runtime.permissionMode = undefined;
        runtime.ultracodeAvailable = undefined;
        runtime.ultracodeRead = undefined;
        await runtime.handle!.setModel(model);
        if (runtime.model !== model) runtime.window = runtime.windowModel = undefined;
        runtime.model = model;
        runtime.modelNeedsApply = false;
      }
      if (!this.active(room, turn) || turn.interrupt || runtime.closing || runtime.wake) return;
      if (updateEffort || updateUltracode) {
        await this.applyFlags(room, runtime, turn, updateEffort ? effort : undefined, updateUltracode ? ultracode : undefined);
        if (!this.active(room, turn) || turn.interrupt || runtime.closing || runtime.wake) return;
      }
      if (updateModel && !updateUltracode) this.discoverLiveUltracode(room, runtime);
      if (!updateMode) return;
      runtime.permissionMode = undefined;
      const effective = await runtime.handle!.setPermissionMode(permissionMode);
      runtime.permissionMode = effective?.mode;
      if (runtime.permissionMode !== permissionMode) throw new Error("Claude refused the chat permission mode");
    };
    try {
      await Promise.race([apply(), deadline.promise]);
    } finally {
      cancel();
    }
  }

  private open(room: Room, cwd: string, resume: boolean, settings: ChatSettings | undefined, sent: SentEffort) {
    const model = sdkModel(settings);
    // A resumed session runs the model it last ran, so Claude Code's own setting is passed by name, as the
    // folder's fresh CLI reported it. A fresh session needs none: Claude Code applies its setting itself.
    const cliModel = model ?? (resume ? this.settingsModel(cwd) : undefined);
    const selected = selectedProviderModel(this.availableModels(room, cwd), settings?.model);
    const fullAccess = settings?.mode === "bypass";
    const agent = this.store.get("agent", room.binding.agentId);
    const bypassEnabled = fullAccess || (settings?.mode === "plan" && !!agent && this.store.planReturn(agent.sessionId)?.mode === "bypass");
    const permissionMode = fullAccess ? "default" : sdkPermissionMode(chatPermissionMode(settings, selected));
    // Exactly the level the prompt was sent with; Default starts with no flag (Claude Code's own setting).
    const effort = sent === "default" ? undefined : sent;
    if (effort !== undefined && !is(ClaudeEffortLevelSchema, effort)) throw new Error(SETTINGS_REFUSED);
    const runtime: Runtime = {
      input: new PromptInput(), abort: new AbortController(), initialized: false, lastUsed: this.clock.now(),
      helpers: new HelperActivity(this.clock, this.capacityFreed, room.helperRows ??= new Map(), room.binding.nativeId),
      backgroundLevel: new Set(), backgroundOpen: new Map(), account: room.account ?? "",
      model, permissionMode: fullAccess ? undefined : permissionMode, fullAccess, bypassEnabled, ultracode: false,
      ultracodeRequested: false,
      startup: { exited: Promise.withResolvers<boolean>(), stderr: "", missing: false },
    };
    const id = room.binding.nativeId;
    const compactWindow = fullAccess ? undefined : this.compactWindow(room, cwd, model);
    runtime.compactWindow = compactWindow;
    room.runtime = runtime;
    try {
      runtime.handle = this.port.query({
        prompt: runtime.input,
        owner: { agentId: room.binding.agentId, generation: room.generation },
        exited: () => {
          if (!runtime.initialized) runtime.startup.processExited = true;
          if (room.runtime === runtime && !runtime.closing) this.lost(room, runtime, true);
        },
        options: {
          cwd, abortController: runtime.abort,
          ...(resume ? { resume: id } : { sessionId: id }),
          includePartialMessages: true, extraArgs: { "replay-user-messages": null },
          stderr: (data) => {
            if (!runtime.initialized) {
              runtime.startup.stderr = (runtime.startup.stderr + data).slice(-STARTUP_STDERR_CHARS);
            }
          },
          // A session-only level (--effort): it takes every level, max included, which the settings key
          // does not, and writes no settings file. None leaves Claude Code's own setting.
          ...(effort === undefined ? {} : { effort }),
          ...(cliModel === undefined ? {} : { model: cliModel }), permissionMode, settingSources: [...CLAUDE_SETTING_SOURCES],
          ...(bypassEnabled && { allowDangerouslySkipPermissions: true }),
          // Only the flag layer of this CLI: no settings file changes. A running CLI keeps its window.
          systemPrompt: { type: "preset", preset: "claude_code", append: LANEHOUSE_CONTRACT },
          settings: { ultracode: false, ...(compactWindow !== undefined && { autoCompactWindow: compactWindow }) },
          hooks: {
            UserPromptSubmit: [{ hooks: [this.promptHook(room, runtime)] }],
            SessionStart: [{ matcher: "compact", hooks: [this.compactHook(room, runtime)] }],
          },
          canUseTool: async (tool, input, options) => {
            if (tool === QUESTION_TOOL) return this.ask(room, runtime, input, options);
            return this.approve(room, runtime, tool, input, options);
          },
        },
      });
    } catch (error) {
      void this.release(room, runtime);
      throw error;
    }
    void this.consume(room, runtime, cwd);
    return runtime;
  }

  private async consume(room: Room, runtime: Runtime, cwd: string) {
    try {
      for await (const value of runtime.handle!) {
        if (this.closed || room.runtime !== runtime || runtime.closing) return;
        const frame = record(value);
        if (!knownClaudeMessage(frame)) {
          if (runtime.initialized && frame.session_id === room.binding.nativeId) this.watchTurn(room, runtime);
          continue;
        }
        if (frame.session_id === room.binding.nativeId && frame.type === "system" && (frame.subtype === "init" || frame.subtype === "status") &&
            !runtime.fullAccess && !room.modeChange?.awaitingBypass && frame.permissionMode === "bypassPermissions") {
          const turn = room.turn;
          if (turn?.submitted) {
            room.timeline.notice("Claude reported Full access while a different mode was selected and was stopped.", turn.id);
            this.finish(room, "failed", uncertain(), "lost");
          } else if (turn) this.refuseTurn(room, turn, MODE_REFUSED, "lost");
          else room.timeline.notice(MODE_REFUSED);
          void this.release(room, runtime, true);
          return;
        }
        if (frame.type === "conversation_reset") {
          this.stopBinding(room, runtime, "conversation_reset", cwd);
          return;
        }
        if (frame.session_id === room.binding.nativeId) {
          trackActivity(runtime, frame, this.clock.monotonicNow());
          if (frame.type === "system" && typeof frame.subtype === "string" &&
              (frame.subtype.startsWith("task_") || frame.subtype === "background_tasks_changed")) {
            const prior = runtime.helpers.summary;
            const hadDetails = !!room.helperRows?.size;
            const lastHelperEnd = runtime.helpers.lastHelperEnd;
            for (const result of runtime.helpers.update(frame, this.clock.now()) ?? []) {
              if (!result) continue;
              if (room.timeline.helperNotice(result.id, result.text, room.turn?.id)) room.revision++;
              room.timeline.wakeAlias(result.runId, result.id);
              if (result.restore) {
                const { restore } = result;
                const timeline = room.timeline;
                void readHelperReport(this.port, room.binding, cwd, result.id).then((report) => {
                  if (report && !this.closed && room.timeline === timeline && timeline.rows.some(({ id }) => id === result.id) &&
                      timeline.helperNotice(result.id, restore(report))) room.revision++;
                }).catch(() => {});
              }
            }
            const active = runtime.helpers.summary;
            if (!hadDetails && room.helperRows?.size) room.revision++;
            if (active?.helpers !== prior?.helpers || active?.commands !== prior?.commands ||
                runtime.helpers.lastHelperEnd !== lastHelperEnd) this.capacityFreed?.();
          }
        }
        if (frame.type === "system" && frame.subtype === "commands_changed") {
          if (frame.session_id === room.binding.nativeId) {
            const update = providerCatalog(frame.commands, "live");
            if (update) {
              runtime.commandUpdate = update;
              if (runtime.initialized) {
                this.setLiveCommands(runtime, cwd, update);
                this.compatibility.catalog(runtime.compatibilityStart, "command", true);
              }
            }
          }
          continue;
        }
        if (frame.type === "system" && frame.subtype === "init") {
          if (frame.session_id !== room.binding.nativeId) {
            this.stopBinding(room, runtime, "session_changed", cwd);
            return;
          }
          // Init needs to settle before a provider exit can classify the turn as a startup refusal.
          if (!isWorkspaceCwd(cwd, frame.cwd)) {
            this.stopBinding(room, runtime, "workspace_changed", cwd);
            return;
          }
          if (typeof frame.permissionMode === "string") this.recordPermissionMode(room, runtime, frame.permissionMode);
          if (runtime.initialized && !room.turn?.preparingFresh && !room.turn?.interrupt && !frame.parent_tool_use_id &&
              !frame.parent_agent_id && (!room.turn || (!room.turn.confirmed && runtime.lifecycle &&
                (runtime.wakeTasks?.size || runtime.cliState === "running")))) {
            this.beginWake(room, runtime);
          }
          if (!runtime.initialized) {
            runtime.compatibilityStart = this.compatibility.start(frame.claude_code_version);
            for (const field of runtime.compatibilityBeforeInit ?? []) this.compatibility.unknownField(runtime.compatibilityStart, field);
            runtime.compatibilityBeforeInit = undefined;
            runtime.catalog = runtime.commandUpdate ?? providerCatalog(frame.slash_commands, "live");
            if (runtime.commandUpdate) runtime.catalog = this.savedCommands.record(cwd, runtime.commandUpdate);
            this.discoverLiveCatalog(room, runtime, cwd);
          }
          runtime.initialized = true;
          runtime.startup.exited.resolve(false);
          runtime.startup.stderr = "";
          runtime.startup.missing = false;
          runtime.unanswered = Array.isArray(frame.capabilities) && frame.capabilities.includes("ask_user_question_unanswered_v1");
          room.configuredModel = label(frame.model);
          room.revision++;
          this.watchTurn(room, runtime);
          if (room.turn) this.watchDelivery(room, runtime, room.turn);
          this.account(room, runtime);
          continue;
        }
        if (!runtime.initialized) {
          // The CLI starts a prompt before its prompt hooks run and before init; that is enough
          // evidence that it has the prompt, so only the turn idle limit applies from here.
          const turn = room.turn;
          if (frame.session_id === room.binding.nativeId && frame.type === "result" &&
              frame.subtype === "error_during_execution" && frame.is_error === true &&
              Array.isArray(frame.errors) && frame.errors.includes(missingConversation(room.binding.nativeId))) {
            runtime.startup.missing = true;
          }
          const state = turn?.submitted && frame.session_id === room.binding.nativeId
            ? lifecycle(frame, turn.commandId) : undefined;
          if (state === "started") this.watchTurn(room, runtime);
          if (state) this.promptState(room, runtime, turn!, state);
          continue;
        }
        if (typeof frame.session_id !== "string") continue;
        if (frame.session_id !== room.binding.nativeId) {
          this.stopBinding(room, runtime, "session_changed", cwd);
          return;
        }
        if (frame.type === "system" && frame.subtype === "status" && typeof frame.permissionMode === "string" &&
            !frame.parent_tool_use_id && !frame.parent_agent_id) {
          this.recordPermissionMode(room, runtime, frame.permissionMode);
        }
        if (this.observeWait(room, frame)) {
          this.watchTurn(room, runtime);
          continue;
        }
        this.roleCompactHeard(room, runtime, frame);
        this.frame(room, runtime, frame);
      }
    } catch {
      // Do not surface provider diagnostics containing paths, credentials or prompt text.
    }
    if (!this.closed && room.runtime === runtime && !runtime.closing) this.lost(room, runtime, true);
  }

  private observeWait(room: Room, frame: Record<string, unknown>) {
    if (frame.type === "rate_limit_event") {
      if (frame.parent_tool_use_id || frame.parent_agent_id) return true;
      const limit = claudeUsageLimit(frame.rate_limit_info);
      if (limit !== undefined) {
        this.setUsageLimit(room, limit ?? undefined);
        room.revision++;
      }
      return true;
    }
    if (frame.type === "system" && frame.subtype === "compact_boundary") {
      if (frame.parent_tool_use_id || frame.parent_agent_id || room.turn?.preparingFresh) return true;
      const { pre_tokens, post_tokens } = record(frame.compact_metadata);
      const older = room.timeline.rows.some(({ role, streaming }) => !streaming && (role === "user" || role === "assistant"));
      room.timeline.compact(frame.uuid, compactionCounts(pre_tokens, post_tokens), room.turn?.id, providerTimestamp(frame.timestamp), older);
      room.revision++;
      return true;
    }
    return false;
  }

  private recordPermissionMode(room: Room, runtime: Runtime, permission: string) {
    if (runtime.permissionMode === permission) return;
    runtime.permissionMode = permission;
    if (permission === "plan" && this.waitingPlan(room)) {
      try {
        this.store.write(() => this.saveNativePlan(room));
        room.revision++;
      } catch {
        room.timeline.notice("The earlier mode could not be saved.", room.turn?.id);
      }
    }
    const mode = liveMode(runtime);
    if (mode === null) room.timeline.notice("Claude reported a permission mode the app cannot display or pass on to lanes.", room.turn?.id);
    if (room.turn?.own) room.turn.settings = { mode: mode ?? undefined };
  }

  private saveNativePlan(room: Room) {
    const agent = this.store.get("agent", room.binding.agentId);
    const session = agent && this.store.get("session", agent.sessionId);
    if (session && session.chatSettings?.mode !== "plan") {
      this.store.put({ entity: "session", value: { ...session, chatSettings: { ...session.chatSettings, mode: "plan" } } },
        { mode: session.chatSettings?.mode ?? "default" });
    }
  }

  private ask(room: Room, runtime: Runtime, input: Record<string, unknown>, { signal, toolUseID }: Callback) {
    const turn = this.liveCallback(room, runtime, signal);
    if (turn && room.asks.size + room.recoveredQuestions.size < MAX_ASKS) {
      const identity = this.requestIdentity(turn, toolUseID, room);
      const empty = { ...identity, state: "pending" as const, questions: [], truncated: false };
      const remaining = PENDING_REQUEST_BYTES - jsonSize(publicRequests(room, empty)) + 2;
      const held = heldQuestions(input, remaining);
      if (held) {
        const answer = Promise.withResolvers<PermissionResult>();
        const ask: Ask = { ...identity, kind: "question", input, held, runtime, resolve: answer.resolve, unbind: () => {} };
        if (this.hold(room, ask, turn, signal) === "held") return answer.promise;
      }
    }
    return this.denyCallback(room, turn?.id, QUESTION_DENIAL);
  }

  private approve(room: Room, runtime: Runtime, tool: string, input: Record<string, unknown>, options: Callback) {
    const { signal, toolUseID } = options;
    const turn = this.liveCallback(room, runtime, signal);
    const deny = (message: string) => {
      if (turn && typeof toolUseID === "string" && /^[a-zA-Z0-9_-]{1,159}$/u.test(toolUseID) && !approvalSubagent(options.agentID)) {
        room.timeline.refuseTool("tool:" + toolUseID, message, turn.id, approvalToolName(tool));
      }
      return this.denyCallback(room, turn?.id, message);
    };
    // A warm init can precede actual wake work. A subagent callback in that gap still belongs to the ended turn.
    const endedTurn = runtime.wake && !runtime.wake.notice && (turn?.own || !turn?.delivered) ? runtime.wake.previous.turnId
      : !room.turn ? room.binding.turnId : undefined;
    if (endedTurn && !this.closed && room.runtime === runtime &&
        !runtime.closing && !signal.aborted && approvalSubagent(options.agentID)) {
      return this.denyCallback(room, endedTurn, SUBAGENT_ENDED);
    }
    if (!turn) return { behavior: "deny", message: APPROVAL_REFUSAL.turn } as const;
    if ((!turn.submitted && !turn.waking) || room.binding.stopped || this.recoveryBlocked?.() ||
        this.store.conversations.handoff(room.binding.agentId)) {
      return deny(APPROVAL_REFUSAL.turn);
    }
    if (typeof toolUseID !== "string" || !/^[a-zA-Z0-9_-]{1,159}$/u.test(toolUseID)) {
      return deny(APPROVAL_REFUSAL.invalidId);
    }
    if (room.asks.size + room.recoveredQuestions.size >= MAX_ASKS) {
      return deny(APPROVAL_REFUSAL.queueFull);
    }

    const identity = this.requestIdentity(turn, toolUseID, room);
    // Claude Code may send ExitPlanMode without plan text after writing the plan to its plans folder.
    const planFilePath = input.planFilePath;
    const planFile = tool === PLAN_EXIT_TOOL && !hasInlinePlan(input) && !approvalSubagent(options.agentID)
      ? readPlanFile(this.port.plansDir?.(), turn.planWrite, planFilePath) : undefined;
    const review = approvalReview(tool, input, options, planFile);
    this.noteUnknownApprovalFields(runtime, review.body);
    const reviewedHash = planFile && planFile !== "too_large" ? planHash(planFile.plan) : undefined;
    const planUnchanged = reviewedHash === undefined ? undefined : () => {
      const now = readPlanFile(this.port.plansDir?.(), turn.planWrite, planFilePath);
      return !!now && now !== "too_large" && planHash(now.plan) === reviewedHash;
    };
    const fits = (candidate: ApprovalBody) => {
      const request = { ...identity, ...candidate, state: "pending" as const };
      return jsonSize(request) <= APPROVAL_BYTES && jsonSize(publicRequests(room, undefined, request)) <= PENDING_REQUEST_BYTES;
    };
    const body = approvalForBudget(review.body, fits, approvalExcerpt(input, review.body.tool));
    if (!body) return deny(APPROVAL_REFUSAL.tooLarge);

    const answer = Promise.withResolvers<PermissionResult>();
    // Plan approval authorizes only the reviewed plan: suggested permission updates are never applied,
    // and allowedPrompts is passed back only as asked (the SDK marks it deprecated and unused). The CLI runs only
    // a call answered as asked. A plan read from its file uses the CLI's empty reply and the file is
    // checked again at approval. The reviewed input is captured before the caller can change it.
    const filePlan = body.reviewable && body.summary.kind === "plan" && !hasInlinePlan(input);
    const captured = filePlan ? {} : review.file?.command ? { ...input, command: undefined } : input;
    const { decisionReasonType } = record(options);
    const ask: Ask = {
      ...identity, kind: "approval", runtime, toolUseID, body, resolve: answer.resolve, unbind: () => {},
      laneReasonType: decisionReasonType === "hook" || decisionReasonType === "rule" ? decisionReasonType : undefined,
      fromSubagent: !!review.body.subagent,
      row: { ...approvalRow(body.tool, input, "pending"), requestId: identity.id },
      input: body.reviewable ? Object.freeze(structuredClone(captured)) : undefined,
      file: body.reviewable ? review.file : undefined,
      planUnchanged: body.reviewable && filePlan ? planUnchanged : undefined,
    };
    const entersPlan = body.reviewable && body.summary.kind === "plan" && runtime.permissionMode === "plan";
    const held = this.hold(room, ask, turn, signal, entersPlan ? () => this.saveNativePlan(room) : undefined);
    if (held === "held") {
      if (!body.reviewable && body.cause === "too_large") {
        room.timeline.notice(APPROVAL_REFUSAL.tooLarge, turn.id);
        room.revision++;
      }
      return answer.promise;
    }
    if (held === "duplicate") {
      return deny(APPROVAL_REFUSAL.duplicate);
    }
    return deny(APPROVAL_REFUSAL.unrecorded);
  }

  private noteUnknownApprovalFields(runtime: Runtime, body: ApprovalBody) {
    const names: (UnknownApprovalName | undefined)[] = (body.unknownFields ?? []).map(({ source, name }) => ({ source, name }));
    if (!body.reviewable && body.moreUnknownFields) names.push(undefined);
    if (runtime.compatibilityStart) {
      for (const name of names) this.compatibility.unknownField(runtime.compatibilityStart, name);
    } else if (names.length) {
      runtime.compatibilityBeforeInit = [...(runtime.compatibilityBeforeInit ?? []), ...names].slice(-8);
    }
  }

  private notePlanWrite(turn: Turn, message: unknown) {
    const content = record(message).content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const { type, id, name, input } = record(block);
      if (type !== "tool_use" || typeof id !== "string" || (name !== "Write" && name !== "Edit")) continue;
      const path = record(input).file_path;
      if (isPlanChild(this.port.plansDir?.(), path)) (turn.planWrites ??= new Map()).set(id, path);
    }
  }

  // A plan write counts only once it ran: a denied or failed Write/Edit never names the plan.
  private notePlanResults(turn: Turn, content: unknown) {
    if (!turn.planWrites || !Array.isArray(content)) return;
    for (const block of content) {
      const { type, tool_use_id: id, is_error: failed } = record(block);
      const path = typeof id === "string" ? turn.planWrites.get(id) : undefined;
      if (type !== "tool_result" || path === undefined) continue;
      turn.planWrites.delete(id as string);
      if (failed !== true) turn.planWrite = path;
    }
  }

  private denyCallback(room: Room, turnId: string | undefined, message: string): PermissionResult {
    if (turnId) {
      room.timeline.notice(message, turnId);
      room.revision++;
    }
    return { behavior: "deny", message };
  }

  private stopBinding(room: Room, runtime: Runtime, reason: BindingStopReason, cwd: string) {
    const status = this.stoppedStatus();
    this.store.write(() => {
      this.store.conversations.stop(room.binding.agentId, reason);
      for (const id of room.recoveredQuestions.keys()) this.store.conversations.removeRequest(id);
      this.putStatus(room.binding.agentId, status, room.turn?.id);
    });
    room.recoveredQuestions.clear();
    room.binding.stopped = 1;
    room.binding.stopReason = reason;
    room.binding.freshIntentId = null;
    room.state = "error";
    room.message = bindingStopMessage(reason);
    room.status = status;
    room.revision++;
    this.lost(room, runtime);
  }

  protected watchTurn(room: Room, runtime: Runtime) {
    const turn = room.turn;
    if (!turn || turn.preparingFresh || turn.interrupt || room.asks.size) return;
    runtime.timeout?.();
    runtime.timeout = this.clock.after(TURN_IDLE_MS + this.remainingRetry(turn), () => {
      if (!this.active(room, turn) || room.runtime !== runtime || runtime.closing) return;
      if (runtime.wake?.result) {
        runtime.cliState = "idle";
        return this.endWake(room, runtime);
      }
      room.timeline.notice("Claude chat stopped after ten minutes without a response. Send a message to retry.", turn.id);
      this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"), runtime.wake && "lost");
      void this.release(room, runtime);
    });
  }

  // The idle limit alone would leave a prompt that a warm provider took but never acknowledged pending for ten minutes.
  private watchDelivery(room: Room, runtime: Runtime, turn: Turn) {
    if (turn.cancelDelivery || turn.interrupt || turn.confirmed || turn.queued || turn.waking || room.asks.size) return;
    turn.cancelDelivery = this.clock.after(DELIVERY_MS + this.remainingRetry(turn), () => {
      if (!this.active(room, turn) || turn.interrupt || room.runtime !== runtime || runtime.closing) return;
      room.timeline.notice("Claude did not confirm this message within 15 seconds. It may not have been sent. Send it again to retry.", turn.id);
      this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"));
      void this.release(room, runtime);
    });
  }

  private remainingRetry(turn: Turn) {
    const now = this.clock.now();
    return Math.max(0, (turn.retry?.retryAtMs ?? now) - now);
  }

  private showRetry(room: Room, runtime: Runtime, turn: Turn, frame: Record<string, unknown>) {
    if (turn.interrupt) return;
    turn.retry = claudeRetry(frame, turn.id, this.clock.now(), turn.retry);
    this.observe(room, "working");
    this.watchTurn(room, runtime);
    if (this.remainingRetry(turn) && turn.cancelDelivery) {
      turn.cancelDelivery();
      delete turn.cancelDelivery;
      this.watchDelivery(room, runtime, turn);
    }
    room.revision++;
  }

  private setAuth(room: Room, { account, ...shown }: AuthStatus) {
    if (shown.state === "signed_out" || account && room.account && account !== room.account) delete room.usageLimit;
    room.auth = shown;
    room.account = account;
    room.signInCheckedAt = this.clock.monotonicNow();
  }

  private checkSignIn(room: Room, cwd: string, sessionId: string) {
    const previous = room.auth;
    const now = this.clock.monotonicNow();
    if (room.state !== "ready" || room.turn || previous?.state !== "signed_out" || room.checkingSignIn ||
        now - (room.signInCheckedAt ?? now) < SIGN_IN_POLL_MS) return;
    const { agentId } = room.binding;
    const current = () => !this.closed && this.rooms.get(agentId) === room && room.state === "ready" &&
      !room.turn && room.auth === previous && !!room.watchIds?.size && this.workspace({ agentId, sessionId })?.cwd === cwd;
    room.signInCheckedAt = now;
    room.checkingSignIn = true;
    void this.verifyWorkspace(cwd).then((verified) => verified && current() ? this.port.auth(cwd) : undefined).then((auth) => {
      if (auth?.state !== "signed_in" || !current()) return;
      this.setAuth(room, auth);
      room.revision++;
    }).catch(() => {}).finally(() => { room.checkingSignIn = false; });
  }

  private account(room: Room, runtime: Runtime) {
    void runtime.handle!.accountInfo().then(({ subscriptionType }) => {
      if (this.closed || room.runtime !== runtime || runtime.closing || room.auth?.state === "signed_out") return;
      if (subscriptionType && /^[\p{L}\p{N} .()\-+]{1,100}$/u.test(subscriptionType)) {
        room.auth = { state: "signed_in", label: subscriptionType };
        room.revision++;
      }
    }).catch(() => {});
  }

  protected confirm(room: Room, turn: Turn) {
    super.confirm(room, turn);
    if (room.runtime && !turn.own) {
      room.runtime.approvals = turn.approvals;
      room.timeline.approvalTurn = room.runtime.fullAccess || turn.approvals ? turn.id : undefined;
    }
  }

  protected finish(room: Room, outcome: Exclude<ChatTurnOutcome, "running">, fallback: Receipt,
    source?: "lost" | "result", pending?: Turn) {
    const { runtime, turn } = room;
    const queuedRefusal = turn && (fallback.code === "CAPACITY" || fallback.code === "SESSION_BUSY") &&
      room.queue?.items.some((item) => item.turnId === turn.id);
    if (outcome === "failed" && turn && !turn.own && !turn.interrupt && !turn.delivered &&
        (queuedRefusal || this.store.lanes.link(room.binding.agentId))) {
      const { detail } = fallback;
      if (detail && !room.timeline.rows.at(-1)?.text?.startsWith(detail)) room.timeline.notice(detail, turn.id);
    }
    if (!pending && runtime?.wake && !runtime.closing && source !== "lost" && !room.binding.stopped &&
        turn && !turn.own && !turn.delivered && !turn.interrupt) {
      // Settle only the refused send. The provider's wake and its held requests still own the chat.
      super.finish(room, outcome, fallback, source, this.ownWake(room, runtime, turn.id));
      this.watchTurn(room, runtime);
    } else {
      runtime?.helpers.finishTurn();
      super.finish(room, outcome, fallback, source, pending);
      if (runtime && !pending && room.binding.outcome !== "running") {
        runtime.lastBinding = this.store.conversations.get(room.binding.agentId);
      }
    }
  }

  private ownWake(room: Room, runtime: Runtime, id: string): Turn {
    return { id, commandId: id, startedAt: room.turn?.startedAt ?? room.timeline.timestamp(), effort: runtime.effort ?? "default",
      settings: { mode: liveMode(runtime) ?? undefined }, approvals: runtime.approvals,
      own: true, waking: true, submitted: true, delivered: true, confirmed: true, beforeWake: runtime.wake?.previous };
  }

  private beginWake(room: Room, runtime: Runtime) {
    if (runtime.wake) return;
    const agent = this.store.get("agent", room.binding.agentId);
    const session = agent && this.store.get("session", agent.sessionId);
    if (!session || session.closedAt || room.binding.stopped || this.recoveryBlocked?.() ||
        this.store.conversations.handoff(room.binding.agentId)) return;
    const tasks = runtime.wakeTasks;
    runtime.wakeGraceUntil = undefined;
    const [key, notice] = tasks?.entries().next().value ?? [];
    const current = this.store.conversations.get(room.binding.agentId) ?? room.binding;
    const previous = room.turn ? runtime.lastBinding ?? current : current;
    runtime.wake = { previous, key,
      text: tasks?.size === 1 && notice ? notice : tasks?.size ? BACKGROUND_WAKE : MONITOR_WAKE };
    if (!room.turn) {
      const id = crypto.randomUUID();
      room.turn = this.ownWake(room, runtime, id);
      this.store.write(() => this.store.conversations.start(room.binding.agentId, id, null));
      room.binding = { ...room.binding, turnId: id, commandId: null, outcome: "running" };
    }
    room.turn.waking = true;
    room.turn.cancelDelivery?.();
    room.timeline.approvalTurn = runtime.fullAccess || runtime.approvals ? room.turn.id : undefined;
    this.observe(room, "working");
  }

  override view(target: CommandWatch): ChatView {
    const view = super.view(target);
    if (view.state === "ready" && (this.rooms.get(target.agentId) as Room | undefined)?.helperRows?.size) view.helperDetails = true;
    return view;
  }

  liveTasks(agentId: string) {
    const runtime = this.rooms.get(agentId)?.runtime;
    return runtime && !runtime.closing ? {
      active: runtime.helpers.summary, lastEnd: runtime.helpers.lastEnd,
      graceUntil: runtime.helpers.lastHelperEnd ? runtime.helpers.lastHelperEnd + BACKGROUND_WAKE_GRACE_MS : 0,
    } : undefined;
  }

  async helperDetails(target: Target & { watchId: string }, id?: string, version?: number, stop?: boolean, saved?: boolean) {
    const space = this.workspace(target);
    const room = space && this.rooms.get(target.agentId) as Room | undefined;
    if (!room?.watchIds?.has(target.watchId) || !space || this.closed) return;
    const all = [...room.helperRows?.values() ?? []].filter((task) => !task.ambient && (!task.absent || task.finished !== undefined) &&
      (task.kind === "helper" || !task.parent)).reverse().sort((a, b) => Number(a.finished !== undefined) - Number(b.finished !== undefined) ||
      (b.finished ?? b.started) - (a.finished ?? a.started));
    const scoped = room.binding.ordinal ? `${room.binding.ordinal}:` : "";
    const task = id ? all.find((task) => task.key === id || saved && task.nativeId === room.binding.nativeId && scoped + task.resultId === id) : all[0];
    const runtime = room.runtime?.closing ? undefined : room.runtime;
    const accepted = stop && task && id === task.key && runtime?.helpers.stop(task, runtime.handle);
    const rows = all.slice(0, 40).map((task) => ({ ...helperRow(task, this.clock.now()),
      parent: all.find((other) => other.id === task.parent && other.nativeId === task.nativeId && other.started <= task.started)?.key }));
    const response = { rows, more: all.length > rows.length, stopFailed: !!(stop && !accepted || task?.stopFailed) };
    if (task) {
      const row = helperRow(task, this.clock.now());
      if (stop) return { ...response, detail: row };
      const detail = { ...row, version: task.version, resumed: task.resumed };
      if ((task.kind !== "command" || task.finished !== undefined) && version === task.version) return { ...response, detail };
      if (task.kind === "command") {
        const tool = room.timeline.rows.find(({ id }) => id === `tool:${task.tool}`)?.tool;
        const live = runtime?.helpers.owns(task) ? await readHelperProvider(this.clock, () => runtime.handle?.taskOutput?.(task.id)) : undefined;
        const text = stepText(live?.output ?? "").toWellFormed();
        const cut = "… (earlier output cut)\n";
        const output = text && (live?.truncated || text.length > 8192
          ? cut + text.slice(cut.length - 8192).replace(/^[\uDC00-\uDFFF]/u, "") : text) || undefined;
        return { ...response, detail: { ...detail, prompt: helperExcerpt(tool?.command), output } };
      }
      const full = { ...detail, prompt: helperExcerpt(task.prompt), result: helperExcerpt(task.result) };
      await helperSteps(this.clock, this.port, task.nativeId, task.id, space.cwd, full);
      return { ...response, detail: full };
    }
    if (stop || !id || !saved || version === 0) return response;
    const entry = /^(?:(\d+):)?(.+)$/u.exec(id)!;
    const ordinal = Number(entry[1] ?? 0);
    const binding = ordinal === room.binding.ordinal ? room.binding : this.store.conversations.segment(target.agentId, ordinal);
    if (!binding) return response;
    const helper = room.binding.ordinal === ordinal && room.timeline.savedHelpers.get(entry[2]!) ||
      await readHelperProvider(this.clock, () => readSavedHelper(this.port, binding, space.cwd, entry[2]!));
    if (!helper) return response;
    const detail: NonNullable<ChatHelpers["detail"]> = { id, name: helper.name, kind: "helper", version: 0,
      state: helper.outcome === "failed" ? "Failed" : helper.outcome === "stopped" ? "Stopped" : "Finished",
      prompt: helperExcerpt(helper.prompt), result: helperExcerpt(helper.result), resumed: helper.resumed || undefined };
    await helperSteps(this.clock, this.port, binding.nativeId, helper.id, space.cwd, detail);
    return { ...response, detail };
  }

  taskActivity() {
    return [...this.rooms.keys()].flatMap((agentId) => {
      const active = this.liveTasks(agentId)?.active;
      return active ? [{ agentId, ...active }] : [];
    });
  }

  private showWake(room: Room, runtime: Runtime, turn: Turn, frame: Record<string, unknown>) {
    const wake = runtime.wake!;
    const message = record(frame.message);
    const event = record(frame.event);
    wake.key ??= label(message.id ?? record(event.message).id);
    const visible = Array.isArray(message.content) && message.content.some((value) => {
      const { type, text } = record(value);
      return type === "tool_use" || type === "text" && typeof text === "string" && text.trim();
    }) || record(event.content_block).type === "tool_use" || record(event.delta).type === "text_delta";
    if (!wake.notice && visible && !isInterruptPlaceholder(frame.message, !!turn.interrupt)) {
      const keys = [...runtime.wakeTasks?.keys() ?? []];
      const results = keys.map((key) => room.timeline.wakeAlias(key));
      wake.notice = keys.length && results.every(Boolean) ? results[0]! : crypto.randomUUID();
      if (!results.includes(wake.notice)) room.timeline.wakeNotice(wake.notice, wake.text, turn.id);
      for (const key of keys) if (!room.timeline.wakeAlias(key)) room.timeline.wakeAlias(key, wake.notice);
    }
    if (wake.key && wake.notice && !room.timeline.wakeAlias(wake.key)) room.timeline.wakeAlias(wake.key, wake.notice);
  }

  private wakeResult(room: Room, runtime: Runtime, frame: Record<string, unknown>) {
    const turn = room.turn;
    const wake = runtime.wake!;
    if (!turn) return;
    if (!turn.own && namesPrompt(frame, turn)) this.confirm(room, turn);
    if (turn.interrupt || frame.num_turns !== 0 || frame.is_error === true) wake.result = frame;
    if (turn.interrupt || runtime.cliState !== "running" && runtime.cliState !== "requires_action") this.endWake(room, runtime);
  }

  private endWake(room: Room, runtime: Runtime) {
    const wake = runtime.wake!;
    const turn = room.turn;
    wake.ended?.resolve();
    runtime.wake = undefined;
    runtime.wakeTasks = undefined;
    if (!turn) return;
    if (!wake.notice && !turn.interrupt && (turn.own || !turn.delivered)) {
      delete turn.waking;
      room.revision++;
      if (turn.own) {
        runtime.helpers.finishTurn();
        this.store.write(() => this.store.conversations.restoreTurn(wake.previous, turn.id));
        room.binding = wake.previous;
        room.turn = undefined;
        this.observe(room, "ready");
        this.idle(room, runtime, false);
        this.advance(room);
      } else this.watchTurn(room, runtime);
      return;
    }
    const result = wake.result ?? { type: "result", subtype: "error_during_execution", is_error: true };
    if (!turn.own && !turn.delivered && !turn.interrupt) {
      const id = crypto.randomUUID();
      room.timeline.retagWake(turn.id, id);
      for (const ask of room.asks.values()) if (ask.turnId === turn.id) ask.turnId = id;
      room.timeline.movePendingPrompt(turn.commandId);
      room.turn = this.ownWake(room, runtime, id);
      room.usage = turnUsage(result.usage);
      this.finish(room, result.is_error || result.subtype !== "success" ? "failed" : "completed", uncertain(), "result", turn);
      delete turn.waking;
      runtime.quietSince = this.clock.monotonicNow();
      this.watchTurn(room, runtime);
    } else this.frame(room, runtime, result);
  }

  private frame(room: Room, runtime: Runtime, frame: Record<string, unknown>) {
    if (room.turn?.preparingFresh) return;
    this.watchTurn(room, runtime);
    if (frame.type === "user" && runtime.helpers.acceptHandback(frame.origin)) return;
    if (frame.parent_tool_use_id || frame.parent_agent_id) return;
    if (runtime.wake) {
      const waiting = room.turn;
      const nextPrompt = waiting && !waiting.own && !waiting.delivered && (
        ((!runtime.wake.notice || runtime.wake.result) && lifecycle(frame, waiting.commandId) === "started") ||
        (runtime.wake.result && (frame.type === "user" && frame.uuid === waiting.commandId || namesPrompt(frame, waiting))));
      if (frame.subtype === "session_state_changed" && frame.state === "idle" ||
          nextPrompt) this.endWake(room, runtime);
      if (runtime.wake && frame.type === "result") return this.wakeResult(room, runtime, frame);
    }
    const turn = room.turn;
    if (frame.type === "system" && frame.subtype === "session_state_changed") {
      if (frame.state === "requires_action" && turn && !turn.retry) this.observe(room, "waiting");
      else if (frame.state === "running" && turn) this.observe(room, "working");
      else if (frame.state === "idle" && !turn) {
        this.observe(room, "ready");
        // The result can publish Ready before the child is idle. Recheck waiting reports even if Ready did not change.
        this.capacityFreed?.();
        queueMicrotask(() => this.trimWarm());
      }
      return;
    }
    if (!turn || (!turn.submitted && !turn.waking)) return;
    // A lifecycle CLI sends started before any frame of this prompt's turn. Until then, every frame but a
    // lifecycle frame or the echo of this prompt belongs to the CLI's own work (a background task
    // reporting back), the own turn's result included. Its frames can already be in flight when the prompt is
    // pushed, so the gate starts at the push, not at queued. Their activity still renews the turn
    // idle limit above. A Stop in progress keeps the normal path, so the result it causes ends the turn.
    if (!turn.waking && runtime.lifecycle && !turn.confirmed && !turn.interrupt && frame.type !== "command_lifecycle" &&
        frame.uuid !== turn.commandId && !namesPrompt(frame, turn)) return;
    if (frame.type === "system" && frame.subtype === "api_retry") return this.showRetry(room, runtime, turn, frame);
    if (turn.retry && isRetryProgress(frame)) {
      delete turn.retry;
      this.watchTurn(room, runtime);
    }
    if (frame.type === "user") {
      const content = record(frame.message).content;
      runtime.helpers.finishForeground(content, frame, this.clock.now());
      room.timeline.results(content, frame);
      this.notePlanResults(turn, content);
      const text = frame.uuid === turn.commandId && !turn.own && !frame.isSynthetic && record(frame.origin).kind !== "task-notification"
        ? textContent(content) : "";
      if (text) {
        room.timeline.providerUser(turn.commandId, text, turn.id, providerTimestamp(frame.timestamp), turn.waking);
        this.confirm(room, turn);
      }
    } else if (frame.type === "command_lifecycle") {
      const state = lifecycle(frame, turn.commandId);
      if (state) this.promptState(room, runtime, turn, state);
      if (room.turn !== turn) return;
    } else if (frame.type === "system" && frame.subtype === "informational") {
      const reason = turn.delivered ? undefined : blockReason(frame);
      if (reason) {
        const kind = record(frame.prompt_submit_outcome).kind;
        turn.blockReason = reason;
        turn.blockKind = typeof kind === "string" ? kind : undefined;
      }
      return;
    } else if (frame.type === "stream_event" || frame.type === "assistant") {
      if (turn.waking) this.showWake(room, runtime, turn, frame);
      turn.answeredModel = replyModel(frame) ?? turn.answeredModel;
      runtime.answeredModel = turn.answeredModel ?? runtime.answeredModel;
      if (frame.type === "stream_event") room.timeline.partial(frame, turn.id);
      else if (!isInterruptPlaceholder(frame.message, !!turn.interrupt)) {
        room.timeline.final(frame.message, frame.uuid, turn.id, providerTimestamp(frame.timestamp), room.timeline.timestamp(), isPeekFinal(frame));
        this.notePlanWrite(turn, frame.message);
      } else return;
      if (!turn.waking || !turn.own && (turn.delivered || namesPrompt(frame, turn))) {
        turn.replied = true;
        this.confirm(room, turn);
      }
    } else if (frame.type === "result") {
      runtime.wakeTasks = undefined;
      runtime.timeout?.();
      if (!turn.delivered && namesPrompt(frame, turn)) this.confirm(room, turn);
      if (!turn.delivered && !turn.interrupt && turn.confirmed) {
        // No echo, stream or reply: the CLI's own prompt check (a UserPromptSubmit hook) stopped the
        // prompt before the model saw it, even though the CLI had started it. Keep the user's draft.
        // A result for a prompt never started is not this one's: a CLI without lifecycle frames ends
        // it below as unconfirmed.
        const notice = turn.blockReason ? `${NOT_SENT} Reason: ${turn.blockReason}` : NOT_SENT;
        room.timeline.notice(notice, turn.id);
        this.finish(room, "failed", { ...reject("FORBIDDEN"), detail: notice.slice(0, 240).toWellFormed() }, "result");
        this.idle(room, runtime, false);
        return;
      }
      room.usage = turnUsage(frame.usage);
      // After a /model command the CLI runs a model the chat's choice does not name: measure nothing then.
      // Measure only on the model that answered this turn: a turn with no reply (a local command after a model
      // change) would otherwise store the previous model's window under the new choice.
      if (!runtime.modelNeedsApply) {
        const choice = resolvedModel(runtime.models ?? (room.cwd ? this.catalogs.models(room.cwd) : undefined), runtime.model);
        const measured = modelWindow(frame.modelUsage, turn.answeredModel, choice);
        if (measured) [runtime.window, runtime.windowModel] = [measured.window, measured.model];
      }
      // A prompt hook that returned continue: false (stopped_by_hook) lets the echo through, then ends the
      // turn with no reply. Say so, or the user sees "Message sent." and then nothing.
      if (turn.blockReason && turn.blockKind === "stopped_by_hook" && !turn.replied && !turn.interrupt && frame.is_error !== true && frame.subtype === "success") {
        room.timeline.notice(`Stopped by a prompt hook: ${turn.blockReason}`, turn.id);
      }
      const aborted = frame.terminal_reason === "aborted_streaming" || frame.terminal_reason === "aborted_tools";
      this.finish(room, turn.interrupt && aborted ? "cancelled"
        : frame.is_error === true || frame.subtype !== "success" ? "failed" : "completed", uncertain(), "result");
      if (turn.interrupt) {
        // A delayed interrupt control must never reach a later turn.
        runtime.interrupted = true;
        void this.release(room, runtime);
        return;
      }
      this.contextUsage(room, runtime);
      if (turn.promptText && isModelCommand(turn.promptText)) this.discoverLiveUltracode(room, runtime);
      this.idle(room, runtime);
      room.revision++;
      this.advance(room);
      return;
    }
    room.revision++;
  }

  private idle(room: Room, runtime: Runtime, renew = true) {
    if (runtime.wake && room.turn) return;
    runtime.timeout?.();
    if (renew) runtime.lastUsed = this.clock.now();
    const now = this.clock.monotonicNow();
    if (renew || runtime.quietSince === undefined) runtime.quietSince = now;
    const deadline = runtime.quietSince + BACKGROUND_IDLE_MS;
    let reported = false;
    const check = () => {
      if (this.closed || room.runtime !== runtime || runtime.closing) return;
      const remaining = deadline - this.clock.monotonicNow();
      const background = backgroundWork(runtime);
      if (ownTurn(runtime) || (background && remaining > 0)) {
        if (background && !reported) {
          const task = [...runtime.backgroundOpen.values()].find(Boolean);
          room.timeline.notice(task ? `Background work is still running: ${task}.` : "Background work is still running.");
          room.revision++;
          reported = true;
        }
        runtime.timeout = this.clock.after(remaining > 0 ? Math.min(IDLE_MS, remaining) : IDLE_MS, check);
        return;
      }
      if (background) {
        room.timeline.notice("The chat reached its one-hour idle limit and is closing with background work still running.");
        room.revision++;
      }
      void this.release(room, runtime);
    };
    runtime.timeout = this.clock.after(Math.max(0, runtime.quietSince + IDLE_MS - now), check);
    // Let a queued prompt reuse this child before trimming the warm pool.
    queueMicrotask(() => this.trimWarm());
  }

  // A lifecycle frame for the turn's own prompt, before or after init.
  private promptState(room: Room, runtime: Runtime, turn: Turn, state: string) {
    runtime.lifecycle = true;
    // started means the CLI has the prompt, not that the model has it: a prompt hook can still block it.
    if (state === "started") this.started(turn);
    else if (state === "queued") this.queued(turn);
    // completed alone is not evidence that a turn ran: the CLI also completes prompts it never started,
    // and then no turn follows, so end it now rather than at the turn limit.
    else if ((state === "completed" || state === "cancelled") && !turn.confirmed && !turn.interrupt) {
      room.timeline.notice(NEVER_STARTED, turn.id);
      this.finish(room, "failed", uncertain());
      // Before init, release the CLI and its start-up timer: a re-send on it would otherwise
      // replace that timer without cancelling it, and the old one would end the next turn early.
      if (runtime.initialized) this.idle(room, runtime, false);
      else void this.release(room, runtime);
    }
    room.revision++;
  }

  // About 80% of the model's own window, once a result has reported it. For a named model: the account's window for
  // the model the choice resolves to in a model list (the chat's own, else any this server has seen: aliases resolve
  // alike in every folder), so a fresh project starts with a known window; else what this chat measured on that
  // choice. For Claude Code's own model (no --model): what this chat measured on it, by the model that answered, never
  // the list's resolved Default, which a CLI started without --model may not run. Windows are kept per
  // choice, so a switch never loses the window of the model it goes back to. Until one is known Claude Code's own
  // default applies. Any explicit autoCompactWindow for that model (top level, or modelSettings as /autocompact saves
  // it; user, project or local settings) wins: then Lanehouse sends none.
  private compactWindow(room: Room, cwd: string, model: string | undefined) {
    const saved = this.store.conversations.contextWindow(room.binding.agentId, modelKey(model));
    // Claude Code's own model: what this chat measured on it first (the model that answered, [1m] kept), then the
    // settings model the folder's CLI reported. The CLI reports a bare id for an "opus[1m]" setting.
    const settingsModel = model === undefined && !saved?.measured ? this.settingsModel(cwd) : undefined;
    const resolved = model !== undefined ? resolvedModel(this.windowCatalog(room, cwd), model)
      : saved?.measured ?? (settingsModel !== undefined ? windowKey(settingsModel) : undefined);
    const shared = resolved === undefined ? undefined : this.store.conversations.modelWindow(room.account ?? "", resolved);
    const known = shared !== undefined ? { window: shared, measured: resolved } : saved;
    if (!known) return;
    if (this.port.settingsSetCompactWindow(cwd, known.measured ?? model)) return;
    const window = Math.floor(known.window * COMPACT_SHARE);
    return window >= MIN_COMPACT_WINDOW ? window : undefined;
  }

  // The model Claude Code's settings name, as a fresh CLI in this folder reported it.
  private settingsModel(cwd: string) {
    return this.catalogs.settingsModel(cwd);
  }

  // The list a model choice is resolved in for its window: the chat's own, else the last any CLI reported, else any
  // folder's cached one.
  private windowCatalog(room: Room, cwd: string) {
    return this.availableModels(room, cwd) ?? this.reported ?? this.catalogs.anyModels();
  }

  // A running CLI keeps the autoCompactWindow it started with: live applyFlagSettings does not move its
  // threshold (CLI 2.1.337). Once a window is known for the turn's model and differs from the
  // running one, the send restarts the CLI, resuming, so the meter shows it after this turn. A restart ends
  // the CLI's background work, so while any runs the old window stays and the next send checks again.
  // Why the next send restarts this CLI, as the message for an unconfirmed exit; undefined keeps it. One restart
  // covers both reasons: the new CLI starts with the turn's window and level.
  private restartFor(room: Room, runtime: Runtime, cwd: string, turn: Turn) {
    if (this.compactWindowChanged(room, runtime, cwd, turn)) return RESTART_FAILED;
    // Back to Claude Code's own model: no live call names it (setModel with none runs the SDK's default), so the send
    // restarts the CLI, resuming, with no --model. Background work or a typed /model keeps this CLI: the gate refuses.
    if (!runtime.closing && runtime.model !== undefined && sdkModel(turn.settings) === undefined && !busy(runtime) &&
        !typedModel(runtime, turn)) return MODEL_RESTART_FAILED;
    // The turn was sent at Claude Code's own level but this CLI has one of ours. No live call restores the user's
    // own setting (applyFlagSettings null gives the model's default), so the send restarts the CLI, resuming.
    // A restart that would end background work or drop a typed /model is not taken: the send stays on this CLI and
    // effortGate refuses it there.
    if (!runtime.closing && turn.effort === "default" && runtime.effort !== undefined && !busy(runtime) &&
        !typedModel(runtime, turn)) return EFFORT_RESTART_FAILED;
  }

  private sendGate(room: Room, cwd: string, turn: Pick<Turn, "effort" | "settings">, runtime?: Runtime) {
    return this.ownModelGate(turn, runtime) ?? this.effortGate(room, cwd, turn, runtime);
  }

  private ownModelGate(turn: Pick<Turn, "settings">, runtime?: Runtime) {
    const warm = runtime && !runtime.closing ? runtime : undefined;
    if (!warm || warm.model === undefined || sdkModel(turn.settings) !== undefined) return;
    if (typedModel(warm, turn)) return MODEL_AFTER_TYPED;
    return backgroundWork(warm) || !ownTurn(warm) ? MODEL_BUSY : MODEL_OWN_TURN;
  }

  // The only place that refuses a prompt for its effort. A prompt goes out at exactly the effort the chat showed
  // when it was sent (turn.effort), never one worked out again here. Warm sends and cold sends validated against
  // a model list recheck after setters. Fresh context checks before releasing the old CLI. `runtime` is the warm
  // CLI that would take the prompt.
  private effortGate(room: Room, cwd: string, turn: Pick<Turn, "effort" | "settings">, runtime?: Runtime) {
    const warm = runtime && !runtime.closing ? runtime : undefined;
    if (turn.effort === "default") {
      if (warm?.effort === undefined) return;
      // Clearing a level needs a restart, which would end background work or drop the typed model.
      if (busy(warm)) return EFFORT_BUSY;
      if (typedModel(warm, turn)) return EFFORT_AFTER_MODEL;
      return;
    }
    // After a typed /model with no chat model, the running model is the one the last reply named, if any.
    if (warm && typedModel(warm, turn)) {
      const running = !warm.answeredModel ? undefined : selectedProviderModel(this.availableModels(room, cwd), warm.answeredModel);
      return running?.effortLevels?.includes(turn.effort) ? undefined : effortUnconfirmed(turn.effort);
    }
    // Otherwise the chat's model must take the level in the latest list. The SDK runs Max as High on a model
    // without Max, silently, so a level that cannot be confirmed is refused too.
    const catalog = this.availableModels(room, cwd);
    // Lanehouse's own default pair goes together, so a fresh project's first message is not refused
    // while its model list loads. Any other level waits for the list.
    if (!catalog) return isClaudeChatDefault({ model: turn.settings?.model, effort: turn.effort }) ? undefined : effortUnlisted(turn.effort);
    const selected = selectedProviderModel(catalog, turn.settings?.model);
    if (!selected?.effortLevels?.includes(turn.effort)) return modelChanged(selected?.label ?? "another model", turn.effort);
  }

  private refuseTurn(room: Room, turn: Turn, reason: string, source?: "lost") {
    room.timeline.notice(reason, turn.id);
    const fallback = reject("UNAVAILABLE");
    if (!room.binding.delivered && this.store.lanes.link(room.binding.agentId)) {
      fallback.detail = reason.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 240).toWellFormed();
    }
    this.finish(room, "failed", fallback, source);
  }

  private compactWindowChanged(room: Room, runtime: Runtime, cwd: string, turn: Turn) {
    // After a /model command the CLI runs a model the chat's choice does not name; a restart would drop it.
    // With auto-compact off no window applies, so a restart would end the CLI for nothing.
    if (runtime.fullAccess || runtime.closing || runtime.modelNeedsApply || runtime.autoCompactOff || busy(runtime) ||
        this.pendingBackgroundWake(runtime)) return false;
    const wanted = this.compactWindow(room, cwd, sdkModel(turn.settings));
    return wanted !== undefined && wanted !== runtime.compactWindow;
  }

  // Only a send's restart checks use this. Idle release still requires real background work or an own turn.
  private pendingBackgroundWake(runtime: Runtime) {
    return runtime.wakeGraceUntil !== undefined && this.clock.monotonicNow() < runtime.wakeGraceUntil;
  }

  // The reading after a turn's result. A queued message can start before it arrives; the reading still holds for
  // the same conversation, unless a later one was asked for.
  private contextUsage(room: Room, runtime: Runtime) {
    const reading = room.contextReading = (room.contextReading ?? 0) + 1;
    const nativeId = room.binding.nativeId;
    void runtime.handle!.getContextUsage({ detail: "summary" }).then(({ maxTokens, totalTokens, autoCompactThreshold, isAutoCompactEnabled }) => {
      if (this.closed || room.runtime !== runtime || runtime.closing || room.contextReading !== reading ||
          room.binding.nativeId !== nativeId) return;
      runtime.autoCompactOff = isAutoCompactEnabled === false;
      if (!count(maxTokens) || count(totalTokens) === undefined) return;
      const key = modelKey(runtime.model);
      const saved = this.store.conversations.contextWindow(room.binding.agentId, key);
      // A result without modelUsage keeps the window already measured for this model choice.
      const fresh = runtime.modelNeedsApply ? undefined : runtime.window;
      const kept = !runtime.modelNeedsApply ? saved : undefined;
      const window = fresh ?? kept?.window;
      const measured = fresh ? runtime.windowModel : kept?.measured;
      // With auto-compact off there is no point at which Claude Code compacts.
      const compactAt = isAutoCompactEnabled === false ? undefined : count(autoCompactThreshold) || undefined;
      // The choice the reading was taken on, so a change saved since shows as waiting for the next message.
      const context = { used: totalTokens, limit: maxTokens, ...(window && { window }), ...(compactAt && { compactAt }), model: key };
      this.store.write(() => {
        this.store.conversations.saveContext(room.binding.agentId, context);
        if (window) this.store.conversations.saveContextWindow(room.binding.agentId, key, window, measured);
        if (fresh && measured) this.store.conversations.saveModelWindow(runtime.account, measured, fresh);
      });
      room.context = context;
      room.revision++;
    }).catch(() => {});
  }

  // The role notice rides on the user's next message. A prompt the CLI made itself, with no Lanehouse
  // turn, carries none. The notice is saved as told only once the prompt is delivered, so a lost prompt
  // sends it again with the next one.
  private promptHook(room: Room, runtime: Runtime): HookCallback {
    return async (input) => {
      const turn = room.turn;
      if (this.closed || room.runtime !== runtime || !turn?.submitted || turn.roleTold) return {};
      if (!isUserPrompt(input, room.binding.nativeId, turn.promptText)) return {};
      try {
        const notice = this.roles.due(room.binding.agentId, !!room.roleCompact || !room.roleChecked, runtime.fullAccess);
        if (!notice) {
          room.roleChecked = true;
          return {};
        }
        turn.roleTold = notice.told;
        turn.roleBase = notice.base;
        if (turn.delivered) this.saveRoleTold(room, turn);
        return { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: notice.text } };
      } catch {
        return {};
      }
    };
  }

  // A compaction summary may drop the notice: a chat that was told its role hears its current one again.
  // Only this chat's live CLI, in its session, and not once cancelled. The notice counts as told when that CLI goes
  // on after the compaction (roleCompactHeard); if it exits first, the next message tells it again.
  private compactHook(room: Room, runtime: Runtime): HookCallback {
    return async (input, _toolUseId, { signal }) => {
      if (this.closed || signal.aborted || room.runtime !== runtime || input.session_id !== room.binding.nativeId) return {};
      try {
        const notice = this.roles.due(room.binding.agentId, true, runtime.fullAccess);
        if (!notice) return {};
        room.roleCompact = { runtime, told: notice.told, base: notice.base };
        return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice.text } };
      } catch {
        return {};
      }
    };
  }

  // The CLI that took a compaction notice went on to reply: the notice was heard.
  private roleCompactHeard(room: Room, runtime: Runtime, frame: Record<string, unknown>) {
    const pending = room.roleCompact;
    if (pending?.runtime !== runtime || (frame.type !== "assistant" && frame.type !== "stream_event")) return;
    // Only the root context's reply shows the notice was heard; a subagent's reply does not.
    if (frame.parent_tool_use_id !== null && frame.parent_tool_use_id !== undefined) return;
    // Nor does a frame the model did not write: a synthetic placeholder after a cancel, an API error, an aborted reply.
    if (frame.type === "assistant" && (!isPeekFinal(frame) || isInterruptPlaceholder(frame.message))) return;
    room.roleCompact = undefined;
    try {
      this.store.write(() => this.roles.save(room.binding.agentId, pending.told, pending.base));
    } catch {
      // Not saved: the notice is sent again with the next message.
    }
  }

  protected saveRoleTold(room: Room, turn: Turn) {
    const told = turn.roleTold;
    if (!told || !turn.delivered || turn.roleSaved) return;
    try {
      // Not saved when a lead change came in since the hook chose the notice: the next message tells it.
      this.store.write(() => this.roles.save(room.binding.agentId, told, turn.roleBase ?? null));
      turn.roleSaved = true;
      room.roleChecked = true;
      // This message carried the current notice, which also covers a compaction notice not yet heard.
      if (turn.roleTold === told) room.roleCompact = undefined;
    } catch {
      // Not saved: the notice is sent again with the next message.
    }
  }

  private liveRooms() {
    return [...this.rooms.values()].filter((room) => room.runtime);
  }

  private workingCount(except?: Room) {
    return [...this.rooms.values()].filter((room) => room !== except &&
      (room.turn || (room.runtime && !room.runtime.closing && ownTurn(room.runtime)))).length;
  }

  protected workingCapacity(except?: Room): Receipt | undefined {
    const count = this.workingCount(except);
    if (count >= WORKING_SLOTS) {
      return { ...reject("CAPACITY"), detail: `${count} chats are working or waiting for you. Try again when one is done.` };
    }
  }

  private processCapacity(except?: Room): Receipt {
    const count = this.workingCount(except);
    const active = `${count === 1 ? "1 chat is" : `${count} chats are`} working or waiting for you.`;
    return { ...reject("CAPACITY"), detail: `${active} All chat processes are in use. Try again when a place is free.` };
  }

  laneCapacity() {
    return this.workingCapacity() ?? (!this.hasSpace() && !this.catalogs.canPreempt && !this.idleRooms().length
      ? this.processCapacity() : undefined);
  }

  private hasSpace(probeReserved = false) {
    return this.liveRooms().length + this.catalogs.active - Number(probeReserved) < PROCESS_CEILING;
  }

  private idleRooms() {
    return this.liveRooms().filter((room) => !room.turn && !room.modeChange &&
      !room.runtime!.closing && !ownTurn(room.runtime!))
      .sort((a, b) => Number(backgroundWork(a.runtime!)) - Number(backgroundWork(b.runtime!)) ||
        a.runtime!.lastUsed - b.runtime!.lastUsed);
  }

  private trimWarm() {
    if (this.closed) return;
    const quiet = this.idleRooms().filter((room) => !backgroundWork(room.runtime!));
    for (const room of quiet.slice(0, Math.max(0, quiet.length - WARM_SLOTS))) void this.release(room, room.runtime!);
  }

  private async makeSpace(room: Room, turn: Turn) {
    const resumeCatalogs = this.catalogs.pause();
    try {
      while (this.active(room, turn) && !this.hasSpace()) {
        const idle = this.idleRooms()[0];
        const preempted = (!idle || backgroundWork(idle.runtime!)) && this.catalogs.preempt();
        if (preempted) {
          await preempted;
          continue;
        }
        if (!idle) return false;
        const background = backgroundWork(idle.runtime!);
        await this.release(idle, idle.runtime!);
        if (background && !idle.runtime && !this.closed) {
          idle.timeline.notice("Background work ended when this chat was closed to free a place.");
          idle.revision++;
        }
      }
      return this.active(room, turn);
    } finally {
      // Let the awaiting Send claim the slot before discovery can use it again.
      setImmediate(resumeCatalogs);
    }
  }

  private lost(room: Room, runtime: Runtime, providerExited = false, detail?: string) {
    if (!this.closed && room.turn?.interrupt) {
      void this.closeInterrupted(room, runtime, room.turn);
      return;
    }
    if (!this.closed && room.turn) {
      if (providerExited && !room.binding.stopped && !runtime.initialized && !room.turn.confirmed && !room.turn.queued) {
        // Give the cold send the final startup diagnostics after the process closes.
        runtime.startup.exited.resolve(true);
        void this.release(room, runtime, true);
        return;
      }
      const fallback = room.turn.submitted ? uncertain() : reject("UNAVAILABLE");
      const reason = detail ?? (providerExited && runtime.startup.processExited ? STARTUP_EXIT : undefined);
      this.finish(room, "failed", reason ? { ...fallback, detail: reason } : fallback, "lost");
    }
    void this.release(room, runtime);
  }

  protected release(room: Room, runtime: Runtime, preserveGeneration = false, unconfirmed = EXIT_UNCONFIRMED) {
    if (runtime.closing) return runtime.closing;
    runtime.timeout?.();
    runtime.helpers.close();
    runtime.cancelModelDiscovery?.();
    runtime.startup.exited.resolve(false);
    runtime.input.close();
    const closed = Promise.withResolvers<void>();
    runtime.closing = closed.promise;
    runtime.wake?.ended?.resolve();
    void (async () => {
      try {
        const outcome = await runtime.handle?.close();
        if (room.runtime === runtime) {
          room.runtime = undefined;
          room.modelDiscoveryFailed = runtime.models === null;
          if (outcome === "forced" && !this.closed) {
            room.timeline.notice("Claude did not close in time and was stopped. Send a message to continue.", room.turn?.id);
          }
          if (!preserveGeneration) this.rotateGeneration(room);
          room.revision++;
          if (!this.closed && !room.turn && room.status.value === "ready") {
            room.status = this.status("ready", "lifecycle");
            this.store.write(() => this.putStatus(room.binding.agentId, room.status));
          }
          this.capacityFreed?.();
        }
      } catch {
        // A process whose close is unconfirmed keeps its room and capacity slot occupied.
        if (room.runtime === runtime && !this.closed) {
          room.timeline.notice(unconfirmed, room.turn?.id);
          room.revision++;
        }
      } finally {
        runtime.abort.abort();
        closed.resolve();
      }
    })();
    return closed.promise;
  }
}


function modelKey(model: string | undefined) { return model ?? "default"; }

// "Opus 5.5" with a 1,000,000 window: "Opus 5.5 1M"; 200,000: "Haiku 4.5 200k". Within the label's 128 characters.
function windowLabel(label: string, window: number) {
  const size = window >= 1_000_000 ? `${(window / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M` : `${Math.round(window / 1_000)}k`;
  return `${label.slice(0, 120)} ${size}`;
}

// result.modelUsage is keyed by model and can include helper models, so take the turn's own model.
// An entry can be keyed by another spelling of the model (dated, [1m], provider ids), so fall back
// to its canonical name or the key without a bracket suffix. When the session used both a [1m] and a
// standard variant, the one the chat's choice resolves to wins. The model returned is the window key:
// the canonical name with the key's [1m] suffix kept, since the two variants have different windows.
function modelWindow(value: unknown, model: string | undefined, choice: string | undefined) {
  if (!model) return;
  const entries = Object.entries(record(value)).map(([key, raw]) => {
    const usage = record(raw);
    const canonical = typeof usage.canonicalModel === "string" && usage.canonicalModel;
    return { key, usage, windowKey: windowKey(canonical ? canonical + bracket(key) : key) };
  });
  const matching = entries.filter(({ key, usage }) =>
    key === model || usage.canonicalModel === model || key.replace(/\[[^\]]*\]$/u, "") === model);
  const entry = matching.find((candidate) => candidate.windowKey === choice)
    ?? matching.find(({ key }) => key === model) ?? matching[0];
  const window = count(entry?.usage.contextWindow);
  if (!entry || !window) return;
  return { window, model: entry.windowKey };
}

function bracket(model: string) { return /\[[^\]]*\]$/u.exec(model.trim())?.[0] ?? ""; }

// The window key of the model a chat's choice runs: the catalog row's resolvedModel, or a full id chosen directly.
function resolvedModel(catalog: ClaudeModelCatalog | null | undefined, model: string | undefined) {
  const row = catalog?.full.find((entry) => entry.model.id === (model ?? "default"));
  const resolved = row?.resolvedModel ?? (row || model === undefined ? undefined : model);
  return resolved === undefined ? undefined : windowKey(resolved);
}

const SETTLED_TASK = new Set(["completed", "failed", "killed"]);

// Counts every live task, ambient watchers too: a restart would end them all. Also tracks the CLI's own
// turns: after a task reports back the CLI answers it with no prompt from Lanehouse.
function trackActivity(runtime: Runtime, frame: Record<string, unknown>, now: number) {
  if (frame.parent_tool_use_id || frame.parent_agent_id || frame.type !== "system") return;
  if (frame.subtype === "session_state_changed" && typeof frame.state === "string") {
    runtime.cliState = frame.state;
    return;
  }
  const id = typeof frame.task_id === "string" ? frame.task_id : undefined;
  const wasBackground = backgroundWork(runtime);
  if (frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks)) {
    runtime.backgroundLevel.clear();
    for (const raw of frame.tasks) {
      const task = record(raw);
      if (typeof task.task_id !== "string") continue;
      runtime.backgroundLevel.add(task.task_id);
      runtime.backgroundOpen.set(task.task_id, label(task.description) ?? runtime.backgroundOpen.get(task.task_id));
    }
  } else if (!id) {
    return;
  } else if (frame.subtype === "task_started" && frame.is_backgrounded === true) {
    runtime.backgroundOpen.set(id, label(frame.description) ?? runtime.backgroundOpen.get(id));
  } else if (frame.subtype === "task_notification"
    || (frame.subtype === "task_updated" && SETTLED_TASK.has(String(record(frame.patch).status)))) {
    if (frame.subtype === "task_notification") {
      if (runtime.backgroundOpen.has(id) || runtime.settledTasks?.has(id)) {
        runtime.wakeGraceUntil = now + BACKGROUND_WAKE_GRACE_MS;
        const wakes = runtime.wakeTasks ??= new Map();
        if (wakes.size < 32) {
          const description = runtime.backgroundOpen.get(id) ?? runtime.settledTasks?.get(id);
          wakes.set(label(frame.run_id) ?? id, backgroundTaskNotice(frame.status, description));
        }
      }
      runtime.settledTasks?.delete(id);
    } else if (runtime.backgroundOpen.has(id)) {
      const settled = runtime.settledTasks ??= new Map();
      settled.set(id, runtime.backgroundOpen.get(id));
      if (settled.size > 32) settled.delete(settled.keys().next().value!);
    }
    runtime.backgroundOpen.delete(id);
  }
  if (wasBackground && !backgroundWork(runtime)) runtime.wakeGraceUntil = now + BACKGROUND_WAKE_GRACE_MS;
}

// A typed /model with no chat model: the CLI runs a model the menu does not name.
function typedModel(runtime: Runtime, turn: Pick<Turn, "settings">) {
  return runtime.modelNeedsApply && !turn.settings?.model;
}

function isModelCommand(text: string) {
  return /^\/model(?:\s|$)/u.test(text.trimStart());
}

function fullAccessReview(value: unknown): ChatView["accessReview"] {
  const { effective, sources } = record(value);
  if (!effective || typeof effective !== "object") throw new Error("Claude did not report its settings");
  const disabled = (settings: unknown) => record(record(settings).permissions).disableBypassPermissionsMode === "disable";
  if (Array.isArray(sources) && sources.some((entry) => {
    const source = record(entry);
    return source.source === "policySettings" && disabled(source.settings);
  })) return "policy";
  return disabled(effective) ? "settings" : undefined;
}

// A managed policy can require Auto as the confirmed implementation of Full access.
function usesManagedFullAccess(room: Room | undefined) {
  const runtime = room?.runtime;
  return room?.accessReview === "policy" && !!runtime?.fullAccess && !runtime.closing &&
    runtime.fullAccessMode === "auto" && runtime.permissionMode === "auto";
}

function liveMode(runtime: Runtime): ChatSettings["mode"] | null {
  const permission = runtime.permissionMode;
  if (permission === undefined) return;
  if (permission === "bypassPermissions") return "bypass";
  return permission !== "bypass" && is(ChatPermissionModeSchema, permission) ? permission : null;
}

function busy(runtime: Runtime) {
  return backgroundWork(runtime) || ownTurn(runtime);
}

// Background tasks the CLI runs: a restart ends them.
function backgroundWork(runtime: Runtime) {
  return runtime.backgroundLevel.size > 0 || runtime.backgroundOpen.size > 0;
}

// A turn the CLI runs on its own (a task's report, a Monitor event): a restart stops it.
function ownTurn(runtime: Runtime) {
  return !!runtime.wake || runtime.cliState === "running" || runtime.cliState === "requires_action";
}

function namesPrompt(frame: Record<string, unknown>, turn: Turn) {
  return turn.submitted && (frame.user_message_uuid === turn.commandId ||
    (Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.includes(turn.commandId)));
}

// The model a main-thread reply names: an assistant message, or the message_start of its stream.
function replyModel(frame: Record<string, unknown>) {
  const event = record(frame.event);
  const message = frame.type === "assistant" ? frame.message : event.type === "message_start" ? event.message : undefined;
  const model = label(record(message).model);
  return model && model !== "<synthetic>" ? model : undefined;
}

function sdkModel(settings: ChatSettings | undefined) {
  return settings?.model === "default" ? undefined : settings?.model;
}

function missingConversation(id: string) { return `No conversation found with session ID: ${id}`; }

function lifecycle(frame: Record<string, unknown>, commandId: string) {
  if (frame.type !== "command_lifecycle" || (frame.command_uuid !== commandId && frame.uuid !== commandId)) return;
  return typeof frame.state === "string" ? frame.state : undefined;
}
function count(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
}
function turnUsage(value: unknown): ChatUsage | undefined {
  const usage = record(value);
  const counts = {
    input: count(usage.input_tokens), output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens),
  };
  if (Object.values(counts).some((value) => value !== undefined)) return counts;
}
// The CLI's reason for blocking a prompt, as plain text: prompt_submit_outcome.reason (sent by claude
// 2.1.334 but not in the SDK types), else the typed content of a line above info level. Capped.
function blockReason(frame: Record<string, unknown>) {
  const reason = record(frame.prompt_submit_outcome).reason;
  const text = typeof reason === "string" ? reason
    // The content names the hook script ("[<path>]: ") and repeats the prompt ("Original prompt: …"); drop both.
    : frame.level !== "info" && typeof frame.content === "string"
      ? frame.content.split("\n\nOriginal prompt:")[0]!.replace(/^\[[^\]\n]*\]: /m, "") : "";
  const plain = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  // Count characters, not UTF-16 code units, so the cut never splits a surrogate pair.
  const chars = Array.from(plain);
  if (plain) return chars.length > REASON_CHARS ? `${chars.slice(0, REASON_CHARS - 1).join("")}…` : plain;
}

class PromptInput implements AsyncIterable<SDKUserMessage> {
  private next = Promise.withResolvers<{ message: SDKUserMessage; submitted(): false | void } | undefined>();
  private closed = false;

  push(message: SDKUserMessage, submitted: () => false | void) {
    if (!this.closed) this.next.resolve({ message, submitted });
  }

  close() {
    this.closed = true;
    this.next.resolve(undefined);
  }

  async *[Symbol.asyncIterator]() {
    while (!this.closed) {
      const input = await this.next.promise;
      if (!input || this.closed) return;
      this.next = Promise.withResolvers();
      if (input.submitted() !== false) yield input.message;
    }
  }
}
