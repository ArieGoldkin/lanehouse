import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MergeResponse } from "../../../packages/contracts/src/index.ts";
import { RequestMerges } from "../src/merge.ts";
import { fakeMergeTools } from "./request-cli-fixture.ts";

setDefaultTimeout(30_000);
const host = "gitlab.example.test:8443";
const web = "https://" + host + "/example/group/repository";
const project = "projects/17";
const mr = project + "/merge_requests/42";
const url = web + "/-/merge_requests/42";
const merged = "b".repeat(40);
const token = "fixture-gitlab-project-credential";
const [projectId, worktreeId, laneId] = Array.from({ length: 3 }, () => crypto.randomUUID()) as [string, string, string];
const frame = { type: "worktree.merge", requestId: crypto.randomUUID(), projectId, worktreeId, laneId, number: 42 } as const;
const get = (path: string) => "GET " + path;
const put = "PUT " + mr + "/merge";
let dir: string, root: string, checkout: string, sha: string;
let tools: Awaited<ReturnType<typeof fakeMergeTools>>, merges: RequestMerges;
let refresh: ReturnType<typeof mock<(web?: string) => void>>;
const signal = new AbortController().signal;
const context = (session = "page", folder?: string) => ({ session, gone: signal, stopping: signal, refresh,
  lane: () => ({ turn: "done", root, worktree: { id: worktreeId, projectId, root: folder ?? checkout,
    ...(folder ? {} : { checkout, state: "ready" as const, origin: "lanehouse" as const, branch: "lane/topic", baseRef: "main" }) } }),
});
function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", ...args], { cwd, env: tools.env });
  if (result.exitCode) throw Error(result.stderr.toString());
  return result.stdout.toString().trim();
}
const preview = (folder?: string) => merges.run({ ...frame, action: "preview" }, context("page", folder), dir, tools.env);
const run = (seen: Extract<MergeResponse, { state: "preview" }>, action: "confirm" | "check" = "confirm", session = "page") =>
  merges.run({ ...frame, action, previewId: seen.previewId, commit: seen.commit }, context(session), dir, tools.env);
async function shown() {
  const result = await preview();
  expect(result).toMatchObject({ state: "preview", commit: sha });
  if (result.state !== "preview") throw Error("Expected preview");
  return result;
}
const account = (username = "normal-operator") => ({ body: { id: 7, username } });
const settings = (changes: object = {}) => ({ body: { id: 17, web_url: web, merge_method: "merge", ...changes } });
function row(changes: object = {}) {
  return { iid: 42, source_project_id: 17, target_project_id: 17, source_branch: "lane/topic", target_branch: "main",
    web_url: url, sha, state: "opened", draft: false, title: "Fixture request", squash_on_merge: false,
    user: { can_merge: true }, detailed_merge_status: "mergeable", head_pipeline: { id: 5, status: "success", sha }, ...changes };
}
const success = (changes: object = {}) => ({ body: row({ state: "merged", detailed_merge_status: "not_open", merge_commit_sha: merged, ...changes }) });
async function respond(overrides: Record<string, object> = {}, projectLogin?: Record<string, object>, afterPut?: Record<string, object>) {
  await tools.reply({ gitlabMerge: { project: projectLogin, afterPut, routes: {
    [get("user")]: account(), [get("projects/example%2Fgroup%2Frepository")]: settings(), [get(mr)]: { body: row() },
    [get(project + "/pipelines/5/jobs?per_page=100&page=1")]: { body: [{ id: 9, name: "unit", stage: "test", status: "success" }] },
    [put]: success(), ...overrides,
  } } });
}
const writes = async () => (await tools.calls()).filter(({ argv }) => argv.includes("PUT"));
function guardGit(refuse: (argv: string[]) => boolean) {
  const spawn = Bun.spawn;
  return spyOn(Bun, "spawn").mockImplementation((...args) => {
    if (Array.isArray(args[0]) && refuse(args[0])) throw Error("Unexpected Git invocation in fixture");
    return Reflect.apply(spawn, Bun, args);
  });
}

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-merge-gitlab-")));
  tools = await fakeMergeTools(dir);
  root = join(dir, "repo");
  checkout = join(dir, "lane");
  git(dir, "init", "-qb", "main", root);
  git(root, "commit", "-qm", "Base", "--allow-empty");
  git(root, "remote", "add", "origin", web + ".git");
  git(root, "worktree", "add", "-qb", "lane/topic", checkout);
  git(checkout, "commit", "-qm", "Fixture subject", "--allow-empty");
  sha = git(checkout, "rev-parse", "HEAD");
});
afterAll(async () => {
  await Promise.all([dir && rm(dir, { recursive: true, force: true }), tools?.close()]);
});
beforeEach(async () => {
  merges = new RequestMerges();
  refresh = mock();
  await writeFile(join(dir, "request-calls"), "");
  await respond();
});

