import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeResponse } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { fakeMergeTools, githubChecks, githubReply, githubRun } from "./request-cli-fixture.ts";

setDefaultTimeout(25_000);

const remote = "https://github.com/example/repository";
const mergedSha = "b".repeat(40);
const uuid = "630b9d5e-3f2a-4f7e-8b0c-2d5f9a8c1e42";
const token = "fixture-merge-private-cli";
const id = () => crypto.randomUUID();
let root: string, directory: string, checkout: string, sha: string;
let store: StateStore, holder: HolderProjection, service: CommandService;
let tools: Awaited<ReturnType<typeof fakeMergeTools>>;
const [projectId, worktreeId, laneId, sessionId] = [id(), id(), id(), id()] as const;
let turnId: string, allowed: boolean;
const finishedFacts = () => ({ closed: false, stopped: false, pending: false, turnId,
  outcome: "completed" as const, report: { turnId, kind: "DONE" as const } });
const signal = new AbortController().signal;
function git(cwd: string, ...args: string[]) {
  const child = Bun.spawnSync([Bun.which("git")!, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, env: tools.env });
  if (child.exitCode) throw Error(child.stderr.toString());
  return child.stdout.toString().trim();
}
const initial = { type: "worktree.merge", action: "preview", projectId, worktreeId, laneId, number: 42 } as const;
const preview = (session = "page") => service.worktreeMerge({ ...initial, requestId: id() }, session, signal, () => allowed);
const run = (shown: Extract<MergeResponse, { state: "preview" }>, action: "confirm" | "check" = "confirm", session = "page") =>
  service.worktreeMerge({ ...initial, action, requestId: id(), previewId: shown.previewId, commit: shown.commit }, session, signal, () => allowed);
function fields(changes: object = {}, checks = [githubRun("unit", "SUCCESS")]) {
  const result = githubChecks(checks, undefined, sha);
  Object.assign(result.commits.nodes[0]!.commit, { messageHeadline: "A shown subject" });
  return { ...result, headRefOid: sha, headRefName: "lane/topic", baseRefName: "main",
    title: "<img onerror=alert(1)> Review", mergeCommit: null, isMergeQueueEnabled: false, stack: null, ...changes };
}
const host = (row = fields(), login = "fixture-operator", permission = "WRITE", method = "SQUASH", slug = "example/repository") =>
  ({ body: { data: { viewer: { login }, repository: { nameWithOwner: slug, viewerPermission: permission, viewerDefaultMergeMethod: method, pullRequest: row } } } });
const accepted = { status: 202, body: { status: "pending", details: { uuid } } };
const succeeded = { body: { status: "merged", details: { sha: mergedSha } } };
const respond = (choices: Record<string, object> = {}) => tools.reply({ ...githubReply(fields()), merge: {
  gh: host(), project: host(fields(), "fixture-project"), put: accepted, poll: succeeded, ...choices,
} });
const writes = async () => (await tools.calls()).filter(({ argv }) => argv.includes("PUT"));
async function shown(session = "page") {
  const result = await preview(session);
  expect(result).toMatchObject({ state: "preview", number: 42, target: "main", commit: sha, method: "squash", passed: 1 });
  if (result.state !== "preview") throw Error("Expected merge preview");
  return result;
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-merge-")));
  tools = await fakeMergeTools(directory);
  root = join(directory, "repo");
  checkout = join(directory, "lane");
  git(directory, "init", "-q", "-b", "main", root);
  git(root, "commit", "-qm", "Base", "--allow-empty");
  git(root, "remote", "add", "origin", remote + ".git");
  git(root, "worktree", "add", "-qb", "lane/topic", checkout);
  git(checkout, "commit", "-qm", "A shown subject", "--allow-empty");
  sha = git(checkout, "rev-parse", "HEAD");
  store = new StateStore(directory);
  holder = new HolderProjection(store);
  service = new CommandService(store, holder, id(), { requestEnvironment: tools.env, pushEnvironment: tools.env });
  turnId = id();
  allowed = true;
  const observedAt = new Date().toISOString();
  store.write(() => {
    store.put({ entity: "project", value: { id: projectId, root } });
    store.put({ entity: "worktree", value: { root: checkout, checkout, branch: "lane/topic", baseRef: "main",
      id: worktreeId, projectId, origin: "lanehouse", state: "ready" } });
    store.put({ entity: "session", value: { id: sessionId, projectId, worktreeId, title: "Fixture", createdAt: observedAt, updatedAt: observedAt } });
    store.put({ entity: "agent", value: { id: laneId, sessionId, worktreeId, role: "build", profile: "conversation",
      mode: "protocol", capabilities: [], status: { value: "ready", source: "protocol", observedAt } } });
  });
  spyOn(store.lanes, "facts").mockImplementation(finishedFacts);
  await respond();
});
afterEach(async () => {
  try {
    await service.close();
    holder.close();
    store.close();
  } finally {
    await Promise.all([rm(directory, { recursive: true, force: true }), tools?.close()]);
  }
});

