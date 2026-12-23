import { createHash } from "node:crypto";
import { accessSync, constants } from "node:fs";
import {
  MAX_ACTIVE, MAX_COLS, MAX_EXITED,
  type ErrorCode, type Exit, type Grid, type InventoryBaseline, type SpawnSpec,
  type StreamFrame, type TerminalDescriptor, type TerminalKey,
} from "../../../packages/contracts/src/holder.ts";
import { Journal } from "./journal.ts";
import { accountLoginShell, loginShell } from "./login-shell.ts";
import { Pty } from "./pty.ts";

const EXIT_RETENTION_MS = 5 * 60_000;
const REDRAW_COOLDOWN_MS = 5_000;
const sameGrid = (a: Grid, b: Grid) => a.cols === b.cols && a.rows === b.rows;
export class HolderError extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}

export type Session = {
  descriptor: TerminalDescriptor;
  journal: Journal;
  fingerprint: string;
  pty: Pty | null;
  controller: object | null;
  lastNudge: number;
  nudging: boolean;
  pendingGrid?: Grid;
  closeOnExit?: boolean;
  starting?: Promise<TerminalDescriptor>;
  stopping?: Promise<void>;
};

export class Registry {
  readonly sessions = new Map<string, Session>();
  readonly ended = new Map<string, Session>();
  readonly diagnostics = { peakOutstandingBytes: 0, truncations: 0, resyncs: 0, redraws: 0 };
  active = 0;
  draining = false;
  private shutdownRequested = false;
  private seq = 0;
  private admittedOrdinal = 0;

  constructor(
    readonly epoch: string,
    private readonly publish: (frame: StreamFrame) => void,
    private readonly notify: () => void,
    private readonly flush: () => void,
  ) {}

  baseline(): InventoryBaseline {
    return { epoch: this.epoch, seq: this.seq, admittedOrdinal: this.admittedOrdinal, draining: this.draining };
  }

  all(): TerminalDescriptor[] {
    return Array.from(this.sessions.values(), (session) => session.descriptor);
  }

  beginDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.changed();
  }

  cancelDrain(): void {
    if (this.shutdownRequested) throw new HolderError("BUSY");
    if (!this.draining) return;
    this.draining = false;
    this.changed();
  }

  requestShutdown(): void {
    if (!this.draining || this.active !== 0) throw new HolderError("BUSY");
    this.beginShutdown();
  }

  beginShutdown(): void {
    this.shutdownRequested = true;
    this.beginDrain();
  }

  sweep(now = Date.now()): void {
    for (const [id, session] of this.ended) {
      if (session.descriptor.exit!.at <= now - EXIT_RETENTION_MS || this.ended.size > MAX_EXITED) this.remove(id);
    }
  }

  get(key: TerminalKey): Session {
    this.checkEpoch(key.epoch);
    const session = this.sessions.get(key.terminalId);
    if (!session) throw new HolderError("NOT_FOUND");
    return session;
  }

  async spawn(spec: SpawnSpec): Promise<TerminalDescriptor> {
    this.checkEpoch(spec.epoch);
    const env = Object.keys(spec.env).sort().map((key) => [key, spec.env[key]]);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      spec.ordinal, spec.name, spec.role, spec.profile, spec.cwd, spec.argv, env, spec.grid.cols, spec.grid.rows,
    ])).digest("hex");
    const current = this.sessions.get(spec.terminalId);
    if (current) {
      if (current.fingerprint !== fingerprint) throw new HolderError("CONFLICT");
      return current.starting ?? current.descriptor;
    }
    if (spec.ordinal <= this.admittedOrdinal) throw new HolderError("STALE_ORDINAL");
    if (this.draining) throw new HolderError("DRAINING");
    if (this.active >= MAX_ACTIVE) throw new HolderError("CAPACITY");
    const { argv: _argv, env: _env, ...labels } = spec;
    const descriptor: TerminalDescriptor = {
      ...labels, pid: null, processIdentity: null, startedAt: Date.now(), lifecycle: "starting", exit: null,
    };
    const session: Session = {
      descriptor, fingerprint, journal: new Journal(spec.grid), pty: null,
      controller: null, lastNudge: -Infinity, nudging: false,
    };
    this.admittedOrdinal = spec.ordinal;
    this.active++;
    this.sessions.set(spec.terminalId, session);
    this.changed(descriptor);
    session.starting = this.completeSpawn(spec, session);
    return session.starting;
  }

  private async completeSpawn(spec: SpawnSpec, session: Session): Promise<TerminalDescriptor> {
    try {
      session.pty = await this.launch(spec, session);
      const { pid } = session.pty.proc;
      this.update(session, {
        pid, processIdentity: session.pty.identity?.identity ?? null,
        lifecycle: session.descriptor.lifecycle === "starting" ? "running" : session.descriptor.lifecycle,
      });
      return session.descriptor;
    } catch {
      this.active--;
      this.remove(spec.terminalId);
      throw new HolderError("SPAWN_FAILED");
    } finally {
      delete session.starting;
    }
  }

  private async launch(spec: SpawnSpec, session: Session): Promise<Pty> {
    const start = (candidate: SpawnSpec) => new Pty(candidate, {
      output: (bytes) => { session.journal.output(bytes); this.notify(); },
      draining: () => this.update(session, { lifecycle: "draining" }),
      exit: (exit) => this.exited(session, exit),
    });
    const startWithBackoff = async () => {
      try {
        return start(spec);
      } catch (error) {
        // A synchronous EAGAIN means spawn did not return a child.
        if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) throw error;
        await Bun.sleep(50);
        return start(spec);
      }
    };
    try {
      return await startWithBackoff();
    } catch (error) {
      const [failed, flag] = spec.argv;
      if (spec.role !== "shell" || spec.profile !== "default" || spec.argv.length !== 2 || flag !== "-l" ||
          !(error instanceof Error && "path" in error && error.path === failed && "code" in error &&
            (error.code === "ENOENT" || error.code === "EACCES"))) throw error;
      // Bun can report the executable path for a working-directory failure too.
      accessSync(spec.cwd, constants.X_OK);
      const shell = loginShell(accountLoginShell(), spec.env.SHELL, undefined, failed);
      return start({ ...spec, argv: [shell, "-l"], env: { ...spec.env, SHELL: shell } });
    }
  }

  stop(session: Session, close: boolean): Promise<TerminalDescriptor> {
    if (session.starting) return session.starting.then(() => this.stop(session, close));
    if (close) session.closeOnExit = true;
    if (session.descriptor.lifecycle === "running") this.update(session, { lifecycle: "stopping" });
    session.stopping ??= this.finishStop(session);
    return session.stopping.then(() => {
      const { descriptor } = session;
      if (close && descriptor.lifecycle === "exited" && this.sessions.get(descriptor.terminalId) === session) {
        this.remove(descriptor.terminalId);
      }
      return descriptor;
    });
  }

  private async finishStop(session: Session): Promise<void> {
    const pty = session.pty;
    if (!pty) return;
    await pty.stop();
    await Promise.race([pty.finished, Bun.sleep(500)]);
  }

  resize(session: Session, grid: Grid): { grid: Grid; queued: boolean } {
    const pty = this.running(session);
    if (session.nudging) {
      session.pendingGrid = grid;
      return { grid: session.descriptor.grid, queued: true };
    }
    this.applyGrid(session, pty, grid);
    return { grid: session.descriptor.grid, queued: false };
  }

  redraw(session: Session, failed: (grid: Grid) => void): boolean {
    const pty = this.running(session);
    const now = performance.now();
    if (session.nudging || now - session.lastNudge < REDRAW_COOLDOWN_MS) return false;
    session.nudging = true;
    session.lastNudge = now;
    this.diagnostics.redraws++;
    void this.nudge(session, pty, failed);
    return true;
  }

  running(session: Session): Pty {
    if (session.descriptor.lifecycle !== "running" || !session.pty) throw new HolderError("NOT_RUNNING");
    return session.pty;
  }

  private async nudge(session: Session, pty: Pty, failed: (grid: Grid) => void): Promise<void> {
    const original = session.descriptor.grid;
    const offset = original.cols === MAX_COLS ? -1 : 1;
    try {
      this.applyGrid(session, pty, { ...original, cols: original.cols + offset });
      await Bun.sleep(50);
      if (session.descriptor.lifecycle === "running") this.applyGrid(session, pty, original);
    } catch {
      if (session.descriptor.lifecycle === "running") failed(session.descriptor.grid);
    } finally {
      session.nudging = false;
      const pending = session.pendingGrid;
      delete session.pendingGrid;
      if (pending && session.descriptor.lifecycle === "running") {
        try { this.applyGrid(session, pty, pending); } catch { failed(session.descriptor.grid); }
      }
    }
  }

  private applyGrid(session: Session, pty: Pty, grid: Grid): void {
    if (sameGrid(grid, session.descriptor.grid)) return;
    pty.resize(grid);
    session.journal.resize(grid);
    this.update(session, { grid });
    this.notify();
  }

  private exited(session: Session, exit: Exit): void {
    session.journal.exit(exit);
    session.controller = null;
    session.pty = null;
    this.active--;
    this.update(session, { lifecycle: "exited", exit });
    this.ended.set(session.descriptor.terminalId, session);
    if (session.closeOnExit) this.remove(session.descriptor.terminalId);
    this.sweep();
    this.notify();
  }

  private checkEpoch(epoch: string): void {
    if (epoch !== this.epoch) throw new HolderError("WRONG_EPOCH");
  }

  private update(session: Session, fields: Partial<TerminalDescriptor>): void {
    session.descriptor = { ...session.descriptor, ...fields };
    this.changed(session.descriptor);
  }

  private changed(descriptor?: TerminalDescriptor, removed?: string): void {
    this.seq++;
    this.publish({
      type: "inventory-change", ...this.baseline(), ...(descriptor && { descriptor }), ...(removed && { removed }),
    });
  }

  private remove(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    // Give existing viewers a chance to send the final records before evicting them.
    this.flush();
    this.sessions.delete(id);
    this.ended.delete(id);
    session.journal.discard();
    this.notify();
    this.changed(undefined, id);
  }
}
