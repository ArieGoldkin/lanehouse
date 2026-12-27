import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { fakeRequestTools, githubChecks, githubReply, githubRun } from "../../server/test/request-cli-fixture.ts";
import type { LaneRequest } from "@lanehouse/contracts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

test("Changes alone offers a keyboard-safe GitHub merge and checks an unknown result at phone width", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-merge-page-"));
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  try {
    world.webRoot = join(dir, "web");
    await buildWeb(false, world.webRoot);
    const tools = await fakeRequestTools(dir);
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
    await tools.reply(githubReply({ ...githubChecks([githubRun("unit", "SUCCESS")], undefined, commit), headRefOid: commit }));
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
    await page.routeWebSocket((address) => address.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        if (!override || typeof message !== "string" || JSON.parse(message).type !== "worktree.request.state") socket.send(message);
      });
      socket.onMessage((message) => {
        const input = typeof message === "string" && JSON.parse(message);
        if (input?.type !== "worktree.merge") { upstream.send(message); return; }
        actions.push(input.action);
        const result = input.action === "preview" ? refuse
          ? { state: "refused", detail: "GitHub blocks this merge: <img onerror=alert(1)>", url }
          : { state: "preview", previewId, url, repository, number: 42, commit, title: "<img onerror=alert(1)> Fixture",
            target: "main", subject: "Fixture commit", passed: 1, account: "fixture-l0gin", login: "gh", otherPushLogin: true, method: "squash" }
          : input.action === "confirm" ? { state: "unknown" } : { state: "merged", commit: merged };
        if (input.action !== "preview") expect(input).toMatchObject({ previewId, number: 42, commit });
        socket.send(JSON.stringify({ type: "worktree.merge.result", requestId: input.requestId, result }));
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
    const checks = { passed: 1, failed: 0, cancelled: 0, running: 0, waiting: 0, failures: [] };
    const ready: LaneRequest = { number: 42, state: "Open", merge: "Can merge", url, checks };
    override = true;
    for (const item of [
      undefined, { ...ready, state: "Draft" }, { ...ready, state: "Closed" }, { ...ready, state: "Merged" },
      { ...ready, merge: "Conflicts" }, { ...ready, different: true },
      { ...ready, url: "https://gitlab.com/example/repository/-/merge_requests/42" },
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
    const dialog = page.getByRole("dialog", { name: "Merge pull request" });
    await dialog.getByRole("link", { name: /#42.*Fixture/u }).waitFor();
    expect(await dialog.locator("img").count()).toBe(0);
    expect(await dialog.innerText()).toContain("fixture-l0gin");
    expect(await dialog.innerText()).toContain("Pushes use this project's own login.");
    expect(await dialog.getByRole("heading", { name: "Merge pull request" }).evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await dialog.evaluate((node) => node.getBoundingClientRect().width <= window.innerWidth - 12 && node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await page.keyboard.press("Enter");
    const confirm = dialog.getByRole("button", { name: "Merge into main", exact: true });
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
    expect(await launch.evaluate((node) => node === document.activeElement)).toBe(true);
    refuse = true;
    await launch.click();
    await dialog.getByText("GitHub blocks this merge: <img onerror=alert(1)>", { exact: true }).waitFor();
    expect(await dialog.locator("img").count()).toBe(0);
    await dialog.getByRole("link", { name: /GitHub/u }).waitFor();
    expect(actions).toEqual(["preview", "confirm", "check", "preview"]);
    await context.close();
  } finally {
    await browser.close();
    await world.tearDown();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
