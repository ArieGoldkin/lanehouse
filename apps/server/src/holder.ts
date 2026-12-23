import * as v from "valibot";
import {
  CursorNumberSchema, ExitSchema, GridSchema, IdSchema, KeySchema, LabelSchema, RootSchema, SETUP_ROLE, StatusSchema, TimestampSchema,
  type Exit, type Grid, type HolderStartupReason, type Receipt, type Status, type Terminal,
} from "../../../packages/contracts/src/index.ts";
import type { StateStore } from "./store.ts";
import { createSession } from "./workspace.ts";

const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 10_000;
const target = { holderEpoch: IdSchema, terminalId: IdSchema };
const descriptor = v.strictObject({
  ...target,
  spawnOrdinal: v.pipe(CursorNumberSchema, v.minValue(1)), cwd: RootSchema, name: LabelSchema,
  role: v.optional(KeySchema), profile: v.optional(KeySchema), startedAt: TimestampSchema,
  lifecycle: v.picklist(["starting", "running", "stopping", "draining", "exited"]), grid: GridSchema,
  exit: v.optional(ExitSchema),
});
const inventorySchema = v.strictObject({
  epoch: IdSchema, seq: CursorNumberSchema, admittedThrough: CursorNumberSchema,
  draining: v.optional(v.boolean()),
  terminals: v.pipe(v.array(descriptor), v.maxLength(40)),
});

export type HolderDescriptor = v.InferOutput<typeof descriptor>;
export type HolderInventory = v.InferOutput<typeof inventorySchema>;
export type TerminalTarget = { holderEpoch: string; terminalId: string };
export type SpawnSpec = TerminalTarget & {
  spawnOrdinal: number; cwd: string; name: string; grid: Grid; role?: string; profile?: string;
  argv: readonly string[]; env?: Readonly<Record<string, string>>;
  path?: string;
  // An agent terminal's own values on top of the terminal environment (its Lanehouse identity), and a folder put
  // first on its PATH (the one with the `lanehouse` command).
  extraEnv?: Readonly<Record<string, string>>;
  pathPrefix?: string;
};
export type HolderRecord =
  | { seq: number; kind: "output"; bytes: Uint8Array }
  | { seq: number; kind: "resize"; grid: Grid }
  | { seq: number; kind: "exit"; exit: Exit };
export interface HolderAttachment {
  firstAvailableSeq: number;
  throughSeq: number;
  afterSeq: number;
  grid: Grid;
  reset: boolean;
  truncated: boolean;
  replayReady?(): boolean;
  claimControl?(): Promise<boolean>;
  read(afterSeq: number, limit: number): Promise<HolderRecord[]>;
  ack(seq: number): void;
  detach(): void;
}
export interface HolderPort {
  inventory(): Promise<HolderInventory>;
  watch(cut: Pick<HolderInventory, "epoch" | "seq">, update: (snapshot?: HolderInventory) => void): Promise<() => void>;
  spawn(spec: SpawnSpec): Promise<HolderDescriptor>;
  stop(target: TerminalTarget, close?: boolean): Promise<HolderDescriptor | undefined | void>;
  attach(target: TerminalTarget, afterSeq: number | undefined, wake: () => void): Promise<HolderAttachment>;
  input(target: TerminalTarget, bytes: Uint8Array): Promise<void>;
  resize(target: TerminalTarget, grid: Grid): Promise<void>;
  redraw(target: TerminalTarget): Promise<void>;
  close?(): void;
}

export class HolderFault extends Error {
  constructor(
    readonly kind: "rejected" | "ambiguous" | "gap" | "slow" | "unavailable",
    readonly code?: "SPAWN_FAILED",
  ) {
    super(kind);
  }
}

export class HolderStartupError extends Error {
  constructor(message: string, readonly kind: HolderStartupReason, options?: ErrorOptions) {
    super(message, options);
  }
}

export function validateHolderInventory(raw: HolderInventory): HolderInventory | undefined {
  const parsed = v.safeParse(inventorySchema, raw);
  if (!parsed.success) return undefined;
  const value = parsed.output;
  const ids = new Set(value.terminals.map((row) => row.terminalId));
  const ordinals = new Set(value.terminals.map((row) => row.spawnOrdinal));
  if (ids.size !== value.terminals.length || ordinals.size !== value.terminals.length ||
      value.terminals.some((row) => row.holderEpoch !== value.epoch || row.spawnOrdinal > value.admittedThrough)) return;
  return value;
}

