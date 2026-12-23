import { Terminal } from "@xterm/headless";
import type { Grid, JournalFrame, TerminalKey } from "@lanehouse/contracts/holder";
import { HolderClient } from "@lanehouse/holder-client";
import { applyRecord } from "./render.ts";

export const REDRAW_SHELL = String.raw`
paint() { printf '\033[?1049h\033[2J\033[HFRAME:%s' "$(stty size)"; }
trap paint WINCH
paint
`;

export const WRAP_SHELL = String.raw`
awk 'BEGIN { for (i = 0; i < 18500; i++) printf "%064d", i }'
printf '\r\nWRAP-DONE\r\n'
`;

function top(terminal: Terminal): string {
  return terminal.buffer.active.getLine(0)?.translateToString(true) ?? "";
}

async function wait(check: () => boolean, message: string, milliseconds = 8_000): Promise<void> {
  const deadline = performance.now() + milliseconds;
  do {
    if (check()) return;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(message);
}

async function view(client: HolderClient, key: TerminalKey, control: boolean) {
  let renderer: Terminal | undefined;
  let subscriptionId: number | undefined;
  let live = false;
  let broken = false;
  let tail = "";
  let pipeline = Promise.resolve();
  const grids: Grid[] = [];
  const unsubscribe = client.onFrame((frame) => {
    if (!("terminalId" in frame) || frame.terminalId !== key.terminalId ||
        frame.subscriptionId !== subscriptionId) return;
    if (frame.type === "live") { live = true; return; }
    if (frame.type === "resync") { broken = true; return; }
    if (frame.type !== "terminal") return;
    const record: JournalFrame = frame;
    pipeline = pipeline.then(async () => {
      if (!renderer || broken) return;
      await applyRecord(renderer, record);
      if (record.kind === "resize") grids.push(record.grid);
      if (record.kind === "output") tail = (tail + Buffer.from(record.data, "base64").toString()).slice(-128);
      await client.rpc("ack", { subscriptionId: record.subscriptionId, seq: record.seq });
    }).catch(() => { broken = true; });
  });
  try {
    const cut = await client.rpc("attach", { ...key, control });
    subscriptionId = cut.subscriptionId;
    renderer = new Terminal({ ...cut.grid, allowProposedApi: true, scrollback: 0 });
    await wait(() => live || broken, "Renderer did not reach the replay cut");
    await pipeline;
    if (broken) throw new Error("Renderer lost the replay cut");
    return {
      renderer, cut, grids,
      contains: (value: string) => tail.includes(value),
      lost: () => broken,
      async close() {
        unsubscribe();
        await pipeline;
        renderer?.dispose();
        await client.rpc("detach", { subscriptionId: cut.subscriptionId }).catch(() => {});
      },
    };
  } catch (error) {
    unsubscribe();
    renderer?.dispose();
    if (subscriptionId) await client.rpc("detach", { subscriptionId }).catch(() => {});
    throw error;
  }
}

export async function checkRedraw(client: HolderClient, terminal: TerminalKey, directory: string) {
  const continuous = await view(client, terminal, true);
  let fresh: Awaited<ReturnType<typeof view>> | undefined;
  let stalled: HolderClient | undefined;
  let stalledResync = false;
  try {
    const expected = "FRAME:24 80";
    await wait(() => top(continuous.renderer) === expected, "Initial full-screen fixture did not paint");
    stalled = await HolderClient.connect(directory);
    stalled.onFrame((frame) => { if (frame.type === "resync") stalledResync = true; });
    await stalled.rpc("attach", { ...terminal, control: false });
    await client.input(continuous.cut.subscriptionId, Buffer.from("WRAP\n"));
    await wait(() => continuous.contains("WRAP-DONE") || continuous.lost(), "Full-screen fixture did not wrap");
    if (continuous.lost()) throw new Error("Stalled viewer affected a healthy viewer");
    fresh = await view(client, terminal, false);
    if (!fresh.cut.truncated) throw new Error("Expected a truncated fresh attach");
    const started = performance.now();
    const result = await client.rpc("redraw", { subscriptionId: fresh.cut.subscriptionId });
    if (!result.accepted) throw new Error("Expected a redraw after applied replay");
    const restored = () => fresh?.renderer.cols === 80 && fresh.grids.length === 2 &&
      top(fresh.renderer) === expected && top(continuous.renderer) === expected &&
      fresh.renderer.buffer.active.type === "alternate" && continuous.renderer.buffer.active.type === "alternate";
    await wait(restored, "Responsive full-screen fixture did not restore the same viewport");
    const repaintMs = Math.round(performance.now() - started);
    await wait(() => stalledResync, "Stalled viewer did not receive a resync");
    return { repaintMs, stalledResync, restored: true };
  } finally {
    stalled?.close();
    await fresh?.close();
    await continuous.close();
  }
}
