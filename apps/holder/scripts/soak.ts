import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HolderClient } from "@lanehouse/holder-client";
import type { SpawnSpec, TerminalDescriptor } from "@lanehouse/contracts/holder";
import { openFileCount, processIdentity } from "../src/platform.ts";
import { runClient, type Command, type Report } from "./soak-client.ts";

import { checkRedraw, REDRAW_SHELL, WRAP_SHELL } from "./redraw-fixture.ts";

const COUNT = 20;
const KILLS = 10;
const FIXTURE = String.raw`stty -echo -onlcr
${REDRAW_SHELL}
while IFS= read -r request; do
  case "$request" in
    WRAP) ${WRAP_SHELL} ;;
    FLOOD) awk 'BEGIN { for (i = 0; i < 3600; i++) printf "%064d", i; printf "\n" }' ;;
    QUIT) printf 'FINAL\n'; exit 0 ;;
    *) printf 'REPLY:%s\n' "$request" ;;
  esac
done`;
const ENTRY = fileURLToPath(new URL("../src/bin.ts", import.meta.url));

type Sample = { rssKiB: number; cpuPercent: number; openFds: number };
function sample(pid: number): Sample {
  const result = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "rss=,%cpu="], {
    detached: true, stdin: "ignore", stderr: "ignore", stdout: "pipe",
  });
  const [rssKiB, cpuPercent] = Buffer.from(result.stdout).toString().trim().split(/\s+/).map(Number);
  const identity = processIdentity(pid);
  if (!rssKiB || cpuPercent === undefined || !identity) throw new Error("Holder resource sample failed");
  return { rssKiB, cpuPercent, openFds: openFileCount(pid) };
}

function launchWorker(directory: string, cursors: Record<string, number>) {
  let waiter = Promise.withResolvers<Report>();
  const child = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, "--client", directory, JSON.stringify(cursors)], {
    detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit",
    ipc(report: Report) { waiter.resolve(report); },
  });
  async function next<K extends Report["type"]>(type: K): Promise<Extract<Report, { type: K }>> {
    const timer = Promise.withResolvers<never>();
    const timeout = setTimeout(() => timer.reject(new Error(`Client fixture timed out waiting for ${type}`)), 10_000);
    try {
      const report = await Promise.race([
        waiter.promise, child.exited.then((code) => { throw new Error(`Client fixture exited with status ${code}`); }), timer.promise,
      ]);
      waiter = Promise.withResolvers<Report>();
      if (report.type === "failure") throw new Error(report.message);
      if (report.type !== type) throw new Error("Unexpected client fixture report");
      return report as Extract<Report, { type: K }>;
    } finally { clearTimeout(timeout); }
  }
  return {
    child, next,
    send(command: Command) { child.send(command); },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    },
  };
}

async function connect(directory: string, holder: Bun.Subprocess): Promise<HolderClient> {
  const deadline = performance.now() + 8_000;
  do {
    try { return await HolderClient.connect(directory); } catch {
      if (holder.exitCode !== null) break;
    }
    await Bun.sleep(15);
  } while (performance.now() < deadline);
  throw new Error("Holder did not publish authenticated readiness");
}

async function allocate(client: HolderClient, directory: string): Promise<TerminalDescriptor[]> {
  const terminals: TerminalDescriptor[] = [];
  for (let ordinal = 1; ordinal <= COUNT; ordinal++) {
    const spec: SpawnSpec = {
      terminalId: randomUUID(), epoch: client.epoch, ordinal, cwd: directory,
      name: "Soak shell", role: "fixture", profile: "shell",
      argv: ["/bin/sh", "-c", FIXTURE], env: {}, grid: { rows: 24, cols: 80 },
    };
    const terminal = await client.rpc("spawn", spec);
    if (!terminal.pid || !terminal.processIdentity) throw new Error("Missing terminal process identity");
    terminals.push(terminal);
  }
  return terminals;
}

function verifyIdentities(original: TerminalDescriptor[], current: TerminalDescriptor[]): void {
  if (original.length !== current.length) throw new Error("Terminal inventory changed");
  for (const [index, observed] of current.entries()) {
    const expected = original[index]!;
    if (observed.terminalId !== expected.terminalId || observed.epoch !== expected.epoch ||
        observed.pid !== expected.pid || observed.processIdentity !== expected.processIdentity ||
        !observed.pid || processIdentity(observed.pid)?.identity !== expected.processIdentity) {
      throw new Error(`Terminal identity changed at ordinal ${expected.ordinal}`);
    }
  }
}

const percentile = (values: number[], p: number) =>
  Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]! * 100) / 100;

