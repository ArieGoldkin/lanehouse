import type { Exit, Grid, JournalRecord, ReplayCut } from "../../../packages/contracts/src/holder.ts";

const DEFAULT_LIMITS = { bytes: 1_048_576, records: 4_096 };

export class Journal {
  private readonly records = new Map<number, JournalRecord>();
  private throughSeq = 0;
  private first = 1;
  private bytes = 0;
  private ended = false;

  constructor(private baseGrid: Grid, private readonly limits = DEFAULT_LIMITS) {}

  get firstAvailableSeq() { return this.first; }
  get head() { return this.throughSeq; }
  get byteLength() { return this.bytes; }
  get size() { return this.records.size; }

  get(seq: number): JournalRecord | undefined {
    return this.records.get(seq);
  }

  output(data: Uint8Array): void {
    if (!this.ended) this.append({ kind: "output", seq: this.throughSeq + 1, data });
  }

  resize(grid: Grid): void {
    if (!this.ended) this.append({ kind: "resize", seq: this.throughSeq + 1, grid });
  }

  exit(exit: Exit): void {
    if (this.ended) return;
    this.ended = true;
    this.append({ kind: "exit", seq: this.throughSeq + 1, exit });
  }

  cut(afterSeq?: number): ReplayCut | null {
    if (afterSeq !== undefined && afterSeq > this.throughSeq) return null;
    const reset = afterSeq !== undefined && afterSeq < this.first - 1;
    const fresh = afterSeq === undefined || reset;
    const startSeq = fresh ? this.first : afterSeq + 1;
    let grid = this.baseGrid;
    for (let seq = this.first; seq < startSeq; seq++) {
      const record = this.records.get(seq);
      if (record?.kind === "resize") grid = record.grid;
    }
    return {
      firstAvailableSeq: this.first, throughSeq: this.throughSeq, startSeq, grid,
      reset, truncated: fresh && this.first > 1,
    };
  }

  discard(): void {
    this.records.clear();
    this.bytes = 0;
    this.first = this.throughSeq + 1;
  }

  private append(record: JournalRecord): void {
    this.records.set(record.seq, record);
    this.throughSeq = record.seq;
    if (record.kind === "output") this.bytes += record.data.byteLength;
    while (this.records.size > this.limits.records || this.bytes > this.limits.bytes) {
      const evicted = this.records.get(this.first)!;
      this.records.delete(this.first++);
      if (evicted.kind === "output") this.bytes -= evicted.data.byteLength;
      if (evicted.kind === "resize") this.baseGrid = evicted.grid;
    }
  }
}
