import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { stopHolder } from "../../server/src/holder-stop.ts";
import { UnixHolder } from "../../server/src/unix-holder.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import type { SpawnSpec } from "../../server/src/holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { buildWeb } from "../build.ts";
import { chooseRowAction, openNewChatDialog, pairingLink, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let webRoot: string;
let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;

// Browser CI runs on Linux. On macOS use the real holder to capture the prompt for review.
class SignInFixtureHolder extends FakeHolder {
  override async spawn(spec: SpawnSpec) {
    const terminal = await super.spawn(spec);
    this.output(terminal.terminalId, Buffer.from(
      "Press Enter to sign in to Claude Code.\r\nRuns: claude auth login\r\nCtrl+D skips this and opens the shell.\r\n",
    ));
    return terminal;
  }
}

beforeAll(async () => {
  webRoot = await mkdtemp("/tmp/lh-sign-in-web-");
  await buildWeb(false, webRoot);
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 90_000);

afterAll(async () => {
  await browser?.close();
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

async function withPage(width: number, run: (world: { page: Page; fake: FakeClaude; clock: FakeClock; folder: string }) => Promise<void>) {
  const root = await mkdtemp("/tmp/lh-sign-in-page-");
  const ports = await reserveTestPorts();
  const folder = join(root, "Studio");
  const shell = join(root, "fixture-shell");
  const claude = join(root, "claude");
  const realHolder = process.platform === "darwin" ? new UnixHolder(root, { PATH: "/bin", HOME: root }) : undefined;
  const holder = realHolder ?? new SignInFixtureHolder();
  const fake = new FakeClaude();
  fake.signIn = { state: "signed_out", label: "Signed out" };
  const clock = new FakeClock();
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  let page: Page | undefined;
  try {
    await mkdir(folder);
    await writeFile(shell, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeFile(claude, '#!/bin/sh\nprintf "Unexpected sign-in\\n"\n', { mode: 0o700 });
    launch = await startServer({ stateDir: root, webRoot, holder, ...ports.range, commands: {
      shell, claude: fake, chatClock: clock, resolveClaudeExecutable: () => ({ executable: claude, path: "/bin" }),
      codexChat: { command: "codex", unavailable: () => "Codex not found", env: () => ({ PATH: "/bin" }) },
    } });
    page = await browser!.newPage({ viewport: { width, height: width === 390 ? 844 : 860 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.goto(await pairingLink(root));
    await waitForLive(page);
    await run({ page, fake, clock, folder });
  } finally {
    try {
      await page?.context().close();
      await launch?.stop();
    } finally {
      realHolder?.close();
      try { if (realHolder) await stopHolder(root); }
      finally {
        ports.release();
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}

async function createChat(page: Page, folder: string, name: string) {
  const dialog = await openNewChatDialog(page);
  await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.getByRole("heading", { name, exact: true }).waitFor();
}

async function pictures(page: Page, name: string) {
  const path = process.env.LANEHOUSE_SIGN_IN_SHOTS;
  if (!path) return;
  const directory = resolve(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(directory, `${name}-${page.viewportSize()!.width}-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

test.each([1280, 390])("sign-in opens a terminal in the chat at %i px and keeps the draft", async (width) => {
  await withPage(width, async ({ page, fake, clock, folder }) => {
    if (width === 390) await page.getByRole("link", { name: "Projects", exact: true }).click();
    await createChat(page, folder, "Design notes");
    const banner = page.locator(".sign-in-banner");
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("A draft to come back to");
    const signIn = banner.getByRole("button", { name: "Sign in", exact: true });
    await signIn.waitFor();
    await pictures(page, "banner");
    await signIn.click();
    const terminal = page.locator(".room-terminal");
    const screen = terminal.locator(".xterm-rows");
    await screen.getByText("Press Enter to sign in to Claude Code.", { exact: true }).waitFor();
    await screen.getByText("Runs: claude auth login", { exact: true }).waitFor();
    await screen.getByText("Ctrl+D skips this and opens the shell.", { exact: true }).waitFor();
    expect(await screen.getByText("Unexpected sign-in", { exact: true }).count()).toBe(0);
    await pictures(page, "terminal");
    await signIn.click();
    expect(await screen.getByText("Runs: claude auth login", { exact: true }).count()).toBe(1);
    await banner.getByText("claude auth login", { exact: true }).waitFor();
    fake.signIn = { state: "signed_in", label: "Signed in" };
    clock.advance(10_000);
    await banner.waitFor({ state: "hidden" });
    expect(await draft.inputValue()).toBe("A draft to come back to");
    expect(fake.queries).toHaveLength(0);

    if (width === 390) await page.getByRole("link", { name: "Projects", exact: true }).click();
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    const install = page.getByRole("menuitem", { name: "Install Codex", exact: true });
    await install.waitFor();
    expect(await install.getAttribute("href")).toBe("https://learn.chatgpt.com/docs/codex/cli");
    expect(await page.getByRole("menuitem", { name: /Codex.*not found/iu }).getAttribute("aria-disabled")).toBe("true");
    await pictures(page, "menu");
  });
}, 90_000);

test("signing in from the beside pane opens only that chat's shell", async () => {
  await withPage(1480, async ({ page, folder }) => {
    await createChat(page, folder, "Beside room");
    await createChat(page, folder, "Main room");
    await chooseRowAction(page, "Beside room", "Open beside");
    const header = page.locator(".room-header[data-chat-pane]").filter({
      has: page.getByRole("heading", { name: "Beside room", exact: true }),
    });
    const pane = await header.getAttribute("data-chat-pane");
    expect(pane).toMatch(/^[01]$/u);
    const room = page.locator(`.room-content[data-chat-pane="${pane}"]`);
    await room.getByRole("button", { name: "Sign in", exact: true }).click();
    await room.locator(".room-terminal .xterm-rows").getByText("Runs: claude auth login", { exact: true }).waitFor();
    expect(await page.locator(`.room-content:not([data-chat-pane="${pane}"]) .room-terminal`).count()).toBe(0);
  });
}, 45_000);