async function run(duration: number, runNumber: number): Promise<void> {
  const directory = await mkdtemp("/tmp/lanehouse-soak-");
  const holder = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--state-dir", directory], {
    detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  });
  let client: HolderClient | undefined;
  let worker: ReturnType<typeof launchWorker> | undefined;
  const baseline: number[] = [];
  const loaded: number[] = [];
  const listMs: number[] = [];
  const allEchoMs: number[] = [];
  const idleSamples: Sample[] = [];
  const loadSamples: Sample[] = [];
  const launchIds = new Set<string>();
  let continuityChecks = 0;
  try {
    client = await connect(directory, holder);
    const empty = sample(holder.pid);
    const terminals = await allocate(client, directory);
    const { terminalId, epoch } = terminals[0]!;
    const redraw = await checkRedraw(client, { terminalId, epoch }, directory);
    worker = launchWorker(directory, {});
    const first = await worker.next("ready");
    verifyIdentities(terminals, first.inventory);
    launchIds.add(first.launchId);
    worker.send({ action: "probe", round: 0, flood: false });
    let result = await worker.next("probe");
    baseline.push(...result.echoMs);
    idleSamples.push(sample(holder.pid));
    const start = performance.now();
    for (let round = 1; round <= KILLS; round++) {
      const due = start + (duration * 1_000 * round / (KILLS + 1));
      await Bun.sleep(Math.max(0, due - performance.now()));
      worker.send({ action: "arm", round });
      await worker.next("armed");
      await worker.kill();
      worker = launchWorker(directory, result.cursors);
      const ready = await worker.next("ready");
      if (ready.epoch !== client.epoch || launchIds.has(ready.launchId)) throw new Error("Unexpected launch identity");
      launchIds.add(ready.launchId);
      verifyIdentities(terminals, ready.inventory);
      listMs.push(ready.listMs);
      const flood = round % 2 === 0;
      worker.send({ action: "probe", round, flood });
      if (flood) loadSamples.push(sample(holder.pid));
      result = await worker.next("probe");
      const latency = flood ? loaded : baseline;
      latency.push(...result.echoMs);
      allEchoMs.push(result.firstEchoMs);
      if (!flood) idleSamples.push(sample(holder.pid));
      continuityChecks += COUNT;
      console.log(JSON.stringify({ run: runNumber, restart: round, continuityChecks, epochUnchanged: true }));
    }
    await Bun.sleep(Math.max(0, start + duration * 1_000 - performance.now()));
    worker.send({ action: "finish" });
    const { exits } = await worker.next("finished");
    for (const terminal of terminals) {
      if (processIdentity(terminal.pid!)?.identity === terminal.processIdentity) throw new Error("An owned test child survived");
    }
    for (const terminal of (await client.inventory()).terminals) {
      await client.rpc("stop", { terminalId: terminal.terminalId, epoch: client.epoch, close: true });
    }
    const diagnostics = await client.rpc("diagnostics", {});
    await worker.kill();
    worker = undefined;
    const after = sample(holder.pid);
    await client.rpc("drain", { action: "begin" });
    await client.rpc("drain", { action: "shutdown" });
    if (await holder.exited !== 0) throw new Error("Holder shutdown failed");
    console.log(JSON.stringify({
      run: runNumber, durationSeconds: Math.round((performance.now() - start) / 1_000), terminals: COUNT, kills: KILLS,
      continuityChecks, terminalsLost: 0, exits, empty, idleSamples, loadSamples, after, diagnostics, redraw,
      p50EchoMs: percentile(baseline, .50), p95EchoMs: percentile(baseline, .95),
      p50FloodEchoMs: percentile(loaded, .50), p95FloodEchoMs: percentile(loaded, .95),
      p95RestartToListMs: percentile(listMs, .95), maxRestartToAllEchoMs: Math.round(Math.max(...allEchoMs)),
    }));
  } finally {
    await worker?.kill();
    client?.close();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGTERM");
    await holder.exited;
    await rm(directory, { recursive: true, force: true });
  }
}

const [mode, directory, cursors] = Bun.argv.slice(2);
if (mode === "--client" && directory && cursors) {
  await runClient(directory, JSON.parse(cursors) as Record<string, number>);
} else {
  const { values } = parseArgs({ args: Bun.argv.slice(2), options: {
    seconds: { type: "string", default: "3600" },
    runs: { type: "string", default: "3" },
  } });
  const seconds = Number(values.seconds);
  const runs = Number(values.runs);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || !Number.isSafeInteger(runs) || runs < 1) {
    throw new Error("Use positive integer values for --seconds and --runs");
  }
  for (let index = 1; index <= runs; index++) await run(seconds, index);
}
