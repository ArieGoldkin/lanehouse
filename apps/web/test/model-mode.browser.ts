import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openNewChatDialog, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

const models = [
  { value: "default", resolvedModel: "claude-sonnet-5-5", displayName: "Default", description: "" },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "" },
  { value: "claude-fable-5-2", displayName: "Fable 5.2", description: "", supportsAutoMode: true },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "" },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" },
  { value: "claude-opus-5-2", displayName: "Opus 5.2", description: "" },
  { value: "claude-fable-5-1", displayName: "Fable 5.1", description: "" },
  { value: "claude-sonnet-5-2", displayName: "Sonnet 5.2", description: "" },
  { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "" },
];
const themes = ["light", "dark"] as const;
const widths = [1280, 390] as const;
const height = 880;

let webRoot: string;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-mode-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 240_000);

afterAll(async () => { if (webRoot) await rm(webRoot, { recursive: true, force: true }); });

function backgroundAlpha(menu: Locator) {
  return menu.evaluate((element) => {
    const color = getComputedStyle(element).backgroundColor;
    if (color.startsWith("rgb(")) return 1;
    return color.startsWith("rgba(") ? Number(color.slice(5, -1).split(",").at(-1)) : Number.NaN;
  });
}

function overlaps(menu: Locator, target: string) {
  return menu.evaluate((element, selector) => {
    const behind = document.querySelector(selector)?.getBoundingClientRect();
    const popup = element.getBoundingClientRect();
    return !!behind && popup.left < behind.right && popup.right > behind.left &&
      popup.top < behind.bottom && popup.bottom > behind.top;
  }, target);
}

test("a running Codex chat explains a refused mode change and keeps its selection", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-mode-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const projectRoot = join(dir, "Standalone");
    await mkdir(projectRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: new FakeClaude(), codexChat: { command: process.execPath,
        args: ["--no-env-file", fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
        unavailable: () => undefined, env: () => ({ FAKE_STATE: join(dir, "codex-state.json") }),
      },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.getByLabel("Folder", { exact: true }).fill(projectRoot);
    await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
    await dialog.getByLabel("Mode", { exact: true }).selectOption("auto");
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();

    const picker = page.getByRole("button", { name: /^Model and mode: .* · Auto$/ });
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await picker.waitFor();
    await editor.fill("approve this");
    await page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled")).waitFor();
    await editor.press("Enter");
    await page.getByRole("button", { name: "Allow once", exact: true }).waitFor();
    await picker.click();
    const menu = page.getByRole("menu", { name: "Model and mode" });
    expect(await menu.getByRole("menuitemcheckbox", { name: "Ultracode" }).count()).toBe(0);
    await menu.getByRole("menuitemradio", { name: /^Ask/ }).click();
    const refusal = page.locator(".conversation-composer").getByText("Wait for the chat to finish before changing access.", { exact: true });
    await refusal.waitFor();
    await menu.getByRole("menuitemradio", { name: /^Auto/, checked: true }).waitFor();
    expect(await picker.isVisible()).toBe(true);
    for (const width of widths) {
      await page.setViewportSize({ width, height });
      await menu.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await refusal.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = [...range.getClientRects()];
        return lines.length > 0 && lines.every(({ left, top, right, bottom }) => {
          const painted = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
          return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight && painted === element;
        });
      }), `refusal visible at ${width} px`).toBe(true);
    }
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 35_000);

