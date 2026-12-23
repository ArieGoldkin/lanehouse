import type { Terminal } from "@xterm/headless";
import { decodeBytes, type JournalFrame, type JournalRecord } from "@lanehouse/contracts/holder";

// Keep the renderer's write callback in the ordered record pipeline. No onData writer is
// installed while replaying, so historic terminal queries cannot send anything to the PTY.
export async function applyRecord(renderer: Terminal, record: JournalFrame | JournalRecord): Promise<void> {
  if (record.kind === "resize") renderer.resize(record.grid.cols, record.grid.rows);
  if (record.kind === "output") {
    const bytes = typeof record.data === "string" && "bytes" in record
      ? decodeBytes(record.data, record.bytes)
      : record.data as Uint8Array;
    await new Promise<void>((resolve) => renderer.write(bytes, resolve));
  }
}
