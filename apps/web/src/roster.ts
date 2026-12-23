import type { ClientMessage, Cursor, Entity, ServerMessage } from "@lanehouse/contracts";

type StateFrame = Extract<ServerMessage, { type: `state.${string}` }>;
type Snapshot = { id: string; cursor: Cursor; rows: Map<string, Entity>; parts: number };

export class Roster {
  rows: ReadonlyMap<string, Entity> = new Map();
  cursor?: Cursor;
  private snapshot?: Snapshot;

  clear() {
    this.rows = new Map();
    this.reset();
  }

  disconnected() {
    this.snapshot = undefined;
  }

  apply(frame: StateFrame): ClientMessage | undefined {
    switch (frame.type) {
      case "state.reset":
        this.reset();
        return;
      case "state.snapshot.begin":
        this.snapshot = { id: frame.snapshotId, cursor: frame.cursor, rows: new Map(), parts: 0 };
        this.cursor = undefined;
        return;
      case "state.snapshot.part":
        return this.stage(frame);
      case "state.snapshot.end":
        return this.commit(frame);
      case "state.change":
        return this.change(frame);
      case "state.ready":
        if (this.snapshot || this.cursor?.streamId !== frame.cursor.streamId ||
            this.cursor.afterSeq !== frame.cursor.afterSeq) throw new Error("State cut mismatch");
    }
  }

  private reset() {
    this.cursor = undefined;
    this.snapshot = undefined;
  }

  private stage(frame: Extract<StateFrame, { type: "state.snapshot.part" }>): ClientMessage {
    const snapshot = this.snapshot;
    if (snapshot?.id !== frame.snapshotId || snapshot.parts !== frame.part) {
      throw new Error("Snapshot part out of order");
    }
    for (const row of frame.rows) snapshot.rows.set(key(row.entity, row.value.id), row);
    snapshot.parts += 1;
    return { type: "state.snapshot.ack", snapshotId: frame.snapshotId, part: frame.part };
  }

  private commit(frame: Extract<StateFrame, { type: "state.snapshot.end" }>): ClientMessage {
    const snapshot = this.snapshot;
    if (snapshot?.id !== frame.snapshotId || snapshot.parts !== frame.parts) {
      throw new Error("Incomplete snapshot");
    }
    this.rows = snapshot.rows;
    this.cursor = snapshot.cursor;
    this.snapshot = undefined;
    return acknowledge(snapshot.cursor);
  }

  private change(frame: Extract<StateFrame, { type: "state.change" }>): ClientMessage | undefined {
    const cursor = this.cursor;
    if (!cursor || frame.seq > cursor.afterSeq + 1) throw new Error("State sequence gap");
    if (frame.seq <= cursor.afterSeq) return;
    const rows = new Map(this.rows);
    for (const change of frame.changes) {
      if (change.kind === "remove") rows.delete(key(change.entity, change.id));
      else rows.set(key(change.row.entity, change.row.value.id), change.row);
    }
    this.rows = rows;
    this.cursor = { streamId: cursor.streamId, afterSeq: frame.seq };
    return acknowledge(this.cursor);
  }
}

function key(entity: Entity["entity"], id: string) {
  return `${entity}:${id}`;
}

function acknowledge(cursor: Cursor): ClientMessage {
  return { type: "state.ack", streamId: cursor.streamId, seq: cursor.afterSeq };
}
