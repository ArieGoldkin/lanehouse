import {
  BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH, BROWSER_SESSION_REFRESH_AFTER_HEADER, BROWSER_SESSION_USE_HEADER,
  CHAT_COMMAND_PAGE_BYTES, CHAT_COMMAND_ROWS, DICTATION_PATH, ChatWatchFields, CommandSchema, CursorNumberSchema, IdSchema,
  PROTOCOL_VERSION, RootSchema, ServerMessageSchema,
  STARTING_PROJECT_HEADER, SUBPROTOCOL,
  type BrowserSessionResponse, type ChatActivity, type ChatActivityFrame, type ChatApprovalPage, type ChatCommandCatalog, type ChatCommandPage, type ChatPage,
  type ChatHelpers, type ChatPeekView, type ChatProfile, type ChatStepOutputPage, type ChatView, type CliCompatibilityNotice, type ClientMessage, type Command, type CommandAck, type Entity, type ReviewResult,
  type MergeRequest, type MergeResponse, type PushRequest, type PushResponse, type RequestState, type ReviewSelection, type ReviewViewMode, type ServerMessage, type WorktreeChanges,
} from "@lanehouse/contracts";
import { object, safeParse } from "valibot";
import { Roster } from "./roster.ts";

// The answer to git.probe: what a New worktree in a folder would start from.
type ProbeResult = Extract<ServerMessage, { type: "git.probe.result" }>;
export type GitProbe = ProbeResult extends infer Each ? Each extends ProbeResult ? Omit<Each, "type" | "probeId"> : never : never;

export type ConnectionState =
  "connecting" | "live" | "reconnecting" | "unreachable" | "signed-out" | "storage-blocked" | "version-mismatch";
export type ChatMarks = Omit<ChatActivityFrame, "type" | "active">;
export type RuntimeState = {
  connection: ConnectionState;
  rows: readonly Entity[];
  activity?: readonly ChatActivity[];
  // What else only the server's memory knows about the chats.
  marks?: ChatMarks;
  chatProfiles?: readonly ChatProfile[];
  cliNotices?: readonly CliCompatibilityNotice[];
  laneRequests?: ReadonlyMap<string, RequestState>;
  pathFallback?: true;
  startingProject?: string;
  projectHome?: string;
};
export type TerminalFrame = Extract<ServerMessage, { type: `terminal.${string}` | "error" }>;
export type ReleaseState = { enabled: boolean; release: { version: string; url: string } | null };

export type Socket = Pick<WebSocket, "binaryType" | "onopen" | "onmessage" | "onclose" | "send" | "close">;

type Cancel = () => void;
type Dependencies = {
  origin: string;
  fetch: (url: string, request: RequestInit) => Promise<Response>;
  openSocket: (url: string, protocol: string) => Socket;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  sessionStorage?: Pick<Storage, "getItem" | "setItem">;
  reload?: () => void;
  random?: () => number;
  now?: () => number;
  schedule?: (run: () => void, delayMs: number) => Cancel;
};
type CommandInput = Command extends infer Frame
  ? Frame extends Command ? Pick<Frame, "op" | "args"> : never
  : never;
type PushInput = PushRequest extends infer Frame ? Frame extends PushRequest ? Omit<Frame, "type" | "requestId"> : never : never;
type MergeInput = MergeRequest extends infer Frame ? Frame extends MergeRequest ? Omit<Frame, "type" | "requestId"> : never : never;
type Request = { commandId: string; finish: (result: CommandAck | Error) => void };
type TerminalListener = {
  frame: (frame: TerminalFrame | ArrayBuffer, send: (message: ClientMessage) => void) => void | Promise<void>;
  ready: () => void;
  disconnected: () => void;
};
type ChatWatch = Extract<ClientMessage, { type: "chat.watch" }>;
export type CommandCatalogState = ChatCommandCatalog | undefined;
type ChatListener = {
  watch: ChatWatch;
  receive: (view: ChatView) => void;
  onWatch?: (watchId: string) => void;
  rejected?: () => void;
  page?: (before: string, frame?: ChatPage) => void;
  commands?: (catalog: CommandCatalogState) => void;
  commandRevision?: number;
  commandPages?: { header: ChatCommandPage; next: number; rows: ChatCommandPage["rows"] };
  pendingCommandRefresh?: boolean;
};
type ApprovalDetail = Omit<Extract<ClientMessage, { type: "chat.approval.detail" }>, "type">;
type ApprovalRead = { args: ApprovalDetail; finish: (page?: ChatApprovalPage) => void };
type StepOutputRead = { request: Extract<ClientMessage, { type: "chat.step.output" }>;
  finish: (page?: ChatStepOutputPage) => void; settled: Promise<void> };
type ChatPreview = { watch: ChatWatch; active: boolean; finish: (view?: ChatView) => void };
type PeekWatch = Extract<ClientMessage, { type: "chat.peek.watch" }>;
type PeekTarget = Pick<PeekWatch, "agentId" | "sessionId">;
type PeekListener = {
  target: PeekTarget;
  receive: (frame: ChatPeekView | undefined) => void;
  watchId?: string;
  last?: ChatPeekView;
  retired: Set<string>;
};

