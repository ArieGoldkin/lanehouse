import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { safeParse } from "valibot";
import {
  CHAT_PEEK_VIEW_BYTES, ClientMessageSchema, CommandCorrelationSchema, CONTROL_FRAME_BYTES, PROTOCOL_VERSION, RootSchema,
  type ChatActivityFrame, type ChatCommandCatalog, type ChatCommandPage, type ChatEntry, type ClientMessage, type ErrorCode, type ChatPage, type ChatPeekView, type ChatView,
  type PushRequest, type PushResponse, type Receipt, type ServerMessage,
} from "../../../packages/contracts/src/index.ts";
import { commandPages, FAILED_COMMANDS, LOADING_COMMANDS } from "./agents/claude/command-catalog.ts";
import type { CommandService } from "./commands.ts";
import type { Dictation } from "./dictation.ts";
import type { HolderProjection } from "./holder.ts";
import { PushRefusal } from "./push.ts";
import { StateDelivery } from "./state-feed.ts";
import type { StateStore } from "./store.ts";
import { TerminalDelivery, TerminalLeases } from "./terminal-stream.ts";

const TERMINAL_TRANSPORT_BYTES = 256 * 1024;
const TRANSPORT_BYTES = TERMINAL_TRANSPORT_BYTES + CONTROL_FRAME_BYTES;
const HELLO_DEADLINE_MS = 5000;
const COMMANDS_PER_PEER = 16;
const SOCKET_CAP = 32;
const CHANGES_PER_PEER = 4;
let nextCatalogWatch = 0;

function projectHome() {
  try {
    const path = safeParse(RootSchema, realpathSync(userInfo().homedir));
    if (path.success) return path.output;
  } catch { /* The New project form can still accept a different parent. */ }
}

export type SocketData = { launchId: string; session?: string; peer?: Peer; speech?: true };
type PeekSlot = {
  watch: Extract<ClientMessage, { type: "chat.peek.watch" }>;
  read: ReturnType<CommandService["chatPeek"]>;
  key?: string;
  generation: string;
  revision: number;
  sent?: string;
};

export class ConnectionHub {
  private readonly peers = new Set<Peer>();
  private readonly leases = new TerminalLeases();
  private readonly unstore: () => void;
  private readonly unholder: () => void;
  private readonly tick: ReturnType<typeof setInterval>;
  private readonly maintenance: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(
    private readonly store: StateStore, private readonly holder: HolderProjection,
    private readonly commands: CommandService, private readonly launchId: string,
    private readonly hasSession: (session: string) => boolean,
    browserSessionNow = Date.now,
    readonly speech?: Dictation,
  ) {
    this.unstore = store.subscribe(() => { this.pump(); commands.requests.sync(); });
    this.unholder = holder.subscribe(() => this.pump());
    this.tick = setInterval(() => this.pump(), 100);
    this.maintenance = setInterval(() => {
      try {
        store.maintain(Date.now(), browserSessionNow());
        commands.merges.expire(hasSession);
      } catch {
        for (const peer of this.peers) peer.close(1013, "Metadata unavailable");
      }
    }, 60_000);
    this.tick.unref();
    this.maintenance.unref();
  }

  readonly handlers: Bun.WebSocketHandler<SocketData> = {
    maxPayloadLength: CONTROL_FRAME_BYTES,
    backpressureLimit: TRANSPORT_BYTES,
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    open: (socket) => {
      if (socket.data.launchId !== this.launchId) {
        socket.close(1008, "Unauthorized");
        return;
      }
      const { session } = socket.data;
      if (session !== undefined && !this.hasSession(session)) {
        socket.close(1008, "Browser session revoked");
        return;
      }
      if (socket.data.speech) return this.speech?.open(socket, () => !!session && this.hasSession(session));
      if (!this.hasCapacity()) {
        socket.close(1013, "Try again later");
        return;
      }
      const peer = new Peer(socket, this.store, this.holder, this.commands, this.leases,
        () => session === undefined || this.hasSession(session), () => {
        this.peers.delete(peer);
      }, this.speech);
      socket.data.peer = peer;
      this.peers.add(peer);
    },
    message: (socket, body) => socket.data.speech ? this.speech?.peers.get(socket)?.message(body) : socket.data.peer?.message(body),
    drain: (socket) => socket.data.peer?.pump(),
    close: (socket) => socket.data.speech ? this.speech?.peers.get(socket)?.dispose() : socket.data.peer?.dispose(),
  };