test("confirmation sends one exact guarded PUT, polls the UUID and refreshes", async () => {
  const refresh = spyOn(service.requests, "refresh");
  const open = await shown();
  expect(open).toMatchObject({ account: "fixture-operator", login: "gh", subject: "A shown subject" });
  expect(await writes()).toHaveLength(0);
  expect(await run(open)).toEqual({ state: "merged", commit: mergedSha });
  expect(await writes()).toHaveLength(1);
  const [write] = await writes();
  expect(write?.argv.slice(4)).toEqual(["repos/example/repository/pulls/42/merge-async", "--method", "PUT",
    "-f", "sha=" + sha, "-f", "merge_method=squash", "-f", "merge_action=direct_merge", "-F", "bypass_rules=false",
    "-H", "X-GitHub-Api-Version: 2026-03-10"]);
  expect((await tools.calls()).some(({ argv }) => argv.includes("repos/example/repository/pulls/42/merge-async/" + uuid))).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledWith(laneId, false, remote);
  expect(await run(open)).toMatchObject({ state: "refused" });
  expect(await writes()).toHaveLength(1);
});

for (const [name, changes, reason] of [
  ["head", { headRefOid: "c".repeat(40) }, /new commit/i], ["target", { baseRefName: "release" }, /target/i],
  ["queue", { isMergeQueueEnabled: true }, /queue/i], ["stack", { stack: { id: "stack" } }, /stack/i],
  ["conflict", { mergeable: "CONFLICTING" }, /GitHub blocks/i], ["rules", { mergeStateStatus: "BLOCKED" }, /GitHub blocks/i],
  ["hooks", { mergeStateStatus: "HAS_HOOKS" }, /^This request must be merged on GitHub\.$/u],
  ["computing", { mergeStateStatus: "UNKNOWN" }, /^GitHub is still checking this request\. Try again in a moment\.$/u],
  ["unstable", { mergeStateStatus: "UNSTABLE" }, /^Not all checks have passed\.$/u],
  ["behind", { mergeStateStatus: "BEHIND" }, /Branch is behind/u],
  ["review", { mergeStateStatus: "BLOCKED", mergeable: "UNKNOWN", reviewDecision: "REVIEW_REQUIRED" }, /Needs approval/u],
  ["source", { headRefName: "another-branch" }, /source branch/u], ["draft", { isDraft: true }, /draft/i],
  ["fork", { isCrossRepository: true }, /source branch/u],
  ["review decision", { reviewDecision: "CHANGES_REQUESTED" }, /review decision changed/u],
  ["closed", { state: "CLOSED" }, /closed/i], ["merged", { state: "MERGED" }, /already merged/i],
] as const) {
  test("Confirm refuses changed " + name, async () => {
    const open = await shown();
    await respond({ gh: host(fields(changes)) });
    expect(await run(open)).toMatchObject({ state: "refused", detail: expect.stringMatching(reason), url: remote + "/pull/42" });
    expect(await writes()).toHaveLength(0);
  });
}
for (const [name, checks] of [
  ["no", []], ["old", [githubRun("old", "SUCCESS")]], ["red", [githubRun("lint", "FAILURE")]],
  ["running", [githubRun("lint", null)]], ["cancelled", [githubRun("lint", "CANCELLED")]], ["incomplete", [githubRun("lint", "UNRECOGNIZED")]],
] as const) {
  test("Confirm refuses " + name + " checks", async () => {
    const open = await shown();
    const row = fields({}, [...checks]);
    if (name === "old") row.commits.nodes[0]!.commit.oid = "c".repeat(40);
    await respond({ gh: host(row) });
    expect(await run(open)).toMatchObject({ state: "refused", detail: expect.stringMatching(/checks/i) });
    expect(await writes()).toHaveLength(0);
  });
}
for (const [name, update, reason] of [
  ["account", () => respond({ gh: host(fields(), "fixture-other") }), /account/i],
  ["lookalike", () => respond({ gh: host(fields(), "fixture-opeKator") }), /account/i],
  ["method", () => respond({ gh: host(fields(), "fixture-operator", "WRITE", "MERGE") }), /method/i],
  ["canonical repository", () => respond({ gh: host(fields(), "fixture-operator", "WRITE", "SQUASH", "another/repository") }), /address|repository/i],
  ["permission", () => respond({ gh: host(fields(), "fixture-operator", "READ") }), /may not merge/i],
  ["rate limit", () => respond({ gh: { status: 429, code: 1 } }), /limit/i],
  ["origin", () => git(root, "remote", "set-url", "origin", "https://github.com/example/another.git"), /address/i],
  ["lane commit", () => git(checkout, "commit", "-qm", "New lane commit", "--allow-empty"), /lane.s commit/i],
  ["lane turn", () => { turnId = id(); }, /worked again/i],
  ["sign-out", () => { allowed = false; }, /sign|session/i],
] as const) {
  test("Confirm refuses changed " + name, async () => {
    const open = await shown();
    await update();
    expect(await run(open)).toMatchObject({ state: "refused", detail: expect.stringMatching(reason) });
    expect(await writes()).toHaveLength(0);
  });
}