test("GitLab sends one exact guarded PUT and refreshes the self-hosted repository without polling", async () => {
  const seen = await shown();
  expect(seen).toMatchObject({ number: 42, account: "normal-operator", login: "glab", method: "merge", subject: "Fixture subject", url, passed: 1 });
  expect(await run(seen, "confirm", "other page")).toMatchObject({ state: "refused" });
  expect(await writes()).toHaveLength(0);
  expect(await run(seen)).toEqual({ state: "merged", commit: merged });
  const calls = await tools.calls();
  const at = calls.findIndex(({ argv }) => argv.includes("PUT"));
  expect(calls[at - 1]?.argv.slice(4)).toEqual(["--method", "GET", "user"]);
  expect(calls[at]?.argv).toEqual(["api", "--hostname", host, "--include", "--method", "PUT", mr + "/merge", "-f", "sha=" + sha, "-F", "squash=false"]);
  expect(calls.every(({ argv, keys }) => argv[2] === host && !keys.includes("GITLAB_TOKEN"))).toBe(true);
  expect(calls.slice(at + 1)).toEqual([]);
  expect(refresh.mock.calls).toEqual([[web]]);
  expect(await run(seen)).toMatchObject({ state: "refused" });
  expect(await writes()).toHaveLength(1);
});

test("GitLab reads a signed commit subject with signature verification disabled", async () => {
  const previous = sha;
  const content = git(checkout, "cat-file", "commit", sha).replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n Fixture\n -----END PGP SIGNATURE-----\n\n");
  const object = Bun.spawnSync(["git", "hash-object", "-t", "commit", "-w", "--stdin"], { cwd: checkout, env: tools.env, stdin: new TextEncoder().encode(content) });
  expect(object.exitCode).toBe(0);
  sha = object.stdout.toString().trim();
  git(checkout, "update-ref", "HEAD", sha);
  git(checkout, "config", "log.showSignature", "true");
  git(checkout, "config", "gpg.program", join(checkout, "unused-fixture-verifier"));
  const spawn = guardGit((argv) => argv.includes("--format=%s") && !argv.includes("--no-show-signature"));
  try {
    await respond();
    expect(await shown()).toMatchObject({ subject: "Fixture subject" });
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv.includes("--no-show-signature") && argv.includes(sha))).toBe(true);
    expect(await writes()).toHaveLength(0);
  } finally {
    spawn.mockRestore();
    git(checkout, "config", "--unset", "log.showSignature");
    git(checkout, "config", "--unset", "gpg.program");
    git(checkout, "update-ref", "HEAD", previous);
    sha = previous;
  }
});

test.each([
  ["host", "https://gitlab.other.test:8443/example/group/repository"],
  ["port", "https://gitlab.example.test:9443/example/group/repository"],
  ["scheme", "ssh://git@gitlab.example.test:8443/example/group/repository"],
])("an own-folder GitLab lane with a different %s never requests the project credential", async (name, projectOrigin) => {
  const folder = join(dir, "own-" + name);
  const previous = sha;
  git(dir, "init", "-qb", "lane/topic", folder);
  git(folder, "commit", "-qm", "Own folder", "--allow-empty");
  git(folder, "remote", "add", "origin", web + ".git");
  git(root, "remote", "set-url", "origin", projectOrigin);
  git(root, "config", "credential.helper", "fixture-unused-helper");
  const spawn = guardGit((argv) => argv.includes("credential") && argv.includes("fill"));
  try {
    sha = git(folder, "rev-parse", "HEAD");
    await respond();
    const result = await preview(folder);
    expect(spawn.mock.calls.some(([argv]) => Array.isArray(argv) && argv.includes("credential") && argv.includes("fill"))).toBe(false);
    expect(result).toMatchObject({ state: "preview", login: "glab", account: "normal-operator" });
    expect((await tools.calls()).every(({ keys }) => !keys.includes("GITLAB_TOKEN"))).toBe(true);
    expect(await writes()).toHaveLength(0);
  } finally {
    spawn.mockRestore();
    sha = previous;
    git(root, "config", "--unset", "credential.helper");
    git(root, "remote", "set-url", "origin", web + ".git");
  }
});

