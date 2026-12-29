import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { BUN_RUNTIME_ARGS } from "../../bun-runtime.ts";
import {
  CONTROL_WINDOW, FrameReader, HEARTBEAT_MS, HOLDER_VERSION, MAX_IN_FLIGHT, MAX_INVENTORY_ROWS, MAX_PTY_BYTES,
  RPC_TIMEOUT_MS, encodeFrame, readHolderFrame, readReply,
  type Args, type ErrorCode, type InventoryBaseline, type Operation, type Replies,
  type StreamFrame, type TerminalDescriptor, type VersionOffer,
} from "../../contracts/src/holder.ts";
import {
  HolderLaunchError, holderSocketLocation, isMissing, prepareHolderState, readHolderLaunch,
  requireHolderSocketDirectory, type HolderLaunch,
} from "./state.ts";
import { tryAcquireHolderLock } from "./lock.ts";

export { HolderLaunchError, readHolderLaunch } from "./state.ts";
export type Inventory = InventoryBaseline & { terminals: TerminalDescriptor[] };
export class HolderRpcError extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
    this.name = "HolderRpcError";
  }
}

export class HolderAdmissionTimeout extends Error {
  constructor() { super("Holder is busy"); }
}

/** Time for startup, admission deadlines and the heartbeat. */
export interface HolderClock {
  monotonicNow(): number;
  /** Runs `fire` once after `ms`; returns a cancel function. */
  schedule(ms: number, fire: () => void): () => void;
  /** Runs `fire` every `ms` without keeping the process alive; returns a cancel function. */
  every(ms: number, fire: () => void): () => void;
}

