import { strict as assert } from "node:assert";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_SESSION_PATH } from "@lanehouse/contracts";
import type { Browser, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts, reserveWebBuild } from "../../server/test/ports.ts";
import { assertCleanAddress, assertRecovery, createSession, openSettings, pairingLink, rendered, visible, waitForLive } from "./browser-fixture.ts";
import { buildWeb } from "../build.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

type Target = Parameters<FakeHolder["input"]>[0];

class EchoHolder extends FakeHolder {
  override async input(target: Target, bytes: Uint8Array) {
    await super.input(target, bytes);
    // Echo ordinary browser keystrokes without starting an actual shell.
    if (bytes.length === 1) this.output(target.terminalId, bytes);
  }
}

async function waitFor(check: () => boolean, description: string) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(20);
  }
}

async function scrollbarColor(page: Page) {
  const thumb = page.locator(".xterm .scrollbar.vertical > .slider");
  await thumb.waitFor({ state: "visible", timeout: 7000 });
  const color = await thumb.evaluate((slider) => getComputedStyle(slider).backgroundColor);
  assert.notEqual(color, "rgba(0, 0, 0, 0)", "The terminal scrollbar thumb is transparent");
  return color;
}

async function verifyPairing(page: Page, link: string) {
  const assets = new Set<string>();
  const finished = new Set<string>();
  let finishAtRedemption: string[] | undefined;
  let assetAfterRedemption = false;
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/assets/")) {
      assets.add(path.split("/").at(-1)!);
      if (finishAtRedemption) assetAfterRedemption = true;
    }
    // The first session POST on this fresh page redeems the pairing grant.
    if (path === BROWSER_SESSION_PATH && request.method() === "POST") finishAtRedemption ??= [...finished];
  });
  page.on("requestfinished", (request) => {
    if (request.url().includes("/assets/")) {
      finished.add(new URL(request.url()).pathname.split("/").at(-1)!);
    }
  });

  let stylesheetRequested!: () => void;
  let releaseStylesheet!: () => void;
  const waitingForStyles = new Promise<void>((resolve) => { stylesheetRequested = resolve; });
  const stylesheetGate = new Promise<void>((resolve) => { releaseStylesheet = resolve; });
  await page.route("**/assets/*.css", async (route) => {
    stylesheetRequested();
    await stylesheetGate;
    await route.continue();
  });
  const loading = page.goto(link);
  try {
    await Promise.race([waitingForStyles, loading.then(() => { throw new Error("No stylesheet was requested"); })]);
    await Bun.sleep(150);
    assert.equal(finishAtRedemption, undefined, "Pairing began with a pending stylesheet");
  } finally {
    releaseStylesheet();
  }
  await loading;
  await waitForLive(page);
  return () => {
    assert([...assets].some((name) => name.endsWith(".js")));
    assert([...assets].some((name) => name.endsWith(".css")));
    assert.deepEqual(finishAtRedemption?.sort(), [...assets].sort());
    assert.equal(assetAfterRedemption, false, "An asset was requested after redemption");
    console.log(`PASS: ${assets.size} built assets loaded before redemption, including a delayed stylesheet`);
  };
}

