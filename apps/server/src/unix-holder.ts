import {
  MAX_INVENTORY_ROWS, decodeBytes, readRequest,
  type Exit as PtyExit, type Grid, type StreamFrame, type TerminalDescriptor,
} from "../../../packages/contracts/src/holder.ts";
import {
  HolderAdmissionTimeout, HolderClient, HolderDisconnected, HolderLaunchError, HolderRpcError,
  ensureHolder, readHolderLaunch, type HolderClock,
} from "../../../packages/holder-client/src/index.ts";
import {
  HolderFault, HolderStartupError, validateHolderInventory, type HolderAttachment, type HolderDescriptor,
  type HolderInventory, type HolderPort, type HolderRecord, type SpawnSpec, type TerminalTarget,
} from "./holder.ts";

type InventoryChange = Extract<StreamFrame, { type: "inventory-change" }>;
type TerminalFrame = Extract<StreamFrame, { subscriptionId: number }>;
type Watch = (inventory?: HolderInventory) => void;

export class UnixHolder implements HolderPort {
  private connection?: HolderConnection;
  private opening?: Promise<HolderConnection>;
  private readonly lifecycle = new AbortController();
  private readonly controllers = new Map<string, UnixAttachment>();
  private readonly recentClosures = new Set<string>();

  constructor(
    private readonly directory: string,
    private readonly environment: Readonly<Record<string, string>>,
    private readonly clock?: HolderClock,
  ) {}

  async inventory() { return (await this.connect()).inventory(); }

  async watch(cut: Pick<HolderInventory, "epoch" | "seq">, update: Watch) {
    const connection = await this.connect();
    return connection.watch(cut, update);
  }

  async spawn(spec: SpawnSpec): Promise<HolderDescriptor> {
    const { client } = this.forTarget(spec);
    const args = {
      ...key(spec), ordinal: spec.spawnOrdinal, cwd: spec.cwd, name: spec.name,
      role: spec.role ?? "shell", profile: spec.profile ?? "default",
      argv: [...spec.argv], grid: spec.grid, env: spawnEnvironment(this.environment, spec),
    };
    // Reject input outside the holder's protocol limits before dispatch.
    try { readRequest({ ...args, op: "spawn", reqId: 1, token: "0".repeat(64) }); }
    catch { throw new HolderFault("rejected"); }
    return mutation(client.rpc("spawn", args)).then(descriptor);
  }

  async stop(target: TerminalTarget, close = false): Promise<HolderDescriptor | undefined> {
    const connection = this.forTarget(target);
    const { client } = connection;
    const known = connection.hasTerminal(target.terminalId) || this.recentClosures.has(target.terminalId);
    try {
      const stopped = descriptor(await client.rpc("stop", { ...key(target), close }));
      if (close) this.rememberClose(target.terminalId);
      return stopped;
    } catch (error) {
      if ((close && known && error instanceof HolderRpcError && error.code === "NOT_FOUND") ||
          (error instanceof HolderDisconnected && error.outcomeUnknown) ||
          (error instanceof HolderRpcError && error.code === "CLEANUP_FAILED")) {
        let observed: HolderInventory;
        try { observed = await this.inventory(); } catch { throw new HolderFault("ambiguous"); }
        const row = observed.terminals.find((terminal) => terminal.terminalId === target.terminalId);
        if (observed.epoch === target.holderEpoch) {
          if (!close && row?.lifecycle === "exited") return row;
          if (close && known && !row) {
            this.rememberClose(target.terminalId);
            return;
          }
        }
        throw new HolderFault("ambiguous");
      }
      throw fault(error);
    }
  }

  async attach(target: TerminalTarget, afterSeq: number | undefined, wake: () => void): Promise<HolderAttachment> {
    const connection = this.forTarget(target);
    const attachment = new UnixAttachment(connection, target, wake, this.controllers);
    return attachment.open(afterSeq);
  }

  async input(target: TerminalTarget, bytes: Uint8Array) {
    const result = await mutation(this.controller(target).input(bytes));
    if (result.written !== bytes.byteLength) throw new HolderFault("ambiguous");
  }

  async resize(target: TerminalTarget, grid: Grid) {
    await mutation(this.controller(target).resize(grid));
  }

