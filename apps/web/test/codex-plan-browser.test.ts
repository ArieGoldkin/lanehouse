import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { fakeRecords } from "../../server/test/fake-app-server-log.ts";
import { FakeClaude } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { buildWeb } from "../build.ts";
import { openNewChatDialog, pairingLink, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

const desktop = { width: 1280, height: 880 };
const phone = { width: 390, height: 844 };
const trigger = (page: Page) => page.getByRole("button", { name: /^Model and mode:/u });
const menu = (page: Page) => page.getByRole("menu", { name: "Model and mode" });

async function capture(page: Page, name: "menu" | "card") {
  const folder = process.env.LANEHOUSE_PLAN_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(folder, `codex-${name}-${page.viewportSize()!.width}-${colorScheme}.png`),
      animations: "disabled" });
  }
}

test.each(["legacy", "native", "unknown model", "oversized"])("Codex explains Plan and reviews it when available (%s)", async (scenario) => {
  const nativePlan = scenario !== "legacy";
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-codex-plan-"));
  const ports = await reserveTestPorts();
  const project = join(dir, "Garden"), webRoot = join(dir, "web"), state = join(dir, "fake-state.json");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await mkdir(project);
    const config = join(dir, "config.json"), models = join(dir, "models.json");
    if (scenario === "unknown model") {
      await writeFile(config, JSON.stringify({ model: "" }));
      await writeFile(models, JSON.stringify([{ id: "gpt-a", displayName: "GPT A" }]));
    }
    await buildWeb(false, webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: new FakeClaude(),
      codexChat: { command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "../../server/test/fake-app-server.ts")],
        unavailable: () => undefined, nativePlan: () => nativePlan, modeList: () => nativePlan,
        env: () => ({ FAKE_STATE: state, FAKE_CONFIG: config, FAKE_MODELS: models }) },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: desktop, colorScheme: "light" });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.getByLabel("Folder", { exact: true }).fill(project);
    await dialog.getByLabel("Name", { exact: true }).fill("Herb garden");
    await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
    await dialog.getByLabel("Mode", { exact: true }).selectOption("plan");
    const hint = nativePlan ? "Proposes a plan for your approval. Asks before changing files or going online."
      : "For planning. Can read, and asks before it changes a file or goes online.";
    expect(await dialog.locator("#new-chat-mode-note").textContent()).toBe(hint);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    const card = page.locator(".approval-card");
    if (scenario === "oversized") {
      await editor.fill("Plan a garden oversized");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await card.waitFor();
      expect(await card.getByRole("heading").first().textContent()).toBe("Proposed plan");
      expect(await card.textContent()).not.toContain("ExitPlanMode");
      expect(await card.textContent()).toContain("This plan is too long to approve here. Read it above and reply with a message.");
      expect(await card.getByRole("button").allTextContents()).toEqual(["Keep planning"]);
      await card.getByRole("button", { name: "Keep planning" }).click();
      await card.getByRole("heading", { name: "A small garden" }).waitFor();
      await editor.fill("Plan a garden invisible");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await card.getByText("[U+200B]", { exact: false }).first().waitFor();
      expect(await card.textContent()).toContain("[U+200B]``Goodbye ${name}``[U+200B]");
      await card.getByRole("button", { name: "Approve", exact: true }).click();
      await page.getByText("Reply to Implement the plan.", { exact: false }).waitFor();
      return;
    }
    if (scenario === "unknown model") {
      await editor.fill("Keep this draft");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("Codex did not report a model for Plan.", { exact: false }).first().waitFor();
      expect(await editor.inputValue()).toBe("Keep this draft");
      expect(fakeRecords(state, "start")).toHaveLength(0);
      return;
    }
    for (const viewport of nativePlan ? [desktop, phone] : [desktop]) {
      await page.setViewportSize(viewport);
      await trigger(page).click();
      const plan = menu(page).getByRole("menuitemradio", { name: "Plan", exact: true, checked: true });
      await plan.getByText(hint, { exact: true }).waitFor();
      await menu(page).getByRole("menuitemradio", { name: "GPT A", exact: true }).waitFor();
      if (nativePlan) {
        const extra = menu(page).getByRole("menuitem", { name: "Explore", exact: true, disabled: true });
        await extra.waitFor();
        expect(await menu(page).getByRole("menuitem", { disabled: true }).count()).toBe(1);
        expect(await extra.textContent()).toContain("Unavailable in Lanehouse");
        await capture(page, "menu");
      }
      await page.keyboard.press("Escape");
      await menu(page).waitFor({ state: "hidden" });
    }
    expect(fakeRecords(state, "modes")).toHaveLength(nativePlan ? 1 : 0);
    if (!nativePlan) return;

    await editor.fill("Plan a garden");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const proposed = card.getByRole("heading", { name: "A small garden" });
    await proposed.waitFor();
    await card.getByText("Sending a message dismisses this plan.", { exact: true }).waitFor();
    await page.reload();
    await waitForLive(page);
    await proposed.waitFor();
    for (const viewport of [phone, desktop]) {
      await page.setViewportSize(viewport);
      await card.getByRole("button", { name: "Approve", exact: true, disabled: false }).waitFor();
      expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await capture(page, "card");
    }
    await card.getByLabel("Feedback for Keep planning (optional)").fill("Include mint.");
    await card.getByRole("button", { name: "Keep planning" }).click();
    await page.locator(".conversation-prompt").filter({ hasText: "Include mint." }).waitFor();
    await proposed.waitFor();
    await trigger(page).click();
    await menu(page).getByRole("menuitemradio", { name: "Accept edits", exact: true }).click();
    await menu(page).getByRole("menuitemradio", { name: "Accept edits", checked: true }).waitFor();
    await page.keyboard.press("Escape");
    await card.getByRole("button", { name: "Approve", exact: true }).click();
    await card.waitFor({ state: "hidden" });
    await page.getByText("Reply to Implement the plan.", { exact: false }).waitFor();
    expect(fakeRecords(state, "collaboration")).toMatchObject([
      { text: "Plan a garden", collaborationMode: { mode: "plan" } },
      { text: "Keep planning.\n\nInclude mint.", collaborationMode: { mode: "plan" } },
      { text: "Implement the plan.", collaborationMode: { mode: "default" } },
    ]);
    expect(fakeRecords(state, "start")[2]).toMatchObject({ sandboxPolicy: { type: "workspaceWrite" } });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);
