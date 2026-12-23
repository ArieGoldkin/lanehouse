import { constants } from "node:os";
import { MAX_PTY_BYTES, type Exit, type Grid, type SpawnSpec, type TerminalSignal } from "../../../packages/contracts/src/holder.ts";
import { processIdentity, signalRoot, stopOwned, type OwnedProcess } from "./platform.ts";

type Hooks = {
  output: (bytes: Uint8Array) => void;
  draining: () => void;
  exit: (exit: Exit) => void;
};

export class Pty {
  readonly proc: ReturnType<typeof Bun.spawn> & { terminal?: Bun.Terminal };
  readonly identity: OwnedProcess | null;
  readonly finished: Promise<Exit>;
  private readonly completion = Promise.withResolvers<Exit>();
  private readonly drainComplete = Promise.withResolvers<void>();
  private eof = false;
  private quiet?: ReturnType<typeof setTimeout>;
  private hard?: ReturnType<typeof setTimeout>;
  private batch = new Uint8Array(MAX_PTY_BYTES);
  private used = 0;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private drainStarted = false;
  private cleanup?: Promise<boolean>;

  constructor(spec: SpawnSpec, private readonly hooks: Hooks) {
    this.finished = this.completion.promise;
    this.proc = Bun.spawn(spec.argv, {
      cwd: spec.cwd, detached: true, env: { ...spec.env, TERM: "xterm-256color" },
      terminal: {
        ...spec.grid,
        data: (_terminal, bytes) => this.receive(bytes),
        exit: (_terminal, status) => {
          this.eof = status === 0;
          if (this.eof) this.drainComplete.resolve();
        },
      },
    });
    this.identity = processIdentity(this.proc.pid);
    void this.proc.exited.then((code) => this.finish(code));
  }

  input(bytes: Uint8Array): number {
    return this.terminal().write(bytes);
  }

  resize(grid: Grid): void {
    this.flush();
    this.terminal().resize(grid.cols, grid.rows);
  }

  signal(signal: TerminalSignal): boolean {
    return this.identity ? signalRoot(this.identity, signal) : false;
  }

  stop(): Promise<boolean> {
    this.cleanup ??= this.identity
      ? stopOwned(this.identity).catch(() => false)
      : Promise.resolve(this.proc.exitCode !== null || this.proc.signalCode !== null);
    return this.cleanup;
  }

  private terminal(): Bun.Terminal {
    const terminal = this.proc.terminal;
    if (!terminal || terminal.closed) throw new Error("PTY closed");
    return terminal;
  }

  private receive(data: Uint8Array): void {
    if (this.drainStarted && !this.eof) this.resetQuiet();
    const first = this.batchTimer === undefined;
    for (let offset = 0; offset < data.byteLength;) {
      const count = Math.min(data.byteLength - offset, MAX_PTY_BYTES - this.used);
      this.batch.set(data.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === MAX_PTY_BYTES) this.flush();
    }
    if (first) {
      this.flush();
      this.batchTimer = setTimeout(() => {
        this.batchTimer = undefined;
        this.flush();
      }, 2);
    }
  }

  private flush(): void {
    if (this.used === 0) return;
    const data = this.batch.slice(0, this.used);
    this.used = 0;
    this.hooks.output(data);
  }

  private resetQuiet(): void {
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => this.drainComplete.resolve(), 50);
  }

  private async finish(code: number): Promise<void> {
    this.drainStarted = true;
    this.hooks.draining();
    this.hard = setTimeout(() => this.drainComplete.resolve(), 250);
    this.resetQuiet();
    const [, clean] = await Promise.all([this.drainComplete.promise, this.stop()]);
    clearTimeout(this.quiet);
    clearTimeout(this.hard);
    clearTimeout(this.batchTimer);
    this.flush();
    const incomplete = !this.eof;
    this.proc.terminal?.close();
    const rawSignal = this.proc.signalCode;
    const signal = typeof rawSignal === "number"
      ? Object.entries(constants.signals).find(([, number]) => number === rawSignal)?.[0] ?? String(rawSignal)
      : rawSignal;
    const exit = { code: signal ? null : code, signal, at: Date.now(), incomplete, cleanupFailed: !clean };
    this.hooks.exit(exit);
    this.completion.resolve(exit);
  }
}