  async redraw(target: TerminalTarget) {
    await mutation(this.controller(target).redraw());
  }

  close() {
    this.lifecycle.abort(new HolderFault("unavailable"));
    this.connection?.client.close();
  }

  private rememberClose(terminalId: string) {
    this.recentClosures.add(terminalId);
    if (this.recentClosures.size > MAX_INVENTORY_ROWS) this.recentClosures.delete(this.recentClosures.values().next().value!);
  }

  private controller(target: TerminalTarget) {
    this.forTarget(target);
    const controller = this.controllers.get(target.terminalId);
    if (!controller) throw new HolderFault("rejected");
    return controller;
  }

  private forTarget(target: TerminalTarget): HolderConnection {
    const connection = this.connection;
    if (!connection?.client.connected || connection.client.epoch !== target.holderEpoch) throw new HolderFault("unavailable");
    return connection;
  }

  private connect(): Promise<HolderConnection> {
    if (this.lifecycle.signal.aborted) return Promise.reject(this.lifecycle.signal.reason);
    if (this.connection?.client.connected) return Promise.resolve(this.connection);
    return this.opening ??= this.launch()
      .then((client) => {
        if (this.lifecycle.signal.aborted) {
          client.close();
          throw new HolderFault("unavailable");
        }
        if (this.connection?.client.epoch !== client.epoch) this.recentClosures.clear();
        return this.connection = new HolderConnection(client);
      }).finally(() => { this.opening = undefined; });
  }

  private async launch() {
    try { return await ensureHolder(this.directory, { signal: this.lifecycle.signal, clock: this.clock }); }
    catch (error) {
      if (error instanceof HolderRpcError && error.code === "UNSUPPORTED_VERSION") {
        // The holder can exit between the hello reply and reading its version.
        let protocol = "Holder protocol";
        try {
          const { version } = readHolderLaunch(this.directory);
          protocol += ` ${version.major}.${version.minor}`;
        } catch { /* The protocol rejection already identifies the startup failure. */ }
        throw new HolderStartupError(
          `${protocol} is incompatible. Stop the holder before upgrading.`, "incompatible", { cause: error },
        );
      }
      const message = error instanceof Error ? error.message : "Could not start the terminal holder.";
      const kind = error instanceof HolderLaunchError ? error.kind : "unknown";
      throw new HolderStartupError(message, kind, { cause: error });
    }
  }
}

class HolderConnection {
  private snapshot?: HolderInventory;
  private rows = new Map<string, TerminalDescriptor>();
  private readonly watchers = new Set<Watch>();
  private readonly disconnects = new Set<() => void>();
  private staging?: InventoryChange[];
  private refresh?: Promise<HolderInventory>;
  private resync = false;

  constructor(readonly client: HolderClient) {
    client.onFrame((frame) => {
      if (frame.type === "inventory-change") {
        if (this.staging) {
          if (this.staging.length >= 128) this.client.close();
          else this.staging.push(frame);
        } else if (!this.snapshot || frame.seq > this.snapshot.seq) {
          if (this.apply(frame)) this.publish(this.snapshot);
          else this.rebaseline();
        }
      } else if (frame.type === "inventory-resync") {
        this.resync = true;
        if (!this.staging) this.rebaseline();
      }
    });
    void client.closed.then(() => {
      for (const disconnect of this.disconnects) disconnect();
      this.publish(undefined);
      this.watchers.clear();
    });
  }

  inventory(): Promise<HolderInventory> {
    return this.refresh ??= this.baseline().catch((error) => {
      if (error instanceof HolderAdmissionTimeout) {
        // An interrupted watch can rebaseline on this connection once there is room.
        if (this.resync) this.publish(undefined);
      } else this.client.close();
      throw error;
    }).finally(() => { this.refresh = undefined; this.staging = undefined; });
  }

  onDisconnect(disconnect: () => void) {
    this.disconnects.add(disconnect);
    return () => { this.disconnects.delete(disconnect); };
  }

  hasTerminal(terminalId: string) { return this.rows.has(terminalId); }

