import { afterAll, beforeAll, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Locator } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let browser: Browser | undefined;
let buildFolder: string;
const git = (cwd: string, ...args: string[]) =>
  Bun.$`git -C ${cwd} -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=fixture -c user.email=fixture@example.invalid ${args}`.quiet().text();

async function expectCenteredLink(link: Locator, close: Locator) {
  expect((await link.boundingBox())?.height).toBe((await close.boundingBox())?.height);
  expect(await link.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(element);
    const label = text.getBoundingClientRect();
    return Math.abs(box.top + box.height / 2 - label.top - label.height / 2);
  })).toBeLessThanOrEqual(1);
}

beforeAll(async () => {
  buildFolder = await mkdtemp(join(tmpdir(), "lanehouse-push-ui-"));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, buildFolder],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 120_000);
afterAll(async () => {
  await browser?.close();
  if (buildFolder) await rm(buildFolder, { recursive: true, force: true });
});

test("Home, Lanes and Changes offer the same keyboard-accessible push preview and a user-clicked request link", async () => {
  const world = new LaneWorld();
  world.webRoot = buildFolder;
  await world.setUp("lanehouse-push-browser-");
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  try {
    await git(world.root, "init", "-q", "-b", "fixture-base");
    await git(world.root, "commit", "-qm", "Base", "--allow-empty");
    await git(world.root, "config", "remote.origin.url", "https://github.com/example/repository.git");
    const helperKey = "credential.https://github.com.helper";
    const firstHelper = "!fixture-helper --account=example";
    const secondHelper = "!fixture-helper --account=backup";
    for (const value of ["", firstHelper, secondHelper]) await git(world.root, "config", "--add", helperKey, value);
    const lead = await world.openChat("Lead");
    await world.say(lead, "Plan the fixture.", "Use one lane.");
    await world.setLead(lead, null);
    const before = world.fake.queries.length;
    const io = world.io(lead);
    expect(await runAgentCli(["lane", "start", "--role", "build", "--name", "Review fixture", "--message", "Check the feature."], io)).toBe(EXIT.ok);
    const { lane, checkout } = await world.wire(async (_peer, _launch, rows) => {
      const row = rows.find((item) => item.entity === "lane");
      if (row?.entity !== "lane") throw new Error("Fixture lane missing");
      const tree = rows.find((item) => item.entity === "worktree" && item.value.id === row.value.worktreeId);
      if (tree?.entity !== "worktree" || !tree.value.checkout) throw new Error("Owned fixture missing");
      return { lane: row.value, checkout: tree.value.checkout };
    });
    await writeFile(join(checkout, "review.key"), "dummy fixture\n");
    await git(checkout, "add", "review.key");
    await git(checkout, "commit", "-qm", "Keep the check visible");
    const description = "The check is ready.\n\n" + "A detail from the lane. ".repeat(14).trim();
    await world.reply({ sessionId: lane.sessionId, agentId: lane.id }, description + "\n\nSTATUS: DONE", before);

    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    let confirmation: { commit: string; target: string } | undefined;
    let uncertain = false;
    let remoteChecks = 0;
    let variant: "github" | "gitlab" | "update" | "refusal" = "github";
    let showRequest: (() => void) | undefined;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      showRequest = () => socket.send(JSON.stringify({ type: "worktree.request.state", laneId: lane.id,
        result: { state: "read", checkedAt: new Date().toISOString(), request: { number: 17, state: "Open",
          url: "https://gitlab.com/example/repository/-/merge_requests/17" } } }));
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (variant !== "github" && frame?.type === "worktree.push.result" && frame.result.state === "preview") {
          const result = variant === "refusal" ? { state: "refused", detail: "Personal Git settings differ in the push folder: credential.helper." } :
            { ...frame.result, host: "gitlab", address: "https://gitlab.com/example/repository.git", login: undefined,
              ...(variant === "update" && { update: 2 }) };
          socket.send(JSON.stringify({ ...frame, result }));
        } else socket.send(message);
      });
      socket.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type === "worktree.push" && frame.action === "confirm") {
          confirmation = frame;
          socket.send(JSON.stringify({ type: "worktree.push.result", requestId: frame.requestId,
            result: uncertain ? { state: "unknown" } : variant === "gitlab" ?
              { state: "pushed", opened: true, request: 17, url: "https://gitlab.com/example/repository/-/merge_requests/17" } :
              { state: "pushed", url: "https://github.com/example/repository/compare/fixture-base...lane?expand=1" } }));
        } else if (frame?.type === "worktree.push" && frame.action === "check") {
          remoteChecks++;
          socket.send(JSON.stringify({ type: "worktree.push.result", requestId: frame.requestId, result: { state: "not_pushed" } }));
        } else upstream.send(message);
      });
    });
    await page.goto(await pairingLink(world.dir));
    const dialog = page.getByRole("dialog", { name: "Open a pull request" });
    const button = (from: Locator) => from.getByRole("button", { name: "Open pull request", exact: true });
    const home = button(page.getByRole("region", { name: "Finished" }));
    await home.focus();
    await page.keyboard.down("Enter");
    await dialog.waitFor();
    const title = dialog.getByRole("textbox", { name: "Title" });
    await title.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await title.press("Enter");
    expect(confirmation).toBeUndefined();
    await title.focus();
    await page.keyboard.down("Enter");
    await dialog.getByRole("button", { name: "Push", exact: true }).focus();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(confirmation).toBeUndefined();
    const desktop = (await dialog.boundingBox())!;
    expect(Math.abs(desktop.x - (1280 - desktop.width) / 2)).toBeLessThan(2);
    expect(await dialog.getByRole("textbox", { name: "Description" }).inputValue()).toBe(description);
    expect(await dialog.getByRole("textbox", { name: "Title" }).inputValue()).toBe("Keep the check visible");
    expect(await dialog.getByLabel("Push warnings").getByText("review.key", { exact: true }).isVisible()).toBe(true);
    expect(await dialog.getByRole("checkbox").count()).toBe(0);
    expect(confirmation).toBeUndefined();
    const shots = process.env.LANEHOUSE_PUSH_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, "push-polish-login-desktop.png"), animations: "disabled" });
    }
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await home.evaluate((node) => { if (document.activeElement !== node) throw new Error("Home focus was not restored"); });

    await sidebar(page).getByRole("link", { name: "Lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    await button(page.getByRole("table", { name: "Open lanes" })).click();
    await dialog.getByRole("button", { name: "Review changes", exact: true }).click();
    const review = page.getByRole("region", { name: "Review", exact: true });
    await review.getByRole("heading", { name: "Review fixture", exact: true }).waitFor();
    await review.getByRole("button", { name: "‹ Chat", exact: true }).click();
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    await button(changes).click();
    await dialog.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 390, height: 600 });
    const login = dialog.getByText("This project uses its own login", { exact: true });
    await login.scrollIntoViewIfNeeded();
    expect(await login.isVisible()).toBe(true);
    expect(await dialog.getByText(firstHelper, { exact: true }).isVisible()).toBe(true);
    expect(await dialog.getByText("and 2 more settings", { exact: true }).isVisible()).toBe(true);
    const details = dialog.getByText("Details", { exact: true });
    const backup = dialog.getByText(secondHelper, { exact: true });
    const reset = dialog.getByText("(reset)", { exact: true });
    expect(await backup.isVisible()).toBe(false);
    expect(await reset.isVisible()).toBe(false);
    await details.press("Enter");
    expect(await backup.isVisible()).toBe(true);
    expect(await reset.isVisible()).toBe(true);
    expect(await dialog.getByText(/credential\.https:\/\/github\.com\.helper.*\.git\/config/u).first().isVisible()).toBe(true);
    await details.press("Enter");
    await login.scrollIntoViewIfNeeded();
    if (shots) await page.screenshot({ path: join(shots, "push-polish-login-phone.png"), animations: "disabled" });
    const pushButton = dialog.getByRole("button", { name: "Push", exact: true });
    const footer = (await pushButton.boundingBox())!;
    expect(footer.y + footer.height).toBeLessThanOrEqual(600);
    if (shots) await page.screenshot({ path: join(shots, "push-fixes-phone.png"), animations: "disabled" });
    await pushButton.focus();
    await page.keyboard.press("Space");
    const link = dialog.getByRole("link", { name: "Open pull request on GitHub" });
    await link.waitFor();
    expect(confirmation).toMatchObject({ target: "fixture-base", commit: (await git(checkout, "rev-parse", "HEAD")).trim() });
    expect(await link.getAttribute("href")).toContain("https://github.com/example/repository/compare/");
    expect(new URL(page.url()).hostname).toBe("127.0.0.1");
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    await expectCenteredLink(link, close);
    await close.click();
    const variants = [
      ["gitlab", "Open a merge request", "Push and open"],
      ["update", "Push 2 new commits", "Push"],
      ["refusal", "Push refused", "Close"],
    ] as const;
    for (const [kind, heading, primary] of variants) {
      variant = kind;
      if (!(await changes.isVisible())) await page.locator(".room-header:visible").getByRole("button", { name: /^Changes/u }).click();
      await button(changes).click();
      const shown = page.getByRole("dialog", { name: heading, exact: true });
      await shown.getByRole("button", { name: primary, exact: true }).waitFor();
      if (kind === "gitlab") {
        const draft = shown.getByRole("checkbox", { name: "Draft" });
        expect(await draft.isChecked()).toBe(true);
        // The focus ring reaches 4 px past the checkbox; the scrolling body must not cut it off.
        await draft.focus();
        await page.keyboard.press("Shift");
        expect(await draft.evaluate((box) => {
          const style = getComputedStyle(box);
          const reach = Number.parseFloat(style.outlineWidth) + Number.parseFloat(style.outlineOffset);
          const [inner, outer] = [box.getBoundingClientRect(), box.closest(".push-body")!.getBoundingClientRect()];
          return { reach, room: inner.left - outer.left >= reach };
        })).toEqual({ reach: 4, room: true });
        expect(await shown.getByText("This project uses its own login", { exact: true }).count()).toBe(0);
      }
      if (kind === "update") expect(await shown.getByRole("textbox").count()).toBe(0);
      if (kind === "refusal") {
        expect(await shown.getByRole("status").innerText()).toContain("credential.helper");
        expect(await page.getByRole("alertdialog").count()).toBe(0);
      }
      if (shots) await page.screenshot({ path: join(shots, `push-fixes-${kind}.png`), animations: "disabled" });
      await shown.getByRole("button", { name: kind === "refusal" ? "Close" : "Cancel", exact: true }).click();
    }
    variant = "github";
    uncertain = true;
    await button(changes).click();
    await dialog.getByRole("button", { name: "Push", exact: true }).click();
    const check = dialog.getByRole("button", { name: "Check remote branch", exact: true });
    await check.waitFor();
    await git(world.root, "config", "--replace-all", helperKey, "!fixture-helper --account=other");
    await check.click();
    await dialog.getByText(/login settings changed/iu).waitFor();
    expect(remoteChecks).toBe(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    variant = "gitlab";
    uncertain = false;
    await button(changes).click();
    const finished = page.getByRole("dialog", { name: "Open a merge request" });
    await finished.getByRole("button", { name: "Push and open", exact: true }).click();
    const result = finished.getByRole("link", { name: "Request 17", exact: true });
    const closeResult = finished.getByRole("button", { name: "Close", exact: true });
    await result.waitFor();
    await expectCenteredLink(result, closeResult);
    if (shots) await page.screenshot({ path: join(shots, "push-polish-finished-phone.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    await expectCenteredLink(result, closeResult);
    if (shots) await page.screenshot({ path: join(shots, "push-polish-finished-desktop.png"), animations: "disabled" });
    showRequest?.();
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await page.locator("[data-home-link]:visible").first().click();
    const finishedRow = page.getByRole("region", { name: "Finished" });
    await finishedRow.getByRole("link", { name: /!17.*Open/u }).waitFor();
    await finishedRow.getByRole("button", { name: "Request 17", exact: true }).waitFor();
  } finally {
    await context.close();
    await world.tearDown();
  }
}, 60_000);