const SYNC_TIMEOUT_MS = 10_000;
const chatWatchIdentity = object(ChatWatchFields);
const chatPageIdentity = object({ ...ChatWatchFields, before: IdSchema });
const peekIdentity = object({ ...ChatWatchFields, generation: IdSchema, revision: CursorNumberSchema });
const PING_INTERVAL_MS = 25_000;
const UNREACHABLE_AFTER_MS = 30_000;
const PAGE_PROOF_KEY = "lanehouse.page-proof";
const VERSION_RELOAD_KEY = `lanehouse.protocol-reload:${PROTOCOL_VERSION}`;
const REFRESH_RETRY_MS = 30_000;
const DEFAULT_REFRESH_DELAY_MS = 24 * 60 * 60_000;
type SessionUse = "open" | "activity";

export class ClientRuntime {
  dictationAvailable = false;
  state: RuntimeState = { connection: "connecting", rows: [] };
  private readonly roster = new Roster();
  private readonly listeners = new Set<(state: RuntimeState) => void>();
  private readonly requests = new Map<string, Request>();
  private readonly schedule: NonNullable<Dependencies["schedule"]>;
  private readonly random: () => number;
  private readonly now: () => number;
  private terminal?: TerminalListener;
  private chat?: ChatListener;
  private chatPreview?: ChatPreview;
  private approvalRead?: ApprovalRead;
  private stepOutputRead?: StepOutputRead;
  private helperRead?: { requestId: string; finish: (result?: ChatHelpers) => void };
  private readonly gitProbes = new Map<string, (result?: GitProbe) => void>();
  private readonly changeReads = new Map<string, (result?: WorktreeChanges) => void>();
  private readonly reviewReads = new Map<string, (result?: ReviewResult) => void>();
  private readonly pushReads = new Map<string, (result?: PushResponse) => void>();
  private readonly mergeReads = new Map<string, (result?: MergeResponse) => void>();
  private laneRequests = new Map<string, RequestState>();
  private peek?: PeekListener;
  private chatProfiles?: ChatProfile[];
  private cliNotices?: CliCompatibilityNotice[];
  private activity?: ChatActivity[];
  private marks?: ChatMarks;
  private socket?: Socket;
  private opened = false;
  private session?: string;
  private refreshWindow?: { started: number; delay: number };
  private refreshing = false;
  private pathFallback = false;
  private startingProject?: string;
  private projectHome?: string;
  private launch?: string;
  private cancelTimer?: Cancel;
  private cancelReachabilityTimer?: Cancel;
  private attempted = false;
  private stopped = false;
  private failures = 0;
  private inbound = Promise.resolve();

