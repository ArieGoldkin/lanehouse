import { AcpConnection } from "./connection.ts";
import { AcpText, record } from "./timeline.ts";
import { acpSessionId, type Binding, type CurrentBinding } from "../conversation-state.ts";
import { ChatCore, reject, uncertain, viewEntries, VIEW_BYTES,
  type CoreRuntime, type HistoryCut, type Room as ChatRoom, type Target, type Turn } from "../chat-core.ts";
import { Timeline } from "../claude/timeline.ts";

export const ACP_TEST_PROFILE = "acp-test";
const SETUP_MS = 5_000;
const CANNOT_LOAD = "This agent can’t reload the saved conversation.";
const HISTORY_REQUIRED = "This ACP agent does not support saved history.";
class MissingHistorySupport extends Error {}
type Launch = Pick<Parameters<typeof AcpConnection.start>[0], "command" | "args" | "env">;
type Runtime = CoreRuntime & {
  opening: Promise<AcpConnection>; sessionId?: string; replay?: AcpText; live?: AcpText;
};
type Room = ChatRoom<Runtime, never>;
type CoreArgs = ConstructorParameters<typeof ChatCore<Runtime, never>>;

export class AcpChats extends ChatCore<Runtime, never> {
  protected readonly profile = ACP_TEST_PROFILE;

  constructor(private readonly launch: Launch, ...core: CoreArgs) { super(...core); }

  protected available() { return true; }
  protected nativeModeNotice() { return undefined; }
  protected questionAnswer() { return "INVALID_COMMAND" as const; }
  protected endResult(): never { throw new Error("ACP has no held questions or permissions in this slice"); }
  protected viewSettings() { return { models: undefined, selectedModel: undefined, settings: undefined }; }
  protected savedStepOutput() { return Promise.resolve(undefined); }
  protected hasSavedPrompt() { return Promise.resolve(false); }
  liveTasks() { return undefined; }
  helperDetails(..._args: [unknown, unknown?, unknown?]) { return undefined; }
  canInheritFullAccess(_agentId: string) { return false; }
  configure(_target: unknown) { return { receipt: reject("UNSUPPORTED_OPERATION") }; }
  async decide(_target: unknown, _allowed?: () => boolean) { return reject("UNSUPPORTED_OPERATION"); }

  protected async verifiedPeekHistory(binding: Binding) {
    const room = this.rooms.get(binding.agentId);
    return room?.state === "ready" ? { state: "ready" as const, reply: room.timeline.latestReply }
      : { state: "unavailable" as const, reason: "HISTORY_UNAVAILABLE" as const };
  }

  protected async segmentPage(binding: CurrentBinding, cut: HistoryCut) {
    const rows = this.rooms.get(binding.agentId)?.timeline.rows;
    if (!rows || !cut.at || !("entryId" in cut.at)) return;
    const id = cut.at.entryId;
    const index = rows.findIndex((row) => row.id === id);
    if (index <= 0) return;
    const { entries, truncated } = viewEntries({ rows: rows.slice(0, index), truncated: false }, VIEW_BYTES, binding);
    const before = truncated && entries[0] ? { ordinal: binding.ordinal, at: { entryId: entries[0].id } } : undefined;
    return { entries, before };
  }

  private connect(room: Room, cwd: string, sessionId?: string, replay?: AcpText) {
    if (room.runtime) return room.runtime;
    const opening = AcpConnection.start({ ...this.launch, cwd,
      onNotification: (method, params) => this.update(room, runtime, method, params),
      onRequest: (method, params) => this.refusePermission(room, runtime, method, params),
    }).then(async ({ connection, initialization }) => {
      if (record(initialization.agentCapabilities).loadSession !== true) {
        await connection.close();
        throw new MissingHistorySupport();
      }
      runtime.initialized = true;
      connection.closed.addEventListener("abort", () => {
        runtime.initialized = false;
        if (room.runtime === runtime && !runtime.closing) this.failedLoad(room, "The ACP connection ended. Retry to open it again.");
      }, { once: true });
      return connection;
    });
    const runtime: Runtime = { opening, initialized: false, sessionId, replay };
    return room.runtime = runtime;
  }

