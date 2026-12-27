import { expect, test } from "bun:test";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaneRequest } from "../../../packages/contracts/src/index.ts";
import { readRequests } from "../src/request-hosts.ts";
import { fakeRequestTools, githubChecks, githubReply, githubRow, githubRun, sha } from "./request-cli-fixture.ts";

async function fixture(run: (tools: Awaited<ReturnType<typeof fakeRequestTools>>,
  read: (web?: string, branches?: string[], previous?: Parameters<typeof readRequests>[5]) => ReturnType<typeof readRequests>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-request-host-"));
  try {
    const tools = await fakeRequestTools(dir);
    await run(tools, (web = "https://github.com/example/repository", branches = ["lane/fixture"], previous) =>
      readRequests({ host: web.includes("github") ? "github" : "gitlab", web }, branches, dir, tools.env, AbortSignal.timeout(3000), previous));
  } finally { await rm(dir, { force: true, recursive: true }); }
}

test("GitHub batches branch variables, excludes forks and uses the host's own merge reason", () => fixture(async (tools, read) => {
  const missing = Bun.spawn([Bun.which("gh", { PATH: tools.env.PATH })!, "api", "--hostname", "github.com", "--include", "--method", "POST"],
    { env: tools.env, stderr: "pipe" });
  expect(await new Response(missing.stderr).text()).toContain("accepts 1 arg(s), received 0");
  expect(await missing.exited).toBe(1);
  await tools.reply(githubReply({ ...githubRow, number: 45, isCrossRepository: true },
    { ...githubRow, state: "MERGED", number: 44 }, { ...githubRow, mergeStateStatus: "UNSTABLE" }));
  expect((await read()).get("lane/fixture")).toMatchObject({ request: { number: 42, state: "Open", merge: "Checks have not passed", sha } });
  const call = await tools.call();
  expect(call.argv.slice(4, 7)).toEqual(["graphql", "--method", "POST"]);
  expect(call.argv).toContain("b0=lane/fixture");
  expect(call.argv).toContain("owner=example");
  expect(call.argv).toContain("repo=repository");
  expect(call.argv).toContain("github.com");
  expect(call.argv).not.toContain("-F");
  expect(call.files).toEqual([]);
  expect(call.keys).toEqual(["GH_NO_EXTENSION_UPDATE_NOTIFIER", "GH_NO_UPDATE_NOTIFIER", "GH_PROMPT_DISABLED", "GLAB_CHECK_UPDATE", "GLAB_NO_PROMPT"]);
  await read();
  expect((await tools.call()).cwd).toBe(call.cwd);
  expect((await lstat(call.cwd)).mode & 0o777).toBe(0o700);
  expect(await readdir(call.cwd)).toEqual([]);
}));

test("GitHub follows a branch cursor before choosing the newer closed request", () => fixture(async (tools, read) => {
  await tools.reply({
    body: { data: { repository: { b0: {
      nodes: [{ ...githubRow, number: 51, state: "CLOSED" }],
      pageInfo: { hasNextPage: true, endCursor: "fixture-cursor" },
    } } } },
    after: githubReply({ ...githubRow, isDraft: true }),
  });
  expect((await read()).get("lane/fixture")).toMatchObject({ request: { number: 42, state: "Draft" } });
  expect((await tools.call()).argv).toContain("c0=fixture-cursor");
  await tools.reply(githubReply({ ...githubRow, headRefOid: null }));
  expect((await read()).get("lane/fixture")).toEqual({ problem: "error", account: "fixture", retryAt: undefined });
}));

test("GitLab sends a GET for the checked host and ignores a same-named fork branch", () => fixture(async (tools, read) => {
  const mr = { iid: 42, state: "opened", draft: false, sha, project_id: 3, target_project_id: 3, source_project_id: 3,
    source_branch: "lane/fixture", detailed_merge_status: "ci_must_pass", web_url: "https://example.invalid" };
  await tools.reply({ body: [{ ...mr, iid: 43, source_project_id: 4 }, mr] });
  const url = "https://gitlab.example.test/group/nested/repository";
  expect((await read(url)).get("lane/fixture")).toMatchObject({ request: { number: 42, state: "Open",
    merge: "Checks have not passed", url: url + "/-/merge_requests/42" } });
  expect((await tools.calls())[0]?.argv).toEqual(["api", "--hostname", "gitlab.example.test", "--include", "--method", "GET",
    "projects/group%2Fnested%2Frepository/merge_requests?scope=all&source_branch=lane%2Ffixture&order_by=created_at&sort=desc&per_page=30&page=1"]);
}));

test("GitLab follows a numeric page, skips deleted forks, and stops at a blank page header", () => fixture(async (tools, read) => {
  const mr = { iid: 42, state: "opened", draft: false, sha, project_id: 3, target_project_id: 3, source_project_id: 3,
    source_branch: "lane/fixture", detailed_merge_status: "mergeable" };
  await tools.reply({ branches: {
    "lane/fixture:1": { body: [{ ...mr, source_project_id: null }], headers: "X-Next-Page: 2\r\nX-Page: 1\r\n" },
    "lane/fixture:2": { body: [{ ...mr, state: "merged" }], headers: "X-Next-Page:\r\nX-Page: 2\r\n" },
  } });
  expect((await read("https://gitlab.example.test/group/repository")).get("lane/fixture")).toMatchObject({
    request: { number: 42, state: "Merged" },
  });
  expect((await tools.call()).argv.at(-1)).toEndWith("page=2");
  await tools.reply({ body: [], headers: "X-Next-Page: \r\nX-Page: 1\r\n" });
  expect((await read("https://gitlab.example.test/group/repository")).get("lane/fixture")).toEqual({ request: undefined });
}));

type Checks = NonNullable<LaneRequest["checks"]>;
const counts: Checks = { passed: 0, failed: 0, running: 0, waiting: 0, cancelled: 0, failures: [] };

const githubCases: { label: string; runs: object[]; checks: Checks | undefined }[] = [
  { label: "passed", runs: [githubRun("unit", "SUCCESS"), { __typename: "StatusContext", state: "SUCCESS", context: "typecheck" }], checks: { ...counts, passed: 2 } },
  { label: "failed", runs: [githubRun("unit", "FAILURE")], checks: { ...counts, failed: 1, failures: [{ name: "unit" }] } },
  { label: "running", runs: [githubRun("unit", null)], checks: { ...counts, running: 1 } },
  { label: "mixed", runs: [githubRun("unit", "SUCCESS"), githubRun("build", null), githubRun("style", "FAILURE"), githubRun("publish", "SKIPPED")],
    checks: { ...counts, passed: 1, running: 1, failed: 1, failures: [{ name: "style" }] } },
  { label: "cancelled", runs: [githubRun("unit", "CANCELLED")], checks: { ...counts, cancelled: 1 } },
  { label: "empty", runs: [], checks: undefined },
  { label: "skipped only", runs: [githubRun("unit", "SKIPPED")], checks: undefined },
  { label: "a missing name", runs: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }], checks: { ...counts, incomplete: true } },
];
test.each(githubCases)("GitHub reads $label in the same branch query", ({ runs, checks }) => fixture(async (tools, read) => {
  await tools.reply(githubReply(githubChecks(runs)));
  const result = (await read()).get("lane/fixture");
  expect(result?.request).toMatchObject({ state: "Open" });
  expect(result?.request?.checks).toEqual(checks);
  const calls = await tools.calls();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.argv.find((argument) => argument.startsWith("query="))).toContain("statusCheckRollup");
}));

