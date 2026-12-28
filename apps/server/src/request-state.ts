import type { LaneRequest, RequestState } from "../../../packages/contracts/src/index.ts";
import { readRequests, type Destination } from "./request-hosts.ts";
import type { Pipeline } from "./request-checks.ts";
import { PushRefusal } from "./push.ts";

type Target = Destination & { branch: string; commit: string };
type Lane = { id: string; turn?: string; readOnly?: boolean; resolve: (signal: AbortSignal) => Promise<Target | undefined> };
type Slot = { lane: Lane; target?: Target; shown?: RequestState; due: number; retry: number; failures: number; readAt?: number;
  pipeline?: Pipeline; checksSha?: string };
type Send = (id: string, result: RequestState) => void;
const date = (time: number) => new Date(time).toISOString();
const open = (request?: { state: string }) => request?.state === "Open" || request?.state === "Draft";
const lastRead = (shown?: RequestState) => shown?.state === "read" ? { checkedAt: shown.checkedAt, request: shown.request } :
  shown?.state === "unavailable" && shown.last ? { ...shown.last } : undefined;
const checkAge = (checks: LaneRequest["checks"], sha: string | undefined, commit: string): LaneRequest["checks"] =>
  checks && { ...checks, old: sha === commit ? undefined : true };

function wake(slot: Slot, earliest = 0) {
  slot.due = Math.min(Math.max(slot.due, slot.retry), earliest);
  if (slot.lane.readOnly || slot.shown?.state !== "unavailable" || slot.shown.reason !== "limited") slot.retry = 0;
}

export class RequestStates {
  private readonly pages = new Set<Send>();
  private readonly slots = new Map<string, Slot>();
  private readonly hostLimits = new Map<string, number>();
  private running?: AbortController;

  constructor(private readonly directory: string, private readonly env: NodeJS.ProcessEnv, private readonly lanes: () => Lane[],
    private readonly now = Date.now, private readonly read = readRequests) {}

  attach(send: Send) {
    this.pages.add(send);
    for (const [id, { lane, shown }] of this.slots) if (shown) send(id, lane.readOnly ? { state: "hidden" } : shown);
    this.sync();
    this.refresh();
    return () => { if (this.pages.delete(send) && !this.pages.size) this.running?.abort(); };
  }

  sync() {
    if (!this.pages.size) return;
    const lanes = new Set<string>();
    for (const lane of this.lanes()) {
      lanes.add(lane.id);
      const slot = this.slots.get(lane.id);
      if (!slot) this.slots.set(lane.id, { lane, due: 0, retry: 0, failures: 0 });
      else {
        if (slot.lane.turn && slot.lane.turn !== lane.turn) wake(slot);
        slot.lane = lane;
      }
    }
    for (const [id, slot] of this.slots) if (!lanes.has(id)) {
      this.publish(slot, { state: "hidden" });
      this.slots.delete(id);
    }
    queueMicrotask(() => this.tick());
  }

  refresh(laneId?: string, focus = false, web?: string) {
    if (!this.pages.size) return;
    for (const [id, slot] of this.slots) {
      if (laneId && id !== laneId && (!web || slot.target?.web.toLowerCase() !== web.toLowerCase() || !open(lastRead(slot.shown)?.request))) continue;
      wake(slot, focus && slot.readAt !== undefined ? slot.readAt + 15_000 : 0);
    }
    queueMicrotask(() => this.tick());
  }

  existing(web: string, branch: string) {
    for (const { lane, target, shown } of this.slots.values()) {
      if (lane.readOnly || target?.web !== web || target.branch !== branch) continue;
      const request = shown?.state === "read" ? shown.request : undefined;
      if (request && open(request)) return { number: request.number, url: request.url };
    }
  }

  tick() {
    if (!this.pages.size || this.running) return;
    for (const [host, until] of this.hostLimits) if (until <= this.now()) this.hostLimits.delete(host);
    const due = [...this.slots.values()].filter((slot) => Math.max(slot.due, slot.retry) <= this.now());
    if (!due.length) return;
    const run = this.running = new AbortController();
    for (const slot of due) slot.due = Infinity;
    void this.run(due, run.signal).finally(() => { this.running = undefined; this.tick(); });
  }

