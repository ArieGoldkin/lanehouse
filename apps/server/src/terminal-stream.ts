import { safeParse } from "valibot";
import {
  encodeTerminalOutput, ExitSchema, GridSchema, type ClientMessage, type ServerMessage,
} from "../../../packages/contracts/src/index.ts";
import { HolderFault, type HolderAttachment, type HolderProjection, type HolderRecord, type TerminalTarget } from "./holder.ts";
import type { WireSink } from "./state-feed.ts";

const TERMINAL_CREDIT = 256 * 1024;
const STALL_MS = 5000;
const SUBSCRIPTION_CAP = 32;
type Attach = Extract<ClientMessage, { type: "terminal.attach" }>;
type ResyncReason = Extract<ServerMessage, { type: "terminal.resync" }>["reason"];
type TerminalSink = WireSink & { binary(frame: Uint8Array): number };
type Subscription = {
  id: number;
  target: TerminalTarget;
  attachment: HolderAttachment;
  wantedControl: boolean;
  wakeControl: () => void;
  needsRedraw: boolean;
  acked: number;
  sent: number;
  live: boolean;
  controlled: boolean;
  exiting: boolean;
  outstanding: { seq: number; bytes: number }[];
  waiting?: number;
};

export class TerminalLeases {
  private readonly controllers = new Map<string, Subscription>();
  private readonly waiting = new Map<string, Set<Subscription>>();

  request(subscription: Subscription) {
    const key = targetKey(subscription.target);
    const queue = this.waiting.get(key) ?? new Set<Subscription>();
    queue.add(subscription);
    this.waiting.set(key, queue);
  }

  acquire(subscription: Subscription) {
    const key = targetKey(subscription.target);
    if (this.controllers.has(key)) return false;
    const queue = this.waiting.get(key);
    if (queue?.values().next().value !== subscription) return false;
    queue.delete(subscription);
    if (!queue.size) this.waiting.delete(key);
    this.controllers.set(key, subscription);
    return true;
  }

  owns(subscription: Subscription) {
    return this.controllers.get(targetKey(subscription.target)) === subscription;
  }

  release(subscription: Subscription) {
    const key = targetKey(subscription.target);
    if (this.owns(subscription)) this.controllers.delete(key);
    const queue = this.waiting.get(key);
    queue?.delete(subscription);
    if (!queue?.size) this.waiting.delete(key);
    else if (!this.controllers.has(key)) queue.values().next().value?.wakeControl();
  }
}

export class TerminalDelivery {
  private readonly subscriptions = new Map<number, Subscription>();
  private readonly attaching = new Set<string>();
  private id = 0;
  private bytes = 0;
  private running?: Promise<void>;
  private requested = false;
  private closed = false;

  constructor(
    private readonly holder: HolderProjection,
    private readonly leases: TerminalLeases,
    private readonly sink: TerminalSink,
    private readonly clock = () => performance.now(),
  ) {}

  async attach(frame: Attach) {
    const port = this.holder.port;
    const terminal = this.holder.terminal(frame);
    if (!port || this.holder.current()?.epoch !== frame.holderEpoch) return this.error("UNAVAILABLE");
    if (!terminal) return this.error("NOT_FOUND");
    const target = { terminalId: frame.terminalId, holderEpoch: frame.holderEpoch };
    const key = targetKey(target);
    if (this.id >= 0xffff_ffff || this.attaching.size + this.subscriptions.size >= SUBSCRIPTION_CAP ||
        this.attaching.has(key) || [...this.subscriptions.values()].some((sub) => targetKey(sub.target) === key)) {
      return this.error("CAPACITY");
    }

    this.attaching.add(key);
    try {
      const attachment = await port.attach(target, frame.afterSeq, () => { void this.pump(); });
      if (this.closed || this.holder.current()?.epoch !== target.holderEpoch ||
          !validAttachment(attachment, frame.afterSeq)) {
        attachment.detach();
        if (!this.closed) this.error("UNAVAILABLE");
        return;
      }
      this.installSubscription(target, attachment, frame.access === "control", frame.afterSeq === undefined || attachment.reset);
    } catch {
      if (!this.closed) this.error("UNAVAILABLE");
    } finally {
      this.attaching.delete(key);
    }
    await this.pump();
  }