for (const alternateProfile of [false, true]) {
  test(`a starting chat explains an early send (${alternateProfile ? "alternate profile" : "default profile"})`, async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-early-send-")));
    const ports = await reserveTestPorts();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
    try {
      const projectRoot = join(dir, "Standalone");
      await mkdir(projectRoot);
      server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
        claude: new FakeClaude(), codexChat: { command: process.execPath,
          args: ["--no-env-file", fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
          unavailable: () => undefined, env: () => ({ FAKE_STATE: join(dir, "codex-state.json") }),
        },
      } });
      browser = await launchHeadlessBrowser();
      if (!browser) throw new Error("An installed headless browser is required.");
      const page = await browser.newPage({ viewport: { width: 1280, height } });
      page.setDefaultTimeout(8_000);
      const ready = Promise.withResolvers<() => void>();
      let sends = 0;
      await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
        const upstream = socket.connectToServer();
        socket.onMessage((data) => {
          if (JSON.parse(String(data)).op === "chat.send") sends++;
          upstream.send(data);
        });
        // Hold the real ready view, and keep later views in order until the test releases it.
        const waiting: (string | Buffer)[] = [];
        let holding = true;
        upstream.onMessage((data) => {
          const frame = JSON.parse(String(data));
          if (holding && frame.type === "chat.view" && (frame.state === "ready" || waiting.length)) {
            waiting.push(data);
            ready.resolve(() => {
              holding = false;
              for (const view of waiting) socket.send(view);
            });
          } else socket.send(data);
        });
      });
      await page.goto(await pairingLink(dir));
      await waitForLive(page);
      await openNewChatDialog(page);
      const dialog = page.getByRole("dialog", { name: "New chat" });
      await dialog.getByLabel("Folder", { exact: true }).fill(projectRoot);
      if (alternateProfile) await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
      await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
      const releaseReady = await ready.promise;
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      const send = page.getByRole("button", { name: "Send", exact: true });
      const notice = page.locator(".conversation-composer").getByRole("status")
        .filter({ hasText: "This chat is still starting. Your draft was kept." });
      const text = "approve this";
      await editor.fill(text);
      expect(await notice.isVisible()).toBe(false);
      expect(await send.isDisabled()).toBe(true);
      await send.click({ force: true });
      expect(await notice.isVisible()).toBe(false);
      await editor.press("Enter");
      expect(await editor.inputValue()).toBe(text);
      expect(sends).toBe(0);
      expect(await notice.isVisible()).toBe(true);

      await editor.fill("revised draft");
      expect(await notice.isVisible()).toBe(false);
      await editor.fill(text);
      await editor.press("Enter");
      expect(await notice.isVisible()).toBe(true);
      releaseReady();
      await send.and(page.locator(":enabled")).waitFor();
      expect(await notice.isVisible()).toBe(false);
      expect(await editor.inputValue()).toBe(text);
      expect(sends).toBe(0);
      if (alternateProfile) await send.click();
      else await editor.press("Enter");
      await page.locator(".conversation-thread").getByText(text, { exact: true }).waitFor();
      expect(sends).toBe(1);
    } finally {
      await browser?.close();
      await server?.stop();
      ports.release();
      await rm(dir, { recursive: true, force: true });
    }
  }, 35_000);
}

