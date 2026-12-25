import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRequests } from "../src/request-hosts.ts";
import { fakeRequestTools, githubReply, githubRow, sha } from "./request-cli-fixture.ts";

async function fixture(run: (tools: Awaited<ReturnType<typeof fakeRequestTools>>, read: (web?: string) => ReturnType<typeof readRequests>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-request-host-"));
  try {
    const tools = await fakeRequestTools(dir);
    await run(tools, (web = "https://github.com/example/repository") =>
      readRequests({ host: web.includes("github") ? "github" : "gitlab", web }, ["lane/fixture"], dir, tools.env, AbortSignal.timeout(3000)));
  } finally { await rm(dir, { force: true, recursive: true }); }
}

test("GitHub batches branch variables, excludes forks and uses the host's own merge reason", () => fixture(async (tools, read) => {
  await tools.reply(githubReply({ ...githubRow, number: 45, isCrossRepository: true },
    { ...githubRow, state: "MERGED", number: 44 }, { ...githubRow, mergeStateStatus: "UNSTABLE" }));
  expect((await read()).get("lane/fixture")).toMatchObject({ request: { number: 42, state: "Open", merge: "Checks have not passed", sha } });
  const call = await tools.call();
  expect(call.argv).toContain("b0=lane/fixture");
  expect(call.argv).toContain("owner=example");
  expect(call.argv).toContain("repo=repository");
  expect(call.argv).toContain("github.com");
  expect(call.argv).not.toContain("-F");
  expect(call.files).toEqual([]);
  expect(call.keys).toEqual(["GH_NO_EXTENSION_UPDATE_NOTIFIER", "GH_NO_UPDATE_NOTIFIER", "GH_PROMPT_DISABLED", "GLAB_CHECK_UPDATE", "NO_PROMPT"]);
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
  expect((await tools.call()).argv).toEqual(["api", "--hostname", "gitlab.example.test", "--include", "--method", "GET",
    "projects/group%2Fnested%2Frepository/merge_requests?scope=all&source_branch=lane%2Ffixture&order_by=created_at&sort=desc&per_page=30&page=1"]);
}));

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
  await tools.reply({ error: "No account found for host gitlab.example.test", code: 1, output: "" });
  expect((await read(url)).get("lane/fixture")).toMatchObject({ problem: "login" });
  await tools.reply({ status: 429, headers: "Retry-After: 1200\r\n", body: {}, code: 1 });
  const limited = (await read()).get("lane/fixture");
  expect(limited?.problem).toBe("limited");
  expect(limited?.retryAt ?? 0).toBeGreaterThan(Date.now() + 1_190_000);
  const reset = Math.floor(Date.now() / 1000) + 600;
  await tools.reply({ headers: `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}\r\n`,
    body: { data: { repository: null }, errors: [{ type: "RATE_LIMITED" }] }, code: 1 });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "limited", retryAt: reset * 1000 });
  await tools.reply({ code: 1, body: { data: { viewer: { login: "fixture-user" }, repository: null }, errors: [{ type: "NOT_FOUND" }] } });
  expect((await read()).get("lane/fixture")).toMatchObject({ problem: "access", account: "fixture-user" });
}));