  hasCapacity() {
    // Track application peers because Bun 1.3.14 can retain a stale count after ws.close().
    return !this.closed && this.peers.size < SOCKET_CAP;
  }

  revokeSession(session: string) {
    this.commands.merges.expire(this.hasSession);
    for (const peer of this.speech?.peers.values() ?? []) if (!peer.authorized()) peer.dispose();
    for (const peer of this.peers) {
      if (peer.session === session) peer.close(1008, "Browser session revoked");
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.tick);
    clearInterval(this.maintenance);
    this.unstore();
    this.unholder();
    for (const peer of this.speech?.peers.values() ?? []) peer.dispose();
    for (const peer of this.peers) peer.dispose();
    this.peers.clear();
  }

  private pump() {
    for (const peer of this.speech?.peers.values() ?? []) if (!peer.authorized()) peer.dispose();
    if (this.peers.size) {
      const activity = this.commands.chatActivity();
      for (const peer of this.peers) peer.pump(activity);
    }
    this.commands.pumpChatCommands();
    this.commands.requests.tick();
  }
}

class Peer {
  private readonly state: StateDelivery;
  private readonly terminal: TerminalDelivery;
  private readonly helloDeadline = performance.now() + HELLO_DEADLINE_MS;
  private welcomed = false;
  // The + menu's agents as this browser last got them (welcome or chat.profiles).
  private profiles = "";
  private cliNotices = "[]";
  private closed = false;
  private inFlight = 0;
  private chat?: Extract<ClientMessage, { type: "chat.watch" }>;
  private lastChat?: Pick<ChatView, "generation" | "revision" | "restart">;
  private catalog?: ChatCommandCatalog;
  private catalogRevision = 0;
  private catalogOrder = 0;
  private catalogAccess = false;
  private catalogCheck?: { refresh: boolean };
  private catalogPages: ChatCommandPage[] = [];
  private pagePending = false;
  private approvalPagePending = false;
  private stepOutputPending = false;
  private stepOutputRevision?: string;
  private readonly stepOutputs = new Map<string, NonNullable<ChatEntry["tool"]>>();
  private readonly helperResults = new Set<string>();
  private helperReadPending = false;
  private page?: ChatPage;
  private peek?: PeekSlot;
  private probing = false;
  private probeNext?: Extract<ClientMessage, { type: "git.probe" }>;
  private changesWaiting = 0;
  // One git job at a time for a page: the New chat check and Changes take turns.
  private gitTurn: Promise<unknown> = Promise.resolve();
  private readonly gone = new AbortController();
  private sentActivity?: string;
  private stopRequests?: () => void;
  private dictationAdvertised = false;

  constructor(
    private readonly socket: Bun.ServerWebSocket<SocketData>,
    store: StateStore, holder: HolderProjection,
    private readonly commands: CommandService, leases: TerminalLeases,
    private readonly isAuthorized: () => boolean,
    private readonly release: () => void,
    private readonly speech?: Dictation,
  ) {
    const sink = {
      send: (frame: ServerMessage) => {
        if (frame.type === "state.reset") {
          this.stopRequests?.();
          this.stopRequests = undefined;
          this.peek = undefined;
          this.sentActivity = undefined;
          this.clearChat();
        }
        return this.send(frame);
      },
      close: (code: number, reason: string) => this.close(code, reason),
    };
    this.state = new StateDelivery(store, sink);
    this.terminal = new TerminalDelivery(holder, leases, {
      ...sink, binary: (frame) => this.write(frame, frame.byteLength, TERMINAL_TRANSPORT_BYTES),
    });
  }

  get session() {
    return this.socket.data.session;
  }

  message(body: string | Buffer) {
    if (!this.authorized()) return;
    const decoded = decode(body);
    const parsed = safeParse(ClientMessageSchema, decoded);
    if (!parsed.success) {
      const correlation = safeParse(CommandCorrelationSchema, decoded);
      if (decoded?.type === "command" && correlation.success) {
        this.ack(correlation.output, { status: "rejected", code: "INVALID_COMMAND" });
      } else {
        this.error("INVALID_MESSAGE");
      }
      return;
    }
    try {
      this.dispatch(parsed.output);
    } catch {
      this.close(1011, "Unable to process request");
    }
  }

