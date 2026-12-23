import { expect, test } from "bun:test";
import { Terminal } from "@xterm/headless";
import { Journal } from "../src/journal.ts";
import { applyRecord } from "../scripts/render.ts";

test("replays binary writes before recorded grid changes through the headless renderer", async () => {
  const term = new Terminal({ cols: 8, rows: 8, allowProposedApi: true, scrollback: 0 });
  const journal = new Journal({ cols: 8, rows: 8 });
  const setup = Buffer.from("\x1b[?1049h\x1b[1;12H@\x1b[2;1H青");
  journal.output(setup.subarray(0, -1));
  journal.output(setup.subarray(-1));
  journal.resize({ cols: 12, rows: 8 });
  try {
    for (let seq = 1; seq <= journal.head; seq++) await applyRecord(term, journal.get(seq)!);
    expect(term.buffer.active.type).toBe("alternate");
    expect(term.buffer.active.getLine(0)?.translateToString(true).indexOf("@")).toBe(7);
    expect(term.buffer.active.getLine(1)?.translateToString(true)).toBe("青");
    expect(term.cols).toBe(12);
  } finally { term.dispose(); }
});
