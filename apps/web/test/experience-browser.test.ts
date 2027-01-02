import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, WebSocketRoute } from "playwright-core";
import { version } from "../../../package.json";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openSettings, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The reply announcement, a steady composer, the empty-view button, the Pending label and
// the short theme label.
let webRoot: string | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-experience-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 90_000);

afterAll(async () => {
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

async function withPage(run: (page: Page, fake: FakeClaude, folder: string) => Promise<void>, releases?: typeof fetch) {
  if (!webRoot) throw new Error("Browser test build is unavailable");
  const fake = new FakeClaude();
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-experience-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      ...(releases && { update: { checkout: folder, fetch: releases } }),
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(4_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await run(page, fake, folder);
  } finally {
    await browser?.close();
    await server?.stop();
    ports?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

const composerBox = (page: Page) => page.locator(".conversation-composer").first().evaluate((form) => {
  const { top, bottom, height } = form.getBoundingClientRect();
  return { top: Math.round(top), bottom: Math.round(bottom), height: Math.round(height) };
});

const announcement = (page: Page) => page.locator(".question-announcement").first().evaluate((node) => node.textContent?.trim() ?? "");
// Far ahead, so that it stays newer than the running version at each release.
const releases = Object.assign(async () => Response.json({ tag_name: "v999.0.0", draft: false, prerelease: false }), { preconnect() {} });
const settingsSwitch = (page: Page) => page.getByRole("switch", { name: "Check for Lanehouse updates" });
const releaseNotice = (page: Page) => page.locator(".launch-notice").filter({ hasText: "Lanehouse 999.0.0 is ready." });

test("the release notice links to the changelog and remembers the dismissal and Settings switch", async () => {
  await withPage(async (page) => {
    const notice = releaseNotice(page);
    expect(await notice.getByRole("link", { name: "What’s new" }).getAttribute("href")).toBe("https://github.com/ArieGoldkin/lanehouse/releases/tag/v999.0.0");
    await notice.getByText("lanehouse update", { exact: true }).waitFor();
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await page.reload();
    await waitForLive(page);
    await openSettings(page);
    const toggle = settingsSwitch(page);
    await toggle.locator("i").waitFor({ state: "visible" });
    const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes("/api/release"));
    await toggle.click();
    expect((await saved).ok()).toBe(true);
    await notice.waitFor({ state: "hidden" });
    await page.reload();
    await waitForLive(page);
    await openSettings(page);
    expect(await settingsSwitch(page).getAttribute("aria-checked")).toBe("false");
  }, releases);
}, 25_000);

test("the update switch keeps its value after a failed save and is disabled on disconnect", async () => {
  await withPage(async (page) => {
    let connection: WebSocketRoute | undefined;
    let disconnected = false;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      if (disconnected) socket.close();
      else { connection = socket; socket.connectToServer(); }
    });
    await page.reload();
    await waitForLive(page);
    const settings = await openSettings(page);
    const toggle = settingsSwitch(page);
    await toggle.locator("i").waitFor({ state: "visible" });
    await page.route("**/api/release?enabled=*", (route) => route.fulfill({ status: 503 }));
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
    await toggle.click();
    await settings.getByRole("alert").getByText("Could not save the update setting.").waitFor();
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
    expect(await toggle.isEnabled()).toBe(true);
    await settings.getByRole("button", { name: "Close Settings" }).click();
    await settings.waitFor({ state: "hidden" });
    const reopened = await openSettings(page);
    expect(await reopened.getByText("Could not save the update setting.").count()).toBe(0);
    disconnected = true;
    expect(connection).toBeDefined();
    connection!.close({ code: 1012 });
    await page.locator('.chats-view[data-live="false"]').waitFor();
    expect(await toggle.isDisabled()).toBe(true);
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
  }, releases);
}, 25_000);

test("the update notice and Settings switch are readable in both themes and at 390px", async () => {
  await withPage(async (page) => {
    const pictures = process.env.LANEHOUSE_UPDATE_SCREENSHOTS;
    if (pictures) await mkdir(pictures, { recursive: true });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 820 });
      if (width === 390 && !await page.getByRole("button", { name: "Settings", exact: true }).isVisible()) {
        await page.getByRole("link", { name: "Projects", exact: true }).first().click();
      }
      for (const theme of ["Light", "Dark"]) {
        const settings = await openSettings(page);
        await settings.getByRole("radio", { name: theme, exact: true }).check();
        await settings.getByRole("heading", { name: "Updates" }).waitFor();
        await settings.getByText(`Lanehouse ${version}`, { exact: true }).waitFor();
        const track = settingsSwitch(page).locator("i");
        await track.waitFor({ state: "visible" });
        expect((await track.boundingBox())?.width).toBeGreaterThanOrEqual(30);
        if (pictures) await page.screenshot({ path: join(pictures, `settings-${width}-${theme.toLowerCase()}.png`), animations: "disabled" });
        await settings.getByRole("button", { name: "Close Settings" }).click();
        await settings.waitFor({ state: "hidden" });
        const notice = releaseNotice(page);
        await notice.locator("svg.release-icon").waitFor({ state: "visible" });
        expect(await notice.locator(".lucide-triangle-alert").count()).toBe(0);
        expect(await notice.getByRole("link", { name: "What’s new" }).evaluate((link) => getComputedStyle(link).textDecorationLine)).toContain("underline");
        if (pictures) await page.screenshot({ path: join(pictures, `notice-${width}-${theme.toLowerCase()}.png`), animations: "disabled" });
      }
    }
  }, releases);
}, 45_000);