for (const [scenario, permitted] of [["write", true], ["read only", false], ["not visible", false]] as const) {
  test("the preview and PUT select the correct account with project access " + scenario, async () => {
    const helper = join(tools.env.PATH.split(":")[0]!, "merge-helper");
    await writeFile(helper, "#!/bin/sh\nprintf 'username=misleading-setting\\npassword=fixture-merge-private-project\\n'\n", { mode: 0o700 });
    git(root, "config", "credential.https://github.com.helper", "!merge-helper");
    if (scenario === "read only") await respond({ project: host(fields(), "fixture-project", "READ") });
    if (scenario === "not visible") await respond({ project: { body: {
      data: { viewer: { login: "fixture-project" }, repository: null }, errors: [{ type: "NOT_FOUND" }],
    } } });
    const open = await shown();
    const login = permitted ? "project" : "gh";
    expect(open).toMatchObject({ account: permitted ? "fixture-project" : "fixture-operator", login, otherPushLogin: !permitted });
    expect(await run(open)).toEqual({ state: "merged", commit: mergedSha });
    expect((await writes())[0]).toMatchObject({ mergeIdentity: login });
    expect(await readFile(join(directory, "request-calls"), "utf8")).not.toContain("fixture-merge-private-project");
  });
}

test("two windows and pages cannot reuse a preview or run a concurrent merge of the same request", async () => {
  const first = await shown();
  const second = await shown("other page");
  expect(await run(first, "confirm", "other page")).toMatchObject({ state: "refused" });
  await respond({ poll: { ...succeeded, wait: 300 } });
  const responses = await Promise.all([run(first), run(second, "confirm", "other page"), run(first)]);
  expect(responses.map(({ state }) => state).sort()).toEqual(["merged", "refused", "refused"]);
  expect(await writes()).toHaveLength(1);
});

test("restart and expiry invalidate preview IDs", async () => {
  const fresh = await shown();
  const restarted = new CommandService(store, holder, id(), { requestEnvironment: tools.env });
  try {
    expect(await restarted.worktreeMerge({ ...initial, requestId: id(), action: "confirm", previewId: fresh.previewId, commit: sha },
      "page", signal, () => true)).toMatchObject({ state: "refused" });
  } finally { await restarted.close(); }
  const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 301_000);
  try { expect(await run(fresh)).toMatchObject({ state: "refused" }); }
  finally { clock.mockRestore(); }
  expect(await writes()).toHaveLength(0);
});

test("an unavailable endpoint refuses with no fallback and no token output", async () => {
  const open = await shown();
  await respond({ put: { status: 404, code: 1, error: "GH_TOKEN=" + token, body: { message: token } } });
  const result = await run(open);
  expect(result).toMatchObject({ state: "refused", detail: expect.stringMatching(/does not support|unavailable/i) });
  expect(await writes()).toHaveLength(1);
  expect(JSON.stringify([open, result, await tools.calls(), store.snapshot()])).not.toContain(token);
});

