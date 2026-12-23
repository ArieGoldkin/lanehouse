import type { Options, PermissionMode, Query, SDKSessionInfo, SDKUserMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AuthStatus, ChatClock, ClaudePort, HistoryRange } from "../src/agents/claude/port.ts";
import { settingsSetCompactWindow } from "../src/agents/claude/compact-settings.ts";
import { excludedCommandsRefusal } from "../src/agents/claude/isolation.ts";

export class FakeClock implements ChatClock {
  private timers = new Map<() => void, number>();
  constructor(private time = Date.now()) {}
  now = () => this.time;
  monotonicNow = this.now;
  after(ms: number, callback: () => void) {
    this.timers.set(callback, this.time + ms);
    return () => { this.timers.delete(callback); };
  }
  advanceWithoutTimers(ms: number) {
    this.time += ms;
  }
  advance(ms: number) {
    this.advanceWithoutTimers(ms);
    for (const [callback, deadline] of this.timers) {
      if (deadline > this.time) continue;
      this.timers.delete(callback);
      callback();
    }
  }
}

export class FakeQuery {
  private readonly queue = new AsyncQueue();
  private readonly inputs: AsyncIterator<SDKUserMessage>;
  private readonly id: string;
  closed = false;
  closeError?: Error;
  interrupts = 0;
  interruptResponse = Promise.resolve(undefined);
  initializationResult?: Query["initializationResult"];
  getSettings: NonNullable<import("../src/agents/claude/port.ts").QueryHandle["getSettings"]> = async () => ({ effective: {}, sources: [] });
  readonly modelChanges: (string | undefined)[] = [];
  readonly modeChanges: PermissionMode[] = [];
  setModel = async (model?: string) => { this.modelChanges.push(model); };
  setPermissionMode: Query["setPermissionMode"] = async (mode) => {
    this.modeChanges.push(mode);
    return { mode };
  };
  readonly flagChanges: Parameters<Query["applyFlagSettings"]>[0][] = [];
  applyFlagSettings: Query["applyFlagSettings"] = async (settings) => { this.flagChanges.push(settings); };
  readonly contextRequests: unknown[] = [];
  getContextUsage = async (options?: { detail?: "summary" | "full" }):
    Promise<{ totalTokens: number; maxTokens: number; autoCompactThreshold?: number; isAutoCompactEnabled?: boolean }> => {
    this.contextRequests.push(options);
    return { totalTokens: 123, maxTokens: 10_000 };
  };

  constructor(prompt: AsyncIterable<SDKUserMessage>, readonly options: Options, private readonly exited: () => void) {
    this.inputs = prompt[Symbol.asyncIterator]();
    this.id = options.sessionId ?? options.resume ?? "";
  }

  [Symbol.asyncIterator]() { return this.queue.iterate(); }
  accountInfo = async () => ({ subscriptionType: "Test plan" });
  interrupt() {
    this.interrupts++;
    return this.interruptResponse;
  }
  close() {
    if (this.closeError) throw this.closeError;
    this.closed = true;
    this.queue.push(null);
  }
  async nextPrompt() { return (await this.inputs.next()).value as SDKUserMessage | undefined; }
  emit(frame: Record<string, unknown>) { this.queue.push({ session_id: this.id, ...frame }); }
  init() { this.emit({ type: "system", subtype: "init", cwd: this.options.cwd }); }
  echo(prompt: SDKUserMessage) { this.emit({ ...prompt, isReplay: true }); }
  partial(event: Record<string, unknown>) { this.emit({ type: "stream_event", parent_tool_use_id: null, event }); }
  final(id: string, ...blocks: unknown[]) {
    this.emit({ type: "assistant", parent_tool_use_id: null, message: { id, content: blocks } });
  }
  ask(questions: unknown[]) {
    const toolUseID = `toolu_${crypto.randomUUID()}`;
    const input = { questions };
    this.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: "AskUserQuestion", input });
    return this.options.canUseTool!("AskUserQuestion", input, {
      signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
    } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  }
  result(error = false) { this.emit({ type: "result", subtype: error ? "error_during_execution" : "success", is_error: error }); }
  error() { this.queue.push(new Error("Fake stream lost")); }
  exit() { this.closed = true; this.exited(); this.queue.push(null); }
}

