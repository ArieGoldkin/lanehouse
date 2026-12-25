import { expect, mock, test } from "bun:test";
import type { RequestState } from "../../../packages/contracts/src/index.ts";
import { RequestStates } from "../src/request-state.ts";
import { PushRefusal } from "../src/push.ts";
import { WireClient } from "./wire-client.ts";
import { LaneWorld } from "./lane-fixture.ts";

const web = "https://github.com/example/repository";
const sha = "a".repeat(40);
const target = (branch: string) => ({ web, host: "github" as const, branch, commit: sha });
const request = { number: 42, url: web + "/pull/42", sha, state: "Open" as const };
const wait = async (condition: () => boolean) => {
  for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(5);
  expect(condition()).toBe(true);
};

test("connected pages share reads, focus skips fresh answers and only open requests are polled", async () => {
  let now = Date.now();
  const lanes = ["open", "empty", "closed"].map((id) => ({ id, resolve: async () => target(id) }));
  const reader = mock(async (_project, branches: string[]) => new Map(branches.map((branch) => [branch, {
    request: branch === "open" ? request : branch === "closed" ? { ...request, state: "Closed" as const } : undefined,
  }])));
  const requests = new RequestStates(".", {}, () => lanes, () => now, reader);
  const seen = new Map<string, RequestState>();
  const stop = requests.attach((lane, answer) => seen.set(lane, answer));
  await wait(() => seen.size === 3);
  const stopSecond = requests.attach(() => {});
  await wait(() => reader.mock.calls.length === 2);
  await Bun.sleep(15);
  requests.refresh(undefined, true);
  await Bun.sleep(15);
  expect(reader.mock.calls.length).toBe(2);
  now += 15_000;
  requests.tick();
  await wait(() => reader.mock.calls.length === 3);
  expect(reader.mock.calls[2]?.[1]).toEqual(["open", "empty", "closed"]);
  now += 120_000;
  requests.tick();
  await wait(() => reader.mock.calls.length === 4);
  expect(reader.mock.calls[3]?.[1]).toEqual(["open"]);
  stop();
  stopSecond();
  now += 120_000;
  requests.tick();
  await Bun.sleep(15);
  expect(reader.mock.calls.length).toBe(4);
});

test("failures retain the previous state, and explicit refresh respects rate limits", async () => {
  let now = Date.now();
  const retryAt = now + 1_200_000;
  const reads = mock(async () => new Map([["lane", { request } as { request?: typeof request; problem?: "limited"; retryAt?: number }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", resolve: async () => target("lane") }], () => now, reads);
  let shown: RequestState | undefined;
  const stop = states.attach((_, answer) => { shown = answer; });
  await wait(() => shown?.state === "read");
  reads.mockImplementation(async () => new Map([["lane", { problem: "limited", retryAt }]]));
  states.refresh("lane");
  await wait(() => shown?.state === "unavailable");
  expect(shown).toMatchObject({ last: { request: { number: 42 } }, retryAt: new Date(retryAt).toISOString() });
  now += 900_000;
  states.refresh("lane");
  states.tick();
  await Bun.sleep(15);
  expect(reads.mock.calls.length).toBe(2);
  now = retryAt;
  states.tick();
  await wait(() => reads.mock.calls.length === 3);
  stop();
});

test("a host pause survives removing the lane that received the rate limit", async () => {
  const now = Date.now();
  let branch = "first";
  const reads = mock(async () => new Map([["first", { problem: "limited" as const, retryAt: now + 600_000 }]]));
  const states = new RequestStates(".", {}, () => [{ id: branch, resolve: async () => ({
    ...target(branch), web: web + "-" + branch,
  }) }], () => now, reads);
  const shown = new Map<string, RequestState>();
  const stop = states.attach((id, answer) => shown.set(id, answer));
  await wait(() => shown.get("first")?.state === "unavailable");
  branch = "second";
  states.sync();
  await wait(() => shown.get("second")?.state === "unavailable");
  expect(reads.mock.calls).toHaveLength(1);
  expect(shown.get("second")).toMatchObject({ reason: "limited", retryAt: new Date(now + 600_000).toISOString() });
  stop();
});

test("a local Git failure retains the last reading, loses open authority and retries after two minutes", async () => {
  let now = Date.now();
  let refusal: PushRefusal | undefined;
  const resolve = mock(async () => { if (refusal) throw refusal; return target("lane"); });
  const reads = mock(async () => new Map([["lane", { request }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", resolve }], () => now, reads);
  let shown: RequestState | undefined;
  const stop = states.attach((_, answer) => { shown = answer; });
  await wait(() => shown?.state === "read");
  expect(states.existing(web, "lane")?.number).toBe(42);
  refusal = new PushRefusal("Could not read the branch");
  states.refresh("lane");
  await wait(() => shown?.state === "unavailable");
  expect(shown).toMatchObject({ last: { request: { number: 42 } }, retryAt: new Date(now + 120_000).toISOString() });
  expect(states.existing(web, "lane")).toBeUndefined();
  now += 119_999;
  states.tick();
  expect(resolve.mock.calls).toHaveLength(2);
  refusal = new PushRefusal("No configured origin", true);
  now++;
  states.tick();
  await wait(() => shown?.state === "hidden");
  expect(reads.mock.calls).toHaveLength(1);
  stop();
});

test("turn end, page connect and explicit refresh bypass error backoff while focus waits 15 seconds", async () => {
  let now = Date.now();
  let turn: string | undefined = "turn";
  let problem: "offline" | "error" = "offline";
  let updates = 0;
  const reads = mock(async () => new Map([["lane", { problem }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", turn, resolve: async () => target("lane") }], () => now, reads);
  const stop = states.attach(() => { updates++; });
  await wait(() => updates === 1);
  problem = "error";
  turn = undefined;
  states.sync();
  await wait(() => updates === 2);
  const stopSecond = states.attach(() => {});
  await wait(() => updates === 3);
  states.refresh("lane");
  await wait(() => updates === 4);
  states.refresh(undefined, true);
  now += 14_999;
  states.tick();
  await Bun.sleep(15);
  expect(reads.mock.calls).toHaveLength(4);
  now++;
  states.tick();
  await wait(() => updates === 5);
  stopSecond();
  stop();
});

test("the launch API socket cannot request host state", async () => {
  const world = new LaneWorld();
  try {
    await world.setUp("lanehouse-request-wire-");
    await world.wire(async (peer: WireClient) => {
      peer.send({ type: "worktree.requests.refresh" });
      expect(await peer.take("error")).toMatchObject({ code: "FORBIDDEN" });
    });
  } finally { await world.tearDown(); }
});
