import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { decodeTerminalOutput, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { HolderClient, readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import type { TerminalTarget } from "../src/holder.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { readLiveLaunchState, type LaunchEndpoint } from "../src/state.ts";
import { reserveTestPorts, reserveWebBuild, type PortLease } from "./ports.ts";
import { WireClient, command, settle } from "./wire-client.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export const grid = { cols: 80, rows: 24 };
type TerminalEvent = { kind: "output"; seq: number; bytes: Uint8Array } |
  Extract<ServerMessage, { type: "terminal.resize" | "terminal.exit" }>;

export class RealLaunch {
  private child?: Bun.Subprocess;
  private previous?: string;
  private serverPid?: number;
  private readonly peers = new Set<WireClient>();

  private constructor(
    readonly directory: string, private readonly ports: PortLease, private readonly useAccountShell: boolean,
    private readonly launchTimeout: number,
  ) {}

  static async create({ useAccountShell = false, launchTimeout = 12_000 } = {}) {
    const ports = await reserveTestPorts();
    try { return new RealLaunch(await mkdtemp("/tmp/lh-wire-"), ports, useAccountShell, launchTimeout); }
    catch (error) { ports.release(); throw error; }
  }

  async start(repository = root) {
    const release = await reserveWebBuild(repository);
    try {
      const { portBase, portLimit } = this.ports.range;
      const entry = this.useAccountShell ? "start" : "./apps/server/test/fixture-server.ts";
      const child = this.child = Bun.spawn([
        process.execPath, "--no-env-file", "run", entry, "--no-open", "--state-dir", this.directory,
        "--port-base", String(portBase), "--port-limit", String(portLimit),
      ], {
        cwd: repository, stdin: "ignore", stdout: "ignore", stderr: "inherit",
        env: {
          HOME: this.directory, ZDOTDIR: this.directory, SHELL: "/bin/false",
          PATH: "/fixture/bin:/bin", LANEHOUSE_PRIVATE: "hidden", holder_token: "hidden", SESSION_COOKIE: "hidden",
        },
      });
      const launch = await Promise.race([
        eventually(async () => {
          const state = await readLiveLaunchState(this.directory);
          return state && state.token !== this.previous ? state : undefined;
        }, this.launchTimeout),
        child.exited.then((code) => { throw new Error("CLI exited with code " + code); }),
      ]);
      // bun run can launch another Bun process. Use the CLI's published PID for crash injection.
      this.previous = launch.token;
      this.serverPid = launch.pid;
      return launch;
    } finally { release(); }
  }

  async connect(launch: LaunchEndpoint) {
    const peer = new WireClient(launch, true, 10_000);
    this.peers.add(peer);
    const { serverLaunchId } = await peer.open();
    const { rows } = await peer.snapshot();
    return { peer, serverLaunchId, rows };
  }

  disconnect(peer: WireClient) {
    this.peers.delete(peer);
    peer.socket.close();
    return peer.closed.promise;
  }

  async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    const child = this.child;
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) {
      if (this.serverPid && this.serverPid !== child.pid) process.kill(this.serverPid, signal);
      else child.kill(signal);
    }
    await child.exited;
    this.child = undefined;
    this.serverPid = undefined;
    for (const peer of this.peers) peer.socket.close();
    this.peers.clear();
  }

  async holderInventory() {
    const client = await HolderClient.connect(this.directory);
    try { return await client.inventory(); } finally { client.close(); }
  }

  async holderDiagnostics() {
    const client = await HolderClient.connect(this.directory);
    try { return await client.rpc("diagnostics", {}); } finally { client.close(); }
  }

  get epoch() { return readHolderLaunch(this.directory).epoch; }

  async close() {
    try {
      await this.stop();
      await stopHolder(this.directory);
    } finally {
      await rm(this.directory, { recursive: true, force: true });
      this.ports.release();
    }
  }
}

