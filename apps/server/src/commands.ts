import { CONTINUE_CUT, CONTINUE_REPORTS } from "./roles/texts.ts";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { safeParse } from "valibot";
import {
  CHAT_RESTART_REPORT_LIMIT, CLAUDE_CHAT_DEFAULT, cleanChatTitle, CONVERSATION_PLACEHOLDER_TITLE, CONTROL_FRAME_BYTES, RootSchema, statusToken, TERMINAL_FRAME_BYTES,
  type Agent, type ChatActivityFrame, type ChatProfile, type ChatSettings, type ChatView, type Command, type ErrorCode,
  type Grid, type MergeRequest, type PushOutcome, type PushRequest, type PushResponse, type Receipt, type ReviewResult, type ReviewSelection, type ReviewViewMode,
  type Session, type Status, type Terminal, type Worktree, type WorktreeChanges,
} from "../../../packages/contracts/src/index.ts";
import { HolderFault, matchingDescriptor, validateHolderInventory, type HolderInventory, type HolderProjection, type SpawnSpec, type TerminalTarget } from "./holder.ts";
import type { StateStore } from "./store.ts";
import { accountLoginShell, loginShell } from "./terminal-environment.ts";
import { signInShell } from "./sign-in-shell.ts";
import { createSession, isWithinWorkspace } from "./workspace.ts";
import {
  canonicalDirectory, createProjectDirectory, destinationError, initializeProjectGit, missingProjectFolder, projectDestination,
} from "./project-folders.ts";
import {
  checkWorktreeFolders, createWorktree, gitSafeArgs, keptWorktreeDetail, probeGit, readChanges, readReview, recoverWorktrees, removeWorktreeFolder, rollbackWorktree,
  WorktreeError,
  type CreatedWorktree, type GitProbe,
} from "./worktrees.ts";
import { ClaudeChats } from "./agents/claude/runtime.ts";
import { compatibilityNotice } from "./agents/claude/compatibility.ts";
import { CodexChats, type CodexOptions } from "./agents/codex/runtime.ts";
import { AcpChats, ACP_TEST_PROFILE } from "./agents/acp/runtime.ts";
import type { LaneService } from "./lanes/service.ts";
import { laneState } from "./lanes/report.ts";
import { countPushCommits, pushDestinationKey, readPushPreview, requestTarget, runPush, type PushPreview, type PushResult } from "./push.ts";
import { RequestStates } from "./request-state.ts";
import { RequestMerges } from "./merge.ts";
import { chatClock, type ChatClock, type ClaudePort } from "./agents/claude/port.ts";

const DAY_MS = 86_400_000;
const LIVE_TTL_MS = 300_000;
const FUTURE_MS = 120_000;
const CAPACITY = 32;
const TERMINAL_CHECK_MS = 3_000;
// How long shutdown waits for a running git worktree command before it aborts it.
const WORKTREE_GRACE_MS = 5_000;
const PUSH_PREVIEWS = 128;
const PUSH_PREVIEW_MS = 300_000;
type PushPreviewSlot = { session: string; worktreeId: string; laneId: string; expires: number; value: PushPreview; allowCreate: boolean };
type PushRun = { previews: Set<string>; session: string; signature: string; checkOnly: boolean; controller: AbortController; result: Promise<PushResult> };
type Durable = Extract<Command, { op: "session.open" | "session.close" | "terminal.open" | "agent.start" | "terminal.stop" | "agent.stop"
  | "chat.send" | "chat.restart" | "chat.configure" | "chat.fresh_context" | "project.set_lead" }>;
type Removal = Extract<Command, { op: "worktree.remove" }>;
type Live = Exclude<Command, Durable | Removal>;
type RecoverableAnswer = Extract<Live, { op: "question.answer" }>;
type Workspace = { projectRoot: string; worktreeRoot: string };
type TerminalLaunch = { name: string; role: string; profile: string; argv: readonly string[]; path?: string; identity?: boolean };
type ProjectCreation = { workspace: Workspace } | { receipt: Receipt };
type TerminalPlan = Pick<SpawnSpec, "argv" | "path"> & { agent?: Agent; identity?: boolean };
type Attempt = {
  receipt: Receipt; target?: Terminal; intent?: "start" | "stop"; spawn?: SpawnSpec;
  dispatch?: () => void; chatTitle?: string;
};
type LiveReceipt = { fingerprint: string; expiresAt: number; pending: Promise<Receipt>; receipt: Receipt };
export type CommandContext = {
  canControl(target: TerminalTarget, subscriptionId: number): boolean; isActive?(): boolean;
  signedInPage?: boolean;
  // Set by the lane service when it delivers a report.
  laneReport?: true;
  deliver?(): boolean;
  laneCloser?: string;
  // Lets a lane send consume its held ask in the same transaction as the send reservation.
  chatSent?(): void;
  // For a lane start (lanes/service.ts): `admit` is checked in the transaction that admits the command, after any
  // await, and `opened` writes the lane's link in the transaction that opens its chat, so no stop leaves one
  // without the other.
  admit?(): ErrorCode | undefined;
  opened?(result: NonNullable<Receipt["result"]>): void;
};
export type AgentProfile = { profileId: string; argv: readonly string[] };
type ClaudeTerminal = { executable: string; path?: string };
export interface AgentPort {
  // A structured send. Without it, agent.send is UNSUPPORTED_OPERATION: a Codex lane's port has none.
  send?(request: { agentId: string; generation: string; target: TerminalTarget; text: string }): Promise<void>;
  // Keyboard input a view wrote to a terminal (the user's unsent typing).
  typed?(terminalId: string, bytes: Uint8Array): void;
  observe?(consume: (agentId: string, generation: string, status: Status) => void): () => void;
}
export interface CommandOptions {
  agent?: AgentPort;
  claude?: ClaudePort;
  // A Codex chat runs on its own app server (agents/codex); absent, Codex chats are not offered.
  // `unavailable` says why Codex cannot run a chat here ("Codex not found", a version not supported yet).
  codexChat?: Omit<CodexOptions, "supported"> & { unavailable(): string | undefined };
  acpTest?: ConstructorParameters<typeof AcpChats>[0];
  chatClock?: ChatClock;
  chatRecoveryBlocked?(): boolean;
  // Tests only: runs before every chat workspace check, so a test can hold the check open or refuse it.
  chatWorkspaceGate?(root: string): Promise<boolean> | boolean;
  shell?: string;
  workspaceAllowed?(workspace: Workspace): boolean;
  resolveProfile?(role: string, override: string | undefined, workspace: Workspace): AgentProfile | undefined;
  claudeTerminal?(): Promise<ClaudeTerminal | undefined>;
  resolveClaudeExecutable?(): ClaudeTerminal | undefined;
  // A terminal agent's Lanehouse identity (lanes/identity.ts): the env values that point at its token file, and the
  // folder of the `lanehouse` command, put first on its PATH. Given only to a terminal that is a lane.
  agentIdentity?(agentId: string): { env: Record<string, string>; pathPrefix?: string };
  revokeAgentIdentity?(agentId: string): void;
  // Where New worktree chats get their folders. Without it, new_worktree is unsupported.
  worktreesRoot?: string;
  pushEnvironment?: Record<string, string>;
  requestEnvironment?: Record<string, string>;
  // Tests shorten the shutdown grace for git worktree commands.
  worktreeGraceMs?: number;
  // What a new Claude chat and lane start on, and what a lane flag left out takes: Lanehouse's default
  // unless given. Tests about other things pass {} to keep a new chat on Claude Code's own settings.
  claudeChatDefaults?: ChatSettings;
}
const CONVERSATION_PROFILE: ChatProfile = { id: "conversation", label: CONVERSATION_PLACEHOLDER_TITLE };
const CLAUDE_TERMINAL_PROFILE = { id: "first-chat", label: "Claude Code", role: "lead" } as const;
export const CODEX_CHAT_PROFILE = { id: "codex-chat", label: "Codex" } as const;
const CODEX_CANNOT_LEAD = "This Codex version cannot be told its role in an open chat. Update Codex, then try again.";

const reject = (code: ErrorCode): Receipt => ({ status: "rejected", code });
const unknown = (): Receipt => ({ status: "outcome_unknown", code: "OUTCOME_UNKNOWN" });
const applied = (result?: Receipt["result"]): Receipt => result ? { status: "applied", result } : { status: "applied" };

export class CommandService {
  private shellArgv?: readonly [string, "-l"];
  private terminalCheck?: Promise<ClaudeTerminal | undefined>;
  private readonly live = new Map<string, LiveReceipt>();
  private readonly scheduled = new Set<string>();
  private readonly legacyRecoveries = new Map<string, Promise<Receipt>>();
  private liveTimeFloor = 0;
  private onlineEpoch?: string;
  private work = Promise.resolve();
  private closed = false;
  private readonly unobserve?: () => void;
  private readonly unholder: () => void;
  private readonly conversations?: ClaudeChats;
  private readonly codexChats?: CodexChats;
  private readonly acpChats?: AcpChats;
  // At most one folder operation per command ID, with the args it was started with.
  private readonly worktreeWork = new Map<string, { signature: string; done: Promise<Receipt> }>();
  // Aborts running git worktree commands once the shutdown grace has passed.
  private readonly gitAbort = new AbortController();
  private readonly pushPreviews = new Map<string, PushPreviewSlot>();
  private readonly pushes = new Map<string, PushRun>();
  private readonly pushed = new Map<string, { commit: string; target: string; session: string; outcome: PushOutcome }>();
  readonly requests: RequestStates;
  readonly merges = new RequestMerges();
  private readonly mergeStop = new AbortController();
  // Chats whose worktree folder a Remove worktree run is deleting right now.
  private readonly removingSessions = new Set<string>();
  // Worktree folders being removed or rolled back; no chat opens on or under them meanwhile.
  private readonly removingFolders = new Set<string>();
  private readonly stateRoot: string;

  constructor(
    private readonly store: StateStore, private readonly holder: HolderProjection,
    private readonly launchId: string, private readonly options: CommandOptions = {},
  ) {
    this.stateRoot = realpathSync(store.directory);
    const env = options.requestEnvironment ?? options.pushEnvironment ?? process.env;
    this.requests = new RequestStates(store.directory, env, () => store.lanes.rows().flatMap((lane) => {
      const tree = store.get("worktree", lane.worktreeId);
      const workspace = this.workspaceFor(lane.projectId, lane.worktreeId);
      if (!tree || (tree.origin === "lanehouse" && tree.state !== "ready") || !workspace || !this.workspaceAllowed(workspace) ||
          this.removingFolder(workspace)) return [];
      return [{ id: lane.id, turn: store.get("agent", lane.id)?.activeTurnId, readOnly: tree.origin !== "lanehouse",
        resolve: (signal: AbortSignal) => requestTarget(tree, workspace.projectRoot, env, signal) }];
    }));
    if (options.claude) this.conversations = new ClaudeChats(store, options.claude, options.chatClock ?? chatClock,
      (target) => this.chatWorkspace(target), async (root) => (await options.chatWorkspaceGate?.(root) ?? true) &&
        (await canonicalDirectory(root).catch(() => undefined)) === root,
      options.chatRecoveryBlocked, (sessionId) => this.removingSessions.has(sessionId), () => this.laneCards?.settle());
    const codex = options.codexChat;
    if (codex) this.codexChats = new CodexChats(store, options.chatClock ?? chatClock, (target) => this.chatWorkspace(target),
      async (root) => (await options.chatWorkspaceGate?.(root) ?? true) && (await canonicalDirectory(root).catch(() => undefined)) === root,
      { ...codex, get command() { return codex.command; }, supported: () => !codex.unavailable() },
      options.chatRecoveryBlocked, (sessionId) => this.removingSessions.has(sessionId),
      () => this.laneCards?.settle(), (id) => this.chats(id), options.revokeAgentIdentity);
    if (options.acpTest) this.acpChats = new AcpChats(options.acpTest, store, options.chatClock ?? chatClock, (target) => this.chatWorkspace(target),
      async (root) => (await options.chatWorkspaceGate?.(root) ?? true) && (await canonicalDirectory(root).catch(() => undefined)) === root,
      options.chatRecoveryBlocked, (sessionId) => this.removingSessions.has(sessionId));
    this.unholder = holder.subscribe(() => this.resumeStops());
    this.resumeStops();
    this.unobserve = options.agent?.observe?.((id, generation, status) => {
      if (!this.closed) this.holder.observeAgent(id, generation, status);
    });
  }