  ack(id: number, seq: number) {
    const sub = this.subscriptions.get(id);
    if (!sub || seq <= sub.acked) return;
    if (seq > sub.sent) {
      this.sink.close(1008, "Invalid terminal acknowledgement");
      return;
    }
    try {
      sub.attachment.ack(seq);
    } catch {
      this.retire(sub, "unavailable");
      return;
    }
    sub.acked = seq;
    while (sub.outstanding[0] && sub.outstanding[0].seq <= seq) this.bytes -= sub.outstanding.shift()!.bytes;
    sub.waiting = sub.outstanding.length ? this.clock() : undefined;
    void this.pump();
  }

  detach(id: number) {
    const sub = this.subscriptions.get(id);
    if (!sub) return;
    this.subscriptions.delete(id);
    this.leases.release(sub);
    for (const frame of sub.outstanding) this.bytes -= frame.bytes;
    sub.outstanding.length = 0;
    try { sub.attachment.detach(); } catch { /* The holder may already be disconnected. */ }
  }

  canControl(target: TerminalTarget, id: number) {
    const sub = this.subscriptions.get(id);
    return !!sub?.live && sub.controlled && !sub.exiting && targetKey(target) === targetKey(sub.target) && this.leases.owns(sub) &&
      this.holder.current()?.epoch === target.holderEpoch && this.holder.terminal(target)?.lifecycle === "running";
  }

  close() {
    this.closed = true;
    for (const id of this.subscriptions.keys()) this.detach(id);
  }

  pump(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.requested = true;
    return this.running ??= Promise.resolve().then(async () => {
      while (this.requested && !this.closed) {
        this.requested = false;
        for (const sub of this.subscriptions.values()) {
          if (await this.step(sub)) this.requested = true;
        }
      }
    }).finally(() => { this.running = undefined; });
  }

  private installSubscription(target: TerminalTarget, attachment: HolderAttachment, wantedControl: boolean, fresh: boolean) {
    const id = ++this.id;
    const { afterSeq, firstAvailableSeq, throughSeq, grid, reset, truncated } = attachment;
    const sub: Subscription = {
      id, target, attachment, wantedControl, needsRedraw: fresh && truncated, sent: afterSeq, acked: afterSeq,
      live: false, controlled: false, exiting: false, outstanding: [], wakeControl: () => { void this.pump(); },
    };
    this.subscriptions.set(id, sub);
    if (!this.sink.send({ type: "terminal.attached", ...target, subscriptionId: id,
      firstAvailableSeq, afterSeq, throughSeq, grid, reset, truncated })) {
      this.detach(id);
      this.sink.close(1013, "Terminal control delivery stalled");
    }
  }

  private async step(sub: Subscription): Promise<boolean> {
    if (this.closed) return false;
    const epoch = this.holder.current()?.epoch;
    if (epoch !== sub.target.holderEpoch) {
      this.retire(sub, epoch ? "holder_lost" : "unavailable");
      return false;
    }
    if (sub.waiting !== undefined && this.clock() - sub.waiting >= STALL_MS) {
      this.retire(sub, "slow");
      return false;
    }
    if (!sub.live && sub.sent >= sub.attachment.throughSeq) {
      try {
        if (sub.attachment.replayReady?.() === false) return false;
      } catch (error) {
        this.retire(sub, streamFault(error));
        return false;
      }
      return this.finishReplay(sub);
    }
    if (sub.live && !sub.exiting && sub.wantedControl && !this.leases.owns(sub)) {
      const granted = await this.grantControl(sub);
      if (!this.active(sub)) return false;
      if (granted && !this.sink.send({ type: "terminal.control", subscriptionId: sub.id, control: true })) {
        this.retire(sub, "slow");
        return false;
      }
    }
    if (sub.exiting || this.bytes >= TERMINAL_CREDIT) return false;
    try {
      const [next] = await sub.attachment.read(sub.sent, 1);
      if (!next || !this.active(sub)) return false;
      if (next.seq !== sub.sent + 1) {
        this.retire(sub, "gap");
        return false;
      }
      return this.deliver(sub, next);
    } catch (error) {
      if (this.active(sub)) this.retire(sub, streamFault(error));
      return false;
    }
  }

