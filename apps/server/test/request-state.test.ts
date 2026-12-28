import { expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestState, Worktree } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import type { readRequests } from "../src/request-hosts.ts";
import { RequestStates } from "../src/request-state.ts";
import { PushRefusal, requestTarget } from "../src/push.ts";
import { StateStore } from "../src/store.ts";
import { WireClient } from "./wire-client.ts";
import { LaneWorld } from "./lane-fixture.ts";

const web = "https://github.com/example/repository";
const sha = "a".repeat(40);
const target = (branch: string) => ({ web, host: "github" as const, branch, commit: sha });
const request = { number: 42, url: web + "/pull/42", sha, state: "Open" as const };
const gitTestTimeout = 30_000;
const wait = async (condition: () => boolean) => {
  const deadline = performance.now() + 10_000;
  while (!condition() && performance.now() < deadline) await Bun.sleep(5);
  expect(condition()).toBe(true);
};

async function checkoutFixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-own-request-")));
  const project = join(dir, "project");
  const linked = join(dir, "linked");
  const clone = join(project, "clone");
  const env = { HOME: dir, PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const close = () => rm(dir, { recursive: true, force: true });
  try {
    git(dir, "init", "-q", "-b", "trunk", project);
    git(project, "commit", "-qm", "Base", "--allow-empty");
    git(dir, "clone", "-q", "--depth=1", new URL("file://" + project).href, clone);
    git(project, "remote", "add", "origin", web + ".git");
    git(project, "worktree", "add", "-qb", "lane/first", linked);
    git(linked, "commit", "-qm", "First", "--allow-empty");
    return { dir, project, linked, clone, env, git, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("an external linked worktree and an independent shallow clone use their own checkout, origin and tip", async () => {
  const { project, linked, clone, env, git, close } = await checkoutFixture();
  try {
    const subfolder = join(linked, "subfolder");
    await mkdir(subfolder);
    const independent = web + "-other";
    git(clone, "remote", "set-url", "origin", independent + ".git");
    git(clone, "config", "remote.origin.promisor", "true");
    git(clone, "switch", "-qc", "main");
    git(clone, "commit", "-qm", "Clone tip", "--allow-empty");
    const resolve = (root: string) => requestTarget({ root, projectId: "project", id: "lane" }, project, env, AbortSignal.timeout(gitTestTimeout));
    expect(await resolve(subfolder)).toEqual({ host: "github", web, branch: "lane/first", commit: git(linked, "rev-parse", "HEAD") });
    expect(await resolve(clone)).toEqual({ host: "github", web: independent, branch: "main", commit: git(clone, "rev-parse", "HEAD") });
  } finally { await close(); }
}, gitTestTimeout);

test.each(["detached", "default", "main", "master", "project", "project link", "project Git link", "project Git pointer", "gone", "non-Git", "unborn",
  "no origin", "unsupported origin", "unsafe origin"] as const)("the external request is hidden for %s", async (reason) => {
  const { dir, project, linked, env, git, close } = await checkoutFixture();
  let folder = linked;
  try {
    switch (reason) {
      case "detached": git(linked, "switch", "-q", "--detach"); break;
      case "default": git(linked, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/lane/first"); break;
      case "main":
      case "master": git(linked, "switch", "-qc", reason); break;
      case "project": folder = project; break;
      case "project link":
        await mkdir(join(project, "subfolder"));
        folder = join(dir, "alias");
        await symlink(join(project, "subfolder"), folder);
        break;
      case "project Git link":
      case "project Git pointer":
        folder = join(dir, "another-folder");
        await mkdir(folder);
        if (reason === "project Git link") await symlink(join(project, ".git"), join(folder, ".git"), "dir");
        else await writeFile(join(folder, ".git"), `gitdir: ${join(project, ".git")}\n`);
        break;
      case "gone": await rm(linked, { recursive: true }); break;
      case "non-Git": folder = dir; break;
      case "unborn":
        folder = join(dir, "empty");
        git(dir, "init", "-q", "-b", "feature", folder);
        git(folder, "remote", "add", "origin", web + ".git");
        break;
      case "no origin": git(linked, "remote", "remove", "origin"); break;
      case "unsupported origin": git(linked, "remote", "set-url", "origin", "https://example.invalid/group/repo"); break;
      case "unsafe origin": git(linked, "remote", "set-url", "origin", "https://fixture@github.com/example/repository"); break;
    }
    // A hidden refusal is the scheduler's other representation of an ineligible target.
    const resolved = await requestTarget({ root: folder, projectId: "project", id: "lane" }, project, env, AbortSignal.timeout(gitTestTimeout))
      .catch((error: unknown) => { if (!(error instanceof PushRefusal && error.hidden)) throw error; });
    expect(resolved).toBeUndefined();
  } finally { await close(); }
}, gitTestTimeout);

async function requestService() {
  const fixture = await checkoutFixture();
  const state = join(fixture.dir, "state");
  await mkdir(state, { mode: 0o700 });
  const store = new StateStore(state);
  const holder = new HolderProjection(store);
  const service = new CommandService(store, holder, crypto.randomUUID(), { requestEnvironment: fixture.env });
  const projectId = crypto.randomUUID();
  const reader = spyOn(service.requests as unknown as { read: typeof readRequests }, "read");
  const updates = new Map<string, RequestState>();
  let order = 0;
  function lane(folder: string, owned: Partial<Worktree> = {}) {
    const worktreeId = store.findWorktree(projectId, folder)?.id ?? crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const laneId = crypto.randomUUID();
    const time = new Date(Date.UTC(2026, 0, 1) + order++).toISOString();
    store.write(() => {
      store.put({ entity: "project", value: { id: projectId, root: fixture.project } });
      store.put({ entity: "worktree", value: { ...owned, id: worktreeId, projectId, root: folder } });
      store.put({ entity: "session", value: { id: sessionId, projectId, worktreeId, title: "Fixture lane", createdAt: time, updatedAt: time } });
      store.put({ entity: "agent", value: { id: laneId, sessionId, worktreeId, role: "build", profile: "conversation",
        mode: "protocol", capabilities: [], status: { value: "ready", source: "protocol", observedAt: time } } });
      store.lanes.saveLink({ projectId, agentId: laneId, parentAgentId: null, provider: "claude", role: "build", taskFile: null, startedAt: time });
    });
    return { projectId, laneId, worktreeId };
  }
  let stop: (() => void) | undefined;
  return { ...fixture, service, store, reader, updates, lane,
    attach: (onUpdate?: (result: RequestState) => void) => {
      stop = service.requests.attach((id, result) => { updates.set(id, result); onUpdate?.(result); });
    },
    async close() {
      stop?.();
      reader.mockRestore();
      await service.close();
      holder.close();
      store.close();
      await fixture.close();
    },
  };
}

test("two external lanes share one host read and their result never supplies push authority", async () => {
  const { clone, linked, git, lane, service, store, attach, updates, reader, close } = await requestService();
  try {
    git(clone, "remote", "set-url", "origin", web + ".git");
    git(clone, "switch", "-qc", "lane/first");
    git(clone, "commit", "-qm", "Clone change", "--allow-empty");
    const first = lane(clone), second = lane(clone);
    const matching = { ...request, sha: git(clone, "rev-parse", "HEAD") };
    reader.mockImplementation(async (_dest, branches) => new Map(branches.map((branch) => [branch, { request: matching }])));
    attach();
    await wait(() => [first, second].every(({ laneId }) => updates.get(laneId)?.state === "read"));
    expect(reader.mock.calls).toHaveLength(1);
    expect(reader.mock.calls[0]?.[1]).toEqual(["lane/first"]);
    for (const { laneId } of [first, second]) {
      expect(updates.get(laneId)).toMatchObject({ state: "read", request: { number: 42 } });
      expect(updates.get(laneId)).not.toMatchObject({ request: { different: true } });
    }
    expect(service.requests.existing(web, "lane/first")).toBeUndefined();
    const owned = lane(linked, { origin: "lanehouse", state: "ready", checkout: linked, branch: "lane/first", baseRef: "trunk" });
    service.requests.sync();
    await wait(() => updates.get(owned.laneId)?.state === "read");
    expect(updates.get(owned.laneId)).toMatchObject({ request: { different: true } });
    reader.mockImplementation(async () => new Map([["lane/first", { request: { ...matching, number: 43, url: web + "/pull/43" } }]]));
    service.requests.refresh(first.laneId);
    await wait(() => {
      const result = updates.get(first.laneId);
      return result?.state === "read" && result.request?.number === 43;
    });
    expect(service.requests.existing(web, "lane/first")?.number).toBe(42);

    const facts = spyOn(store.lanes, "facts").mockReturnValue({ closed: false, stopped: false, pending: false,
      turnId: "turn", outcome: "completed", report: { turnId: "turn", kind: "DONE" } });
    try {
      expect(await service.worktreePush({ ...first, type: "worktree.push", action: "preview", requestId: crypto.randomUUID() },
        "page", AbortSignal.timeout(gitTestTimeout), () => {})).toEqual({
        state: "refused", detail: "Only a finished lane on its own worktree can be pushed.",
      });
    } finally { facts.mockRestore(); }
  } finally { await close(); }
}, gitTestTimeout);

test("a host answer for a branch left during the read never lands on the lane", async () => {
  const { linked, git, lane, service, attach, reader, close } = await requestService();
  const { laneId } = lane(linked);
  const oldAnswer = Promise.withResolvers<void>();
  const nextAnswer = Promise.withResolvers<void>();
  const shown: RequestState[] = [];
  const numbers = () => shown.flatMap((state) => state.state === "read" && state.request ? [state.request.number] : []);
  try {
    reader.mockImplementation(async (_dest, [branch]) => {
      if (branch === "lane/first") await oldAnswer.promise;
      if (branch === "lane/third") await nextAnswer.promise;
      return new Map([[branch!, { request: { ...request, number: branch === "lane/first" ? 42 : 43 } }]]);
    });
    attach((result) => shown.push(result));
    await wait(() => reader.mock.calls.length === 1);
    git(linked, "switch", "-qc", "lane/second");
    oldAnswer.resolve();
    await wait(() => numbers().includes(43));
    expect(numbers()).toEqual([43]);
    git(linked, "switch", "-qc", "lane/third");
    service.requests.refresh(laneId);
    await wait(() => reader.mock.calls.length === 3);
    expect(shown.at(-1)).toEqual({ state: "hidden" });
    nextAnswer.resolve();
    await wait(() => numbers().length === 2);
  } finally {
    oldAnswer.resolve();
    nextAnswer.resolve();
    await close();
  }
}, gitTestTimeout);

test("reconnecting after switching branches does not replay the old request", async () => {
  const { linked, git, lane, service, attach, reader, close } = await requestService();
  lane(linked);
  let first: RequestState | undefined;
  const shown: RequestState[] = [];
  const detach = service.requests.attach((_id, result) => { first = result; });
  try {
    reader.mockImplementation(async (_dest, [branch]) => new Map([[branch!, { request: branch === "lane/first" ? request : undefined }]]));
    await wait(() => first?.state === "read");
    detach();
    git(linked, "switch", "-qc", "lane/next");
    attach((result) => shown.push(result));
    expect(shown).toEqual([{ state: "hidden" }]);
    await wait(() => shown.some((result) => result.state === "read" && !result.request));
    expect(shown.some((result) => result.state === "read" && result.request?.number === 42)).toBe(false);
  } finally { detach(); await close(); }
}, gitTestTimeout);

test("a branch switch during a host read still honors the host rate limit", async () => {
  const { linked, git, lane, attach, reader, updates, close } = await requestService();
  const { laneId } = lane(linked);
  const rateLimit = Promise.withResolvers<void>();
  const retryAt = Date.now() + 300_000;
  try {
    reader.mockImplementation(async (_dest, [branch]) => {
      if (branch !== "lane/first") return new Map([[branch!, { request }]]);
      await rateLimit.promise;
      return new Map([[branch, { problem: "limited", retryAt }]]);
    });
    attach();
    await wait(() => reader.mock.calls.length === 1);
    git(linked, "switch", "-qc", "lane/next");
    rateLimit.resolve();
    await wait(() => updates.get(laneId)?.state === "unavailable");
    expect(updates.get(laneId)).toMatchObject({ reason: "limited", retryAt: new Date(retryAt).toISOString() });
    expect(reader.mock.calls).toHaveLength(1);
  } finally { rateLimit.resolve(); await close(); }
}, gitTestTimeout);

test.each(["Open", "Draft"] as const)("a temporarily detached checkout retries a hidden %s request in two minutes", async (state) => {
  let now = Date.now();
  let hasBranch = true;
  let shown: RequestState | undefined;
  const resolve = mock(async () => hasBranch ? target("lane") : undefined);
  const reads = mock(async () => new Map([["lane", { request: { ...request, state } }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", readOnly: true, resolve }], () => now, reads);
  const stop = states.attach((_, result) => { shown = result; });
  try {
    await wait(() => shown?.state === "read");
    hasBranch = false;
    now += 120_000;
    states.tick();
    await wait(() => shown?.state === "hidden");
    expect(reads).toHaveBeenCalledTimes(1);

    hasBranch = true;
    now += 119_999;
    states.tick();
    await Bun.sleep(0);
    expect(resolve).toHaveBeenCalledTimes(3);
    now++;
    states.tick();
    await Bun.sleep(0);
    expect(shown).toMatchObject({ state: "read", request: { number: 42, state } });
    expect(reads).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});

test("waking a read-only lane during a host limit clears the previous branch without a host read", async () => {
  const now = Date.now();
  const retryAt = now + 300_000;
  let branch = "first";
  let shown: RequestState | undefined;
  const reads = mock<typeof readRequests>(async () => new Map([["first", { request }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", readOnly: true, resolve: async () => target(branch) }], () => now, reads);
  const stop = states.attach((_, result) => { shown = result; });
  try {
    await wait(() => shown?.state === "read");
    reads.mockImplementation(async () => new Map([["first", { problem: "limited", retryAt }]]));
    states.refresh("lane");
    await wait(() => shown?.state === "unavailable");
    expect(shown).toMatchObject({ last: { request: { number: 42 } } });

    branch = "next";
    states.refresh("lane");
    await Bun.sleep(0);
    expect(shown).toMatchObject({ state: "unavailable", reason: "limited", last: undefined });
    expect(reads).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});

test("request commit comparison uses the checkout tip read after the host answer", async () => {
  const answer = Promise.withResolvers<void>();
  let commit = request.sha;
  let shown: RequestState | undefined;
  const reads = mock(async () => {
    await answer.promise;
    return new Map([["lane", { request }]]);
  });
  const lane = { id: "lane", readOnly: true, resolve: async () => ({ ...target("lane"), commit }) };
  const states = new RequestStates(".", {}, () => [lane], Date.now, reads);
  const stop = states.attach((_, result) => { shown = result; });
  try {
    await wait(() => reads.mock.calls.length === 1);
    commit = "b".repeat(40);
    answer.resolve();
    await wait(() => shown?.state === "read");
    expect(shown).toMatchObject({ state: "read", request: { number: 42, different: true } });
  } finally { answer.resolve(); stop(); }
});

test("a failed second checkout read keeps the good host answer and first commit", async () => {
  let shown: RequestState | undefined;
  const resolve = mock(async () => target("lane"));
  resolve.mockImplementationOnce(async () => target("lane"));
  resolve.mockImplementationOnce(async () => { throw new Error("could not read the tip again"); });
  const checks = { passed: 1, failed: 0, running: 0, waiting: 0, cancelled: 0, failures: [] };
  const reads = mock(async () => new Map([["lane", { request: { ...request, checks, checksSha: sha } }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", resolve }], Date.now, reads);
  const stop = states.attach((_, result) => { shown = result; });
  try {
    await wait(() => shown !== undefined);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(shown).toMatchObject({ state: "read", request: { state: "Open", checks: { passed: 1, old: undefined } } });
  } finally { stop(); }
});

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

test("mixed failed and running checks poll at 30 seconds, manual checks wait for the ordinary interval", async () => {
  let now = Date.now();
  const counts = { passed: 0, failed: 1, running: 2, waiting: 0, cancelled: 0, failures: [{ name: "test" }] };
  const lanes = ["active", "manual", "finished"].map((id) => ({ id, resolve: async () => target(id) }));
  const reads = mock(async (_project, branches: string[]) => new Map(branches.map((branch) => [branch, {
    request: { ...request, checksSha: sha, state: branch === "finished" ? "Merged" as const : request.state,
      checks: branch === "manual" ? { ...counts, running: 0, waiting: 1 } : counts },
  }])));
  const states = new RequestStates(".", {}, () => lanes, () => now, reads);
  const shown = new Map<string, RequestState>();
  const stop = states.attach((id, state) => shown.set(id, state));
  try {
    await wait(() => shown.size === 3);
    expect(shown.get("finished")).toMatchObject({ state: "read", request: { state: "Merged", checks: undefined } });
    now += 29_999;
    states.tick();
    expect(reads.mock.calls).toHaveLength(1);
    now++;
    states.tick();
    await wait(() => reads.mock.calls.length === 2);
    expect(reads.mock.calls[1]?.[1]).toEqual(["active"]);
    await Bun.sleep(15);
    now += 90_000;
    states.tick();
    await wait(() => reads.mock.calls.length === 3);
    expect(reads.mock.calls[2]?.[1]).toEqual(["active", "manual"]);
    stop();
    now += 120_000;
    states.tick();
    expect(reads.mock.calls).toHaveLength(3);
  } finally { stop(); }
});

test("a completed merge refreshes its own lane and the repository's other open requests immediately", async () => {
  const lanes = ["merged", "sibling", "closed", "empty", "elsewhere"].map((id) => ({ id,
    resolve: async () => ({ ...target(id), web: id === "elsewhere" ? web + "-other" : web }),
  }));
  let hasMerged = false;
  const reads = mock(async (_project, branches: string[]) => new Map(branches.map((branch) => [branch, {
    request: branch === "empty" ? undefined : { ...request, state: branch === "closed" ? "Closed" as const :
      branch === "merged" && hasMerged ? "Merged" as const : request.state },
  }])));
  const states = new RequestStates(".", {}, () => lanes, () => 0, reads);
  const shown = new Map<string, RequestState>();
  const stop = states.attach((id, result) => shown.set(id, result));
  try {
    await wait(() => shown.size === 5);
    reads.mockClear();
    hasMerged = true;
    states.refresh("merged", false, web);
    await wait(() => reads.mock.calls.length === 1);
    expect(reads.mock.calls.map(([, branches]) => branches)).toEqual([["merged", "sibling"]]);
    await wait(() => {
      const result = shown.get("merged");
      return result?.state === "read" && result.request?.state === "Merged";
    });
  } finally { stop(); }
});

test("an open request without a known merge state polls at the running-check pace until it becomes known", async () => {
  let now = 0;
  let merge: "Merge state not known yet" | "Can merge" = "Merge state not known yet";
  let updates = 0;
  const reads = mock(async () => new Map([["lane", { request: { ...request, merge } }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", resolve: async () => target("lane") }], () => now, reads);
  const stop = states.attach(() => { updates++; });
  try {
    await wait(() => updates === 1);
    now = 29_999;
    states.tick();
    expect(reads).toHaveBeenCalledTimes(1);
    now++;
    merge = "Can merge";
    states.tick();
    await Bun.sleep(15);
    expect(reads).toHaveBeenCalledTimes(2);
    await wait(() => updates === 2);
    now += 30_000;
    states.tick();
    expect(reads).toHaveBeenCalledTimes(2);
    now += 90_000;
    states.tick();
    await wait(() => updates === 3);
  } finally { stop(); }
});

test("check commit, independent of the request head, determines whether current and retained checks are old", async () => {
  let commit = sha;
  let shown: RequestState | undefined;
  const counts = { passed: 1, failed: 0, running: 0, waiting: 0, cancelled: 0, failures: [] };
  const checked = { ...request, checksSha: "b".repeat(40), checks: counts };
  const reads = mock(async () => new Map([["lane", { request: checked } as { request?: typeof checked; problem?: "login" }]]));
  const states = new RequestStates(".", {}, () => [{ id: "lane", resolve: async () => ({ ...target("lane"), commit }) }], Date.now, reads);
  const stop = states.attach((_, result) => { shown = result; });
  try {
    await wait(() => shown?.state === "read");
    expect(shown).toMatchObject({ state: "read", request: { different: undefined, checks: { passed: 1, old: true } } });
    expect(shown && "request" in shown && shown.request).not.toHaveProperty("checksSha");
    commit = checked.checksSha;
    reads.mockImplementation(async () => new Map([["lane", { problem: "login" }]]));
    states.refresh("lane");
    await wait(() => shown?.state === "unavailable");
    expect(shown).toMatchObject({ state: "unavailable", last: { request: { checks: { passed: 1, old: undefined } } } });
  } finally { stop(); }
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