export async function openSession(peer: WireClient, projectRoot: string) {
  const result = await peer.command(command("session.open", { projectRoot, title: "Shell fixtures" }));
  expect(result.status).toBe("applied");
  return result.result!.sessionId!;
}

export async function openTerminal(peer: WireClient, sessionId: string, holderEpoch: string, name = "Shell fixture") {
  const request = command("terminal.open", { sessionId, grid, name });
  expect((await peer.command(request)).status).toBe("accepted");
  const receipt = await settle(peer, request.commandId);
  expect(receipt.status).toBe("applied");
  return { terminalId: receipt.result!.terminalId!, holderEpoch };
}

export async function attach(peer: WireClient, target: TerminalTarget, afterSeq?: number, access: "control" | "observe" = "control") {
  peer.send({ type: "terminal.attach", ...target, afterSeq, access });
  const cut = await peer.find((frame): frame is Extract<ServerMessage, { type: "terminal.attached" }> =>
    !(frame instanceof Uint8Array) && frame.type === "terminal.attached" && frame.terminalId === target.terminalId);
  const view = new TerminalViewer(peer, cut.subscriptionId, cut.afterSeq);
  const replay: TerminalEvent[] = [];
  while (view.cursor < cut.throughSeq) replay.push(await view.next());
  const live = await peer.find((frame): frame is Extract<ServerMessage, { type: "terminal.live" }> =>
    !(frame instanceof Uint8Array) && frame.type === "terminal.live" && frame.subscriptionId === view.subscriptionId);
  expect(live.throughSeq).toBe(cut.throughSeq);
  return { view, cut, replay, control: live.control };
}

export class TerminalViewer {
  constructor(readonly peer: WireClient, readonly subscriptionId: number, public cursor: number) {}

  async next(): Promise<TerminalEvent> {
    const frame = await this.peer.find((item): item is Uint8Array |
      Extract<ServerMessage, { type: "terminal.resize" | "terminal.exit" | "terminal.resync" }> => {
      if (item instanceof Uint8Array) return decodeTerminalOutput(item).subscriptionId === this.subscriptionId;
      return (item.type === "terminal.resize" || item.type === "terminal.exit" || item.type === "terminal.resync") &&
        item.subscriptionId === this.subscriptionId;
    });
    if (!(frame instanceof Uint8Array) && frame.type === "terminal.resync") throw new Error("Terminal resync: " + frame.reason);
    const record = frame instanceof Uint8Array
      ? outputRecord(frame) : frame;
    expect(record.seq).toBe(this.cursor + 1);
    this.cursor = record.seq;
    this.peer.send({ type: "terminal.ack", subscriptionId: this.subscriptionId, seq: record.seq });
    return record;
  }

  async outputUntil(marker: string) {
    const records: TerminalEvent[] = [];
    const decoder = new TextDecoder();
    let output = "";
    while (!output.includes(marker)) {
      const record = await this.next();
      records.push(record);
      if ("kind" in record) {
        output += decoder.decode(record.bytes, { stream: true });
      } else if (record.type === "terminal.exit") throw new Error("Terminal exited before the expected output");
    }
    return { output, records };
  }
}

function outputRecord(frame: Uint8Array) {
  const { seq, bytes } = decodeTerminalOutput(frame);
  return { kind: "output" as const, seq, bytes };
}

export async function input(view: TerminalViewer, target: TerminalTarget, serverLaunchId: string, line: string) {
  return view.peer.command({
    ...command("terminal.input", { ...target, subscriptionId: view.subscriptionId, bytes: Buffer.from(line).toString("base64") }),
    serverLaunchId,
  });
}

export async function echo(view: TerminalViewer, target: TerminalTarget, launchId: string, suffix: string) {
  expect((await input(view, target, launchId, "printf '%s%s\\n' 'value-' '" + suffix + "'\n")).status).toBe("applied");
  return view.outputUntil("value-" + suffix);
}

export async function eventually<T>(read: () => T | undefined | Promise<T | undefined>, timeout = 4000): Promise<T> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for integration condition");
}