test("GitLab compares returned project and request paths without regard to case", async () => {
  const capitalized = "https://" + host + "/Example/Group/Repository";
  const remoteUrl = capitalized + "/-/merge_requests/42";
  await respond({ [get("projects/example%2Fgroup%2Frepository")]: settings({ web_url: capitalized }),
    [get(mr)]: { body: row({ web_url: remoteUrl }) }, [put]: success({ web_url: remoteUrl }) });
  const seen = await shown();
  expect(seen.url).toBe(url);
  expect(await run(seen)).toEqual({ state: "merged", commit: merged });
  expect(await writes()).toHaveLength(1);
});

test("GitLab mergeable with a failed optional check still refuses the reviewed commit", async () => {
  const seen = await shown();
  await respond({ [get(mr)]: { body: row({ head_pipeline: { id: 5, status: "failed", sha } }) } });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: "Not all checks have passed.", url });
  expect(await writes()).toHaveLength(0);
});

test.each(["running", "manual"])("GitLab Confirm refuses a %s job even if the pipeline still reports success", async (status) => {
  const seen = await shown();
  await respond({ [get(project + "/pipelines/5/jobs?per_page=100&page=1")]: { body: [
    { id: 9, name: "unit", stage: "test", status: "success" }, { id: 10, name: "again", stage: "test", status },
  ] } });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: "Not all checks have passed.", url });
  expect(await writes()).toHaveLength(0);
});

test.each([["redirect", 302, {}], ["foreign host", 200, { web_url: "https://gitlab.other.test/example/-/jobs/9" }],
  ["other pipeline", 200, { pipeline: { id: 6, project_id: 91, sha: "c".repeat(40) } }]] as const)(
  "GitLab rejects green jobs from a %s response", async (_name, status, metadata) => {
    await respond({ [get(project + "/pipelines/5/jobs?per_page=100&page=1")]: { status,
      body: [{ id: 9, name: "unit", stage: "test", status: "success", ...metadata }] } });
    expect(await preview()).toMatchObject({ state: "refused", detail: expect.stringMatching(/no confirmed checks/i) });
    expect(await writes()).toHaveLength(0);
  });

test.each([
  ["draft", { draft: true }, /draft/i], ["conflict", { detailed_merge_status: "conflict" }, /conflict/i],
  ["approval", { detailed_merge_status: "not_approved" }, /approval/i],
  ["discussion", { detailed_merge_status: "discussions_not_resolved" }, /discussion/i],
  ["pipeline running", { detailed_merge_status: "ci_still_running" }, /running/i],
  ["pipeline failed", { detailed_merge_status: "ci_must_pass" }, /passed/i],
  ["rebase", { detailed_merge_status: "need_rebase" }, /rebase/i],
  ["denied", { user: { can_merge: false } }, /may not merge/i],
  ["merged", { state: "merged", detailed_merge_status: "not_open", merge_commit_sha: merged }, /already merged/i],
  ["closed", { state: "closed", detailed_merge_status: "not_open" }, /closed/i],
  ["unknown", { detailed_merge_status: "new_host_word" }, /^GitLab blocks this merge\.?$/u],
  ...["unchecked", "checking", "preparing", "approvals_syncing"].map((word) => [word, { detailed_merge_status: word }, /still checking/i] as const),
  ["fork", { source_project_id: 91 }, /repository|source branch/i],
  ["foreign MR", { web_url: "https://gitlab.other.test/example/group/repository/-/merge_requests/42" }, /repository|address/i],
  ["no pipeline", { head_pipeline: null }, /no confirmed checks/i],
  ["old checks", { head_pipeline: { id: 5, status: "success", sha: "c".repeat(40) } }, /not all checks/i],
] as const)("GitLab preview refuses %s", async (_name, changes, detail) => {
  await respond({ [get(mr)]: { body: row(changes) } });
  expect(await preview()).toMatchObject({ state: "refused", detail: expect.stringMatching(detail), url });
  expect(await writes()).toHaveLength(0);
});