async function exercise(browser: Browser, holder: EchoHolder, dir: string) {
  const first = await browser.newPage({ colorScheme: "light" });
  await first.addInitScript(() => {
    const themeObservers = new WeakSet<MutationObserver>();
    const { observe, disconnect } = MutationObserver.prototype;
    const changeThemeObserverCount = (by: number) => {
      const data = document.documentElement.dataset;
      data.themeObservers = String(Number(data.themeObservers ?? 0) + by);
    };
    MutationObserver.prototype.observe = function (target, options) {
      observe.call(this, target, options);
      if (options?.attributeFilter?.includes("data-chats-theme") && !themeObservers.has(this)) {
        themeObservers.add(this);
        changeThemeObserverCount(1);
      }
    };
    MutationObserver.prototype.disconnect = function () {
      disconnect.call(this);
      if (themeObservers.delete(this)) changeThemeObserverCount(-1);
    };
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.violatedDirective !== "style-src-elem") return;
      const data = document.documentElement.dataset;
      data.blockedStyles = String(Number(data.blockedStyles ?? 0) + 1);
    });
  });
  const verifyAssets = await verifyPairing(first, await pairingLink(dir));
  await assertCleanAddress(first);
  await createSession(first, dir, "Smoke session");
  await visible(first, "You have control");
  await assertCleanAddress(first);
  await first.getByRole("heading", { name: "Smoke session" }).focus();
  await first.getByRole("button", { name: "Open terminal", exact: true }).click();
  assert.equal(await first.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Terminal input");
  await first.keyboard.type("a4-smoke");
  await rendered(first, "a4-smoke");
  assert.equal(await first.locator(".xterm-rows").evaluate((row) => getComputedStyle(row).whiteSpace), "pre",
    "The terminal's renderer styles were not applied");
  assert.equal(await first.locator(".xterm style").count(), 1, "Only the renderer's own viewport style should remain");
  const blockedStyles = await first.evaluate(() => Number(document.documentElement.dataset.blockedStyles ?? 0));
  assert(blockedStyles <= 2, `Unexpected renderer stylesheet policy violations: ${blockedStyles}`);
  console.log(`PASS: CSSOM renderer styles applied with only the native viewport style blocked (${blockedStyles} reports)`);
  const terminal = [...holder.terms.values()][0]!;
  assert.equal(Buffer.concat(holder.inputs).toString("utf8"), "a4-smoke");
  verifyAssets();

  const terminalRows = first.locator(".xterm-rows");
  assert.equal(await terminalRows.evaluate((row) => getComputedStyle(row).color), "rgb(24, 25, 31)");
  const darkSettings = await openSettings(first);
  await darkSettings.getByRole("radio", { name: "Dark", exact: true }).check();
  await darkSettings.getByRole("button", { name: "Close Settings" }).click();
  assert.equal(await terminalRows.evaluate((row) => getComputedStyle(row).color), "rgb(242, 240, 235)");
  const lightSettings = await openSettings(first);
  await lightSettings.getByRole("radio", { name: "Light", exact: true }).check();
  await lightSettings.getByRole("button", { name: "Close Settings" }).click();
  assert.equal(await terminalRows.evaluate((row) => getComputedStyle(row).color), "rgb(24, 25, 31)");
  assert.equal(await first.locator("html").getAttribute("data-theme-observers"), "1");

  await first.getByRole("button", { name: "Command palette" }).click();
  const search = first.getByLabel("Search commands");
  await search.fill("Smoke");
  await search.press("Space");
  assert.equal(await search.inputValue(), "Smoke ");
  assert.equal(await first.getByRole("complementary", { name: "Peek" }).count(), 0);
  await search.press("Escape");

  // Confirm the query actually generates a reply when live, then verify replay suppresses it.
  const beforeQuery = holder.inputs.length;
  holder.output(terminal.terminalId, new TextEncoder().encode("\u001b[6n"));
  await waitFor(() => holder.inputs.length > beforeQuery, "the live terminal reply");
  assert(Buffer.from(holder.inputs.at(-1)!).toString("utf8").endsWith("R"));
  const beforeReplay = holder.inputs.length;
  const hash = new URL(first.url()).hash;
  assert.match(hash, /^#\/chat\/[\da-f-]+$/);
  await first.getByRole("link", { name: "Lanehouse", exact: true }).click();
  await first.locator(".terminal-view").waitFor({ state: "detached" });
  assert.equal(await first.locator("html").getAttribute("data-theme-observers"), "0", "The departed terminal still observes Chats theme");
  console.log("PASS: room button focused the terminal, Chats theme followed and disconnected, and Space typed in the palette");
  const reloaded = new URL(await pairingLink(dir));
  reloaded.hash = `#/terminal/${terminal.terminalId}`;
  await first.goto(reloaded.href);
  await visible(first, "You have control");
  await assertCleanAddress(first);
  assert.equal(new URL(first.url()).hash, reloaded.hash);
  await rendered(first, "a4-smoke");
  assert.equal(holder.inputs.length, beforeReplay, "Replay sent a terminal reply");
  console.log("PASS: created a session and shell, typed 8 bytes, and reloaded the deep view with a fresh CLI link");
  console.log("PASS: replay rendered prior output and suppressed a verified terminal query reply");

  const second = await browser.newPage({ viewport: { width: 375, height: 667 }, colorScheme: "dark", isMobile: true });
  const duplicate = await browser.newPage();
  await duplicate.goto(first.url());
  await assertRecovery(duplicate);
  assert.equal(new URL(duplicate.url()).hash, reloaded.hash);
  await duplicate.close();
  const sidebarLink = await first.getByRole("link", { name: "Smoke session" }).evaluate((link: HTMLAnchorElement) => link.href);
  await second.goto(sidebarLink);
  await assertRecovery(second);

  const other = new URL(await pairingLink(dir));
  other.hash = hash;
  await second.goto(other.href);
  await visible(second, "Read-only · Another viewer has control");
  await rendered(second, "a4-smoke");
  assert.equal(await second.evaluate(() => document.documentElement.scrollWidth <= 375), true);
  assert.equal(await second.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgb(27, 29, 36)");
  await second.keyboard.type("blocked");
  assert.equal(holder.inputs.length, beforeReplay, "A viewer without the lease sent input");
  await second.reload();
  await waitForLive(second);
  await second.getByRole("link", { name: "Projects", exact: true }).click();
  await (await openSettings(second)).getByRole("button", { name: "Sign out", exact: true }).click();
  await visible(second, "Signed out");
  await second.reload();
  await assertRecovery(second);
  await visible(first, "You have control");
  await first.keyboard.type("q");
  await rendered(first, "a4-smokeq");
  assert.equal(Buffer.from(holder.inputs.at(-1)!).toString("utf8"), "q");
  console.log("PASS: clean address and links, with recovery after reload, duplication and opening a sidebar link in a new tab");

  other.href = await pairingLink(dir);
  other.hash = hash;
  await second.goto(other.href);
  await visible(second, "Read-only · Another viewer has control");
  holder.output(terminal.terminalId, new TextEncoder().encode("\r\nscrollback".repeat(220) + "\r\nready>"));
  await rendered(first, "ready>");
  await rendered(second, "ready>");
  assert.notEqual(await scrollbarColor(first), await scrollbarColor(second), "The thumb should follow the theme");
  console.log("PASS: the terminal scrollbar thumb is visible in light and dark");
  const desktopColumns = terminal.grid.cols;
  await first.close();
  await visible(second, "You have control");
  await second.keyboard.type("z");
  await rendered(second, "ready>z");
  assert.equal(Buffer.from(holder.inputs.at(-1)!).toString("utf8"), "z");
  await waitFor(() => terminal.grid.cols < desktopColumns, "a narrower terminal grid");
  const input = second.getByRole("textbox", { name: "Terminal input" });
  assert.equal(await input.evaluate((element) => element === document.activeElement), true);
  const hint = "Press Shift+Escape to leave the terminal.";
  await visible(second, hint);
  const description = await input.getAttribute("aria-describedby");
  assert(description, "The terminal input should announce its keyboard shortcut");
  assert.equal(await second.locator(`[id="${description}"]`).textContent(), hint);
  await second.keyboard.press("Tab");
  await waitFor(() => Buffer.from(holder.inputs.at(-1)!).toString("utf8") === "\t", "Tab reaching the shell");
  assert.equal(await input.evaluate((element) => element === document.activeElement), true);
  const beforeExitShortcut = holder.inputs.length;
  await second.keyboard.press("Shift+Escape");
  await second.locator("h2:focus").getByText("Smoke session", { exact: true }).waitFor({ timeout: 1000 });
  await second.keyboard.press("Shift+Tab");
  assert.ok(await second.locator("a:focus").count(), "The project breadcrumb is reachable from the room heading");
  assert.equal(holder.inputs.length, beforeExitShortcut, "The exit shortcut sent input to the shell");
  await second.getByRole("button", { name: "Stop terminal" }).click();
  await visible(second, "The shell has ended.");
  console.log("PASS: Tab reached the shell, and the announced keyboard shortcut moved focus to the workspace controls");
  console.log("PASS: second viewer was read-only, received control, fit to 375 px, typed, and stopped the terminal");

  await second.reload();
  await waitForLive(second);
  await visible(second, "The shell has ended.");
  await assertCleanAddress(second);
}

async function exercisePairingRejections(browser: Browser, stateDir: string) {
  const link = await pairingLink(stateDir);
  const malformed = await browser.newPage();
  let redeemedMalformedPath = false;
  malformed.on("request", (request) => {
    if (new URL(request.url()).pathname === BROWSER_SESSION_PATH) redeemedMalformedPath = true;
  });
  await malformed.addInitScript(() => {
    // Change the location after asset loading so the browser's own path validation is tested.
    window.addEventListener("load", () => history.replaceState(null, "", "/pair/too-short/"), { once: true });
  });
  await malformed.goto(link);
  assert.equal(new URL(malformed.url()).pathname, "/pair/too-short/");
  await visible(malformed, "Open Lanehouse");
  assert.equal(redeemedMalformedPath, false, "The client tried to redeem a malformed pairing path");
  console.log("PASS: the client declined to redeem a malformed pairing path");
  await malformed.close();

  const missingStyles = await browser.newPage();
  let redeemedWithoutStyles = false;
  let blockedStylesheet = false;
  missingStyles.on("request", (request) => {
    if (new URL(request.url()).pathname === BROWSER_SESSION_PATH) redeemedWithoutStyles = true;
  });
  await missingStyles.route("**/assets/*.css", (route) => {
    blockedStylesheet = true;
    return route.abort();
  });
  await missingStyles.goto(link);
  await visible(missingStyles, "Open Lanehouse");
  assert.equal(blockedStylesheet, true, "The smoke did not intercept the stylesheet");
  assert.equal(redeemedWithoutStyles, false, "The client tried to redeem a link with a failed stylesheet");
  await missingStyles.close();

  const healthy = await browser.newPage();
  await healthy.goto(link);
  await waitForLive(healthy);
  console.log("PASS: malformed paths and failed stylesheets leave the pairing link unspent");
  const reuse = await browser.newPage();
  await reuse.goto(link);
  await visible(reuse, "This link was already used. Each link works only once.");
  assert.equal(new URL(reuse.url()).pathname, "/pair/");
  await visible(healthy, "Signed out");
  await reuse.close();
  await healthy.close();
  console.log("PASS: deliberately revisiting the original spent link still signs its session out");
}

async function exerciseReconnectRecovery(browser: Browser, stateDir: string, stop: () => Promise<void>) {
  const page = await browser.newPage();
  await page.clock.install();
  await page.goto(await pairingLink(stateDir));
  await waitForLive(page);
  await stop();
  await visible(page, "Reconnecting");
  await page.clock.fastForward(30_001);
  await page.getByRole("status").filter({
    hasText: "Server unreachable at this address.",
  }).waitFor({ timeout: 2000 });
  console.log("PASS: a stopped server shows that its address is unreachable after 30 seconds");
}

async function exerciseSignedOutHelp(browser: Browser, stateDir: string, origin: string) {
  const context = await browser.newContext();
  try {
    const signedOut = await context.newPage();
    await signedOut.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async (text: string) => { document.documentElement.dataset.copied = text; } },
      });
    });
    const app = new URL("/lanehouse/", origin).href;
    const recovery = new URL("/lanehouse/signed-out", origin).href;
    assert.equal((await signedOut.goto(recovery))?.status(), 401);
    await assertRecovery(signedOut);
    await signedOut.getByRole("button", { name: "Copy", exact: true }).click();
    await visible(signedOut, "Copied");
    assert.equal(await signedOut.locator("html").getAttribute("data-copied"), "lanehouse open");

    const pairing = await context.newPage();
    await pairing.goto(await pairingLink(stateDir));
    await waitForLive(pairing);
    assert.equal(signedOut.url(), recovery);
    await signedOut.getByRole("link", { name: "Reload" }).click();
    await waitForLive(signedOut);
    const reloaded = new URL(signedOut.url());
    assert.equal(reloaded.origin + reloaded.pathname, app);
    console.log("PASS: Copy works under the signed-out policy and Reload signs in after pairing in another tab");
  } finally {
    await context.close();
  }
}

