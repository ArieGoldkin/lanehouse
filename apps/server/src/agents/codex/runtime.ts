import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import * as v from "valibot";
import type { ChatCommandCatalog, ChatCommandRow, ChatHelpers, ChatModel, ChatPeekSummary, ChatRetry, ChatSettings, ChatUsageLimit, ChatView, Command, EffortLevel, Receipt, SentEffort } from "../../../../../packages/contracts/src/index.ts";
import { CHAT_COMMAND_DESCRIPTION_BYTES, CHAT_COMMAND_NAME_BYTES, CHAT_COMMAND_ROWS, COMMAND_NAME, slashCommandTreatment, CHAT_MODEL_LIMIT, ChatModelSchema, EffortLevelSchema, LabelSchema, UNAVAILABLE_MODE_LIMIT } from "../../../../../packages/contracts/src/index.ts";
import type { StateStore } from "../../store.ts";
import { boundedLine, FAILED_COMMANDS, LOADING_COMMANDS } from "../command-catalog.ts";
import { reportedEfforts } from "../effort.ts";
import type { ApprovalOutcome, Binding, CurrentBinding } from "../conversation-state.ts";
import { ChatCore, PENDING_REQUEST_BYTES, VIEW_BYTES, jsonSize, publicRequests, segmentTail, reject, uncertain, type Answer, type Decide, type Ask as CoreAsk, type AskState, type CoreRuntime, type HistoryCut,
  type PlanParent, type Room as CoreRoom, type Send, type Target, type Turn, type Workspace } from "../chat-core.ts";
import type { ChatClock } from "../claude/port.ts";
import { Timeline } from "../claude/timeline.ts";
import { BACKGROUND_WAKE_GRACE_MS } from "../claude/helper-activity.ts";
import { usageResetMs } from "../claude/waiting.ts";
import { AppServer, AppServerError } from "./app-server.ts";
import { CodexTimeline, savedCommandPartial, toolEntryId } from "./timeline-map.ts";
import { childDetails, CodexHelpers } from "./helpers.ts";
import { codexPermissions, codexSandboxPolicy, codexTrustArgs } from "./permissions.ts";
import { CODEX_SHELL_ARGS } from "./options.ts";
import { reportOf } from "../../lanes/report-prompt.ts";
import { type Notice, RoleNotices } from "../../roles/notices.ts";
import { APPROVAL_BYTES, APPROVAL_REFUSAL, PLAN_EXIT_TOOL, approvalForBudget, approvalReview, approvalRow, fallback, visibleReviewText, type ApprovalBody } from "../claude/approvals.ts";
import { heldQuestions, replyAnswers } from "../claude/requests.ts";
import { COMMAND_APPROVAL, EDIT_APPROVAL, PERMISSIONS_APPROVAL, commandDetails, displayedCommand, requestReview,
  type RunningProgram } from "./approvals.ts";

// The Codex driver of the chat core: one app server per chat, its thread id kept as the chat's
// native id. It covers the turn, its timeline, Stop, release, history, approvals and questions.

const REQUEST_MS = 60_000;
const SKILLS_MENU_TIMEOUT_MS = 15_000;
const SKILL_SEND_TIMEOUT_MS = 3_000;
const SKILLS_CACHE_MS = 300_000;
const SKILLS_FOLDER_LIMIT = 16;
const SKILL_PATH_BYTES = 4096;
const HISTORY_ITEMS = 100;
// How many pages one request for older messages reads while nothing on them is shown.
const HISTORY_PAGES = 5;
const PEEK_ITEMS = 20;
const READER_IDLE_MS = 300_000;
const RESUME_TRIES = 10;
const RESUME_WAIT_MS = 500;
const MAX_ASKS = 4;
const ACTIVE = "Codex chat";
const AUTH_MS = 4_000;
// How long a role notice may hold up a turn.
const ROLE_MS = 3_000;
const AUTH_POLL_MS = 10_000;
const SIGNED_OUT = { state: "signed_out", label: "Codex signed out", hint: "Run codex login in the shell, then retry." } as const;
const SIGNED_IN = { state: "signed_in", label: "Codex signed in" } as const;
const PLAN_MODEL_REQUIRED = "Codex did not report a model for Plan. Choose a model and send again. Your draft was kept.";

// A chat's app server, one per Codex chat that has run a turn. Unlike a Claude chat's runtime it is not evicted
// when idle, and there is no cap on how many run: it ends when its chat closes or the server
// stops.
export type CodexRuntime = CoreRuntime & {
  server: AppServer;
  map: CodexTimeline;
  // The thread this process has loaded (started or resumed).
  threadId?: string;
  // The thread may have lost its role notice (a resume, a compaction), so the current one is due again.
  roleLost?: boolean;
  // The role notice being sent now, so two never overlap.
  telling?: Promise<void>;
  fullAccess?: boolean;
  // The model and effort the thread runs: what Codex said when it started or resumed it, then what each turn named.
  // `left`: it may be off Codex's defaults. A thread started here is on them until a turn names something.
  thread: { model?: string; effort?: string; left: boolean };
  // The model and effort the user's own Codex config sets for this folder: Codex's defaults here, before its list's.
  config: { model?: string; effort?: string };
  // The model choice the running turn runs on, for the meter: "default", or a named model.
  turnModel?: string;
  // Codex's own id for the running turn.
  codexTurn?: string;
  planning?: boolean;
  authFailedTurn?: string;
  ready?: Promise<CodexRuntime>;
  authRead?: Promise<boolean>;
  authPending?: true; authNotice?: Promise<boolean>;
  accountUnsupported?: true;
  signedOutTurn?: string;
  provenTurn?: string;
  // Held asks by the app server's request id, so Codex can withdraw one (serverRequest/resolved).
  requests: Map<string, string>;
  // File changes by item id, from their item events, for their approval cards.
  changes: Map<string, { path: string; kind: string; diff: string; moved: boolean }[]>;
  programs: Map<string, RunningProgram>;
  // The chat's folder; Codex may name changed files relative to it.
  cwd: string;
};
// What an ask is answered with: an approval decision, or the text that answers a question.
export type CodexAnswer = { decision: "accept" | "decline" | "cancel" } | { text: string };
type Room = CoreRoom<CodexRuntime, CodexAnswer> & {
  planPreview?: ChatSettings["mode"];
  limitId?: string; authChecked?: number; authRefused?: true; authQueue?: true; needsLogin?: boolean;
  helpers?: CodexHelpers; terminalCheck?: Promise<unknown>;
};
type Configure = Extract<Command, { op: "chat.configure" }>["args"];
type Ask = CoreAsk<CodexRuntime, CodexAnswer>;

function rememberProgram(runtime: CodexRuntime, itemId: string, command: unknown, processId?: unknown) {
  runtime.programs.delete(itemId);
  if (typeof command !== "string" || !command.trim()) return;
  if (runtime.programs.size >= 64) runtime.programs.delete(runtime.programs.keys().next().value!);
  const sessionId = typeof processId === "string" && /^\d+$/u.test(processId) ? processId : undefined;
  runtime.programs.set(itemId, { command: command.length <= 4096 ? command : null, sessionId });
}

function codexWindowKind(minutes: unknown): ChatUsageLimit["kind"] {
  if (minutes === 300) return "five_hour";
  if (minutes === 10_080) return "seven_day";
  return "usage";
}

function codexRetryReason(info: unknown): ChatRetry["reason"] {
  if (info === "serverOverloaded") return "overloaded";
  if (info === "usageLimitExceeded" || info === "rateLimitExceeded") return "rate_limited";
  if (info === "internalServerError") return "server_error";
  if (["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"]
    .some((reason) => Object.hasOwn(record(info), reason))) return "connection";
  return "temporary";
}

type SkillInput = { type: "skill"; name: string; path: string };
type TextInput = { type: "text"; text: string; text_elements: [] };
type Skills = { catalog: ChatCommandCatalog; paths: ReadonlyMap<string, string> };
type CachedSkills = Skills & { expires: number; revision: number };
type SkillLookup = { request: Promise<Skills>; forceReload: boolean };
const EMPTY_SKILLS: Skills = { catalog: { state: "ready", rows: [], overflow: false }, paths: new Map() };
const FAILED_SKILLS: Skills = { catalog: FAILED_COMMANDS, paths: new Map() };

function folderSkills(result: unknown, cwd: string): Skills {
  const { data } = record(result);
  if (!Array.isArray(data)) return FAILED_SKILLS;
  const { skills } = record(data.find((folder) => record(folder).cwd === cwd));
  if (!Array.isArray(skills)) return FAILED_SKILLS;

  const candidates = new Map<string, { path: string; row: ChatCommandRow } | undefined>();
  let overflow = false;
  for (const raw of skills) {
    const { enabled, name, path, description } = record(raw);
    if (enabled !== true || typeof name !== "string" || name.length > CHAT_COMMAND_NAME_BYTES || !COMMAND_NAME.test(name) ||
        slashCommandTreatment("/" + name) || slashCommandTreatment("/" + name + " words")) continue;
    if (typeof path !== "string" || !isAbsolute(path) || Buffer.byteLength(path) > SKILL_PATH_BYTES ||
        /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(path)) continue;
    if (candidates.has(name)) {
      if (candidates.get(name)?.path !== path) candidates.set(name, undefined);
    } else if (candidates.size >= CHAT_COMMAND_ROWS) {
      overflow = true;
    } else {
      candidates.set(name, { path, row: { name, description: boundedLine(description, CHAT_COMMAND_DESCRIPTION_BYTES) } });
    }
  }
  const rows: ChatCommandRow[] = [];
  const paths = new Map<string, string>();
  for (const entry of candidates.values()) {
    if (!entry) continue;
    rows.push(entry.row);
    paths.set(entry.row.name, entry.path);
  }
  return { catalog: { state: "ready", rows, overflow }, paths };
}

export type CodexOptions = {
  command: string;
  // The command's arguments; `app-server` when none (tests run a fake script).
  args?: readonly string[];
  // The env an app server runs with: a chat's with its agent identity; with no agent id, none (the peek reader).
  env(agentId?: string): Record<string, string>;
  // Whether this Codex passed the version check (version.ts).
  supported(): boolean;
  terminalStop?(): boolean;
  nativePlan?(): boolean;
  modeList?(): boolean;
  // Whether this Codex can lead a project (version.ts).
  canLead?(): boolean;
  // Whether it takes a role notice in an open thread, which a lane needs too.
  takesNotices?(): boolean;
};

// One side of a unified diff: its context lines and the lines removed ("-") or added ("+"), without the headers.
// The file headers (`---`, `+++`) come only before the first hunk: inside a hunk such a line is a changed line whose
// text starts with -- or ++, so it stays in the review.
export function diffSide(diff: string, side: "-" | "+") {
  let inHunk = false;
  return diff.split("\n").filter((line) => {
    if (line.startsWith("@@")) return !(inHunk = true);
    return inHunk && (line.startsWith(side) || line.startsWith(" "));
  }).map((line) => line.slice(1)).join("\n");
}