test.each([["train", settings({ merge_trains_enabled: true }), /merge train/i],
  ["redirected project", settings({ web_url: "https://gitlab.other.test/example/group/repository" }), /repository|address/i],
  ["explicit redirect", { status: 302, headers: "location: https://gitlab.other.test/project\r\n", body: {} }, /repository|request/i],
] as const)("GitLab refuses %s", async (_name, projectSettings, detail) => {
  await respond({ [get("projects/example%2Fgroup%2Frepository")]: projectSettings });
  expect(await preview()).toMatchObject({ state: "refused", detail: expect.stringMatching(detail), url });
  expect(await writes()).toHaveLength(0);
});

test.each([
  ["project 404", "projects/example%2Fgroup%2Frepository", { status: 404, code: 1, body: {} }, "Could not read the request on GitLab."],
  ["request 502", mr, { status: 502, code: 1, body: {} }, "Could not read the request on GitLab."],
  ["offline", "projects/example%2Fgroup%2Frepository", { output: "", code: 1, error: "network timed out" }, "Could not reach GitLab."],
] as const)("GitLab reports the host problem for %s before checking the address", async (_name, path, answer, detail) => {
  await respond({ [get(path)]: answer });
  expect(await preview()).toEqual({ state: "refused", detail, url });
  expect(await writes()).toHaveLength(0);
});

test.each([
  ["draft", { draft: true }, /draft/i], ["conflict", { detailed_merge_status: "conflict" }, /conflict/i],
  ["closed", { state: "closed", detailed_merge_status: "not_open" }, /closed/i],
  ["merged", { state: "merged", detailed_merge_status: "not_open", merge_commit_sha: merged }, /already merged/i],
  ["lost permission", { user: { can_merge: false } }, /may not merge/i],
  ["new head", { sha: "c".repeat(40) }, /new commit/i],
  ["unknown", { detailed_merge_status: "other_word" }, /^GitLab blocks this merge\.?$/u],
] as const)("a 405 rereads the GitLab request and explains %s", async (_name, changes, detail) => {
  const seen = await shown();
  await respond({ [put]: { status: 405, code: 1, body: { message: "405 Method Not Allowed" } } }, undefined, { [get(mr)]: { body: row(changes) } });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: expect.stringMatching(detail), url });
  expect(await writes()).toHaveLength(1);
  expect((await tools.calls()).at(-1)?.argv.slice(4)).toEqual(["--method", "GET", mr]);
});

test.each([406, 409, 422])("GitLab HTTP %i refuses the single write", async (status) => {
  const seen = await shown();
  await respond({ [put]: { status, code: 1, body: { message: "SHA does not match HEAD of source branch: " + "c".repeat(40) } } });
  expect(await run(seen)).toMatchObject({ state: "refused", url, detail: expect.stringMatching(status === 409 ? /new commit/i : /GitLab blocks this merge/i) });
  expect(await writes()).toHaveLength(1);
});

test("GitLab rereads the request after an unrelated 409 without another PUT", async () => {
  const seen = await shown();
  await respond({ [put]: { status: 409, code: 1, body: { message: "The request is locked" } } }, undefined,
    { [get(mr)]: { body: row({ detailed_merge_status: "conflict" }) } });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: expect.stringMatching(/conflicts/i), url });
  expect((await tools.calls()).at(-1)?.argv.slice(4)).toEqual(["--method", "GET", mr]);
  expect(await writes()).toHaveLength(1);
});

test.each([["head commit", { sha: "c".repeat(40) }], ["target branch", { target_branch: "other" }],
  ["source branch", { source_branch: "lane/other" }]] as const)("GitLab does not report success if the merge answer changes the %s", async (_name, changes) => {
    const seen = await shown();
    await respond({ [put]: success(changes) });
    expect(await run(seen)).toEqual({ state: "unknown" });
    expect(await writes()).toHaveLength(1);
  });

test("GitLab Confirm refuses when auto-merge was set after Preview", async () => {
  const seen = await shown();
  await respond({ [get(mr)]: { body: row({ merge_when_pipeline_succeeds: true }) } });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: expect.stringMatching(/auto-merge/i) });
  expect(await writes()).toHaveLength(0);
});

