import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { fakeRecords } from "../../server/test/fake-app-server-log.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { buildWeb } from "../build.ts";
import { openNewChatDialog, pairingLink, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

test.each([false, true])("a signed-out Codex chat keeps its draft on reload (check during send: %s)", async (early) => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-codex-signin-page-"));
  const ports = await reserveTestPorts();
  const project = join(dir, "project"), webRoot = join(dir, "web"), state = join(dir, "fake-state.json");
  const account = (value: object | null, atThreadStart = false) => writeFile(`${state}.account`, JSON.stringify({
    result: { account: value, requiresOpenaiAuth: true }, atThreadStart,
  }));
  const clock = new FakeClock();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await mkdir(project);
    await account(null, early);
    await buildWeb(false, webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: new FakeClaude(), chatClock: clock,
      codexChat: { command: process.execPath, args: ["--no-env-file",
        fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
        unavailable: () => undefined, env: () => ({ FAKE_STATE: state }) },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(5_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.getByLabel("Folder", { exact: true }).fill(project);
    await dialog.getByLabel("Name", { exact: true }).fill("Sign-in check");
    await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    const banner = page.locator(".sign-in-banner");
    if (!early) await banner.getByText("codex login", { exact: true }).waitFor();
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("My unsent draft");
    await page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled")).waitFor();
    await editor.press("Enter");
    await page.getByText("Sign in to send a message. Your draft was kept.", { exact: true }).waitFor();
    await banner.getByText("codex login", { exact: true }).waitFor();
    expect(await banner.textContent()).toContain("Codex is signed out or its login was refused.");
    expect(await page.locator(".room-status").getByText("Ready", { exact: true }).count()).toBe(0);
    expect(await editor.inputValue()).toBe("My unsent draft");
    expect(fakeRecords(state, "start")).toHaveLength(0);
    if (early) await account(null);
    await page.reload();
    await waitForLive(page);
    await banner.waitFor();
    expect(await editor.inputValue()).toBe("My unsent draft");
    await account({ type: "apiKey" });
    clock.advance(10_000);
    await banner.waitFor({ state: "hidden" });
    await editor.press("Enter");
    await page.getByText("Reply to My unsent draft", { exact: false }).waitFor();
    expect(fakeRecords(state, "start")).toHaveLength(1);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);
