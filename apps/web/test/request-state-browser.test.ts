import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LaneRequest } from "@lanehouse/contracts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { runAgentCli, EXIT } from "../../server/src/lanes/cli.ts";
import { fakeRequestTools, githubChecks, githubReply, githubRun } from "../../server/test/request-cli-fixture.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";
import type { Locator } from "playwright-core";

const isRed = (label: Locator) => label.evaluate((node) => {
  const reference = document.createElement("span");
  reference.style.color = "var(--red)";
  node.append(reference);
  const matches = getComputedStyle(node).color === getComputedStyle(reference).color;
  reference.remove();
  return matches;
});

test("the real page shares a request between Home, Lanes, sidebar and Changes and keeps the previous result on auth failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-requests-page-"));
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  try {
    world.webRoot = join(dir, "web");
    await buildWeb(false, world.webRoot);
    const tools = await fakeRequestTools(dir);
    const jobs = [
      githubRun("lint", "FAILURE", { detailsUrl: "https://github.com/example/repository/actions/runs/7" }),
      githubRun("<mark>bad\u202e\n" + "x".repeat(200), "FAILURE", { detailsUrl: "https://elsewhere.test/" }),
      ...Array.from({ length: 10 }, (_, i) => githubRun(`failure-${i}`, "FAILURE")),
      githubRun("unit", "SUCCESS"), githubRun("build", null), githubRun("publish", null),
      githubRun("docs", "CANCELLED"), githubRun("optional", "SKIPPED"),
    ];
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
    const commit = (await git(worktree.value.checkout, "rev-parse", "HEAD").text()).trim();
    const reading = { ...githubChecks(jobs, undefined, commit), headRefOid: commit };
    await tools.reply(githubReply({ ...reading, number: 16597, mergeStateStatus: "UNSTABLE" }));
    await world.reply({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Fixture ready.\n\nSTATUS: DONE fixture work is ready for review", before);

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route("https://github.com/**", (route) => route.fulfill({ body: "Request fixture" }));
    const page = await context.newPage();
    let showRequest: (request: LaneRequest) => void;
    let showingFixtures = false;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        if (!showingFixtures || typeof message !== "string" || JSON.parse(message).type !== "worktree.request.state") socket.send(message);
      });
      showRequest = (request) => socket.send(JSON.stringify({ type: "worktree.request.state", laneId: lane.value.id,
        result: { state: "read", checkedAt: new Date().toISOString(), request } }));
    });
    await page.goto(await pairingLink(world.dir));
    const refresh = () => world.wire(async (peer) => {
      peer.send({ type: "worktree.requests.refresh", laneId: lane.value.id });
    }, true);
    const hostLink = (area: ReturnType<typeof page.locator>) => area.getByRole("link", { name: /#16597.*Open/u });
    const home = page.locator("[data-home]");
    await hostLink(home).waitFor();
    expect(await hostLink(home).getAttribute("href")).toBe("https://github.com/example/repository/pull/16597");
    const homeFailure = home.getByText("12 checks failed", { exact: true });
    await homeFailure.waitFor({ timeout: 3000 });
    expect(await home.getByText("Checks have not passed", { exact: true }).count()).toBe(0);
    expect(await isRed(homeFailure)).toBe(true);
    expect(await home.getByText("lint", { exact: true }).count()).toBe(0);
    await tools.reply(githubReply({ ...reading, number: 16597, headRefOid: "a".repeat(40), mergeStateStatus: "UNSTABLE" }));
    await refresh();
    await home.getByRole("button", { name: "Push branch…" }).click();
    const dialog = page.getByRole("dialog", { name: "Push branch", exact: true });
    await dialog.getByRole("link", { name: "Request #16597" }).waitFor();
    expect(await dialog.getByLabel("Title", { exact: true }).count()).toBe(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    const side = sidebar(page);
    const row = side.getByRole("link", { name: "Fixture lane", exact: true });
    const sideRequest = row.locator("[data-lane-request]");
    const width = page.getByRole("separator", { name: "Resize projects" });
    for (let press = 0; press < 5; press++) await width.press("Shift+ArrowLeft");
    expect(await width.getAttribute("aria-valuenow")).toBe("200");
    expect(await sideRequest.innerText()).toBe("#16597 · 12 failed");
    expect(await row.getAttribute("title")).toContain("#16597 Open · 12 failed");
    expect(await row.getAttribute("aria-description")).toContain("#16597 Open · 12 failed");
    expect(await isRed(sideRequest.getByText(/12 failed/u))).toBe(true);
    expect(await row.locator(".row-line").evaluate((line) => [line, ...line.querySelectorAll(".row-phrase, [data-lane-request]")]
      .every((element) => element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1))).toBe(true);
    expect(await side.locator('a[href*="/pull/"]').count()).toBe(0);

    await side.getByRole("link", { name: "Lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    const table = page.getByRole("table", { name: "Open lanes" });
    const tableLink = hostLink(table);
    expect(await isRed(table.getByText("12 checks failed", { exact: true }))).toBe(true);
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
    await host.waitForURL("https://github.com/example/repository/pull/16597");
    await host.close();
    await side.getByRole("link", { name: "Fixture lane", exact: true }).click();
    await tools.reply({ error: "please run: gh auth login", code: 4, output: "" });
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    await changes.getByText(/Sign in to GitHub with gh auth login.*Last checked at/u).waitFor();
    await hostLink(changes).waitFor();
    expect(await isRed(changes.getByText("12 checks failed", { exact: true }))).toBe(true);
    expect(await changes.getByText("Checks have not passed", { exact: true }).count()).toBe(0);
    await changes.getByText("1 of 16 passed", { exact: true }).waitFor();
    await changes.getByText("2 running", { exact: true }).waitFor();
    await changes.getByText("1 cancelled", { exact: true }).waitFor();
    expect(await changes.getByRole("link", { name: "lint", exact: true }).getAttribute("href")).toBe("https://github.com/example/repository/actions/runs/7");
    expect(await changes.getByRole("link", { name: /bad/u }).count()).toBe(0);
    expect(await changes.getByText(/<mark>bad\\u\{202E\}\\u\{A\}/u).count()).toBe(1);
    expect(await changes.locator("mark").count()).toBe(0);
    await changes.getByText("and 2 more", { exact: true }).waitFor();
    expect(await changes.locator("[data-request-checks] li").count()).toBe(10);
    expect(await row.getAttribute("aria-description")).toContain("Request status unavailable");
    await tools.reply({ status: 500, code: 1, body: { message: "Fixture error" } });
    await refresh();
    await changes.getByText(/^Could not read the request state\. Last checked at/u).waitFor();
    await changes.getByRole("button", { name: "Open pull request", exact: true }).click();
    const openForm = page.getByRole("dialog");
    const title = openForm.getByRole("textbox", { name: "Title" });
    const description = openForm.getByRole("textbox", { name: "Description" });
    await title.fill("Keep the typed title");
    await description.fill("Keep the typed description");
    await tools.reply(githubReply({ ...reading, number: 16597 }));
    await refresh();
    await openForm.getByRole("link", { name: "Request #16597" }).waitFor();
    expect(await title.count()).toBe(1);
    expect(await title.inputValue()).toBe("Keep the typed title");
    expect(await description.inputValue()).toBe("Keep the typed description");
    await openForm.getByRole("button", { name: "Cancel" }).click();
    const incomplete = githubChecks([githubRun("unknown", "UNRECOGNIZED"), githubRun("lint", "FAILURE"), githubRun("unit", "SUCCESS")], undefined, commit);
    await tools.reply(githubReply({ ...incomplete, number: 16597, headRefOid: commit }));
    await refresh();
    await changes.getByText("Checks not fully known", { exact: true }).waitFor({ timeout: 5000 });
    await changes.getByText("1 check failed", { exact: true }).waitFor();
    expect(await changes.getByText(/passed/iu).count()).toBe(0);
    showingFixtures = true;
    const empty = { passed: 0, failed: 0, running: 0, waiting: 0, cancelled: 0, failures: [] };
    const cases = [
      { checks: { ...empty, running: 1 }, merge: "Waiting for checks", label: "Checks running", compact: "#16597 · running", hidden: true },
      { checks: { ...empty, waiting: 1 }, merge: "Waiting for checks", label: "Checks waiting", compact: "#16597 · waiting", hidden: true },
      { checks: { ...empty, failed: 1, failures: [{ name: "lint" }] }, merge: "Needs approval", label: "1 check failed", compact: "#16597 · 1 failed" },
      { checks: { ...empty, passed: 1 }, merge: "Can merge", label: "Checks passed", compact: "#16597 Open" },
      { checks: { ...empty, cancelled: 1 }, merge: "Branch is behind", label: "Checks cancelled", compact: "#16597 Open" },
      { checks: { ...empty, passed: 1, old: true }, merge: "Conflicts", label: "Old checks passed", compact: "#16597 Open" },
      { checks: { ...empty, failed: 1, old: true, failures: [{ name: "lint" }] }, merge: "Conflicts", label: "1 old check failed", compact: "#16597 Open" },
      { checks: { ...empty, passed: 1, old: true }, different: true, merge: "Blocked", label: "its checks passed", compact: "#16597 Open" },
      { checks: { ...empty, passed: 1, running: 1, incomplete: true }, merge: "Conflicts", label: "Checks not fully known", compact: "#16597 Open" },
    ] as const;
    for (const value of cases) {
      const different = "different" in value ? value.different : undefined;
      showRequest!({ number: 16597, state: "Open", url: "https://github.com/example/repository/pull/16597", merge: value.merge,
        different, checks: { ...value.checks, failures: [...value.checks.failures] } });
      await changes.getByText(value.label, { exact: true }).waitFor({ timeout: 5000 })
        .catch(async (cause) => { throw new Error(await changes.innerText({ timeout: 2000 }), { cause }); });
      expect(await changes.getByText(value.merge, { exact: true }).count()).toBe("hidden" in value ? 0 : 1);
      expect(await sideRequest.innerText()).toBe(value.compact);
      if (different) await changes.getByText("Not the lane's current commit", { exact: true }).waitFor();
    }
    showingFixtures = false;
    await tools.reply(githubReply({ ...reading, number: 16597 }));
    await refresh();
    await changes.getByText("12 checks failed", { exact: true }).waitFor();
    await changes.getByRole("button", { name: "Close changes", exact: true }).click();
    await changes.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    await hostLink(changes).waitFor();
    const remainder = changes.getByText("and 2 more", { exact: true });
    await remainder.waitFor({ timeout: 5000 }).catch(async (cause) => { throw new Error(await changes.innerText({ timeout: 2000 }), { cause }); });
    const checkLayout = await remainder.evaluate((node) => {
      const checks = node.closest("[data-request-checks]");
      const label = checks?.firstElementChild?.getBoundingClientRect();
      const failure = checks?.querySelector("li a")?.getBoundingClientRect();
      return checks && label && failure ? { overflow: checks.scrollWidth - checks.clientWidth,
        offset: Math.abs(label.left - failure.left), spacing: checks.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom } : null;
    });
    expect(checkLayout?.overflow).toBeLessThanOrEqual(1);
    expect(checkLayout?.offset).toBeLessThanOrEqual(1);
    expect(checkLayout?.spacing).toBeGreaterThanOrEqual(7);
    expect(await page.getByRole("link", { name: /open pull request/iu }).count()).toBe(0);
    await context.close();
  } finally {
    await browser.close();
    await world.tearDown();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
