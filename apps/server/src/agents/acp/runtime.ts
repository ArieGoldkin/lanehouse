import { AcpConnection } from "./connection.ts";
import { AcpText, AcpToolCalls, AcpTools, permissionReview, record, toolKey } from "./timeline.ts";
import { acpSessionId, type Binding, type CurrentBinding } from "../conversation-state.ts";
import { ChatCore, jsonSize, reject, uncertain, viewEntries, VIEW_BYTES,
  type Ask, type CoreRuntime, type Decide, type HistoryCut, type Room as ChatRoom, type Target, type Turn } from "../chat-core.ts";
import { APPROVAL_BYTES, approvalForBudget, approvalRow } from "../claude/approvals.ts";
import { Timeline } from "../claude/timeline.ts";

export const ACP_TEST_PROFILE = "acp-test";
const SETUP_MS = 5_000;
const LOAD_MS = 20_000;
const STOP_GRACE_MS = 2_000;
const CANNOT_LOAD = "This agent can’t reload the saved conversation. Start a new chat to continue.";
const HISTORY_REQUIRED = "This ACP agent does not support saved history.";
class MissingHistorySupport extends Error {}
type Launch = Pick<Parameters<typeof AcpConnection.start>[0], "command" | "args" | "env">;
type Runtime = CoreRuntime & {
  opening: Promise<AcpConnection>; connection?: AcpConnection; sessionId?: string;
  replay?: { text: AcpText; tools: AcpTools }; live?: { text: AcpText; calls: AcpToolCalls }; cancelStop?: () => void;
};
type Permission = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };
const cancelled: Permission = { outcome: { outcome: "cancelled" } };
const selected = (optionId: string): Permission => ({ outcome: { outcome: "selected", optionId } });
type Approval = Extract<Ask<Runtime, Permission>, { kind: "approval" }>;
type Room = ChatRoom<Runtime, Permission> & { acpTools?: AcpTools };
type CoreArgs = ConstructorParameters<typeof ChatCore<Runtime, Permission>>;

export class AcpChats extends ChatCore<Runtime, Permission> {
  protected readonly profile = ACP_TEST_PROFILE;
  private readonly choices = new WeakMap<Approval, { allow?: string; deny: string }>();

  constructor(private readonly launch: Launch, ...core: CoreArgs) { super(...core); }

  protected available() { return true; }
  protected nativeModeNotice() { return undefined; }
  protected questionAnswer() { return "INVALID_COMMAND" as const; }
  protected endResult() { return cancelled; }
  protected viewSettings() { return { models: undefined, selectedModel: undefined, settings: undefined }; }
  protected async savedStepOutput(binding: Binding, _cwd: string, key: string) {
    const room: Room | undefined = this.rooms.get(binding.agentId);
    if (room?.binding.nativeId === binding.nativeId) return room.acpTools?.output(key);
  }
  protected hasSavedPrompt() { return Promise.resolve(false); }
  liveTasks() { return undefined; }
  helperDetails(..._args: [unknown, unknown?, unknown?]) { return undefined; }
  canInheritFullAccess(_agentId: string) { return false; }
  configure(_target: unknown) { return { receipt: reject("UNSUPPORTED_OPERATION") }; }
  async decide(target: Decide, allowed?: () => boolean) {
    const space = this.workspace(target);
    if (!space || !await this.verifyWorkspace(space.cwd) || this.workspace(target)?.cwd !== space.cwd) return reject("FORBIDDEN");
    if (allowed?.() === false || this.closed || this.recoveryBlocked?.()) return reject("UNAVAILABLE");
    const room = this.rooms.get(space.agent.id);
    const ask = room && this.liveApproval(room, target);
    const choices = ask && this.choices.get(ask);
    if (!room || !ask || !choices) return reject("STALE_REQUEST");
    const allow = target.decision === "allow_once";
    const optionId = allow ? choices.allow : choices.deny;
    if (!optionId || target.reason !== undefined) return reject("INVALID_COMMAND");
    const outcome = allow ? "allowed" : "denied";
    if (!this.store.write(() => this.store.conversations.settleApproval(room.binding, ask.toolUseID, outcome))) return reject("STALE_REQUEST");
    this.settle(room, ask, outcome, selected(optionId));
    return { status: "applied" as const };
  }

