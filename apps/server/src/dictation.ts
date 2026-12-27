import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { release, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DICTATION_CHUNK_BYTES, DICTATION_SECONDS, DictationFrameSchema, PROTOCOL_VERSION } from "@lanehouse/contracts";
import { parse } from "valibot";
import { detachedGroupStopper } from "./process-group.ts";

type SpeechSocket = Pick<Bun.ServerWebSocket, "send" | "close" | "getBufferedAmount">;
const source = fileURLToPath(new URL("./dictation.swift", import.meta.url));
const env = { HOME: userInfo().homedir, PATH: "/usr/bin:/bin" };
const exists = async (path: string) => Bun.file(path).exists();
const privateProgram = (path: string) => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.uid === process.getuid?.() && (info.mode & 0o7777) === 0o700;
};

export async function buildDictation(dir: string, signal: AbortSignal) {
  if (process.platform !== "darwin" || Number(release().split(".")[0]) < 25) return;
  const selected = Bun.spawn(["/usr/bin/xcode-select", "-p"], { env, stderr: "ignore", signal });
  const developer = (await new Response(selected.stdout).text()).trim();
  if (await selected.exited !== 0 || !lstatSync(developer, { throwIfNoEntry: false })?.isDirectory()) return;
  const full = developer.endsWith("/Contents/Developer");
  const compiler = join(developer, full ? "Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc" : "usr/bin/swiftc");
  const sdk = join(developer, full ? "Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk" : "SDKs/MacOSX.sdk");
  const tool = lstatSync(compiler, { throwIfNoEntry: false });
  if (!tool) return;
  const hash = new Bun.CryptoHasher("sha256").update(await readFile(source))
    .update(JSON.stringify([compiler, tool.mtimeMs, lstatSync(sdk).mtimeMs, process.arch])).digest("hex");
  const binary = join(dir, "dictation-" + hash);
  if (!privateProgram(binary)) {
    const failed = binary + ".failed";
    if (await exists(failed)) return;
    const output = binary + "." + crypto.randomUUID();
    try {
      const deadline = AbortSignal.timeout(60_000);
      const compile = Bun.spawn([compiler, "-sdk", sdk, "-parse-as-library", source, "-o", output],
        { env, stdout: "ignore", stderr: "ignore", signal: AbortSignal.any([signal, deadline]) });
      const code = await compile.exited;
      if (signal.aborted || deadline.aborted || compile.signalCode !== null) return;
      if (code !== 0) {
        await writeFile(failed, "", { mode: 0o600 });
        return;
      }
      await chmod(output, 0o700);
      if (!signal.aborted) await rename(output, binary);
    } finally {
      await rm(output, { force: true });
    }
  }
  if (signal.aborted || !privateProgram(binary)) return;
  return [binary];
}

export class Dictation {
  readonly peers = new Map<SpeechSocket, ReturnType<typeof take>>();
  private command?: readonly string[];
  private probing = false;
  private installed?: boolean;
  private nextProbeAt = 0;
  private retryTakeAt = 0;

  constructor(helper?: Promise<readonly string[] | undefined>, private readonly buildSignal?: AbortSignal) {
    void helper?.then(command => {
      this.command = command;
    }).catch(() => {});
  }

  get available() { return !!this.command && this.installed !== false && performance.now() >= this.retryTakeAt; }

  hasCapacity() {
    return this.peers.size + Number(this.probing) < 3;
  }

  async prepare() {
    if (!this.buildSignal || this.buildSignal.aborted || this.installed || this.probing || !this.hasCapacity() ||
        performance.now() < this.nextProbeAt) return;
    const binary = this.command?.[0];
    if (!binary || !privateProgram(binary)) return;
    this.probing = true;
    this.nextProbeAt = performance.now() + 60_000;
    try {
      const probe = Bun.spawn([binary, "--probe"], { env, stdout: "ignore", stderr: "ignore",
        signal: AbortSignal.any([this.buildSignal, AbortSignal.timeout(5000)]) });
      this.installed = await probe.exited === 0;
    } catch { this.installed = false; } finally { this.probing = false; }
  }