test("the empty view opens New chat, and Settings shows the current appearance", async () => {
  await withPage(async (page, _fake, folder) => {
    const settings = await openSettings(page);
    await settings.getByRole("radio", { name: "System", checked: true }).waitFor();
    await settings.getByRole("radio", { name: "Graphite", checked: true }).waitFor();
    await settings.getByText(`Lanehouse ${version}`, { exact: true }).waitFor();
    await settings.getByRole("button", { name: "Close Settings" }).click();

    const empty = page.locator(".home-empty");
    await empty.getByText("Work with one agent, or let a lead run several for you.", { exact: true }).waitFor();
    await empty.getByRole("button", { name: "Start a new chat", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.waitFor();
    const local = dialog.getByRole("radio", { name: "In this folder" });
    if (await local.count() && !await local.isChecked()) await local.check();
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");
  });
}, 60_000);

test("Pending sits on the bubble's edge, the composer keeps its box, and a finished reply is announced", async () => {
  await withPage(async (page, fake, folder) => {
    await page.locator(".home-empty").getByRole("button", { name: "Start a new chat", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.waitFor();
    const local = dialog.getByRole("radio", { name: "In this folder" });
    if (await local.count() && !await local.isChecked()) await local.check();
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");

    // The chips are shown on an empty chat; typing and the first message hide them without moving the composer.
    await page.getByRole("button", { name: "Explain this project", exact: true }).waitFor();
    const withChips = await composerBox(page);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("First prompt");
    await page.getByRole("button", { name: "Explain this project", exact: true }).waitFor({ state: "hidden" });
    expect(await composerBox(page)).toEqual(withChips);

    await composer.press("Enter");
    // While the prompt is pending its label ends on the bubble's right edge.
    const pending = page.locator(".message-pending");
    await pending.waitFor();
    // The footer is inset by its own margin (--chats-space-4, 4 px), as the timestamp always was: Pending ends exactly
    // there. With the hidden timestamp after it, Pending would end about 110 px short.
    const edges = await page.locator(".user-message").last().evaluate((message) => ({
      bubble: message.querySelector(".conversation-prompt")!.getBoundingClientRect().right,
      pending: message.querySelector(".message-pending")!.getBoundingClientRect().right,
      inset: parseFloat(getComputedStyle(message.querySelector(".user-meta")!).marginInlineEnd),
    }));
    expect(edges.inset).toBe(4);
    expect(Math.abs(edges.bubble - edges.inset - edges.pending)).toBeLessThanOrEqual(1);
    expect(await composerBox(page)).toEqual(withChips);

    // Nothing is said while the reply streams; "Claude replied" when the turn completes.
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    query.final("reply-one", { type: "text", text: "Done with the first prompt." });
    await visible(page, "Done with the first prompt.");
    expect(await announcement(page)).toBe("");
    query.result();
    await page.waitForFunction(() => document.querySelector(".question-announcement")?.textContent?.trim() === "Claude replied");

    // A reload shows the same completed turn: nothing is announced.
    await page.reload();
    await visible(page, "Done with the first prompt.");
    // Not a fixed pause: watch the region for 1.5 s (well past the server's 100 ms view tick) and fail if it speaks.
    const spoke = await page.waitForFunction(() => !!document.querySelector(".question-announcement")?.textContent?.trim(),
      undefined, { timeout: 1_500 }).then(() => true, () => false);
    expect(spoke).toBe(false);
    expect(await announcement(page)).toBe("");
  });
}, 60_000);