test.each([
  ["stale head", "Pull request head branch was modified.", "The request has a new commit. Nothing was merged. Open the window again to confirm."],
  ["branch rule", "A branch rule refused " + token, "GitHub blocks this merge: A branch rule refused [redacted]"],
])("HTTP 400 with a nested merge failure gives the expected refusal for %s", async (_kind, message, detail) => {
  const open = await shown();
  const refresh = spyOn(service.requests, "refresh");
  await respond({ put: { status: 400, code: 1, body: { status: "failed", details: { message } } } });
  expect(await run(open)).toEqual({ state: "refused", detail, url: open.url });
  expect(refresh.mock.calls).toEqual([[laneId, false, undefined]]);
  expect(await writes()).toHaveLength(1);
  expect((await tools.calls()).some(({ argv }) => argv.includes("repos/example/repository/pulls/42/merge-async/" + uuid))).toBe(false);
});

test("failed async merge reports host reason as text and strips the reflected token and bidi controls", async () => {
  const open = await shown();
  await respond({ poll: { body: { status: "failed", details: { message: "<img onerror=alert(1)> " + token + "\u202e" } } } });
  const result = await run(open);
  expect(result).toMatchObject({ state: "refused", detail: expect.stringContaining("<img onerror=alert(1)>") });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(JSON.stringify(result)).not.toContain("\u202e");
  expect(await writes()).toHaveLength(1);
});

test("a lost reply is unknown and Check only reads the exact request", async () => {
  const open = await shown();
  const refresh = spyOn(service.requests, "refresh");
  await respond({ put: { output: "", error: "network timed out", code: 1 } });
  expect(await run(open)).toEqual({ state: "unknown" });
  expect(await run(open, "check")).toEqual({ state: "open" });
  await respond({ gh: host(fields({ state: "MERGED", mergeCommit: { oid: mergedSha } })) });
  expect(await run(open, "check")).toEqual({ state: "merged", commit: mergedSha });
  expect(refresh.mock.calls).toEqual([[laneId, false, undefined], [laneId, false, remote]]);
  expect(await writes()).toHaveLength(1);
});

test("a switched active gh login does not change the credential pinned at preview", async () => {
  const open = await shown();
  await respond({ auth: { output: "fixture-merge-new-cli" } });
  expect(await run(open)).toEqual({ state: "merged", commit: mergedSha });
  expect((await tools.calls()).filter(({ argv }) => argv[0] === "auth")).toHaveLength(1);
});