test("standalone chat shortlists live models, gates Auto and reviews a Claude plan", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-mm-browser-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const projectRoot = join(dir, "Standalone");
    await mkdir(projectRoot);
    const fake = new FakeClaude();
    fake.onProbe = fake.onQuery = (query) => {
      Object.assign(query, { supportedModels: async () => models });
      query.initializationResult = async () => ({
        commands: [], models, agents: [], output_style: "default", available_output_styles: [], account: {},
      });
    };
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: { claude: fake, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height }, colorScheme: "light" });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await visible(page, "Work with one agent, or let a lead run several for you.");
    const preference = `lanehouse.chats.mode.${projectRoot}`;
    await page.evaluate((key) => localStorage.setItem(key, "plan"), preference);
    await openNewChatDialog(page);
    await page.getByLabel("Folder", { exact: true }).fill(projectRoot);
    const shots = process.env.LANEHOUSE_ACCESS_SHOTS;
    const dialog = page.getByRole("dialog", { name: "New chat" });
    const mode = dialog.getByLabel("Mode", { exact: true });
    await dialog.getByText("Separate copies need a Git project with a saved version.", { exact: true }).waitFor();
    expect(await mode.inputValue()).toBe("bypass");
    expect(await mode.locator("option").allTextContents()).toEqual(["Full access", "Ask permissions", "Accept edits", "Plan", "Auto"]);
    expect(await dialog.getByText(/runs in|sandbox/iu).count()).toBe(0);
    if (shots) {
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme });
        for (const width of widths) {
          await page.setViewportSize({ width, height });
          await page.screenshot({ path: join(shots, `new-chat-${width}-${theme}.png`), animations: "disabled" });
        }
      }
      await page.setViewportSize({ width: 1280, height });
      await page.emulateMedia({ colorScheme: "light" });
    }
    await page.getByRole("button", { name: "Start chat", exact: true }).click();

    const picker = page.getByRole("button", { name: /^Model and mode:/ });
    await picker.waitFor();
    expect(await picker.getAttribute("aria-label")).toContain("Full access");
    const menu = page.getByRole("menu", { name: "Model and mode" });
    const keyboardSelect = async (label: string) => {
      const item = menu.getByRole("menuitemradio", { name: label, exact: true });
      for (let i = 0; i < 9 && !await item.evaluate((element) => element === document.activeElement); i++) {
        await page.keyboard.press("ArrowDown");
      }
      expect(await item.evaluate((element) => element === document.activeElement)).toBe(true);
      // Enter picks and the menu stays open on the chosen item; Escape closes it to the trigger.
      await page.keyboard.press("Enter");
      await menu.getByRole("menuitemradio", { name: label, exact: true, checked: true }).and(page.locator(":focus")).waitFor();
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      await picker.and(page.locator(":focus")).waitFor();
    };
    const readyPicker = page.getByRole("button", { name: "Model and mode: Claude Code's setting · Full access" })
      .and(page.locator(":enabled"));
    await readyPicker.waitFor();
    const themeTrigger = page.getByRole("button", { name: "Settings", exact: true });
    const themeMenu = page.getByRole("dialog", { name: "Settings", exact: true });
    const themeAlphas: number[] = [];
    const composerAlphas: number[] = [];
    await page.setViewportSize({ width: 1280, height: 480 });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme });
      await themeTrigger.press("Enter");
      await themeMenu.waitFor();
      expect(await overlaps(themeMenu, ".conversation")).toBe(true);
      themeAlphas.push(await backgroundAlpha(themeMenu));
      await page.keyboard.press("Escape");
      await themeMenu.waitFor({ state: "hidden" });
    }
    await page.setViewportSize({ width: 1280, height });
    await page.emulateMedia({ colorScheme: "light" });
    await readyPicker.press("Enter");
    await menu.getByRole("menuitemradio", { name: "Opus 5.5", exact: true }).waitFor();
    await menu.getByText("Ask permissions", { exact: true }).click();
    await menu.getByRole("menuitemradio", { name: /^Ask permissions/, checked: true }).waitFor();
    await keyboardSelect("Fable 5.2");
    await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Ask permissions" }).waitFor();

    const output = shots ? join(shots, "model-mode")
      : fileURLToPath(new URL("../../../state/screenshots/model-mode/", import.meta.url));
    await mkdir(output, { recursive: true });
    await picker.press("Enter");
    await menu.waitFor();
    expect((await menu.getByRole("menuitemradio").allTextContents()).map((text) => text.trim())).toEqual([
      "Claude Code's setting", "Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 5.5",
      "Ask permissionsCan read. Asks before it changes a file or runs most commands, unless your own rules or hooks allow it.",
      "Accept editsChanges, moves and deletes files in this folder by itself. Asks before most other commands.",
      "PlanWrites a plan and waits for your approval before it edits files. Commands it runs meanwhile can still change something.",
      "AutoWorks mostly without asking you. Claude checks risky steps itself and can block them.",
      "Full accessRuns as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts.",
    ]);
    await menu.getByText("These settings apply to this chat only.", { exact: true }).waitFor();
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of widths) {
        await page.setViewportSize({ width, height });
        await menu.waitFor();
        // The menu scales in; measure it once it has landed.
        await menu.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.getByText("Shift+Enter for a new line", { exact: true }).waitFor({ state: width === 1280 ? "visible" : "hidden" });
        expect((await menu.boundingBox())?.width).toBe(260);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(await overlaps(menu, ".conversation-composer")).toBe(true);
        composerAlphas.push(await backgroundAlpha(menu));
        await page.screenshot({ path: join(output, `picker-${width}-${theme}.png`), animations: "disabled" });
      }
    }
    expect({ themeAlphas, composerAlphas }).toEqual({ themeAlphas: [1, 1], composerAlphas: [1, 1, 1, 1] });
    await keyboardSelect("Auto");
    await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Auto" }).waitFor();
    await picker.press("Enter");
    await keyboardSelect("Haiku 5.5");
    await page.getByRole("button", { name: "Model and mode: Haiku 5.5 · Ask permissions" }).waitFor();
    await picker.press("Enter");
    await menu.waitFor();
    expect(await menu.getByRole("menuitemradio", { name: "Auto", exact: true }).count()).toBe(0);
    await keyboardSelect("Fable 5.2");
    await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Ask permissions" }).and(page.locator(":enabled")).waitFor();
    const previousPreference = await page.evaluate((key) => localStorage.getItem(key), preference);
    expect(previousPreference).not.toBe("plan");
    await picker.press("Enter");
    await keyboardSelect("Plan");
    await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Plan" }).and(page.locator(":enabled")).waitFor();
    expect(await page.evaluate((key) => localStorage.getItem(key), preference)).toBe(previousPreference);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("Use both of my choices.");
    await editor.press("Enter");
    const query = await fake.liveQuery(0);
    expect(query.options).toMatchObject({ cwd: projectRoot, model: "claude-fable-5-2", permissionMode: "plan" });
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe("Use both of my choices.");
    query.init();
    query.echo(prompt);
    await page.setViewportSize({ width: 1280, height });
    const network = query.options.canUseTool!("SandboxNetworkAccess", { host: "packages.example.test" }, {
      signal: new AbortController().signal, toolUseID: "toolu_network_preview", requestId: crypto.randomUUID(),
      defaultToNo: true,
    });
    const networkCard = page.getByRole("region", { name: "Allow network access" });
    await networkCard.getByText("packages.example.test", { exact: true }).waitFor();
    await networkCard.getByRole("button", { name: "Deny", exact: true }).and(page.locator(":focus")).waitFor();
    if (shots) await page.screenshot({ path: join(shots, "network-approval.png"), animations: "disabled" });
    await networkCard.getByText("Any port on this host, until this chat's Claude restarts.").waitFor();
    await networkCard.getByRole("button", { name: "Allow for this chat", exact: true }).click();
    expect(await network).toMatchObject({ behavior: "allow" });
    await reviewPlans(page, query, output);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