test("GitHub uses the newest run per workflow and keeps same-named checks from other workflows", () => fixture(async (tools, read) => {
  const run = (id: string, conclusion: string, day: number) => githubRun("test", conclusion, {
    startedAt: `2026-01-0${day}T00:00:00Z`, checkSuite: { workflowRun: { workflow: { id } } },
  });
  await tools.reply(githubReply(githubChecks([run("workflow-a", "SUCCESS", 2), run("workflow-b", "FAILURE", 3), run("workflow-a", "FAILURE", 1)])));
  expect((await read()).get("lane/fixture")?.request).toMatchObject({ checks: {
    ...counts, passed: 1, failed: 1, failures: [{ name: "test" }],
  } });
}));

test("GitHub keeps matching check names from distinct events and equal run orders", () => fixture(async (tools, read) => {
  const run = (name: string, conclusion: string, event: string, runNumber: number) => githubRun(name, conclusion, {
    checkSuite: { workflowRun: { event, runNumber, runAttempt: 1, workflow: { id: "shared-workflow" } } },
  });
  await tools.reply(githubReply(githubChecks([run("event", "FAILURE", "push", 10), run("event", "SUCCESS", "pull_request", 11),
    run("matrix", "SUCCESS", "push", 12), run("matrix", "FAILURE", "push", 12)])));
  expect((await read()).get("lane/fixture")?.request?.checks).toEqual({ ...counts, passed: 2, failed: 2, failures: [{ name: "event" }, { name: "matrix" }] });
  expect((await tools.call()).argv.join(" ")).toContain("workflowRun{event ");
}));