// A page of thread/items/list (newest first) replayed oldest first, only the items older than `after` (an index in
// the page). Each entry is anchored at its page and index, so the view's next history page starts right before the
// oldest entry it showed; the anchor's offset is how many items are older (0: none, no further page). Returns how many
// items it showed.
function replayPage(replay: CodexTimeline, listed: Record<string, unknown>, page: string | null, after = -1,
  saved?: { approvals(ids: string[]): ReadonlyMap<string, ApprovalOutcome>; interrupted(ids: string[]): ReadonlySet<string>;
    undelivered(item: Record<string, unknown>): boolean }) {
  const items = Array.isArray(listed.data) ? (listed.data as unknown[]).map(record) : [];
  const more = typeof listed.nextCursor === "string" ? 1 : 0;
  const { timeline } = replay;
  const outcomes = saved?.approvals(items.map(({ item }) => record(item).id).filter((id): id is string => typeof id === "string"));
  const stopped = saved?.interrupted(items.map(({ turnId }) => turnId).filter((id): id is string => typeof id === "string"));
  let count = 0;
  for (let index = items.length - 1; index > after; index--) {
    const entry = items[index]!;
    timeline.historySource = { offset: items.length - 1 - index + more, uuid: JSON.stringify([page, index]) };
    const item = record(entry.item);
    if (saved?.undelivered(item)) continue;
    count++;
    const turnId = typeof entry.turnId === "string" ? entry.turnId : undefined;
    const outcome = typeof item.id === "string" ? outcomes?.get(item.id) : undefined;
    replay.item({ ...item, completedAtMs: item.completedAtMs ?? entry.completedAtMs ?? item.completedAtMs }, turnId, true,
      !!(turnId && stopped?.has(turnId) && outcome !== "denied"));
    if (outcome === "denied" && turnId) {
      const id = toolEntryId(String(item.id));
      const tool = timeline.rows.find((row) => row.id === id)?.tool;
      if (tool) timeline.approval(id, { tool: tool.name, state: "denied", summary: tool.inputSummary }, turnId);
    }
  }
  timeline.historySource = undefined;
  return count;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

// A model or effort as Codex names it. Only allow plain words.
const word = (value: unknown) => typeof value === "string" && /^\w[\w.:/-]{0,127}$/u.test(value) ? value : undefined;

function rejectsEffort(model: ChatModel | undefined, effort: SentEffort | undefined) {
  return effort !== undefined && effort !== "default" && model &&
    (model.id !== "default" || model.effortLevels || model.unavailableEffortLevels) && !model.effortLevels?.includes(effort);
}
const isAuthFailure = (error: unknown) => record(error).codexErrorInfo === "unauthorized" ||
  Object.values(record(record(error).codexErrorInfo)).some((info) => record(info).httpStatusCode === 401);

// Approve sends only "Implement the plan." The original plan stays in the thread.
function planReview(text: string) {
  return approvalReview(PLAN_EXIT_TOOL, { plan: visibleReviewText(text) }, {});
}

export class CodexChats extends ChatCore<CodexRuntime, CodexAnswer> {
  protected readonly profile = "codex-chat";
  private models?: ChatModel[];
  // Codex's default model, when its list names one, and each listed model's own default effort.
  private defaults: { model?: string; efforts: Map<string, string> } = { efforts: new Map() };
  private modelsReading?: Promise<void>;
  private modelsAsked = false;
  private modesAsked = false;
  unavailableModes?: string[];
  private readonly roles = new RoleNotices(this.store);
  private readonly skills = new Map<string, CachedSkills>();
  private readonly skillWatches = new Map<Target, string>();
  private readonly readingSkills = new Map<string, SkillLookup>();
  private readonly withoutSkillsList = new WeakSet<AppServer>();
  private skillsRevision = 0;
  // One app server reads closed threads and provider metadata without starting a chat.
  private reader?: { server: AppServer; ready: Promise<void>; idle?: ReturnType<typeof setTimeout> };
  private readonly outputAnchors = new Map<string, string>();

  constructor(
    store: StateStore,
    clock: ChatClock,
    workspace: (target: Target) => Workspace | undefined,
    verifyWorkspace: (cwd: string) => Promise<boolean>,
    private readonly codex: CodexOptions,
    recoveryBlocked?: () => boolean,
    sessionBlocked?: (sessionId: string) => boolean,
    private readonly tasksChanged?: () => void,
    private readonly parentChats?: (id: string) => PlanParent | undefined,
    private readonly revokeIdentity?: (id: string) => void,
  ) {
    super(store, clock, workspace, verifyWorkspace, recoveryBlocked, sessionBlocked);
  }

  protected available() {
    return this.codex.supported();
  }

  protected nativeModeNotice(mode: ChatSettings["mode"]) {
    if (mode !== "bypass") return "This chat now uses Codex's own limits for this mode.";
  }

  protected async load(room: Room, cwd: string) {
    const history = room.history;
    try {
      if ((!room.binding.delivered && !this.available()) || !await this.verifyWorkspace(cwd)) throw new Error("Codex or its workspace is unavailable");
      if (this.closed || this.rooms.get(room.binding.agentId) !== room) return;
      const timeline = new Timeline(this.clock.now);
      const opening = this.runtime(room, cwd);
      void opening.then((runtime) => this.checkAuth(room, runtime)).catch(() => {});
      if (room.binding.delivered) {
        const runtime = await opening;
        await this.thread(room, runtime, cwd);
        const listed = record(await runtime.server.request("thread/items/list",
          { threadId: room.binding.nativeId, sortDirection: "desc", limit: HISTORY_ITEMS }, REQUEST_MS));
        if (this.closed || room.history !== history || room.runtime !== runtime) return;
        if (room.plan) this.restorePlan(room, listed);
        replayPage(new CodexTimeline(timeline, cwd, room.helpers), listed, null, -1, this.savedDecisions(room.binding));
        timeline.hasSavedHistory = Array.isArray(listed.data) && listed.data.length > 0;
      }
      if (this.closed || room.history !== history) return;
      // A prompt being sent stays on the new timeline, as a Claude chat's does (a lane's opening message).
      const pending = room.timeline.rows.find((entry) => entry.role === "user" && entry.streaming);
      if (pending) timeline.user(pending.id, pending.text, pending.turnId, pending.at, true);
      room.timeline = timeline;
      room.state = room.binding.stopped ? "error" : "ready";
      room.revision++;
    } catch {
      if (this.closed || room.history !== history) return;
      room.state = "error";
      // Codex may be back by then: a new watch or a send loads again.
      room.loadFailed = true;
      room.revision++;
    }
  }

  override view(target: Target & { watchId: string }) {
    const view = super.view(target);
    const plan = this.rooms.get(target.agentId)?.plan;
    const card = plan && view.approvals?.find(({ id }) => id === plan.ref.id);
    if (plan && card) {
      card.tool = "Proposed plan";
      if (card.reviewable) view.entries = view.entries.filter(({ id }) => id !== `plan:${plan.ref.itemId}:0`);
    }
    if (view.state === "ready" && (this.rooms.get(target.agentId) as Room | undefined)?.helpers?.listed.length) view.helperDetails = true;
    return view;
  }

  // Replaying history never creates an approval. Only an unchanged, still-current reference can restore one.
  private restorePlan(room: Room, listed: Record<string, unknown>) {
    const plan = room.plan!;
    const { agentId, providerTurn, itemId } = plan.ref;
    const rows = Array.isArray(listed.data) ? listed.data.map(record) : [];
    const latest = rows.find((row) => record(row.item).type === "plan");
    const item = record(latest?.item);
    if (rows[0]?.turnId === providerTurn && latest?.turnId === providerTurn && item.id === itemId &&
        typeof item.text === "string" && item.text.trim() && (!this.available() || this.codex.nativePlan?.())) {
      plan.review = planReview(item.text);
      return;
    }
    const agent = this.store.get("agent", agentId);
    if (!agent) return;
    const status = this.status("ready", "protocol");
    this.store.write(() => {
      this.discardPlan(room, agent.sessionId);
      this.putStatus(agentId, status);
    });
    room.plan = undefined;
    room.status = status;
  }

  liveTasks(agentId: string) {
    const room = this.rooms.get(agentId) as Room | undefined;
    const helpers = room?.helpers;
    if (helpers && room?.runtime && !room.runtime.closing) return { active: helpers.summary, lastEnd: helpers.lastEnd,
      graceUntil: helpers.lastHelperEnd ? helpers.lastHelperEnd + BACKGROUND_WAKE_GRACE_MS : 0,
      holdCommands: helpers.listed.some(({ present, detail }) => present && (detail.state === "Running" || detail.state === "Stopping")) };
  }

  taskActivity() {
    return [...this.rooms.keys()].flatMap((agentId) => {
      const tasks = this.liveTasks(agentId)?.active;
      return tasks ? [{ agentId, ...tasks }] : [];
    });
  }

  private async checkTerminals(room: Room, runtime: CodexRuntime) {
    const candidates = room.helpers?.listed.filter(({ detail, terminated }) => detail.kind === "command" &&
      (detail.state === "Running" || detail.state === "Stopping" && terminated));
    if (!candidates?.length || runtime.closing || !runtime.threadId) return;
    const check = room.terminalCheck = runtime.server.request("thread/backgroundTerminals/list",
      { threadId: runtime.threadId, limit: 100 }, 10_000).catch(() => undefined);
    const { data, nextCursor } = record(await check);
    if (room.runtime !== runtime || runtime.closing || room.terminalCheck !== check) return;
    const terminals = Array.isArray(data) ? data.map(record) : undefined;
    for (const item of candidates) {
      const { detail, processId, present, terminated } = item;
      if (detail.state !== "Running" && !(detail.state === "Stopping" && terminated)) continue;
      item.present = !!processId && !!terminals?.some((entry) => entry.itemId === detail.id.slice(8) && entry.processId === processId);
      if (item.present ? present || detail.state !== "Running" : !terminals || nextCursor) continue;
      room.helpers?.update(room.timeline, item, item.present ? "Running" : terminated ? "Stopped" : "Ended");
      room.revision++;
    }
    this.tasksChanged?.();
    return true;
  }

  async helperDetails(target: Target & { watchId: string }, id?: string, _version?: number, stop?: boolean, _saved?: boolean) {
    const space = this.workspace(target);
    const room = this.rooms.get(target.agentId) as Room | undefined;
    if (!space || !room?.watchIds?.has(target.watchId) || this.closed) return;
    const listed = room.helpers?.listed ?? [];
    const selected = id ? listed.find(({ detail }) => detail.id === id) : listed[0];
    const response = (detail?: ChatHelpers["detail"], stopFailed = stop) => ({ more: listed.length > 40, detail, stopFailed,
      rows: (room.helpers?.listed ?? []).slice(0, 40).map(({ detail: { id, name, kind, state, elapsed } }) => ({ id, name, kind, state, elapsed })) });
    if (!selected || stop && !id) return response();
    const runtime = room.runtime?.closing ? undefined : room.runtime;
    const { detail, processId } = selected;
    if (detail.kind === "helper") {
      const child = !stop && await runtime?.server.request("thread/items/list",
        { threadId: detail.id.slice(7), limit: 40, sortDirection: "desc" }, 10_000).catch(() => undefined);
      return response({ ...detail, ...childDetails(child, space.cwd) });
    }
    const checked = runtime && (detail.state === "Running" || selected.terminated && detail.state === "Stopping") &&
      await this.checkTerminals(room, runtime);
    const canStop = !!(checked && selected.present && this.codex.terminalStop?.() && detail.state === "Running");
    if (!stop || detail.state === "Stopping") return response({ ...detail, canStop }, false);
    if (!canStop || !runtime || runtime.threadId !== room.binding.nativeId ||
        !room.watchIds.has(target.watchId) || this.workspace(target)?.cwd !== space.cwd) return response();
    detail.state = "Stopping";
    const stopped = record(await runtime.server.request("thread/backgroundTerminals/terminate",
      { threadId: runtime.threadId, processId }, 10_000).catch(() => undefined)).terminated === true;
    selected.terminated = stopped;
    if (stopped && detail.exitCode === -1 && room.runtime === runtime && !runtime.closing) {
      room.helpers?.update(room.timeline, selected, "Stopped");
      room.revision++;
    } else if (stopped) await this.checkTerminals(room, runtime);
    else if (detail.state === "Stopping") detail.state = "Running";
    return response({ ...detail, canStop: !stopped && detail.state === "Running" }, !stopped);
  }

  private savedDecisions(binding: Binding) {
    return {
      approvals: (ids: string[]) => this.store.conversations.approvals(binding, ids),
      interrupted: (ids: string[]) => this.store.conversations.interruptedTurns(binding.agentId, ids),
      // A lane's report whose turn failed before it was heard. Codex keeps it, and Lanehouse sends it again as a new message.
      undelivered: ({ type, clientId, content }: Record<string, unknown>) => {
        const words = Array.isArray(content) ? record(content[0]).text : undefined;
        if (type !== "userMessage" || typeof clientId !== "string" || typeof words !== "string" || !reportOf(clientId, words)) return false;
        const status = this.store.receipt(clientId)?.receipt.status;
        return status === "rejected" || status === "outcome_unknown";
      },
    };
  }

  // An older page of the thread's items, from the cursor the page after it gave; a closed chat shows a gap.
  protected async savedStepOutput(binding: Binding, cwd: string, toolUseId: string) {
    const room = this.rooms.get(binding.agentId);
    const server = room?.runtime?.closing || !room?.runtime?.server.running ? await this.peekReader(cwd) : room.runtime.server;
    const origin = room?.binding.nativeId === binding.nativeId ? room.timeline.origin(toolEntryId(toolUseId)) : undefined;
    const anchor: unknown = origin && JSON.parse(origin.uuid);
    let cursor = Array.isArray(anchor) && typeof anchor[0] === "string" ? anchor[0]
      : this.outputAnchors.get(binding.nativeId + ":" + toolUseId);
    const deadline = performance.now() + 3500;
    for (let page = 0; page < 8 && performance.now() < deadline; page++) {
      const listed = record(await server.request("thread/items/list", { threadId: binding.nativeId, sortDirection: "desc",
        limit: HISTORY_ITEMS, ...(cursor && { cursor }) }, Math.max(1, deadline - performance.now())));
      const item = Array.isArray(listed.data) && listed.data.map(record).map((row) => record(row.item)).find(({ id }) => id === toolUseId);
      if (item && item.type === "commandExecution" && typeof item.aggregatedOutput === "string") {
        return { text: item.aggregatedOutput, ...(savedCommandPartial(item.aggregatedOutput) && { partial: "provider" as const }) };
      }
      if (item && item.type === "fileChange" && Array.isArray(item.changes)) {
        return { text: item.changes.map((change) => record(change).diff).filter((diff) => typeof diff === "string").join("\n") };
      }
      if (item || typeof listed.nextCursor !== "string" || cursor === listed.nextCursor) return;
      cursor = listed.nextCursor;
    }
  }

  protected async segmentPage(binding: CurrentBinding, cut: HistoryCut, cwd: string) {
    const runtime = this.rooms.get(binding.agentId)?.runtime;
    let anchor: unknown;
    try { anchor = cut.at && "uuid" in cut.at ? JSON.parse(cut.at.uuid) : undefined; } catch {}
    if (!runtime?.threadId || runtime.closing || !Array.isArray(anchor)) return;
    const [page, index] = anchor as [unknown, unknown];
    if ((page !== null && typeof page !== "string") || typeof index !== "number") return;
    const list = (cursor: string | null) => runtime.server.request("thread/items/list", { threadId: binding.nativeId,
      ...(cursor !== null && { cursor }), sortDirection: "desc", limit: HISTORY_ITEMS }, REQUEST_MS).then(record);
    const timeline = new Timeline(this.clock.now);
    const replay = new CodexTimeline(timeline, cwd, (this.rooms.get(binding.agentId) as Room | undefined)?.helpers);
    const saved = this.savedDecisions(binding);
    let outputPage = page;
    for (let read = 1, after = index; ; read++, after = -1) {
      const listed = await list(outputPage);
      if (replayPage(replay, listed, outputPage, after, saved) || typeof listed.nextCursor !== "string") break;
      outputPage = listed.nextCursor;
      if (read < HISTORY_PAGES) continue;
      // Nothing to show yet: the next request goes on from here.
      timeline.hasEarlierRows = true;
      timeline.historyHead = { offset: 1, uuid: JSON.stringify([outputPage, -1]) };
      break;
    }
    if (outputPage) {
      for (const row of timeline.rows) {
        if (!row.tool?.omittedLines && !row.tool?.partial) continue;
        this.outputAnchors.set(binding.nativeId + ":" + row.id.slice("tool:".length), outputPage);
        if (this.outputAnchors.size > 512) this.outputAnchors.delete(this.outputAnchors.keys().next().value!);
      }
    }
    return segmentTail(timeline, binding, VIEW_BYTES);
  }

  commandCatalog(target: Target): ChatCommandCatalog {
    const space = this.workspace(target);
    if (!space || this.closed || this.recoveryBlocked?.() || !this.available() ||
        this.rooms.get(space.agent.id)?.binding.stopped) return FAILED_COMMANDS;
    const catalog = this.skills.get(space.cwd)?.catalog;
    if (catalog?.state === "failed" && this.readingSkills.has(space.cwd)) return LOADING_COMMANDS;
    return catalog ?? LOADING_COMMANDS;
  }

  async verifyCommandTarget(target: Target) {
    const space = this.workspace(target);
    return !!space && !this.closed && await this.verifyWorkspace(space.cwd).catch(() => false) &&
      !this.closed && this.workspace(target)?.cwd === space.cwd;
  }

  requestCommands(target: Target, _order: number, refresh?: boolean) {
    const space = this.workspace(target);
    const room = space && this.rooms.get(space.agent.id);
    if (!space || this.closed || this.recoveryBlocked?.() || !this.available() || room?.binding.stopped) return;
    if (room) room.cwd = space.cwd;
    this.skillWatches.set(target, space.cwd);
    void this.readSkills(space.cwd, refresh);
  }

  unwatchCommands(target: Target) {
    if (this.skillWatches.delete(target)) this.trimSkills();
  }

  protected forgetWorkspace(cwd: string) {
    this.skills.delete(cwd);
    this.readingSkills.delete(cwd);
  }

  // Only idle folders count toward the limit. An open watch must keep its catalog when another folder opens.
  private trimSkills() {
    const pinned = new Set(this.skillWatches.values());
    const idle = [...this.skills.keys()].filter((cwd) => !pinned.has(cwd));
    for (const cwd of idle.slice(0, Math.max(0, idle.length - SKILLS_FOLDER_LIMIT))) this.skills.delete(cwd);
  }

  private readSkills(cwd: string, forceReload = false): Promise<Skills> {
    const reading = this.readingSkills.get(cwd);
    if (reading && (!forceReload || reading.forceReload)) return reading.request;
    const cached = this.skills.get(cwd);
    if (!forceReload && cached?.revision === this.skillsRevision && cached.expires > this.clock.now()) return Promise.resolve(cached);
    if ((!reading && this.readingSkills.size >= SKILLS_FOLDER_LIMIT) || this.closed) return Promise.resolve(FAILED_SKILLS);
    const revision = this.skillsRevision;
    const request = this.lookupSkills(cwd, forceReload).then((skills) => {
      if (this.closed) return FAILED_SKILLS;
      if (skills.catalog.state === "failed") {
        const current = this.skills.get(cwd);
        if (current?.catalog.state === "ready") return current;
        if (cached?.catalog.state === "ready") return cached;
      }
      // Existing callers keep their result after a close or refresh invalidates this cache write.
      if (this.readingSkills.get(cwd)?.request !== request) return skills;
      this.skills.delete(cwd);
      const expires = this.clock.now() + (skills.catalog.state === "ready" ? SKILLS_CACHE_MS : 0);
      this.skills.set(cwd, { ...skills, revision, expires });
      this.trimSkills();
      return skills;
    }).finally(() => {
      if (this.readingSkills.get(cwd)?.request === request) this.readingSkills.delete(cwd);
    });
    this.readingSkills.set(cwd, { request, forceReload });
    return request;
  }

  private lookupSkills(cwd: string, forceReload: boolean): Promise<Skills> {
    const controller = new AbortController();
    const timeout = Promise.withResolvers<Skills>();
    const cancel = this.clock.after(SKILLS_MENU_TIMEOUT_MS, () => {
      controller.abort();
      timeout.resolve(FAILED_SKILLS);
    });
    return Promise.race([this.listSkills(cwd, forceReload, controller.signal), timeout.promise]).finally(cancel);
  }

  private async listSkills(cwd: string, forceReload: boolean, signal: AbortSignal): Promise<Skills> {
    try {
      if (!await this.verifyWorkspace(cwd) || this.closed || signal.aborted) return FAILED_SKILLS;
      const server = await this.peekReader(cwd);
      if (this.closed || signal.aborted) return FAILED_SKILLS;
      if (this.withoutSkillsList.has(server)) return EMPTY_SKILLS;
      const params = { cwds: [cwd], ...(forceReload && { forceReload: true }) };
      const result = await server.request("skills/list", params, SKILLS_MENU_TIMEOUT_MS).catch((error: unknown) => {
        if (!(error instanceof AppServerError) || error.code !== -32601) throw error;
        this.withoutSkillsList.add(server);
        return undefined;
      });
      if (!await this.verifyWorkspace(cwd)) return FAILED_SKILLS;
      return this.withoutSkillsList.has(server) && result === undefined ? EMPTY_SKILLS : folderSkills(result, cwd);
    } catch {
      return FAILED_SKILLS;
    }
  }

  private async turnInput(cwd: string, message: string): Promise<(SkillInput | TextInput)[]> {
    const textInput = (text: string): TextInput => ({ type: "text", text, text_elements: [] });
    const leading = message.trimStart();
    const match = /^\/([\w:-]+)(?=\s|$)/u.exec(leading);
    const name = match?.[1];
    if (!match || !name || name.length > CHAT_COMMAND_NAME_BYTES || slashCommandTreatment(message)) return [textInput(message)];
    const cached = this.skills.get(cwd) ?? FAILED_SKILLS;
    const timeout = Promise.withResolvers<Skills>();
    const cancel = this.clock.after(SKILL_SEND_TIMEOUT_MS, () => timeout.resolve(cached));
    const { paths } = await Promise.race([this.readSkills(cwd), timeout.promise]).finally(cancel);
    const path = paths.get(name);
    if (!path) return [textInput(message)];
    const words = leading.slice(match[0].length).replace(/^[ \t]/u, "");
    const skill: SkillInput = { type: "skill", name, path };
    return words.trim() ? [skill, textInput(words)] : [skill];
  }

  // A closed chat's last reply, read from its thread without loading it (no writer lock, so a terminal holding the
  // thread is not disturbed). One reader app server serves every peek; starting one takes about 0.6 s, so it stays
  // up while peeks keep coming and the first peek after a quiet spell may time out.
  protected async verifiedPeekHistory(binding: Binding, cwd: string): Promise<ChatPeekSummary> {
    const unavailable = { state: "unavailable" as const, reason: "HISTORY_UNAVAILABLE" as const };
    try {
      if (!binding.delivered || !await this.verifyWorkspace(cwd)) return unavailable;
      const server = await this.peekReader(cwd);
      const listed = record(await server.request("thread/items/list",
        { threadId: binding.nativeId, sortDirection: "desc", limit: PEEK_ITEMS }, REQUEST_MS));
      const timeline = new Timeline(this.clock.now);
      replayPage(new CodexTimeline(timeline, cwd), listed, null);
      if (!await this.verifyWorkspace(cwd)) return unavailable;
      return { state: "ready", reply: timeline.latestReply };
    } catch {
      return unavailable;
    }
  }

  private async peekReader(cwd: string) {
    const reader = this.reader;
    if (reader?.server.running) {
      clearTimeout(reader.idle);
      reader.idle = setTimeout(() => void reader.server.close(), READER_IDLE_MS);
      await reader.ready;
      return reader.server;
    }
    const server = new AppServer({ command: this.codex.command, args: this.codex.args, cwd, env: this.codex.env(),
      onNotification: (method) => { if (method === "skills/changed") this.skillsRevision++; },
      onRequest: async (method) => method === "item/tool/requestUserInput"
        ? { answers: {} } : { decision: "cancel" }, onExit: () => {} });
    const ready = server.request("initialize", {
      clientInfo: { name: "lanehouse", title: "Lanehouse", version: "0" }, capabilities: { experimentalApi: true },
    }, REQUEST_MS).then(() => server.notify("initialized"), (error: unknown) => {
      // A reader that never initialized is closed and not reused: the next peek starts a fresh one.
      if (this.reader?.server === server) {
        clearTimeout(this.reader.idle);
        this.reader = undefined;
      }
      void server.close();
      throw error;
    });
    this.reader = { server, ready, idle: setTimeout(() => void server.close(), READER_IDLE_MS) };
    await ready;
    return server;
  }

  protected async closeDriver() {
    clearTimeout(this.reader?.idle);
    await this.reader?.server.close();
  }

  // A turn running at a restart is not proven delivered: its outcome is unknown.
  protected async hasSavedPrompt(_binding: Binding, _cwd: string) {
    return false;
  }

  async laneSignedOut(target: Target) {
    const space = this.workspace(target);
    const room = space && !this.closed && this.room(space.agent);
    if (!room || !space) return false;
    await (room.loading ?? this.startLoad(room, space.cwd));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const check = room.runtime?.ready?.then((runtime) => this.checkAuth(room, runtime)).catch(() => true);
      if (!check) return false;
      return !await Promise.race([check, new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), AUTH_MS); })]);
    } finally { clearTimeout(timer); }
  }

  private checkAuth(room: Room, runtime: CodexRuntime, fresh = false): Promise<boolean> {
    if (runtime.accountUnsupported) return Promise.resolve(true);
    if (runtime.authPending && runtime.authRead && !fresh) return runtime.authRead;
    room.authChecked = this.clock.monotonicNow();
    runtime.authPending = true;
    const read: Promise<boolean> = runtime.server.request("account/read", {}, AUTH_MS).catch((error: unknown) => error).then((result) => {
      if (this.closed || room.runtime !== runtime || runtime.closing) return true;
      if (runtime.authRead !== read) return runtime.authRead ?? (room.auth !== SIGNED_OUT);
      if (result instanceof AppServerError && result.code === -32601) { runtime.accountUnsupported = true; return true; }
      const { account, requiresOpenaiAuth } = record(result);
      if (typeof requiresOpenaiAuth === "boolean") room.needsLogin = requiresOpenaiAuth;
      if (account === null && requiresOpenaiAuth === true) {
        delete room.account;
        delete room.authRefused;
        runtime.signedOutTurn = room.turn?.id;
        if (room.auth !== SIGNED_OUT) { room.auth = SIGNED_OUT; room.revision++; }
        return false;
      }
      const { type, email } = record(account);
      const mode = word(type) ?? (requiresOpenaiAuth === false ? "none" : undefined);
      if (mode) {
        const identity = typeof email === "string" ? createHash("sha256").update(JSON.stringify([mode, email])).digest("hex") : mode;
        if (!room.authRefused || room.needsLogin === false || (room.account && identity !== room.account)) this.signedIn(room);
        room.account = identity;
      } else if (room.auth?.state !== "signed_out") {
        const routingTimeout = result instanceof AppServerError && result.code === -32603 && result.message.includes("workspace routing discovery timed out");
        const hint = routingTimeout ? "Codex sign-in check failed: workspace routing discovery timed out."
          : "The Codex app server did not answer the sign-in check.";
        room.auth = { state: "unavailable", label: "Codex sign-in check unavailable", hint };
        room.revision++;
      }
      return true;
    }).finally(() => { if (runtime.authRead === read) delete runtime.authPending; });
    return runtime.authRead = read;
  }

  private signedIn(room: Room, answered = false) {
    delete room.authRefused;
    if (room.auth !== SIGNED_IN) { room.auth = SIGNED_IN; room.revision++; }
    this.resumeAuthQueue(room, answered);
  }

  private resumeAuthQueue(room: Room, answered = false) {
    if (!room.authQueue || (room.turn && !answered) || room.auth !== SIGNED_IN) return;
    delete room.authQueue;
    if (room.stopsPending || room.turn?.interrupt) return;
    if (room.queue) delete room.queue.paused;
    this.advance(room);
  }

  protected override finish(...args: Parameters<ChatCore<CodexRuntime, CodexAnswer>["finish"]>) {
    const [room, outcome, receipt, source] = args;
    const turn = room.turn;
    if (outcome === "failed" && turn?.approvedPlan && !turn.interrupt && !turn.submitted && !turn.delivered) {
      room.timeline.notice("The plan was approved, but Codex did not start. Write a message to continue.", turn.id);
    }
    // A transport or startup failure can end the turn without a turn/completed notification.
    if (outcome !== "completed" && source !== "result" && receipt.code !== "SIGN_IN_REQUIRED") delete (room as Room).authQueue;
    super.finish(...args);
  }

  protected async send(room: Room, target: Target & { text: string }, cwd: string, turn: Turn) {
    const listed = this.models;
    if (!room.loading || room.loadFailed) this.startLoad(room, cwd);
    await room.loading;
    if (!this.active(room, turn)) return;
    if (room.state === "error" || !this.workspace(target) || !await this.verifyWorkspace(cwd)) {
      return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    if (!this.active(room, turn) || turn.interrupt) return;
    const runtime = await this.runtime(room, cwd);
    const knownOut = room.auth === SIGNED_OUT;
    const allowed = knownOut ? await this.checkAuth(room, runtime, true) : (void this.checkAuth(room, runtime), true);
    if (allowed && this.active(room, turn) && !turn.interrupt) await this.thread(room, runtime, cwd, turn);
    if (!this.active(room, turn) || turn.interrupt) return;
    if (!allowed || (room.auth === SIGNED_OUT && (!knownOut || runtime.signedOutTurn === turn.id))) {
      if (room.queue && !room.queue.paused && !room.stopsPending) room.authQueue = true;
      return this.finish(room, "failed", { ...reject("SIGN_IN_REQUIRED"), detail: SIGNED_OUT.hint });
    }
    const { named, stillRuns } = this.naming(runtime, turn.settings?.model, turn.effort);
    const planning = turn.settings?.mode === "plan";
    const nativePlan = this.codex.nativePlan?.();
    const collaborationMode = nativePlan ? this.collaboration(runtime, named, planning) : undefined;
    if (nativePlan && planning && !collaborationMode) {
      return this.finish(room, "failed", { ...reject("INVALID_COMMAND"), detail: PLAN_MODEL_REQUIRED });
    }
    // The saved effort was either checked when chosen or left to Codex before discovery.
    // A queued prompt can still carry a different effort after the chat changes model.
    const refusal = this.effortRefusal(listed, turn.settings, turn.effort);
    if (refusal) return this.finish(room, "failed", refusal);
    runtime.turnModel = stillRuns?.model ?? turn.settings?.model ?? "default";
    const { sandbox, approvalPolicy, approvalsReviewer } = this.mode(room, turn);
    runtime.fullAccess = sandbox === "danger-full-access";
    runtime.planning = collaborationMode?.mode === "plan";
    const input = await this.turnInput(cwd, target.text);
    // Last, so the role is the one the chat has as the turn starts.
    await this.tellRole(room, runtime);
    if (!this.active(room, turn) || turn.interrupt) return;
    if (turn.deliver && !turn.deliver()) {
      this.finish(room, "failed", reject("STALE_REQUEST"));
      return this.advance(room);
    }
    const started = record(await runtime.server.request("turn/start", {
      threadId: runtime.threadId, input, clientUserMessageId: turn.commandId,
      ...named, collaborationMode,
      approvalPolicy, approvalsReviewer, sandboxPolicy: codexSandboxPolicy(sandbox),
    }, REQUEST_MS));
    turn.submitted = true;
    if (named.model || named.effort) runtime.thread = { ...runtime.thread, ...named, left: true };
    const codexTurn = record(started.turn).id;
    if (typeof codexTurn === "string") runtime.codexTurn = codexTurn;
  }

  protected stopRuntime(room: Room & { turn: Turn }, turn: Turn, runtime: CodexRuntime | undefined, force: boolean | undefined) {
    delete room.authQueue;
    if (!runtime || !runtime.codexTurn || !turn.submitted) {
      if (!runtime) return this.finish(room, "cancelled", reject("UNAVAILABLE"));
      void this.closeInterrupted(room, runtime, turn);
      return;
    }
    if (force) {
      void this.closeInterrupted(room, runtime, turn, { turnId: runtime.codexTurn, unfinishedSteps: runtime.map.unfinishedSteps });
      return;
    }
    runtime.interrupted = true;
    void runtime.server.request("turn/interrupt", { threadId: runtime.threadId, turnId: runtime.codexTurn }, REQUEST_MS)
      .catch(() => this.unconfirmedInterrupt(room, turn));
  }

  // The answer goes back as text the running turn takes in (turn/steer).
  protected questionAnswer(ask: Extract<Ask, { kind: "question" }>, reply: Exclude<Answer["reply"], { kind: "decline" }>, lead?: boolean) {
    const mapped = replyAnswers(ask.held, reply, false, lead);
    if (mapped === "INVALID_COMMAND") return mapped;
    const text = Object.entries(mapped.answers).map(([question, answer]) => `${question}\nAnswer: ${answer}`).join("\n\n");
    return { result: { text }, items: mapped.items };
  }

  // Allow once or Deny on a held approval: the decision is saved first, then Codex gets accept or decline. The
  // command must still be authorized after the awaited workspace check, as in a Claude chat.
  async decide(target: Decide, isActive?: () => boolean, signedInPage = true): Promise<Receipt> {
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return reject("FORBIDDEN");
    if (isActive?.() === false || this.closed || this.recoveryBlocked?.()) return reject("UNAVAILABLE");
    const room = this.rooms.get(space.agent.id);
    if (room?.plan) return signedInPage ? this.decidePlan(room, target) : reject("FORBIDDEN");
    const ask = room && this.liveApproval(room, target);
    if (!room || !ask) return reject("STALE_REQUEST");
    const outcome = target.decision === "allow_once" ? "allowed" : "denied";
    if (target.reason !== undefined || (outcome === "allowed" && !ask.body.reviewable)) return reject("INVALID_COMMAND");
    const recipient = ask.programInput;
    const current = recipient && ask.runtime.programs.get(recipient.itemId);
    if (outcome === "allowed" && recipient &&
        (!current || current.command !== recipient.command || current.sessionId !== recipient.sessionId)) {
      return reject("STALE_REQUEST");
    }
    try {
      if (!this.store.write(() => this.store.conversations.settleApproval(room.binding, ask.toolUseID, outcome))) {
        return reject("STALE_REQUEST");
      }
    } catch {
      return reject("UNAVAILABLE");
    }
    this.settle(room, ask, outcome, { decision: outcome === "allowed" ? "accept" : "decline" });
    return { status: "applied" };
  }

  private effortRefusal(listed: ChatModel[] | undefined, settings: ChatSettings | undefined, effort?: SentEffort): Receipt | undefined {
    const model = listed?.find(({ id }) => id === (settings?.model ?? "default"));
    if (effort !== settings?.effort && model && rejectsEffort(model, effort)) {
      return { ...reject("INVALID_COMMAND"),
        detail: `${model.label} does not take ${effort} effort. Check the effort in the menu, then send again. Your draft was kept.` };
    }
  }

  // Check known refusals before a message or decision consumes a finished plan. On approval
  // the transaction already holds the return mode, which can run without a known model.
  protected workingCapacity(room: Room, target: Send): Receipt | undefined {
    if (!room.plan) return;
    if (room.auth === SIGNED_OUT) return reject("SIGN_IN_REQUIRED");
    const settings = this.store.get("session", target.sessionId)?.chatSettings;
    if (settings?.mode === "plan" && this.codex.nativePlan?.() && room.runtime &&
        !this.collaboration(room.runtime, this.naming(room.runtime, settings.model).named, true)) {
      return { ...reject("INVALID_COMMAND"), detail: PLAN_MODEL_REQUIRED };
    }
    return this.effortRefusal(this.models, settings, target.effort);
  }

  // There is no provider callback after turn/completed. Claim the decision and reserve exactly one
  // new prompt in the same transaction. A refused reservation rolls back the mode and the claim.
  private decidePlan(room: Room, target: Decide): Receipt {
    const review = this.planApproval(room, target);
    if (!review || !this.store.get("request", target.requestId)) return reject("STALE_REQUEST");
    if (!this.available() || !this.codex.nativePlan?.() || !room.runtime?.server.running || room.runtime.closing) {
      return reject("UNAVAILABLE");
    }
    const approve = target.decision === "allow_once";
    if (approve && (!review.body.reviewable || target.reason !== undefined)) return reject("INVALID_COMMAND");
    const { sessionId, agentId, generation } = target;
    if (this.sessionBlocked?.(sessionId)) return reject("SESSION_BUSY");
    const settings = this.store.get("session", sessionId)?.chatSettings;
    if (settings?.mode !== "plan") return reject("STALE_REQUEST");
    const mode = approve ? this.returnMode(room, sessionId, this.parentChats) : "plan";
    const reason = target.reason?.trim();
    const text = approve ? "Implement the plan." : reason ? "Keep planning.\n\n" + reason : "Keep planning.";
    let refused: Receipt | undefined;
    try {
      return this.store.write(() => {
        if (!this.store.conversations.settleApproval(room.binding, target.requestId, approve ? "allowed" : "denied")) {
          return { receipt: reject("STALE_REQUEST") };
        }
        this.savePlanDecisionMode(sessionId, mode);
        const attempt = this.reserve({ sessionId, agentId, generation, text, approvals: true,
          effort: settings.effort ?? "default" }, crypto.randomUUID());
        if (!attempt.turn) {
          refused = attempt.receipt;
          throw new Error("Plan follow-up refused");
        }
        if (approve) attempt.turn.approvedPlan = true;
        return { receipt: { status: "applied" as const }, dispatch: attempt.dispatch };
      }, (attempt) => {
        if (attempt.dispatch && mode === "bypass") this.revokeIdentity?.(agentId);
        attempt.dispatch?.();
      }).receipt;
    } catch {
      return refused ?? reject("UNAVAILABLE");
    }
  }

  // The chat's mode as app-server fields, from the table the Codex lane uses too (permissions.ts). A turn uses the
  // settings the core captured when it accepted the send, so a mode changed while the turn starts applies to the next one.
  private mode(room: Room, turn?: Turn) {
    const agent = this.store.get("agent", room.binding.agentId);
    const mode = turn ? turn.settings?.mode : agent && this.store.get("session", agent.sessionId)?.chatSettings?.mode;
    const { sandbox, approvalPolicy, reviewer } = codexPermissions(mode);
    return { sandbox, approvalPolicy, approvalsReviewer: reviewer };
  }

  // Codex keeps the model and effort a turn names for the thread's later turns. So on Default a
  // turn names Codex's own default when the thread is on another, and nothing when it is not. When that default is not
  // known, nothing is named and `stillRuns` says what still applies.
  private naming(runtime: CodexRuntime, model = "default", effort: string = "default") {
    const { thread, config } = runtime;
    const named: { model?: string; effort?: string } = {};
    const stillRuns: { model?: string; effort?: string } = {};
    const own = config.model ?? this.defaults.model;
    if (model !== "default") named.model = model;
    else if (thread.left && !own) stillRuns.model = thread.model;
    else if (thread.left && own !== thread.model) named.model = own;
    if (effort !== "default") named.effort = effort;
    else if (thread.effort && (thread.left || named.model)) {
      const level = config.effort ?? this.defaults.efforts.get(named.model ?? thread.model ?? "");
      if (!level) stillRuns.effort = thread.effort;
      else if (level !== thread.effort) named.effort = level;
    }
    return { named, ...((stillRuns.model || stillRuns.effort) && { stillRuns }) };
  }

  // Codex keeps Plan until a turn explicitly selects Default. Its nested settings override the
  // turn's own, so fill in the values this turn would have kept, including on a resumed thread.
  private collaboration(runtime: CodexRuntime, named: { model?: string; effort?: string }, planning: boolean) {
    const model = named.model ?? runtime.thread.model ?? runtime.config.model ?? this.defaults.model;
    if (!model || model === "default") return;
    const effort = named.effort ?? runtime.thread.effort ?? runtime.config.effort ?? this.defaults.efforts.get(model);
    return { mode: planning ? "plan" : "default",
      settings: { model, reasoning_effort: effort ?? null, developer_instructions: null } };
  }

  canInheritFullAccess(agentId: string) {
    const room = this.rooms.get(agentId);
    return room?.turn ? room.turn.settings?.mode === "bypass" && room.runtime?.fullAccess === true
      : !room?.runtime || (!room.runtime.closing && (!room.runtime.threadId || room.runtime.fullAccess === true));
  }

  // A request from the app server: an approval becomes a card; anything else is declined.
  private async request(room: Room, runtime: CodexRuntime, method: string, params: unknown, requestId: number | string) {
    const turn = room.turn;
    if (method === "item/tool/requestUserInput") {
      // The request may contain secrets. Never turn it into a saved question or echo its contents.
      if (turn && !turn.interrupt && !this.closed && room.runtime === runtime) {
        room.timeline.notice("Codex asked a question in a way Lanehouse cannot show.", turn.id);
        room.revision++;
      }
      return { answers: {} };
    }
    const event = record(params);
    const itemId = typeof event.itemId === "string" && /^[\w-]{1,159}$/u.test(event.itemId) ? event.itemId : undefined;
    if (!turn || !itemId || this.closed || room.runtime !== runtime || turn.interrupt) return { decision: "cancel" };
    if (method !== COMMAND_APPROVAL && method !== EDIT_APPROVAL && method !== PERMISSIONS_APPROVAL) return { decision: "decline" };
    const stdin = method === COMMAND_APPROVAL && event.kind === "writeStdin";
    const hasApprovalId = event.approvalId != null;
    const approvalId = typeof event.approvalId === "string" && event.approvalId.length <= 256 ? event.approvalId : undefined;
    const identity = this.requestIdentity(turn, stdin ? `stdin:${crypto.randomUUID()}` : itemId, room);
    const toolUseID = approvalId !== undefined ? `approval:${itemId}:${approvalId}`
      : hasApprovalId || stdin ? `approval:${identity.id}` : itemId;
    const tool = stdin ? "Program input" : method === COMMAND_APPROVAL ? "Shell" : method === EDIT_APPROVAL ? "Edit" : "Permissions";
    if (room.asks.size + room.recoveredQuestions.size >= MAX_ASKS) {
      room.timeline.notice(APPROVAL_REFUSAL.queueFull, turn.id);
      room.timeline.refuseTool(identity.entryId!, APPROVAL_REFUSAL.queueFull, turn.id, tool);
      room.revision++;
      return { decision: "decline" };
    }
    const program = stdin ? runtime.programs.get(itemId) : undefined;
    let review: ApprovalBody = fallback({ tool }, "unsupported_input");
    let input: Record<string, unknown> = {};
    let file: ReturnType<typeof approvalReview>["file"];
    let cause: Parameters<typeof requestReview>[3];
    if (method === COMMAND_APPROVAL) {
      const details = commandDetails(event, runtime.cwd, program);
      cause = details.cause;
      input = { command: details.command };
      if (!cause) {
        ({ body: review, file } = approvalReview("Bash", input, {}));
        review = review.reviewable && review.summary.kind === "command"
          ? { ...review, tool, summary: { ...review.summary, ...details.scope } } : { ...review, tool };
      }
    } else if (method === EDIT_APPROVAL && runtime.changes.get(itemId)?.length === 1) {
      // One file: the same reviewable card as Claude's, from the whole change. An add is the new
      // file's text (a write card), a delete the old file's text, an update the two sides of its hunks. A change
      // that cannot be shown in full gets a card that cannot be allowed here: it is denied, or retried in the terminal.
      const [change] = runtime.changes.get(itemId)!;
      const path = resolve(runtime.cwd, change!.path);
      if (change!.kind === "add") {
        input = { file_path: path, content: change!.diff };
        ({ body: review, file } = approvalReview("Write", input, {}));
      } else if (change!.kind === "delete" || (change!.kind === "update" && !change!.moved && /^@@/mu.test(change!.diff))) {
        input = change!.kind === "delete" ? { file_path: path, old_string: change!.diff, new_string: "" }
          : { file_path: path, old_string: diffSide(change!.diff, "-"), new_string: diffSide(change!.diff, "+") };
        ({ body: review, file } = approvalReview("Edit", input, {}));
      }
    } else if (method === PERMISSIONS_APPROVAL) cause = "permissions_request";
    const body = approvalForBudget(requestReview(method, event, review,
      hasApprovalId && approvalId === undefined ? "unsupported_input" : cause), (candidate) => {
      const card = { ...identity, ...candidate, state: "pending" as const };
      return jsonSize(card) <= APPROVAL_BYTES && jsonSize(publicRequests(room, undefined, card)) <= PENDING_REQUEST_BYTES;
    });
    if (!body) return { decision: "decline" };
    const answer = Promise.withResolvers<CodexAnswer>();
    const ask: Ask = { ...identity, kind: "approval", runtime, toolUseID, body, resolve: answer.resolve,
      ...(stdin && { programInput: { itemId, ...program } }),
      hideLaneCommand: method === COMMAND_APPROVAL && !stdin && event.kind !== "command",
      unbind: () => {}, fromSubagent: false, row: { ...approvalRow(body.tool, input, "pending"), requestId: identity.id },
      file: body.reviewable ? file : undefined };
    if (this.hold(room, ask, turn, new AbortController().signal) !== "held") {
      room.timeline.refuseTool(identity.entryId!, APPROVAL_REFUSAL.unrecorded);
      return { decision: "decline" };
    }
    runtime.requests.set(String(requestId), ask.id);
    const result = await answer.promise.finally(() => runtime.requests.delete(String(requestId)));
    if ("decision" in result && result.decision === "accept" && method === COMMAND_APPROVAL && !stdin &&
        !hasApprovalId && !runtime.programs.has(itemId)) {
      rememberProgram(runtime, itemId, input.command);
    }
    return { decision: "decision" in result ? result.decision : "decline" };
  }

  // Codex asks in the default mode with a message that carries its questions, then waits.
  private question(room: Room, runtime: CodexRuntime, item: Record<string, unknown>) {
    const turn = room.turn;
    const id = typeof item.id === "string" ? item.id : undefined;
    const asked = Array.isArray(item.questions) ? item.questions.map(record) : [];
    if (!turn || !id || !asked.length || room.asks.size + room.recoveredQuestions.size >= MAX_ASKS) return;
    const input = { questions: asked.map((question) => ({
      question: String(question.title ?? ""), header: "Codex", multiSelect: false,
      options: (Array.isArray(question.options) ? question.options : []).map((label) => ({ label: String(label), description: "" })),
    })) };
    const held = heldQuestions(input, PENDING_REQUEST_BYTES);
    if (!held) return;
    const identity = this.requestIdentity(turn, id, room);
    // The question's row has a plain label, not Claude's question tool's name.
    room.timeline.toolRow(toolEntryId(id), "Question", undefined, "running", undefined, turn.id);
    const ask: Ask = { ...identity, kind: "question", input, held, runtime, unbind: () => {}, resolve: (result) => {
      if (!("text" in result) || room.runtime !== runtime || !runtime.codexTurn) return;
      void runtime.server.request("turn/steer", { threadId: runtime.threadId, expectedTurnId: runtime.codexTurn,
        input: [{ type: "text", text: result.text, text_elements: [] }] }, REQUEST_MS).catch(() => {});
    } };
    this.hold(room, ask, turn, new AbortController().signal);
  }

  protected endResult(ask: Ask, state: AskState): CodexAnswer {
    return { decision: ask.kind === "approval" && state === "denied" ? "decline" : "cancel" };
  }

  protected viewSettings(room: Room, cwd: string, sessionId: string, newWatch?: boolean) {
    const runtime = room.runtime;
    if (room.state === "ready" && newWatch && !runtime && !room.turn) { room.state = "loading"; void this.startLoad(room, cwd); }
    if (newWatch !== undefined && runtime?.initialized && runtime.server.running && !runtime.closing && (newWatch ||
        (room.auth?.state === "signed_out" && this.clock.monotonicNow() - (room.authChecked ?? 0) >= AUTH_POLL_MS))) {
      void this.checkAuth(room, runtime);
    }
    if (!room.binding.delivered) this.listModels(room, cwd);
    const saved = this.store.get("session", sessionId)?.chatSettings;
    const preview = saved?.mode === "plan" && room.plan?.review?.body.reviewable
      ? this.returnMode(room, sessionId, this.parentChats) : undefined;
    if (preview !== room.planPreview) { room.planPreview = preview; room.revision++; }
    const settings = preview ? { ...saved, mode: preview } : saved;
    const selectedModel = this.models?.find(({ id }) => id === (settings?.model ?? "default"));
    // A chat not resumed yet learns its thread's model before its next turn goes out.
    const stillRuns = room.runtime && this.naming(room.runtime, settings?.model, settings?.effort).stillRuns;
    const label = this.models?.find(({ id }) => id === stillRuns?.model)?.label;
    return { models: this.models, selectedModel, settings, stillRuns: stillRuns && { ...stillRuns, ...(label && { model: label }) } };
  }

  // Model, effort or mode for the chat's next turns. A model must be in Codex's list; an effort must be one
  // the chat's model takes.
  configure(target: Configure): { receipt: Receipt; dispatch?: () => void } {
    if ("ultracode" in target) return { receipt: reject("UNSUPPORTED_OPERATION") };
    const space = this.workspace(target);
    if (!space) return { receipt: reject("FORBIDDEN") };
    const room = this.room(space.agent);
    const session = this.store.get("session", target.sessionId);
    if (this.closed || !session || !room || room.generation !== target.generation) return { receipt: reject("NOT_FOUND") };
    const settings = { ...session.chatSettings };
    const model = (id: string | undefined) => this.models?.find((entry) => entry.id === (id ?? "default"));
    if ("model" in target) {
      if (target.model !== "default" && !model(target.model)) return { receipt: reject("INVALID_COMMAND") };
      settings.model = target.model;
      if (settings.effort && !model(settings.model)?.effortLevels?.includes(settings.effort)) delete settings.effort;
    } else if ("effort" in target) {
      if (target.effort === "default") delete settings.effort;
      else if (!model(settings.model)?.effortLevels?.includes(target.effort)) return { receipt: reject("INVALID_COMMAND") };
      else settings.effort = target.effort;
    } else {
      if (room.turn && target.mode !== (settings.mode ?? "default")) {
        return { receipt: reject("SESSION_BUSY") };
      }
      if (room.plan) {
        const mode = this.store.planReturn(session.id)?.mode ?? "default";
        this.store.put({ entity: "session", value: session }, { mode, picked: target.mode === "plan" ? undefined : target.mode });
        return { receipt: { status: "applied" }, dispatch: () => { room.revision++; } };
      }
      settings.mode = target.mode;
    }
    const before = session.chatSettings?.mode;
    this.store.put({ entity: "session", value: { ...session, chatSettings: settings } },
      settings.mode === "plan" && before !== "plan" ? { mode: before ?? "default" } : undefined);
    return { receipt: { status: "applied" }, dispatch: () => { room.revision++; } };
  }

  // The model and effort a new Codex lane starts with, checked against Codex's list once it has been read. Before
  // that they go as given, and Codex itself refuses a model it does not know at the lane's first turn.
  laneSettings(wanted: { model?: string; effort?: SentEffort }): { settings: ChatSettings; models?: undefined } | string {
    const model = wanted.model === "default" ? undefined : wanted.model;
    const effort = wanted.effort === "default" ? undefined : wanted.effort;
    const listed = this.models;
    const chosen = listed?.find((entry) => entry.id === (model ?? "default"));
    if (model !== undefined && listed && !chosen) {
      return `--model ${model} is not in Codex's model list (${listed.filter(({ id }) => id !== "default").map(({ id }) => id).join(", ") || "none listed"})`;
    }
    // With no model named, a default whose efforts the list does not say is left to Codex.
    if (chosen && rejectsEffort(chosen, effort)) {
      return `${chosen.label} does not take --effort ${effort} (it takes ${chosen.effortLevels?.join(", ") || "no level"})`;
    }
    return { settings: { ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) } };
  }

  // Codex's model list as far as it is known now. The first browser that asks starts the read, so the Start a lane card
  // lists the models before any Codex chat has run. Once per launch: a failed read waits for the next Codex chat.
  listedModels() {
    if (!this.modelsAsked && this.available()) {
      this.modelsAsked = true;
      this.readListedModels(this.store.directory);
    }
    return this.models;
  }

  // Display names only. An unfamiliar mode must never become a permission setting.
  private async readModes(server: AppServer) {
    if (this.modesAsked || !this.codex.modeList?.()) return;
    this.modesAsked = true;
    const listed = record(await server.request("collaborationMode/list", {}, REQUEST_MS).catch(() => undefined));
    if (!Array.isArray(listed.data)) {
      this.modesAsked = false;
      return;
    }
    const names = new Set<string>();
    for (const row of listed.data) {
      const { mode, name } = record(row);
      const id = word(mode);
      if (!id || id === "plan" || id === "default") continue;
      const label = typeof name === "string" && name.trim() ? name.trim() : id;
      if (v.is(LabelSchema, label)) names.add(label);
      if (names.size === UNAVAILABLE_MODE_LIMIT) break;
    }
    if (names.size) this.unavailableModes = [...names];
  }

  // Codex's model list, read once from the first app server that starts.
  // The list starts with Default, Codex's own default model, whose efforts the menu shows under it.
  private async readModels(server: AppServer) {
    void this.readModes(server);
    if (this.models) return;
    try {
      const listed = record(await server.request("model/list", {}, REQUEST_MS));
      const models: ChatModel[] = [];
      let fallback: ChatModel | undefined;
      for (const entry of (Array.isArray(listed.data) ? listed.data : []).map(record)) {
        if (entry.hidden === true || typeof entry.id !== "string") continue;
        const effort = word(entry.defaultReasoningEffort);
        if (effort) this.defaults.efforts.set(entry.id, effort);
        const levels = (Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [])
          .map((level) => record(level).reasoningEffort);
        const model: ChatModel = { id: entry.id, label: typeof entry.displayName === "string" && entry.displayName.trim() ? entry.displayName : entry.id,
          supportsAutoMode: true, ...reportedEfforts(levels, (level): level is EffortLevel => v.is(EffortLevelSchema, level)) };
        // Every browser gets this list: one row its contract refuses would cut them all off.
        if (!v.is(ChatModelSchema, model)) continue;
        if (entry.isDefault === true) {
          fallback = model;
          this.defaults.model = entry.id;
        }
        models.push(model);
      }
      const defaults: ChatModel = { id: "default", label: "Default", supportsAutoMode: true,
        ...(fallback?.effortLevels && { effortLevels: fallback.effortLevels }),
        ...(fallback?.unavailableEffortLevels && { unavailableEffortLevels: fallback.unavailableEffortLevels }) };
      this.models = [defaults, ...models].slice(0, CHAT_MODEL_LIMIT);
    } catch {
      // No list: the menus show no models, and a configured model is refused until one is read.
    }
  }

  // A chat that has not started yet reads the list through the peek reader, once, so its menu lists Codex's
  // models and efforts before the first message.
  private listModels(room: Room, cwd: string) {
    if (this.models || !this.available()) return;
    void this.readListedModels(cwd)?.then(() => { room.revision++; });
  }

  private readListedModels(cwd: string) {
    if (this.models || this.modelsReading) return this.modelsReading;
    this.modelsReading = this.peekReader(cwd).then((server) => this.readModels(server)).catch(() => {})
      .finally(() => { this.modelsReading = undefined; });
    return this.modelsReading;
  }

  // The chat's worktree when Lanehouse made it, so Codex trusts it for this run only; no other folder is trusted.
  private trustedWorktree(agentId: string | undefined) {
    const agent = agentId ? this.store.get("agent", agentId) : undefined;
    const worktree = agent && this.store.get("worktree", agent.worktreeId);
    return worktree && worktree.origin === "lanehouse" ? worktree.root : undefined;
  }

  protected async release(room: Room, runtime: CodexRuntime, preserveGeneration = false) {
    if (runtime.closing) return runtime.closing;
    runtime.timeout?.();
    room.helpers?.release(room.timeline);
    runtime.closing = runtime.server.close().then(() => {
      if (room.runtime !== runtime) return;
      room.runtime = undefined;
      if (!preserveGeneration) this.rotateGeneration(room);
      room.revision++;
    });
    this.tasksChanged?.();
    return runtime.closing;
  }

  // The room's app server, started on first use.
  private runtime(room: Room, cwd: string) {
    if (room.runtime && !room.runtime.closing && room.runtime.server.running) return room.runtime.ready!;
    const timeline = room.timeline;
    const helpers = room.helpers ??= new CodexHelpers(this.clock.now);
    const runtime: CodexRuntime = {
      initialized: false, map: new CodexTimeline(timeline, cwd, helpers), requests: new Map(), changes: new Map(), programs: new Map(),
      cwd, thread: { left: false }, config: {},
      server: new AppServer({
        command: this.codex.command, cwd, env: this.codex.env(room.binding.agentId),
        args: [...this.codex.args ?? ["app-server"], ...codexTrustArgs(this.trustedWorktree(room.binding.agentId)), ...CODEX_SHELL_ARGS],
        onNotification: (method, params) => {
          if (method === "skills/changed") this.skillsRevision++;
          else this.event(room, runtime, method, params);
        },
        onRequest: (method, params, id) => this.request(room, runtime, method, params, id),
        onExit: () => { if (room.runtime === runtime && !runtime.closing) this.lost(room, runtime); },
      }),
    };
    room.runtime = runtime;
    return runtime.ready = this.initialize(room, runtime);
  }

  private async initialize(room: Room, runtime: CodexRuntime) {
    try {
      await runtime.server.request("initialize", {
        clientInfo: { name: "lanehouse", title: "Lanehouse", version: "0" }, capabilities: { experimentalApi: true },
      }, REQUEST_MS);
    } catch (error) {
      // An app server that never initialized is not reused: the next message starts a fresh one.
      if (room.runtime === runtime) room.runtime = undefined;
      runtime.closing = runtime.server.close().then(() => {});
      throw error;
    }
    runtime.initialized = true;
    // Best effort: without it Codex's list gives the defaults.
    const { config } = record(await runtime.server.request("config/read", { cwd: runtime.cwd }, REQUEST_MS).catch(() => undefined));
    runtime.config = { model: word(record(config).model), effort: word(record(config).model_reasoning_effort) };
    void this.readModels(runtime.server).then(() => { room.revision++; });
    return runtime;
  }

  // Starts the chat's thread on its first prompt, or resumes it, once per process.
  // The chat's role notice (a lane's, a lead's) goes in as a new thread's developer instructions. Codex ignores those at
  // a resume, so a resumed thread hears its role before its next turn (tellRole).
  private async thread(room: Room, runtime: CodexRuntime, cwd: string, turn?: Turn) {
    if (runtime.threadId) return;
    const mode = this.mode(room, turn);
    runtime.fullAccess = mode.sandbox === "danger-full-access";
    const fields = { cwd, ...mode };
    if (room.binding.delivered) {
      // After an abrupt server exit, the previous app server can still be saving after stdin closes.
      // Codex refuses resume until that process releases its writer.
      for (let attempt = 1; ; attempt++) {
        try {
          const resumed = record(await runtime.server.request("thread/resume", { threadId: room.binding.nativeId, excludeTurns: true, ...fields }, REQUEST_MS));
          runtime.thread = { model: word(resumed.model), effort: word(resumed.reasoningEffort), left: true };
          break;
        } catch (error) {
          if (attempt >= RESUME_TRIES || !/active writer/u.test(error instanceof Error ? error.message : "")) throw error;
          await Bun.sleep(RESUME_WAIT_MS);
        }
      }
      runtime.threadId = room.binding.nativeId;
      runtime.roleLost = true;
      return;
    }
    const notice = this.roles.due(room.binding.agentId, true, runtime.fullAccess);
    const started = record(await runtime.server.request("thread/start",
      { ...fields, ...(notice && { developerInstructions: notice.text }) }, REQUEST_MS));
    const threadId = record(started.thread).id;
    if (typeof threadId !== "string" || !turn) throw new Error(`${ACTIVE} could not start its thread`);
    if (!this.store.write(() => this.store.conversations.replaceEmptyNativeId(room.binding, threadId))) {
      throw new Error(`${ACTIVE} changed while its thread started`);
    }
    room.binding.nativeId = threadId;
    runtime.thread = { model: word(started.model), effort: word(started.reasoningEffort), left: false };
    runtime.threadId = threadId;
    if (notice) this.saveTold(room, notice);
  }

  // Tells an open thread its role when a notice is due: a lead was chosen or stopped, or the thread may have lost the last
  // one. It counts as told once Codex took it; until then it stays due, and the turn goes on without it.
  private tellRole(room: Room, runtime: CodexRuntime) {
    const end = performance.now() + ROLE_MS;
    return runtime.telling = (runtime.telling ?? Promise.resolve()).then(async () => {
      let again = false;
      try {
        // Again after each one, as the role can change while Codex takes it.
        while (this.codex.takesNotices?.() && !this.closed && room.runtime === runtime && !runtime.closing) {
          again = !!runtime.roleLost;
          const notice = this.roles.due(room.binding.agentId, again, runtime.fullAccess);
          const left = end - performance.now();
          if (notice && left <= 0) return;
          runtime.roleLost = false;
          if (!notice) return;
          await runtime.server.request("thread/inject_items", { threadId: runtime.threadId,
            items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: notice.text }] }] }, left);
          this.saveTold(room, notice);
        }
      } catch {
        // A compaction can have set it meanwhile.
        runtime.roleLost ||= again;
      }
    });
  }

  // Codex took the prompt. A lane's report is heard only once the model worked on it (modelProof) or the turn completed:
  // a turn that fails before that, as at a usage limit, leaves the report waiting.
  private took(room: Room, turn: Turn) {
    if (!turn.laneReport && !this.store.lanes.restartLinks().some(({ restartReports }) =>
      restartReports?.some(({ commandId }) => commandId === turn.commandId))) return this.confirm(room, turn);
    this.started(turn);
    this.observe(room, "working");
  }

  private saveTold(room: Room, { told, base }: Notice) {
    this.store.write(() => this.roles.save(room.binding.agentId, told, base));
  }

  private event(room: Room, runtime: CodexRuntime, method: string, params: unknown) {
    if (this.closed || room.runtime !== runtime) return;
    const turn = room.turn;
    const event = record(params);
    if (event.threadId !== undefined && event.threadId !== runtime.threadId) {
      const child = room.helpers?.child(event.threadId), { status } = record(event.turn);
      const state = method === "turn/started" ? "Running" : method !== "turn/completed" ? undefined :
        status === "failed" ? "Failed" : status === "interrupted" ? "Stopped" : status === "completed" && child?.detail.state === "Running" ? "Finished" : undefined;
      if (child && state && child.detail.state !== state) {
        room.helpers?.update(room.timeline, child, state);
        room.revision++;
        this.tasksChanged?.();
      }
      return;
    }
    const turnId = turn?.id;
    const current = !!turn && typeof event.turnId === "string" && event.turnId === runtime.codexTurn;
    if (runtime.map.timeline !== room.timeline) runtime.map = new CodexTimeline(room.timeline, runtime.cwd, room.helpers);
    switch (method) {
      case "turn/started":
        if (turn) {
          runtime.map.unfinishedSteps.clear();
          // Set here too: the turn's first events can be read before the turn/start answer is.
          if (typeof record(event.turn).id === "string") runtime.codexTurn = record(event.turn).id as string;
          this.took(room, turn);
        }
        break;
      case "item/agentMessage/delta":
        if (current && typeof event.delta === "string" && event.delta.length) this.modelProof(room, runtime, turn);
        runtime.map.delta(event.itemId, event.delta, turnId);
        break;
      case "item/commandExecution/outputDelta":
        if (event.threadId === runtime.threadId) room.helpers?.delta(event.itemId, event.delta);
        return;
      case "item/started":
      case "item/completed":
        const item = record(event.item);
        if (item.type === "plan" && method === "item/completed" && current && runtime.planning && turn && !turn.interrupt &&
            typeof item.id === "string" && item.id.length > 0 && item.id.length < 160 && typeof item.text === "string" && item.text.trim()) {
          this.modelProof(room, runtime, turn);
          turn.proposal = { ref: { id: crypto.randomUUID(), agentId: room.binding.agentId, nativeId: room.binding.nativeId,
            turnId: turn.id, providerTurn: runtime.codexTurn!, itemId: item.id, askedAt: room.timeline.timestamp() },
            review: planReview(item.text) };
        }
        // The turn's own call to a helper. A helper that ends reports here too, and proves nothing about this turn.
        if (current && event.threadId && item.type === "subAgentActivity" && (item.kind === "started" || item.kind === "interacted")) {
          this.modelProof(room, runtime, turn);
        }
        if (item.type === "subAgentActivity" && (!event.threadId || item.kind === "interacted")) return;
        if (item.type === "commandExecution" && typeof item.id === "string") {
          if (method === "item/completed") runtime.programs.delete(item.id);
          else if (typeof item.command === "string") {
            rememberProgram(runtime, item.id, displayedCommand(item.command, item.commandActions), item.processId);
          }
        }
        if (current && ["agentMessage", "reasoning", "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"]
          .includes(String(item.type))) this.modelProof(room, runtime, turn);
        // A file change's patch, kept for its approval card.
        if (record(event.item).type === "fileChange" && typeof record(event.item).id === "string") {
          const changes = Array.isArray(record(event.item).changes) ? (record(event.item).changes as unknown[]).map(record) : [];
          runtime.changes.set(record(event.item).id as string,
            changes.map((change) => ({ path: String(change.path ?? ""), diff: String(change.diff ?? ""),
              // Codex 0.177.4 sends the kind as { type }; a plain string is taken too.
              kind: String(typeof change.kind === "string" ? change.kind : record(change.kind).type ?? ""),
              // An update with a destination is a move: its card would name only the source.
              moved: record(change.kind).move_path != null })));
        }
        // Its summary drops an injected notice. Told at once, as the turn goes on.
        if (item.type === "contextCompaction" && method === "item/completed") {
          runtime.roleLost = true;
          void this.tellRole(room, runtime);
        }
        if (turn && !turn.delivered) this.took(room, turn);
        runtime.map.item(item, turnId, false, false, method === "item/completed", typeof event.turnId === "string" ? event.turnId : undefined);
        if (item.type === "subAgentActivity" ||
            item.type === "commandExecution" && method === "item/completed") this.tasksChanged?.();
        if (method === "item/completed" && record(event.item).delivery === "async") this.question(room, runtime, record(event.item));
        break;
      // Codex answered a request itself (its automatic review): the card leaves at once.
      case "serverRequest/resolved": {
        const ask = room.asks.get(runtime.requests.get(String(event.requestId)) ?? "");
        if (ask) this.settle(room, ask, "cancelled", { decision: "cancel" });
        break;
      }
      case "item/autoApprovalReview/completed":
        runtime.map.reviewed(params, turnId);
        break;
      case "model/rerouted":
        runtime.map.rerouted(params, turnId);
        break;
      case "error":
        if (event.turnId !== undefined && !current) return;
        this.codexError(room, runtime, event, current ? turn : undefined);
        break;
      case "account/updated":
        if (!runtime.initialized || runtime.authNotice) break;
        if (!runtime.authPending || !runtime.authRead) { void this.checkAuth(room, runtime); break; }
        runtime.authNotice = runtime.authRead.then(() => this.checkAuth(room, runtime)).finally(() => { delete runtime.authNotice; });
        break;
      case "account/rateLimits/updated":
        this.rateLimits(room, record(event.rateLimits));
        break;
      case "thread/tokenUsage/updated":
        this.contextUsage(room, runtime, record(event.tokenUsage), event.turnId === runtime.codexTurn ? turn : undefined);
        break;
      case "turn/completed": {
        const { status: ended, id, error } = record(event.turn);
        if (runtime.codexTurn && typeof id === "string" && id !== runtime.codexTurn) return;
        room.helpers?.finishTurn(id, runtime.map.unfinishedSteps);
        const completed = turn && ended === "completed";
        if (completed && !turn.delivered) this.confirm(room, turn);
        const recheck = completed && runtime.signedOutTurn === turn.id;
        if (completed && !recheck) { delete runtime.authRead; this.signedIn(room); }
        if (recheck && room.queue && !room.queue.paused) {
          room.queue.paused = true;
          if (!room.stopsPending && !turn.interrupt) room.authQueue = true;
        }
        if (turn && ended === "failed" && runtime.authFailedTurn !== turn.id && isAuthFailure(error)) this.refusedAuth(room, runtime, turn);
        if (ended !== "completed" && (ended !== "failed" || room.needsLogin === false ||
          (error ? !isAuthFailure(error) : runtime.authFailedTurn !== turn?.id))) delete room.authQueue;
        if (turn && ended === "failed") this.observeQuotaError(room, record(error).codexErrorInfo);
        const stopped = ended === "interrupted" && turn?.interrupt && runtime.interrupted && runtime.codexTurn && id === runtime.codexTurn
          ? { turnId: runtime.codexTurn, unfinishedSteps: runtime.map.unfinishedSteps } : undefined;
        runtime.codexTurn = undefined;
        runtime.interrupted = undefined;
        this.finish(room, ended === "completed" ? "completed" : ended === "interrupted" ? "cancelled" : "failed",
          uncertain(), "result", undefined, stopped);
        if (!recheck) this.resumeAuthQueue(room);
        void this.checkTerminals(room, runtime);
        this.advance(room);
        if (recheck) void this.checkAuth(room, runtime, true);
        break;
      }
      default:
        return;
    }
    room.revision++;
  }

  private codexError(room: Room, runtime: CodexRuntime, event: Record<string, unknown>, turn?: Turn) {
    const info = record(event.error).codexErrorInfo;
    if (turn) this.observeQuotaError(room, info);
    if (event.willRetry === true) {
      if (turn && !turn.interrupt) {
        turn.retry = { turnId: turn.id, key: crypto.randomUUID(), reason: codexRetryReason(info) };
        this.observe(room, "working");
      }
      return;
    }
    if (turn) delete turn.retry;
    const unauthorized = isAuthFailure(event.error);
    if (turn && unauthorized) return this.refusedAuth(room, runtime, turn);
    if (info !== "usageLimitExceeded") runtime.map.error(event, turn?.id ?? room.turn?.id, unauthorized);
  }

  private modelProof(room: Room, runtime: CodexRuntime, turn: Turn) {
    delete turn.retry;
    if (!turn.delivered) this.confirm(room, turn);
    if (runtime.provenTurn === turn.id || runtime.signedOutTurn === turn.id) return;
    runtime.provenTurn = turn.id;
    delete runtime.authRead;
    this.signedIn(room, true);
  }

  private refusedAuth(room: Room, runtime: CodexRuntime, turn: Turn) {
    runtime.authFailedTurn = turn.id;
    if (room.needsLogin === false) return runtime.map.error({}, turn.id, true);
    delete runtime.authRead;
    room.authChecked = this.clock.monotonicNow();
    room.authRefused = true;
    room.auth = SIGNED_OUT;
    if (room.queue && !room.queue.paused && !turn.interrupt && !room.stopsPending) room.authQueue = true;
  }

  private observeQuotaError(room: Room, info: unknown) {
    if (info !== "usageLimitExceeded" || this.liveUsageLimit(room)) return;
    delete room.limitId;
    this.setUsageLimit(room, { kind: "usage" });
  }

  private rateLimits(room: Room, snapshot: Record<string, unknown>) {
    const id = typeof snapshot.limitId === "string" && snapshot.limitId.length <= 128 ? snapshot.limitId : undefined;
    const windows = [record(snapshot.primary), record(snapshot.secondary)].filter(({ usedPercent }) =>
      typeof usedPercent === "number" && Number.isInteger(usedPercent) && usedPercent >= 0);
    const exhausted = windows.filter(({ usedPercent }) => (usedPercent as number) >= 100);
    const reached = snapshot.rateLimitReachedType;
    if (reached === "rate_limit_reached") {
      const window = exhausted.length === 1 ? exhausted[0] : windows.length === 1 ? windows[0] : undefined;
      const resetsAtMs = exhausted.length > 1
        ? Math.max(...exhausted.map(({ resetsAt }) => usageResetMs(resetsAt) ?? 0)) || undefined : usageResetMs(window?.resetsAt);
      this.setUsageLimit(room, { kind: codexWindowKind(window?.windowDurationMins), resetsAtMs });
    } else if (reached === "workspace_owner_credits_depleted" || reached === "workspace_member_credits_depleted") {
      this.setUsageLimit(room, { kind: "workspace_credits" });
    } else if (reached === "workspace_owner_usage_limit_reached" || reached === "workspace_member_usage_limit_reached" ||
        snapshot.spendControlReached === true) {
      this.setUsageLimit(room, { kind: "workspace_usage" });
    } else {
      const kind = room.usageLimit?.kind;
      const sameWindow = windows.some(({ windowDurationMins }) => codexWindowKind(windowDurationMins) === kind);
      if (!kind || id !== room.limitId && !(kind === "usage" && room.limitId === undefined)) return;
      const allowed = kind === "workspace_usage" || kind === "workspace_credits"
        ? snapshot.spendControlReached === false
        : exhausted.length === 0 && (kind === "usage" ? windows.length > 0 : sameWindow);
      if (allowed) this.setUsageLimit(room);
      return;
    }
    room.limitId = id;
  }

  // The context meter. `last` is what the context holds now (`total` adds up every request of the thread).
  // A model whose window Codex does not know keeps the last reading.
  private contextUsage(room: Room, runtime: CodexRuntime, usage: Record<string, unknown>, turn: Turn | undefined) {
    const used = record(usage.last).totalTokens;
    const window = usage.modelContextWindow;
    if (!Number.isSafeInteger(used) || !Number.isSafeInteger(window) || (used as number) < 0 || (window as number) <= 0) return;
    // The model choice the reading was taken on, so a change saved since shows as waiting for the next message. An event
    // that is not this turn's (no `turn`) keeps the last reading's.
    const model = turn ? runtime.turnModel : room.context?.model;
    const context = { used: used as number, limit: window as number, window: window as number, ...(model && { model }) };
    this.store.write(() => this.store.conversations.saveContext(room.binding.agentId, context));
    room.context = context;
  }

  // The app server ended by itself: the running turn has failed and the next send starts a new one.
  private lost(room: Room, runtime: CodexRuntime) {
    if (room.turn) this.finish(room, "failed", room.turn.submitted ? uncertain() : reject("UNAVAILABLE"), "lost");
    if (room.plan?.review) {
      room.plan.review = undefined;
      room.loading = undefined;
    }
    void this.release(room, runtime);
  }
}
