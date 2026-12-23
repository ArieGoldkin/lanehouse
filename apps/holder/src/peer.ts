import { timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";
import {
  CONTROL_WINDOW, FrameReader, HEARTBEAT_MS, MAX_IN_FLIGHT, MAX_INVENTORY_ROWS, OUTPUT_WINDOW, RPC_TIMEOUT_MS,
  decodeBytes, encodeFrame, isInteger, isObject, isToken, readRequest, selectVersion,
  type ErrorCode, type Grid, type JournalFrame, type JournalRecord, type Replies,
  type Request, type StreamFrame, type TerminalDescriptor,
} from "../../../packages/contracts/src/holder.ts";
import { HolderError, Registry, type Session } from "./registry.ts";

type Credit = { size: number; pending: boolean; detached: boolean };
type Subscription = {
  id: number;
  session: Session;
  next: number;
  acked: number;
  cut: number;
  sentLive: boolean;
  truncated: boolean;
  progressedAt: number;
  credit: Map<number, Credit>;
  outstandingBytes: number;
};
type InventoryDelivery = {
  seq: number;
  items: TerminalDescriptor[];
  next: number;
  ready: boolean;
  changes: StreamFrame[];
};

const CONTROL_OPS = new Set(["ping", "ack", "detach", "drain"]);
const MAX_SUBSCRIPTIONS = 1024;
const MAX_STAGED_CHANGES = 128;
const SUBSCRIPTION_WINDOW = 128 * 1024;

export class Peer {
  private readonly subscriptions = new Map<number, Subscription>();
  private authenticated = false;
  private minor = 0;
  private closing = false;
  private pending = 0;
  private lastReqId = 0;
  private nextSubscription = 0;
  private lastActivity = performance.now();
  private controlBytes = 0;
  private outputBytes = 0;
  private orphanBytes = 0;
  private roundRobin = 0;
  private inventory?: InventoryDelivery;
  private watching = false;

  constructor(
    private readonly socket: Socket,
    private readonly registry: Registry,
    private readonly token: string,
    private readonly schedule: () => void,
    private readonly shutdown: () => void,
    closed: () => void,
  ) {
    const reader = new FrameReader((value) => this.receive(value));
    socket.on("data", (data) => {
      try { reader.push(typeof data === "string" ? Buffer.from(data) : data); } catch { this.destroy(); }
    });
    socket.on("error", () => this.destroy());
    socket.on("close", () => { this.destroy(); closed(); });
  }

  destroy(): void {
    this.closing = true;
    this.socket.destroy();
    for (const subscription of this.subscriptions.values()) this.detach(subscription);
  }

  finish(): void {
    this.closing = true;
    this.socket.end();
    const socket = this.socket;
    const deadline = setTimeout(() => socket.destroy(), 200);
    deadline.unref();
    socket.once("close", () => clearTimeout(deadline));
  }

  check(now: number): void {
    if (this.closing) return;
    if (now - this.lastActivity >= HEARTBEAT_MS * (this.authenticated ? 3 : 1)) {
      this.destroy();
      return;
    }
    for (const sub of this.subscriptions.values()) {
      if (sub.credit.size && now - sub.progressedAt >= RPC_TIMEOUT_MS) this.resync(sub, "stalled");
    }
  }

  publish(frame: StreamFrame): void {
    if (!this.watching || this.closing) return;
    if (!this.inventory) {
      this.control(frame);
      return;
    }
    if (this.inventory.changes.length < MAX_STAGED_CHANGES) {
      this.inventory.changes.push(frame);
    } else {
      this.inventory = undefined;
      this.watching = false;
      this.control({ type: "inventory-resync" });
    }
    this.schedule();
  }

  drain(): void {
    if (this.closing) return;
    this.drainInventory();
    const subscriptions = [...this.subscriptions.values()];
    for (let pass = 0; pass < 64 && subscriptions.length; pass++) {
      let progressed = false;
      for (let i = 0; i < subscriptions.length; i++) {
        const index = (this.roundRobin + i) % subscriptions.length;
        const sub = subscriptions[index]!;
        if (this.subscriptions.has(sub.id) && this.sendNext(sub)) {
          this.roundRobin = (index + 1) % subscriptions.length;
          progressed = true;
          break;
        }
      }
      if (!progressed) return;
    }
    if (subscriptions.length) this.schedule();
  }

  private receive(value: unknown): void {
    if (this.closing) return;
    if (!isObject(value) || !isInteger(value.reqId, this.lastReqId + 1)) {
      this.destroy();
      return;
    }
    const reqId = value.reqId;
    this.lastReqId = reqId;
    if (!isToken(value.token) || !timingSafeEqual(Buffer.from(value.token, "hex"), Buffer.from(this.token, "hex"))) {
      this.error(reqId, "UNAUTHORIZED");
      this.finish();
      return;
    }
    let request: Request;
    try { request = readRequest(value); } catch {
      this.error(reqId, "INVALID_REQUEST");
      return;
    }
    if (request.op === "hello") {
      this.hello(request);
      return;
    }
    if (!this.authenticated) {
      this.error(reqId, "UNAUTHORIZED");
      this.finish();
      return;
    }
    this.lastActivity = performance.now();
    if (this.pending >= MAX_IN_FLIGHT - (CONTROL_OPS.has(request.op) ? 0 : 1)) {
      this.error(reqId, "BUSY");
      return;
    }
    this.pending++;
    void this.respond(request);
  }

  private hello(request: Request<"hello">): void {
    if (this.authenticated) { this.error(request.reqId, "INVALID_REQUEST"); return; }
    const version = selectVersion(request.versions);
    if (!version) {
      this.error(request.reqId, "UNSUPPORTED_VERSION");
      this.finish();
      return;
    }
    this.authenticated = true;
    this.minor = version.minor;
    this.lastActivity = performance.now();
    this.success(request.reqId, { version, epoch: this.registry.epoch, pid: process.pid });
  }

  private async respond(request: Exclude<Request, Request<"hello">>): Promise<void> {
    try {
      const result = await this.route(request);
      this.success(request.reqId, result);
      this.schedule();
      if (request.op === "drain" && request.action === "shutdown") this.shutdown();
    } catch (error) {
      this.error(request.reqId, error instanceof HolderError ? error.code : "PTY_FAILED");
    } finally {
      this.pending--;
    }
  }

  private route(request: Exclude<Request, Request<"hello">>): unknown {
    switch (request.op) {
      case "ping": return null;
      case "inventory": return this.startInventory(request.watch);
      case "spawn": {
        const { reqId: _req, token: _token, op: _op, ...spec } = request;
        return this.registry.spawn(spec);
      }
      case "attach": return this.attach(request);
      case "claim": return this.claim(request.subscriptionId);
      case "ack": return this.ack(request.subscriptionId, request.seq);
      case "detach": {
        const sub = this.subscriptions.get(request.subscriptionId);
        if (sub) this.detach(sub);
        else if (request.subscriptionId > this.nextSubscription) throw new HolderError("NOT_FOUND");
        return null;
      }
      case "input": return this.input(request);
      case "resize": return this.registry.resize(this.controller(request.subscriptionId).session, request.grid);
      case "signal": {
        const pty = this.registry.running(this.controller(request.subscriptionId).session);
        if (!pty.signal(request.signal)) throw new HolderError("PTY_FAILED");
        return null;
      }
      case "redraw": return this.redraw(request.subscriptionId);
      case "stop": return this.registry.stop(this.registry.get(request), request.close);
      case "drain": return this.maintenance(request.action);
      case "diagnostics": return this.diagnostics();
    }
  }

  private input(request: Request<"input">): Replies["input"] {
    const sub = this.controller(request.subscriptionId);
    if (!sub.sentLive || sub.acked < sub.cut) throw new HolderError("BUSY");
    return { written: this.registry.running(sub.session).input(decodeBytes(request.data, request.bytes)) };
  }

  private maintenance(action: Request<"drain">["action"]): Replies["drain"] {
    if (action === "begin") this.registry.beginDrain();
    if (action === "cancel") this.registry.cancelDrain();
    if (action === "shutdown") this.registry.requestShutdown();
    return { active: this.registry.active, draining: this.registry.draining };
  }

  private diagnostics(): Replies["diagnostics"] {
    let journalBytes = 0;
    let journalRecords = 0;
    for (const { journal } of this.registry.sessions.values()) {
      journalBytes += journal.byteLength;
      journalRecords += journal.size;
    }
    return {
      ...this.registry.diagnostics, active: this.registry.active, exited: this.registry.ended.size,
      journalBytes, journalRecords,
    };
  }

  private startInventory(watch: boolean): Replies["inventory"] {
    if (this.inventory) throw new HolderError("BUSY");
    const baseline = this.registry.baseline();
    const items = this.registry.all();
    if (items.length > MAX_INVENTORY_ROWS) throw new HolderError("CAPACITY");
    this.watching = watch;
    this.inventory = { seq: baseline.seq, items, next: 0, ready: false, changes: [] };
    return baseline;
  }

  private drainInventory(): void {
    const inventory = this.inventory;
    if (!inventory) return;
    while (inventory.next < inventory.items.length) {
      const descriptor = inventory.items[inventory.next]!;
      if (!this.tryControl({ type: "inventory-item", descriptor })) return;
      inventory.next++;
    }
    if (!inventory.ready) {
      if (!this.tryControl({ type: "inventory-ready", seq: inventory.seq })) return;
      inventory.ready = true;
    }
    while (inventory.changes.length) {
      if (!this.tryControl(inventory.changes[0]!)) return;
      inventory.changes.shift();
    }
    this.inventory = undefined;
  }

  private attach(request: Request<"attach">): Replies["attach"] {
    const session = this.registry.get(request);
    if (this.subscriptions.size >= MAX_SUBSCRIPTIONS) throw new HolderError("BUSY");
    const cut = session.journal.cut(request.afterSeq);
    if (!cut) throw new HolderError("BAD_CURSOR");
    const subscription: Subscription = {
      id: ++this.nextSubscription, session, next: cut.startSeq, acked: cut.startSeq - 1,
      cut: cut.throughSeq, truncated: cut.truncated, sentLive: false,
      progressedAt: performance.now(), credit: new Map(), outstandingBytes: 0,
    };
    this.subscriptions.set(subscription.id, subscription);
    const control = request.control && !session.controller && session.descriptor.lifecycle === "running";
    if (control) session.controller = subscription;
    if (cut.truncated) this.registry.diagnostics.truncations++;
    return { ...cut, subscriptionId: subscription.id, control };
  }

  private subscription(id: number): Subscription {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new HolderError("NOT_FOUND");
    return sub;
  }

  private claim(id: number): Replies["claim"] {
    if (this.minor < 1) throw new HolderError("INVALID_REQUEST");
    const sub = this.subscription(id);
    const session = sub.session;
    if (!sub.sentLive || sub.acked < sub.cut || session.descriptor.lifecycle !== "running" ||
        (session.controller && session.controller !== sub)) return { control: false };
    session.controller = sub;
    return { control: true };
  }

  private controller(id: number): Subscription {
    const sub = this.subscription(id);
    if (sub.session.controller !== sub) throw new HolderError("NOT_CONTROLLER");
    return sub;
  }

  private ack(id: number, seq: number): null {
    const sub = this.subscription(id);
    if (seq >= sub.next) throw new HolderError("BAD_CURSOR");
    if (seq <= sub.acked) return null;
    for (const [sent, credit] of sub.credit) {
      if (sent > seq) break;
      sub.credit.delete(sent);
      this.release(sub, credit);
    }
    sub.acked = seq;
    sub.progressedAt = performance.now();
    return null;
  }

  private redraw(id: number): Replies["redraw"] {
    const sub = this.subscription(id);
    if (!sub.truncated || !sub.sentLive || sub.acked < sub.cut) return { accepted: false };
    const accepted = this.registry.redraw(sub.session, (grid: Grid) => {
      if (this.subscriptions.has(id)) this.control({ type: "redraw-failed", ...this.streamKey(sub), grid });
    });
    return { accepted };
  }

  private detach(sub: Subscription): void {
    this.subscriptions.delete(sub.id);
    if (sub.session.controller === sub) sub.session.controller = null;
    for (const credit of sub.credit.values()) this.release(sub, credit);
    sub.credit.clear();
  }

  private release(sub: Subscription, credit: Credit): void {
    sub.outstandingBytes -= credit.size;
    this.outputBytes -= credit.size;
    credit.detached = true;
    if (credit.pending) this.orphanBytes += credit.size;
  }

  private resync(sub: Subscription, reason: "gap" | "stalled" | "closed"): true {
    this.detach(sub);
    this.registry.diagnostics.resyncs++;
    this.control({ type: "resync", ...this.streamKey(sub), reason });
    return true;
  }

  private streamKey(sub: Subscription) {
    return { subscriptionId: sub.id, terminalId: sub.session.descriptor.terminalId, epoch: this.registry.epoch };
  }

  private sendNext(sub: Subscription): boolean {
    const { session, next } = sub;
    const retained = this.registry.sessions.get(session.descriptor.terminalId) === session;
    if (!retained) return this.resync(sub, "closed");
    if (next < session.journal.firstAvailableSeq) return this.resync(sub, "gap");
    if (!sub.sentLive && next > sub.cut) {
      if (!this.tryControl({ type: "live", ...this.streamKey(sub), throughSeq: sub.cut })) return false;
      sub.sentLive = true;
      return true;
    }
    const record = session.journal.get(next);
    if (!record) return false;
    const bytes = encodeFrame(this.toFrame(sub, record));
    if (sub.outstandingBytes + bytes.byteLength > SUBSCRIPTION_WINDOW ||
        this.outputBytes + this.orphanBytes + bytes.byteLength > OUTPUT_WINDOW) return false;
    const credit = { size: bytes.byteLength, pending: true, detached: false };
    if (sub.credit.size === 0) sub.progressedAt = performance.now();
    sub.credit.set(next, credit);
    sub.next++;
    sub.outstandingBytes += credit.size;
    this.outputBytes += credit.size;
    this.registry.diagnostics.peakOutstandingBytes = Math.max(
      this.registry.diagnostics.peakOutstandingBytes, this.outputBytes + this.orphanBytes,
    );
    this.socket.write(bytes, () => {
      credit.pending = false;
      if (credit.detached) { this.orphanBytes -= credit.size; this.schedule(); }
    });
    return true;
  }

  private toFrame(sub: Subscription, record: JournalRecord): JournalFrame {
    const key = { type: "terminal" as const, ...this.streamKey(sub) };
    if (record.kind !== "output") return { ...key, ...record };
    return {
      ...key, seq: record.seq, kind: "output", bytes: record.data.byteLength,
      data: Buffer.from(record.data.buffer, record.data.byteOffset, record.data.byteLength).toString("base64"),
    };
  }

  private success(reqId: number, value: unknown): void {
    this.control({ type: "response", reqId, ok: true, value });
  }

  private error(reqId: number, code: ErrorCode): void {
    this.control({ type: "response", reqId, ok: false, code });
  }

  private tryControl(frame: unknown): boolean {
    if (this.closing) return false;
    const bytes = encodeFrame(frame);
    if (this.controlBytes + bytes.byteLength > CONTROL_WINDOW) return false;
    this.controlBytes += bytes.byteLength;
    this.socket.write(bytes, () => { this.controlBytes -= bytes.byteLength; this.schedule(); });
    return true;
  }

  private control(frame: unknown): void {
    if (!this.tryControl(frame)) this.destroy();
  }
}
