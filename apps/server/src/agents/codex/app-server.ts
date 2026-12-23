import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { detachedGroupStopper } from "../../process-group.ts";

// One `codex app-server` per Codex chat, over stdio: newline-delimited JSON-RPC. One process per chat
// because a thread has a single writer, released only when its process exits, and so a chat's identity
// is its process's, as for a Claude chat. The process runs in its own process group: Codex starts shell commands and
// MCP servers of its own, and stopping the chat stops them too.

// A line longer than this is not a protocol message we can use; the process is stopped rather than buffered.
const LINE_LIMIT = 16 * 1024 * 1024;
// Closing stdin ends the app server in about 1.6 s; after this the process group is killed.
const CLOSE_GRACE_MS = 5_000;

export type AppServerOptions = {
  command: string;
  args?: readonly string[];
  cwd: string;
  env: Record<string, string>;
  // A notification from the app server (no id).
  onNotification(method: string, params: unknown): void;
  // A request from the app server (approvals, questions, tool calls). Its result is sent back; a throw sends an error.
  onRequest(method: string, params: unknown, id: number | string): Promise<unknown>;
  // The process ended, for any reason, including close().
  onExit(code: number | null): void;
};

export class AppServerError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

type Waiting = { resolve(value: unknown): void; reject(error: Error): void; cancel?: () => void };

export class AppServer {
  readonly pid: number | undefined;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly stop: ReturnType<typeof detachedGroupStopper>;
  private readonly waiting = new Map<number, Waiting>();
  private readonly exit = Promise.withResolvers<number | null>();
  private nextId = 1;
  private buffer = "";
  private ended = false;

  constructor(private readonly options: AppServerOptions) {
    this.child = spawn(options.command, [...(options.args ?? ["app-server"])], {
      cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid;
    this.stop = detachedGroupStopper(this.child.pid, () => {});
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.read(chunk));
    // Diagnostics can hold paths and prompt text: they are drained, never shown or logged.
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {});
    this.child.on("error", () => this.ended || this.end(null));
    this.child.on("exit", (code) => this.end(code));
  }

  get running() {
    return !this.ended;
  }

  // Resolves with the result, or rejects with the app server's error, on exit, or after `timeoutMs`.
  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.ended) return Promise.reject(new AppServerError("The app server has exited"));
    const id = this.nextId++;
    const result = Promise.withResolvers<unknown>();
    const waiting: Waiting = { resolve: result.resolve, reject: result.reject };
    if (timeoutMs !== undefined) {
      const timer = setTimeout(() => {
        if (this.waiting.delete(id)) result.reject(new AppServerError(`${method} timed out`));
      }, timeoutMs);
      waiting.cancel = () => clearTimeout(timer);
    }
    this.waiting.set(id, waiting);
    this.write({ id, method, params });
    return result.promise as Promise<T>;
  }

  notify(method: string, params?: unknown) {
    if (!this.ended) this.write({ method, ...(params !== undefined && { params }) });
  }

  // Ends the process: stdin closes first, so the app server saves and exits; its group is killed after the grace.
  async close() {
    if (!this.ended) {
      this.child.stdin.end();
      const timer = setTimeout(() => this.stop(), CLOSE_GRACE_MS);
      await this.exit.promise;
      clearTimeout(timer);
    }
    // Children it started that outlived it go with its group.
    this.stop();
    return this.exit.promise;
  }

  exited() {
    return this.exit.promise;
  }

  private write(message: object) {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private read(chunk: string) {
    this.buffer += chunk;
    for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 1);
      if (line.trim()) this.message(line);
    }
    if (this.buffer.length > LINE_LIMIT) {
      this.buffer = "";
      this.stop();
    }
  }

  private message(line: string) {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const { id, method } = message;
    if (typeof method === "string" && (typeof id === "number" || typeof id === "string")) {
      void this.answer(id, method, message.params);
    } else if (typeof method === "string") {
      this.options.onNotification(method, message.params);
    } else if (typeof id === "number") {
      const waiting = this.waiting.get(id);
      if (!waiting) return;
      this.waiting.delete(id);
      waiting.cancel?.();
      const error = message.error as { message?: unknown; code?: unknown } | undefined;
      if (error) {
        waiting.reject(new AppServerError(typeof error.message === "string" ? error.message : "App server error",
          typeof error.code === "number" ? error.code : undefined));
      } else waiting.resolve(message.result);
    }
  }

  private async answer(id: number | string, method: string, params: unknown) {
    try {
      const result = await this.options.onRequest(method, params, id);
      if (!this.ended) this.write({ id, result });
    } catch (error) {
      if (!this.ended) this.write({ id, error: { code: -32603, message: error instanceof Error ? error.message : "Declined" } });
    }
  }

  private end(code: number | null) {
    if (this.ended) return;
    this.ended = true;
    for (const waiting of this.waiting.values()) {
      waiting.cancel?.();
      waiting.reject(new AppServerError("The app server has exited"));
    }
    this.waiting.clear();
    this.exit.resolve(code);
    this.options.onExit(code);
  }
}