test.each(["lost connection", "foreign response", "unconfirmed actor"] as const)("GitLab %s leaves a read-only receipt", async (scenario) => {
  const seen = await shown();
  const response = scenario === "lost connection" ? { code: 1, output: "", error: "network timed out" } :
    scenario === "foreign response" ? success({ target_project_id: 999 }) : success({ merge_user: { username: "another-operator" } });
  await respond({ [put]: response });
  expect(await run(seen)).toEqual({ state: "unknown" });
  expect(await run(seen, "check")).toEqual({ state: "open" });
  await respond({ [get(mr)]: success() });
  expect(await run(seen, "check")).toEqual({ state: "merged", commit: merged });
  expect(await writes()).toHaveLength(1);
});

test("GitLab stops if the active glab account changes before Confirm", async () => {
  const seen = await shown();
  await respond({ [get("user")]: account("replacement-operator") });
  expect(await run(seen)).toMatchObject({ state: "refused", detail: expect.stringMatching(/account changed/i) });
  expect(await writes()).toHaveLength(0);
});

test("Check does not attribute a different GitLab actor's merge to this attempt", async () => {
  const seen = await shown();
  await respond({ [put]: { code: 1, output: "", error: "network timed out" } });
  expect(await run(seen)).toEqual({ state: "unknown" });
  await respond({ [get(mr)]: success({ merge_user: { username: "another-operator" } }) });
  expect(await run(seen, "check")).toMatchObject({ state: "refused", detail: expect.stringMatching(/already merged/i) });
  expect(await writes()).toHaveLength(1);
});

test("GitLab binds fast-forward and squash to the selected project settings", async () => {
  const fastForward = { [get("projects/example%2Fgroup%2Frepository")]: settings({ merge_method: "ff" }) };
  await respond({ ...fastForward, [get(mr)]: { body: row({ squash_on_merge: true }) } });
  const old = await shown();
  expect(old.method).toBe("ff-squash");
  await respond(fastForward);
  expect(await run(old)).toMatchObject({ state: "refused", detail: expect.stringMatching(/merge method changed/i) });
  expect(await writes()).toHaveLength(0);
  await respond({ ...fastForward, [get(mr)]: { body: row({ squash_on_merge: true }) }, [put]: success({ squash_commit_sha: merged, merge_commit_sha: null }) });
  expect(await run(await shown())).toEqual({ state: "merged", commit: merged });
  expect((await writes())[0]?.argv.at(-1)).toBe("squash=true");
});

test("a verified fast-forward without a separate merge commit reports the reviewed SHA", async () => {
  const fastForward = { [get("projects/example%2Fgroup%2Frepository")]: settings({ merge_method: "ff" }) };
  await respond({ ...fastForward, [put]: success({ merge_commit_sha: null, squash_commit_sha: null }) });
  expect(await run(await shown())).toEqual({ state: "merged", commit: sha });
  expect(await writes()).toHaveLength(1);
});

test.each([["writable", token, true, true], ["read-only", token, false, false], ["with dots", token + ".suffix", true, true],
  ["with a space", token + " suffix", true, false], ["with a control character", token + "\u0007suffix", true, false]] as const)(
  "GitLab uses the right login for a project credential %s", async (_name, credential, permitted, useProject) => {
  const helper = join(tools.env.PATH, "merge-helper");
  await writeFile(helper, "#!/bin/sh\nprintf 'username=fixture\\npassword=" + credential + "\\n'\n", { mode: 0o700 });
  const key = "credential." + new URL(web).origin + ".helper";
  git(root, "config", key, "!merge-helper");
  try {
    await respond({}, { [get("user")]: account("project-operator"),
      [get(mr)]: { body: row({ title: credential, user: { can_merge: permitted } }) } });
    const seen = await shown();
    expect(seen).toMatchObject({ login: useProject ? "project" : "glab", account: useProject ? "project-operator" : "normal-operator" });
    const result = await run(seen);
    expect(result).toEqual({ state: "merged", commit: merged });
    expect((await writes())[0]?.keys.includes("GITLAB_TOKEN")).toBe(useProject);
    expect(JSON.stringify([seen, result, await tools.calls()])).not.toContain(token);
    expect(await readFile(join(dir, "request-calls"), "utf8")).not.toContain(token);
  } finally { git(root, "config", "--unset", key); }
});