export function matchingDescriptor(candidate: HolderDescriptor, terminal: Terminal): HolderDescriptor | undefined {
  const verified = v.safeParse(descriptor, candidate);
  if (!verified.success) return undefined;
  const observed = verified.output;
  if (observed.holderEpoch !== terminal.holderEpoch || observed.terminalId !== terminal.id ||
      observed.spawnOrdinal !== terminal.spawnOrdinal) return undefined;
  return observed;
}

export class HolderProjection {
  private snapshot: HolderInventory | undefined;
  private startupFailure?: HolderStartupReason;
  private readonly loggedStartupErrors = new Set<string>();
  private confirmed: HolderInventory | undefined;
  private readonly retired = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly stoppingUnconfirmed = new Set<string>();
  private readonly queuedStarts = new Set<string>();
  private readonly inFlightStarts = new Set<string>();
  private unwatch: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = INITIAL_RETRY_MS;
  private closed = false;

  constructor(private readonly store: StateStore, readonly port?: HolderPort) {}

  current() {
    return this.snapshot;
  }

  failedToStart() {
    return this.startupFailure;
  }

  terminal(target: TerminalTarget) {
    const terminal = this.store.get("terminal", target.terminalId);
    if (terminal?.holderEpoch === target.holderEpoch) return terminal;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setStartQueued(terminalId: string, queued: boolean) {
    if (queued) this.queuedStarts.add(terminalId);
    else this.queuedStarts.delete(terminalId);
  }

  setStartInFlight(terminalId: string, inFlight: boolean) {
    if (inFlight) this.inFlightStarts.add(terminalId);
    else this.inFlightStarts.delete(terminalId);
  }

  async start(required = false) {
    if (!this.port) {
      this.ingest(undefined);
      return;
    }
    try {
      const snapshot = await this.port.inventory();
      if (this.closed) return;
      this.startupFailure = undefined;
      this.ingest(snapshot, true);
      if (!this.snapshot) throw new HolderFault("unavailable");
      const stop = await this.port.watch(snapshot, (updated) => {
        if (this.closed) return;
        this.ingest(updated);
        if (!this.snapshot) this.reconnect();
      });
      if (this.closed || !this.snapshot) stop();
      else {
        this.unwatch = stop;
        this.retryDelay = INITIAL_RETRY_MS;
      }
    } catch (error) {
      if (this.closed) return;
      this.startupFailure = error instanceof HolderStartupError ? error.kind : undefined;
      this.ingest(undefined);
      if (required) throw error;
      if (error instanceof HolderStartupError && !this.loggedStartupErrors.has(error.message)) {
        this.loggedStartupErrors.add(error.message);
        console.error(error.message);
      }
      this.reconnect();
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.unwatch?.();
    this.port?.close?.();
    this.listeners.clear();
  }

  ingest(raw: HolderInventory | undefined, recoverPending = false) {
    const next = raw && validateHolderInventory(raw);
    if (next && (this.retired.has(next.epoch) || this.isOlder(next))) return;
    const prior = this.confirmed;
    if (next && prior && prior.epoch !== next.epoch) {
      if (this.retired.size >= 32) this.retired.delete(this.retired.values().next().value!);
      this.retired.add(prior.epoch);
    }
    // Apply individual holder changes as bounded, transactionally visible batches.
    const indexed = new Map(next?.terminals.map((row) => [row.terminalId, row]));
    for (const terminal of this.store.activeTerminals()) {
      const observed = indexed.get(terminal.id);
      indexed.delete(terminal.id);
      this.store.write(() => this.reconcile(terminal, observed, next, recoverPending));
    }
    for (const observed of indexed.values()) {
      const terminal = this.store.get("terminal", observed.terminalId);
      const reason = terminal?.exit?.reason;
      if (terminal && (reason === "start_unconfirmed" || reason === "inventory_missing" || reason === "unknown") &&
          matchingDescriptor(observed, terminal)) {
        if (reason === "start_unconfirmed" && observed.lifecycle !== "exited") {
          this.stopUnconfirmed(observed);
        } else if (observed.lifecycle !== "exited" || observed.exit || this.store.pendingReceipts(terminal.id).length) {
          this.store.write(() => this.apply(terminal, observed));
        }
      } else if (observed.lifecycle !== "exited" && !terminal) {
        this.store.write(() => this.recover(orphanTerminal(observed, this.store)));
      }
    }
    this.snapshot = next;
    if (next) this.confirmed = next;
    for (const wake of this.listeners) wake();
  }

  private stopUnconfirmed({ terminalId, holderEpoch }: HolderDescriptor) {
    if (!this.port || this.stoppingUnconfirmed.has(terminalId)) return;
    this.stoppingUnconfirmed.add(terminalId);
    const port = this.port;
    void Promise.resolve().then(async () => {
      if (!this.closed && this.snapshot?.epoch === holderEpoch) await port.stop({ terminalId, holderEpoch });
    }).catch(() => {
      if (this.snapshot?.epoch === holderEpoch) this.reconnect();
    }).finally(() => {
      this.stoppingUnconfirmed.delete(terminalId);
    });
  }

  apply(terminal: Terminal, observed: HolderDescriptor) {
    const handoff = this.store.conversations.terminalHandoff(terminal.id);
    if (handoff && (handoff.stage === "opening" ||
        observed.cwd !== this.store.get("worktree", terminal.worktreeId)?.root)) return;
    const exit = observed.lifecycle === "exited"
      ? observed.exit ?? { observedAt: new Date().toISOString(), reason: "unknown" as const }
      : undefined;
    const lifecycle = observed.lifecycle === "draining" ? "stopping" : observed.lifecycle;
    const updated = { ...terminal, grid: observed.grid, lifecycle, exit };
    this.store.put({ entity: "terminal", value: updated });
    if (handoff) {
      if (observed.lifecycle === "exited") this.store.conversations.endHandoff(terminal.id);
      else if (observed.lifecycle === "running" && (handoff.stage === "starting" ||
          (handoff.stage === "returning" && !this.store.pendingReceipts(terminal.id).some(({ intent }) => intent === "stop")))) {
        this.store.conversations.moveHandoff(terminal.id, "terminal");
      }
    }
    this.updateAgent(updated);
    this.settle(updated, true);
  }

  finishUnconfirmed(terminalId: string, reason: "start_unconfirmed" | "start_failed" = "start_unconfirmed") {
    const terminal = this.store.get("terminal", terminalId);
    if (terminal && this.wasUnconfirmedStart(terminal)) this.end(terminal, reason);
  }

  failHandoffStart(
    terminalId: string, receipt: Receipt = { status: "rejected", code: "UNAVAILABLE" },
    reason: "start_failed" | "start_unconfirmed" = "start_failed",
  ) {
    for (const pending of this.store.pendingReceipts(terminalId)) {
      if (pending.intent === "start") {
        this.store.saveReceipt({ ...pending, receipt: { ...receipt, result: pending.receipt.result } });
      }
    }
    const terminal = this.store.get("terminal", terminalId);
    if (terminal) this.end(terminal, reason);
    this.store.conversations.endHandoff(terminalId);
  }

  markHandoffUncertain(terminalId: string) {
    const terminal = this.store.get("terminal", terminalId);
    if (terminal) this.markUnavailable(terminal);
  }

  observeAgent(agentId: string, generation: string, candidate: Status) {
    const checked = v.safeParse(StatusSchema, candidate);
    if (!checked.success) return;
    const terminal = this.store.terminalForAgent(agentId);
    const agent = this.store.get("agent", agentId);
    if (!terminal || !agent || terminal.holderEpoch !== generation || terminal.lifecycle !== "running" ||
        agent.status.observedAt > candidate.observedAt || candidate.value === "exited") return;
    this.store.write(() => this.store.put({ entity: "agent", value: { ...agent, status: checked.output } }));
  }

  private isOlder(inventory: HolderInventory) {
    return this.confirmed?.epoch === inventory.epoch && this.confirmed.seq > inventory.seq;
  }

  private reconnect() {
    if (this.closed || this.timer) return;
    this.unwatch?.();
    this.unwatch = undefined;
    const delay = Math.floor(this.retryDelay * (0.5 + Math.random() * 0.5));
    this.retryDelay = Math.min(MAX_RETRY_MS, this.retryDelay * 2);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.start();
    }, delay);
    this.timer.unref();
  }

