import { spawn } from "node:child_process";
import { detachedGroupStopper } from "../../process-group.ts";

const LINE_LIMIT = 16 * 1024 * 1024;
const START_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_MS = 500;
const INITIALIZE_ID = 1;
export const ACP_PENDING_LIMIT = 32;

type RpcId = string | number;
type StartOptions = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  startTimeoutMs?: number;
  // Synchronous. If this throws, the client can no longer trust its view of the session.
  onNotification?(method: string, params: unknown): void;
  // Return undefined for an unknown method. A handled request with no payload returns null.
  onRequest?(method: string, params: unknown, id: RpcId): unknown;
};
type Pending = PromiseWithResolvers<unknown> & { timer?: ReturnType<typeof setTimeout> };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function encode(frame: object) {
  const envelope = { jsonrpc: "2.0", ...frame };
  const json = JSON.stringify(envelope, function (key, value) {
    if (this === envelope && key === "result" && ["undefined", "function", "symbol"].includes(typeof value)) {
      throw new AcpError("Cannot encode ACP result");
    }
    return value;
  });
  const line = Buffer.from(json + "\n");
  if (line.length > LINE_LIMIT + 1) throw new AcpError("ACP write limit exceeded");
  return line;
}

export class AcpError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

export class AcpConnection {
  private readonly child;
  private readonly stop;
  private readonly reaped = Promise.withResolvers<void>();
  private readonly shutdown = new AbortController();
  readonly closed = this.shutdown.signal;
  private readonly pending = new Map<number, Pending>();
  private readonly incoming = new Set<RpcId>();
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private partial?: Buffer;
  private bytes = 0;
  private writing = 0;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private nextId = INITIALIZE_ID;
  private initialized = false;

  private constructor(private readonly options: StartOptions) {
    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd, env: { ...options.env }, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.stop = detachedGroupStopper(this.child.pid, () => {});
    const lost = () => this.end(new AcpError(this.closeTimer ? "ACP connection closed" : "ACP process ended"));
    this.child.once("close", () => this.reaped.resolve());
    this.child.once("exit", lost);
    this.child.once("error", lost);
    this.child.stdin.on("error", lost);
    this.child.stdout.on("error", lost);
    this.child.stderr.on("error", lost);
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    this.child.stderr.resume();
  }

  static async start(options: StartOptions) {
    const connection = new AcpConnection(options);
    try {
      const initialization = await connection.request<Record<string, unknown>>("initialize", { protocolVersion: 1, clientCapabilities: {} },
        options.startTimeoutMs ?? START_TIMEOUT_MS);
      if (connection.closed.aborted) throw connection.closed.reason;
      return { connection, initialization };
    } catch (error) {
      connection.end(error);
      await connection.reaped.promise;
      throw error;
    }
  }