  pump(activity?: ChatActivityFrame) {
    if (!this.authorized()) return;
    if (!this.welcomed) {
      if (performance.now() >= this.helloDeadline) this.close(1008, "Hello required");
      return;
    }
    try {
      this.state.pump();
      if (this.session && this.speech?.available && !this.dictationAdvertised) {
        this.dictationAdvertised = this.send({ type: "dictation.available" }) !== 0;
      }
      if (this.state.ready && this.session && !this.stopRequests) {
        const stop = this.commands.requests.attach((laneId, result) => this.required({ type: "worktree.request.state", laneId, result }));
        if (this.closed) stop();
        else this.stopRequests = stop;
      }
      this.pumpProfiles();
      this.pumpChat();
      this.pumpCatalog();
      this.pumpPeek();
      if (this.state.ready) this.pumpActivity(activity ?? this.commands.chatActivity());
      void this.terminal.pump().catch(() => this.close(1013, "Terminal delivery interrupted"));
    } catch {
      this.close(1013, "Metadata unavailable");
    }
  }

  close(code: number, reason: string) {
    if (this.closed) return;
    this.dispose();
    this.socket.close(code, reason);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.gone.abort();
    this.stopRequests?.();
    this.peek = undefined;
    this.clearChat();
    this.terminal.close();
    this.socket.data.peer = undefined;
    this.release();
  }

  private dispatch(frame: ClientMessage) {
    switch (frame.type) {
      case "dictation.prepare":
        if (this.welcomed && this.session) void this.speech?.prepare().then(() => {
          if (this.speech?.available && this.dictationAdvertised) this.send({ type: "dictation.available" });
        }).catch(() => {});
        return;
      case "hello": return this.hello(frame);
      case "ping": return this.required({ type: "pong" });
      case "state.ack": return this.state.ack(frame.streamId, frame.seq);
      case "state.snapshot.ack": return this.state.ackPart(frame.snapshotId, frame.part);
      case "command":
      case "command.status": return this.command(frame);
      case "chat.watch":
        if (!this.state.ready) return this.error("NOT_READY");
        this.clearChat();
        this.chat = frame;
        this.catalogOrder = ++nextCatalogWatch;
        this.pumpChat();
        this.checkCatalog(false);
        return;
      case "chat.commands.request":
        if (!this.state.ready || this.chat?.watchId !== frame.watchId) return this.error("NOT_READY");
        this.checkCatalog(frame.refresh === true);
        return;
      case "chat.unwatch":
        if (this.chat?.watchId === frame.watchId) this.clearChat();
        return;
      case "chat.history":
        return this.readChatPage(frame.watchId, frame.before);
      case "chat.approval.detail":
        return this.readApprovalPage(frame);
      case "chat.step.output":
        return this.readStepOutput(frame);
      case "chat.helpers": return this.readHelpers(frame);
      case "git.probe":
        if (!this.state.ready) return this.error("NOT_READY");
        return this.probeFolder(frame);
      case "worktree.changes":
      case "worktree.review":
        if (!this.state.ready) return this.error("NOT_READY");
        return this.readChanges(frame);
      case "worktree.push":
        if (!this.state.ready) return this.error("NOT_READY");
        if (!this.session) return this.error("FORBIDDEN");
        return this.worktreePush(frame, this.session);
      case "worktree.merge": {
        if (!this.state.ready) return this.error("NOT_READY");
        if (!this.session) return this.error("FORBIDDEN");
        if (this.changesWaiting >= CHANGES_PER_PEER) {
          this.required({ type: "worktree.merge.result", requestId: frame.requestId,
            result: { state: "refused", detail: "Wait for the current request to finish." } });
          return;
        }
        this.changesWaiting++;
        void this.commands.worktreeMerge(frame, this.session, this.gone.signal, () => this.authorized()).then((result) => {
          if (this.authorized() && this.state.ready) this.required({ type: "worktree.merge.result", requestId: frame.requestId, result });
        }).finally(() => { this.changesWaiting--; });
        return;
      }
      case "worktree.requests.refresh":
        if (!this.state.ready) return this.error("NOT_READY");
        if (!this.session) return this.error("FORBIDDEN");
        return this.commands.requests.refresh(frame.laneId, !frame.laneId);
      case "worktree.push.cancel":
        if (!this.state.ready) return this.error("NOT_READY");
        if (!this.session) return this.error("FORBIDDEN");
        return this.commands.cancelWorktreePush(this.session, frame.previewId);
      case "chat.peek.watch":
        if (!this.state.ready) return this.error("NOT_READY");
        this.commands.checkWorktreeFolderOf(frame.sessionId);
        this.peek = { watch: frame, read: this.commands.chatPeek(frame), generation: crypto.randomUUID(), revision: 0 };
        return this.pumpPeek();
      case "chat.peek.unwatch":
        if (!this.state.ready) return this.error("NOT_READY");
        if (this.peek?.watch.watchId === frame.watchId) this.peek = undefined;
        return;
      case "terminal.ack": return this.terminal.ack(frame.subscriptionId, frame.seq);
      case "terminal.detach": return this.terminal.detach(frame.subscriptionId);
      case "terminal.attach":
        if (!this.state.ready) return this.error("NOT_READY");
        if (!this.commands.canAccessTerminal(frame, this.session !== undefined)) return this.error("FORBIDDEN");
        void this.terminal.attach(frame).catch(() => this.error("UNAVAILABLE"));
        return;
    }
  }