  private deliver(sub: Subscription, record: HolderRecord): boolean {
    const frame = terminalFrame(sub.id, record);
    const size = frame instanceof Uint8Array ? frame.byteLength : Buffer.byteLength(JSON.stringify(frame));
    if (this.bytes + size > TERMINAL_CREDIT) return false;
    const sent = frame instanceof Uint8Array ? this.sink.binary(frame) : this.sink.send(frame);
    sub.waiting ??= this.clock();
    if (!sent) return false;
    this.bytes += sent;
    sub.outstanding.push({ seq: record.seq, bytes: sent });
    sub.sent = record.seq;
    if (record.kind === "exit") {
      sub.exiting = true;
      this.leases.release(sub);
    }
    return true;
  }

  private async finishReplay(sub: Subscription) {
    if (sub.acked < sub.attachment.throughSeq) return false;
    const control = sub.wantedControl && !sub.exiting && await this.grantControl(sub);
    if (!this.active(sub)) return false;
    if (!this.sink.send({ type: "terminal.live", subscriptionId: sub.id,
      throughSeq: sub.attachment.throughSeq, control })) {
      this.retire(sub, "slow");
      return false;
    }
    sub.live = true;
    return true;
  }

  private async grantControl(sub: Subscription) {
    this.leases.request(sub);
    if (this.holder.terminal(sub.target)?.lifecycle !== "running" || !this.leases.acquire(sub)) return false;
    try {
      if (sub.attachment.claimControl && !await sub.attachment.claimControl()) {
        this.leases.release(sub);
        return false;
      }
      if (!this.active(sub)) return false;
      if (sub.needsRedraw) {
        await this.holder.port!.redraw(sub.target);
        sub.needsRedraw = false;
      }
    } catch (error) {
      if (this.active(sub)) this.retire(sub, streamFault(error));
      return false;
    }
    if (!this.active(sub)) return false;
    if (this.holder.terminal(sub.target)?.lifecycle !== "running") {
      this.leases.release(sub);
      return false;
    }
    return sub.controlled = true;
  }

  private active(sub: Subscription) {
    return !this.closed && this.subscriptions.get(sub.id) === sub &&
      this.holder.current()?.epoch === sub.target.holderEpoch;
  }

  private retire(sub: Subscription, reason: ResyncReason) {
    this.detach(sub.id);
    if (!this.sink.send({ type: "terminal.resync", subscriptionId: sub.id, reason })) {
      this.sink.close(1013, "Terminal control delivery stalled");
    }
  }

  private error(code: "UNAVAILABLE" | "NOT_FOUND" | "CAPACITY") {
    if (!this.sink.send({ type: "error", code })) this.sink.close(1013, "Control delivery stalled");
  }
}

function streamFault(error: unknown): ResyncReason {
  if (error instanceof HolderFault && (error.kind === "gap" || error.kind === "slow")) return error.kind;
  return "unavailable";
}

function targetKey(target: TerminalTarget) { return target.holderEpoch + ":" + target.terminalId; }

function validAttachment(attachment: HolderAttachment, requested: number | undefined) {
  const { firstAvailableSeq, throughSeq, afterSeq, grid, reset } = attachment;
  const expected = reset || requested === undefined ? firstAvailableSeq - 1 : requested;
  return [firstAvailableSeq, throughSeq, afterSeq].every(Number.isSafeInteger) &&
    firstAvailableSeq > 0 && afterSeq === expected && afterSeq >= firstAvailableSeq - 1 && throughSeq >= afterSeq &&
    safeParse(GridSchema, grid).success;
}

function terminalFrame(subscriptionId: number, record: HolderRecord): Uint8Array | ServerMessage {
  const { seq } = record;
  if (record.kind === "output") return encodeTerminalOutput(subscriptionId, seq, record.bytes);
  if (record.kind === "resize" && safeParse(GridSchema, record.grid).success) {
    return { type: "terminal.resize", subscriptionId, seq, grid: record.grid };
  }
  if (record.kind === "exit" && safeParse(ExitSchema, record.exit).success) {
    return { type: "terminal.exit", subscriptionId, seq, exit: record.exit };
  }
  throw new HolderFault("gap");
}
