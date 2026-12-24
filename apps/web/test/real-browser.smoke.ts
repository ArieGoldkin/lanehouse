import { expect, test } from "bun:test";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { errors, type Browser, type Page } from "playwright-core";
import { readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { RealLaunch, eventually } from "../../server/test/real-terminal-fixture.ts";
import { assertCleanAddress, assertRecovery, createSession, openSettings, openShellForm, pairingLink, rendered, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

const control = "You have control";
const serviceUnavailable = "Check the server log for the terminal service startup error.";
const desktop = { width: 1280, height: 800 };
const phone = { width: 390, height: 844 };
const launchTimeout = 45_000;

function smoke(name: string, run: (browser: Browser) => Promise<void>) {
  test(name, async () => {
    const browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("Set LANEHOUSE_SMOKE_BROWSER to an installed headless browser executable.");
    try {
      await run(browser);
    } finally {
      await browser.close();
    }
  }, 120_000);
}

async function pair(page: Page, directory: string, hash = "") {
  const address = new URL(await pairingLink(directory));
  address.hash = hash;
  await page.goto(address.href);
  await waitForLive(page);
  await assertCleanAddress(page);
  if (hash) expect(new URL(page.url()).hash).toBe(hash);
}

async function typeLine(page: Page, line: string) {
  await page.getByRole("textbox", { name: "Terminal input" }).focus();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

async function startShell(page: Page, directory: string, title: string) {
  await pair(page, directory);
  await createSession(page, directory, title);
  await visible(page, control);
  const hash = new URL(page.url()).hash;
  expect(hash).toMatch(/^#\/chat\/[\da-f-]+$/);
  return hash;
}

async function columns(launch: RealLaunch, terminalId: string) {
  const inventory = await launch.holderInventory();
  return inventory.terminals.find((item) => item.terminalId === terminalId)?.grid.cols;
}

async function shrinkProjects(page: Page, launch: RealLaunch, terminalId: string) {
  const initial = await eventually(async () => {
    const cols = await columns(launch, terminalId);
    return cols && cols !== 80 ? cols : undefined;
  }, 20_000);
  const grip = page.getByRole("separator", { name: "Resize projects" });
  await grip.focus();
  await page.keyboard.press("End");
  const resized = await eventually(async () => {
    const cols = await columns(launch, terminalId);
    return cols && cols < initial ? cols : undefined;
  }, 20_000);
  await page.keyboard.press("Home");
  return resized;
}

async function screenshot(page: Page, size: "desktop" | "phone", scheme: "light" | "dark") {
  const directory = process.env.LANEHOUSE_SMOKE_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(directory, `terminal-${size}-${scheme}.png`) });
}

async function holderExited(pid: number) {
  await eventually(() => {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
      throw error;
    }
  });
}

smoke("Chats keeps two real shells across switch, resize and reload", async (browser) => {
  const first = await browser.newPage({ viewport: desktop, colorScheme: "light" });
  const launch = await RealLaunch.create({ launchTimeout });
  let holderPid: number | undefined;
  try {
    await launch.start();
    holderPid = readHolderLaunch(launch.directory).pid;
    const garden = join(launch.directory, "garden");
    const studio = join(launch.directory, "studio");
    await mkdir(garden);
    await mkdir(studio);

    await pair(first, launch.directory);
    await createSession(first, garden, "Garden shell");
    await visible(first, control);
    const hash = new URL(first.url()).hash;
    expect(hash).toMatch(/^#\/chat\/[\da-f-]+$/);
    const original = (await launch.holderInventory()).terminals[0]!;
    await typeLine(first, "PS1='Shell> '; printf '\\033[2J\\033[3J\\033[H'");
    await rendered(first, "Shell>");
    await typeLine(first, "kept=sprout; printf '%s %s\\n' 'Lanehouse' 'shell is working'");
    await rendered(first, "Lanehouse shell is working");

    await shrinkProjects(first, launch, original.terminalId);
    await createSession(first, studio, "Studio shell");
    await visible(first, control);
    const studioHash = new URL(first.url()).hash;
    expect(studioHash).not.toBe(hash);
    await typeLine(first, "printf '%s %s\\n' Studio connected");
    await rendered(first, "Studio connected");
    const list = first.getByRole("complementary", { name: "Projects and chats" });
    await list.getByRole("link", { name: "Garden shell" }).click();
    await visible(first, control);
    await rendered(first, "Lanehouse shell is working");
    await typeLine(first, 'printf "%s-%s\\n" "$kept" switch');
    await rendered(first, "sprout-switch");
    await screenshot(first, "desktop", "light");
    const settings = await openSettings(first);
    await settings.getByRole("radio", { name: "Dark", exact: true }).check();
    await settings.getByRole("button", { name: "Close Settings" }).click();
    expect(await first.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
    await screenshot(first, "desktop", "dark");

    await first.reload();
    await visible(first, control);
    expect(new URL(first.url()).hash).toBe(hash);
    await rendered(first, "sprout-switch");
    await typeLine(first, 'printf "%s-%s\\n" "$kept" reload');
    await rendered(first, "sprout-reload");
    const running = (await launch.holderInventory()).terminals.filter((item) => item.lifecycle === "running");
    expect(running).toHaveLength(2);
    expect(running.find((item) => item.terminalId === original.terminalId)?.processIdentity).toBe(original.processIdentity);

    await first.evaluate(() => { location.hash = "#/chat/11111111-1111-4111-8111-111111111111"; });
    await visible(first, "This chat is closed or no longer exists.");
    await first.getByRole("link", { name: "Back to projects" }).click();
    await list.getByRole("link", { name: "Garden shell" }).click();
    await visible(first, control);
  } finally {
    await first.close().finally(() => launch.close());
    if (holderPid) await holderExited(holderPid);
  }
});

smoke("Chats hands shell control from desktop to a read-only phone", async (browser) => {
  const first = await browser.newPage({ viewport: desktop });
  const second = await browser.newPage({ viewport: phone, isMobile: true, colorScheme: "dark" });
  const launch = await RealLaunch.create({ launchTimeout });
  let waiting: Page | undefined;
  let holderPid: number | undefined;
  try {
    await launch.start();
    holderPid = readHolderLaunch(launch.directory).pid;
    const title = "Garden shell";
    const hash = await startShell(first, launch.directory, title);
    const original = (await launch.holderInventory()).terminals[0]!;
    await typeLine(first, "printf '%s %s\\n' Handoff ready");
    await rendered(first, "Handoff ready");
    await first.evaluate(() => localStorage.removeItem("lanehouse.page-proof"));
    await first.reload();
    await visible(first, "Signed out");
    await assertRecovery(first, "preview");
    await pair(first, launch.directory, hash);
    await visible(first, control);
    await typeLine(first, "printf '%s-%s\\n' sprout reload");
    await rendered(first, "sprout-reload");
    const resized = await shrinkProjects(first, launch, original.terminalId);

    let inputFrames = 0;
    second.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && payload.includes('"op":"terminal.input"')) inputFrames++;
    }));
    await pair(second, launch.directory, "#/chats");
    await second.getByRole("heading", { name: "Projects", level: 1 }).waitFor();
    expect(await second.locator(".terminal-view").count()).toBe(0);
    await second.getByRole("complementary", { name: "Projects and chats" }).getByRole("link", { name: title }).click();
    await visible(second, "Read-only · Another viewer has control");
    await rendered(second, "Handoff ready");
    await rendered(second, "sprout-reload");
    await typeLine(second, "echo read-only");
    expect(inputFrames).toBe(0);
    expect(await second.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone.width);

    await first.close();
    await visible(second, control);
    const phoneColumns = await eventually(async () => {
      const cols = await columns(launch, original.terminalId);
      return cols && cols < resized ? cols : undefined;
    }, 20_000);
    await typeLine(second, "printf '%s %s\\n' 'Phone' 'has control'");
    await rendered(second, "Phone has control");
    expect(inputFrames).toBeGreaterThan(0);
    waiting = await browser.newPage({ viewport: desktop });
    await pair(waiting, launch.directory, hash);
    await visible(waiting, "Read-only · Another viewer has control");
    await second.getByRole("button", { name: "Sessions", exact: true }).click();
    const tower = second.getByRole("complementary", { name: "Project sessions" });
    await tower.waitFor();
    await second.locator(".terminal-view").waitFor({ state: "hidden" });
    await second.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await columns(launch, original.terminalId)).toBe(phoneColumns);
    await tower.getByRole("button", { name: "Close sessions" }).click();
    await visible(second, control);
    await visible(waiting, "Read-only · Another viewer has control");
    await rendered(second, "Phone has control");
    await screenshot(second, "phone", "dark");
    await second.emulateMedia({ colorScheme: "light" });
    await screenshot(second, "phone", "light");

    await second.setViewportSize(desktop);
    await openShellForm(second);
    await second.getByRole("heading", { name: "New shell chat" }).waitFor();
    await second.locator(".terminal-view").waitFor({ state: "hidden" });
    await second.getByRole("button", { name: "Cancel" }).click();
    await visible(second, control);
    await visible(waiting, "Read-only · Another viewer has control");

    await second.getByRole("button", { name: "Stop terminal" }).click();
    await visible(second, "The shell has ended.");
    const inventory = await launch.holderInventory();
    expect(inventory.terminals.find((item) => item.terminalId === original.terminalId)?.lifecycle).toBe("exited");
  } finally {
    await Promise.allSettled([first.close(), second.close(), waiting?.close()]);
    await launch.close();
    if (holderPid) await holderExited(holderPid);
  }
});