  private hello({ version, cursor }: Extract<ClientMessage, { type: "hello" }>) {
    if (this.welcomed) return this.error("INVALID_MESSAGE");
    if (version !== PROTOCOL_VERSION) {
      this.error("UNSUPPORTED_VERSION");
      this.close(1002, "Unsupported protocol version");
      return;
    }
    const chatProfiles = this.commands.chatProfiles();
    const home = this.session ? projectHome() : undefined;
    if (!this.required({ type: "welcome", version: PROTOCOL_VERSION, serverLaunchId: this.socket.data.launchId,
      chatProfiles, ...(home && { projectHome: home }) })) return;
    this.profiles = JSON.stringify(chatProfiles);
    this.welcomed = true;
    this.state.start(cursor);
  }

  // The + menu's agents change after the welcome (a Codex check ends, Codex is installed or updated): the
  // browser is sent the new list, so it never keeps "Checking Codex…".
  private pumpProfiles() {
    const chatProfiles = this.commands.chatProfiles();
    const key = JSON.stringify(chatProfiles);
    if (key !== this.profiles && this.send({ type: "chat.profiles", chatProfiles })) this.profiles = key;
    const notices = this.commands.cliCompatibilityNotices(chatProfiles);
    const findings = JSON.stringify(notices);
    if (findings !== this.cliNotices && this.send({ type: "cli.compatibility", notices })) this.cliNotices = findings;
  }

  private command(frame: Extract<ClientMessage, { type: "command" | "command.status" }>) {
    if (!this.state.ready) return this.ack(frame, { status: "rejected", code: "NOT_READY" });
    if (frame.type === "command.status") {
      return this.ack(frame, this.commands.status(frame.commandId) ?? { status: "rejected", code: "COMMAND_NOT_FOUND" });
    }
    if (this.inFlight >= COMMANDS_PER_PEER) return this.ack(frame, { status: "rejected", code: "CAPACITY" });
    this.inFlight += 1;
    let sent = false;
    void this.commands.run(frame, {
      signedInPage: this.session !== undefined,
      canControl: (target, id) => this.state.ready && !this.closed && this.terminal.canControl(target, id),
      isActive: () => this.state.ready && this.authorized(),
      chatSent: () => { sent = true; },
    }).then((receipt) => {
      // Only the user writes through a browser; a lane's wake never comes this way.
      if ((sent || frame.op === "chat.queue") && receipt.status !== "rejected" && "agentId" in frame.args) {
        this.commands.laneCards?.userWrote(frame.args.agentId, !sent ? undefined : frame.op === "chat.queue_resume" ? "queue" : frame.commandId);
      }
      // A chat can become free for a lane's report with no store change: its last queued message is removed, or its
      // fresh context is cancelled.
      if (frame.op.startsWith("chat.") && receipt.status !== "rejected") this.commands.laneCards?.settle();
      this.ack(frame, receipt);
    }).finally(() => { this.inFlight -= 1; });
  }