test("GitHub retains known failures alongside unreadable contexts", () => fixture(async (tools, read) => {
  await tools.reply(githubReply(githubChecks([githubRun("unreadable", "UNRECOGNIZED"), githubRun("test", "FAILURE"), githubRun("build", "SUCCESS")])));
  expect((await read()).get("lane/fixture")?.request?.checks).toEqual({ ...counts, passed: 1, failed: 1, failures: [{ name: "test" }], incomplete: true });
}));

test("GitHub reads overflow for the selected commit and keeps the request through check-only errors", () => fixture(async (tools, read) => {
  const oid = "b".repeat(40);
  const first = githubReply(githubChecks(Array.from({ length: 50 }, (_, i) => githubRun(`check-${i}`, "SUCCESS")), "fixture-check-cursor", oid));
  const next = githubChecks([githubRun("build\u202e\n<em>" + "x".repeat(130), "FAILURE", { detailsUrl: "https://odd.example.test/" }),
    githubRun("typecheck", "FAILURE", { detailsUrl: "https://github.com/example/repository/runs/5?check=on" })], undefined, oid).commits.nodes[0]!.commit;
  await tools.reply({ ...first, byArgument: { "cursor0=fixture-check-cursor": { body: { data: { p0: next } } } } });
  const answer = (await read()).get("lane/fixture");
  expect(answer?.request).toMatchObject({ sha, checksSha: oid, checks: { passed: 50, failed: 2 } });
  const firstFailure = answer?.request?.checks?.failures[0];
  expect(firstFailure?.name).toContain("build\\u{202E}\\u{A}<em>");
  expect(firstFailure?.name.length).toBeLessThan(130);
  expect(firstFailure?.url).toBeUndefined();
  expect(answer?.request?.checks?.failures[1]).toEqual({ name: "typecheck", url: "https://github.com/example/repository/runs/5?check=on" });
  expect((await tools.calls())[1]?.argv).toContain("cursor0=fixture-check-cursor");

  const replies = [
    { response: { status: 500, code: 1, body: {} }, expected: { request: { number: 42, state: "Open" } } },
    { response: { status: 429, code: 1, body: {}, headers: "Retry-After: 600\r\n" }, expected: { problem: "limited" } },
    { response: { status: 401, code: 1, body: {} }, expected: { problem: "login" } },
  ];
  for (const { response, expected } of replies) {
    await tools.reply({ ...first, byArgument: { "cursor0=fixture-check-cursor": response } });
    const result = (await read()).get("lane/fixture");
    expect(result).toMatchObject(expected);
    expect(result?.request?.checks).toBeUndefined();
  }
}));

test.each([
  { label: "the reader’s output limit", withChecks: { oversize: true } },
  { label: "the query timeout", withChecks: { status: 504, code: 1, body: {} } },
])("GitHub still reads the request when adding checks hits $label", ({ withChecks }) => fixture(async (tools, read) => {
  await tools.reply({ ...githubReply(githubRow), withChecks });
  const result = (await read()).get("lane/fixture");
  expect(result?.request).toMatchObject({ number: 42, state: "Open" });
  expect(result?.request?.checks).toBeUndefined();
  const calls = await tools.calls();
  expect(calls).toHaveLength(2);
  expect(calls[0]?.argv.join(" ")).toContain("statusCheckRollup");
  expect(calls[1]?.argv.join(" ")).not.toContain("statusCheckRollup");
}));

test("GitHub honors a rate limit on checks even when GraphQL returns the request alongside the error", () => fixture(async (tools, read) => {
  const reply = githubReply(githubRow);
  await tools.reply({ code: 1, body: { ...reply.body, errors: [{ type: "RATE_LIMITED", path: ["repository", "b0", "nodes", 0, "commits"] }] } });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "limited" });
}));