  protected async verifiedPeekHistory(binding: Binding) {
    const room = this.rooms.get(binding.agentId);
    return room?.state === "ready" ? { state: "ready" as const, reply: room.timeline.latestReply }
      : { state: "unavailable" as const, reason: "HISTORY_UNAVAILABLE" as const };
  }

  protected async segmentPage(binding: CurrentBinding, cut: HistoryCut) {
    const timeline = this.rooms.get(binding.agentId)?.timeline;
    const rows = timeline?.rows;
    if (!rows || !cut.at || !("entryId" in cut.at)) return;
    const id = cut.at.entryId;
    const index = rows.findIndex((row) => row.id === id);
    if (index < 0) return;
    const { entries, truncated } = viewEntries({ rows: rows.slice(0, index), truncated: false,
      origin: (rowId) => timeline.origin(rowId) }, VIEW_BYTES, binding);
    const before = truncated && entries[0] ? { ordinal: binding.ordinal, at: { entryId: entries[0].id } } : undefined;
    return { entries, before };
  }

  private connect(room: Room, cwd: string, sessionId?: string, replay?: Runtime["replay"]) {
    if (room.runtime) return room.runtime;
    const opening = AcpConnection.start({ ...this.launch, cwd,
      onNotification: (method, params) => this.update(room, runtime, method, params),
      onRequest: (method, params) => this.requestPermission(room, runtime, method, params),
    }).then(async ({ connection, initialization }) => {
      if (record(initialization.agentCapabilities).loadSession !== true) {
        await connection.close();
        throw new MissingHistorySupport();
      }
      runtime.initialized = true;
      runtime.connection = connection;
      connection.closed.addEventListener("abort", () => {
        runtime.initialized = false;
        if (room.runtime === runtime && !runtime.closing && !runtime.replay) {
          this.failedLoad(room, "The ACP connection ended. Retry to open it again.");
        }
      }, { once: true });
      return connection;
    });
    const runtime: Runtime = { opening, initialized: false, sessionId, replay };
    return room.runtime = runtime;
  }

  protected async load(room: Room, cwd: string) {
    const sessionId = acpSessionId(room.binding);
    let loading: Runtime | undefined;
    try {
      if (!await this.verifyWorkspace(cwd)) throw new Error("Workspace unavailable");
      if (!this.owns(room)) return;
      const previous = room.runtime;
      if (sessionId && (!previous?.initialized || previous.closing)) {
        if (previous) await this.release(room, previous);
        if (!this.owns(room)) return;
        const timeline = new Timeline(this.clock.now);
        const projection = { text: new AcpText(timeline), tools: new AcpTools(timeline) };
        const runtime = this.connect(room, cwd, sessionId, projection);
        loading = runtime;
        const connection = await runtime.opening;
        if (runtime.closing) return;
        await connection.request("session/load", { sessionId, cwd, mcpServers: [] }, LOAD_MS);
        if (!this.owns(room) || room.runtime !== runtime || runtime.closing) return;
        delete runtime.replay;
        projection.text.finish();
        timeline.hasSavedHistory = timeline.rows.length > 0;
        const pending = room.timeline.rows.find(({ role, streaming }) => role === "user" && streaming);
        if (pending) timeline.user(pending.id, pending.text, pending.turnId, pending.at, true);
        room.timeline = timeline;
        room.acpTools = projection.tools;
        room.history = { revision: crypto.randomUUID(), cursors: new Map() };
      }
      room.state = "ready";
      room.message = room.timeline.hasEarlierRows ? "Older ACP history is unavailable here." : undefined;
      room.revision++;
    } catch {
      if (loading?.closing) return;
      const turn = room.turn;
      if (loading) await this.release(room, loading);
      if (this.owns(room) && !turn?.interrupt) this.failedLoad(room, sessionId ? CANNOT_LOAD : "The ACP workspace is unavailable.");
    }
  }