  private async run(due: Slot[], signal: AbortSignal) {
    const resolve = async (slot: Slot, fallback?: Target) => {
      const target = await slot.lane.resolve(signal).catch((error: unknown) => error instanceof PushRefusal && error.hidden ? undefined : "error" as const);
      if (signal.aborted || this.slots.get(slot.lane.id) !== slot) return;
      if (target === "error") {
        if (fallback) return fallback;
        slot.readAt = this.now();
        slot.retry = slot.readAt + 120_000;
        slot.due = 0;
        if (slot.target) this.publish(slot, { state: "unavailable", reason: "error", host: new URL(slot.target.web).host,
          last: lastRead(slot.shown), retryAt: date(slot.retry) });
        return;
      }
      if (!target && slot.lane.readOnly && open(lastRead(slot.shown)?.request))
        slot.due = Math.min(slot.due, this.now() + 120_000);
      if (target?.web !== slot.target?.web || target?.branch !== slot.target?.branch) {
        slot.pipeline = slot.checksSha = undefined;
        if (target && slot.lane.readOnly && slot.shown) this.publish(slot, { state: "hidden" });
        else slot.shown = undefined;
      }
      slot.target = target;
      if (!target) return this.publish(slot, { state: "hidden" });
      return target;
    };
    const groups = new Map<string, Slot[]>();
    await Promise.all(due.map(async (slot) => {
      const target = await resolve(slot);
      if (!target) return;
      const group = groups.get(target.web) ?? [];
      group.push(slot);
      groups.set(target.web, group);
    }));
    await Promise.all([...groups.values()].map(async (group) => {
      if (signal.aborted) return;
      const target = group[0]!.target!;
      const host = new URL(target.web).host;
      const paused = this.hostLimits.get(host);
      const branches = [...new Set(group.map((slot) => slot.target!.branch))];
      const pipelines = new Map(group.flatMap((slot) => slot.pipeline ? [[slot.target!.branch, slot.pipeline] as const] : []));
      const answers = paused ? undefined : await this.read(target, branches, this.directory, this.env, signal, pipelines).catch(() => undefined);
      if (signal.aborted) return;
      await Promise.all(group.map(async (slot) => {
        const before = slot.target!;
        const answer = answers?.get(before.branch) ?? (paused ? { problem: "limited" as const, retryAt: paused } : { problem: "error" as const });
        const now = this.now();
        const retry = answer.problem === "offline" || answer.problem === "error" || answer.problem === "limited";
        const retryAt = retry ? Math.max(now + 1000, answer.retryAt ?? now + Math.min(900_000, 30_000 * 2 ** slot.failures++)) : 0;
        if (answer.problem === "limited") this.hostLimits.set(host, Math.max(retryAt, this.hostLimits.get(host) ?? 0));
        const current = (slot.lane.readOnly || answer.request?.checks) && !paused ? await resolve(slot, before) : before;
        if (!current || signal.aborted || this.slots.get(slot.lane.id) !== slot) return;
        // The host answer belongs to the branch we asked for, even if the checkout moved meanwhile.
        if (current.branch !== before.branch || current.web !== before.web) { slot.due = 0; return; }
        if (answer.problem) {
          const last = lastRead(slot.shown);
          if (last?.request?.checks) last.request = { ...last.request, checks: checkAge(last.request.checks, slot.checksSha, current.commit) };
          slot.retry = retryAt;
          if (retry || open(last?.request)) slot.due = Math.min(slot.due, retry ? 0 : now + 120_000);
          this.publish(slot, { state: "unavailable", last, reason: answer.problem, host,
            account: answer.account, retryAt: slot.retry ? date(slot.retry) : undefined });
        } else {
          const request = answer.request && (({ sha, checksSha, checks, ...fields }) => ({ ...fields,
            different: sha !== current.commit ? true as const : undefined,
            checks: open(fields) ? checkAge(checks, checksSha, current.commit) : undefined,
          }))(answer.request);
          slot.pipeline = answer.pipeline;
          slot.checksSha = request?.checks ? answer.request?.checksSha : undefined;
          slot.retry = slot.failures = 0;
          if (open(request)) slot.due = Math.min(slot.due, now + (request?.checks?.running || request?.merge === "Merge state not known yet" ? 30_000 : 120_000));
          this.publish(slot, { state: "read", checkedAt: date(now), request });
        }
      }));
    }));
  }

  private publish(slot: Slot, result: RequestState) {
    if (result.state !== "hidden") slot.readAt = this.now();
    slot.shown = result;
    for (const send of this.pages) send(slot.lane.id, result);
  }
}