test("GitHub honors a secondary GraphQL rate limit without a RATE_LIMITED type", () => fixture(async (tools, read) => {
  const reply = githubReply(githubRow);
  await tools.reply({ code: 1, body: { ...reply.body, errors: [{ message: "You have exceeded a secondary rate limit." }] } });
  const result = (await read()).get("lane/fixture");
  expect(result?.problem).toBe("limited");
  expect(result?.retryAt ?? 0).toBeGreaterThan(Date.now() + 59_000);
}));

const rateReset = Math.floor(Date.now() / 1000) + 600;
test.each([
  { form: "RATE_LIMIT", status: 200, error: { type: "RATE_LIMIT" }, headers: "", retryAt: undefined },
  { form: "graphql_rate_limit", status: 502, error: { extensions: { code: "graphql_rate_limit" } }, headers: "", retryAt: undefined },
  { form: "GraphQL errors with an exhausted rate window", status: 200, error: { message: "Could not read checks" },
    headers: `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${rateReset}\r\n`, retryAt: rateReset * 1000 },
])("GitHub treats $form as a rate limit without retrying the base query", ({ status, error, headers, retryAt }) => fixture(async (tools, read) => {
  await tools.reply({ ...githubReply(githubRow), withChecks: { status, code: 1, headers, body: { errors: [error] } } });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "limited", retryAt });
  expect(await tools.calls()).toHaveLength(1);
}));

test("GitHub retries a GraphQL error without data once using the base query", () => fixture(async (tools, read) => {
  await tools.reply({ ...githubReply(githubRow), withChecks: { code: 1, body: { errors: [{ message: "Could not read the check rollup" }] } } });
  const result = (await read()).get("lane/fixture");
  expect(result).toMatchObject({ request: { number: 42, state: "Open" } });
  expect(result?.request?.checks).toBeUndefined();
  const calls = await tools.calls();
  expect(calls).toHaveLength(2);
  expect(calls[1]?.argv.join(" ")).not.toContain("statusCheckRollup");
}));

test("GitHub omits checks from merged and closed requests", () => fixture(async (tools, read) => {
  for (const state of ["MERGED", "CLOSED"]) {
    await tools.reply(githubReply({ ...githubChecks([githubRun("unit", "FAILURE")], "fixture-check-cursor"), state }));
    const result = (await read()).get("lane/fixture");
    expect(result?.request?.checks).toBeUndefined();
  }
  const calls = await tools.calls();
  expect(calls).toHaveLength(2);
  expect(calls[1]?.argv.find((argument) => argument.startsWith("query="))).toContain("statusCheckRollup");
}));

const gitlabWeb = "https://gitlab.example.test/group/repository";
const gitlabProject = "projects/group%2Frepository";
const gitlabDetail = gitlabProject + "/merge_requests/42";
const gitlabJobs = (page = 1, id = 8) => `${gitlabProject}/pipelines/${id}/jobs?per_page=100&page=${page}`;
const gitlabMr = { iid: 42, state: "opened", draft: false, sha, project_id: 3, target_project_id: 3, source_project_id: 3,
  source_branch: "lane/fixture", detailed_merge_status: "ci_must_pass" };
const gitlabJob = (name: string, status: string, fields: object = {}) => ({ id: 5, name, status, stage: "test", allow_failure: false, ...fields });
const gitlabReply = (jobs: readonly object[], status = "success", extra: object = {}) => ({ body: [gitlabMr], endpoints: {
  [gitlabDetail]: { body: { head_pipeline: { id: 8, status, sha } } }, [gitlabJobs()]: { body: jobs }, ...extra,
} });

test("GitLab reads later lanes’ MR lists before a check read can hit the host limit", () => fixture(async (tools, read) => {
  await tools.reply({ branches: {
    "lane/fixture:1": { body: [gitlabMr] },
    "other:1": { body: [{ ...gitlabMr, source_branch: "other", iid: 43 }] },
  }, endpoints: { [gitlabDetail]: { status: 429, code: 1, body: {} } } });
  const results = await read(gitlabWeb, ["lane/fixture", "other"]);
  expect(results.get("lane/fixture")).toMatchObject({ problem: "limited" });
  expect(results.get("other")).toMatchObject({ request: { number: 43, state: "Open" } });
  const calls = await tools.calls();
  expect(calls[1]?.argv.at(-1)).toContain("source_branch=other");
  expect(calls[2]?.argv.at(-1)).toBe(gitlabDetail);
}));

