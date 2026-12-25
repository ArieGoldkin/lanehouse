import type { RequestState } from "../../../packages/contracts/src/index.ts";
import { readRequests, type Destination } from "./request-hosts.ts";

type Target = Destination & { branch: string; commit: string };
type Lane = { id: string; turn?: string; resolve: (signal: AbortSignal) => Promise<Target | undefined> };
type Slot = { lane: Lane; target?: Target; shown?: RequestState; due: number; retry: number; failures: number };
type Send = (id: string, result: RequestState) => void;
const date = (time: number) => new Date(time).toISOString();
const open = (request?: { state: string }) => request?.state === "Open" || request?.state === "Draft";

export class RequestStates {
  private readonly pages = new Set<Send>();
  private readonly slots = new Map<string, Slot>();
  private readonly hostLimits = new Map<string, number>();
  private running?: AbortController;

  constructor(private readonly directory: string, private readonly env: NodeJS.ProcessEnv, private readonly lanes: () => Lane[],
    private readonly now = Date.now, private readonly read = readRequests) {}

  attach(send: Send) {
    this.pages.add(send);
    for (const [id, { shown }] of this.slots) if (shown) send(id, shown);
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
        if (slot.lane.turn && slot.lane.turn !== lane.turn) slot.due = 0;
        slot.lane = lane;
      }
    }
    for (const [id, slot] of this.slots) if (!lanes.has(id)) {
      this.publish(slot, { state: "hidden" });
      this.slots.delete(id);
    }
    queueMicrotask(() => this.tick());
  }

  refresh(laneId?: string, focus = false) {
    if (!this.pages.size) return;
    for (const [id, slot] of this.slots) {
      if (laneId && id !== laneId) continue;
      const earliest = focus && slot.shown?.state === "read" ? Date.parse(slot.shown.checkedAt) + 15_000 : 0;
      slot.due = Math.min(slot.due, earliest);
    }
    queueMicrotask(() => this.tick());
  }

  existing(web: string, branch: string) {
    for (const { target, shown } of this.slots.values()) {
      if (target?.web !== web || target.branch !== branch) continue;
      const request = shown?.state === "read" ? shown.request : shown?.state === "unavailable" ? shown.last?.request : undefined;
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
    const groups = new Map<string, Slot[]>();
    await Promise.all(due.map(async (slot) => {
      const target = await slot.lane.resolve(signal).catch(() => undefined);
      if (signal.aborted || this.slots.get(slot.lane.id) !== slot) return;
      if (target?.web !== slot.target?.web || target?.branch !== slot.target?.branch) slot.shown = undefined;
      slot.target = target;
      if (!target) return this.publish(slot, { state: "hidden" });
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
      const answers = paused ? undefined : await this.read(target, branches, this.directory, this.env, signal).catch(() => undefined);
      if (signal.aborted) return;
      for (const slot of group) {
        if (this.slots.get(slot.lane.id) !== slot) continue;
        const answer = answers?.get(slot.target!.branch) ?? (paused ? { problem: "limited" as const, retryAt: paused } : { problem: "error" as const });
        const now = this.now();
        if (answer.problem) {
          const last = slot.shown?.state === "read" ? { checkedAt: slot.shown.checkedAt, request: slot.shown.request } :
            slot.shown?.state === "unavailable" ? slot.shown.last : undefined;
          const retry = answer.problem === "offline" || answer.problem === "error" || answer.problem === "limited";
          slot.retry = retry ? Math.max(now + 1000, answer.retryAt ?? now + Math.min(900_000, 30_000 * 2 ** slot.failures++)) : 0;
          if (answer.problem === "limited") this.hostLimits.set(host, Math.max(slot.retry, this.hostLimits.get(host) ?? 0));
          if (retry || open(last?.request)) slot.due = Math.min(slot.due, retry ? 0 : now + 120_000);
          this.publish(slot, { state: "unavailable", last, reason: answer.problem, host,
            account: answer.account, retryAt: slot.retry ? date(slot.retry) : undefined });
        } else {
          const request = answer.request && (({ sha, ...fields }) => ({ ...fields, different: sha !== slot.target!.commit ? true as const : undefined }))(answer.request);
          slot.retry = slot.failures = 0;
          if (open(answer.request)) slot.due = Math.min(slot.due, now + 120_000);
          this.publish(slot, { state: "read", checkedAt: date(now), request });
        }
      }
    }));
  }

  private publish(slot: Slot, result: RequestState) {
    slot.shown = result;
    for (const send of this.pages) send(slot.lane.id, result);
  }
}
