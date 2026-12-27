import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { runAgentCli, EXIT } from "../../server/src/lanes/cli.ts";
import { fakeRequestTools, githubChecks, githubReply, githubRun } from "../../server/test/request-cli-fixture.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

test("the real page shares a request between Home, Lanes, sidebar and Changes and keeps the previous result on auth failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-requests-page-"));
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  try {
    world.webRoot = join(dir, "web");
    await buildWeb(false, world.webRoot);
    const tools = await fakeRequestTools(dir);
    const reading = githubChecks([
      githubRun("lint", "FAILURE", { detailsUrl: "https://github.com/example/repository/actions/runs/7" }),
      githubRun("<mark>bad\u202e\n" + "x".repeat(200), "FAILURE", { detailsUrl: "https://elsewhere.test/" }),
      ...Array.from({ length: 10 }, (_, i) => githubRun(`failure-${i}`, "FAILURE")),
      githubRun("unit", "SUCCESS"), githubRun("build", null), githubRun("publish", null),
      githubRun("docs", "CANCELLED"), githubRun("optional", "SKIPPED"),
    ]);
    await tools.reply(githubReply({ ...reading, mergeStateStatus: "UNSTABLE" }));
    world.requestEnvironment = tools.env;
    await world.setUp();
    const git = (cwd: string, ...args: string[]) =>
      Bun.$`git -C ${cwd} -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=fixture -c user.email=fixture@example.invalid ${args}`.quiet();
    await git(world.root, "init", "-q", "-b", "fixture-base");
    await git(world.root, "commit", "-qm", "Base", "--allow-empty");
    await git(world.root, "config", "remote.origin.url", "https://github.com/example/repository.git");
    const lead = await world.openChat("Lead");
    await world.say(lead, "Plan the fixture", "Proceed.", true);
    await world.setLead(lead, null);
    const before = world.fake.queries.length;
    expect(await runAgentCli(["lane", "start", "--role", "build", "--name", "Fixture lane", "--message", "Check the fixture."], world.io(lead))).toBe(EXIT.ok);
    const lane = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "lane"));
    if (lane?.entity !== "lane") throw new Error("Missing fixture lane");
    const worktree = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "worktree" && row.value.id === lane.value.worktreeId));
    if (worktree?.entity !== "worktree" || !worktree.value.checkout) throw new Error("Missing fixture worktree");
    await git(worktree.value.checkout, "commit", "-qm", "Fixture change", "--allow-empty");
    await world.reply({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Fixture ready.\n\nSTATUS: DONE", before);

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route("https://github.com/**", (route) => route.fulfill({ body: "Request fixture" }));
    const page = await context.newPage();
    await page.goto(await pairingLink(world.dir));
    const hostLink = (area: ReturnType<typeof page.locator>) => area.getByRole("link", { name: /#42.*Open/u });
    const home = page.locator("[data-home]");
    await hostLink(home).waitFor();
    expect(await hostLink(home).getAttribute("href")).toBe("https://github.com/example/repository/pull/42");
    await home.getByText("Checks have not passed", { exact: true }).waitFor();
    await home.getByText("12 failed", { exact: true }).waitFor();
    expect(await home.getByText("lint", { exact: true }).count()).toBe(0);
    await home.getByRole("button", { name: "Push branch…" }).click();
    const dialog = page.getByRole("dialog", { name: "Push branch", exact: true });
    await dialog.getByRole("link", { name: "Request #42" }).waitFor();
    expect(await dialog.getByLabel("Title", { exact: true }).count()).toBe(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    const side = sidebar(page);
    await side.getByText("#42 Open", { exact: true }).waitFor();
    await side.getByText("12 failed", { exact: true }).waitFor();
    expect(await side.locator('a[href*="/pull/"]').count()).toBe(0);

    await side.getByRole("link", { name: "Lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    const table = page.getByRole("table", { name: "Open lanes" });
    const tableLink = hostLink(table);
    const indent = () => table.locator(".lane-waits [data-lane-request]").evaluate((line) => {
      const status = line.parentElement!.querySelector(".lane-state")!;
      return line.getBoundingClientRect().left - status.getBoundingClientRect().left;
    });
    expect(await indent()).toBe(24);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await indent()).toBe(24);
    await page.setViewportSize({ width: 1280, height: 900 });
    const popup = page.waitForEvent("popup");
    await tableLink.click();
    const host = await popup;
    await host.waitForURL("https://github.com/example/repository/pull/42");
    await host.close();
    await side.getByRole("link", { name: "Fixture lane", exact: true }).click();
    await tools.reply({ error: "please run: gh auth login", code: 4, output: "" });
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    await changes.getByText(/Sign in to GitHub with gh auth login.*Last checked at/u).waitFor();
    await hostLink(changes).waitFor();
    await changes.getByText("Not the lane's current commit", { exact: true }).waitFor();
    await changes.getByText("Old checks", { exact: true }).waitFor();
    await changes.getByText("1 of 16 passed", { exact: true }).waitFor();
    await changes.getByText("2 running", { exact: true }).waitFor();
    await changes.getByText("1 cancelled", { exact: true }).waitFor();
    expect(await changes.getByRole("link", { name: "lint", exact: true }).getAttribute("href")).toBe("https://github.com/example/repository/actions/runs/7");
    expect(await changes.getByRole("link", { name: /bad/u }).count()).toBe(0);
    expect(await changes.getByText(/<mark>bad\\u\{202E\}\\u\{A\}/u).count()).toBe(1);
    expect(await changes.locator("mark").count()).toBe(0);
    await changes.getByText("and 2 more", { exact: true }).waitFor();
    expect(await changes.locator("[data-request-checks] li").count()).toBe(10);
    const row = side.getByRole("link", { name: "Fixture lane", exact: true });
    expect(await row.getAttribute("aria-description")).toContain("Request status unavailable");
    const refresh = () => world.wire(async (peer) => {
      peer.send({ type: "worktree.requests.refresh", laneId: lane.value.id });
    }, true);
    await tools.reply({ status: 500, code: 1, body: { message: "Fixture error" } });
    await refresh();
    await changes.getByText(/^Could not read the request state\. Last checked at/u).waitFor();
    await changes.getByRole("button", { name: "Open pull request", exact: true }).click();
    const openForm = page.getByRole("dialog");
    const title = openForm.getByRole("textbox", { name: "Title" });
    const description = openForm.getByRole("textbox", { name: "Description" });
    await title.fill("Keep the typed title");
    await description.fill("Keep the typed description");
    await tools.reply(githubReply(reading));
    await refresh();
    await openForm.getByRole("link", { name: "Request #42" }).waitFor();
    expect(await title.count()).toBe(1);
    expect(await title.inputValue()).toBe("Keep the typed title");
    expect(await description.inputValue()).toBe("Keep the typed description");
    await openForm.getByRole("button", { name: "Cancel" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    if (!(await changes.isVisible())) await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    await hostLink(changes).waitFor();
    const checkLayout = await changes.getByText("and 2 more", { exact: true }).evaluate((node) => {
      const checks = node.closest("[data-request-checks]");
      return !!checks && checks.scrollWidth <= checks.clientWidth + 1;
    });
    expect(checkLayout).toBe(true);
    expect(await page.getByRole("link", { name: /open pull request/iu }).count()).toBe(0);
    await context.close();
  } finally {
    await browser.close();
    await world.tearDown();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