  private async baseline(): Promise<HolderInventory> {
    for (let attempt = 0; attempt < 2; attempt++) {
      this.staging = undefined;
      const baseline = await this.client.inventory(true, () => {
        this.staging = [];
        this.resync = false;
      }).catch((error) => {
        if (error instanceof HolderDisconnected && this.resync && this.client.connected) return undefined;
        throw error;
      });
      if (!this.client.connected) throw new HolderFault("unavailable");
      if (!baseline || this.resync) continue;
      const prior = this.snapshot;
      const priorRows = this.rows;
      const rows = new Map(baseline.terminals.map((terminal) => [terminal.terminalId, terminal]));
      if (rows.size !== baseline.terminals.length || (prior && baseline.seq < prior.seq)) {
        throw new HolderFault("unavailable");
      }
      this.rows = rows;
      this.snapshot = this.project(baseline.seq, baseline.admittedOrdinal, baseline.draining);
      // The dispatch callback sets staging, which control-flow narrowing cannot see.
      const staged = this.staging as InventoryChange[] | undefined;
      if (!staged?.every((frame) => this.apply(frame))) {
        this.snapshot = prior;
        this.rows = priorRows;
        continue;
      }
      this.staging = undefined;
      if (!prior || this.snapshot.seq > prior.seq) this.publish(this.snapshot);
      return this.snapshot;
    }
    throw new HolderFault("unavailable");
  }

  watch(cut: Pick<HolderInventory, "epoch" | "seq">, update: Watch) {
    if (!this.snapshot || !this.client.connected || cut.epoch !== this.snapshot.epoch ||
        cut.seq > this.snapshot.seq) throw new HolderFault("unavailable");
    this.watchers.add(update);
    if (cut.seq < this.snapshot.seq) update(this.snapshot);
    return () => { this.watchers.delete(update); };
  }

  private apply(frame: InventoryChange): boolean {
    const prior = this.snapshot;
    if (!prior) return false;
    if (frame.seq <= prior.seq) return true;
    if (frame.seq !== prior.seq + 1 || frame.admittedOrdinal < prior.admittedThrough ||
        (frame.descriptor && frame.removed)) return false;
    if (frame.descriptor) this.rows.set(frame.descriptor.terminalId, frame.descriptor);
    if (frame.removed) this.rows.delete(frame.removed);
    this.snapshot = this.project(frame.seq, frame.admittedOrdinal, frame.draining);
    return true;
  }

  private project(seq: number, admittedThrough: number, draining: boolean): HolderInventory {
    if (this.rows.size > MAX_INVENTORY_ROWS) throw new HolderFault("unavailable");
    const snapshot = validateHolderInventory({
      epoch: this.client.epoch, seq, admittedThrough, draining, terminals: [...this.rows.values()].map(descriptor),
    });
    if (!snapshot) throw new HolderFault("unavailable");
    return snapshot;
  }

  private publish(inventory?: HolderInventory) {
    for (const update of this.watchers) update(inventory);
  }

  private rebaseline() {
    this.resync = true;
    void this.inventory().catch(() => { /* Refresh failure notifies the projection. */ });
  }
}

const QUEUE_BYTES = 128 * 1024;
const QUEUE_RECORDS = 2048;

class UnixAttachment implements HolderAttachment {
  firstAvailableSeq = 1;
  throughSeq = 0;
  afterSeq = 0;
  grid = { cols: 80, rows: 24 };
  reset = false;
  truncated = false;

  private id?: number;
  private live = false;
  private highest = 0;
  private applied = 0;
  private sentAck = 0;
  private acking?: Promise<void>;
  private fault?: HolderFault;
  private readonly records = new Map<number, HolderRecord>();
  private bytes = 0;
  private readonly unsubscribe: () => void;
  private readonly unbind: () => void;
  private readonly openingFrames: TerminalFrame[] = [];
  private readonly client: HolderClient;

  constructor(
    connection: HolderConnection,
    private readonly target: TerminalTarget,
    private readonly wake: () => void,
    private readonly controllers: Map<string, UnixAttachment>,
  ) {
    this.client = connection.client;
    this.unbind = connection.onDisconnect(() => this.invalidate("unavailable"));
    this.unsubscribe = this.client.onFrame((frame) => {
      if (!("subscriptionId" in frame) || frame.terminalId !== target.terminalId) return;
      if (this.id === undefined) {
        if (this.openingFrames.length >= QUEUE_RECORDS) this.client.close();
        else this.openingFrames.push(frame);
      } else if (frame.subscriptionId === this.id) {
        this.receive(frame);
      }
    });
  }