  private reconcile(
    terminal: Terminal, observed: HolderDescriptor | undefined, live: HolderInventory | undefined,
    recoverPending: boolean,
  ) {
    const handoff = this.store.conversations.terminalHandoff(terminal.id);
    if (handoff) {
      if (observed && matchingDescriptor(observed, terminal) &&
          observed.cwd === this.store.get("worktree", terminal.worktreeId)?.root) {
        return this.apply(terminal, observed);
      }
      // Opening may still have an SDK owner. A spawn in flight may not yet appear in inventory.
      if (handoff.stage === "opening") return;
      if (!observed && live?.epoch === terminal.holderEpoch && !this.inFlightStarts.has(terminal.id) &&
          (terminal.spawnOrdinal <= live.admittedThrough || recoverPending)) {
        // The holder may still admit the spawn; a late row is then stopped as unconfirmed.
        this.failHandoffStart(terminal.id, undefined, "start_unconfirmed");
      } else if (!this.inFlightStarts.has(terminal.id) || observed) {
        this.markUnavailable(terminal);
      }
      return;
    }
    if (observed && matchingDescriptor(observed, terminal)) return this.apply(terminal, observed);
    if (!live) {
      this.markUnavailable(terminal);
    } else if (terminal.holderEpoch !== live.epoch) {
      this.end(terminal, "holder_lost");
    } else if ((terminal.spawnOrdinal <= live.admittedThrough && !this.inFlightStarts.has(terminal.id)) ||
        (recoverPending && this.store.pendingReceipts(terminal.id).length)) {
      this.end(terminal, this.wasUnconfirmedStart(terminal) ? "start_unconfirmed" : "inventory_missing");
    }
  }