  protected async send(room: Room, target: Target & { text: string }, cwd: string, turn: Turn) {
    if (!room.loading || room.loadFailed) this.startLoad(room, cwd);
    await room.loading;
    if (!this.active(room, turn) || turn.interrupt) return;
    if (room.state !== "ready" || this.workspace(target)?.cwd !== cwd || !await this.verifyWorkspace(cwd)) {
      if (this.active(room, turn) && !turn.interrupt) this.finish(room, "failed", reject("UNAVAILABLE"));
      return;
    }
    if (!this.active(room, turn) || turn.interrupt) return;
    if (turn.effort !== "default") return this.finish(room, "failed", reject("UNSUPPORTED_OPERATION"));
    const saved = acpSessionId(room.binding);
    if (saved && (!room.runtime?.initialized || room.runtime.sessionId !== saved)) {
      this.failedLoad(room, CANNOT_LOAD);
      return this.finish(room, "failed", reject("UNAVAILABLE"));
    }
    const runtime = this.connect(room, cwd);
    try {
      const connection = await runtime.opening;
      if (!this.active(room, turn) || runtime.closing || turn.interrupt) return;
      if (!runtime.sessionId) {
        const { sessionId } = record(await connection.request("session/new", { cwd, mcpServers: [] }, SETUP_MS));
        if (!this.active(room, turn) || runtime.closing || turn.interrupt) return;
        if (typeof sessionId !== "string" || !sessionId || sessionId.length > 1024) throw new Error("Invalid ACP session ID");
        const binding = this.store.write(() => this.store.conversations.bindAcpSession(room.binding, sessionId));
        if (!binding) throw new Error("Cannot save ACP session");
        room.binding.nativeId = binding;
        runtime.sessionId = sessionId;
      }
      runtime.live = { text: new AcpText(room.timeline, turn.id), calls: new AcpToolCalls() };
      room.acpTools ??= new AcpTools(room.timeline);
      turn.submitted = true;
      const { stopReason } = record(await connection.request("session/prompt", { sessionId: runtime.sessionId,
        prompt: [{ type: "text", text: target.text }] }));
      if (!this.active(room, turn) || runtime.closing) return;
      runtime.live.text.finish();
      if (stopReason === "end_turn" && !turn.delivered) this.confirm(room, turn);
      if (stopReason !== "end_turn" && stopReason !== "cancelled") room.timeline.notice("The ACP agent ended this reply early.", turn.id);
      this.finish(room, stopReason === "end_turn" ? "completed" : stopReason === "cancelled" ? "cancelled" : "failed",
        turn.delivered ? { status: "applied" } : uncertain(), "result");
      this.advance(room);
    } catch (error) {
      if (!this.active(room, turn) || runtime.closing) return;
      runtime.live?.text.finish();
      if (turn.interrupt) {
        const lost = runtime.connection?.closed.aborted;
        room.timeline.notice(lost ? "The ACP connection ended before the agent answered Stop."
          : "The ACP agent ended this prompt without confirming Stop.", turn.id);
        this.finish(room, "cancelled", uncertain(), lost ? "lost" : "result");
        return;
      }
      if (!runtime.sessionId) await this.release(room, runtime);
      if (!this.active(room, turn) || turn.interrupt) return;
      room.timeline.notice(error instanceof MissingHistorySupport ? HISTORY_REQUIRED : "The ACP agent could not complete this message.", turn.id);
      this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"), "lost");
    } finally {
      runtime.cancelStop?.();
      delete runtime.cancelStop;
      delete runtime.live;
    }
  }

  private update(room: Room, runtime: Runtime, method: string, value: unknown) {
    const { sessionId, update } = record(value);
    if (method !== "session/update" || !runtime.sessionId || sessionId !== runtime.sessionId || runtime.closing) return;
    const fields = record(update);
    const { sessionUpdate, ...patch } = fields;
    const isTool = sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update";
    if (runtime.replay) {
      if (isTool) {
        runtime.replay.text.finish();
        runtime.replay.tools.update(fields);
      } else runtime.replay.text.update(update);
      return;
    }
    const turn = room.turn;
    if (!turn?.submitted || !this.active(room, turn)) return;
    if (isTool) {
      runtime.live?.text.finish();
      const key = room.acpTools?.update(fields, turn.id);
      if (!key) return;
      runtime.live?.calls.merge(key, patch);
      if (Object.keys(patch).some((field) => !["toolCallId", "title", "status"].includes(field)) ||
        patch.status === "completed" || patch.status === "failed") this.cancelToolApproval(room, key);
    } else if (turn.interrupt || !runtime.live?.text.update(update)) return;
    if (!turn.delivered && !turn.interrupt) this.confirm(room, turn);
    room.revision++;
  }