  async close() {
    this.closed = true;
    this.mergeStop.abort();
    this.merges.expire(() => false);
    this.unholder();
    this.unobserve?.();
    await Promise.all(this.legacyRecoveries.values());
    this.live.clear();
    for (const run of this.pushes.values()) run.controller.abort();
    await Promise.allSettled([...this.pushes.values()].map(({ result }) => result));
    await this.settleWorktreeWork();
    // Side by side, so their time limits do not add up.
    await Promise.all([this.codexChats?.close(), this.conversations?.close(), this.acpChats?.close()]);
  }

  /**
   * Shutdown waits for New worktree and Remove worktree runs, so none is left `creating` and the database
   * stays open until each has written its outcome. After the grace period git is aborted and the run rolls back.
   */
  private async settleWorktreeWork() {
    const runs = () => [...this.worktreeWork.values()].map(({ done }) => done.catch(() => undefined));
    if (!this.worktreeWork.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, this.options.worktreeGraceMs ?? WORKTREE_GRACE_MS); });
    await Promise.race([Promise.all(runs()), grace]);
    clearTimeout(timer);
    this.gitAbort.abort();
    while (this.worktreeWork.size) await Promise.all(runs());
  }

  async recover() {
    await Promise.all([this.conversations?.recover(), this.codexChats?.recover(), this.acpChats?.recover(),
      recoverWorktrees(this.store, this.claimFolder).then(() => checkWorktreeFolders(this.store)).catch(() => undefined)]);
    await Promise.all(this.store.conversations.legacyHandoffs().map(({ agentId }) => {
      const agent = this.store.get("agent", agentId);
      if (agent) return this.retryLegacy({ agentId, sessionId: agent.sessionId });
    }));
  }

  private retryLegacy(target: { sessionId: string; agentId: string }) {
    if (!this.chatWorkspace(target)) return Promise.resolve(reject("NOT_FOUND"));
    const pending = this.legacyRecoveries.get(target.agentId);
    if (pending) return pending;
    const attempt = this.restoreLegacy(target).catch(() => reject("UNAVAILABLE"))
      .finally(() => this.legacyRecoveries.delete(target.agentId));
    this.legacyRecoveries.set(target.agentId, attempt);
    return attempt;
  }

  private async restoreLegacy(target: { sessionId: string; agentId: string }) {
    const legacy = this.store.conversations.handoff(target.agentId);
    if (!legacy) return applied();
    const terminal = this.store.get("terminal", legacy.terminalId);
    if (!terminal || terminal.id !== legacy.terminalId || terminal.agentId || terminal.sessionId !== target.sessionId ||
        !Number.isSafeInteger(terminal.spawnOrdinal) || terminal.spawnOrdinal < 1 ||
        terminal.worktreeId !== this.chatWorkspace(target)?.agent.worktreeId) return reject("UNAVAILABLE");
    const exit = terminal.exit;
    const alreadyStopped = terminal.lifecycle === "exited" && exit && !exit.cleanupFailed &&
      (exit.reason === "start_failed" || exit.reason === "inventory_missing" ||
        (!exit.reason && (exit.code !== undefined || exit.signal !== undefined)));
    if (!alreadyStopped) {
      // The old server changed the stage before sending spawn. Opening could never reach the holder.
      if (legacy.stage === "opening") this.store.write(() => this.holder.finishLegacyTerminal(terminal, "start_failed"));
      else if (!await this.stopLegacyTerminal(terminal)) return reject("UNAVAILABLE");
    }
    if (this.closed || !this.chatWorkspace(target)) return reject("UNAVAILABLE");
    try {
      await this.chats(target.agentId)?.restoreLegacy(target);
    } finally {
      if (!this.closed) this.store.write(() => this.store.conversations.endHandoff(terminal.id));
    }
    return applied();
  }

  private async stopLegacyTerminal(terminal: Terminal) {
    const port = this.holder.port;
    if (!port) return false;
    const snapshot = validateHolderInventory(await port.inventory());
    if (snapshot?.epoch !== terminal.holderEpoch || this.closed) return false;
    const identity = { terminalId: terminal.id, holderEpoch: terminal.holderEpoch };
    const cwd = this.store.get("worktree", terminal.worktreeId)?.root;
    const find = (rows: HolderInventory["terminals"]) => rows.find((row) => row.terminalId === terminal.id);
    const before = find(snapshot.terminals);
    if (!cwd) return false;
    if (!before) {
      // A future ordinal might still be queued. An admitted terminal missing from its own holder is gone.
      if (terminal.spawnOrdinal > snapshot.admittedThrough || terminal.exit?.cleanupFailed ||
          snapshot.terminals.some(({ spawnOrdinal }) => spawnOrdinal === terminal.spawnOrdinal)) return false;
      this.store.write(() => this.holder.finishLegacyTerminal(terminal, "inventory_missing"));
      return true;
    }
    if (!matchingDescriptor(before, terminal) || before.cwd !== cwd) return false;
    const stopped = before.lifecycle === "exited" ? before
      : await port.stop(identity) ?? find(validateHolderInventory(await port.inventory())?.terminals ?? []);
    if (this.closed || !stopped || !matchingDescriptor(stopped, terminal) || stopped.cwd !== cwd ||
        stopped.lifecycle !== "exited" || !stopped.exit) return false;
    // Keep a known cleanup failure even if the exited descriptor is later evicted.
    this.store.write(() => this.holder.apply(terminal, stopped));
    return !stopped.exit.cleanupFailed;
  }

  async startingProject(root: string) {
    if (!safeParse(RootSchema, root).success) return;
    const workspace = await prepareWorkspace({ projectRoot: root });
    if (this.closed || typeof workspace === "string" || !this.workspaceAllowed(workspace)) return;
    return workspace.projectRoot;
  }

  // The lane service, which is built on this one: the Start a lane card's commands go to it.
  laneCards?: Pick<LaneService, "startCard" | "discardDraft" | "userWrote" | "settle" | "lastCommits" | "dirtyAtDone" | "leadActivity" | "closedChat" | "restartBatches" | "restartPrompt" | "claimRestart">;

  chatLeadAnswer(target: Parameters<ClaudeChats["answer"]>[0], allowed: () => boolean) {
    return this.chats(target.agentId)?.answer(target, allowed) ?? reject("UNSUPPORTED_OPERATION");
  }

  chatStopping(agentId: string) {
    return this.chats(agentId)?.stoppingTurn(agentId);
  }

  // The chat agents the + menu lists: Claude when it is available, and Codex when this server runs Codex chats,
  // greyed with its reason when it cannot start one.
  chatProfiles(): ChatProfile[] {
    const unavailable = this.options.codexChat?.unavailable();
    const claudeMissing = this.options.resolveClaudeExecutable && !this.options.resolveClaudeExecutable();
    const models = this.codexChats?.listedModels();
    const listed = this.conversations?.listedModels();
    return [...(claudeMissing ? [{ ...CONVERSATION_PROFILE, unavailable: "Claude Code not found" }]
      : this.options.claude?.available() ? [{ ...CONVERSATION_PROFILE, ...(listed && { models: listed }) }] : []),
      ...(this.options.codexChat ? [{ ...CODEX_CHAT_PROFILE, ...(unavailable && { unavailable }), ...(models && { models }),
        ...(this.options.codexChat.nativePlan?.() && { nativePlan: true as const }),
        ...(this.codexChats?.unavailableModes && { unavailableModes: this.codexChats.unavailableModes }) }] : [])];
  }

  cliCompatibilityNotices(profiles: readonly ChatProfile[]) {
    const notices = this.conversations?.compatibilityNotices() ?? [];
    const reason = profiles.find(({ id }) => id === CODEX_CHAT_PROFILE.id)?.unavailable;
    if (reason && !["Checking Codex…", "Codex not found", "Could not check Codex"].includes(reason)) {
      notices.push(compatibilityNotice("codex:" + reason, reason));
    }
    return notices;
  }

  private chats(agentId: string | undefined) {
    const profile = agentId && this.store.get("agent", agentId)?.profile;
    if (profile === ACP_TEST_PROFILE) return this.acpChats;
    return profile === CODEX_CHAT_PROFILE.id ? this.codexChats : this.conversations;
  }

  // Claude's fresh-context actions must not reach another driver.
  private claudeChats(agentId: string) {
    const chats = this.chats(agentId);
    return chats === this.conversations ? this.conversations : undefined;
  }

  private anyChatBusy(sessionId: string) {
    return !!(this.conversations?.busy(sessionId) || this.codexChats?.busy(sessionId) || this.acpChats?.busy(sessionId));
  }

  chatView(target: { sessionId: string; agentId: string; watchId: string }): ChatView | undefined {
    const view = this.chats(target.agentId)?.view(target);
    const cut = this.store.conversations.restartCut(target.agentId);
    const batch = this.laneCards?.restartBatches().get(target.agentId)?.slice(0, CHAT_RESTART_REPORT_LIMIT);
    return view && (cut || batch?.length) ? { ...view, restart: { cut, reports: batch?.[0]?.id, reportLanes: batch?.map(({ laneId }) => laneId) } } : view;
  }

  chatLaneApprovals(target: { sessionId: string; agentId: string }) {
    return this.chats(target.agentId)?.laneApprovals(target) ?? [];
  }

  runningChatMode(agentId: string, atLaneStart = false) {
    return this.chats(agentId)?.runningMode(agentId, atLaneStart);
  }

  canInheritFullAccess(agentId: string) {
    return this.chats(agentId)?.canInheritFullAccess(agentId) ?? false;
  }

  private commandCatalogDriver(agentId: string) {
    return this.store.get("agent", agentId)?.profile === CODEX_CHAT_PROFILE.id ? this.codexChats : this.claudeChats(agentId);
  }

  chatCommandCatalog(target: Parameters<ClaudeChats["commandCatalog"]>[0]) {
    return this.commandCatalogDriver(target.agentId)?.commandCatalog(target);
  }

  verifyChatCommandTarget(target: Parameters<ClaudeChats["verifyCommandTarget"]>[0]) {
    return this.commandCatalogDriver(target.agentId)?.verifyCommandTarget(target);
  }

  requestChatCommands(target: Parameters<ClaudeChats["requestCommands"]>[0], order: number, refresh?: boolean) {
    this.commandCatalogDriver(target.agentId)?.requestCommands(target, order, refresh);
  }

  pumpChatCommands() {
    this.conversations?.pumpCommands();
  }

  unwatchChat(target: { agentId: string; watchId: string }) {
    this.chats(target.agentId)?.unwatch(target);
  }

  unwatchChatCommands(target: Parameters<ClaudeChats["unwatchCommands"]>[0]) {
    this.conversations?.unwatchCommands(target);
    this.codexChats?.unwatchCommands(target);
  }

  chatPage(target: { sessionId: string; agentId: string; watchId: string; before: string }) {
    return this.chats(target.agentId)?.historyPage(target);
  }

  chatApprovalDetail(target: Parameters<ClaudeChats["approvalDetail"]>[0]) {
    return this.chats(target.agentId)?.approvalDetail(target);
  }

  chatStepOutput(...args: Parameters<ClaudeChats["stepOutput"]>) {
    return this.chats(args[0].agentId)?.stepOutput(...args);
  }

  chatHelpers(...args: Parameters<ClaudeChats["helperDetails"]>) {
    return this.chats(args[0].agentId)?.helperDetails(...args);
  }

  chatPeek(target: { sessionId: string; agentId: string }) {
    return this.chats(target.agentId)?.peek(target);
  }

  chatTasks(agentId: string) {
    return this.chats(agentId)?.liveTasks(agentId);
  }

  chatActivity(): ChatActivityFrame {
    const tasks = [...this.conversations?.taskActivity() ?? [], ...this.codexChats?.taskActivity() ?? []];
    const commits = this.laneCards?.lastCommits() ?? [];
    const dirty = [...this.laneCards?.dirtyAtDone ?? []];
    const leadAsks = this.laneCards?.leadActivity() ?? [];
    const restartCuts = this.store.conversations.restartCuts();
    const restartReports = [...this.laneCards?.restartBatches().keys() ?? []];
    const paused = [...this.conversations?.pausedQueues() ?? [], ...this.codexChats?.pausedQueues() ?? [], ...this.acpChats?.pausedQueues() ?? []];
    return {
      type: "chat.activity", active: [...this.conversations?.activity() ?? [], ...this.codexChats?.activity() ?? [], ...this.acpChats?.activity() ?? []],
      ...(tasks.length && { tasks }), ...(commits.length && { commits }), ...(paused.length && { paused }), ...(dirty.length && { dirty }),
      ...(leadAsks.length && { leadAsks }),
      ...(restartCuts.length && { restartCuts }), ...(restartReports.length && { restartReports }),
    };
  }

  chatLastReply(target: Parameters<ClaudeChats["lastReply"]>[0]) {
    return this.chats(target.agentId)?.lastReply(target);
  }

  // Whether this chat's turn ended for a cause nobody chose (a failure, or a restart cut), as far as this launch knows.
  chatUnexpectedEnd(agentId: string, turnId: string) {
    return this.chats(agentId)?.unexpectedEnd(agentId, turnId);
  }

  claudeLaneCapacity() {
    return this.conversations?.laneCapacity();
  }

  async discardLaneWorktree(worktreeId: string) {
    const worktree = this.store.get("worktree", worktreeId);
    const project = worktree && this.store.get("project", worktree.projectId);
    if (!worktree || !project || !await rollbackWorktree(this.store, worktree, project.root, { claimFolder: this.claimFolder }).catch(() => false)) {
      return false;
    }
    const row = this.store.get("worktree", worktreeId);
    if (row) this.store.write(() => this.store.put({ entity: "worktree", value: { ...row, state: "removed" } }));
    return true;
  }

  laneSettings(leadAgentId: string, wanted: Parameters<ClaudeChats["laneSettings"]>[1], agent: "claude" | "codex" = "claude") {
    if (agent === "codex") return this.codexChats?.laneSettings(wanted) ?? "Codex chats are not available here";
    return this.conversations?.laneSettings(leadAgentId, wanted, this.claudeChatDefaults())
      ?? "Claude is unavailable, so a lane's model and effort cannot be checked";
  }

  async readLaneModels(leadAgentId: string) {
    await this.conversations?.readLaneModels(leadAgentId);
  }

  private claudeChatDefaults(): ChatSettings {
    return this.options.claudeChatDefaults ?? CLAUDE_CHAT_DEFAULT;
  }

  laneOpened(...args: Parameters<ClaudeChats["laneOpened"]>) {
    this.conversations?.laneOpened(...args);
  }

  codexLaneSignedOut(target: { agentId: string; sessionId: string }) {
    return this.codexChats?.laneSignedOut(target);
  }

  laneDrafts(agentId: string) {
    return this.chats(agentId)?.laneDrafts(agentId) ?? [];
  }

  setLaneDrafts(...args: Parameters<ClaudeChats["setLaneDrafts"]>) {
    return this.chats(args[0])?.setLaneDrafts(...args) ?? false;
  }

  chatBusy(sessionId: string) {
    return this.anyChatBusy(sessionId);
  }

  get updateBusy() {
    const chats = this.store.conversations;
    return !!(chats.pending().length || chats.pendingFresh().length || chats.queuedChats().length ||
      chats.legacyHandoffs().length || this.chatActivity().tasks?.length || this.worktreeWork.size ||
      this.pushes.size || this.merges.busy);
  }

  // That a lane's report waits, in the chat that hears it. False when that chat cannot show it now.
  chatNotice(target: { sessionId: string; agentId: string }, text: string) {
    return this.chats(target.agentId)?.laneNotice(target, text) ?? false;
  }

  // What Lanehouse committed for a Codex lane, in that lane's own chat.
  chatCommitNotice(target: { sessionId: string; agentId: string }, text: string) {
    this.codexChats?.laneNotice(target, text, true);
  }

  status(commandId: string): Receipt | undefined {
    const id = commandId.toLowerCase();
    const saved = this.store.receipt(id);
    const now = Math.max(Date.now(), this.store.head().receiptTimeFloor);
    if (saved && (saved.receipt.status === "accepted" || saved.expiresAt > now)) return saved.receipt;
    const live = this.live.get(id);
    if (live && live.expiresAt > Math.max(now, this.liveTimeFloor)) return live.receipt;
  }

  async run(command: Command, context: CommandContext): Promise<Receipt> {
    const id = command.commandId.toLowerCase();
    const issued = uuidTime(id);
    if (issued === undefined) return reject("INVALID_COMMAND");
    if (this.closed) return reject("UNAVAILABLE");
    if (command.op === "agent.start" && this.protocolSession(command.args.sessionId)) return reject("FORBIDDEN");
    if (command.op !== "chat.retry_legacy_terminal" && "agentId" in command.args &&
        "sessionId" in command.args && this.store.conversations.handoff(command.args.agentId)) return reject("SESSION_BUSY");
    if (this.pageAccessChoice(command) && (!context.signedInPage || context.isActive?.() === false)) return reject("FORBIDDEN");
    if (command.op === "session.open" && command.args.workspace?.kind === "new_project") {
      if (!context.signedInPage || context.isActive?.() !== true) return reject("FORBIDDEN");
      if (command.serverLaunchId !== this.launchId) return reject("WRONG_LAUNCH");
    }
    try {
      if (command.op === "worktree.remove") return await this.tracked(command, id, () => this.removeWorktree(command, id, issued, context.laneCloser));
      if (command.op === "question.answer" && (this.store.receipt(id) || this.chats(command.args.agentId)?.hasRecoveredQuestion(command.args))) {
        if (command.serverLaunchId !== this.launchId) return reject("WRONG_LAUNCH");
        return await this.runDurable(command, id, issued, context);
      }
      return isDurable(command)
        ? await this.runDurable(command, id, issued, context)
        : await this.runLive(command, id, issued, context);
    } catch {
      return reject("INTERNAL");
    }
  }

  private async runDurable(command: Durable | RecoverableAnswer, id: string, issued: number, context: CommandContext): Promise<Receipt> {
    if (command.op !== "session.open" || !command.args.workspace || command.args.workspace.kind === "local") {
      return this.reserveDurable(command, id, issued, context);
    }
    // A run with the same args waits for the one in flight and then reads its receipt. Other args are
    // refused at once, so they never see that run's worktree. After it ends, createWorktree reuses a row left
    // without a receipt only for the same project and chat name.
    const signature = fingerprint(command);
    const pending = this.worktreeWork.get(id);
    if (pending) {
      if (pending.signature !== signature) return reject("COMMAND_ID_CONFLICT");
      await pending.done.catch(() => undefined);
      return this.runDurable(command, id, issued, context);
    }
    if (this.store.receipt(id)) return this.reserveDurable(command, id, issued, context);
    const done = this.reserveDurable(command, id, issued, context);
    this.worktreeWork.set(id, { signature, done });
    try {
      return await done;
    } finally {
      this.worktreeWork.delete(id);
    }
  }

  private async reserveDurable(command: Durable | RecoverableAnswer, id: string, issued: number, context: CommandContext): Promise<Receipt> {
    const signature = fingerprint(command);
    const project = command.op === "session.open" && command.args.workspace?.kind === "new_project" && !this.store.receipt(id)
      ? await this.newProject(command, id, issued, context) : undefined;
    const createdFolder = project && "workspace" in project ? project.workspace : undefined;
    const keptProject = createdFolder || (project && "receipt" in project && project.receipt.result?.projectRoot);
    const withCreatedFolder = (receipt: Receipt): Receipt => createdFolder && receipt.status === "rejected"
      ? { ...receipt, result: { projectRoot: createdFolder.projectRoot } } : receipt;
    let prepared = project ? createdFolder : command.op === "session.open" ? await prepareWorkspace(command.args) : undefined;
    let made: CreatedWorktree | Receipt | undefined;
    if (command.op === "session.open" && command.args.workspace?.kind === "new_worktree" && !this.store.receipt(id)) {
      // Refuse what the reservation would refuse before git runs, so no worktree is made for it.
      const early = this.admission(id, issued) ?? (this.removingFolder(prepared) ? "SESSION_BUSY" : undefined);
      if (early) return reject(early);
      made = await this.newWorktree(command, prepared);
    }
    if (made && "worktree" in made && typeof prepared === "object") {
      prepared = { projectRoot: prepared.projectRoot, worktreeRoot: made.worktree.root };
    }
    const terminal = command.op !== "session.open" || typeof prepared === "string" ? undefined
      : command.args.profile === CLAUDE_TERMINAL_PROFILE.id ? await this.checkClaudeTerminal() : undefined;
    const fresh = command.op === "chat.fresh_context" && command.serverLaunchId === this.launchId && !this.store.receipt(id)
      ? await this.claudeChats(command.args.agentId)?.checkFreshContext(command.args) : undefined;
    const recoveredAnswer = command.op === "question.answer" && !this.store.receipt(id)
      ? await this.chats(command.args.agentId)?.checkRecoveredAnswer(command.args) : undefined;
    if (command.op === "chat.configure" && !this.store.receipt(id) && command.serverLaunchId === this.launchId) {
      if (context.isActive?.() === false) return reject("FORBIDDEN");
      const expired = this.admission(id, issued);
      if (expired) return reject(expired);
    }
    if (this.closed) return this.undoWorktree(made, prepared, withCreatedFolder(reject("UNAVAILABLE")));
    // Nothing new starts in a chat whose folder Remove worktree is deleting.
    if (command.op !== "session.close" && "sessionId" in command.args &&
        typeof command.args.sessionId === "string" && this.removingSessions.has(command.args.sessionId)) {
      return reject("SESSION_BUSY");
    }
    // Nor does a chat open on that folder, even when the worktree's own chat is already closed.
    if (command.op === "session.open" && !this.store.receipt(id) && this.removingFolder(prepared)) {
      return this.undoWorktree(made, prepared, withCreatedFolder(reject("SESSION_BUSY")));
    }
    if (command.op === "project.set_lead" && context.isActive?.() === false) return reject("NOT_READY");
    // Publish chat view changes alongside their committed roster updates.
    const dispatchOnCommit = command.op === "chat.send" || command.op === "chat.restart" || command.op === "chat.configure";
    const write = () => this.store.write(() => {
      const { time, full } = this.store.admitReceipt(Date.now());
      const prior = this.store.receipt(id);
      if (prior) return { receipt: prior.fingerprint === signature ? prior.receipt : reject("COMMAND_ID_CONFLICT") };
      if (this.live.has(id)) return { receipt: reject("COMMAND_ID_CONFLICT") };
      if (issued > time + FUTURE_MS || issued + DAY_MS <= time) return { receipt: reject("COMMAND_ID_EXPIRED") };
      if (full) return { receipt: reject("CAPACITY") };
      const refused = (command.op === "chat.configure" || command.op === "chat.restart" || this.pageAccessChoice(command) || (context.signedInPage && command.op === "session.open")) &&
        context.isActive?.() === false ? "FORBIDDEN" : context.admit?.();
      // A page that goes away after an explicit create can reconnect and learn that the folder was kept.
      if (refused && !keptProject) return { receipt: reject(refused) };
      const attempt: Attempt = project && "receipt" in project ? project
        : refused ? { receipt: reject(refused) }
        : command.op === "question.answer"
        ? this.chats(command.args.agentId)?.reserveRecoveredAnswer(command.args, id, recoveredAnswer) ?? { receipt: reject("UNSUPPORTED_OPERATION") }
        : made && !("worktree" in made) ? { receipt: made }
        : this.reserve(command, prepared, terminal, fresh, context);
      attempt.receipt = withCreatedFolder(attempt.receipt);
      // A terminal session (Claude Code, a Codex lane) is opened when its spawn is accepted.
      const opened = attempt.receipt.status === "applied" ||
        (command.op === "session.open" && attempt.receipt.status === "accepted" && !!attempt.receipt.result?.sessionId);
      if (made && "worktree" in made && opened) {
        attempt.receipt.result = { ...attempt.receipt.result, worktreeId: made.worktree.id };
      }
      if (command.op === "session.open" && opened && attempt.receipt.result) {
        context.opened?.(attempt.receipt.result);
      }
      if ((command.op === "chat.send" || command.op === "question.answer") && attempt.receipt.status === "accepted") context.chatSent?.();
      this.store.saveReceipt({
        id, fingerprint: signature, expiresAt: issued + DAY_MS,
        terminalId: attempt.target?.id, intent: attempt.intent, receipt: attempt.receipt, chatTitle: attempt.chatTitle,
      });
      return attempt;
    }, dispatchOnCommit ? (attempt: Attempt) => attempt.dispatch?.() : undefined);
    let result: Attempt;
    try {
      const claude = command.op === "chat.configure" && command.serverLaunchId === this.launchId && !this.store.receipt(id)
        ? this.claudeChats(command.args.agentId) : undefined;
      result = claude && command.op === "chat.configure" ? await claude.closeForAccessChange(command.args, write) : write();
    } catch {
      // A write that throws (a lane's link insert, say) rolled back, so the chat never opened
      // in the folder this command made; undo it like any refused open, then report the failure as before.
      return this.undoWorktree(made, prepared, withCreatedFolder(reject("INTERNAL")));
    }
    if (result.intent && result.target) {
      this.schedule(id, result.intent, result.target, result.spawn);
    }
    if (!dispatchOnCommit) result.dispatch?.();
    const receipt = await this.undoWorktree(made, prepared, withCreatedFolder(result.receipt));
    if (receipt !== result.receipt) this.store.write(() => {
      const saved = this.store.receipt(id);
      if (saved?.fingerprint === signature && saved.receipt.status === "rejected") this.store.saveReceipt({ ...saved, receipt });
    });
    if (command.op === "session.close" && result.receipt.status === "applied") {
      await this.conversations?.forget(command.args.sessionId);
      await this.codexChats?.forget(command.args.sessionId);
      await this.acpChats?.forget(command.args.sessionId);
    }
    return receipt;
  }

  /** The checks the reservation makes before a receipt is saved, run without reserving anything. */
  private admission(id: string, issued: number): ErrorCode | undefined {
    if (this.closed) return "UNAVAILABLE";
    if (this.live.has(id)) return "COMMAND_ID_CONFLICT";
    const { time, full } = this.store.write(() => this.store.admitReceipt(Date.now()));
    if (issued > time + FUTURE_MS || issued + DAY_MS <= time) return "COMMAND_ID_EXPIRED";
    if (full) return "CAPACITY";
  }

  private async newProject(command: Extract<Durable, { op: "session.open" }>, id: string, issued: number,
    context: CommandContext): Promise<ProjectCreation> {
    const { projectRoot, workspace, profile } = command.args;
    if (workspace?.kind !== "new_project") return { receipt: reject("INVALID_COMMAND") };
    const destination = await projectDestination(projectRoot, this.projectDestinationAllowed);
    if (destination.reason) return { receipt: reject(destinationError[destination.reason]) };
    if (destination.root !== workspace.confirmedRoot) return { receipt: reject("PROJECT_PATH_CHANGED") };
    const prepared = { projectRoot: destination.root, worktreeRoot: destination.root };
    const existing = this.store.receipt(id);
    if (existing) return { receipt: existing.fingerprint === fingerprint(command) ? existing.receipt : reject("COMMAND_ID_CONFLICT") };
    const early = this.admission(id, issued) ?? (this.removingFolder(prepared) ? "SESSION_BUSY" : undefined) ?? context.admit?.();
    if (early) return { receipt: reject(early) };
    if (!context.signedInPage || context.isActive?.() !== true) return { receipt: reject("FORBIDDEN") };
    const unavailable = this.conversationAdmission(profile);
    if (unavailable) return { receipt: reject(unavailable) };
    const problem = await createProjectDirectory(destination.root);
    if (problem) return { receipt: reject(problem) };
    if (!await initializeProjectGit(destination.root, this.gitAbort.signal).catch(() => false)) {
      return { receipt: { ...reject("PROJECT_SETUP_FAILED"), result: { projectRoot: destination.root } } };
    }
    return { workspace: prepared };
  }

  /** The worktree is made when Start chat is pressed, before the chat's receipt is written. */
  private async newWorktree(command: Extract<Durable, { op: "session.open" }>,
    workspace: Workspace | ErrorCode | undefined): Promise<CreatedWorktree | Receipt> {
    if (typeof workspace === "string") return reject(workspace);
    if (!workspace || !this.workspaceAllowed(workspace)) return reject("FORBIDDEN");
    const { profile, title } = command.args;
    // A Codex chat (and a Codex lane, which is one) opens in a new worktree as a Claude chat does.
    const codexChat = profile === CODEX_CHAT_PROFILE.id && !!this.codexChats;
    if (!this.options.worktreesRoot || (!codexChat && (profile !== CONVERSATION_PROFILE.id || !this.conversations))) {
      return reject("UNSUPPORTED_OPERATION");
    }
    if (codexChat ? this.options.codexChat?.unavailable() : !this.options.claude?.available()) return reject("UNAVAILABLE");
    if (this.store.sessionCount() >= CAPACITY) return reject("CAPACITY");
    try {
      return await createWorktree(this.store, {
        projectRoot: workspace.projectRoot, worktreesRoot: this.options.worktreesRoot, commandId: command.commandId.toLowerCase(), name: title,
        signal: this.gitAbort.signal, claimFolder: this.claimFolder,
      });
    } catch (error) {
      if (!(error instanceof WorktreeError)) return reject("INTERNAL");
      return error.detail ? { ...reject(error.code), detail: error.detail } : reject(error.code);
    }
  }

  /**
   * A rejected chat never ran in its new folder, so undo what this command created. Only the run
   * that owns the command ID gets here with a worktree; a ready row adopted after a restart is kept.
   */
  private async undoWorktree(made: CreatedWorktree | Receipt | undefined, prepared: Workspace | ErrorCode | undefined,
    receipt: Receipt): Promise<Receipt> {
    if (made && "worktree" in made && made.created && receipt.status === "rejected" && typeof prepared === "object") {
      const removed = await rollbackWorktree(this.store, made.worktree, prepared.projectRoot, { claimFolder: this.claimFolder }).catch(() => false);
      const detail = removed ? undefined : keptWorktreeDetail(made.worktree.checkout, receipt.detail);
      if (detail) return { ...receipt, detail };
    }
    return receipt;
  }

  /** As for New worktree, one run per command ID; a retry with the same args waits and reads its receipt. */
  private async tracked(command: Removal, id: string, work: () => Promise<Receipt>): Promise<Receipt> {
    const signature = fingerprint(command);
    const pending = this.worktreeWork.get(id);
    if (pending) {
      if (pending.signature !== signature) return reject("COMMAND_ID_CONFLICT");
      await pending.done.catch(() => undefined);
      return this.tracked(command, id, work);
    }
    const done = work();
    this.worktreeWork.set(id, { signature, done });
    try {
      return await done;
    } finally {
      this.worktreeWork.delete(id);
    }
  }

  /**
   * Remove worktree…: only rows Lanehouse created. Git runs before anything is
   * written; only after it succeeds does one write close the chat, mark the row `removed` and save the
   * receipt. The branch is never touched. Refusals are not saved, so a retry runs the checks again.
   */
  private async removeWorktree(command: Removal, id: string, issued: number, laneCloser?: string): Promise<Receipt> {
    const signature = fingerprint(command);
    const saved = this.store.receipt(id);
    if (saved) return saved.fingerprint === signature ? saved.receipt : reject("COMMAND_ID_CONFLICT");
    const early = this.admission(id, issued);
    if (early) return reject(early);
    const { worktreeId, force = false, sessionId } = command.args;
    const worktree = this.store.get("worktree", worktreeId);
    if (!worktree) return reject("NOT_FOUND");
    if (worktree.origin !== "lanehouse" || (worktree.state !== "ready" && worktree.state !== "missing")) {
      return reject("UNSUPPORTED_OPERATION");
    }
    const workspace = this.workspaceFor(worktree.projectId, worktree.id);
    if (!workspace || !this.workspaceAllowed(workspace)) return reject("FORBIDDEN");
    const busy = (sessionId: string) => this.anyChatBusy(sessionId) ||
      this.store.activeTerminals().some((terminal) => terminal.sessionId === sessionId);
    const folder = worktree.checkout ?? worktree.root;
    const open = this.store.openSessionsIn(folder);
    const own = open.filter((session) => session.worktreeId === worktree.id);
    // Close names its chat. Checked in the same synchronous step as the claim below, so a chat closed in
    // another window cannot turn this into a removal from under a different chat on the same row.
    if (sessionId !== undefined && !own.some(({ id }) => id === sessionId)) return reject("NOT_FOUND");
    // A removal that names no chat (a closed lane's Remove) needs the folder to have no open chat at all.
    // A chat that opened while its dialog waited is never closed by it.
    if (sessionId === undefined && open.length) return reject("SESSION_BUSY");
    // Never pull a folder from under a running turn, or from under another chat that shares it.
    if (open.length > own.length || own.length > 1 || open.some(({ id }) => busy(id) || this.removingSessions.has(id))) {
      return reject("SESSION_BUSY");
    }
    // Checked and claimed in one synchronous step, so no turn, terminal or chat can start while git deletes the folder.
    const release = this.claimFolder(folder);
    if (!release) return reject("SESSION_BUSY");
    for (const session of open) this.removingSessions.add(session.id);
    // A removal that worked but found a link afterwards is recorded as done, with that warning.
    let warning: string | undefined;
    try {
      await removeWorktreeFolder(worktree, workspace.projectRoot, force, this.gitAbort.signal);
    } catch (error) {
      if (!(error instanceof WorktreeError)) return reject("INTERNAL");
      if (error.removed) warning = error.detail;
      else return error.detail ? { ...reject(error.code), detail: error.detail } : reject(error.code);
    } finally {
      for (const session of open) this.removingSessions.delete(session.id);
      release();
    }
    const receipt = this.store.write(() => {
      this.store.admitReceipt(Date.now());
      const prior = this.store.receipt(id);
      if (prior) return prior.fingerprint === signature ? prior.receipt : reject("COMMAND_ID_CONFLICT");
      const now = new Date().toISOString();
      for (const session of this.store.worktreeSessions(worktree.id)) {
        if (!session.closedAt) {
          const agentId = this.store.conversationAgent(session.id, session.worktreeId)?.id;
          this.laneCards?.closedChat(agentId, laneCloser);
          if (agentId) this.store.conversations.markRestart(agentId, null);
          this.store.put({ entity: "session", value: { ...session, closedAt: now, updatedAt: now } });
        }
      }
      const current = this.store.get("worktree", worktree.id) ?? worktree;
      this.store.put({ entity: "worktree", value: { ...current, state: "removed" } });
      const result = applied({ ...(open[0] && { sessionId: open[0].id }), worktreeId: worktree.id });
      const done = warning ? { ...result, detail: warning } : result;
      this.store.saveReceipt({ id, fingerprint: signature, expiresAt: issued + DAY_MS, receipt: done });
      return done;
    });
    for (const session of open) {
      await this.conversations?.forget(session.id);
      await this.codexChats?.forget(session.id);
      await this.acpChats?.forget(session.id);
    }
    return receipt;
  }

  private readonly claimFolder = (folder: string) => {
    if ([...this.removingFolders].some((claimed) =>
      isWithinWorkspace(claimed, folder) || isWithinWorkspace(folder, claimed))) return;
    this.removingFolders.add(folder);
    return () => { this.removingFolders.delete(folder); };
  };

  /** The workspace is on or under a folder being removed right now. */
  private removingFolder(workspace: Workspace | ErrorCode | undefined) {
    if (!workspace || typeof workspace === "string") return false;
    return [...this.removingFolders].some((folder) =>
      isWithinWorkspace(folder, workspace.projectRoot) || isWithinWorkspace(folder, workspace.worktreeRoot));
  }

  private readonly projectDestinationAllowed = (root: string) => {
    if (isWithinWorkspace(this.stateRoot, root) || !this.workspaceAllowed({ projectRoot: root, worktreeRoot: root })) return false;
    return ![...this.store.ownedWorktrees(), ...this.store.creatingWorktrees()]
      .some((tree) => tree.origin === "lanehouse" && isWithinWorkspace(tree.checkout ?? tree.root, root));
  };

  /** Read-only answer for the New chat dialog. Uses the same folder checks as session.open; no git state changes. */
  async probeFolder(projectRoot: string, signal = this.gitAbort.signal, offerCreation = false, projectFolder = false): Promise<
    (GitProbe & { root?: string }) | { state: "unavailable"; reason: "forbidden" } | Awaited<ReturnType<typeof missingProjectFolder>>> {
    if (this.closed || !safeParse(RootSchema, projectRoot).success) return { state: "unavailable" };
    if (projectFolder) {
      return offerCreation ? missingProjectFolder(projectRoot, this.projectDestinationAllowed) : { state: "unavailable" };
    }
    const workspace = await prepareWorkspace({ projectRoot });
    if (typeof workspace === "string") {
      if (!offerCreation) return { state: "unavailable" };
      return missingProjectFolder(projectRoot, this.projectDestinationAllowed);
    }
    if (!this.workspaceAllowed(workspace)) {
      return offerCreation ? { state: "unavailable", reason: "forbidden" } : { state: "unavailable" };
    }
    const result = await probeGit(workspace.projectRoot, signal);
    return { ...result, root: workspace.projectRoot };
  }

  /** Read-only, for the page's Changes. The page names a row; the folder comes from it. */
  worktreeChanges(worktreeId: string, signal: AbortSignal): Promise<WorktreeChanges>;
  worktreeChanges(worktreeId: string, signal: AbortSignal, review: { view: ReviewViewMode; file?: ReviewSelection }): Promise<ReviewResult>;
  async worktreeChanges(worktreeId: string, signal: AbortSignal, review?: { view: ReviewViewMode; file?: ReviewSelection }) {
    const worktree = this.store.get("worktree", worktreeId);
    const workspace = worktree && this.workspaceFor(worktree.projectId, worktree.id);
    if (this.closed || !worktree || !workspace || worktree.state === "creating" || worktree.state === "removed" ||
        !this.workspaceAllowed(workspace) || this.removingFolder(workspace)) return { state: "unavailable" };
    const stop = AbortSignal.any([signal, this.gitAbort.signal]);
    return review ? readReview(worktree, workspace.projectRoot, review.view, review.file, stop) :
      readChanges(worktree, workspace.projectRoot, { signal: stop, shared: this.store.worktreeSessions(worktree.id).length > 1 });
  }

  worktreeMerge(frame: MergeRequest, session: string, gone: AbortSignal, authorized: () => boolean) {
    const { laneId, worktreeId, projectId } = frame;
    const lane = () => {
      if (this.closed || gone.aborted || !authorized()) return;
      const worktree = this.store.get("worktree", worktreeId);
      const workspace = this.workspaceFor(projectId, worktreeId);
      const facts = this.store.lanes.facts(laneId);
      if (!worktree || this.store.get("agent", laneId)?.worktreeId !== worktreeId ||
          !facts?.turnId || (frame.action !== "check" && (laneState(facts) !== "reported" || facts.report.kind !== "DONE")) ||
          !workspace || !this.workspaceAllowed(workspace) || this.removingFolder(workspace)) return;
      return { worktree, root: workspace.projectRoot, turn: facts.turnId };
    };
    return this.merges.run(frame, { session, gone, lane, stopping: this.mergeStop.signal, refresh: (web) => this.requests.refresh(laneId, false, web) },
      this.store.directory, this.options.requestEnvironment ?? this.options.pushEnvironment ?? process.env)
      .catch(() => frame.action === "preview" ? { state: "refused", detail: "Could not safely verify the request or its Git login." } as const
        : { state: "unknown" } as const);
  }

  async worktreePush(frame: PushRequest, session: string, gone: AbortSignal, waiting: () => void): Promise<PushResponse> {
    const { laneId, worktreeId, projectId } = frame;
    const worktree = this.store.get("worktree", worktreeId);
    const workspace = this.workspaceFor(projectId, worktreeId);
    const agent = this.store.get("agent", laneId);
    const facts = this.store.lanes.facts(laneId);
    const refused = { state: "refused", detail: "Only a finished lane on its own worktree can be pushed." } as const;
    if (this.closed || gone.aborted || !agent || agent.worktreeId !== worktreeId || !facts || laneState(facts) !== "reported" ||
        facts.report.kind !== "DONE" || worktree?.origin !== "lanehouse" || worktree.state !== "ready" ||
        !workspace || !this.workspaceAllowed(workspace) || this.removingFolder(workspace)) return refused;
    const { projectRoot } = workspace;
    const stateDirectory = this.store.directory;
    const environment = this.options.pushEnvironment;
    if (frame.action === "preview") {
      const value = await readPushPreview(worktree, projectRoot, stateDirectory, frame.target, gone, environment);
      const reply = frame.details ? await this.chatLastReply({ sessionId: agent.sessionId, agentId: agent.id }) : undefined;
      const description = reply && reply.turnId === facts.turnId
        ? reply.full.split(/\r?\n/u).filter((line) => !statusToken(line)).join("\n").replaceAll("\0", "�").trim().slice(0, 16_000) : "";
      return this.showPushPreview({ session, worktreeId, laneId, value }, { worktree, projectRoot, gone, description });
    }
    const slot = this.pushPreviews.get(frame.previewId);
    if (!slot || slot.session !== session || slot.worktreeId !== worktreeId || slot.laneId !== laneId ||
        slot.expires < performance.now() || slot.value.commit !== frame.commit || slot.value.target !== frame.target) {
      return { state: "refused", detail: "Open the window again to confirm the current commit and destination." };
    }
    const expected = slot.value;
    const key = this.pushKey(expected);
    const existingRequest = () => this.requests.existing(pushDestinationKey(expected.address), expected.branch)?.number;
    const updateOnly = this.pushed.has(key) && !expected.recreate;
    const checkOnly = frame.action === "check";
    const { review, ...outcome } = await this.sharePush(key, session, frame.previewId, expected, checkOnly, waiting, (signal) => runPush({
      worktree, projectRoot, stateDirectory, expected, environment, signal, updateOnly, checkOnly, existingRequest, allowCreate: slot.allowCreate,
      form: frame.form ?? { title: expected.title, description: "" },
    }), slot.allowCreate);
    slot.expires = performance.now() + PUSH_PREVIEW_MS;
    if (!checkOnly && outcome.state === "pushed") this.requests.refresh(laneId);
    if (!review) return outcome;
    this.pushPreviews.delete(frame.previewId);
    return this.showPushPreview({ session, worktreeId, laneId, value: review },
      { worktree, projectRoot, gone, description: frame.form?.description ?? "", notice: outcome.detail });
  }

  private async showPushPreview(slot: Omit<PushPreviewSlot, "expires" | "allowCreate">, context: {
    worktree: Worktree; projectRoot: string; gone: AbortSignal; description: string; notice?: string;
  }): Promise<PushResponse> {
    const previewId = crypto.randomUUID();
    const { session, value } = slot;
    const { baseCommit: _baseCommit, ...visible } = value;
    const prior = this.pushed.get(this.pushKey(value));
    const previous = !context.notice && !prior?.outcome.stale && prior?.target === value.target && prior.commit === value.commit &&
      (prior.session === session || prior.outcome.request) ? prior.outcome : undefined;
    const update = !value.recreate && prior?.target === value.target && prior.commit !== value.commit
      ? await countPushCommits(context.worktree, context.projectRoot, prior.commit, value.commit, context.gone) : undefined;
    const preview = { state: "preview" as const, previewId, ...visible, description: context.description, notice: context.notice, previous, update,
      existingRequest: this.requests.existing(pushDestinationKey(value.address), value.branch) };
    if (Buffer.byteLength(JSON.stringify(preview)) > CONTROL_FRAME_BYTES - 256) {
      return { state: "refused", detail: "The full push details are too large to show. No settings were truncated." };
    }
    if (this.pushPreviews.size >= PUSH_PREVIEWS) this.pushPreviews.delete(this.pushPreviews.keys().next().value!);
    const allowCreate = !preview.existingRequest && !previous?.url;
    this.pushPreviews.set(previewId, { ...slot, allowCreate, expires: performance.now() + PUSH_PREVIEW_MS });
    return preview;
  }

  private pushKey(value: PushPreview) {
    return JSON.stringify([pushDestinationKey(value.address), value.branch]);
  }

  private async sharePush(key: string, session: string, previewId: string, expected: PushPreview, checkOnly: boolean, waiting: () => void,
    start: (signal: AbortSignal) => Promise<PushResult>, allowCreate = true): Promise<PushResult> {
    const signature = JSON.stringify([expected.address, expected.commit, expected.target, expected.baseCommit, expected.loginVersion, expected.recreate, allowCreate]);
    let run = this.pushes.get(key);
    if (run && (run.signature !== signature || (run.checkOnly && !checkOnly))) {
      return { state: "refused", detail: "Another operation for this branch is still running." };
    }
    if (!run) {
      if (this.pushes.size >= 4) return { state: "refused", detail: "Wait for a running push to finish." };
      const controller = new AbortController();
      const result = start(controller.signal).then((outcome) => {
        if (outcome.state === "pushed") {
          if (this.pushed.size >= PUSH_PREVIEWS) this.pushed.delete(this.pushed.keys().next().value!);
          this.pushed.set(key, { commit: expected.commit, target: expected.target, session, outcome });
        } else if (outcome.stale) {
          const prior = this.pushed.get(key);
          if (prior) prior.outcome = { ...prior.outcome, stale: true };
        }
        return outcome;
      }, (): PushOutcome => ({ state: "unknown" })).finally(() => this.pushes.delete(key));
      run = { session, previews: new Set(), signature, checkOnly, controller, result };
      this.pushes.set(key, run);
    }
    if (run.session === session && run.previews.size < PUSH_PREVIEWS) run.previews.add(previewId);
    const timer = setTimeout(waiting, 3500);
    try {
      const outcome = await run.result;
      if (run.session !== session && outcome.state === "pushed" && expected.host === "github" && !outcome.request) {
        return { state: "unknown", detail: "Another window finished. Check the remote branch for your result." };
      }
      return outcome;
    } finally { clearTimeout(timer); }
  }

  cancelWorktreePush(session: string, previewId: string) {
    for (const run of this.pushes.values()) if (run.session === session && run.previews.has(previewId)) run.controller.abort();
  }

  /** A stat when Peek opens a worktree chat; the roster carries any change. */
  checkWorktreeFolderOf(sessionId: string) {
    const worktreeId = this.store.get("session", sessionId)?.worktreeId;
    try {
      if (!this.closed && worktreeId) checkWorktreeFolders(this.store, [worktreeId]);
    } catch {
      // A failed stat or write leaves the row as it was; the next Peek or start checks again.
    }
  }

  private checkClaudeTerminal() {
    if (this.terminalCheck || !this.options.claudeTerminal) return this.terminalCheck;
    const clock = this.options.chatClock ?? chatClock;
    let cancel: (() => void) | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      cancel = clock.after(TERMINAL_CHECK_MS, () => resolve(undefined));
    });
    // The command deadline covers the entire probe, including its cleanup.
    this.terminalCheck = Promise.race([Promise.resolve().then(() => this.options.claudeTerminal?.()), deadline])
      .finally(() => { cancel?.(); this.terminalCheck = undefined; });
    return this.terminalCheck;
  }

  private reserve(command: Durable, workspace: Workspace | ErrorCode | undefined, terminal?: ClaudeTerminal,
    fresh?: Awaited<ReturnType<ClaudeChats["checkFreshContext"]>>,
    { signedInPage, laneReport, deliver, laneCloser }: Pick<CommandContext, "signedInPage" | "laneReport" | "deliver" | "laneCloser"> = {}): Attempt {
    switch (command.op) {
      case "session.open":
        if (command.args.profile === CLAUDE_TERMINAL_PROFILE.id) return this.openClaudeTerminal(workspace, terminal);
        return this.openSession(command.args, workspace, signedInPage);
      case "session.close": return this.closeSession(command.args.sessionId, signedInPage, laneCloser);
      case "project.set_lead": return this.setProjectLead(command.args);
      case "terminal.open":
      case "agent.start": return this.reserveSpawn(command, signedInPage);
      case "terminal.stop": return this.reserveStop(this.holder.terminal(command.args));
      case "agent.stop": return this.reserveStop(this.agentTerminal(command.args.agentId, command.args.generation));
      case "chat.fresh_context":
        if (command.serverLaunchId !== this.launchId) return { receipt: reject("WRONG_LAUNCH") };
        return this.claudeChats(command.args.agentId)?.freshContext(command.args, fresh) ?? { receipt: reject("UNSUPPORTED_OPERATION") };
      case "chat.restart": {
        const { args, commandId } = command;
        if (command.serverLaunchId !== this.launchId) return { receipt: reject("WRONG_LAUNCH") };
        const chat = this.chats(args.agentId);
        if (!this.chatWorkspace(args)) return { receipt: reject("FORBIDDEN") };
        const cut = this.store.conversations.restartCut(args.agentId);
        const batch = this.laneCards?.restartBatches().get(args.agentId) ?? [];
        const expected = args.action === "dismiss" ? cut : cut ?? batch[0]?.id;
        if (!chat?.matchesGeneration(args) || expected !== args.id) return { receipt: reject("STALE_REQUEST") };
        if (args.action === "dismiss") {
          this.store.conversations.markRestart(args.agentId, null);
          return { receipt: applied() };
        }
        const prompt = cut ? CONTINUE_CUT : CONTINUE_REPORTS;
        const { first, text } = this.laneCards?.restartPrompt(batch, prompt) ?? { first: [], text: prompt };
        if (batch.length && !first.length) return { receipt: { ...reject("SESSION_BUSY"), detail: "A lane report is still being prepared." } };
        const effort = this.store.get("session", args.sessionId)?.chatSettings?.effort ?? "default";
        const attempt = chat.reserve({ ...args, text, effort, approvals: true, automatic: true }, commandId.toLowerCase());
        if (attempt.receipt.status === "accepted") this.laneCards?.claimRestart(first, commandId.toLowerCase());
        return attempt;
      }
      case "chat.send":
        if (command.serverLaunchId !== this.launchId) return { receipt: reject("WRONG_LAUNCH") };
        return this.chats(command.args.agentId)?.reserve({ ...command.args, laneReport, deliver }, command.commandId.toLowerCase()) ??
          { receipt: reject("UNSUPPORTED_OPERATION") };
      case "chat.configure":
        if (command.serverLaunchId !== this.launchId) return { receipt: reject("WRONG_LAUNCH") };
        const previous = this.store.get("session", command.args.sessionId)?.chatSettings?.mode;
        const chat = this.chats(command.args.agentId);
        const configured = chat?.configure(command.args) ?? { receipt: reject("UNSUPPORTED_OPERATION") };
        if (configured.receipt.status === "applied" && "mode" in command.args) {
          // A Codex plan can defer a mode pick until approval. Renew only on an actual transition.
          const next = chat instanceof CodexChats ? this.store.get("session", command.args.sessionId)?.chatSettings?.mode : command.args.mode;
          if ((previous === "bypass") !== (next === "bypass")) this.options.revokeAgentIdentity?.(command.args.agentId);
        }
        return configured;
    }
  }

  private openClaudeTerminal(workspace: Workspace | ErrorCode | undefined, terminal?: ClaudeTerminal): Attempt {
    if (typeof workspace === "string") return { receipt: reject(workspace) };
    if (!workspace || !this.workspaceAllowed(workspace)) return { receipt: reject("FORBIDDEN") };
    if (!terminal) return { receipt: reject("SIGN_IN_REQUIRED") };
    const { id, label, role } = CLAUDE_TERMINAL_PROFILE;
    const override = this.options.resolveProfile?.(role, id, workspace);
    const launch = override?.argv.length ? override : { profileId: id, argv: [terminal.executable] };
    return this.openTerminalSession(workspace, { name: label, role, profile: launch.profileId, argv: launch.argv, path: terminal.path });
  }

  private setProjectLead({ projectId, sessionId, expectedSessionId }: Extract<Durable, { op: "project.set_lead" }>["args"]): Attempt {
    const project = this.store.get("project", projectId);
    if (!project) return { receipt: reject("NOT_FOUND") };
    const current = this.store.projectLeadSession(projectId);
    const session = sessionId === null ? current : this.store.get("session", sessionId);
    if (sessionId !== null && (!session || session.closedAt)) return { receipt: reject("NOT_FOUND") };
    if (session && session.projectId !== projectId) return { receipt: reject("FORBIDDEN") };
    const workspace = session ? this.workspaceFor(projectId, session.worktreeId)
      : { projectRoot: project.root, worktreeRoot: project.root };
    if (!workspace || !this.workspaceAllowed(workspace)) return { receipt: reject("FORBIDDEN") };
    if ((current?.id ?? null) !== expectedSessionId) return { receipt: reject("STALE_REQUEST") };
    // Already so: the lead it has, or a stop with no lead. Nothing changes, so no revision and no notice.
    if (sessionId === null && !current) return { receipt: applied() };

    if (sessionId === null) {
      this.store.setProjectLead(projectId, null);
      return { receipt: applied() };
    }
    const agent = this.store.conversationAgent(sessionId, session!.worktreeId);
    const codex = agent?.profile === CODEX_CHAT_PROFILE.id;
    if (agent?.mode !== "protocol" || (!codex && agent.profile !== CONVERSATION_PROFILE.id)) {
      return { receipt: reject("UNSUPPORTED_OPERATION") };
    }
    if (current?.id === sessionId) return { receipt: applied({ sessionId, agentId: agent.id }) };
    if (codex && !this.options.codexChat?.canLead?.()) {
      return { receipt: { ...reject("UNSUPPORTED_OPERATION"), detail: this.options.codexChat?.unavailable() ?? CODEX_CANNOT_LEAD } };
    }
    this.store.setProjectLead(projectId, agent.id);
    // A lane chosen as lead is a lead from now on, not also a lane: no chat may be both.
    this.store.lanes.dropLink(agent.id);
    this.conversations?.laneDropped(agent.id);
    return { receipt: applied({ sessionId, agentId: agent.id }) };
  }

  private openTerminalSession(workspace: Workspace, launch: TerminalLaunch): Attempt {
    const current = this.holder.current();
    if (!current || current.draining || !this.holder.port) return { receipt: reject("UNAVAILABLE") };
    if (this.store.sessionCount() >= CAPACITY || this.store.activeTerminals().length >= CAPACITY) {
      return { receipt: reject("CAPACITY") };
    }
    const { name, role, profile, argv, path, identity } = launch;
    const session = createSession(this.store, workspace.projectRoot, workspace.worktreeRoot, name);
    const agent = terminalAgent(session.id, session.worktreeId, role, profile);
    const attempt = this.stageTerminal(session, workspace, current, { cols: 80, rows: 24 }, name, { agent, argv, path, identity });
    attempt.receipt.result = { ...attempt.receipt.result, sessionId: session.id };
    return attempt;
  }

  private openSession({ title, profile, mode }: Extract<Durable, { op: "session.open" }>["args"],
    workspace: Workspace | ErrorCode | undefined, signedInPage?: boolean): Attempt {
    if (typeof workspace === "string") return { receipt: reject(workspace) };
    if (!workspace || !this.workspaceAllowed(workspace)) return { receipt: reject("FORBIDDEN") };
    if (profile === CONVERSATION_PROFILE.id || profile === CODEX_CHAT_PROFILE.id || (profile === ACP_TEST_PROFILE && this.acpChats)) {
      return this.openConversation(workspace, cleanChatTitle(title ?? "") || CONVERSATION_PLACEHOLDER_TITLE, profile,
        profile === ACP_TEST_PROFILE ? undefined : mode ?? (signedInPage ? "bypass" : undefined));
    }
    if (profile !== undefined) return { receipt: reject("UNSUPPORTED_OPERATION") };
    if (this.store.sessionCount() >= CAPACITY) return { receipt: reject("CAPACITY") };
    const session = createSession(this.store, workspace.projectRoot, workspace.worktreeRoot, title ?? "Session");
    return { receipt: applied({ sessionId: session.id }) };
  }

  private conversationAdmission(profile?: string): ErrorCode | undefined {
    const codex = profile === CODEX_CHAT_PROFILE.id;
    const acp = profile === ACP_TEST_PROFILE;
    if (!(acp ? this.acpChats : codex ? this.codexChats : profile === CONVERSATION_PROFILE.id && this.conversations)) return "UNSUPPORTED_OPERATION";
    if (!acp && (codex ? this.options.codexChat?.unavailable() : !this.options.claude?.available())) return "UNAVAILABLE";
    if (this.store.sessionCount() >= CAPACITY) return "CAPACITY";
  }

  private openConversation(workspace: Workspace, name: string, profile: string, mode: ChatSettings["mode"]): Attempt {
    const refused = this.conversationAdmission(profile);
    if (refused) return { receipt: reject(refused) };
    const codex = profile === CODEX_CHAT_PROFILE.id;
    const acp = profile === ACP_TEST_PROFILE;
    // A new Claude chat starts on Lanehouse's own default model and level; a Codex chat on Codex's.
    // Not when a known model list lacks the default model (another provider's ids): Claude Code's own then.
    const defaults = this.claudeChatDefaults();
    const usable = !acp && !codex && !!Object.keys(defaults).length &&
      !(defaults.model !== undefined && this.conversations?.modelUnlisted(workspace.worktreeRoot, defaults.model));
    const settings = { ...(usable && defaults), ...(mode !== undefined && { mode }) };
    const session = createSession(this.store, workspace.projectRoot, workspace.worktreeRoot, name,
      Object.keys(settings).length ? settings : undefined);
    const agent: Agent = {
      id: crypto.randomUUID(), sessionId: session.id, worktreeId: session.worktreeId,
      role: "assistant", profile, mode: "protocol", capabilities: ["timeline", "native_resume"],
      status: { value: "ready", source: "lifecycle", observedAt: session.createdAt },
    };
    this.store.put({ entity: "agent", value: agent });
    this.store.conversations.create(agent.id);
    return { receipt: applied({ sessionId: session.id, agentId: agent.id, projectRoot: workspace.projectRoot }) };
  }

  private closeSession(sessionId: string, signedInPage?: boolean, laneCloser?: string): Attempt {
    const session = this.store.get("session", sessionId);
    if (!session) return { receipt: reject("NOT_FOUND") };
    const workspace = this.workspaceFor(session.projectId, session.worktreeId);
    if (!workspace || !this.workspaceAllowed(workspace)) return { receipt: reject("FORBIDDEN") };
    const blockedLegacy = this.store.conversations.sessionHasHandoff(sessionId);
    if (blockedLegacy && !signedInPage) return { receipt: reject("FORBIDDEN") };
    const running = this.store.activeTerminals().some(({ id, sessionId: owner }) =>
      owner === sessionId && (!blockedLegacy || !this.store.conversations.terminalHandoff(id)));
    if (running || (!blockedLegacy && this.anyChatBusy(sessionId))) {
      return { receipt: reject("SESSION_BUSY") };
    }
    if (!session.closedAt) {
      const now = new Date().toISOString();
      const agentId = this.store.conversationAgent(session.id, session.worktreeId)?.id;
      this.laneCards?.closedChat(agentId, laneCloser);
      if (agentId) this.store.conversations.markRestart(agentId, null);
      this.store.put({ entity: "session", value: { ...session, closedAt: now, updatedAt: now } });
    }
    return { receipt: applied({ sessionId }) };
  }

  private reserveSpawn(command: Extract<Durable, { op: "terminal.open" | "agent.start" }>, signedInPage?: boolean): Attempt {
    const { sessionId, grid, name } = command.args;
    const session = this.store.get("session", sessionId);
    if (!session || session.closedAt) return { receipt: reject("NOT_FOUND") };
    const workspace = this.workspaceFor(session.projectId, session.worktreeId);
    if (!workspace || !this.workspaceAllowed(workspace)) return { receipt: reject("FORBIDDEN") };
    const current = this.holder.current();
    const chatShell = command.op === "terminal.open" && this.protocolSession(sessionId);
    const signIn = command.op === "terminal.open" && command.args.signIn;
    if (signIn && !chatShell) return { receipt: reject("FORBIDDEN") };
    if (chatShell) {
      if (!signedInPage) return { receipt: reject("FORBIDDEN") };
      if (this.store.conversations.sessionHasHandoff(sessionId)) return { receipt: reject("SESSION_BUSY") };
      const shell = this.store.activeTerminals().find((row) => row.sessionId === sessionId && !row.agentId);
      if (shell) return { receipt: applied({ terminalId: shell.id }) };
    }
    const holderStartupReason = this.holder.failedToStart();
    if (!current && command.op === "terminal.open" && holderStartupReason) {
      return { receipt: { ...reject("TERMINAL_SERVICE_UNAVAILABLE"), holderStartupReason } };
    }
    if (!current || current.draining || !this.holder.port) return { receipt: reject("UNAVAILABLE") };
    if (this.store.activeTerminals().length >= CAPACITY) return { receipt: reject("CAPACITY") };
    const plan = command.op === "agent.start" ? this.agentPlan(command.args, session.worktreeId, workspace)
      : signIn ? this.signInPlan(session) : undefined;
    if ((command.op === "agent.start" || signIn) && !plan) return { receipt: reject("UNSUPPORTED_OPERATION") };
    return this.stageTerminal(session, workspace, current, grid, chatShell ? "Shell" : name ?? "Terminal", plan);
  }

  private signInPlan(session: Session): TerminalPlan | undefined {
    const agent = this.store.conversationAgent(session.id, session.worktreeId);
    if (agent?.profile === CODEX_CHAT_PROFILE.id) {
      const codex = this.options.codexChat;
      if (!codex || !isAbsolute(codex.command)) return;
      return { argv: signInShell(this.loginShellArgv(), codex.command, "codex", codex.env().PATH) };
    }
    if (agent?.profile !== CONVERSATION_PROFILE.id) return;
    const claude = this.options.resolveClaudeExecutable?.();
    if (claude && isAbsolute(claude.executable)) {
      return { argv: signInShell(this.loginShellArgv(), claude.executable, "claude", claude.path) };
    }
  }

  private stageTerminal(session: Session, workspace: Workspace, current: { epoch: string; admittedThrough: number },
    grid: Grid, name: string, plan?: TerminalPlan): Attempt {
    const target: Terminal = {
      id: crypto.randomUUID(), holderEpoch: current.epoch,
      spawnOrdinal: this.store.nextOrdinal(current.epoch, current.admittedThrough),
      sessionId: session.id, worktreeId: session.worktreeId, agentId: plan?.agent?.id, name,
      grid, createdAt: new Date().toISOString(), lifecycle: "starting",
    };
    if (plan?.agent) this.store.put({ entity: "agent", value: plan.agent });
    this.store.put({ entity: "terminal", value: target });
    const identity = plan?.identity && plan.agent ? this.identityFor(plan.agent.id) : undefined;
    const spawn: SpawnSpec = {
      terminalId: target.id, holderEpoch: target.holderEpoch, spawnOrdinal: target.spawnOrdinal,
      cwd: workspace.worktreeRoot, name: target.name, grid,
      role: plan?.agent?.role, profile: plan?.agent?.profile, argv: plan?.argv ?? this.loginShellArgv(), path: plan?.path,
      ...(identity && { extraEnv: identity.env, ...(identity.pathPrefix && { pathPrefix: identity.pathPrefix }) }),
    };
    return { target, spawn, intent: "start", receipt: accepted(target) };
  }

  // A token that cannot be written must not stop the terminal: it starts without an identity, and its lane calls say so.
  private identityFor(agentId: string) {
    try {
      return this.options.agentIdentity?.(agentId);
    } catch (error) {
      console.warn(`Lanehouse could not give terminal agent ${agentId} its identity: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private loginShellArgv() {
    return this.shellArgv ??= [this.options.shell ?? loginShell(accountLoginShell(), process.env.SHELL), "-l"];
  }

  private reserveStop(target?: Terminal): Attempt {
    if (!target) return { receipt: reject("NOT_FOUND") };
    if (this.store.conversations.terminalHandoff(target.id)) return { receipt: reject("SESSION_BUSY") };
    if (!this.terminalAllowed(target)) return { receipt: reject("FORBIDDEN") };
    const reason = target.exit?.reason;
    if (target.lifecycle === "exited" && reason !== "unknown" &&
        reason !== "start_unconfirmed" && reason !== "inventory_missing") {
      return { receipt: applied({ terminalId: target.id, agentId: target.agentId }) };
    }
    if (this.holder.current()?.epoch !== target.holderEpoch || !this.holder.port) {
      return { receipt: reject("UNAVAILABLE") };
    }
    if (target.lifecycle !== "exited") this.store.put({ entity: "terminal", value: { ...target, lifecycle: "stopping" } });
    return { target, intent: "stop", receipt: accepted(target) };
  }

  private workspaceFor(projectId: string, worktreeId: string): Workspace | undefined {
    const project = this.store.get("project", projectId);
    const tree = this.store.get("worktree", worktreeId);
    if (project && tree?.projectId === project.id) return { projectRoot: project.root, worktreeRoot: tree.root };
  }

  private workspaceAllowed(workspace: Workspace) {
    return this.options.workspaceAllowed?.(workspace) !== false;
  }

  private chatWorkspace({ agentId, sessionId }: { agentId: string; sessionId: string }) {
    const agent = this.store.get("agent", agentId);
    const session = this.store.get("session", sessionId);
    if (agent?.mode !== "protocol" || agent.sessionId !== sessionId || !session ||
        session.closedAt || agent.worktreeId !== session.worktreeId) return;
    const workspace = this.workspaceFor(session.projectId, agent.worktreeId);
    if (!workspace || !this.workspaceAllowed(workspace)) return;
    return { agent, cwd: workspace.worktreeRoot };
  }

  canAccessTerminal(target: TerminalTarget, signedInPage?: boolean) {
    const terminal = this.holder.terminal(target);
    if (!terminal) return true;
    return this.terminalAllowed(terminal) && !this.store.conversations.terminalHandoff(terminal.id) &&
      (signedInPage === true || !!terminal.agentId || !this.protocolSession(terminal.sessionId));
  }

  private protocolSession(sessionId: string) {
    const session = this.store.get("session", sessionId);
    return !!session && this.store.conversationAgent(sessionId, session.worktreeId)?.mode === "protocol";
  }

  private pageAccessChoice(command: Command) {
    if (command.op === "terminal.open") return command.args.signIn || this.protocolSession(command.args.sessionId);
    if (command.op === "session.close") return this.store.conversations.sessionHasHandoff(command.args.sessionId);
    if (command.op === "session.open" || command.op === "lane.start") return command.args.mode !== undefined;
    return command.op === "chat.configure" && "mode" in command.args && command.args.mode === "bypass";
  }

  private terminalAllowed(terminal: Terminal) {
    const session = this.store.get("session", terminal.sessionId);
    const workspace = session && this.workspaceFor(session.projectId, terminal.worktreeId);
    return !!workspace && this.workspaceAllowed(workspace);
  }

  private resumeStops() {
    const previous = this.onlineEpoch;
    this.onlineEpoch = this.holder.current()?.epoch;
    if (this.closed || !this.onlineEpoch || previous === this.onlineEpoch) return;
    for (const terminal of this.store.pendingStopTerminals()) {
      if (terminal.holderEpoch !== this.onlineEpoch || !this.terminalAllowed(terminal) ||
          this.store.conversations.terminalHandoff(terminal.id)) continue;
      const stop = this.store.pendingReceipts(terminal.id).find((receipt) => receipt.intent === "stop");
      if (stop) this.schedule(stop.id, "stop", terminal);
    }
  }

  private schedule(id: string, intent: NonNullable<Attempt["intent"]>, terminal: Terminal,
    spawn?: SpawnSpec) {
    const effect = intent + ":" + terminal.id;
    if (this.scheduled.has(effect)) return;
    this.scheduled.add(effect);
    if (intent === "start") this.holder.setStartQueued(terminal.id, true);
    this.work = this.work.then(() => {
      if (intent === "start") this.holder.setStartQueued(terminal.id, false);
      return this.perform(id, intent, terminal, spawn);
    })
      .catch(() => { /* The committed intent remains available for reconciliation. */ })
      .finally(() => { this.scheduled.delete(effect); });
  }

  private agentPlan(
    args: Extract<Durable, { op: "agent.start" }>["args"], worktreeId: string, workspace: Workspace,
  ): { agent: Agent; argv: readonly string[] } | undefined {
    const { role, profile, sessionId } = args;
    const resolve = this.options.resolveProfile ?? defaultProfile;
    const found = resolve(role, profile, workspace);
    if (!found?.argv.length) return undefined;
    return { agent: terminalAgent(sessionId, worktreeId, role, found.profileId), argv: found.argv };
  }

  private async perform(id: string, intent: NonNullable<Attempt["intent"]>, target: Terminal,
    spawn?: SpawnSpec) {
    if (this.closed || this.store.receipt(id)?.receipt.status !== "accepted") return;
    const port = this.holder.port!;
    const identity = { terminalId: target.id, holderEpoch: target.holderEpoch };
    try {
      if (this.holder.current()?.epoch !== target.holderEpoch) throw new HolderFault("unavailable");
      if (intent === "stop") {
        const stopped = await port.stop(identity);
        if (this.closed) return;
        if (stopped && stopped.lifecycle === "exited" && matchingDescriptor(stopped, target)) {
          const latest = this.store.get("terminal", target.id);
          if (latest && this.holder.current()?.epoch === target.holderEpoch) {
            this.store.write(() => this.holder.apply(latest, stopped));
          }
        }
        const status = await port.inventory();
        if (!this.closed) this.holder.ingest(status);
        return;
      }
      this.holder.setStartInFlight(target.id, true);
      const observed = matchingDescriptor(await port.spawn(spawn!), target);
      if (this.closed) return;
      if (!observed ||
          this.holder.current()?.epoch !== target.holderEpoch) throw new HolderFault("ambiguous");
      const current = this.store.get("terminal", target.id);
      if (current?.lifecycle !== "exited") {
        this.store.write(() => this.holder.apply(current ?? target, observed));
      }
    } catch (error) {
      if (!this.closed) await this.recoverEffect(id, intent, target, error);
    } finally {
      if (intent === "start") this.holder.setStartInFlight(target.id, false);
    }
  }

  private async recoverEffect(id: string, intent: NonNullable<Attempt["intent"]>, target: Terminal, error: unknown) {
    let observed;
    try { observed = await this.holder.port!.inventory(); } catch { /* Wait for reconciliation on reconnect. */ }
    if (this.closed) return;
    if (observed) this.holder.ingest(observed);
    const pending = this.store.receipt(id);
    if (!pending || pending.receipt.status !== "accepted") return;
    const rejected = error instanceof HolderFault && error.kind === "rejected";
    if (!observed && !rejected) return;
    this.store.write(() => {
      if (intent === "start") {
        // A refused spawn of a shell never ran.
        const failed = rejected && error.code === "SPAWN_FAILED" && !target.agentId;
        this.holder.finishUnconfirmed(target.id, failed ? "start_failed" : "start_unconfirmed");
      }
      const receipt = rejected ? reject("UNAVAILABLE") : unknown();
      this.store.saveReceipt({ ...pending, receipt: { ...receipt, result: pending.receipt.result } });
    });
  }

  private runLive(command: Live, id: string, issued: number, context: CommandContext): Promise<Receipt> {
    if (command.serverLaunchId !== this.launchId) return Promise.resolve(reject("WRONG_LAUNCH"));
    const now = this.liveTimeFloor = Math.max(Date.now(), this.liveTimeFloor);
    for (const [expired, entry] of this.live) if (entry.expiresAt <= now) this.live.delete(expired);
    const signature = fingerprint(command);
    const saved = this.live.get(id);
    if (saved) return saved.fingerprint === signature ? saved.pending : Promise.resolve(reject("COMMAND_ID_CONFLICT"));
    if (this.store.receipt(id)) return Promise.resolve(reject("COMMAND_ID_CONFLICT"));
    if (issued > now + FUTURE_MS || issued + LIVE_TTL_MS <= now) return Promise.resolve(reject("COMMAND_ID_EXPIRED"));
    if (this.live.size >= 4096) return Promise.resolve(reject("CAPACITY"));
    const pending = Promise.resolve().then(() => this.executeLive(command, context)).catch((error) =>
      error instanceof HolderFault && error.kind === "rejected" ? reject("UNAVAILABLE") : unknown());
    const entry: LiveReceipt = {
      fingerprint: signature, expiresAt: issued + LIVE_TTL_MS, pending, receipt: { status: "accepted" },
    };
    this.live.set(id, entry);
    void pending.then((receipt) => { entry.receipt = receipt; });
    return pending;
  }

  private async executeLive(command: Live, context: CommandContext): Promise<Receipt> {
    if (this.closed) return reject("UNAVAILABLE");
    if (command.op === "chat.retry_legacy_terminal") return this.retryLegacy(command.args);
    if (command.op === "chat.set_read") {
      if (context.isActive?.() === false) return reject("NOT_READY");
      return this.setChatRead(command.args);
    }
    if (command.op === "chat.interrupt") {
      return this.chats(command.args.agentId)?.interrupt(command.args, context.signedInPage) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "chat.queue") {
      if (this.removingSessions.has(command.args.sessionId)) return reject("SESSION_BUSY");
      return this.chats(command.args.agentId)?.enqueue(command.args, command.commandId.toLowerCase()) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "chat.queue_remove") {
      return this.chats(command.args.agentId)?.removeQueued(command.args) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "chat.queue_resume") {
      return this.chats(command.args.agentId)?.resumeQueue(command.args, context.chatSent) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "question.answer") {
      return this.chats(command.args.agentId)?.answer(command.args) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "approval.decide") {
      if (!("sessionId" in command.args)) return reject("UNSUPPORTED_OPERATION");
      const chat = this.chats(command.args.agentId);
      if (chat instanceof AcpChats && !context.signedInPage) return reject("FORBIDDEN");
      if (chat instanceof CodexChats) return chat.decide(command.args, context.isActive, context.signedInPage === true);
      return chat?.decide(command.args, context.isActive) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "lane.start") {
      const args = command.args;
      const mode = args.mode ?? (context.signedInPage && !args.draftId ? "bypass" : undefined);
      return this.laneCards?.startCard({ ...args, mode }, context.isActive) ?? reject("UNSUPPORTED_OPERATION");
    }
    if (command.op === "lane.draft_discard") return this.laneCards?.discardDraft(command.args) ?? reject("UNSUPPORTED_OPERATION");
    const terminal = command.op === "agent.send"
      ? this.agentTerminal(command.args.agentId, command.args.generation)
      : this.holder.terminal(command.args);
    if (!terminal) return reject("NOT_FOUND");
    if (!this.terminalAllowed(terminal)) return reject("FORBIDDEN");
    const target = { terminalId: terminal.id, holderEpoch: terminal.holderEpoch };
    if (!this.canAccessTerminal(target, context.signedInPage)) return reject("READ_ONLY");
    if (!context.canControl(target, command.args.subscriptionId)) return reject("READ_ONLY");
    const port = this.holder.port;
    if (!port) return reject("UNAVAILABLE");
    if (command.op === "agent.send") {
      if (!this.options.agent?.send) return reject("UNSUPPORTED_OPERATION");
      await this.options.agent.send({ agentId: command.args.agentId, generation: target.holderEpoch,
        target, text: command.args.text });
    } else if (command.op === "terminal.input") {
      const bytes = Buffer.from(command.args.bytes, "base64");
      if (bytes.length > TERMINAL_FRAME_BYTES || bytes.toString("base64") !== command.args.bytes) return reject("INVALID_COMMAND");
      await port.input(target, bytes);
      this.options.agent?.typed?.(target.terminalId, bytes);
    } else {
      await port.resize(target, command.args.grid);
    }
    return applied();
  }

  private setChatRead({ sessionId, turnId, seen, revision }: Extract<Live, { op: "chat.set_read" }>["args"]) {
    return this.store.write(() => {
      const session = this.store.get("session", sessionId);
      const reply = session?.latestReply;
      if (!session || reply?.turnId !== turnId) return reject("NOT_FOUND");
      if (!this.chatWorkspace({ sessionId, agentId: reply.agentId })) return reject("FORBIDDEN");
      if ((reply.revision ?? 0) !== revision) return reject("STALE_REQUEST");
      if (reply.seen !== seen) {
        this.store.put({ entity: "session", value: { ...session, latestReply: { ...reply, seen, revision: revision + 1 } } });
      }
      return applied();
    });
  }

  private agentTerminal(agentId: string, generation: string) {
    const terminal = this.store.terminalForAgent(agentId);
    if (terminal?.holderEpoch === generation) return terminal;
  }
}

function isDurable(command: Command): command is Durable {
  return command.op === "session.open" || command.op === "session.close" || command.op === "terminal.open" ||
    command.op === "agent.start" || command.op === "terminal.stop" || command.op === "agent.stop" ||
    command.op === "chat.send" || command.op === "chat.restart" || command.op === "chat.configure" || command.op === "chat.fresh_context" ||
    command.op === "project.set_lead";
}

function terminalAgent(sessionId: string, worktreeId: string, role: string, profile: string): Agent {
  return {
    id: crypto.randomUUID(), sessionId, worktreeId, role, profile,
    mode: "terminal", capabilities: ["terminal"],
    status: { value: "unknown", observedAt: new Date().toISOString(), source: "lifecycle", reason: "start_unconfirmed" },
  };
}

function fingerprint(command: Command) {
  let args: object = command.args;
  if ("subscriptionId" in command.args) {
    const { subscriptionId: _subscriptionId, ...logicalArgs } = command.args;
    args = logicalArgs;
  }
  return createHash("sha256").update(JSON.stringify([command.op, args])).digest("hex");
}
function uuidTime(id: string): number | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) return;
  return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
}
function accepted(terminal: Terminal): Receipt {
  return { status: "accepted", result: { terminalId: terminal.id, agentId: terminal.agentId } };
}
const DEFAULT_PROFILES: Readonly<Record<string, AgentProfile>> = {
  lead: { profileId: "default", argv: ["/bin/sh"] },
};
function defaultProfile(role: string, override: string | undefined): AgentProfile | undefined {
  if (!Object.hasOwn(DEFAULT_PROFILES, role)) return undefined;
  const profile = DEFAULT_PROFILES[role];
  if (override === undefined || override === profile?.profileId) return profile;
}

async function prepareWorkspace(args: Extract<Durable, { op: "session.open" }>["args"]): Promise<Workspace | ErrorCode> {
  try {
    const projectRoot = await canonicalDirectory(args.projectRoot);
    const worktreeRoot = args.worktreeRoot ? await canonicalDirectory(args.worktreeRoot) : projectRoot;
    const rel = relative(projectRoot, worktreeRoot);
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
      const [projectGit, worktreeGit] = await Promise.all([commonGitDir(projectRoot), commonGitDir(worktreeRoot)]);
      if (!projectGit || projectGit !== worktreeGit) return "FORBIDDEN";
    }
    return { projectRoot, worktreeRoot };
  } catch {
    return "NOT_FOUND";
  }
}

async function commonGitDir(cwd: string) {
  const child = Bun.spawn(["git", ...gitSafeArgs(), "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd, env: { PATH: process.env.PATH ?? "" }, stdout: "pipe", stderr: "ignore", signal: AbortSignal.timeout(1500),
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code === 0) return realpath(output.trim());
}
