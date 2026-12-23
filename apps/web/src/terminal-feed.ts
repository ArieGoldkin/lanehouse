import {
  decodeTerminalOutput, TERMINAL_FRAME_BYTES, type ClientMessage, type Grid,
} from "@lanehouse/contracts";
import type { ClientRuntime, TerminalFrame } from "./runtime.ts";
import type { Surface } from "./terminal-surface.ts";

type Target = { terminalId: string; holderEpoch: string };
type Mode = "attaching" | "replaying" | "read-only" | "control" | "disconnected" | "exited" | "unavailable";
export type TerminalViewState = { mode: Mode; truncated: boolean; error?: string; inputPaused?: boolean };
export type TerminalBinding = {
  target: Target;
  surface: Surface;
  update(state: TerminalViewState): void;
};
type View = TerminalBinding & {
  applied?: number;
  // The last record handed to the surface; a replay does not wait for each write before the next.
  queued?: number;
  writing: Promise<void>;
  observedGrid?: Grid;
  wantedGrid?: Grid;
  sentGrid?: Grid;
  resizeUnconfirmed?: boolean;
  truncated: boolean;
  recovered: boolean;
  mode: Mode;
  inputGeneration?: symbol;
};
type Subscription = { view: View; id: number; through: number; resizing?: boolean };
type Send = (message: ClientMessage) => void;
type Sequenced = Extract<TerminalFrame, { type: "terminal.resize" | "terminal.exit" }>;
const attachErrors = new Set(["UNAVAILABLE", "NOT_FOUND", "CAPACITY", "FORBIDDEN"]);

export class TerminalFeed {
  private view?: View;
  private pending?: View;
  private subscription?: Subscription;
  private attempt = 0;
  // A surface kept by its view across a room switch resumes after what it already rendered.
  private readonly kept = new WeakMap<Surface, View>();
  private queuedInputBytes = 0;
  private inputQueue = Promise.resolve();
  private readonly unbind: () => void;

  constructor(private readonly runtime: ClientRuntime) {
    this.unbind = runtime.bindTerminal({
      frame: (frame, send) => this.receive(frame, send),
      ready: () => { if (!this.subscription) this.attach(); },
      disconnected: () => this.disconnect(),
    });
  }

  dispose() {
    if (this.view) this.unselect(this.view);
    this.unbind();
  }

  select(binding: TerminalBinding) {
    if (this.view) this.unselect(this.view);
    const kept = this.kept.get(binding.surface);
    const resume = kept && sameTarget(kept.target, binding.target) ? kept : undefined;
    const view: View = {
      ...binding, mode: "attaching", truncated: resume?.truncated ?? false, recovered: false, inputGeneration: Symbol(),
      applied: resume?.applied, queued: resume?.queued, writing: Promise.resolve(),
    };
    // Writes still in the renderer finish on the kept view; resume after them.
    if (resume) view.writing = resume.writing.then(() => {
      if ((resume.applied ?? 0) > (view.applied ?? 0)) view.applied = view.queued = resume.applied;
    });
    this.kept.set(binding.surface, view);
    this.view = view;
    this.update(view, this.live ? "attaching" : "disconnected");
    this.attach();
    return () => this.unselect(view);
  }

  retry() {
    if (this.view?.mode === "unavailable") {
      this.view.recovered = false;
      this.attach();
    }
  }

  setGrid(grid: Grid) {
    const view = this.view;
    if (!view) return;
    view.wantedGrid = grid;
    this.sendGrid(view);
  }

  input(bytes: Uint8Array) {
    const subscription = this.subscription;
    if (!subscription || !this.canWrite(subscription) || !bytes.length) return;
    const { view } = subscription;
    const generation = view.inputGeneration;
    if (!generation) return;
    const size = bytes.byteLength;
    if (this.queuedInputBytes + size > 64 * 1024) {
      this.update(view, "control", "Too much input is pending. Try a smaller paste.");
      return;
    }
    this.queuedInputBytes += size;
    this.inputQueue = this.inputQueue.then(async () => {
      for (let offset = 0; offset < size; offset += TERMINAL_FRAME_BYTES) {
        if (view.inputGeneration !== generation || !this.canWrite(subscription)) return;
        const chunk = bytes.subarray(offset, offset + TERMINAL_FRAME_BYTES);
        await this.sendInput(subscription, chunk);
      }
    }).catch(() => {
      if (this.view !== view) return;
      view.inputGeneration = undefined;
      this.update(view, view.mode);
    }).finally(() => { this.queuedInputBytes -= size; });
  }