const gitlabCases: { label: string; jobs: object[]; status?: string; checks: Checks | undefined }[] = [
  { label: "passed", jobs: [gitlabJob("unit", "success")], checks: { ...counts, passed: 1 } },
  { label: "failed", status: "failed", jobs: [gitlabJob("unit", "failed")], checks: { ...counts, failed: 1, failures: [{ name: "unit" }] } },
  { label: "running", status: "running", jobs: [gitlabJob("unit", "running")], checks: { ...counts, running: 1 } },
  { label: "waiting", status: "manual", jobs: [gitlabJob("deploy", "manual")], checks: { ...counts, waiting: 1 } },
  { label: "mixed", status: "running", jobs: [gitlabJob("unit", "success"), gitlabJob("lint", "failed", { allow_failure: true }), gitlabJob("build", "pending"),
    gitlabJob("deploy", "manual"), gitlabJob("types", "failed"), gitlabJob("publish", "skipped")],
    checks: { ...counts, passed: 1, failed: 1, running: 1, waiting: 1, failures: [{ name: "types" }] } },
  { label: "cancelled", status: "canceled", jobs: [gitlabJob("unit", "canceled")], checks: { ...counts, cancelled: 1 } },
  { label: "no jobs", jobs: [], checks: undefined },
  { label: "skipped only", jobs: [gitlabJob("unit", "skipped")], checks: undefined },
  { label: "a missing job name", jobs: [{ id: 5, status: "failed" }], checks: { ...counts, incomplete: true } },
];
test.each(gitlabCases)("GitLab reads $label from the selected MR’s jobs", ({ jobs, status, checks }) => fixture(async (tools, read) => {
  await tools.reply(gitlabReply(jobs, status));
  const result = (await read(gitlabWeb)).get("lane/fixture");
  expect(result?.request).toMatchObject({ state: "Open" });
  expect(result?.request?.checks).toEqual(checks);
  expect((await tools.calls()).slice(1).map(({ argv }) => argv.at(-1))).toEqual([gitlabDetail, gitlabJobs()]);
}));

test.each([{ jobs: [] }, { jobs: [gitlabJob("unit", "success")] }])("GitLab shows the pipeline’s own failure when its jobs do not fail (%j)", ({ jobs }) => fixture(async (tools, read) => {
  const url = gitlabWeb + "/-/pipelines/8";
  await tools.reply(gitlabReply(jobs, "failed", { [gitlabDetail]: { body: { head_pipeline: { id: 8, status: "failed", sha, web_url: url } } } }));
  expect((await read(gitlabWeb)).get("lane/fixture")?.request?.checks).toEqual({ ...counts, passed: jobs.length, failed: 1, failures: [{ name: "Pipeline", url }] });
}));

test("GitLab shows an active pipeline even when its listed jobs have settled", () => fixture(async (tools, read) => {
  await tools.reply(gitlabReply([gitlabJob("unit", "success")], "running"));
  expect((await read(gitlabWeb)).get("lane/fixture")?.request?.checks).toEqual({ ...counts, passed: 1, running: 1 });
}));

test("GitLab does not count a dangling created job as running on an ended pipeline", () => fixture(async (tools, read) => {
  await tools.reply(gitlabReply([gitlabJob("unit", "success"), gitlabJob("deploy", "created")], "success"));
  const result = (await read(gitlabWeb)).get("lane/fixture");
  expect(result?.request?.checks).toEqual({ ...counts, passed: 1 });
  expect(result?.pipeline?.checks.running).toBe(0);
}));

test("GitLab retains known failures alongside unreadable job rows", () => fixture(async (tools, read) => {
  await tools.reply(gitlabReply([gitlabJob("unit", "failed"), gitlabJob("build", "unrecognized")], "failed"));
  expect((await read(gitlabWeb)).get("lane/fixture")?.request?.checks).toEqual({ ...counts, failed: 1, failures: [{ name: "unit" }], incomplete: true });
}));

test("GitLab counts unstarted jobs behind a blocking manual job as waiting rather than running", () => fixture(async (tools, read) => {
  await tools.reply(gitlabReply([gitlabJob("approval", "manual"), gitlabJob("deploy", "created")], "manual"));
  expect((await read(gitlabWeb)).get("lane/fixture")?.request?.checks).toEqual({ ...counts, waiting: 2 });
}));

