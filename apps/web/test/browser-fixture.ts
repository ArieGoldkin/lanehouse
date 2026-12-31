import { strict as assert } from "node:assert";
import type { Locator, Page } from "playwright-core";

const conditionTimeout = 20_000;

// The CLI's error for a test's message. A pairing link signs a browser in, and a token is 43 base64url characters.
export function withoutSecrets(text: string) {
  return text.replace(/\bhttps?:\/\/\S+/giu, "[link]").replace(/[\w-]{40,}/gu, "[token]").trim();
}

export async function pairingLink(stateDir: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/bin.ts", "open", "--print", "--state-dir", stateDir], {
    stdout: "pipe", stderr: "pipe",
  });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assert.equal(code, 0, `lanehouse open --print failed: ${withoutSecrets(errors)}`);
  const address = output.split("\n")[0];
  assert(address && address.startsWith("http://127.0.0.1:"), "The CLI did not return a loopback address");
  return address;
}

export async function visible(page: Page, text: string) {
  await page.getByText(text, { exact: true }).and(page.locator(":not([data-connection-announcement])"))
    .waitFor({ timeout: conditionTimeout });
}

export async function waitForLive(page: Page) {
  await page.locator('.chats-view[data-live="true"]').waitFor({ timeout: conditionTimeout });
}

export async function openSettings(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.waitFor();
  return dialog;
}

export async function openNewLaneDialog(page: Page) {
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  await page.getByRole("menuitem", { name: /^New lane in / }).first().click();
  await page.getByRole("dialog", { name: /^New lane in / }).waitFor();
}

export async function rendered(page: Page, text: string) {
  await page.locator(".xterm-rows").getByText(text, { exact: true }).waitFor({ timeout: conditionTimeout });
}

export async function assertCleanAddress(page: Page) {
  assert.equal(new URL(page.url()).pathname, "/lanehouse/");
  const links = await page.locator("a[href]").evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  // Without an agent, Home also links to the install pages.
  const own = links.map((href) => new URL(href)).filter(({ origin }) => origin === new URL(page.url()).origin);
  assert(own.length > 0, "Expected links in the workspace");
  assert(own.every(({ pathname }) => pathname === "/lanehouse/") && !links.some((href) => href.includes("/pair/")),
    "A workspace link kept the pairing code");
}

export async function assertRecovery(page: Page, kind: "everyday" | "preview" = "everyday") {
  await visible(page, "Open Lanehouse");
  await visible(page, "This browser is signed out.");
  const displayedCommand = page.locator("#open-command");
  const copy = page.getByRole("button", { name: "Copy", exact: true });
  if (kind === "preview") {
    await visible(page, "This Lanehouse was started for testing. Ask whoever started it to open it for you, or run its start command with open.");
    assert.equal(await displayedCommand.count(), 0);
    assert.equal(await copy.count(), 0);
    return;
  }
  await displayedCommand.waitFor({ timeout: conditionTimeout });
  assert.equal(await displayedCommand.textContent(), "lanehouse open");
  await copy.waitFor({ timeout: conditionTimeout });
}

export async function createSession(page: Page, projectRoot: string, title: string) {
  await openShellForm(page);
  await page.getByLabel("Project folder").fill(projectRoot);
  await page.getByLabel("Session title").fill(title);
  await page.getByRole("button", { name: "Open shell" }).click();
}

export async function openShellForm(page: Page) {
  await page.getByRole("button", { name: "Command palette" }).click();
  await page.getByRole("combobox", { name: "Search commands" }).fill("New terminal");
  await page.getByRole("option", { name: "New terminal", exact: true }).click();
}

// Open the folder form from +. Callers start chats in the chosen folder by default.
export async function openNewChatDialog(page: Page) {
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Chat in another folder…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New chat" });
  await dialog.waitFor();
  // The dialog scales in; let it land so the controls are stable.
  await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  // Clear a remembered copy choice if the current folder already offers it.
  await dialog.evaluate((element) => {
    const local = element.querySelector<HTMLInputElement>('input[name="new-chat-where"][value="local"]');
    if (local && !local.checked) local.click();
  });
  return dialog;
}

/** The list of projects and chats. */
export const sidebar = (page: Page) => page.getByRole("complementary", { name: "Projects and chats", exact: true });

/** Clicks until it takes effect: a click on a row that moved in the last half second does nothing. */
export async function clickRow(target: Locator, done: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await target.click();
    for (const until = Date.now() + 250; Date.now() < until;) {
      if (await done()) return;
      await target.page().waitForTimeout(20);
    }
  }
  throw new Error("The click on the row never took effect");
}

/** Chooses an action from the ⋯ of a chat's row in the sidebar. */
export async function chooseRowAction(page: Page, title: string, action: string) {
  const menu = page.getByRole("menu").and(page.locator('[data-state="open"]'));
  await clickRow(sidebar(page).getByRole("button", { name: `Actions for ${title}`, exact: true }), () => menu.isVisible());
  await menu.getByRole("menuitem", { name: action, exact: true }).click();
}