  resumeInput() {
    const sub = this.subscription;
    if (!sub || sub.view.inputGeneration || !this.canWrite(sub)) return;
    sub.view.inputGeneration = Symbol();
    this.update(sub.view, sub.view.mode);
  }

  private get live() {
    return this.runtime.state.connection === "live";
  }

  private attach() {
    const view = this.view;
    if (!this.live || !view || this.pending || this.subscription) return;
    this.pending = view;
    this.update(view, "attaching");
    const attempt = ++this.attempt;
    const send = () => {
      if (attempt !== this.attempt || this.pending !== view || !this.live) return;
      this.runtime.send({ type: "terminal.attach", ...view.target, access: "control", afterSeq: view.applied });
    };
    // Resume after the last rendered record, so wait for writes still in the renderer.
    if (view.queued === view.applied) send();
    else void view.writing.then(send);
  }

  private unselect(view: View) {
    if (this.view !== view) return;
    this.view = undefined;
    const sub = this.subscription;
    this.subscription = undefined;
    if (sub) this.runtime.send({ type: "terminal.detach", subscriptionId: sub.id });
  }

  private disconnect() {
    this.pending = undefined;
    this.subscription = undefined;
    if (this.view) this.update(this.view, "disconnected");
  }

  private async receive(frame: TerminalFrame | ArrayBuffer, send: Send) {
    if (frame instanceof ArrayBuffer) {
      const { subscriptionId, seq, bytes } = decodeTerminalOutput(new Uint8Array(frame));
      await this.applyRecord(subscriptionId, seq, bytes, send);
      return;
    }
    if (frame.type === "error") {
      if (attachErrors.has(frame.code)) this.failAttach();
      // A roster reset can overtake an attach request. Let the next ready frame retry it.
      else if (frame.code === "NOT_READY" && !this.live) this.pending = undefined;
      return;
    }
    if (frame.type === "terminal.attached") return this.attached(frame, send);
    const sub = this.subscription;
    if (!sub || sub.id !== frame.subscriptionId) return;
    switch (frame.type) {
      case "terminal.resize":
      case "terminal.exit":
        return this.applyRecord(sub.id, frame.seq, frame, send);
      case "terminal.live":
        await sub.view.writing;
        if (this.subscription !== sub) return;
        if (frame.throughSeq !== sub.through || sub.view.applied !== sub.through) {
          return this.recover(sub, send);
        }
        sub.view.recovered = false;
        if (sub.view.mode !== "exited") this.control(sub.view, frame.control);
        return;
      case "terminal.control":
        if (sub.view.mode === "control" || sub.view.mode === "read-only") this.control(sub.view, frame.control);
        return;
      case "terminal.resync":
        if (frame.reason === "gap" || frame.reason === "slow") return this.recover(sub, send);
        this.subscription = undefined;
        this.update(sub.view, "unavailable");
    }
  }

  private failAttach() {
    const view = this.pending;
    this.pending = undefined;
    if (view && view === this.view) this.update(view, "unavailable");
    else if (view) this.attach();
  }

  private attached(frame: Extract<TerminalFrame, { type: "terminal.attached" }>, send: Send) {
    const view = this.pending;
    this.pending = undefined;
    if (!view || view !== this.view || view.target.terminalId !== frame.terminalId ||
        view.target.holderEpoch !== frame.holderEpoch) {
      send({ type: "terminal.detach", subscriptionId: frame.subscriptionId });
      this.attach();
      return;
    }
    this.subscription = { id: frame.subscriptionId, through: frame.throughSeq, view };
    this.update(view, "replaying");
    if (frame.reset) view.surface.reset();
    view.applied = view.queued = frame.afterSeq;
    view.truncated = frame.truncated || (!frame.reset && view.truncated);
    this.applyGrid(view, frame.grid);
    this.update(view, "replaying");
  }