  get pid() { return this.child.pid; }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed.aborted) return Promise.reject(this.closed.reason);
    if (this.closeTimer) return Promise.reject(new AcpError("ACP connection is closing"));
    if (this.pending.size >= ACP_PENDING_LIMIT) return Promise.reject(new AcpError("Too many ACP requests"));
    const id = this.nextId++;
    const entry: Pending = Promise.withResolvers<unknown>();
    if (method !== "session/prompt" && timeoutMs !== undefined) {
      entry.timer = setTimeout(() => {
        this.pending.delete(id);
        entry.reject(new AcpError(`ACP ${method} timed out`));
      }, timeoutMs);
    }
    this.pending.set(id, entry);
    this.write({ id, method, params });
    return entry.promise as Promise<T>;
  }

  notify(method: string, params?: unknown) { this.write({ method, params }); }

  close() {
    if (!this.closed.aborted && !this.closeTimer) {
      this.closeTimer = setTimeout(() => this.end(new AcpError("ACP connection closed")), CLOSE_GRACE_MS);
      this.child.stdin.end();
    }
    return this.reaped.promise;
  }

  private write(frame: object, fallback?: object) {
    if (this.closed.aborted || this.closeTimer) return;
    let line: Buffer;
    try {
      line = encode(frame);
    } catch (error) {
      if (!fallback) return this.end(error instanceof AcpError ? error : new AcpError("Cannot write ACP message"));
      line = encode(fallback);
    }
    // Bun's writableLength does not include these pending pipe writes.
    if (this.writing + line.length > LINE_LIMIT + 1) return this.end(new AcpError("ACP write limit exceeded"));
    this.writing += line.length;
    try {
      this.child.stdin.write(line, (error) => {
        this.writing -= line.length;
        if (error) this.end(new AcpError("Cannot write ACP message"));
      });
    } catch {
      this.end(new AcpError("Cannot write ACP message"));
    }
  }

  private read(chunk: Buffer) {
    for (let start = 0; start < chunk.length && !this.closed.aborted;) {
      const newline = chunk.indexOf(10, start);
      let line = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      const length = this.bytes + line.length;
      if (length > LINE_LIMIT) return this.end(new AcpError("ACP line too large"));
      if (this.partial || newline < 0) {
        if (!this.partial || this.partial.length < length) {
          const capacity = Math.min(LINE_LIMIT, Math.max(1024, length, (this.partial?.length ?? 0) * 2));
          const grown = Buffer.allocUnsafe(capacity);
          this.partial?.copy(grown, 0, 0, this.bytes);
          this.partial = grown;
        }
        line.copy(this.partial, this.bytes);
        line = this.partial.subarray(0, length);
        this.bytes = length;
      }
      if (newline < 0) return;
      this.partial = undefined;
      this.bytes = 0;
      try {
        const text = this.decoder.decode(line);
        if (text.trim()) this.receive(JSON.parse(text));
      } catch {
        return this.end(new AcpError("Invalid ACP message"));
      }
      start = newline + 1;
    }
  }

  private receive(frame: unknown) {
    if (!record(frame) || frame.jsonrpc !== "2.0") throw new AcpError("Invalid ACP envelope");
    const { id, method, params, result, error } = frame;
    const validId = typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id));
    if ("method" in frame) {
      if (!this.initialized || typeof method !== "string" || !method || ("id" in frame && !validId) || "result" in frame || "error" in frame ||
          (params !== undefined && !record(params) && !Array.isArray(params))) throw new AcpError("Invalid ACP call");
      if (!validId) {
        try { this.options.onNotification?.(method, params); }
        catch { this.end(new AcpError("ACP notification handler failed")); }
      } else if (this.closeTimer) return;
      else if (this.incoming.has(id)) throw new AcpError("Duplicate ACP request ID");
      else if (this.incoming.size >= ACP_PENDING_LIMIT) this.end(new AcpError("Too many ACP requests from the agent"));
      else void this.answer(id, method, params);
      return;
    }
    const errorCode = record(error) && typeof error.code === "number" && Number.isInteger(error.code) && typeof error.message === "string"
      ? error.code : undefined;
    if (id === null && errorCode !== undefined && !("result" in frame)) {
      return this.end(new AcpError("ACP agent reported an uncorrelated error", errorCode));
    }
    if (!validId || ("result" in frame) === ("error" in frame) || ("error" in frame && errorCode === undefined)) {
      throw new AcpError("Invalid ACP response");
    }
    if (typeof id !== "number") return;
    const waiting = this.pending.get(id);
    if (!waiting) return; // A timed-out request may still get an answer.
    if (id === INITIALIZE_ID && !error) {
      if (!record(result) || result.protocolVersion !== 1) return this.end(new AcpError("Unsupported ACP protocol version"));
      this.initialized = true;
    }
    this.pending.delete(id);
    clearTimeout(waiting.timer);
    if (errorCode !== undefined) waiting.reject(new AcpError("ACP request failed", errorCode));
    else waiting.resolve(result);
  }

  private async answer(id: RpcId, method: string, params: unknown) {
    this.incoming.add(id);
    const failed = { id, error: { code: -32603, message: "Request failed" } };
    try {
      const result = await this.options.onRequest?.(method, params, id);
      const response = result === undefined ? { id, error: { code: -32601, message: "Method not found" } } : { id, result };
      this.write(response, failed);
    } catch {
      this.write(failed);
    } finally {
      this.incoming.delete(id);
    }
  }

  private end(reason: unknown) {
    if (this.closed.aborted) return;
    clearTimeout(this.closeTimer);
    this.shutdown.abort(reason);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    this.pending.clear();
    this.incoming.clear();
    this.partial = undefined;
    this.stop();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
}