  private pumpChat() {
    if (!this.chat || this.closed) return;
    if (this.page && this.send(this.page)) {
      this.rememberStepOutputs(this.page);
      this.page = undefined;
    }
    const view = this.commands.chatView(this.chat);
    if (!view) return;
    if (view.revision === this.lastChat?.revision && view.generation === this.lastChat.generation &&
        JSON.stringify(view.restart) === JSON.stringify(this.lastChat.restart)) return;
    if (this.send(view)) {
      this.lastChat = { revision: view.revision, generation: view.generation, restart: view.restart };
      this.rememberStepOutputs(view);
    }
  }

  private clearChat() {
    if (this.chat) {
      this.commands.unwatchChatCommands(this.chat);
      this.commands.unwatchChat(this.chat);
    }
    this.chat = undefined;
    this.lastChat = undefined;
    this.stepOutputs.clear();
    this.helperResults.clear();
    this.stepOutputRevision = undefined;
    this.page = undefined;
    this.catalog = undefined;
    this.catalogAccess = false;
    this.catalogCheck = undefined;
    this.catalogPages = [];
  }

  private checkCatalog(refresh: boolean) {
    const watch = this.chat;
    if (!watch) return;
    if (this.catalogCheck) {
      this.catalogCheck.refresh ||= refresh;
      return;
    }
    const check = this.catalogCheck = { refresh };
    void Promise.resolve(this.commands.verifyChatCommandTarget(watch)).catch(() => false).then((allowed) => {
      if (!this.authorized() || this.chat !== watch || this.catalogCheck !== check) return;
      this.catalogCheck = undefined;
      this.catalogAccess = allowed === true;
      if (check.refresh) this.catalog = undefined;
      if (allowed) this.commands.requestChatCommands(watch, this.catalogOrder, check.refresh);
      else this.commands.unwatchChatCommands(watch);
      this.pumpCatalog();
    });
    this.pumpCatalog();
  }

  private pumpCatalog() {
    if (!this.chat || !this.state.ready) return;
    if (this.catalogCheck && this.catalog) return;
    const catalog = this.catalogCheck ? LOADING_COMMANDS
      : this.catalogAccess ? this.commands.chatCommandCatalog(this.chat) ?? FAILED_COMMANDS : FAILED_COMMANDS;
    if (!this.catalogCheck && catalog.state === "loading") this.commands.requestChatCommands(this.chat, this.catalogOrder);
    if (this.catalog !== catalog) {
      this.catalog = catalog;
      this.catalogPages = commandPages(this.chat, ++this.catalogRevision, catalog);
    }
    while (this.catalogPages.length && this.send(this.catalogPages[0]!)) this.catalogPages.shift();
  }

  private pumpPeek() {
    const slot = this.peek;
    if (!slot || !this.state.ready) return;
    const { key, summary } = slot.read?.() ?? {
      key: "", summary: { state: "unavailable", reason: "TARGET_UNAVAILABLE" } as const,
    };
    if (slot.key !== key) {
      if (slot.key !== undefined) slot.generation = crypto.randomUUID();
      slot.key = key;
      slot.sent = undefined;
    }
    const signature = JSON.stringify(summary);
    if (signature === slot.sent) return;
    const { watchId, sessionId, agentId } = slot.watch;
    const header = { type: "chat.peek.view" as const, watchId, sessionId, agentId, generation: slot.generation, revision: slot.revision };
    const frame: ChatPeekView = { ...header, ...summary };
    const output = Buffer.byteLength(JSON.stringify(frame)) <= CHAT_PEEK_VIEW_BYTES ? frame
      : { ...header, state: "unavailable" as const, reason: "VIEW_LIMIT" as const };
    if (this.send(output)) {
      slot.sent = signature;
      slot.revision++;
    }
  }

  private pumpActivity(activity: ChatActivityFrame) {
    let signature = JSON.stringify(activity);
    if (activity.leadAsks && Buffer.byteLength(signature) > CONTROL_FRAME_BYTES) {
      activity = { ...activity, leadAsks: activity.leadAsks.map((ask) =>
        ask.agentId === this.chat?.agentId ? ask : { ...ask, pass: undefined }) };
      signature = JSON.stringify(activity);
    }
    if (signature !== this.sentActivity && this.send(activity)) {
      this.sentActivity = signature;
    }
  }