  constructor(private readonly dependencies: Dependencies, private readonly primary?: ClientRuntime) {
    this.random = dependencies.random ?? Math.random;
    this.now = dependencies.now ?? Date.now;
    this.schedule = dependencies.schedule ?? ((run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  }

  subscribe(listener: (state: RuntimeState) => void) {
    this.listeners.add(listener);
    listener(this.state);
    return () => { this.listeners.delete(listener); };
  }

  async appVersion(): Promise<string | undefined> {
    if (!this.session) return;
    try {
      const response = await this.appRequest("/api/health");
      if (!response.ok) return;
      const health = await response.json();
      if (typeof health?.version === "string") return health.version;
    } catch { /* Settings can still open when the server is unavailable. */ }
  }

  async releaseState(enabled?: boolean): Promise<ReleaseState | undefined> {
    if (!this.session) return;
    try {
      const response = await this.appRequest(enabled === undefined ? "/api/release" : `/api/release?enabled=${enabled}`,
        enabled === undefined ? "GET" : "PUT");
      if (response.ok) return await response.json();
    } catch { /* An unavailable release check is silent. */ }
  }

  private appRequest(path: string, method = "GET") {
    return this.dependencies.fetch(new URL(path, this.dependencies.origin).href, { method,
      headers: { authorization: `Bearer ${this.session}` }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3500) });
  }

  // The server gives each connection one conversation and one terminal subscription.
  openBeside() {
    const runtime = new ClientRuntime(this.dependencies, this);
    void runtime.start(undefined);
    return runtime;
  }

  bindTerminal(terminal: TerminalListener) {
    this.terminal = terminal;
    return () => { if (this.terminal === terminal) this.terminal = undefined; };
  }

  watchChat(
    target: Pick<ChatWatch, "agentId" | "sessionId">, receive: ChatListener["receive"],
    onWatch?: ChatListener["onWatch"], commands?: ChatListener["commands"], rejected?: ChatListener["rejected"],
  ) {
    const watch: ChatWatch = { type: "chat.watch", watchId: crypto.randomUUID(), ...target };
    const listener: ChatListener = { watch, receive, onWatch, commands, rejected };
    this.approvalRead?.finish();
    this.stepOutputRead?.finish();
    this.helperRead?.finish();
    this.pauseChatPreview();
    this.chat = listener;
    listener.onWatch?.(watch.watchId);
    this.startChatWatch();
    this.resumeChatPreview();
    return () => {
      if (this.chat !== listener) return;
      this.approvalRead?.finish();
      this.stepOutputRead?.finish();
      this.helperRead?.finish();
      this.chat = undefined;
      if (this.state.connection === "live" && this.chatProfiles && !this.chatPreview?.active) {
        this.send({ type: "chat.unwatch", watchId: listener.watch.watchId });
      }
      this.resumeChatPreview();
    };
  }

  // A background Peek samples one full view, then immediately restores the room's watch.
  readChatPreview(target: PeekTarget, receive: (view?: ChatView) => void): Cancel {
    if (this.state.connection !== "live" || !this.chatProfiles || this.chatPreview) return () => {};
    const watch: ChatWatch = { type: "chat.watch", ...target, watchId: crypto.randomUUID() };
    const finish = (view?: ChatView) => {
      if (this.chatPreview !== preview) return;
      this.pauseChatPreview();
      this.chatPreview = undefined;
      cancel();
      if (view && this.state.connection === "live") receive(view);
    };
    const preview: ChatPreview = { watch, active: false, finish };
    const cancel = this.schedule(finish, 3_000);
    this.chatPreview = preview;
    this.resumeChatPreview();
    return finish;
  }

  private pauseChatPreview() {
    const preview = this.chatPreview;
    if (!preview?.active) return;
    const { watchId } = preview.watch;
    preview.active = false;
    preview.watch = { ...preview.watch, watchId: crypto.randomUUID() };
    if (this.socket && this.state.connection === "live") {
      const chat = this.chat;
      this.send(chat?.watch ?? { type: "chat.unwatch", watchId });
      if (chat?.pendingCommandRefresh !== undefined) {
        const refresh = chat.pendingCommandRefresh;
        chat.pendingCommandRefresh = undefined;
        this.requestChatCommands(refresh);
      }
    }
  }

  private resumeChatPreview() {
    const preview = this.chatPreview;
    if (!preview || preview.active || this.chat?.page || this.approvalRead || this.stepOutputRead || this.helperRead || this.state.connection !== "live") return;
    preview.active = true;
    this.send(preview.watch);
  }

  private startChatWatch() {
    const listener = this.chat;
    if (!listener || this.state.connection !== "live" || !this.chatProfiles) return;
    listener.commandRevision = undefined;
    listener.commandPages = undefined;
    listener.commands?.(undefined);
    this.send(listener.watch);
  }

  requestChatCommands(refresh = false) {
    const chat = this.chat;
    if (this.state.connection !== "live" || !chat) return;
    if (this.chatPreview?.active) {
      chat.pendingCommandRefresh ||= refresh;
      return;
    }
    if (refresh) chat.commandPages = undefined;
    this.send({ type: "chat.commands.request", watchId: chat.watch.watchId, ...(refresh && { refresh: true }) });
  }

  private receiveCommands(frame: ChatCommandPage, bytes: number) {
    const listener = this.chat;
    if (!listener || this.state.connection !== "live" || bytes > CHAT_COMMAND_PAGE_BYTES) return;
    if (!matchesChatWatch(listener.watch, frame)) return;
    if (frame.revision < (listener.commandRevision ?? -1)) return;
    if (frame.revision !== listener.commandRevision) {
      listener.commandRevision = frame.revision;
      listener.commandPages = frame.page === 0 ? { header: frame, next: 0, rows: [] } : undefined;
    }
    const pending = listener.commandPages;
    if (!pending || pending.next !== frame.page) return;
    if (pending.header.state !== frame.state || pending.header.overflow !== frame.overflow || pending.header.source !== frame.source ||
        pending.header.restartRequired !== frame.restartRequired ||
        pending.rows.length + frame.rows.length > CHAT_COMMAND_ROWS) {
      listener.commandPages = undefined;
      return;
    }
    pending.next++;
    pending.rows.push(...frame.rows);
    if (!frame.last) return;
    listener.commandPages = undefined;
    listener.commands?.({
      state: frame.state, overflow: frame.overflow, rows: pending.rows, ...(frame.source && { source: frame.source }),
      ...(frame.restartRequired && { restartRequired: true }),
    });
  }

  private rejectCommandPage(frame: Partial<Record<keyof ChatCommandPage, unknown>>) {
    const listener = this.chat;
    if (!listener || this.state.connection !== "live") return;
    if (!matchesChatWatch(listener.watch, frame)) return;
    const { revision } = frame;
    if (typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0) {
      if (revision < (listener.commandRevision ?? -1)) return;
      listener.commandRevision = revision;
    }
    listener.commandPages = undefined;
    listener.commands?.({ state: "failed", overflow: false, rows: [] });
  }

  watchPeek(target: PeekTarget, receive: PeekListener["receive"]) {
    this.clearPeek();
    const listener: PeekListener = { target, receive, retired: new Set() };
    this.peek = listener;
    this.startPeek();
    return () => {
      if (this.peek !== listener) return;
      this.clearPeek();
      this.peek = undefined;
    };
  }

  // Each connection has one Peek slot. Sample on its own connection so neither room watch is replaced.
  readPeekReply(target: PeekTarget, receive: (text?: string) => void): Cancel {
    const runtime = this.openBeside();
    let active = true;
    const unwatch = runtime.watchPeek(target, (frame) => {
      if (frame?.state !== "loading") finish(frame?.state === "ready" ? frame.reply?.text ?? "" : undefined);
    });
    const timeout = this.schedule(finish, SYNC_TIMEOUT_MS);
    function cancel() {
      if (!active) return;
      active = false;
      timeout();
      unwatch();
      runtime.stop();
    }
    function finish(text?: string) {
      if (!active) return;
      cancel();
      receive(text);
    }
    return cancel;
  }

  private startPeek() {
    const listener = this.peek;
    if (!listener || listener.watchId || this.state.connection !== "live") return;
    listener.watchId = crypto.randomUUID();
    this.send({ type: "chat.peek.watch", ...listener.target, watchId: listener.watchId });
  }

  private clearPeek() {
    const listener = this.peek;
    if (!listener) return;
    if (listener.watchId && this.state.connection === "live") {
      this.send({ type: "chat.peek.unwatch", watchId: listener.watchId });
    }
    listener.watchId = undefined;
    listener.last = undefined;
    listener.retired.clear();
    listener.receive(undefined);
  }

  private receivePeek(frame: ChatPeekView) {
    const listener = this.peek;
    if (this.state.connection !== "live" || !listener || frame.watchId !== listener.watchId
      || frame.sessionId !== listener.target.sessionId || frame.agentId !== listener.target.agentId) return;
    const last = listener.last;
    if (last && (frame.revision <= last.revision || listener.retired.has(frame.generation))) return;
    if (last && frame.generation !== last.generation) listener.retired.add(last.generation);
    listener.last = frame;
    listener.receive(frame);
  }

  sendChat(args: Extract<Command, { op: "chat.send" }>["args"]) {
    return this.startCommand({ op: "chat.send", args });
  }

  startCommand(input: CommandInput) {
    const id = uuidV7();
    return { id, receipt: this.command(input, id) };
  }

  readChatPage(watchId: string, before: string): Promise<ChatPage> {
    const chat = this.chat;
    if (this.state.connection !== "live" || chat?.watch.watchId !== watchId || chat.page) {
      return Promise.reject(new Error("The conversation is unavailable."));
    }
    this.pauseChatPreview();
    return new Promise((resolve, reject) => {
      const unavailable = () => {
        finish();
        reject(new Error("Older messages could not be loaded."));
      };
      const cancel = this.schedule(unavailable, 10_000);
      const finish = () => {
        cancel();
        chat.page = undefined;
        queueMicrotask(() => this.resumeChatPreview());
      };
      chat.page = (received, frame) => {
        if (received !== before) return;
        if (!frame) return unavailable();
        finish();
        resolve(frame);
      };
      this.send({ type: "chat.history", watchId, before });
    });
  }

  readApprovalDetail(args: ApprovalDetail): Promise<ChatApprovalPage> {
    if (this.state.connection !== "live" || this.chat?.watch.watchId !== args.watchId || this.approvalRead) {
      return Promise.reject(new Error("The approval is unavailable."));
    }
    this.pauseChatPreview();
    return new Promise((resolve, reject) => {
      const finish = (page?: ChatApprovalPage) => {
        cancel();
        this.approvalRead = undefined;
        if (page) resolve(page);
        else reject(new Error("Could not read the approval details."));
        queueMicrotask(() => this.resumeChatPreview());
      };
      const cancel = this.schedule(finish, 10_000);
      this.approvalRead = { args, finish };
      this.send({ type: "chat.approval.detail", ...args });
    });
  }

  async readStepOutput(watchId: string, entryId: string, offset?: number, signal?: AbortSignal): Promise<ChatStepOutputPage> {
    // The server handles one read on this page at a time. A replacement panel waits for the retired request.
    if (this.stepOutputRead) await this.stepOutputRead.settled;
    if (signal?.aborted || this.state.connection !== "live" || this.chat?.watch.watchId !== watchId || this.stepOutputRead) {
      throw new Error("Saved output is unavailable.");
    }
    this.pauseChatPreview();
    return new Promise((resolve, reject) => {
      const request = { type: "chat.step.output" as const, watchId, entryId, offset, requestId: crypto.randomUUID() };
      const settled = Promise.withResolvers<void>();
      const finish = (page?: ChatStepOutputPage) => {
        cancel();
        this.stepOutputRead = undefined;
        settled.resolve();
        if (page) resolve(page);
        else reject(new Error("Saved output is unavailable."));
        queueMicrotask(() => this.resumeChatPreview());
      };
      const cancel = this.schedule(finish, 10_000);
      this.stepOutputRead = { request, finish, settled: settled.promise };
      this.send(request);
    });
  }

  readHelpers(watchId: string, id?: string, version?: number, stop?: boolean): Promise<ChatHelpers | undefined> {
    if (this.state.connection !== "live" || this.chat?.watch.watchId !== watchId || this.helperRead) return Promise.resolve(undefined);
    this.pauseChatPreview();
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      const finish = (result?: ChatHelpers) => {
        cancel();
        this.helperRead = undefined;
        resolve(result);
        queueMicrotask(() => this.resumeChatPreview());
      };
      // A saved result can need both a history lookup and a steps read at ten seconds each.
      const cancel = this.schedule(finish, 22_000);
      this.helperRead = { requestId, finish };
      this.send({ type: "chat.helpers", watchId, requestId, id, version, stop });
    });
  }

  /** Read-only folder probe for the New chat dialog. Resolves undefined when offline or after 15 s. */
  probeGit(projectRoot: string, projectFolder?: true): Promise<GitProbe | undefined> {
    if (this.state.connection !== "live") return Promise.resolve(undefined);
    const probeId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result?: GitProbe) => {
        cancel();
        this.gitProbes.delete(probeId);
        resolve(result);
      };
      const cancel = this.schedule(() => finish(), 15_000);
      this.gitProbes.set(probeId, finish);
      this.send({ type: "git.probe", probeId, projectRoot, ...(projectFolder && { projectFolder }) });
    });
  }

  /** What a chat's folder changed (use-changes.ts). Resolves undefined when offline or after 15 s; the server gives up at 10 s. */
  readChanges(worktreeId: string): Promise<WorktreeChanges | undefined> {
    return this.readWorktree(this.changeReads, { type: "worktree.changes", worktreeId });
  }

  readReview(worktreeId: string, view: ReviewViewMode, file?: ReviewSelection): Promise<ReviewResult | undefined> {
    return this.readWorktree(this.reviewReads, { type: "worktree.review", worktreeId, view, ...(file && { file }) });
  }

  refreshRequests(laneId?: string) {
    if (this.state.connection === "live") this.send({ type: "worktree.requests.refresh", laneId });
  }

  worktreePush(request: PushInput, waiting?: () => void): Promise<PushResponse | undefined> {
    if (this.state.connection !== "live") return Promise.resolve(undefined);
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result?: PushResponse) => {
        if (result?.state === "waiting") return waiting?.();
        cancel();
        this.pushReads.delete(requestId);
        resolve(result);
      };
      const cancel = this.schedule(finish, request.action === "preview" ? 20_000 : 195_000);
      this.pushReads.set(requestId, finish);
      this.send({ ...request, type: "worktree.push", requestId });
    });
  }

  worktreeMerge(input: MergeInput): Promise<MergeResponse | undefined> {
    if (this.state.connection !== "live") return Promise.resolve(undefined);
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result?: MergeResponse) => { cancel(); this.mergeReads.delete(requestId); resolve(result); };
      const cancel = this.schedule(() => finish(input.action === "preview" ? undefined : { state: "unknown" }),
        input.action === "confirm" ? 110_000 : 50_000);
      this.mergeReads.set(requestId, finish);
      this.send({ ...input, type: "worktree.merge", requestId });
    });
  }

  cancelWorktreePush(previewId: string) {
    if (this.state.connection === "live") this.send({ type: "worktree.push.cancel", previewId });
  }

  private readWorktree<T>(reads: Map<string, (result?: T) => void>, request:
    { type: "worktree.changes"; worktreeId: string } | { type: "worktree.review"; worktreeId: string; view: ReviewViewMode; file?: ReviewSelection }) {
    if (this.state.connection !== "live") return Promise.resolve(undefined);
    const readId = crypto.randomUUID();
    return new Promise<T | undefined>((resolve) => {
      const finish = (result?: T) => {
        cancel();
        reads.delete(readId);
        resolve(result);
      };
      const cancel = this.schedule(() => finish(), 15_000);
      reads.set(readId, finish);
      this.send({ ...request, readId });
    });
  }

  // `sessionId` is the chat a Close dialog was opened for; the server refuses unless it is still open on the row.
  removeWorktree(worktreeId: string, force?: true, sessionId?: string) {
    return this.command({ op: "worktree.remove", args: { worktreeId, ...(force && { force }), ...(sessionId && { sessionId }) } });
  }

  decideChatApproval(args: Extract<Command, { op: "approval.decide" }>["args"]) {
    return this.startCommand({ op: "approval.decide", args });
  }

  commandStatus(commandId: string) {
    return (this.primary ?? this).request({ type: "command.status", requestId: crypto.randomUUID(), commandId });
  }

  async start(code: string | undefined, clearPairingAddress?: () => void) {
    if (this.attempted || this.stopped) return;
    this.attempted = true;
    if (code) {
      try {
        clearPairingAddress?.();
        const response = await this.post(BROWSER_SESSION_PATH, code, this.pageProof());
        if (!response.ok) return this.clearSession();
        if (this.stopped) return;
        const proof = response.headers.get(BROWSER_PROOF_HEADER);
        if (proof) {
          try {
            const storage = this.dependencies.storage;
            if (!storage) return this.clearSession("storage-blocked");
            storage.setItem(PAGE_PROOF_KEY, proof);
          } catch {
            return this.clearSession("storage-blocked");
          }
        }
        this.startingProject = readStartingProject(response);
      } catch {
        return this.clearSession();
      }
    }
    this.watchReachability();
    await this.connect(code === undefined ? "open" : undefined);
  }

  async noteActivity(trusted: boolean, visible: boolean) {
    if (!trusted || !visible || this.state.connection !== "live" || this.refreshing) return;
    const socket = this.socket;
    const refresh = this.refreshWindow;
    const now = this.now();
    if (refresh) {
      if (now < refresh.started) {
        refresh.started = now;
        return;
      }
      if (now - refresh.started < refresh.delay) return;
    }
    this.refreshing = true;
    try {
      await this.exchange("activity");
    } catch {
      if (this.socket === socket) this.refreshWindow = { started: this.now(), delay: REFRESH_RETRY_MS };
    } finally {
      this.refreshing = false;
    }
  }

  stop() {
    this.stopped = true;
    this.clearSession();
  }

  async signOut() {
    if (!this.session) throw new Error("Could not sign out. Wait for the server to reconnect and try again.");
    try {
      const response = await this.post("/api/session/sign-out", this.session);
      if (!response.ok) throw new Error();
    } catch {
      throw new Error("Could not sign out. Wait for the server to reconnect and try again.");
    }
    try {
      this.dependencies.storage?.removeItem(PAGE_PROOF_KEY);
    } catch {
      // The server has revoked the session even if access to browser storage changed.
    }
    this.clearSession();
  }

  send(message: ClientMessage) {
    const socket = this.socket;
    if (!socket || !this.opened) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      this.lost(socket);
    }
  }

  command(input: CommandInput, commandId = uuidV7()): Promise<CommandAck> {
    // A send can outlive either view, so its receipt stays on the page's connection.
    if (this.primary && (input.op === "chat.send" || input.op === "chat.queue")) return this.primary.command(input, commandId);
    if (this.state.connection !== "live" || !this.launch) {
      return Promise.reject(new Error("The connection is unavailable."));
    }
    const frame = safeParse(CommandSchema, {
      type: "command", requestId: commandId, commandId, serverLaunchId: this.launch, ...input,
    });
    if (!frame.success) return Promise.reject(new Error("Check the command details and try again."));
    return this.request(frame.output);
  }

  private request(frame: Extract<ClientMessage, { type: "command" | "command.status" }>): Promise<CommandAck> {
    if (this.state.connection !== "live" || !this.launch) return Promise.reject(uncertain());
    if (this.requests.size >= 16) return Promise.reject(new Error("Too many requests are pending."));
    const { requestId, commandId } = frame;
    return new Promise((resolve, reject) => {
      const cancel = this.schedule(() => finish(uncertain()), 15_000);
      const finish = (result: CommandAck | Error) => {
        cancel();
        this.requests.delete(requestId);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      this.requests.set(requestId, { commandId, finish });
      this.send(frame);
    });
  }

  private async connect(use?: SessionUse) {
    if (this.inactive) return;
    try {
      const session = this.session ?? await this.exchange(use);
      if (!session || this.inactive) return;
      let response = await this.post("/api/ws-ticket", session);
      if (this.inactive) return;
      if (response.status === 401) {
        this.session = undefined;
        const replacement = await this.exchange();
        if (!replacement || this.inactive) return;
        response = await this.post("/api/ws-ticket", replacement);
      }
      if (this.inactive) return;
      if (response.status === 403) return this.clearSession();
      if (response.status === 429) return this.retry(30_000);
      if (!response.ok) return this.retry();
      const { ticket } = await response.json();
      if (this.inactive) return;
      if (typeof ticket !== "string") return this.retry();
      const address = new URL("/ws", this.dependencies.origin);
      address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
      address.searchParams.set("ticket", ticket);
      this.install(this.dependencies.openSocket(address.href, SUBPROTOCOL));
    } catch {
      this.retry();
    }
  }

  prepareDictation() {
    this.send({ type: "dictation.prepare" });
  }

  async dictationAddress() {
    const connection = this.socket;
    const reply = await this.post("/api/ws-ticket", this.session ?? this.primary?.session);
    if (!reply.ok || this.socket !== connection) return;
    const { ticket } = await reply.json();
    if (typeof ticket !== "string") return;
    const address = new URL(DICTATION_PATH, this.dependencies.origin);
    address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
    address.searchParams.set("ticket", ticket);
    return address;
  }

  private get inactive() {
    const { connection } = this.state;
    return this.stopped || connection === "signed-out" || connection === "storage-blocked" || connection === "version-mismatch";
  }

  private async exchange(use?: SessionUse) {
    const socket = this.socket;
    const stale = () => this.inactive || (use === "activity" && this.socket !== socket);
    const response = await this.post(BROWSER_SESSION_PATH, undefined, this.pageProof(), use);
    if (stale()) return;
    if (response.status === 401 || response.status === 403) return this.clearSession();
    if (!response.ok) throw new Error("Session exchange unavailable");
    const { token, pathFallback }: BrowserSessionResponse = await response.json();
    if (stale()) return;
    if (typeof token !== "string") return this.clearSession();
    this.session = token;
    const refreshAfter = response.headers.get(BROWSER_SESSION_REFRESH_AFTER_HEADER);
    const delay = refreshAfter !== null && /^\d+$/.test(refreshAfter) ? Number(refreshAfter) : DEFAULT_REFRESH_DELAY_MS;
    this.refreshWindow = { started: this.now(), delay };
    if (this.pathFallback !== (pathFallback === true)) {
      this.pathFallback = pathFallback === true;
      this.publish(this.state.connection);
    }
    return token;
  }

  private install(socket: Socket) {
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    this.watch(socket);
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.opened = true;
      this.send({ type: "hello", version: PROTOCOL_VERSION, cursor: this.roster.cursor });
    };
    socket.onclose = () => this.lost(socket);
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket) return;
      if (!this.launch) {
        // A refusal can be followed immediately by close, even while a prior renderer write is pending.
        try { this.receiveWelcome(socket, data); } catch { this.lost(socket); }
        return;
      }
      // Socket order extends through an asynchronous terminal write and across reconnects.
      this.inbound = this.inbound.then(() => {
        if (this.socket === socket) return this.receive(socket, data);
      }).catch(() => this.lost(socket));
    };
  }

  private receiveWelcome(socket: Socket, data: unknown) {
    this.watch(socket);
    if (typeof data !== "string") throw new Error("Expected welcome");
    const parsed = safeParse(ServerMessageSchema, JSON.parse(data));
    if (!parsed.success) throw new Error("Invalid server frame");
    const frame = parsed.output;
    if (frame.type === "error" && frame.code === "UNSUPPORTED_VERSION") return this.versionMismatch();
    if (frame.type !== "welcome") throw new Error("Expected welcome");
    if (frame.version !== PROTOCOL_VERSION) return this.versionMismatch();
    if (this.launch !== frame.serverLaunchId) this.laneRequests.clear();
    this.launch = frame.serverLaunchId;
    this.chatProfiles = frame.chatProfiles;
    this.projectHome = frame.projectHome;
  }

  // An unusable chat payload with a valid identity belongs to a watch, even if that watch has since moved on.
  private rejectChatFrame(frame: Record<string, unknown> | null) {
    if (frame?.type === "chat.view") {
      const identity = safeParse(chatWatchIdentity, frame);
      if (!identity.success) return false;
      const preview = this.chatPreview;
      if (preview?.active) {
        if (matchesChatWatch(preview.watch, identity.output)) preview.finish();
      } else if (this.chat && matchesChatWatch(this.chat.watch, identity.output)) this.chat.rejected?.();
      return true;
    }
    if (frame?.type === "chat.page" && frame.approvalDetail === undefined) {
      const identity = safeParse(chatPageIdentity, frame);
      if (!identity.success) return false;
      if (this.chat && matchesChatWatch(this.chat.watch, identity.output)) this.chat.page?.(identity.output.before);
      return true;
    }
    if (frame?.type === "chat.peek.view") {
      const identity = safeParse(peekIdentity, frame);
      if (!identity.success) return false;
      this.receivePeek({ ...identity.output, type: "chat.peek.view", state: "unavailable", reason: "VIEW_LIMIT" });
      return true;
    }
    return false;
  }

  private receive(socket: Socket, data: unknown) {
    this.watch(socket);
    const send = (frame: ClientMessage) => { if (this.socket === socket) this.send(frame); };
    if (data instanceof ArrayBuffer) return this.terminal?.frame(data, send);
    if (typeof data !== "string") throw new Error("Invalid frame");
    const decoded = JSON.parse(data);
    const parsed = safeParse(ServerMessageSchema, decoded);
    if (!parsed.success) {
      if (decoded?.type === "chat.commands") return this.rejectCommandPage(decoded);
      if (this.rejectChatFrame(decoded)) return;
      throw new Error("Invalid server frame");
    }
    const frame = parsed.output;
    switch (frame.type) {
      case "dictation.available":
        this.dictationAvailable = true;
        return;
      case "welcome":
        throw new Error("Unexpected welcome");
      case "state.reset":
      case "state.snapshot.begin":
      case "state.snapshot.part":
      case "state.snapshot.end":
      case "state.change":
      case "state.ready":
        return this.applyState(frame);
      case "command.ack": {
        const request = this.requests.get(frame.requestId);
        if (request?.commandId === frame.commandId) request.finish(frame);
        return;
      }
      case "chat.view": {
        const preview = this.chatPreview;
        if (preview?.active && matchesChatWatch(preview.watch, frame) && frame.state !== "loading") preview.finish(frame);
        else if (!preview?.active && this.chat && matchesChatWatch(this.chat.watch, frame)) this.chat.receive(frame);
        return;
      }
      case "chat.page": {
        if (!this.chat || !matchesChatWatch(this.chat.watch, frame)) return;
        const detail = frame.approvalDetail;
        if (!detail) this.chat.page?.(frame.before, frame);
        else if (this.approvalRead) {
          const { args, finish } = this.approvalRead;
          if (frame.watchId === args.watchId && frame.before === args.requestId && detail.generation === args.generation &&
              detail.requestId === args.requestId && detail.revision === args.revision && detail.field === args.field &&
              detail.offset === args.offset) finish(detail);
        }
        return;
      }
      case "chat.commands":
        return this.receiveCommands(frame, new TextEncoder().encode(data).length);
      case "chat.step.output.page": {
        const read = this.stepOutputRead;
        if (read && this.chat && matchesChatWatch(this.chat.watch, frame) &&
            frame.requestId === read.request.requestId && frame.entryId === read.request.entryId &&
            frame.watchId === read.request.watchId && frame.offset === read.request.offset) read.finish(frame);
        return;
      }
      case "chat.helpers.result":
        if (this.helperRead?.requestId === frame.requestId && this.chat && matchesChatWatch(this.chat.watch, frame)) this.helperRead.finish(frame);
        return;
      case "chat.peek.view":
        return this.receivePeek(frame);
      case "git.probe.result": {
        const { type: _type, probeId, ...result } = frame;
        this.gitProbes.get(probeId)?.(result);
        return;
      }
      case "worktree.changes.result": {
        const { type: _type, readId, ...result } = frame;
        this.changeReads.get(readId)?.(result);
        return;
      }
      case "worktree.review.result": {
        const { type: _type, readId, ...result } = frame;
        this.reviewReads.get(readId)?.(result);
        return;
      }
      case "worktree.push.result":
        return this.pushReads.get(frame.requestId)?.(frame.result);
      case "worktree.merge.result":
        return this.mergeReads.get(frame.requestId)?.(frame.result);
      case "worktree.request.state":
        this.laneRequests = new Map(this.laneRequests);
        if (frame.result.state === "hidden") this.laneRequests.delete(frame.laneId);
        else this.laneRequests.set(frame.laneId, frame.result);
        return this.publish(this.state.connection, this.state.rows);
      case "chat.profiles":
        this.chatProfiles = frame.chatProfiles;
        if (this.state.connection === "live") this.publish("live", this.state.rows);
        return;
      case "cli.compatibility":
        this.cliNotices = frame.notices;
        if (this.state.connection === "live") this.publish("live", this.state.rows);
        return;
      case "chat.activity":
        if (this.state.connection === "live") {
          const { type: _type, active, ...marks } = frame;
          this.activity = active;
          this.marks = marks;
          this.publish("live", this.state.rows);
        }
        return;
      case "pong":
        return;
      default:
        return this.terminal?.frame(frame, send);
    }
  }

  private applyState(frame: Extract<ServerMessage, { type: `state.${string}` }>) {
    const previous = this.roster.rows;
    const ack = this.roster.apply(frame);
    if (ack) this.send(ack);
    if (frame.type === "state.ready") {
      this.failures = 0;
      this.clearReachabilityTimer();
      this.publish("live");
      if (this.socket) this.watch(this.socket);
      this.terminal?.ready();
      this.startChatWatch();
      this.startPeek();
    } else if (frame.type === "state.reset" && this.state.connection === "live") {
      this.activity = this.marks = undefined;
      this.publish("reconnecting");
      this.resetChatWatch();
      this.clearPeek();
      this.watchReachability();
    } else if (previous !== this.roster.rows) {
      this.publish(this.state.connection);
    }
  }

  private watch(socket: Socket) {
    this.cancelTimer?.();
    if (this.state.connection === "live") {
      this.cancelTimer = this.schedule(() => {
        this.send({ type: "ping" });
        if (this.socket === socket) this.cancelTimer = this.schedule(() => this.lost(socket), SYNC_TIMEOUT_MS);
      }, PING_INTERVAL_MS);
    } else {
      this.cancelTimer = this.schedule(() => this.lost(socket), SYNC_TIMEOUT_MS);
    }
  }

  private lost(socket: Socket) {
    if (socket !== this.socket) return;
    this.disconnect();
    this.retry();
  }

  reloadPage() {
    this.dependencies.reload?.();
  }

  private versionMismatch() {
    this.clearReachabilityTimer();
    this.disconnect();
    this.publish("version-mismatch");
    try {
      const storage = this.dependencies.sessionStorage;
      if (!storage || storage.getItem(VERSION_RELOAD_KEY) !== null) return;
      storage.setItem(VERSION_RELOAD_KEY, "1");
    } catch {
      // Reloading without a persisted guard could loop.
      return;
    }
    this.reloadPage();
  }

  private disconnect() {
    this.dictationAvailable = false;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    this.resetChatWatch();
    this.opened = false;
    this.launch = undefined;
    this.chatProfiles = undefined;
    this.cliNotices = undefined;
    this.activity = this.marks = undefined;
    this.clearPeek();
    this.roster.disconnected();
    this.terminal?.disconnected();
    for (const request of this.requests.values()) request.finish(uncertain());
    for (const finish of [...this.gitProbes.values(), ...this.changeReads.values(), ...this.reviewReads.values(), ...this.pushReads.values()]) finish();
    for (const finish of this.mergeReads.values()) finish();
    socket?.close();
  }

  private resetChatWatch() {
    this.chatPreview?.finish();
    this.approvalRead?.finish();
    this.stepOutputRead?.finish();
    this.helperRead?.finish();
    if (this.chat) {
      const watchId = crypto.randomUUID();
      this.chat.watch = { ...this.chat.watch, watchId };
      this.chat.commandPages = undefined;
      this.chat.pendingCommandRefresh = undefined;
      this.chat.commands?.(undefined);
      this.chat.onWatch?.(watchId);
    }
  }

  private retry(minimum = 0) {
    if (this.inactive) return;
    if (this.state.connection !== "unreachable") this.publish("reconnecting");
    this.watchReachability();
    const base = 250 * 2 ** Math.min(this.failures++, 5);
    const delay = Math.min(8000, base * (0.75 + this.random() * 0.5));
    this.cancelTimer = this.schedule(() => { void this.connect(); }, Math.max(minimum, delay));
  }

  private watchReachability() {
    if (this.cancelReachabilityTimer || this.state.connection === "unreachable") return;
    this.cancelReachabilityTimer = this.schedule(() => {
      this.cancelReachabilityTimer = undefined;
      this.publish("unreachable");
    }, UNREACHABLE_AFTER_MS);
  }

  private clearReachabilityTimer() {
    this.cancelReachabilityTimer?.();
    this.cancelReachabilityTimer = undefined;
  }

  private clearSession(connection: "signed-out" | "storage-blocked" = "signed-out") {
    this.session = undefined;
    this.pathFallback = false;
    this.startingProject = undefined;
    this.projectHome = undefined;
    this.clearReachabilityTimer();
    this.disconnect();
    this.roster.clear();
    this.laneRequests.clear();
    this.publish(connection);
  }

  private pageProof() {
    try {
      return this.dependencies.storage?.getItem(PAGE_PROOF_KEY) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private post(path: string, bearer?: string, proof?: string, use?: SessionUse) {
    const headers = new Headers();
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    if (proof) headers.set(BROWSER_PROOF_HEADER, proof);
    if (use) headers.set(BROWSER_SESSION_USE_HEADER, use);
    return this.dependencies.fetch(new URL(path, this.dependencies.origin).href, {
      method: "POST", headers,
      credentials: "same-origin",
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
  }

  private publish(connection: ConnectionState, rows: readonly Entity[] = [...this.roster.rows.values()]) {
    this.state = {
      connection, rows,
      ...(this.activity && { activity: this.activity }),
      ...(this.marks && { marks: this.marks }),
      ...(this.chatProfiles && { chatProfiles: this.chatProfiles }),
      ...(this.cliNotices?.length && { cliNotices: this.cliNotices }),
      ...(this.laneRequests.size && { laneRequests: this.laneRequests }),
      ...(this.pathFallback && { pathFallback: true }),
      ...(this.startingProject && { startingProject: this.startingProject }),
      ...(this.projectHome && { projectHome: this.projectHome }),
    };
    for (const listener of this.listeners) listener(this.state);
  }
}

function matchesChatWatch(watch: ChatWatch, frame: Partial<Record<"watchId" | "sessionId" | "agentId", unknown>>) {
  return watch.watchId === frame.watchId && watch.sessionId === frame.sessionId && watch.agentId === frame.agentId;
}

function readStartingProject(response: Response) {
  const header = response.headers.get(STARTING_PROJECT_HEADER);
  if (!header) return;
  try {
    const project = safeParse(RootSchema, decodeURIComponent(header));
    if (project.success) return project.output;
  } catch {
    // A malformed optional project hint does not affect sign-in.
  }
}

function uncertain() {
  return new Error("The connection dropped or timed out. Check the session before retrying.");
}

function uuidV7() {
  const random = crypto.randomUUID();
  const time = Date.now().toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`;
}
