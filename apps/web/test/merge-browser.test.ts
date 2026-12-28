import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { fakeMergeTools, githubChecks, githubReply, githubRun } from "../../server/test/request-cli-fixture.ts";
import type { LaneRequest } from "@lanehouse/contracts";
import { buildWeb } from "../build.ts";
import { chooseRowAction, openSettings, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let closeFixture: (() => Promise<void>) | undefined;
afterEach(() => closeFixture?.());

test.each(["keyboard and button states", "early pointer", "intervening dialog", "pending push", "pending dirty confirmation", "merge keyboard",
  "real server and fake CLI"])("Merge in Changes: %s", async (scenario) => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-merge-page-"));
  const world = new LaneWorld();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let tools: Awaited<ReturnType<typeof fakeMergeTools>> | undefined;
  const cleanup = async () => {
    if (closeFixture !== cleanup) return;
    closeFixture = undefined;
    try {
      try { await browser?.close(); } finally { await world.tearDown(); }
    } finally { await Promise.all([tools?.close(), rm(dir, { recursive: true, force: true })]); }
  };
  closeFixture = cleanup;
  try {
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    tools = await fakeMergeTools(dir);
    world.webRoot = join(dir, "web");
    await buildWeb(false, world.webRoot);
    world.requestEnvironment = tools.env;
    await world.setUp();
    const git = (cwd: string, ...args: string[]) =>
      Bun.$`git -C ${cwd} -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=fixture -c user.email=fixture@example.invalid ${args}`.quiet();
    await git(world.root, "init", "-q", "-b", "main");
    await git(world.root, "commit", "-qm", "Base", "--allow-empty");
    const repository = "github.com/example/repository";
    const url = "https://" + repository + "/pull/42";
    await git(world.root, "config", "remote.origin.url", "https://" + repository + ".git");
    const lead = await world.openChat("Lead");
    await world.say(lead, "Plan the fixture.", "Proceed.", true);
    await world.setLead(lead, null);
    const before = world.fake.queries.length;
    expect(await runAgentCli(["lane", "start", "--role", "build", "--name", "Fixture lane", "--message", "Run the fixture."], world.io(lead))).toBe(EXIT.ok);
    const lane = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "lane"));
    if (lane?.entity !== "lane") throw Error("Missing lane");
    const tree = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "worktree" && row.value.id === lane.value.worktreeId));
    if (tree?.entity !== "worktree" || !tree.value.checkout) throw Error("Missing checkout");
    await Bun.write(join(tree.value.checkout, "change.txt"), "Fixture change\n");
    await git(tree.value.checkout, "add", "change.txt");
    await git(tree.value.checkout, "commit", "-qm", "Fixture commit");
    const commit = (await git(tree.value.checkout, "rev-parse", "HEAD").text()).trim();
    const row = { ...githubChecks([githubRun("unit", "SUCCESS")], undefined, commit), headRefOid: commit,
      headRefName: (await git(tree.value.checkout, "branch", "--show-current").text()).trim(),
      baseRefName: "main", title: "Fixture", stack: null, isMergeQueueEnabled: false, reviewDecision: "CHANGES_REQUESTED" };
    function host(request: object) {
      return { ...githubReply(request), merge: {
        gh: { body: { data: { viewer: { login: "fixture_company" }, repository: { nameWithOwner: "example/repository",
          viewerDefaultMergeMethod: "SQUASH", viewerPermission: "WRITE", pullRequest: request } } } },
        put: { output: "", code: 1 },
      } };
    }
    await tools.reply(host(row));
    await world.reply({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Ready.\n\nSTATUS: DONE fixture ready", before);

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.route("https://github.com/**", (route) => route.fulfill({ body: "Fixture" }));
    const page = await context.newPage();
    const actions: string[] = [];
    const previewId = crypto.randomUUID();
    const merged = "b".repeat(40);
    let showRequest: ((request: LaneRequest | undefined) => void) | undefined;
    let override = false;
    let refuse = false;
    let lost = false;
    let releasePreview: (() => void) | undefined;
    const pushPreview = Promise.withResolvers<() => void>();
    const removal = Promise.withResolvers<() => void>();
    let disconnect: (() => void) | undefined;
    await page.routeWebSocket((address) => address.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      disconnect = () => socket.close();
      upstream.onMessage((message) => {
        if (!override || typeof message !== "string" || JSON.parse(message).type !== "worktree.request.state") socket.send(message);
      });
      socket.onMessage((message) => {
        const input = typeof message === "string" && JSON.parse(message);
        if (scenario === "pending push" && input?.type === "worktree.push" && input.details) {
          pushPreview.resolve(() => socket.send(JSON.stringify({ type: "worktree.push.result", requestId: input.requestId,
            result: { state: "refused", detail: "Delayed push fixture" } })));
          return;
        }
        if (scenario === "pending dirty confirmation" && input?.op === "worktree.remove") {
          removal.resolve(() => socket.send(JSON.stringify({ type: "command.ack", requestId: input.requestId, commandId: input.commandId,
            status: "rejected", code: "WORKTREE_DIRTY", detail: "Fixture changes" })));
          return;
        }
        if (input?.type !== "worktree.merge") { upstream.send(message); return; }
        actions.push(input.action);
        if (scenario === "real server and fake CLI") { upstream.send(message); return; }
        const result = input.action === "preview" ? refuse
          ? { state: "refused", detail: "GitHub blocks this merge: <img onerror=alert(1)>", url }
          : { state: "preview", previewId, url, repository, number: 42, commit, title: "<img onerror=alert(1)> Fixture",
            target: "main", subject: "Fixture commit", passed: 1, account: "fixture-l0gin", login: "gh", otherPushLogin: true, method: "squash" }
          : input.action === "confirm" ? { state: "unknown" } : lost ? { state: "unknown", lost: true } : { state: "merged", commit: merged };
        if (input.action !== "preview") expect(input).toMatchObject({ previewId, number: 42, commit });
        const reply = () => socket.send(JSON.stringify({ type: "worktree.merge.result", requestId: input.requestId, result }));
        if (["intervening dialog", "pending dirty confirmation"].includes(scenario) && !releasePreview) releasePreview = reply;
        else reply();
      });
      showRequest = (request) => socket.send(JSON.stringify({ type: "worktree.request.state", laneId: lane.value.id,
        result: { state: "read", checkedAt: new Date().toISOString(), request } }));
    });
    await page.goto(await pairingLink(world.dir));
    const launch = page.getByRole("button", { name: "Merge…", exact: true });
    const home = page.locator("[data-home]");
    await home.getByRole("link", { name: /#42.*Open/u }).waitFor();
    expect(await launch.count()).toBe(0);
    await sidebar(page).getByRole("link", { name: "Lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    await page.getByRole("table", { name: "Open lanes" }).waitFor();
    expect(await launch.count()).toBe(0);
    await sidebar(page).getByRole("link", { name: "Fixture lane", exact: true }).click();
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    await launch.waitFor({ timeout: 5000 });
    const dialog = page.getByRole("dialog", { name: "Merge pull request" });
    const confirm = dialog.getByRole("button", { name: "Merge into main", exact: true });

    if (scenario === "pending push") {
      const changes = page.getByRole("complementary", { name: "Changes", exact: true });
      await changes.getByRole("button", { name: /^(Request 42|Open pull request|Push branch…)$/u }).click();
      const release = await pushPreview.promise;
      await launch.click();
      await dialog.waitFor();
      override = true;
      release();
      showRequest!({ number: 42, url, state: "Closed" });
      await page.locator("[data-lane-request] a").filter({ hasText: /#42.*Closed/u }).first().waitFor();
      expect(await page.locator("dialog[open][aria-labelledby='push-title']").count()).toBe(0);
      expect(await dialog.isVisible()).toBe(true);
      expect(actions).toEqual(["preview"]);
      return;
    }

    if (scenario === "merge keyboard") {
      await launch.click();
      await dialog.waitFor();
      await page.keyboard.press("Control+k");
      expect(await page.locator(".command-palette").count()).toBe(0);
      expect(actions).toEqual(["preview"]);
      return;
    }

    if (scenario === "pending dirty confirmation") {
      await launch.click();
      await chooseRowAction(page, "Fixture lane", "Close…");
      const close = page.getByRole("alertdialog", { name: "Close Fixture lane?" });
      await close.getByRole("checkbox", { name: "Also remove its worktree" }).check();
      await close.getByRole("button", { name: "Close and remove worktree" }).click();
      const finishRemoval = await removal.promise;
      await close.waitFor({ state: "hidden" });
      releasePreview!();
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some((button) =>
        button.textContent?.trim() === "Merge…" && !button.disabled));
      expect(await page.locator("dialog[open][aria-labelledby='merge-title']").count()).toBe(0);
      finishRemoval();
      await page.getByRole("alertdialog", { name: "The folder has changes that are not committed" }).waitFor();
      expect(actions).toEqual(["preview"]);
      return;
    }

    if (scenario === "intervening dialog") {
      await launch.click();
      const settings = await openSettings(page);
      releasePreview!();
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some((button) =>
        button.textContent?.trim() === "Merge…" && !button.disabled));
      expect(await page.locator("dialog[open][aria-labelledby='merge-title']").count()).toBe(0);
      await settings.press("Escape");
      await launch.click();
      await dialog.waitFor();
      expect(actions).toEqual(["preview", "preview"]);
      return;
    }

    if (scenario === "early pointer") {
      await page.evaluate(() => {
        const now = performance.now();
        Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      });
      await launch.click();
      await confirm.click();
      await page.waitForTimeout(150);
      expect(actions).toEqual(["preview"]);
      await page.evaluate(() => {
        const now = performance.now();
        Object.defineProperty(performance, "now", { configurable: true, value: () => now + 501 });
      });
      await confirm.click();
      await dialog.getByRole("button", { name: "Check request" }).waitFor();
      expect(actions).toEqual(["preview", "confirm"]);
      return;
    }

    if (scenario === "real server and fake CLI") {
      await launch.click();
      await dialog.getByText("Changes requested", { exact: true }).waitFor();
      expect(await dialog.innerText()).toContain("fixture_company");
      await confirm.press("Enter");
      const check = dialog.getByRole("button", { name: "Check request" });
      await check.waitFor();
      await tools.reply({ ...host(row), merge: { gh: { status: 502, code: 1 } } });
      await check.click();
      await check.waitFor();
      await tools.reply(host({ ...row, state: "MERGED", mergeCommit: { oid: merged } }));
      await check.click();
      await dialog.getByText("Merged into main as bbbbbbbb.", { exact: true }).waitFor();
      await page.locator("[data-lane-request] a").filter({ hasText: /#42.*Merged/u }).last().waitFor();
      await dialog.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      const changes = page.getByRole("complementary", { name: "Changes", exact: true });
      expect(await changes.getByRole("heading", { name: "Changes" }).evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await changes.getByRole("button", { name: "Open pull request", exact: true }).count()).toBe(0);
      expect((await tools.calls()).filter(({ argv }) => argv.includes("PUT"))).toHaveLength(1);
      return;
    }
    const checks = { passed: 1, failed: 0, cancelled: 0, running: 0, waiting: 0, failures: [] };
    const ready: LaneRequest = { number: 42, state: "Open", merge: "Can merge", url, checks };
    override = true;
    for (const item of [
      undefined, { ...ready, state: "Draft" }, { ...ready, state: "Closed" }, { ...ready, state: "Merged" },
      { ...ready, merge: "Conflicts" }, { ...ready, different: true },
      { ...ready, url: "https://unsupported.example.test/example/repository/-/merge_requests/42" },
      { ...ready, checks: undefined }, { ...ready, checks: { ...checks, passed: 0 } },
      ...(["running", "failed", "cancelled", "waiting"] as const).map((key) => ({ ...ready, checks: { ...checks, [key]: 1 } })),
      { ...ready, checks: { ...checks, old: true } }, { ...ready, checks: { ...checks, incomplete: true } },
    ] satisfies (LaneRequest | undefined)[]) {
      showRequest!(item);
      await launch.waitFor({ state: "hidden", timeout: 3000 });
      showRequest!(ready);
      await launch.waitFor({ timeout: 3000 });
    }

    await page.getByRole("button", { name: "Close changes", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u }).click();
    await launch.click();
    await dialog.getByRole("link", { name: /#42.*Fixture/u }).waitFor();
    expect(await dialog.locator("img").count()).toBe(0);
    expect(await dialog.innerText()).toContain("fixture-l0gin");
    expect(await dialog.innerText()).toContain("Pushes use this project's own login.");
    expect(await dialog.getByRole("heading", { name: "Merge pull request" }).evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await dialog.evaluate((node) => node.getBoundingClientRect().width <= window.innerWidth - 12 && node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.keyboard.press("Enter");
    await confirm.focus();
    expect(await confirm.evaluate((button) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat: true, cancelable: true, bubbles: true });
      button.dispatchEvent(event);
      return event.defaultPrevented;
    })).toBe(true);
    expect(actions).toEqual(["preview"]);
    await page.keyboard.press("Enter");
    await dialog.getByRole("status").getByText("Not known if it was merged", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Check request" }).click();
    await dialog.getByRole("status").getByText("Merged into main as bbbbbbbb.", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "Close lane…" }).waitFor();
    expect(actions).toEqual(["preview", "confirm", "check"]);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await page.getByRole("heading", { name: "Changes", exact: true })
      .evaluate((node) => node === document.activeElement)).toBe(true);
    refuse = true;
    await launch.click();
    await dialog.getByText("GitHub blocks this merge: <img onerror=alert(1)>", { exact: true }).waitFor();
    expect(await dialog.locator("img").count()).toBe(0);
    await dialog.getByRole("link", { name: /GitHub/u }).waitFor();
    expect(actions).toEqual(["preview", "confirm", "check", "preview"]);
    await dialog.press("Escape");
    refuse = false;
    lost = true;
    await launch.click();
    await confirm.press("Enter");
    await dialog.getByRole("button", { name: "Check request" }).click();
    await dialog.getByText("The merge result is not known here. Check the request on GitHub.").waitFor();
    expect(await dialog.getByRole("link", { name: "Open request on GitHub" }).getAttribute("href")).toBe(url);
    await dialog.press("Escape");
    await world.say({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Work again.", "Still reviewing.");
    await launch.waitFor({ state: "hidden" });
    showRequest!(ready);
    expect(await launch.count()).toBe(0);
    await world.say({ sessionId: lane.value.sessionId, agentId: lane.value.id }, "Report back.", "Ready.\n\nSTATUS: DONE ready again");
    await launch.waitFor();
    await context.setOffline(true);
    disconnect!();
    await launch.waitFor({ state: "hidden" });
    await context.close();
  } finally {
    await cleanup();
  }
}, 120_000);