function proposePlan(query: FakeQuery, name: string, plan: string) {
  const toolUseID = `toolu_${name}`;
  const input = { plan };
  query.final(`msg_${name}`, { type: "tool_use", id: toolUseID, name: "ExitPlanMode", input });
  return query.options.canUseTool!("ExitPlanMode", input, {
    signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
  });
}

async function reviewPlans(page: Page, query: FakeQuery, output: string) {
  const plan = "## Update the theme menu\n\n1. Preserve **keyboard navigation**.\n2. Check the terminal layout.\n\n" +
    Array.from({ length: 25 }, (_, index) => `### Step ${index + 3}\n\nCheck the picker and verify the appearance of the light and dark palettes.\n\n`).join("");
  const response = proposePlan(query, "first_plan", plan);
  const card = page.getByRole("region", { name: "Proposed plan" });
  const approve = card.getByRole("button", { name: "Approve", exact: true });
  const keepPlanning = card.getByRole("button", { name: "Keep planning", exact: true });
  const feedback = card.getByRole("textbox", { name: "Feedback for Keep planning (optional)", exact: true });
  await card.getByRole("heading", { name: "Update the theme menu", exact: true }).waitFor();
  await approve.and(page.locator(":enabled")).waitFor();
  const askMode = page.getByRole("button", { name: "Model and mode: Fable 5.2 · Ask permissions" });
  await askMode.waitFor();
  const reason = "Check focus return before changing styles.";
  await feedback.fill(reason);
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of widths) {
      await page.setViewportSize({ width, height });
      const body = card.getByRole("region", { name: "Plan Markdown" });
      expect(await body.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
      expect(await approve.isVisible()).toBe(true);
      expect(await keepPlanning.isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: join(output, `plan-${width}-${theme}.png`), animations: "disabled" });
    }
  }
  await askMode.click();
  const menu = page.getByRole("menu", { name: "Model and mode" });
  await menu.getByRole("menuitemradio", { name: /^Accept edits/ }).click();
  await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Accept edits" }).and(page.locator(":enabled")).waitFor();
  await page.keyboard.press("Escape");
  await keepPlanning.click();
  expect(await response).toMatchObject({ behavior: "deny", message: `The user declined this tool call. ${reason}` });
  await card.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Plan" }).waitFor();

  const revised = proposePlan(query, "revised_plan", "## Revised theme menu plan\n\nCheck focus return first.");
  await card.getByRole("heading", { name: "Revised theme menu plan", exact: true }).waitFor();
  await askMode.waitFor();
  expect(await feedback.inputValue()).toBe("");
  await page.reload();
  await waitForLive(page);
  await card.getByRole("heading", { name: "Revised theme menu plan", exact: true }).waitFor();
  await approve.press("Enter");
  expect(await revised).toMatchObject({
    behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }],
  });
  await card.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Model and mode: Fable 5.2 · Ask permissions" }).waitFor();
  query.result();
}