  private readChatPage(watchId: string, before: string) {
    if (!this.state.ready || this.chat?.watchId !== watchId) {
      return this.error("NOT_READY");
    }
    if (this.pagePending || this.page) return this.error("CAPACITY");
    const watch = this.chat;
    const { sessionId, agentId } = watch;
    this.pagePending = true;
    void Promise.resolve(this.commands.chatPage({ sessionId, agentId, watchId, before })).then((page) => {
      if (!this.authorized() || this.chat !== watch) return;
      if (page) {
        this.page = page;
        this.pumpChat();
      } else {
        this.error("UNAVAILABLE");
      }
    }).catch(() => {
      if (!this.closed && this.chat === watch) this.error("UNAVAILABLE");
    }).finally(() => { this.pagePending = false; });
  }

  // One git probe runs at a time per connection; a newer request replaces one still waiting (the dialog only
  // wants the answer for the folder it shows now).
  private probeFolder(frame: Extract<ClientMessage, { type: "git.probe" }>) {
    const running = this.probeNext !== undefined || this.probing;
    this.probeNext = frame;
    if (running) return;
    this.probing = true;
    void (async () => {
      while (this.probeNext) {
        const next = this.probeNext;
        this.probeNext = undefined;
        const result = await this.takeGitTurn(() =>
          this.commands.probeFolder(next.projectRoot, this.gone.signal, !!this.session, next.projectFolder))
          .catch(() => ({ state: "unavailable" as const }));
        if (this.closed || !this.authorized() || !this.state.ready) break;
        this.required({ type: "git.probe.result", probeId: next.probeId, ...result });
      }
    })().finally(() => { this.probing = false; this.probeNext = undefined; });
  }

  // The page waits for each answer before it asks again, so more than a few waiting is not our page.
  private readChanges(frame: Extract<ClientMessage, { type: "worktree.changes" | "worktree.review" }>) {
    if (this.changesWaiting >= CHANGES_PER_PEER) return this.error("CAPACITY");
    this.changesWaiting++;
    const { readId, worktreeId } = frame;
    const unavailable = { state: "unavailable" as const };
    void this.takeGitTurn(async (): Promise<ServerMessage> => {
      if (frame.type === "worktree.review") {
        const result = await this.commands.worktreeChanges(worktreeId, this.gone.signal, frame).catch(() => unavailable);
        return { type: "worktree.review.result", readId, ...result };
      }
      const result = await this.commands.worktreeChanges(worktreeId, this.gone.signal).catch(() => unavailable);
      return { type: "worktree.changes.result", readId, ...result };
    }).then((result) => {
      if (this.authorized() && this.state.ready) this.required(result);
    }, () => undefined).finally(() => {
      this.changesWaiting--;
    });
  }

  private takeGitTurn<T>(job: () => Promise<T>): Promise<T> {
    const turn = this.gitTurn.then(() => {
      this.gone.signal.throwIfAborted();
      return job();
    });
    this.gitTurn = turn.catch(() => undefined);
    return turn;
  }

  private worktreePush(frame: PushRequest, session: string) {
    if (this.changesWaiting >= CHANGES_PER_PEER) return this.error("CAPACITY");
    this.changesWaiting++;
    const send = (result: PushResponse) => {
      if (this.authorized() && this.state.ready) this.required({ type: "worktree.push.result", requestId: frame.requestId, result });
    };
    const run = () => this.commands.worktreePush(frame, session, this.gone.signal, () => send({ state: "waiting" }));
    void (frame.action === "preview" ? this.takeGitTurn(run) : run()).then(send, (error: unknown) => {
      send({ state: "refused", detail: error instanceof PushRefusal ? error.message.slice(0, 512) : "The lane could not be checked.",
        ...(error instanceof PushRefusal && error.hidden ? { hidden: true } : {}) });
    }).finally(() => { this.changesWaiting--; });
  }

  private readApprovalPage(frame: Extract<ClientMessage, { type: "chat.approval.detail" }>) {
    if (!this.state.ready || this.chat?.watchId !== frame.watchId) return this.error("NOT_READY");
    if (this.approvalPagePending) return this.error("CAPACITY");
    const watch = this.chat;
    const { sessionId, agentId } = watch;
    this.approvalPagePending = true;
    void Promise.resolve(this.commands.chatApprovalDetail({ ...frame, sessionId, agentId })).then((page) => {
      if (!this.authorized() || !this.state.ready || this.chat !== watch) return;
      if (page) this.required(page);
      else this.error("UNAVAILABLE");
    }).catch(() => {
      if (this.authorized() && this.chat === watch) this.error("UNAVAILABLE");
    }).finally(() => { this.approvalPagePending = false; });
  }

