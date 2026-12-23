import { randomUUID } from "node:crypto";
import {
  decodeBytes, type JournalFrame, type StreamFrame, type TerminalDescriptor,
} from "@lanehouse/contracts/holder";
import { HolderClient } from "@lanehouse/holder-client";

type Probe = { action: "probe"; round: number; flood: boolean };
type Arm = { action: "arm"; round: number };
type Finish = { action: "finish" };
export type Command = Probe | Arm | Finish;
export type Report =
  | { type: "ready"; launchId: string; epoch: string; inventory: TerminalDescriptor[]; listMs: number }
  | { type: "probe"; echoMs: number[]; cursors: Record<string, number>; firstEchoMs: number }
  | { type: "armed" }
  | { type: "finished"; exits: number }
  | { type: "failure"; message: string };

type Stream = {
  id: number; seq: number; live: boolean; tail: string; acking: boolean;
  exited: boolean; lost: boolean;
};

async function waitFor<T>(check: () => T | undefined, message: string): Promise<T> {
  const deadline = performance.now() + 5_000;
  do {
    const value = check();
    if (value !== undefined) return value;
    await Bun.sleep(2);
  } while (performance.now() < deadline);
  throw new Error(message);
}

export async function runClient(directory: string, requestedCursor: Record<string, number>): Promise<void> {
  const start = performance.now();
  const client = await HolderClient.connect(directory);
  const streams = new Map<string, Stream>();
  const send = (report: Report) => process.send?.(report);
  const inventory = await client.inventory();
  const listMs = performance.now() - start;

  const ack = async (stream: Stream) => {
    if (stream.acking) return;
    stream.acking = true;
    try {
      let sent: number;
      do {
        sent = stream.seq;
        await client.rpc("ack", { subscriptionId: stream.id, seq: sent });
      } while (stream.seq > sent && !stream.lost);
    } catch {
      stream.lost = true;
    } finally {
      stream.acking = false;
    }
  };

  function applies(record: JournalFrame, stream: Stream): void {
    if (record.seq !== stream.seq + 1) { stream.lost = true; return; }
    stream.seq = record.seq;
    if (record.kind === "output") {
      stream.tail = (stream.tail + Buffer.from(decodeBytes(record.data, record.bytes)).toString()).slice(-4096);
    }
    if (record.kind === "exit") stream.exited = record.exit.code === 0 && stream.tail.includes("FINAL");
    void ack(stream);
  }

  client.onFrame((frame: StreamFrame) => {
    if (!("terminalId" in frame)) return;
    const stream = streams.get(frame.terminalId);
    if (!stream || stream.id !== frame.subscriptionId) return;
    if (frame.type === "terminal") applies(frame, stream);
    if (frame.type === "live") stream.live = true;
    if (frame.type === "resync") stream.lost = true;
  });

  const terminals = inventory.terminals.filter(({ lifecycle }) => lifecycle === "running").sort((a, b) => a.ordinal - b.ordinal);
  for (const { terminalId } of terminals) {
    const previous = requestedCursor[terminalId];
    const cut = await client.rpc("attach", { terminalId, epoch: client.epoch, afterSeq: previous, control: true });
    if (!cut.control) throw new Error("Controller did not release on disconnect");
    streams.set(terminalId, {
      id: cut.subscriptionId, seq: cut.startSeq - 1, live: false, tail: "", acking: false, exited: false, lost: false,
    });
  }

  const ordered = [...streams.values()];
  for (const stream of ordered) {
    await waitFor(() => stream.live && !stream.acking && !stream.lost || undefined, "Terminal did not attach contiguously");
  }
  if (ordered.length !== 20) throw new Error("Expected 20 live terminals");
  const write = async (stream: Stream, text: string) => {
    const payload = Buffer.from(text + "\n");
    const result = await client.input(stream.id, payload);
    if (result.written !== payload.byteLength) throw new Error("Short PTY write");
  };
  async function echo(stream: Stream, marker: string): Promise<number> {
    const started = performance.now();
    await write(stream, marker);
    await waitFor(() => stream.tail.includes("REPLY:" + marker) || undefined, "Terminal did not echo");
    return performance.now() - started;
  }
  const first = ordered[0]!;
  async function probe(command: Probe): Promise<void> {
    if (command.flood) await write(first, "FLOOD");
    const measurements = await Promise.all(ordered.map((stream, index) => echo(stream, `${command.round}-${index}`)));
    if (ordered.some((stream) => stream.lost)) throw new Error("Healthy stream lost replay");
    const cursors = Object.fromEntries([...streams].map(([id, stream]) => [id, stream.seq]));
    send({ type: "probe", echoMs: measurements, cursors, firstEchoMs: performance.now() - start });
  }

  async function run(command: Command): Promise<void> {
    switch (command.action) {
      case "probe": await probe(command); return;
      case "arm":
        await client.rpc("resize", { subscriptionId: first.id, grid: { rows: 24, cols: 80 + command.round % 2 } });
        await write(first, "FLOOD");
        send({ type: "armed" });
        return;
      case "finish":
        await Promise.all(ordered.map((stream) => write(stream, "QUIT")));
        await waitFor(() => ordered.every((stream) => stream.exited) || undefined, "Missing final output or exit").catch(() => {
          const missing = ordered.flatMap((stream, index) => stream.exited ? [] :
            [{ ordinal: index + 1, lost: stream.lost, final: stream.tail.includes("FINAL"), seq: stream.seq }]);
          throw new Error("Missing final output or exit " + JSON.stringify(missing));
        });
        send({ type: "finished", exits: ordered.length });
        return;
    }
  }
  process.on("message", (command: Command) => {
    void run(command).catch((error: unknown) => send({
      type: "failure", message: error instanceof Error ? error.message : "Client fixture failed",
    }));
  });
  send({ type: "ready", launchId: randomUUID(), epoch: client.epoch, inventory: terminals, listMs });
  await client.closed;
}