  async open(afterSeq: number | undefined) {
    try {
      const cut = await this.client.rpc("attach", { ...key(this.target), afterSeq, control: false });
      this.id = cut.subscriptionId;
      this.firstAvailableSeq = cut.firstAvailableSeq;
      this.throughSeq = cut.throughSeq;
      this.afterSeq = cut.startSeq - 1;
      this.grid = cut.grid;
      this.reset = cut.reset;
      this.truncated = cut.truncated;
      this.highest = this.applied = this.sentAck = this.afterSeq;
      for (const frame of this.openingFrames) if (frame.subscriptionId === this.id) this.receive(frame);
      this.openingFrames.length = 0;
      return this;
    } catch (error) {
      this.detach();
      throw fault(error);
    }
  }

  replayReady() {
    if (this.fault) throw this.fault;
    if (!this.client.connected) throw new HolderFault("unavailable");
    return this.live;
  }

  async read(afterSeq: number, limit: number) {
    if (this.fault) throw this.fault;
    if (!this.client.connected) throw new HolderFault("unavailable");
    if (afterSeq < this.applied || afterSeq > this.highest) throw new HolderFault("gap");
    const records: HolderRecord[] = [];
    for (let seq = afterSeq + 1; seq <= this.highest && records.length < limit; seq++) {
      const record = this.records.get(seq);
      if (!record) throw new HolderFault("gap");
      records.push(record);
    }
    return records;
  }

  ack(seq: number) {
    if (this.fault || !this.client.connected || seq <= this.applied) return;
    if (seq > this.highest) return this.invalidate("gap");
    this.applied = seq;
    for (const [key, record] of this.records) {
      if (key > seq) break;
      this.bytes -= recordSize(record);
      this.records.delete(key);
    }
    void this.flushAcks();
  }

  async claimControl() {
    while (this.sentAck < this.applied && !this.fault && this.client.connected) await this.flushAcks();
    if (this.fault || !this.client.connected) throw this.fault ?? new HolderFault("unavailable");
    let control: boolean;
    try { ({ control } = await this.client.rpc("claim", { subscriptionId: this.id! })); }
    catch (error) {
      if (error instanceof HolderAdmissionTimeout || (error instanceof HolderRpcError && error.code === "BUSY")) return false;
      return this.handle(error);
    }
    if (this.fault) return false;
    if (control) this.controllers.set(this.target.terminalId, this);
    return control;
  }

  input(bytes: Uint8Array) { return this.client.input(this.id!, bytes).catch((error) => this.handle(error)); }
  resize(grid: Grid) { return this.client.rpc("resize", { subscriptionId: this.id!, grid }).catch((error) => this.handle(error)); }
  redraw() { return this.client.rpc("redraw", { subscriptionId: this.id! }).catch((error) => this.handle(error)); }

  detach() {
    if (this.fault) return;
    this.invalidate("unavailable", false);
  }

  private flushAcks(): Promise<void> {
    if (this.acking) return this.acking;
    if (this.fault || !this.client.connected || this.sentAck >= this.applied) return Promise.resolve();
    return this.acking = this.sendAcks().finally(() => {
      this.acking = undefined;
      void this.flushAcks();
    });
  }

  private async sendAcks() {
    while (!this.fault && this.client.connected && this.sentAck < this.applied) {
      const seq = this.applied;
      try {
        await this.client.rpc("ack", { subscriptionId: this.id!, seq });
        this.sentAck = seq;
      } catch (error) {
        if (!this.fault) this.invalidate(error instanceof HolderRpcError && error.code === "BAD_CURSOR" ? "gap" : "unavailable");
      }
    }
  }

  private receive(frame: TerminalFrame) {
    if (this.fault) return;
    if (frame.type === "resync") return this.invalidate(frame.reason === "stalled" ? "slow" : "gap");
    if (frame.type === "redraw-failed") return this.invalidate("gap");
    if (frame.type === "live") {
      if (frame.throughSeq !== this.throughSeq || this.highest !== this.throughSeq) return this.invalidate("gap");
      this.live = true;
    } else {
      if (frame.seq !== this.highest + 1) return this.invalidate("gap");
      const record = journalRecord(frame);
      const size = recordSize(record);
      if (this.records.size >= QUEUE_RECORDS || this.bytes + size > QUEUE_BYTES) return this.invalidate("slow");
      this.records.set(record.seq, record);
      this.highest = record.seq;
      this.bytes += size;
    }
    this.wake();
  }