  protected async load(room: Room, cwd: string) {
    const sessionId = acpSessionId(room.binding);
    try {
      if (!await this.verifyWorkspace(cwd)) throw new Error("Workspace unavailable");
      if (!this.owns(room)) return;
      if (sessionId && !room.runtime?.initialized) {
        if (room.runtime) await this.release(room, room.runtime);
        if (!this.owns(room)) return;
        const timeline = new Timeline(this.clock.now);
        const projection = new AcpText(timeline);
        const runtime = this.connect(room, cwd, sessionId, projection);
        const connection = await runtime.opening;
        await connection.request("session/load", { sessionId, cwd, mcpServers: [] }, SETUP_MS);
        if (!this.owns(room) || room.runtime !== runtime || runtime.closing) return;
        delete runtime.replay;
        projection.finish();
        timeline.hasSavedHistory = timeline.rows.length > 0;
        const pending = room.timeline.rows.find(({ role, streaming }) => role === "user" && streaming);
        if (pending) timeline.user(pending.id, pending.text, pending.turnId, pending.at, true);
        room.timeline = timeline;
        room.history = { revision: crypto.randomUUID(), cursors: new Map() };
      }
      room.state = "ready";
      room.message = room.timeline.hasEarlierRows ? "Older ACP history is unavailable here." : undefined;
      room.revision++;
    } catch {
      if (room.runtime) await this.release(room, room.runtime);
      if (this.owns(room)) this.failedLoad(room, sessionId ? CANNOT_LOAD : "The ACP workspace is unavailable.");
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
      runtime.live = new AcpText(room.timeline, turn.id);
      turn.submitted = true;
      const { stopReason } = record(await connection.request("session/prompt", { sessionId: runtime.sessionId,
        prompt: [{ type: "text", text: target.text }] }));
      if (!this.active(room, turn) || runtime.closing) return;
      runtime.live.finish();
      if (stopReason === "end_turn" && !turn.delivered) this.confirm(room, turn);
      if (stopReason !== "end_turn" && stopReason !== "cancelled") room.timeline.notice("The ACP agent ended this reply early.", turn.id);
      this.finish(room, stopReason === "end_turn" ? "completed" : stopReason === "cancelled" ? "cancelled" : "failed",
        turn.delivered ? { status: "applied" } : uncertain(), "result");
      this.advance(room);
    } catch (error) {
      if (!this.active(room, turn) || runtime.closing) return;
      runtime.live?.finish();
      if (!runtime.sessionId) await this.release(room, runtime);
      if (!this.active(room, turn) || turn.interrupt) return;
      room.timeline.notice(error instanceof MissingHistorySupport ? HISTORY_REQUIRED : "The ACP agent could not complete this message.", turn.id);
      this.finish(room, "failed", turn.submitted ? uncertain() : reject("UNAVAILABLE"), "lost");
    } finally { delete runtime.live; }
  }

  private update(room: Room, runtime: Runtime, method: string, value: unknown) {
    const { sessionId, update } = record(value);
    if (method !== "session/update" || !runtime.sessionId || sessionId !== runtime.sessionId || runtime.closing) return;
    if (runtime.replay) { runtime.replay.update(update); return; }
    const turn = room.turn;
    if (!turn?.submitted || !this.active(room, turn) || turn.interrupt || !runtime.live?.update(update)) return;
    if (!turn.delivered) this.confirm(room, turn);
    room.revision++;
  }

  private refusePermission(room: Room, runtime: Runtime, method: string, value: unknown) {
    if (method !== "session/request_permission") return;
    const { sessionId, options } = record(value);
    const turn = room.turn;
    if (!turn?.submitted || turn.interrupt || sessionId !== runtime.sessionId || !this.active(room, turn) || runtime.closing) {
      return { outcome: { outcome: "cancelled" } };
    }
    room.timeline.notice("Lanehouse refused a permission request because ACP permission cards are unavailable.", turn.id);
    room.revision++;
    const choices = Array.isArray(options) ? options.map(record) : [];
    const rejects = choices.filter(({ kind }) => kind === "reject_once");
    const optionId = rejects.length === 1 ? rejects[0]?.optionId : undefined;
    if (typeof optionId === "string" && optionId.length && optionId.length <= 1024 &&
      choices.filter((option) => option.optionId === optionId).length === 1) return { outcome: { outcome: "selected", optionId } };
    return { outcome: { outcome: "cancelled" } };
  }

  protected stopRuntime(room: Room & { turn: Turn }, turn: Turn, runtime?: Runtime) {
    room.loadFailed = true;
    if (runtime) void this.closeInterrupted(room, runtime, turn);
    else this.finish(room, "cancelled", reject("UNAVAILABLE"));
  }

  protected release(room: Room, runtime: Runtime) {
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