smoke("desktop and phone Chats make an exited shell easy to replace, including from Peek", async (browser) => {
  const first = await browser.newPage({ viewport: desktop, colorScheme: "light" });
  const second = await browser.newPage({ viewport: phone, isMobile: true });
  const launch = await RealLaunch.create({ launchTimeout });
  const title = "Shell recovery";
  let holderPid: number | undefined;
  try {
    await launch.start();
    holderPid = readHolderLaunch(launch.directory).pid;
    const hash = await startShell(first, launch.directory, title);
    const original = (await launch.holderInventory()).terminals[0]!;

    await first.getByRole("button", { name: "Stop terminal" }).click();
    await visible(first, "The shell has ended.");
    const inventory = await launch.holderInventory();
    expect(inventory.terminals.find((item) => item.terminalId === original.terminalId)?.lifecycle).toBe("exited");
    await first.getByRole("complementary", { name: "Projects and chats" }).getByRole("link", { name: title }).click();

    const desktopAction = await exitedShellAction(first);
    const screenshotPath = process.env.LANEHOUSE_EXIT_SCREENSHOT;
    if (screenshotPath) {
      await first.mouse.move(0, 0);
      await first.screenshot({ path: screenshotPath });
    }
    await desktopAction.click();
    await visible(first, control);
    const replacement = (await launch.holderInventory()).terminals.find(({ lifecycle }) => lifecycle === "running");
    expect(replacement?.terminalId).toBeDefined();
    expect(replacement?.terminalId).not.toBe(original.terminalId);
    await typeLine(first, "printf '%s %s\\n' desktop recovered");
    await rendered(first, "desktop recovered");

    await first.getByRole("button", { name: "Stop terminal" }).click();
    await visible(first, "The shell has ended.");
    await openFromPeek(first, title);
    await exitedShellAction(first);
    await pair(second, launch.directory, "#/chats");
    await openFromPeek(second, title);
    expect(new URL(second.url()).hash).toBe(hash);
    await (await exitedShellAction(second)).click();
    await visible(second, control);
    await typeLine(second, "printf '%s %s\\n' phone recovered");
    await rendered(second, "phone recovered");
    expect(await second.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone.width);
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
    await launch.close();
    if (holderPid) await holderExited(holderPid);
  }
});