const systemClock: HolderClock = {
  monotonicNow: () => performance.now(),
  schedule(ms, fire) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
  every(ms, fire) {
    const timer = setInterval(fire, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
};

export class HolderDisconnected extends Error {
  constructor(readonly outcomeUnknown: boolean, readonly socketUnavailable = false) {
    super(outcomeUnknown ? "Holder unavailable; request outcome unknown" : "Holder unavailable");
    this.name = "HolderDisconnected";
  }
}

export function holderEndpointMissing(error: unknown): boolean {
  return isMissing(error) || (error instanceof HolderDisconnected && error.socketUnavailable);
}

type Pending = {
  op: Operation;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  cancelTimeout: () => void;
};

type Waiter = {
  op: Operation;
  /** Absent for a detach: it waits until it is sent or the connection closes. */
  deadline?: number;
  admit(): void;
  fail(error: Error): void;
  cancel?: () => void;
};

const MUTATIONS = new Set<Operation>(["spawn", "claim", "input", "resize", "signal", "stop", "redraw", "drain"]);
// Housekeeping keeps views and the inventory consistent; it is admitted before ordinary calls that wait.
const HOUSEKEEPING = new Set<Operation>(["ping", "inventory", "ack", "detach", "claim"]);
// Slots for everything but the heartbeat; the last slot is the heartbeat's own.
const ORDINARY_LIMIT = MAX_IN_FLIGHT - 1;
const ACK_LIMIT = MAX_IN_FLIGHT - 4;
const VERSION_OFFER = { major: HOLDER_VERSION.major, minMinor: HOLDER_VERSION.minor, maxMinor: HOLDER_VERSION.minor };

export class HolderClient {
  readonly epoch: string;
  readonly pid: number;
  readonly closed: Promise<void>;
  private readonly listeners = new Set<(frame: StreamFrame) => void>();
  private readonly pending = new Map<number, Pending>();
  private readonly closeNotification = Promise.withResolvers<void>();
  private nextReqId = 0;
  private stopHeartbeat?: () => void;
  private heartbeatRunning = false;
  private inventoryRunning = false;
  private pingsPending = 0;
  private readonly housekeeping: Waiter[] = [];
  private readonly ordinary: Waiter[] = [];
  private disconnected = false;

  private constructor(
    private readonly socket: Socket,
    private readonly launch: HolderLaunch,
    private readonly clock: HolderClock,
  ) {
    this.epoch = launch.epoch;
    this.pid = launch.pid;
    this.closed = this.closeNotification.promise;
    const reader = new FrameReader((value) => this.receive(value));
    socket.on("data", (bytes) => {
      try { reader.push(typeof bytes === "string" ? Buffer.from(bytes) : bytes); } catch { this.close(); }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => this.close(error.code === "ECONNREFUSED" || error.code === "ENOENT"));
    socket.on("close", () => this.close());
  }

  static async connect(
    directory: string, versions: VersionOffer = VERSION_OFFER, timeoutMs = RPC_TIMEOUT_MS,
    clock: HolderClock = systemClock,
  ): Promise<HolderClient> {
    const launch = readHolderLaunch(directory);
    const socket = createConnection(launch.socketPath);
    const client = new HolderClient(socket, launch, clock);
    try {
      const hello = await client.request("hello", { versions }, timeoutMs);
      if (hello.epoch !== launch.epoch || hello.pid !== launch.pid ||
          hello.version.major !== versions.major || hello.version.minor < versions.minMinor ||
          hello.version.minor > versions.maxMinor) throw new HolderDisconnected(false);
      client.stopHeartbeat = clock.every(HEARTBEAT_MS, () => client.pulse());
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  get connected(): boolean { return !this.disconnected; }

  onFrame(listener: (frame: StreamFrame) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  rpc<K extends Exclude<Operation, "hello" | "inventory">>(op: K, args: Args<K>): Promise<Replies[K]> {
    return this.request(op, args);
  }

  input(subscriptionId: number, bytes: Uint8Array): Promise<Replies["input"]> {
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_PTY_BYTES) {
      return Promise.reject(new HolderRpcError("INVALID_REQUEST"));
    }
    return this.rpc("input", { subscriptionId, data: Buffer.from(bytes).toString("base64"), bytes: bytes.byteLength });
  }

  async inventory(watch = false, onDispatch?: () => void): Promise<Inventory> {
    const terminals: TerminalDescriptor[] = [];
    const ready = Promise.withResolvers<number | null>();
    let cleanup: (() => void) | undefined;
    try {
      const header = await this.request("inventory", { watch }, RPC_TIMEOUT_MS, () => {
        onDispatch?.();
        this.inventoryRunning = true;
        const unsubscribe = this.onFrame((frame) => {
          if (frame.type === "inventory-item") {
            if (terminals.length >= MAX_INVENTORY_ROWS || frame.descriptor.epoch !== this.epoch) this.close();
            else terminals.push(frame.descriptor);
          }
          if (frame.type === "inventory-ready") ready.resolve(frame.seq);
          if (frame.type === "inventory-resync") ready.resolve(null);
        });
        const timer = setTimeout(() => this.close(), RPC_TIMEOUT_MS);
        cleanup = () => {
          this.inventoryRunning = false;
          unsubscribe();
          clearTimeout(timer);
          this.admit();
        };
      });
      const seq = await Promise.race([ready.promise, this.closed.then(() => null)]);
      if (seq !== header.seq || header.epoch !== this.epoch) throw new HolderDisconnected(false);
      return { ...header, terminals };
    } finally {
      cleanup?.();
    }
  }

  close(socketUnavailable = false): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.stopHeartbeat?.();
    this.socket.destroy();
    this.listeners.clear();
    // Waiting calls were never sent, so their outcome is known.
    for (const waiter of this.housekeeping.splice(0).concat(this.ordinary.splice(0))) {
      waiter.cancel?.();
      waiter.fail(new HolderDisconnected(false, socketUnavailable));
    }
    for (const request of this.pending.values()) {
      request.cancelTimeout();
      request.reject(new HolderDisconnected(MUTATIONS.has(request.op), socketUnavailable));
    }
    this.pending.clear();
    this.pingsPending = 0;
    this.closeNotification.resolve();
  }

  // A call waits in one queue for its class until a slot frees. A freed slot goes to the oldest
  // waiting housekeeping call, then to the oldest ordinary call; a newcomer never passes a waiter.
  private request<K extends Operation>(
    op: K, args: Args<K>, timeoutMs = op === "ping" ? 3 * HEARTBEAT_MS : RPC_TIMEOUT_MS, onDispatch?: () => void,
  ): Promise<Replies[K]> {
    if (this.disconnected) return Promise.reject(new HolderDisconnected(false));
    // A detach is never dropped: an unsent detach would leave the holder believing this view still controls.
    const deadline = op === "detach" ? undefined : this.clock.monotonicNow() + timeoutMs;
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        op, deadline, fail: reject,
        admit: () => {
          // The reply timer gets what is left of the call's deadline.
          const replyMs = deadline === undefined ? timeoutMs : deadline - this.clock.monotonicNow();
          this.dispatch(op, args, replyMs, onDispatch).then(resolve, reject);
        },
      };
      const queue = HOUSEKEEPING.has(op) ? this.housekeeping : this.ordinary;
      queue.push(waiter);
      this.admit();
      if (deadline !== undefined && queue.includes(waiter)) {
        waiter.cancel = this.clock.schedule(timeoutMs, () => this.expire(queue, waiter));
      }
    });
  }

  private fits(op: Operation): boolean {
    if (op === "ping") return this.pending.size < MAX_IN_FLIGHT;
    if (op === "inventory" && this.inventoryRunning) return false;
    const used = this.pending.size - this.pingsPending;
    return used < (op === "ack" ? ACK_LIMIT : ORDINARY_LIMIT);
  }

  private admit(): void {
    for (const queue of [this.housekeeping, this.ordinary]) {
      if (queue === this.ordinary && this.housekeeping.length > 0) return;
      for (let index = 0; index < queue.length && !this.disconnected;) {
        const waiter = queue[index]!;
        if (waiter.deadline !== undefined && this.clock.monotonicNow() >= waiter.deadline) {
          queue.splice(index, 1);
          waiter.cancel?.();
          waiter.fail(new HolderAdmissionTimeout());
        } else if (this.fits(waiter.op)) {
          queue.splice(index, 1);
          waiter.cancel?.();
          waiter.admit();
        } else index++;
      }
    }
  }

  private expire(queue: Waiter[], waiter: Waiter): void {
    const index = queue.indexOf(waiter);
    if (index === -1) return;
    queue.splice(index, 1);
    waiter.fail(new HolderAdmissionTimeout());
    // A housekeeping call that gave up may have been holding ordinary calls back.
    this.admit();
  }

  private dispatch<K extends Operation>(
    op: K, args: Args<K>, timeoutMs: number, onDispatch?: () => void,
  ): Promise<Replies[K]> {
    if (this.disconnected) return Promise.reject(new HolderDisconnected(false));
    const reqId = ++this.nextReqId;
    let frame: Uint8Array;
    try { frame = encodeFrame({ ...args, op, reqId, token: this.launch.token }); } catch {
      return Promise.reject(new HolderRpcError("INVALID_REQUEST"));
    }
    if (this.socket.writableLength + frame.byteLength > CONTROL_WINDOW) {
      this.close();
      return Promise.reject(new HolderDisconnected(false));
    }
    onDispatch?.();
    if (op === "ping") this.pingsPending++;
    return new Promise((resolve, reject) => {
      const clock = op === "hello" ? this.clock : systemClock;
      const cancelTimeout = clock.schedule(timeoutMs, () => this.close());
      this.pending.set(reqId, { op, resolve: (value) => resolve(value as Replies[K]), reject, cancelTimeout });
      this.socket.write(frame);
    });
  }

  private receive(value: unknown): void {
    const frame = readHolderFrame(value);
    if (frame.type !== "response") {
      if ("epoch" in frame && frame.epoch !== this.epoch) throw new Error("Wrong holder epoch");
      queueMicrotask(() => {
        for (const listener of this.listeners) {
          try { listener(frame); } catch { this.close(); }
        }
      });
      return;
    }
    const pending = this.pending.get(frame.reqId);
    if (!pending) throw new Error("Unexpected holder response");
    const reply = frame.ok ? readReply(pending.op, frame.value) : undefined;
    this.pending.delete(frame.reqId);
    if (pending.op === "ping") this.pingsPending--;
    pending.cancelTimeout();
    if (frame.ok) pending.resolve(reply);
    else pending.reject(new HolderRpcError(frame.code));
    this.admit();
  }

  private pulse(): void {
    if (this.heartbeatRunning) return;
    this.heartbeatRunning = true;
    // The heartbeat has its own slot, so it never waits for admission; any failure is a fault.
    void this.request("ping", {}).catch(() => this.close()).finally(() => { this.heartbeatRunning = false; });
  }
}

const DEFAULT_ENTRY = fileURLToPath(new URL("../../../apps/holder/src/bin.ts", import.meta.url));
const STARTUP_HELLO_MS = 1_000;

// Refusal or absence plus a free lock permits a candidate. The candidate must
// take the same lock itself, since another launcher can win in the meantime.
export async function ensureHolder(
  directory: string, options: { entry?: string; timeoutMs?: number; signal?: AbortSignal; clock?: HolderClock } = {},
): Promise<HolderClient> {
  const { signal, clock = systemClock } = options;
  signal?.throwIfAborted();
  const { root, lockPath } = prepareHolderState(directory);
  const timeout = options.timeoutMs ?? RPC_TIMEOUT_MS;
  const deadline = clock.monotonicNow() + timeout;
  let candidate: Bun.Subprocess | undefined;
  let delay = 20;
  while (clock.monotonicNow() < deadline) {
    signal?.throwIfAborted();
    try {
      const remaining = Math.max(1, deadline - clock.monotonicNow());
      const client = await HolderClient.connect(root, VERSION_OFFER, Math.min(STARTUP_HELLO_MS, remaining), clock);
      if (signal?.aborted) {
        client.close();
        signal.throwIfAborted();
      }
      return client;
    } catch (error) {
      signal?.throwIfAborted();
      const endpointMissing = holderEndpointMissing(error);
      if (!endpointMissing && !(error instanceof HolderDisconnected)) throw error;
      if (clock.monotonicNow() >= deadline) break;
      const candidateRunning = candidate?.exitCode === null && candidate.signalCode === null;
      if (!candidateRunning && endpointMissing) {
        const release = tryAcquireHolderLock(lockPath);
        if (release) {
          release();
          const socket = holderSocketLocation(root);
          if (socket.separate) {
            try { requireHolderSocketDirectory(socket.directory); }
            catch (error) { if (!isMissing(error)) throw error; }
          }
          candidate = Bun.spawn([process.execPath, ...BUN_RUNTIME_ARGS, options.entry ?? DEFAULT_ENTRY, "--state-dir", root], {
            detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore",
          });
          candidate.unref();
        }
      }
      const wait = Math.max(0, Math.min(delay, deadline - clock.monotonicNow()));
      await new Promise<void>((resolve) => { clock.schedule(wait, resolve); });
      delay = Math.min(200, delay * 2);
    }
  }
  signal?.throwIfAborted();
  const socket = holderSocketLocation(root);
  const hint = socket.separate
    ? ` Make sure ${dirname(socket.directory)} is writable, or choose a shorter --state-dir.`
    : "";
  throw new HolderLaunchError("timeout", `Timed out after ${timeout} ms waiting for the terminal holder to become ready.${hint}`);
}

export async function reconnectHolder(
  directory: string, previousEpoch: string, signal: AbortSignal,
): Promise<{ client: HolderClient; holderLost: boolean }> {
  let delay = 25;
  while (!signal.aborted) {
    let client: HolderClient;
    try {
      client = await HolderClient.connect(directory);
    } catch (error) {
      if (!isMissing(error) && !(error instanceof HolderDisconnected)) throw error;
      await Bun.sleep(delay + Math.floor(Math.random() * delay / 3));
      delay = Math.min(1_000, delay * 2);
      continue;
    }
    if (signal.aborted) { client.close(); break; }
    return { client, holderLost: client.epoch !== previousEpoch };
  }
  throw signal.reason;
}