  open(socket: SpeechSocket, authorized: () => boolean) {
    if (!authorized() || !this.hasCapacity()) return socket.close(1008, "Dictation unavailable");
    this.peers.set(socket, take(socket, authorized, () => {
      const command = this.command;
      if (!command || !this.available || (this.buildSignal && !privateProgram(command[0]!))) return;
      return this.installed ? [...command, "--prepared"] : command;
    }, () => this.peers.delete(socket), () => { this.retryTakeAt = performance.now() + 60_000; }));
  }
}

function take(socket: SpeechSocket, authorized: () => boolean, command: () => readonly string[] | undefined,
  release: () => void, failedStart: () => void) {
  let input: ReturnType<typeof spawn>["stdin"];
  let stopGroup: ReturnType<typeof detachedGroupStopper> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let bytes = 0;
  let audioBudget = 96_000;
  let fedAt = performance.now();
  let ended = false;
  let stopping = false;
  let ready = false;
  function dispose() {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    stopGroup?.();
    release();
    socket.close();
  }
  const send = (frame: unknown) => {
    if (socket.getBufferedAmount() > 64 * 1024 || !socket.send(JSON.stringify(frame))) dispose();
  };
  const fail = () => { if (!ended) send({ failed: true }); dispose(); };
  const helperFailed = () => { if (input && !ready && !ended) failedStart(); fail(); };
  const arm = (run: () => void, ms: number) => { clearTimeout(timer); timer = setTimeout(run, ms).unref(); };
  function finish(atLimit = false) {
    if (stopping || ended) return;
    stopping = true;
    if (atLimit) send({ limit: true });
    input?.end();
    arm(helperFailed, 2500);
  }
  function start(args: readonly string[]) {
    const child = spawn(args[0]!, args.slice(1), { env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
    stopGroup = detachedGroupStopper(child.pid, () => {});
    input = child.stdin;
    child.stdin!.on("error", helperFailed);
    child.on("error", helperFailed);
    child.on("exit", () => stopGroup?.disarm());
    child.on("close", helperFailed);
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      try {
        const lines = (output + chunk).split("\n");
        output = lines.pop()!;
        if (output.length > 64 * 1024) return helperFailed();
        for (const line of lines) {
          if (ended || !authorized()) return dispose();
          if (line.length > 64 * 1024) return helperFailed();
          const frame = parse(DictationFrameSchema, JSON.parse(line));
          if ("limit" in frame || "failed" in frame || ("ready" in frame) === ready) return helperFailed();
          if ("ready" in frame && !stopping) arm(() => finish(true), DICTATION_SECONDS * 1000);
          ready = true;
          send(frame);
          if ("done" in frame) return dispose();
        }
      } catch { helperFailed(); }
    });
  }
  arm(helperFailed, 3000);
  return {
    dispose, authorized,
    message(body: string | Buffer) {
      if (!authorized()) return dispose();
      if (body === String(PROTOCOL_VERSION) && !input) {
        const args = command();
        return args ? start(args) : fail();
      }
      if (body === "stop" && input) return finish();
      if (typeof body === "string" || !input || !body.length || body.length % 2 ||
          body.length > DICTATION_CHUNK_BYTES || input.writableLength > 96_000) return fail();
      if (stopping) return;
      const now = performance.now();
      audioBudget = Math.min(96_000, audioBudget + (now - fedAt) * 32) - body.length;
      fedAt = now;
      if (audioBudget < 0) return fail();
      const limit = DICTATION_CHUNK_BYTES * 25 * DICTATION_SECONDS;
      const chunk = body.subarray(0, limit - bytes);
      input.write(chunk);
      bytes += chunk.length;
      if (bytes === limit) finish(true);
    },
  };
}