test("GitLab reads the next page, keeps the newest run, and falls back to text for odd links", () => fixture(async (tools, read) => {
  const old = "b".repeat(40);
  await tools.reply(gitlabReply([], "failed", {
    [gitlabDetail]: { body: { head_pipeline: { id: 8, status: "failed", sha: old } } },
    [gitlabJobs()]: { headers: "X-Next-Page: 2\r\n", body: [gitlabJob("test", "success", { id: 9 }),
      ...Array.from({ length: 99 }, (_, i) => gitlabJob(`pass-${i}`, "success"))] },
    [gitlabJobs(2)]: { body: [gitlabJob("test", "failed", { id: 2 }), gitlabJob("lint\u202e\n", "failed", { web_url: "https://gitlab.example.test:444/" }),
      gitlabJob("typecheck", "failed", { web_url: gitlabWeb + "/-/jobs/3" })] },
  }));
  expect((await read(gitlabWeb)).get("lane/fixture")?.request).toMatchObject({ sha, checksSha: old, checks: { passed: 100, failed: 2, failures: [
    { name: "lint\\u{202E}\\u{A}" }, { name: "typecheck", url: gitlabWeb + "/-/jobs/3" },
  ] } });
  expect((await tools.call()).argv.at(-1)).toBe(gitlabJobs(2));
}));

test("GitLab reuses settled jobs, rereads active or changed pipelines, and reads no detail for closed requests", () => fixture(async (tools, read) => {
  const branch = "lane/fixture";
  await tools.reply(gitlabReply([gitlabJob("unit", "success")]));
  const first = (await read(gitlabWeb)).get(branch)!;
  const previous = new Map([[branch, first.pipeline!]]);
  const cached = (await read(gitlabWeb, [branch], previous)).get(branch);
  expect(cached?.request).toMatchObject({ checks: { passed: 1 } });
  expect((await tools.calls()).filter(({ argv }) => argv.at(-1) === gitlabJobs())).toHaveLength(1);
  await tools.reply(gitlabReply([gitlabJob("unit", "running")], "running"));
  const active = (await read(gitlabWeb, [branch], previous)).get(branch)!;
  previous.set(branch, active.pipeline!);
  expect((await read(gitlabWeb, [branch], previous)).get(branch)?.request).toMatchObject({ checks: { running: 1 } });
  expect((await tools.calls()).filter(({ argv }) => argv.at(-1) === gitlabJobs())).toHaveLength(3);
  await tools.reply(gitlabReply([], "success", {
    [gitlabDetail]: { body: { head_pipeline: { id: 9, status: "success", sha } } },
    [gitlabJobs(1, 9)]: { body: [gitlabJob("types", "success")] },
  }));
  expect((await read(gitlabWeb, [branch], previous)).get(branch)?.request).toMatchObject({ checks: { passed: 1 } });
  expect((await tools.call()).argv.at(-1)).toBe(gitlabJobs(1, 9));
  const before = (await tools.calls()).length;
  await tools.reply({ body: [{ ...gitlabMr, state: "closed" }] });
  expect((await read(gitlabWeb)).get(branch)).toMatchObject({ request: { state: "Closed" } });
  expect((await tools.calls()).length).toBe(before + 1);
}));

test("GitLab preserves the MR with missing pipeline data or broken job pages and honors login and limits", () => fixture(async (tools, read) => {
  const branch = "lane/fixture";
  const responses = [
    { reply: gitlabReply([], "success", { [gitlabDetail]: { body: {} } }), expected: { request: { state: "Open" } } },
    { reply: gitlabReply([], "running", { [gitlabJobs()]: { status: 500, body: {}, code: 1 } }), expected: { request: { state: "Open" } } },
    { reply: gitlabReply([], "running", { [gitlabJobs()]: { status: 429, body: {}, code: 1 } }), expected: { problem: "limited" } },
    { reply: gitlabReply([], "running", { [gitlabJobs()]: { status: 401, body: {}, code: 1 } }), expected: { problem: "login" } },
  ];
  for (const { reply, expected } of responses) {
    await tools.reply(reply);
    const result = (await read(gitlabWeb)).get(branch);
    expect(result).toMatchObject(expected);
    expect(result?.request?.checks).toBeUndefined();
  }
  expect((await tools.calls()).some(({ argv }) => argv.at(-1) === gitlabJobs())).toBe(true);
}));