for (const [name, location] of [["checkout", () => checkout], ["temporary files", () => directory]] as const) {
  test("merge selects gh from outside lane-writable PATH entries in " + name, async () => {
    const writable = location();
    await writeFile(join(writable, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    tools.env.PATH = writable + ":" + tools.env.PATH;
    expect(await preview()).toMatchObject({ state: "preview", login: "gh", account: "fixture-operator" });
  });
}

test("a confirmation near preview expiry can still check a lost reply after the lane works again", async () => {
  const open = await shown();
  const start = performance.now();
  const clock = spyOn(performance, "now").mockReturnValue(start + 295_000);
  try {
    await respond({ put: { output: "", error: "connection lost", code: 1 } });
    expect(await run(open)).toEqual({ state: "unknown" });
    clock.mockReturnValue(start + 301_000);
    service.merges.expire(() => true);
    turnId = id();
    expect(await run(open, "check")).toEqual({ state: "open" });
    expect(await writes()).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

test("pending polling has a 60-second deadline and sends no second PUT", async () => {
  const open = await shown();
  await respond({ poll: { body: { status: "pending", details: { uuid } } } });
  const original = AbortSignal.timeout.bind(AbortSignal);
  const deadline = new AbortController();
  const clock = spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 60_000 ? deadline.signal : original(ms));
  try {
    const running = run(open);
    const until = performance.now() + 12_000;
    while (!(await tools.calls()).some(({ argv }) => argv.includes("GET")) && performance.now() < until) await Bun.sleep(10);
    expect(service.updateBusy).toBe(true);
    deadline.abort();
    expect(await running).toEqual({ state: "unknown" });
    expect(service.updateBusy).toBe(false);
    expect(clock).toHaveBeenCalledWith(60_000);
    expect((await tools.calls()).filter(({ argv }) => argv.includes("GET"))).toHaveLength(1);
    expect(await writes()).toHaveLength(1);
  } finally { clock.mockRestore(); }
});

test("M1 F4: managed account is shown and review requests do not block CLEAN", async () => {
  await respond({ gh: host(fields({ reviewDecision: "CHANGES_REQUESTED" }), "operator_company") });
  const open = await shown();
  expect(open).toMatchObject({ account: "operator_company", changesRequested: true });
  expect(await run(open)).toEqual({ state: "merged", commit: mergedSha });
});

for (const action of ["confirm", "check"] as const) {
  for (const state of ["MERGED", "CLOSED"] as const) {
    test(`M2 W1: ${action} reads ${state} before a newer head`, async () => {
      const open = await shown();
      if (action === "check") {
        await respond({ put: { output: "", code: 1 } });
        expect(await run(open)).toEqual({ state: "unknown" });
      }
      const refresh = spyOn(service.requests, "refresh");
      await respond({ gh: host(fields({ state, headRefOid: "c".repeat(40), mergeCommit: { oid: mergedSha } })) });
      expect(await run(open, action)).toMatchObject({ state: "refused", url: open.url,
        detail: state === "MERGED" ? "Already merged as bbbbbbbb." : "This request is closed." });
      expect(refresh).toHaveBeenCalledWith(laneId, false, action === "check" && state === "MERGED" ? remote : undefined);
      expect(await writes()).toHaveLength(action === "check" ? 1 : 0);
    });
  }
}

test("M3: unreadable host leaves Check retryable and expired or restarted receipts report uncertainty", async () => {
  const open = await shown();
  await respond({ put: { output: "", code: 1 } });
  expect(await run(open)).toEqual({ state: "unknown" });
  await respond({ gh: { status: 502, code: 1 } });
  expect(await run(open, "check")).toEqual({ state: "unknown" });
  const restarted = new CommandService(store, holder, id(), { requestEnvironment: tools.env });
  try {
    expect(await restarted.worktreeMerge({ ...initial, requestId: id(), action: "check", previewId: open.previewId, commit: sha },
      "page", signal, () => true)).toEqual({ state: "unknown", lost: true });
  } finally { await restarted.close(); }
  const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 361_000);
  try { expect(await run(open, "check")).toEqual({ state: "unknown", lost: true }); }
  finally { clock.mockRestore(); }
  expect(await writes()).toHaveLength(1);
});

test("W2: push defaults and LFS filters do not prevent reviewing a merge", async () => {
  git(root, "config", "push.default", "simple");
  git(root, "config", "filter.lfs.required", "true");
  expect(await preview()).toMatchObject({ state: "preview" });
});

test("W2: unsafe origin config reports the push guard's exact reason", async () => {
  git(root, "config", "url.https://github.com/another/.insteadOf", "https://github.com/example/");
  expect(await preview()).toMatchObject({ state: "refused", detail: expect.stringMatching(/Git setting url\.\*\.insteadof.*prevents a safe merge/u) });
});

test("N6: merge tools live in a test-owned cache folder and are removable", async () => {
  const root = tools.env.PATH.replace(/\/request-tools$/u, "");
  expect(root.startsWith(join(homedir(), ".cache", "lanehouse-merge-tests") + "/")).toBe(true);
  expect(await Bun.file(join(root, "request-tools", "gh")).exists()).toBe(true);
  await tools.close();
  expect(await Bun.file(join(root, "request-tools", "gh")).exists()).toBe(false);
});

test("W3: an unreadable lane lookup resolves to a fixed refusal", async () => {
  spyOn(store.lanes, "facts").mockImplementationOnce(() => { throw new Error("internal fixture text"); });
  expect(await preview()).toEqual({ state: "refused", detail: "Could not safely verify the request or its Git login." });
});

for (const guard of ["checkout", "lane", "expiry"] as const) {
  test("W6: Confirm repeats the " + guard + " check just before sending", async () => {
    const open = await shown();
    let calls = 0;
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    spyOn(store.lanes, "facts").mockImplementation(() => {
      const facts = finishedFacts();
      if (++calls === 2) {
        if (guard === "checkout") git(checkout, "commit", "-qm", "Changed during confirmation", "--allow-empty");
        if (guard === "lane") turnId = crypto.randomUUID();
        if (guard === "expiry") now += 301_000;
      }
      return facts;
    });
    try {
      expect(await run(open)).toMatchObject({ state: "refused", detail: expect.stringMatching(
        guard === "checkout" ? /commit.*changed/u : guard === "lane" ? /worked again/u : /Open the window again/u) });
      expect(await writes()).toHaveLength(0);
    } finally { clock.mockRestore(); }
  });
}
