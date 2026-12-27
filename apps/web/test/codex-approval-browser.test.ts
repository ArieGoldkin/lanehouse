import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeb } from "../build.ts";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { fakeRecords } from "../../server/test/fake-app-server-log.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openNewChatDialog, pairingLink, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

test("the page reviews the folder, extra grants and program input before it sends a decision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-approval-page-"));
  const ports = await reserveTestPorts();
  const project = join(dir, "project");
  const webRoot = join(dir, "web");
  const stateFile = join(dir, "fake-state.json");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await mkdir(project);
    await buildWeb(false, webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: new FakeClaude(),
      codexChat: { command: process.execPath, args: ["--no-env-file",
        fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
        unavailable: () => undefined, env: () => ({ FAKE_STATE: stateFile }) },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);
    await page.addInitScript(() => {
      const titles: string[] = [];
      localStorage.setItem("lanehouse.chats.notifications", "true");
      Object.assign(window, { approvalAlerts: titles });
      Object.defineProperty(document, "hasFocus", { value: () => false });
      Object.defineProperty(window, "Notification", { value: class extends EventTarget {
        static permission = "granted";
        static async requestPermission() { return "granted"; }
        constructor(title: string) { super(); titles.push(title); }
      } });
    });
    const sends: unknown[] = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string") {
        const frame = JSON.parse(payload);
        if (frame.op === "chat.send") sends.push(frame.args.approvals);
      }
    }));
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.getByLabel("Folder", { exact: true }).fill(project);
    await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();

    const script = "printf sample\n# 12345678-1234-4123-8123-123456789abc\n";
    const steps = [
      { request: { kind: "command", environmentId: "local", cwd: "/sample/work",
        command: "/bin/zsh -c '" + script + "'", commandActions: [{ type: "unknown", command: script }],
        reason: "a".repeat(520), futureOption: { flag: true },
        additionalPermissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/sample/out"],
          entries: [{ access: "write", path: { type: "path", path: "/sample/out" } }] } } } },
      { request: { kind: "writeStdin", environmentId: "local", approvalId: "input-1", command: "write_stdin --session-id 68296 'exit\n'" } },
      { request: { kind: "command", environmentId: "remote", approvalId: "remote-1", command: "printf elsewhere" } },
    ];
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("Use ");
    await page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled")).waitFor();
    await page.keyboard.type("/help");
    expect(await page.locator(".command-menu").count()).toBe(0);
    await editor.fill("");
    await page.keyboard.type("/");
    await page.locator(".command-menu").getByRole("status").waitFor();
    expect(await editor.isVisible()).toBe(true);
    expect(await editor.inputValue()).toBe("/");
    await editor.press("Escape");
    await editor.fill("Review fixture " + JSON.stringify(steps));
    await page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled")).waitFor();
    await editor.press("Enter");
    const card = page.locator(".approval-card");
    await card.getByRole("heading", { name: "Approve Shell" }).waitFor();
    expect(sends).toEqual([true]);
    await page.evaluate(() => {
      class Recognition {
        static available = async () => "available";
        processLocally = false;
        onend?: () => void;
        onresult?: (result: { results: { 0: { transcript: string } }[] }) => void;
        start() { this.onresult?.({ results: [{ 0: { transcript: "follow-up draft" } }] }); }
        stop() { this.onend?.(); }
        abort() {}
      }
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Recognition });
    });
    await editor.press("Control+Meta+m");
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "follow-up draft");
    await editor.press("Control+Meta+m");
    expect(await editor.inputValue()).toBe("follow-up draft");
    expect(sends).toEqual([true]);
    expect(await card.getByLabel("Command", { exact: true }).textContent()).toBe("printf sample\n");
    for (const line of ["Working folder", "/sample/work", "Extra permissions", "and everything in it", "/sample/out",
      "Network access", "The reason is longer than shown.", "New request fields", '{"flag":true}']) {
      await card.getByText(line, { exact: true }).waitFor();
    }
    await card.getByRole("button", { name: "Allow once" }).click();
    await card.getByRole("heading", { name: "Approve Program input" }).waitFor();
    expect(await card.getByLabel("Input (quoted)", { exact: true }).textContent()).toBe('"exit\\n"');
    expect(await card.getByLabel("Running program", { exact: true }).textContent()).toBe("printf sample\n");
    await card.getByText("Session ID 68296", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Home", exact: true }).first().click();
    const waiting = page.locator("[data-home] li").filter({ hasText: "Program input needs approval" });
    await waiting.waitFor();
    await page.waitForFunction(() => (window as unknown as { approvalAlerts: string[] }).approvalAlerts.includes("Program input"));
    await waiting.getByRole("button", { name: /^Answer/u }).click();
    await card.getByRole("heading", { name: "Approve Program input" }).waitFor();
    await card.getByRole("button", { name: "Deny" }).click();
    await card.getByText("This request targets an environment that cannot be reviewed here.", { exact: true }).waitFor();
    expect(await card.getByRole("button", { name: "Allow once" }).count()).toBe(0);
    await card.getByRole("button", { name: "Deny" }).click();
    await page.getByText("Review finished", { exact: true }).waitFor();
    expect(fakeRecords<{ result: { decision: string } }>(stateFile, "approval-decision").map(({ result }) => result.decision))
      .toEqual(["accept", "decline", "decline"]);
    async function checkInputRow() {
      const inputRow = page.locator(".conversation-tool").filter({ hasText: "Program input" });
      await inputRow.waitFor({ state: "attached" });
      if (!await inputRow.isVisible()) {
        await page.locator(".conversation-work").filter({ has: inputRow }).locator(".work-summary").click();
      }
      await inputRow.getByText("Denied", { exact: true }).waitFor();
      expect(await inputRow.locator("[data-tool-status]").count()).toBe(0);
      expect(await inputRow.locator("code").textContent()).toBe('"exit\\n"');
    }
    await checkInputRow();
    await page.reload();
    await waitForLive(page);
    await checkInputRow();
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