const allEffort: ("low" | "medium" | "high" | "xhigh" | "max")[] = ["low", "medium", "high", "xhigh", "max"];
const effortModels = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "" },
  { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true, supportedEffortLevels: allEffort },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" },
];

test("standalone chat sets Claude's effort from a row under the chosen model", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-effort-browser-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const projectRoot = join(dir, "Standalone");
    await mkdir(projectRoot);
    const fake = new FakeClaude();
    fake.onProbe = fake.onQuery = (query) => {
      Object.assign(query, { supportedModels: async () => effortModels });
      query.initializationResult = async () => ({
        commands: [], models: effortModels, agents: [], output_style: "default", available_output_styles: [], account: {},
      });
    };
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: { claude: fake, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height }, colorScheme: "light" });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    await page.getByLabel("Folder", { exact: true }).fill(projectRoot);
    await page.getByLabel("Mode", { exact: true }).selectOption("default");
    await page.getByRole("button", { name: "Start chat", exact: true }).click();

    const picker = page.getByRole("button", { name: /^Model and mode:/ });
    const menu = page.getByRole("menu", { name: "Model and mode" });
    const row = (model: string) => menu.getByRole("group", { name: `Effort for ${model}`, exact: true });
    const levels = async (model: string) =>
      (await row(model).getByRole("menuitemradio").allTextContents()).map((text) => text.trim());
    const pickerNamed = (name: string) => page.getByRole("button", { name: `Model and mode: ${name}`, exact: true })
      .and(page.locator(":enabled"));
    const chooseModel = async (label: string) => {
      await picker.press("Enter");
      await menu.getByRole("menuitemradio", { name: label, exact: true }).click();
      await menu.getByRole("menuitemradio", { name: label, exact: true, checked: true }).waitFor();
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
    };

    await pickerNamed("Claude Code's setting · Ask permissions").waitFor();
    await picker.press("Enter");
    // Default resolves to Opus 5.5 here, so its row offers Opus's levels. The row comes once the model list has
    // loaded; until then the menu says "Loading models…".
    await row("Claude Code's setting").waitFor();
    expect(await levels("Claude Code's setting")).toEqual(["Default", "Low", "Medium", "High", "X-high", "Max"]);
    expect(await row("Claude Code's setting").getByRole("menuitemradio", { name: "Default", exact: true }).getAttribute("aria-checked")).toBe("true");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    await chooseModel("Opus 5.5");
    await pickerNamed("Opus 5.5 · Ask permissions").waitFor();
    await picker.press("Enter");
    expect(await row("Claude Code's setting").count()).toBe(0);
    await row("Opus 5.5").getByRole("menuitemradio", { name: "High", exact: true }).click();
    await row("Opus 5.5").getByRole("menuitemradio", { name: "High", exact: true, checked: true }).waitFor();
    await pickerNamed("Opus 5.5 · High · Ask permissions").waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await picker.and(page.locator(":focus")).waitFor();

    // Keyboard: focus opens on the checked model; Down reaches the row, Right walks along it, Enter picks.
    await picker.press("Enter");
    await menu.getByRole("menuitemradio", { name: "Opus 5.5", exact: true }).and(page.locator(":focus")).waitFor();
    await page.keyboard.press("ArrowDown");
    await row("Opus 5.5").getByRole("menuitemradio", { name: "Default", exact: true }).and(page.locator(":focus")).waitFor();
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
    const xhigh = row("Opus 5.5").getByRole("menuitemradio", { name: "X-high", exact: true });
    await xhigh.and(page.locator(":focus")).waitFor();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    await xhigh.and(page.locator(":focus")).waitFor();
    await page.keyboard.press("Enter");
    await row("Opus 5.5").getByRole("menuitemradio", { name: "X-high", exact: true, checked: true })
      .and(page.locator(":focus")).waitFor();
    await pickerNamed("Opus 5.5 · X-high · Ask permissions").waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    const shots = process.env.LANEHOUSE_ACCESS_SHOTS;
    const output = shots ? join(shots, "effort") : fileURLToPath(new URL("../../../state/screenshots/effort/", import.meta.url));
    await mkdir(output, { recursive: true });
    await picker.press("Enter");
    await menu.waitFor();
    const alphas: number[] = [];
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme });
      for (const width of widths) {
        await page.setViewportSize({ width, height });
        await menu.waitFor();
        // The menu scales in; measure it once it has landed.
        await menu.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect((await menu.boundingBox())?.width).toBe(340);
        const rowBox = (await row("Opus 5.5").boundingBox())!;
        const menuBox = (await menu.boundingBox())!;
        expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(menuBox.x + menuBox.width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        expect(await overlaps(menu, ".conversation-composer")).toBe(true);
        alphas.push(await backgroundAlpha(menu));
        await page.screenshot({ path: join(output, `effort-menu-${width}-${theme}.png`), animations: "disabled" });
      }
    }
    expect(alphas).toEqual([1, 1, 1, 1]);
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 1280, height });
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    // A model without effort: no row, and the level falls back to Default.
    await chooseModel("Haiku 5.5");
    await pickerNamed("Haiku 5.5 · Ask permissions").waitFor();
    await picker.press("Enter");
    await menu.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    expect(await menu.getByRole("group", { name: /^Effort for / }).count()).toBe(0);
    expect((await menu.boundingBox())?.width).toBe(260);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });

    await chooseModel("Sonnet 5.5");
    await pickerNamed("Sonnet 5.5 · Ask permissions").waitFor();
    await picker.press("Enter");
    await row("Sonnet 5.5").waitFor();
    expect(await levels("Sonnet 5.5")).toEqual(["Default", "Low", "Medium", "High"]);
    await row("Sonnet 5.5").getByRole("menuitemradio", { name: "Medium", exact: true }).click();
    await pickerNamed("Sonnet 5.5 · Medium · Ask permissions").waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("Use medium effort.");
    await editor.press("Enter");
    const query = await fake.liveQuery(0);
    expect(query.options).toMatchObject({ cwd: projectRoot, model: "claude-sonnet-5-5", effort: "medium" });
    expect((await query.nextPrompt())?.message.content).toBe("Use medium effort.");
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("one visit to the model menu sets model, effort and mode; a click outside closes it", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-one-visit-browser-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const projectRoot = join(dir, "Standalone");
    await mkdir(projectRoot);
    const fake = new FakeClaude();
    fake.onProbe = fake.onQuery = (query) => {
      Object.assign(query, { supportedModels: async () => effortModels });
      query.initializationResult = async () => ({
        commands: [], models: effortModels, agents: [], output_style: "default", available_output_styles: [], account: {},
      });
    };
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: { claude: fake, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height }, colorScheme: "light" });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    await page.getByLabel("Folder", { exact: true }).fill(projectRoot);
    await page.getByLabel("Mode", { exact: true }).selectOption("default");
    await page.getByRole("button", { name: "Start chat", exact: true }).click();

    const picker = page.getByRole("button", { name: /^Model and mode:/ });
    const menu = page.getByRole("menu", { name: "Model and mode" });
    const radio = (name: string, within: Locator = menu) => within.getByRole("menuitemradio", { name, exact: true });
    const checked = (name: string, within: Locator = menu) =>
      within.getByRole("menuitemradio", { name, exact: true, checked: true });
    const row = (model: string) => menu.getByRole("group", { name: `Effort for ${model}`, exact: true });
    const pickerNamed = (name: string) => page.getByRole("button", { name: `Model and mode: ${name}`, exact: true })
      .and(page.locator(":enabled"));

    await pickerNamed("Claude Code's setting · Ask permissions").waitFor();
    await picker.click();
    await row("Claude Code's setting").waitFor();
    // Each choice applies at once; the open menu shows it, and the effort row follows the chosen model in place.
    await radio("Sonnet 5.5").click();
    await checked("Sonnet 5.5").waitFor();
    await pickerNamed("Sonnet 5.5 · Ask permissions").waitFor();
    await row("Sonnet 5.5").waitFor();
    expect(await row("Claude Code's setting").count()).toBe(0);
    await radio("Medium", row("Sonnet 5.5")).click();
    await checked("Medium", row("Sonnet 5.5")).waitFor();
    await pickerNamed("Sonnet 5.5 · Medium · Ask permissions").waitFor();
    await radio("Plan").click();
    await checked("Plan").waitFor();
    await pickerNamed("Sonnet 5.5 · Medium · Plan").waitFor();
    expect(await menu.isVisible()).toBe(true);

    await page.mouse.click(640, 40);
    await menu.waitFor({ state: "hidden" });
    await pickerNamed("Sonnet 5.5 · Medium · Plan").waitFor();
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.fill("All three from one visit.");
    await editor.press("Enter");
    const query = await fake.liveQuery(0);
    expect(query.options).toMatchObject({ cwd: projectRoot, model: "claude-sonnet-5-5", effort: "medium", permissionMode: "plan" });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("Claude's model menu switches Ultracode on and off beside effort", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-ultracode-browser-")));
  const ports = await reserveTestPorts();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const fake = new FakeClaude();
    fake.onProbe = (query) => {
      query.initializationResult = async () => ({
        commands: [], models: effortModels, agents: [], output_style: "default", available_output_styles: [], account: {},
      });
      query.getSettings = async () => ({ applied: { ultracodeAvailable: true, ultracode: false, ultracodeRequested: false } });
    };
    fake.onQuery = (query) => {
      query.getSettings = async () => ({ effective: {}, sources: [],
        applied: { ultracodeAvailable: query.options.cwd!.endsWith("-dark"), ultracode: false, ultracodeRequested: true } });
    };
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    for (const width of widths) {
      for (const colorScheme of themes) {
        const projectRoot = join(dir, `Ultracode-${width}-${colorScheme}`);
        await mkdir(projectRoot);
        const page = await browser.newPage({ viewport: { width: 1280, height }, colorScheme });
        try {
          page.setDefaultTimeout(8_000);
          await page.goto(await pairingLink(dir));
          await waitForLive(page);
          await openNewChatDialog(page);
          await page.getByLabel("Folder", { exact: true }).fill(projectRoot);
          await page.getByRole("button", { name: "Start chat", exact: true }).click();
          await page.setViewportSize({ width, height });
          const picker = page.getByRole("button", { name: /^Model and mode:/ }).and(page.locator(":enabled"));
          await picker.click();
          const menu = page.getByRole("menu", { name: "Model and mode" });
          const setting = (checked: boolean) => menu.getByRole("menuitemcheckbox", { name: "Ultracode", exact: true, checked });
          await setting(false).waitFor();
          await menu.getByText("Claude can run many helpers by itself for a big task. That can use much more of your limit.", { exact: true }).waitFor();
          await setting(false).click();
          await setting(true).waitFor();
          if (width === 1280) {
            await page.keyboard.press("Escape");
            const editor = page.getByRole("textbox", { name: "Message", exact: true });
            await editor.fill("Try this model");
            await editor.press("Enter");
            const query = await fake.liveQuery(colorScheme === "light" ? 0 : 1);
            const prompt = (await query.nextPrompt())!;
            query.init();
            query.echo(prompt);
            query.result();
            await page.getByText("Claude did not turn on Ultracode.", { exact: true }).waitFor();
            await picker.press("Enter");
            const clear = menu.getByRole("menuitem", { name: "Turn off Ultracode", exact: true });
            await clear.focus();
            await clear.and(page.locator(":focus")).waitFor();
            await page.keyboard.press("Enter");
            await clear.waitFor({ state: "hidden" });
            if (colorScheme === "dark") await setting(false).waitFor();
            const model = menu.getByRole("menuitemradio", { name: "Claude Code's setting", exact: true, checked: true });
            await model.and(page.locator(":focus")).waitFor();
            await page.keyboard.press("ArrowDown");
            await menu.getByRole("menuitemradio", { name: "Default", exact: true }).and(page.locator(":focus")).waitFor();
          } else {
            await setting(true).click();
            await setting(false).waitFor();
          }
        } finally {
          await page.close();
        }
      }
    }
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);