async function exitedShellAction(page: Page) {
  await visible(page, "The shell has ended.");
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  expect(await chat.locator(".terminal-view").count()).toBe(0);
  expect(await chat.getByRole("textbox", { name: "Terminal input" }).count()).toBe(0);
  expect(await chat.getByRole("button", { name: /^(Try again|Open terminal)$/ }).count()).toBe(0);
  expect(await chat.getByRole("button", { name: "Open shell", exact: true }).count()).toBe(1);
  return chat.locator(".room-header").getByRole("button", { name: "Open shell", exact: true });
}

async function openFromPeek(page: Page, title: string) {
  await page.getByRole("button", { name: `Peek at ${title}` }).click();
  const peek = page.getByRole("complementary", { name: "Peek" });
  await peek.getByRole("button", { name: "Open", exact: true }).click();
  await peek.waitFor({ state: "hidden" });
}

smoke("an open browser shows recovery after a server kill and reattaches to the same shell", async (browser) => {
  const page = await browser.newPage({ viewport: desktop });
  const launch = await RealLaunch.create({ launchTimeout });
  let holderPid: number | undefined;
  try {
    const first = await launch.start();
    holderPid = readHolderLaunch(launch.directory).pid;
    await page.clock.install();
    const exchange = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/lanehouse/session" && response.status() === 200);
    await startShell(page, launch.directory, "Restart smoke");
    const { token } = await (await exchange).json();
    await assertNoCredentials(page, [first.token, token]);
    await typeLine(page, "retained=retained; printf '%s-%s\\n' before restart");
    await rendered(page, "before-restart");
    const address = page.url();
    const original = (await launch.holderInventory()).terminals[0]!;
    await page.reload();
    await visible(page, control);
    await rendered(page, "before-restart");
    expect(page.url()).toBe(address);

    await launch.stop("SIGKILL");
    await visible(page, "Reconnecting");
    await page.clock.fastForward(30_001);
    await visible(page, "Server unreachable at this address.");

    const refreshed = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/lanehouse/session" && response.status() === 200);
    const next = await launch.start();
    expect(next.url).toBe(first.url);
    expect(readHolderLaunch(launch.directory).pid).toBe(holderPid);
    await page.clock.fastForward(8_001);
    await visible(page, control);
    await rendered(page, "before-restart");
    expect(page.url()).toBe(address);
    const retained = (await launch.holderInventory()).terminals[0]!;
    expect(retained.terminalId).toBe(original.terminalId);
    expect(retained.processIdentity).toBe(original.processIdentity);
    await assertNoCredentials(page, [first.token, next.token, token, (await (await refreshed).json()).token]);
    await typeLine(page, 'printf "%s-%s\\n" "$retained" after');
    await rendered(page, "retained-after");
    await (await openSettings(page)).getByRole("button", { name: "Sign out", exact: true }).click();
    await visible(page, "Signed out");
    expect(await page.evaluate(() => localStorage.getItem("lanehouse.page-proof"))).toBeNull();
    await page.reload();
    await assertRecovery(page, "preview");
  } finally {
    await page.close().finally(() => launch.close());
    if (holderPid) await holderExited(holderPid);
  }
});