  private invalidate(kind: HolderFault["kind"], notify = true) {
    if (this.fault) return;
    this.fault = new HolderFault(kind);
    this.unsubscribe();
    this.unbind();
    if (this.controllers.get(this.target.terminalId) === this) this.controllers.delete(this.target.terminalId);
    this.records.clear();
    this.openingFrames.length = 0;
    if (this.id !== undefined && this.client.connected) void this.release(this.id);
    if (notify) this.wake();
  }

  // The client keeps an unsent detach queued until it is sent or the connection closes.
  private async release(subscriptionId: number) {
    try {
      await this.client.rpc("detach", { subscriptionId });
    } catch (error) {
      if (error instanceof HolderRpcError && error.code === "NOT_FOUND") return;
      this.client.close();
    }
  }

  private handle(error: unknown): never {
    if (error instanceof HolderRpcError && (error.code === "BAD_CURSOR" || error.code === "NOT_FOUND")) {
      // Late replies belong to this retired attachment, never to its replacement.
      if (!this.fault) this.invalidate(error.code === "BAD_CURSOR" ? "gap" : "unavailable");
    }
    throw fault(error);
  }
}

function key(target: TerminalTarget) {
  return { epoch: target.holderEpoch, terminalId: target.terminalId };
}

function descriptor(row: TerminalDescriptor): HolderDescriptor {
  return {
    holderEpoch: row.epoch, terminalId: row.terminalId, spawnOrdinal: row.ordinal,
    cwd: row.cwd, name: row.name, role: row.role, profile: row.profile,
    startedAt: new Date(row.startedAt).toISOString(), lifecycle: row.lifecycle, grid: row.grid,
    exit: row.exit ? exit(row.exit) : undefined,
  };
}

function exit(cause: PtyExit) {
  return {
    observedAt: new Date(cause.at).toISOString(), code: cause.code ?? undefined, signal: cause.signal ?? undefined,
    cleanupFailed: cause.cleanupFailed || undefined, incomplete: cause.incomplete || undefined,
  };
}

function journalRecord(frame: Extract<TerminalFrame, { type: "terminal" }>): HolderRecord {
  const { seq, kind } = frame;
  if (kind === "output") return { seq, kind, bytes: decodeBytes(frame.data, frame.bytes) };
  if (kind === "resize") return { seq, kind, grid: frame.grid };
  return { seq, kind, exit: exit(frame.exit) };
}

function recordSize(record: HolderRecord) { return record.kind === "output" ? record.bytes.byteLength + 32 : 128; }

function fault(error: unknown): HolderFault {
  if (error instanceof HolderFault) return error;
  if (error instanceof HolderAdmissionTimeout) return new HolderFault("rejected");
  if (error instanceof HolderDisconnected) return new HolderFault(error.outcomeUnknown ? "ambiguous" : "unavailable");
  if (error instanceof HolderRpcError) {
    if (error.code === "CLEANUP_FAILED") return new HolderFault("ambiguous");
    if (error.code === "BAD_CURSOR") return new HolderFault("gap");
    return new HolderFault("rejected", error.code === "SPAWN_FAILED" ? error.code : undefined);
  }
  return new HolderFault("unavailable");
}

async function mutation<T>(pending: Promise<T>): Promise<T> {
  try { return await pending; } catch (error) { throw fault(error); }
}

// The environment one terminal starts with: the terminal environment (or the spec's own), the agent's extra values,
// then its PATH, with the prefix folder first.
export function spawnEnvironment(base: Readonly<Record<string, string>>,
  spec: Pick<SpawnSpec, "env" | "path" | "extraEnv" | "pathPrefix">): Record<string, string> {
  const environment = { ...(spec.env ?? base), ...spec.extraEnv };
  const path = spec.path || environment.PATH;
  if (spec.pathPrefix) environment.PATH = path ? `${spec.pathPrefix}:${path}` : spec.pathPrefix;
  else if (path !== undefined) environment.PATH = path;
  return environment;
}
