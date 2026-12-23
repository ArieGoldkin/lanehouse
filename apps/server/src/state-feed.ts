import { CONTROL_FRAME_BYTES, type Cursor, type Entity, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import type { StateStore } from "./store.ts";

const PART_BYTES = 12 * 1024;
const SNAPSHOT_BYTES = 2 * 1024 * 1024;
const REPLAY_BYTES = 1024 * 1024;
const REPLAY_BATCHES = 1000;
const STALL_MS = 5000;
type ResetReason = Extract<ServerMessage, { type: "state.reset" }>["reason"];
export type WireSink = {
  send(frame: ServerMessage): number;
  close(code: number, reason: string): void;
};

type Snapshot = {
  id: string;
  parts: Entity[][];
  sentParts: number;
  ackedParts: number;
  begun: boolean;
  ended: boolean;
};

export class StateDelivery {
  ready = false;
  private streamId: string | undefined;
  private cut = 0;
  private sent = 0;
  private acked = 0;
  private initialAcknowledged = false;
  private snapshot: Snapshot | undefined;
  private reset: ResetReason | undefined;
  private waitingSince: number | undefined;
  private readonly inFlight: { seq: number; bytes: number }[] = [];
  private inFlightBytes = 0;
  private closed = false;

  constructor(
    private readonly store: StateStore, private readonly sink: WireSink,
    private readonly clock = () => performance.now(),
  ) {}

  start(cursor: Cursor | undefined) {
    const head = this.store.head();
    this.streamId = head.streamId;
    if (cursor) {
      this.reset = this.resetReason(cursor, head);
      if (!this.reset) {
        this.cut = head.seq;
        this.sent = cursor.afterSeq;
        this.acked = cursor.afterSeq;
        this.initialAcknowledged = true;
        this.pump();
        return;
      }
    }
    this.beginSnapshot();
    this.pump();
  }

  ackPart(snapshotId: string, part: number) {
    const current = this.snapshot;
    if (!current || snapshotId !== current.id || part < current.ackedParts) return;
    if (part !== current.ackedParts || part >= current.sentParts) return this.invalidCursor();
    current.ackedParts += 1;
    this.waitingSince = undefined;
    this.pump();
  }

  ack(streamId: string, seq: number) {
    if (!this.streamId || streamId !== this.streamId) return this.invalidCursor();
    if (this.snapshot) {
      if (seq < this.cut) return;
      if (!this.snapshot.ended || seq !== this.cut) return this.invalidCursor();
      this.snapshot = undefined;
      this.initialAcknowledged = true;
      this.waitingSince = undefined;
    } else {
      if (seq > this.sent) return this.invalidCursor();
      if (seq <= this.acked) return;
      while (this.inFlight[0] && this.inFlight[0].seq <= seq) this.inFlightBytes -= this.inFlight.shift()!.bytes;
      this.waitingSince = this.inFlight.length ? this.clock() : undefined;
    }
    this.acked = seq;
    this.pump();
  }

  pump() {
    if (!this.streamId || this.closed) return;
    if (this.waitingSince !== undefined && this.clock() - this.waitingSince >= STALL_MS) {
      return this.close(1013, "State acknowledgement stalled");
    }
    const head = this.store.head();
    const reference = this.snapshot ? this.cut : this.sent;
    if (reference < head.prunedThrough) {
      this.reset = "pruned";
      this.beginSnapshot();
    }
    if (this.reset) {
      if (!this.send({ type: "state.reset", reason: this.reset })) return;
      this.reset = undefined;
    }
    if (this.snapshot) {
      this.pumpSnapshot(this.snapshot);
      return;
    }

    if (!this.ready) {
      if (!this.sendChanges(this.cut)) return;
      if (!this.initialAcknowledged || this.acked < this.cut) return;
      if (!this.send({ type: "state.ready", cursor: this.cursor(this.cut) })) return;
      this.ready = true;
    }
    this.sendChanges(head.seq);
    if (this.sent === head.seq && this.sent === this.acked) this.waitingSince = undefined;
  }

  private beginSnapshot() {
    const { cursor, rows } = this.store.snapshot();
    const parts = splitSnapshot(rows);
    if (!parts) return this.close(1013, "Snapshot exceeds its limit");
    this.ready = false;
    this.initialAcknowledged = false;
    this.streamId = cursor.streamId;
    this.cut = cursor.afterSeq;
    this.sent = this.cut;
    this.acked = this.cut;
    this.inFlight.length = 0;
    this.inFlightBytes = 0;
    this.snapshot = { id: crypto.randomUUID(), parts, sentParts: 0, ackedParts: 0, begun: false, ended: false };
  }

  private pumpSnapshot(snapshot: Snapshot) {
    if (!snapshot.begun) {
      if (!this.send({ type: "state.snapshot.begin", snapshotId: snapshot.id, cursor: this.cursor(this.cut) })) return;
      snapshot.begun = true;
    }
    if (snapshot.ackedParts !== snapshot.sentParts || snapshot.ended) return;
    const part = snapshot.sentParts;
    const rows = snapshot.parts[part];
    if (rows) {
      if (this.send({ type: "state.snapshot.part", snapshotId: snapshot.id, part, rows })) snapshot.sentParts += 1;
    } else {
      snapshot.ended = this.send({ type: "state.snapshot.end", snapshotId: snapshot.id, parts: part }) > 0;
    }
    this.waitingSince ??= this.clock();
  }

  private sendChanges(through: number): boolean {
    if (this.sent >= through) return true;
    const batch = this.store.changes(this.sent, 16, through);
    for (const { seq, changes, bytes } of batch) {
      if (seq !== this.sent + 1) return this.invalidCursor();
      if (this.inFlightBytes + bytes + 64 > CONTROL_FRAME_BYTES) return false;
      const sent = this.send({ type: "state.change", seq, changes });
      if (!sent) return false;
      this.sent = seq;
      this.inFlight.push({ seq, bytes: sent });
      this.inFlightBytes += sent;
      this.waitingSince ??= this.clock();
    }
    return this.sent === through;
  }

  private send(message: ServerMessage) {
    if (this.closed) return 0;
    const bytes = this.sink.send(message);
    if (!bytes) this.waitingSince ??= this.clock();
    return bytes;
  }

  private cursor(afterSeq: number): Cursor {
    return { streamId: this.streamId!, afterSeq };
  }

  private resetReason(cursor: Cursor, head: ReturnType<StateStore["head"]>): ResetReason | undefined {
    if (cursor.streamId !== head.streamId) return "stream_changed";
    if (cursor.afterSeq > head.seq) return "ahead";
    if (cursor.afterSeq < head.prunedThrough) return "pruned";
    if (head.seq - cursor.afterSeq > REPLAY_BATCHES ||
        this.store.changeBytes(cursor.afterSeq, head.seq) > REPLAY_BYTES) return "replay_limit";
  }

  private invalidCursor(): false {
    this.sink.send({ type: "error", code: "INVALID_CURSOR" });
    this.close(1008, "Invalid state acknowledgement");
    return false;
  }

  private close(code: number, reason: string) {
    this.closed = true;
    this.sink.close(code, reason);
  }
}

function splitSnapshot(rows: Entity[]): Entity[][] | undefined {
  let total = 0;
  let bytes = 0;
  let part: Entity[] = [];
  const parts: Entity[][] = [];
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    total += size;
    if (size > PART_BYTES || total > SNAPSHOT_BYTES) return undefined;
    if (bytes + size > PART_BYTES) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(row);
    bytes += size;
  }
  if (part.length) parts.push(part);
  return parts;
}