async function assertNoCredentials(page: Page, launchCredentials: string[]) {
  const cookie = (await page.context().cookies(page.url())).find(({ name }) => name.startsWith("lanehouse_"));
  expect(cookie?.httpOnly).toBe(true);
  const credentials = [...launchCredentials, cookie!.value];
  const pageProof = await page.evaluate(() => localStorage.getItem("lanehouse.page-proof"));
  expect(pageProof).toMatch(/^[\w-]{43}$/);
  const protocol = await page.context().newCDPSession(page);
  try {
    const { entries } = await protocol.send("Page.getNavigationHistory");
    const urls = [page.url(), ...entries.map(({ url }) => url)];
    expect([...credentials, pageProof!].some((credential) => urls.some((url) => url.includes(credential)))).toBe(false);
  } finally { await protocol.detach(); }
  const browserStorage = await page.evaluate(() => JSON.stringify({
    cookie: document.cookie, local: { ...localStorage }, session: { ...sessionStorage },
    history: history.state,
  }));
  expect(credentials.some((credential) => browserStorage.includes(credential))).toBe(false);
}

smoke("a real holder replacement failure shows the startup message and keeps the session usable", async (browser) => {
  const page = await browser.newPage();
  const launch = await RealLaunch.create({ launchTimeout });
  const record = join(launch.directory, "holder.json");
  const obstruction = join(launch.directory, "blocked-holder.json");
  let holderPid: number | undefined;
  let blocked = false;
  try {
    await launch.start();
    holderPid = readHolderLaunch(launch.directory).pid;
    await pair(page, launch.directory);
    // Replace the record atomically. The original holder only removes the inode it published.
    await writeFile(obstruction, "{}", { mode: 0o600 });
    await rename(obstruction, record);
    blocked = true;
    process.kill(holderPid, "SIGTERM");
    await holderExited(holderPid);

    await createSession(page, launch.directory, "Holder recovery");
    const alert = page.getByRole("alert");
    const retry = page.getByRole("button", { name: "Open shell" });
    // A command can arrive during the reconnect delay, before the launch attempt fails.
    await eventually(async () => {
      await alert.waitFor();
      if ((await alert.textContent())?.includes(serviceUnavailable)) return true;
      await retry.click();
    }, 5000);
    expect(await page.getByText("TERMINAL_SERVICE_UNAVAILABLE", { exact: true }).isVisible()).toBe(false);
    await page.getByText("Technical details", { exact: true }).click();
    await visible(page, "TERMINAL_SERVICE_UNAVAILABLE");

    await rm(record);
    blocked = false;
    await eventually(() => {
      try { return readHolderLaunch(launch.directory).pid; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    });
    holderPid = readHolderLaunch(launch.directory).pid;
    const hasControl = page.getByText(control, { exact: true });
    await eventually(async () => {
      if (await hasControl.isVisible()) return true;
      // A pending open can succeed and remove the retry button while Playwright waits to click.
      try {
        await retry.click({ timeout: 250 });
      } catch (error) {
        if (!(error instanceof errors.TimeoutError)) throw error;
      }
    }, 7000);
    await typeLine(page, "printf '%s-%s\\n' shell recovered");
    await rendered(page, "shell-recovered");
  } finally {
    try {
      await page.close();
    } finally {
      await launch.stop();
      if (blocked) await rm(record, { force: true });
      await launch.close();
      if (holderPid) await holderExited(holderPid);
    }
  }
});