  private wasUnconfirmedStart(terminal: Terminal): boolean {
    return (terminal.lifecycle === "starting" || terminal.lifecycle === "unknown") &&
      !this.queuedStarts.has(terminal.id) &&
      this.store.pendingReceipts(terminal.id).some(({ intent }) => intent === "start");
  }

  private recover(terminal: Terminal | undefined) {
    if (terminal) this.store.put({ entity: "terminal", value: terminal });
  }

  private markUnavailable(terminal: Terminal) {
    if (terminal.lifecycle === "unknown") return;
    const updated: Terminal = { ...terminal, lifecycle: "unknown" };
    this.store.put({ entity: "terminal", value: updated });
    this.updateAgent(updated);
  }

  private end(terminal: Terminal, reason: NonNullable<Exit["reason"]>) {
    const exit = { observedAt: new Date().toISOString(), reason };
    const updated: Terminal = { ...terminal, lifecycle: "exited", exit };
    this.store.put({ entity: "terminal", value: updated });
    this.updateAgent(updated);
    this.settle(updated, false);
  }

  private updateAgent(terminal: Terminal) {
    if (!terminal.agentId) return;
    const agent = this.store.get("agent", terminal.agentId);
    if (!agent) return;
    const observedAt = terminal.exit?.observedAt ?? new Date().toISOString();
    if (terminal.lifecycle === "exited") {
      this.store.expireAgentRequests(agent.id);
      const status: Status = { value: "exited", source: "lifecycle", observedAt,
        ...(terminal.exit?.reason === "holder_lost" ? { reason: "holder_lost" as const } : {}) };
      this.store.put({ entity: "agent", value: { ...agent, status, activeTurnId: undefined } });
      if (agent.role === SETUP_ROLE) {
        const session = this.store.get("session", terminal.sessionId);
        if (session && !session.closedAt) {
          this.store.put({ entity: "session", value: { ...session, closedAt: observedAt, updatedAt: observedAt } });
        }
      }
    } else if (agent.status.value === "exited" ||
        (terminal.lifecycle === "unknown" && agent.status.reason !== "holder_unavailable")) {
      const status: Status = { value: "unknown", source: "lifecycle", observedAt,
        ...(terminal.lifecycle === "unknown" ? { reason: "holder_unavailable" as const } : {}) };
      this.store.put({ entity: "agent", value: { ...agent, status } });
    }
  }

  private settle(terminal: Terminal, confirmed: boolean) {
    for (const pending of this.store.pendingReceipts(terminal.id)) {
      if (pending.intent === "stop" && terminal.lifecycle !== "exited") continue;
      if (pending.intent === "start" && confirmed && terminal.lifecycle === "starting") continue;
      const applied = pending.intent === "stop" || confirmed;
      const unsent = !applied && this.queuedStarts.has(terminal.id);
      const status = applied ? "applied" : unsent ? "rejected" : "outcome_unknown";
      this.store.saveReceipt({ ...pending, receipt: { status,
        code: applied ? undefined : unsent ? "UNAVAILABLE" : "OUTCOME_UNKNOWN",
        result: pending.receipt.result,
      } });
    }
  }
}

function orphanTerminal(observed: HolderDescriptor, store: StateStore): Terminal | undefined {
  if (store.sessionCount() >= 32 || store.activeTerminals().length >= 32) return undefined;
  const session = createSession(store, observed.cwd, observed.cwd, "Recovered terminal");
  return {
    id: observed.terminalId, holderEpoch: observed.holderEpoch, spawnOrdinal: observed.spawnOrdinal,
    name: observed.name, sessionId: session.id, worktreeId: session.worktreeId, grid: observed.grid,
    createdAt: observed.startedAt, lifecycle: observed.lifecycle === "draining" ? "stopping" : observed.lifecycle,
  };
}