async function exercisePreviewRecovery(browser: Browser) {
  const root = await mkdtemp(join(tmpdir(), "lanehouse-preview-recovery-"));
  const ports = await reserveTestPorts();
  try {
    const stateDir = join(root, "state");
    const launch = await startServer({ stateDir, webRoot: "apps/web/dist", ...ports.range });
    try {
      const page = await browser.newPage();
      try {
        await page.goto(await pairingLink(stateDir));
        await waitForLive(page);
        await (await openSettings(page)).getByRole("button", { name: "Sign out", exact: true }).click();
        await assertRecovery(page, "preview");
        assert.equal(new URL(page.url()).pathname, "/lanehouse/signed-out");

        // A remembered cookie can still load the app shell after its local proof disappears.
        await page.goto(await pairingLink(stateDir));
        await waitForLive(page);
        await page.evaluate(() => localStorage.removeItem("lanehouse.page-proof"));
        assert.equal((await page.reload())?.status(), 200);
        await assertRecovery(page, "preview");
        assert.equal(new URL(page.url()).pathname, "/lanehouse/signed-out");
        assert.equal((await page.reload())?.status(), 401);
        await assertRecovery(page, "preview");
        assert.equal(new URL(page.url()).pathname, "/lanehouse/signed-out");
        console.log("PASS: preview sign-out and proof loss reach the server page, and a refresh stays there");
      } finally { await page.close(); }
    } finally { await launch.stop(); }
  } finally {
    ports.release();
    await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const browser = await launchHeadlessBrowser();
  if (!browser) {
    const allowed = Bun.argv.slice(2).includes("--allow-skip");
    console.error("NOT RUN: browser smoke could not launch an installed headless browser. Set LANEHOUSE_SMOKE_BROWSER to its executable.");
    if (allowed) console.error("Skipping was explicitly allowed by --allow-skip.");
    else process.exitCode = 2;
    return;
  }
  let dir: string | undefined;
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  try {
    const releaseBuild = await reserveWebBuild(process.cwd());
    try { await buildWeb(); } finally { releaseBuild(); }
    ports = await reserveTestPorts();
    dir = await mkdtemp(join(tmpdir(), "lanehouse-a4-"));
    await chmod(dir, 0o700);
    const holder = new EchoHolder();
    launch = await startServer({
      stateDir: dir, webRoot: "apps/web/dist", ...ports.range, holder, preview: false,
    });
    await exerciseSignedOutHelp(browser, dir, launch.url);
    await exercisePreviewRecovery(browser);
    await exercise(browser, holder, dir);
    await exercisePairingRejections(browser, dir);
    const running = launch;
    await exerciseReconnectRecovery(browser, dir, async () => {
      await running.stop();
      launch = undefined;
    });
  } finally {
    try { await browser.close(); }
    finally {
      try { await launch?.stop(); }
      finally {
        ports?.release();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    }
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message.replace(/(\/pair\/)[\w-]{43}/g, "$1[redacted]"));
    process.exitCode = 1;
  });
}