test("GitLab keeps an unknown request state local to its branch but stops on a project access error", () => fixture(async (tools, read) => {
  const mr = { iid: 42, state: "opened", draft: false, sha, project_id: 3, target_project_id: 3, source_project_id: 3,
    source_branch: "good", detailed_merge_status: "mergeable" };
  const web = "https://gitlab.example.test/group/repository";
  await tools.reply({ branches: {
    "odd:1": { body: [{ ...mr, source_branch: "odd", state: "locked" }] }, "good:1": { body: [mr] },
  } });
  const answers = await read(web, ["odd", "good"]);
  expect(answers.get("odd")).toEqual({ problem: "error" });
  expect(answers.get("good")).toMatchObject({ request: { number: 42, state: "Open" } });
  await tools.reply({ branches: {
    "odd:1": { status: 404, code: 1, prefix: "CLI warning before the response", body: { message: "Project Not Found" } },
    "good:1": { body: [mr] },
  } });
  expect((await read(web, ["odd", "good"])).get("good")).toMatchObject({ problem: "access" });
  expect((await tools.call()).argv.at(-1)).toContain("source_branch=odd");
}));

test("GitLab uses the recorded draft and open states and translates the additional merge reasons", () => fixture(async (tools, read) => {
  const mr = { iid: 42, state: "opened", sha, project_id: 3, target_project_id: 3, source_project_id: 3, source_branch: "lane/fixture" };
  const web = "https://gitlab.example.test/group/repository";
  for (const detailed_merge_status of ["preparing", "draft_status"]) {
    await tools.reply({ body: [{ ...mr, draft: true, detailed_merge_status }] });
    expect((await read(web)).get("lane/fixture")?.request).toMatchObject({ state: "Draft", sha, merge: undefined });
  }
  const reasons = [
    ["security_policy_violations", "Blocked"], ["requested_changes", "Blocked"], ["locked_paths", "Blocked"],
    ["jira_association_missing", "Blocked"], ["locked_lfs_files", "Blocked"], ["status_checks_must_pass", "Checks have not passed"],
    ...["preparing", "approvals_syncing", "checking", "unchecked", "new_host_word"].map((status) => [status, "Merge state not known yet"]),
  ];
  for (const [detailed_merge_status, merge] of reasons) {
    await tools.reply({ body: [{ ...mr, draft: false, detailed_merge_status }] });
    expect((await read(web)).get("lane/fixture")?.request).toMatchObject({ state: "Open", sha, merge });
  }
}), 20_000);

test("unknown and draft never give an affirmative merge word", () => fixture(async (tools, read) => {
  await tools.reply(githubReply({ ...githubRow, mergeable: "UNKNOWN" }));
  expect((await read()).get("lane/fixture")?.request?.merge).toBe("Merge state not known yet");
  await tools.reply(githubReply({ ...githubRow, isDraft: true }));
  expect((await read()).get("lane/fixture")?.request).toMatchObject({ state: "Draft", merge: undefined });
  await tools.reply(githubReply({ ...githubRow, mergeStateStatus: "HAS_HOOKS" }));
  expect((await read()).get("lane/fixture")?.request?.merge).toBe("Can merge");
}));

test("rate limits include the host wait and GitLab's missing login stays scoped to its host", () => fixture(async (tools, read) => {
  const url = "https://gitlab.example.test/group/repository";
  await tools.reply({ error: "ERROR\nUnauthenticated.", code: 1, output: "" });
  expect((await read(url)).get("lane/fixture")).toMatchObject({ problem: "login" });
  await tools.reply({ status: 429, headers: "Retry-After: 1200\r\n", body: {}, code: 1 });
  const limited = (await read()).get("lane/fixture");
  expect(limited?.problem).toBe("limited");
  expect(limited?.retryAt ?? 0).toBeGreaterThan(Date.now() + 1_190_000);
  const reset = Math.floor(Date.now() / 1000) + 600;
  await tools.reply({ headers: `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}\r\n`,
    body: { data: { repository: null }, errors: [{ type: "RATE_LIMITED" }] }, code: 1 });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "limited", retryAt: reset * 1000 });
  await tools.reply({ code: 1, error: "Could not resolve to a Repository with the name no-such-connect-x",
    body: { data: { viewer: { login: "fixture-user" }, repository: null }, errors: [{ type: "NOT_FOUND" }] } });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "access", account: "fixture-user" });
}));