  private rememberStepOutputs(frame: ChatView | ChatPage) {
    if (!this.session) return;
    if (this.stepOutputRevision !== frame.history?.revision) {
      this.stepOutputs.clear();
      this.helperResults.clear();
      this.stepOutputRevision = frame.history?.revision;
    }
    for (const { id, role, tool, helper } of frame.entries) {
      if (helper) this.helperResults.add(id);
      if (this.helperResults.size > 512) this.helperResults.delete(this.helperResults.values().next().value!);
      if (role !== "tool" || !tool || (!tool.omittedLines && !tool.partial)) continue;
      this.stepOutputs.set(id, tool);
      if (this.stepOutputs.size > 512) this.stepOutputs.delete(this.stepOutputs.keys().next().value!);
    }
  }

  private async readHelpers({ watchId, requestId, id, version, stop }: Extract<ClientMessage, { type: "chat.helpers" }>) {
    if (!this.session) return this.error("FORBIDDEN");
    const watch = this.chat;
    if (!this.state.ready || watch?.watchId !== watchId) return this.error("NOT_READY");
    const base = { type: "chat.helpers.result" as const, watchId, requestId, agentId: watch.agentId, sessionId: watch.sessionId };
    const unavailable = { ...base, rows: [], stopFailed: stop };
    if (this.helperReadPending && !stop) return this.required(unavailable);
    if (!stop) this.helperReadPending = true;
    try {
      const data = await this.commands.chatHelpers(base, id, version, stop, !!id && this.helperResults.has(id));
      if (this.authorized() && this.chat === watch) this.required(data ? { ...base, ...data } : unavailable);
    } catch {
      if (this.authorized() && this.chat === watch) this.required(unavailable);
    } finally { if (!stop) this.helperReadPending = false; }
  }

  private readStepOutput(frame: Extract<ClientMessage, { type: "chat.step.output" }>) {
    if (!this.session) return this.error("FORBIDDEN");
    const watch = this.chat;
    if (!this.state.ready || watch?.watchId !== frame.watchId) return this.error("NOT_READY");
    const { sessionId, agentId } = watch;
    const unavailable = { ...frame, type: "chat.step.output.page" as const, sessionId, agentId, state: "unavailable" as const };
    const tool = this.stepOutputs.get(frame.entryId);
    if (!tool || this.stepOutputPending) return this.required(unavailable);
    const revision = this.stepOutputRevision;
    this.stepOutputPending = true;
    void Promise.resolve(this.commands.chatStepOutput({ ...frame, sessionId, agentId }, tool)).then((page) => {
      if (this.authorized() && this.state.ready && this.chat === watch && this.stepOutputRevision === revision) {
        this.required(page ?? unavailable);
      }
    }).catch(() => {
      if (this.authorized() && this.chat === watch && this.stepOutputRevision === revision) this.required(unavailable);
    }).finally(() => { this.stepOutputPending = false; });
  }

  private ack({ requestId, commandId }: { requestId: string; commandId: string }, receipt: Receipt) {
    this.required({ type: "command.ack", requestId, commandId, ...receipt });
  }

  private error(code: ErrorCode) {
    this.required({ type: "error", code });
  }

  private required(frame: ServerMessage) {
    if (this.send(frame)) return true;
    this.close(1013, "Control delivery stalled");
    return false;
  }

  private send(frame: ServerMessage): number {
    const body = JSON.stringify(frame);
    const bytes = Buffer.byteLength(body);
    if (bytes > CONTROL_FRAME_BYTES) return 0;
    return this.write(body, bytes, TRANSPORT_BYTES);
  }

  private write(body: string | Uint8Array, bytes: number, limit: number) {
    if (!this.authorized() || this.socket.getBufferedAmount() + bytes > limit) return 0;
    return this.socket.send(body) === 0 ? 0 : bytes;
  }

  private authorized() {
    if (this.closed) return false;
    if (this.isAuthorized()) return true;
    this.close(1008, "Browser session expired or revoked");
    return false;
  }
}

function decode(body: string | Buffer): Record<string, unknown> | undefined {
  if (typeof body !== "string" || Buffer.byteLength(body) > CONTROL_FRAME_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(body);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Only a stable wire error leaves the boundary.
  }
}
