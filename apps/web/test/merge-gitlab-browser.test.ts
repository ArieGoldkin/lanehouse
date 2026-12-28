import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { fakeMergeTools } from "../../server/test/request-cli-fixture.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let closeFixture: (() => Promise<void>) | undefined;
afterEach(() => closeFixture?.());

test.each([
  ["GitLab uses the existing Changes merge window and shows the checked squash method and login", "push", true],
  ["GitLab shows one passed check and Merge for a successful external pipeline with no jobs", "external", false],
  ["GitLab shows no checks or Merge for another successful pipeline with no jobs", "web", false],
] as const)("%s", async (_title, source, hasJobs) => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-gitlab-page-"));
  const world = new LaneWorld();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let tools: Awaited<ReturnType<typeof fakeMergeTools>> | undefined;
  const cleanup = async () => {
    if (closeFixture !== cleanup) return;
    closeFixture = undefined;
    try { try { await browser?.close(); } finally { await world.tearDown(); } }
    finally { await Promise.all([tools?.close(), rm(dir, { recursive: true, force: true })]); }
  };
  closeFixture = cleanup;
  try {
    browser = await launchHeadlessBrowser();
    if (!browser) throw Error("An installed headless browser is required.");
    tools = await fakeMergeTools(dir);
    world.webRoot = join(dir, "web");
    await buildWeb(false, world.webRoot);
    world.requestEnvironment = tools.env;
    await world.setUp();
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { env: tools!.env });
    const run = (cwd: string, ...args: string[]) => {
      const result = git(cwd, ...args);
      if (result.exitCode) throw Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    const web = "https://gitlab.example.test/example/repository";
    const url = web + "/-/merge_requests/42";
    const project = "projects/example%2Frepository";
    const numeric = "projects/17";
    const mr = "/merge_requests/42";
    run(world.root, "init", "-qb", "main");
    run(world.root, "commit", "-qm", "Base", "--allow-empty");
    run(world.root, "config", "remote.origin.url", web + ".git");
    await tools.reply({ gitlabMerge: { routes: {} } });
    const lead = await world.openChat("Lead");
    await world.say(lead, "Plan the fixture.", "Proceed.", true);
    await world.setLead(lead, null);
    const before = world.fake.queries.length;
    expect(await runAgentCli(["lane", "start", "--role", "build", "--name", "Fixture lane", "--message", "Run the fixture."], world.io(lead))).toBe(EXIT.ok);
    const lane = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "lane"));
    if (lane?.entity !== "lane") throw Error("Missing lane");
    const tree = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "worktree" && row.value.id === lane.value.worktreeId));
    if (tree?.entity !== "worktree" || !tree.value.checkout) throw Error("Missing checkout");
    const path = tree.value.checkout;
    run(path, "commit", "-qm", "Fixture subject", "--allow-empty");
    const sha = run(path, "rev-parse", "HEAD");
    const branch = run(path, "branch", "--show-current");
    const row = { iid: 42, project_id: 17, source_project_id: 17, target_project_id: 17, state: "opened", draft: false, sha, title: "Fixture request",
      web_url: url, detailed_merge_status: "mergeable", source_branch: branch, target_branch: "main", squash_on_merge: true,
      user: { can_merge: true }, head_pipeline: { id: 5, source, status: "success", sha } };
    const list = "GET " + project + "/merge_requests?scope=all&source_branch=" + encodeURIComponent(branch) + "&order_by=created_at&sort=desc&per_page=30&page=1";
    const jobs = { body: hasJobs ? [{ id: 9, name: "unit", stage: "test", status: "success" }] : [] };
    const jobPath = "/pipelines/5/jobs?per_page=100&page=1";
    const done = { ...row, state: "merged", detailed_merge_status: "not_open", squash_commit_sha: "b".repeat(40) };
    await tools.reply({ gitlabMerge: {
      routes: { [list]: { body: [row] }, ["GET " + project + mr]: { body: row }, ["GET " + project + jobPath]: jobs,
        ["GET " + project]: { body: { id: 17, web_url: web, merge_method: "ff" } },
        ["GET user"]: { body: { username: "fixture-operator" } }, ["GET " + numeric + mr]: { body: row },
        ["GET " + numeric + jobPath]: jobs, ["PUT " + numeric + mr + "/merge"]: { body: done } },
      afterPut: { [list]: { body: [done] } },
    } });
    await world.reply({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Ready.\n\nSTATUS: DONE fixture ready", before);

    const page = await browser.newPage();
    await page.goto(await pairingLink(world.dir));
    await page.locator("[data-home]").getByRole("link", { name: /#42.*Open/u }).waitFor({ timeout: 15_000 });
    const launch = page.getByRole("button", { name: "Merge…", exact: true });
    expect(await launch.count()).toBe(0);
    await sidebar(page).getByRole("link", { name: "Fixture lane", exact: true }).click();
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    await changes.getByRole("link", { name: /#42.*Open/u }).waitFor();
    if (!hasJobs && source !== "external") {
      expect(await changes.locator("[data-request-checks]").count()).toBe(0);
      expect(await launch.count()).toBe(0);
      return;
    }
    expect(await changes.getByText("1 of 1 passed", { exact: true }).count()).toBe(1);
    await launch.waitFor({ timeout: 8_000 });
    await launch.click();
    const dialog = page.getByRole("dialog", { name: "Merge request", exact: true });
    await dialog.waitFor();
    expect(await dialog.getByRole("link", { name: /Fixture request/u }).getAttribute("href")).toBe(url);
    expect(await dialog.innerText()).toMatch(/squash.*fast-forward/iu);
    expect(await dialog.innerText()).toContain("fixture-operator, from glab");
    expect(await dialog.getByText("1 passed", { exact: true }).isVisible()).toBe(true);
    await page.keyboard.press("Enter");
    expect((await tools.calls()).filter(({ argv }) => argv.includes("PUT"))).toHaveLength(0);
    await Bun.sleep(550);
    await dialog.getByRole("button", { name: "Merge into main", exact: true }).click();
    await dialog.getByText("Merged into main as bbbbbbbb.", { exact: true }).waitFor();
    expect((await tools.calls()).filter(({ argv }) => argv.includes("PUT"))).toHaveLength(1);
  } finally { await cleanup(); }
}, 120_000);
