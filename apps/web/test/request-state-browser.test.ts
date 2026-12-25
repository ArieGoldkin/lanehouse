import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { runAgentCli, EXIT } from "../../server/src/lanes/cli.ts";
import { fakeRequestTools, githubReply, githubRow } from "../../server/test/request-cli-fixture.ts";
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
    await tools.reply(githubReply({ ...githubRow, mergeStateStatus: "UNSTABLE" }));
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
    await home.getByRole("button", { name: "Push branch…" }).click();
    const dialog = page.getByRole("dialog", { name: "Push branch", exact: true });
    await dialog.getByRole("link", { name: "Request #42" }).waitFor();
    expect(await dialog.getByLabel("Title", { exact: true }).count()).toBe(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    const side = sidebar(page);
    await side.getByText("#42 Open", { exact: true }).waitFor();
    expect(await side.locator('a[href*="/pull/"]').count()).toBe(0);

    await side.getByRole("link", { name: "Lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    const tableLink = hostLink(page.getByRole("table", { name: "Open lanes" }));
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
    await page.setViewportSize({ width: 390, height: 844 });
    if (!(await changes.isVisible())) await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    await hostLink(changes).waitFor();
    expect(await page.getByRole("link", { name: /open pull request/iu }).count()).toBe(0);
    await context.close();
  } finally {
    await browser.close();
    await world.tearDown();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