  private cancelToolApproval(room: Room, key: string) {
    for (const ask of room.asks.values()) {
      if (ask.kind === "approval" && ask.entryId === `tool:${key}`) this.settle(room, ask, "cancelled");
    }
  }

  private requestPermission(room: Room, runtime: Runtime, method: string, value: unknown) {
    if (method !== "session/request_permission") return;
    const { sessionId, options, toolCall } = record(value);
    const turn = room.turn;
    if (!turn?.submitted || turn.interrupt || sessionId !== runtime.sessionId || !this.active(room, turn) || runtime.closing || !runtime.connection) return cancelled;
    const optionsList = Array.isArray(options) && options.length <= 32 ? options.map(record) : [];
    const once = (kind: string) => {
      const matching = optionsList.filter((option) => option.kind === kind);
      const id = matching.length === 1 ? matching[0]?.optionId : undefined;
      if (typeof id === "string" && id.length && id.length <= 1024 && optionsList.filter((option) => option.optionId === id).length === 1) return id;
    };
    const deny = once("reject_once");
    const allow = once("allow_once");
    const call = record(toolCall);
    const key = toolKey(call.toolCallId, turn.id);
    const merged = key ? runtime.live?.calls.merge(key, call) : undefined;
    if (key) this.cancelToolApproval(room, key);
    const refuse = () => {
      room.timeline.notice("Lanehouse refused an ACP permission request it could not safely show.", turn.id);
      room.revision++;
      return deny ? selected(deny) : cancelled;
    };
    if (!deny || !key || !merged || room.asks.size >= 4) return refuse();
    const review = permissionReview(merged, !!allow);
    const body = approvalForBudget(review.body, (candidate) => jsonSize(candidate) <= APPROVAL_BYTES);
    if (!body) return refuse();
    const identity = this.requestIdentity(turn, key, room);
    const reply = Promise.withResolvers<Permission>();
    const ask: Approval = { ...identity, kind: "approval", fromSubagent: false, toolUseID: identity.id, body,
      runtime, file: body.reviewable ? review.file : undefined, resolve: reply.resolve, unbind: () => {},
      row: { ...approvalRow(body.tool, {}, "pending"), requestId: identity.id } };
    if (!turn.delivered) this.confirm(room, turn);
    if (this.hold(room, ask, turn, runtime.connection.closed) !== "held") return refuse();
    this.choices.set(ask, { allow: body.reviewable ? allow : undefined, deny });
    return reply.promise;
  }

  protected stopRuntime(room: Room & { turn: Turn }, turn: Turn, runtime?: Runtime) {
    if (!runtime) return this.finish(room, "cancelled", reject("UNAVAILABLE"));
    if (turn.submitted && runtime.connection && runtime.sessionId && !runtime.connection.closed.aborted) {
      runtime.cancelStop = this.clock.after(STOP_GRACE_MS, () => {
        if (!this.active(room, turn) || runtime.closing) return;
        runtime.live?.text.finish();
        room.timeline.notice("The ACP agent did not answer Stop. Lanehouse closed its process.", turn.id);
        room.loadFailed = true;
        void this.closeInterrupted(room, runtime, turn);
      });
      runtime.connection.notify("session/cancel", { sessionId: runtime.sessionId });
    } else {
      room.loadFailed = true;
      if (runtime.replay) {
        room.state = "ready";
        room.message = undefined;
      }
      void this.closeInterrupted(room, runtime, turn);
    }
  }

  protected release(room: Room, runtime: Runtime) {
    runtime.cancelStop?.();
    return runtime.closing ??= runtime.opening.then((connection) => connection.close(), () => {}).then(() => {
      if (room.runtime === runtime) room.runtime = undefined;
    });
  }

  private owns(room: Room) { return !this.closed && this.rooms.get(room.binding.agentId) === room; }

  private failedLoad(room: Room, message: string) {
    room.state = "error";
    room.loadFailed = true;
    room.message = message;
    room.revision++;
  }
}
