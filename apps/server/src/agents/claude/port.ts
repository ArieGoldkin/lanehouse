import type { GetSessionMessagesOptions, Options, Query, SDKUserMessage, SessionMessage, SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import type { SavedStepOutput } from "../chat-core.ts";
import type { DisplayMessage } from "./compact-history.ts";

export type AuthStatus = {
  state: "signed_in" | "signed_out" | "unavailable"; label: string; hint?: string;
  // An opaque id of the signed-in account (never shown): store-wide windows are kept per account.
  account?: string;
};
export type HistoryRange = Pick<GetSessionMessagesOptions, "offset" | "limit">;

export type QueryClose = void | "forced";
export type QueryHandle = AsyncIterable<unknown> & {
  close(): QueryClose | Promise<QueryClose>;
  initializationResult?: Query["initializationResult"];
  supportedModels?: Query["supportedModels"];
  setModel: Query["setModel"];
  setPermissionMode: Query["setPermissionMode"];
  getSettings?(): Promise<unknown>;
  stopTask?: Query["stopTask"];
  taskOutput?(id: string): Promise<{ output: string; truncated: boolean }>;
  applyFlagSettings: Query["applyFlagSettings"];
  accountInfo(): Promise<{ subscriptionType?: string }>;
  getContextUsage(options: Parameters<Query["getContextUsage"]>[0]):
    Promise<Pick<Awaited<ReturnType<Query["getContextUsage"]>>, "totalTokens" | "maxTokens" | "autoCompactThreshold">
      & Partial<Pick<Awaited<ReturnType<Query["getContextUsage"]>>, "isAutoCompactEnabled" | "model">>>;
} & Pick<Query, "interrupt">;

export interface ClaudePort {
  available(): boolean;
  query(input: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: Options;
    userCommandDiscovery?: true;
    owner: { agentId: string; generation: string };
    exited(): void;
  }): QueryHandle;
  auth(cwd: string): Promise<AuthStatus>;
  // Folder where Claude Code writes plan files (default ~/.claude/plans). Read only, for plan review.
  plansDir?(): string | undefined;
  // Whether an explicit Claude Code setting (user, project or local) chooses the compaction window for
  // this model in cwd.
  settingsSetCompactWindow(cwd: string, model: string | undefined): boolean;
  history: {
    info(id: string, dir: string): Promise<SDKSessionInfo | undefined>;
    messages(id: string, dir: string, range?: HistoryRange): Promise<SessionMessage[]>;
    subagentMessages?(id: string, agent: string, dir: string): Promise<SessionMessage[]>;
    compacted?(id: string, dir: string): Promise<DisplayMessage[] | undefined>;
    spilledStep?(identity: { sessionId: string; cwd: string; messageId: string; toolUseId: string }): Promise<SavedStepOutput | undefined>;
  };
}

export interface ChatClock {
  now(): number;
  monotonicNow(): number;
  after(ms: number, callback: () => void): () => void;
}

export const chatClock: ChatClock = {
  now: Date.now,
  monotonicNow: () => performance.now(),
  after(ms, callback) {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};
