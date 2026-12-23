import {
  HolderFault, type HolderAttachment, type HolderDescriptor, type HolderInventory, type HolderPort,
  type HolderRecord, type SpawnSpec, type TerminalTarget,
} from "../src/holder.ts";
import type { Grid } from "../../../packages/contracts/src/index.ts";

function copy<T>(value: T): T { return structuredClone(value); }

export class FakeHolder implements HolderPort {
  epoch = crypto.randomUUID();
  readonly inputs: Uint8Array[] = [];
  readonly terms = new Map<string, HolderDescriptor>();
  readonly journal = new Map<string, HolderRecord[]>();
  readonly spawnCalls: string[] = [];
  readonly spawnSpecs: SpawnSpec[] = [];
  readonly watchers = new Set<(snapshot?: HolderInventory) => void>();
  readonly readers = new Map<string, Set<() => void>>();
  readonly redraws: string[] = [];
  available = true;
  loseSpawnReply = false;
  failSpawnBeforeAdmission = false;
  rejectSpawn = false;
  spawnCwdOverride?: string;
  spawnGate?: Promise<void>;
  failStopBeforeExit = false;
  ambiguousInput = false;
  keepRecords = Infinity;
  // As the real holder: input needs an attachment that holds the terminal's control. Off by default.
  requireControl = false;
  // Tests hold an attachment's reads, or a control claim, until these settle.
  readGate?: Promise<void>;
  claimGate?: Promise<void>;
  // Pause the reads of the attachments that exist now (a lagging watcher); new ones read freely.
  private readonly live = new Set<object>();
  private readonly paused = new Map<object, Promise<void>>();
  pauseCurrentReaders() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    for (const reader of this.live) this.paused.set(reader, gate);
    return () => { this.paused.clear(); release(); };
  }
  // As the real holder, an attachment's replay records arrive after the attach reply: its first read finds none.
  streamReplay = false;
  readonly controllers = new Map<string, object>();
  readonly claims: string[] = [];
  private seq = 0;
  private admitted = 0;
  private baseGrid = new Map<string, Grid>();

  async inventory() {
    if (!this.available) throw new HolderFault("unavailable");
    return this.snapshot();
  }

  async watch(cut: Pick<HolderInventory, "epoch" | "seq">, watcher: (snapshot?: HolderInventory) => void) {
    if (!this.available) throw new HolderFault("unavailable");
    this.watchers.add(watcher);
    if (cut.epoch !== this.epoch || cut.seq !== this.seq) watcher(this.snapshot());
    return () => this.watchers.delete(watcher);
  }

  async spawn(spec: SpawnSpec) {
    this.spawnCalls.push(spec.terminalId);
    this.spawnSpecs.push(spec);
    if (this.spawnGate) await this.spawnGate;
    if (this.failSpawnBeforeAdmission) throw new HolderFault("ambiguous");
    if (this.rejectSpawn) throw new HolderFault("rejected", "SPAWN_FAILED");
    this.checkEpoch(spec);
    const existing = this.terms.get(spec.terminalId);
    if (existing) {
      if (existing.spawnOrdinal !== spec.spawnOrdinal) throw new HolderFault("rejected");
      return copy(existing);
    }
    if (spec.spawnOrdinal <= this.admitted) throw new HolderFault("rejected");
    this.admitted = spec.spawnOrdinal;
    const { terminalId, holderEpoch, spawnOrdinal, cwd, name, grid, role, profile } = spec;
    const record: HolderDescriptor = {
      terminalId, holderEpoch, spawnOrdinal, cwd: this.spawnCwdOverride ?? cwd, name, grid: copy(grid), role, profile,
      lifecycle: "running", startedAt: new Date().toISOString(),
    };
    this.terms.set(terminalId, record);
    this.journal.set(terminalId, []);
    this.baseGrid.set(terminalId, copy(grid));
    this.notify();
    if (this.loseSpawnReply) throw new HolderFault("ambiguous");
    return copy(record);
  }

  async attach(target: TerminalTarget, after: number | undefined, wake: () => void): Promise<HolderAttachment> {
    const term = this.checkTerm(target);
    const journal = this.journal.get(target.terminalId)!;
    const throughSeq = journal.at(-1)?.seq ?? 0;
    const firstAvailableSeq = journal[0]?.seq ?? 1;
    const reset = after !== undefined && (after < firstAvailableSeq - 1 || after > throughSeq);
    const afterSeq = after === undefined || reset ? firstAvailableSeq - 1 : after;
    const listeners = this.readers.get(target.terminalId) ?? new Set();
    listeners.add(wake);
    this.readers.set(target.terminalId, listeners);
    let applied = afterSeq;
    let grid = this.baseGrid.get(target.terminalId) ?? term.grid;
    for (const record of journal) {
      if (record.seq > afterSeq) break;
      if (record.kind === "resize") grid = record.grid;
    }
    const self = {};
    this.live.add(self);
    let streamed = !this.streamReplay;
    return {
      ...(this.requireControl && { claimControl: async () => {
        if (this.claimGate) await this.claimGate;
        const holder = this.controllers.get(target.terminalId);
        if (holder && holder !== self) return false;
        this.controllers.set(target.terminalId, self);
        this.claims.push(target.terminalId);
        return true;
      } }),
      firstAvailableSeq, throughSeq, grid: copy(grid), afterSeq, reset, truncated: firstAvailableSeq > 1,
      read: async (cursor, limit) => {
        if (this.readGate) await this.readGate;
        const paused = this.paused.get(self);
        if (paused) await paused;
        this.checkTerm(target);
        if (cursor < (journal[0]?.seq ?? 1) - 1) throw new HolderFault("gap");
        if (!streamed) {
          streamed = true;
          setTimeout(wake, 0);
          return [];
        }
        return copy(journal.filter((entry) => entry.seq > cursor).slice(0, limit));
      },
      ack: (seq) => {
        if (seq < applied || seq > (journal.at(-1)?.seq ?? 0)) throw new HolderFault("rejected");
        applied = seq;
      },
      detach: () => {
        listeners.delete(wake);
        this.live.delete(self);
        if (this.controllers.get(target.terminalId) === self) this.controllers.delete(target.terminalId);
      },
    };
  }

  async input(target: TerminalTarget, bytes: Uint8Array) {
    this.checkTerm(target);
    if (this.requireControl && !this.controllers.has(target.terminalId)) throw new HolderFault("rejected");
    this.inputs.push(copy(bytes));
    if (this.ambiguousInput) throw new HolderFault("ambiguous");
  }

  async resize(target: TerminalTarget, grid: Grid) {
    const terminal = this.checkTerm(target);
    terminal.grid = copy(grid);
    this.append(target.terminalId, { kind: "resize", grid, seq: 0 });
    this.notify();
  }

  async stop(target: TerminalTarget) {
    if (this.failStopBeforeExit) throw new HolderFault("ambiguous");
    this.exit(target, 0);
  }

  exit(target: TerminalTarget, code: number) {
    const terminal = this.checkTerm(target);
    if (terminal.lifecycle === "exited") return;
    const exit = { observedAt: new Date().toISOString(), code };
    terminal.lifecycle = "exited";
    terminal.exit = exit;
    this.append(target.terminalId, { kind: "exit", exit, seq: 0 });
    this.notify();
  }

  async redraw(target: TerminalTarget) {
    this.checkTerm(target);
    this.redraws.push(target.terminalId);
  }

  output(terminalId: string, bytes: Uint8Array) {
    this.append(terminalId, { kind: "output", bytes, seq: 0 });
  }

  disconnect() {
    this.available = false;
    for (const watcher of this.watchers) watcher(undefined);
  }

  replace() {
    this.epoch = crypto.randomUUID();
    this.admitted = 0;
    this.seq = 0;
    this.available = true;
    this.terms.clear();
    this.journal.clear();
    this.notify();
  }

  private snapshot(): HolderInventory {
    return { epoch: this.epoch, seq: this.seq, admittedThrough: this.admitted, terminals: copy([...this.terms.values()]) };
  }

  private notify() {
    this.seq += 1;
    for (const watcher of this.watchers) watcher(this.snapshot());
  }

  private checkEpoch(target: TerminalTarget) {
    if (!this.available || target.holderEpoch !== this.epoch) throw new HolderFault("unavailable");
  }

  private checkTerm(target: TerminalTarget) {
    this.checkEpoch(target);
    const terminal = this.terms.get(target.terminalId);
    if (!terminal) throw new HolderFault("rejected");
    return terminal;
  }

  private append(terminalId: string, record: HolderRecord) {
    const journal = this.journal.get(terminalId)!;
    journal.push(copy({ ...record, seq: (journal.at(-1)?.seq ?? 0) + 1 }));
    while (journal.length > this.keepRecords) {
      const old = journal.shift();
      if (old?.kind === "resize") this.baseGrid.set(terminalId, copy(old.grid));
    }
    for (const wake of this.readers.get(terminalId) ?? []) wake();
  }
}