class AsyncQueue {
  private frames: unknown[] = [];
  private wake?: () => void;

  push(frame: unknown) {
    this.frames.push(frame);
    this.wake?.();
  }
  async *iterate() {
    while (true) {
      if (!this.frames.length) await new Promise<void>((resolve) => { this.wake = resolve; });
      const frame = this.frames.shift();
      if (frame === null) return;
      if (frame instanceof Error) throw frame;
      yield frame;
    }
  }
}

export class FakeClaude implements ClaudePort {
  sdkAvailable = true;
  available = () => this.sdkAvailable;
  readonly queries: FakeQuery[] = [];
  readonly probes: FakeQuery[] = [];
  private readonly probeWaiters = new Map<number, PromiseWithResolvers<FakeQuery>>();
  private readonly queryWaiters = new Map<number, PromiseWithResolvers<FakeQuery>>();
  probe(index: number) {
    return this.waitForQuery(this.probes, this.probeWaiters, index);
  }
  liveQuery(index: number) {
    return this.waitForQuery(this.queries, this.queryWaiters, index);
  }
  private waitForQuery(queries: FakeQuery[], waiters: Map<number, PromiseWithResolvers<FakeQuery>>, index: number) {
    const query = queries[index];
    if (query) return Promise.resolve(query);
    let waiter = waiters.get(index);
    if (!waiter) {
      waiter = Promise.withResolvers<FakeQuery>();
      waiters.set(index, waiter);
    }
    return waiter.promise;
  }
  onProbe?: (query: FakeQuery) => void;
  onQuery?: (query: FakeQuery) => void;
  readonly sessions = new Map<string, { info: SDKSessionInfo; messages: SessionMessage[] }>();
  readonly reads: { id: string; dir: string; options?: HistoryRange }[] = [];
  // Never the real home: tests that need a user settings file set a temp HOME here.
  claudeEnvironment: NodeJS.ProcessEnv = { HOME: "/nonexistent/lanehouse-fake-home" };
  settingsSetCompactWindow = (cwd: string, model: string | undefined) =>
    settingsSetCompactWindow(this.claudeEnvironment, cwd, model);
  // As the installed port refuses it, from the same fake HOME.
  startRefusal = (cwd: string) => excludedCommandsRefusal(this.claudeEnvironment, cwd, "/nonexistent/lanehouse-fake-managed");
  // The project root each live query was given (isolation: a lane's git write grant).
  readonly projectRoots: (string | undefined)[] = [];
  terminalResume = (id: string) => ({ argv: ["/fake/claude", "--resume", id], env: { PATH: "/fake" } });
  plansDirectory?: string;
  plansDir = () => this.plansDirectory;
  signIn: AuthStatus = { state: "signed_in", label: "Signed in" };
  auth = async () => this.signIn;
  query({ prompt, options, exited, projectRoot }: Parameters<ClaudePort["query"]>[0]) {
    const fake = new FakeQuery(prompt, options, exited);
    const probe = options.persistSession === false;
    if (!probe) this.projectRoots.push(projectRoot);
    const queries = probe ? this.probes : this.queries;
    const waiters = probe ? this.probeWaiters : this.queryWaiters;
    const index = queries.length;
    queries.push(fake);
    waiters.get(index)?.resolve(fake);
    waiters.delete(index);
    if (probe) this.onProbe?.(fake);
    else this.onQuery?.(fake);
    return fake;
  }
  readonly history = {
    info: async (id: string, _dir: string) => this.sessions.get(id)?.info,
    messages: async (id: string, dir: string, options?: HistoryRange) => {
      this.reads.push(options ? { id, dir, options } : { id, dir });
      const messages = this.sessions.get(id)?.messages ?? [];
      const start = options?.offset ?? 0;
      return messages.slice(start, options?.limit === undefined ? undefined : start + options.limit);
    },
  };
  save(id: string, cwd: string, messages: SessionMessage[], fileSize = 1024) {
    this.sessions.set(id, { info: { sessionId: id, cwd, summary: "", lastModified: 0, fileSize }, messages });
  }
}