  private async applyRecord(id: number, seq: number, record: Uint8Array | Sequenced, send: Send) {
    const sub = this.subscription;
    if (!sub || sub.id !== id) return;
    const { view } = sub;
    const queued = view.queued ?? 0;
    if (seq <= queued) return;
    if (seq !== queued + 1) return this.recover(sub, send);
    view.queued = seq;
    const applied = () => {
      // A completed renderer write remains applied even if its socket closed before the ACK.
      view.applied = seq;
      if (this.subscription === sub) send({ type: "terminal.ack", subscriptionId: id, seq });
    };
    if (record instanceof Uint8Array) {
      view.writing = view.surface.write(record).then(applied);
      // The renderer keeps write order, so a replay hands it every record without waiting for each one.
      if (view.mode !== "replaying") await view.writing;
      return;
    }
    await view.writing;
    if (this.subscription !== sub) return;
    if (record.type === "terminal.resize") this.applyGrid(view, record.grid);
    else this.update(view, "exited");
    applied();
  }

  private recover(sub: Subscription, send: Send) {
    this.subscription = undefined;
    send({ type: "terminal.detach", subscriptionId: sub.id });
    if (sub.view.recovered) return this.update(sub.view, "unavailable");
    sub.view.recovered = true;
    this.attach();
  }

  private control(view: View, granted: boolean) {
    view.sentGrid = undefined;
    this.update(view, granted ? "control" : "read-only");
    this.sendGrid(view);
  }

  private applyGrid(view: View, grid: Grid) {
    view.observedGrid = grid;
    view.surface.setGrid(grid);
    if (view.resizeUnconfirmed && sameGrid(grid, view.wantedGrid)) {
      view.resizeUnconfirmed = false;
      if (view.mode === "control") this.update(view, view.mode);
    }
  }

  private canWrite(sub: Subscription) {
    return this.subscription === sub && sub.view.mode === "control" && this.live;
  }

  private async sendInput(sub: Subscription, bytes: Uint8Array) {
    const receipt = await this.runtime.command({
      op: "terminal.input", args: {
        ...sub.view.target, subscriptionId: sub.id, bytes: btoa(String.fromCharCode(...bytes)),
      },
    });
    if (receipt.status !== "applied") throw new Error("Input failed");
  }

  private sendGrid(view: View) {
    const sub = this.subscription;
    const grid = view.wantedGrid;
    if (!sub || !grid || sub.resizing || !this.canWrite(sub) || sameGrid(grid, view.sentGrid ?? view.observedGrid)) return;
    sub.resizing = true;
    view.sentGrid = grid;
    void this.runtime.command({
      op: "terminal.resize", args: { ...view.target, subscriptionId: sub.id, grid },
    }).then((receipt) => {
      if (receipt.status !== "applied") throw new Error("Resize failed");
      if (this.subscription === sub && view.sentGrid === grid && view.resizeUnconfirmed) {
        view.resizeUnconfirmed = false;
        this.update(view, view.mode);
      }
    }).catch(() => {
      if (this.subscription !== sub || view.sentGrid !== grid) return;
      view.sentGrid = undefined;
      view.resizeUnconfirmed = true;
      if (this.canWrite(sub)) this.update(view, "control");
    }).finally(() => {
      sub.resizing = false;
      if (this.subscription === sub && !sameGrid(grid, view.wantedGrid)) this.sendGrid(view);
    });
  }

  private update(view: View, mode: Mode, error?: string) {
    view.mode = mode;
    const resizeError = mode === "control" && view.resizeUnconfirmed ? "Resize could not be confirmed." : undefined;
    view.update({ mode, truncated: view.truncated, error: error ?? resizeError, inputPaused: !view.inputGeneration });
  }
}

function sameGrid(first: Grid, second?: Grid) {
  return first.cols === second?.cols && first.rows === second.rows;
}

function sameTarget(first: Target, second: Target) {
  return first.terminalId === second.terminalId && first.holderEpoch === second.holderEpoch;
}
