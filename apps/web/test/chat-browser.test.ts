import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  BROWSER_APP_PATH, BROWSER_SESSION_PATH, CHAT_APPROVAL_PAGE_UNITS, PROTOCOL_VERSION,
  type ChatView, type ClientMessage, type Command, type ServerMessage,
} from "@lanehouse/contracts";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "playwright-core";
import { STARTUP_MS } from "../../server/src/agents/claude/runtime.ts";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { fakeRecords } from "../../server/test/fake-app-server-log.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { command, WireClient } from "../../server/test/wire-client.ts";
import { createSession, pairingLink, visible, openNewChatDialog, openSettings, chooseRowAction, clickRow, sidebar, waitForLive } from "./browser-fixture.ts";
import { contrast } from "./color-contrast.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

const extraFont = "pairing-test-italic-700.woff2";

async function expectPhoneHeader(header: Locator) {
  const bounds = await header.locator("button:visible, a:visible").evaluateAll((controls) =>
    controls.map((control) => {
      const { top, width, height } = control.getBoundingClientRect();
      return { top, width, height };
    }));
  expect(bounds.length).toBeGreaterThan(0);
  for (const { top, width, height } of bounds) {
    expect(Math.abs(top + height / 2 - (bounds[0]!.top + bounds[0]!.height / 2))).toBeLessThanOrEqual(1);
    expect(width).toBeGreaterThanOrEqual(40);
    expect(height).toBeGreaterThanOrEqual(40);
  }
}

async function expectNoPhoneOverflow(page: Page, surface: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const { extra, outside } = await surface.evaluate((node) => {
    const extra = node.scrollWidth - node.clientWidth;
    const right = node.getBoundingClientRect().right;
    const outside = extra > 0 ? [...node.querySelectorAll("*")].filter((child) => child.getBoundingClientRect().right > right + 1)
      .slice(0, 12).map((child) => child.tagName + "." + [...child.classList].join(".")) : [];
    return { extra, outside };
  });
  expect(extra, outside.join(", ")).toBeLessThanOrEqual(0);
}

function hexColor(rgb: string) {
  return "#" + rgb.match(/\d+/g)!.slice(0, 3).map((channel) => Number(channel).toString(16).padStart(2, "0")).join("");
}

async function setTerminalTheme(page: Page, scheme: "Light" | "Dark") {
  const viewport = page.viewportSize();
  if (viewport && viewport.width <= 900) await page.setViewportSize({ ...viewport, width: 1280 });
  const settings = await openSettings(page);
  await settings.getByRole("radio", { name: scheme, exact: true }).check();
  await settings.getByRole("button", { name: "Close Settings" }).click();
  await settings.waitFor({ state: "hidden" });
  if (viewport && viewport.width <= 900) await page.setViewportSize(viewport);
  // xterm refreshes rows in an animation frame. Read their colors after the redraw.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function addPairingFont(webRoot: string) {
  const [stylesheet] = [...new Bun.Glob("assets/*.css").scanSync({ cwd: webRoot })];
  const [font] = [...new Bun.Glob("assets/inter-latin-400-normal-*.woff2").scanSync({ cwd: webRoot })];
  if (!stylesheet || !font) throw new Error("Expected built CSS and a bundled font");
  await Bun.write(join(webRoot, "assets", extraFont), Bun.file(join(webRoot, font)));
  const css = Bun.file(join(webRoot, stylesheet));
  await Bun.write(css, `${await css.text()}\n@font-face {
    font-family: "Pairing test";
    font-weight: 700;
    font-style: italic;
    src: url("./${extraFont}") format("woff2");
  }`);
}

let browserBuild: string | undefined;

beforeAll(async () => {
  browserBuild = await mkdtemp(join(tmpdir(), "lanehouse-browser-build-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, browserBuild,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 240_000);

afterAll(async () => {
  if (browserBuild) await rm(browserBuild, { recursive: true, force: true });
});

async function copyTestWeb(webRoot: string) {
  if (!browserBuild) throw new Error("Browser test build is unavailable");
  await cp(browserBuild, webRoot, { recursive: true });
}

function browserStorage(page: Page) {
  return page.evaluate(async () => {
    const snapshot = (storage: Storage) => Object.fromEntries(
      Object.keys(storage).map((key) => [key, storage.getItem(key)] as const),
    );
    return { local: snapshot(localStorage), session: snapshot(sessionStorage), databases: await indexedDB.databases() };
  });
}

test("a stale tab reloads once after a server version refusal and connects with the current build", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-stale-tab-")));
  const webRoot = join(stateDir, "web");
  const ports = await reserveTestPorts();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir, webRoot, holder: new FakeHolder(), ...ports.range });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    let reloads = 0;
    const versions: number[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && new URL(request.url()).pathname === BROWSER_APP_PATH) reloads++;
    });
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        const frame: ClientMessage | undefined = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type !== "hello") return upstream.send(message);
        const version = versions.length === 0 ? PROTOCOL_VERSION - 1 : frame.version;
        versions.push(version);
        upstream.send(JSON.stringify({ ...frame, version }));
      });
    });
    await page.goto(await pairingLink(stateDir));
    await waitForLive(page);
    expect(versions).toEqual([PROTOCOL_VERSION - 1, PROTOCOL_VERSION]);
    expect(reloads).toBe(1);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("New chat stays open after text drags, works at phone width, and the palette opens a lead terminal", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-simple-start-")));
  const project = join(stateDir, "plain-folder");
  await mkdir(project);
  const webRoot = join(stateDir, "web");
  const ports = await reserveTestPorts();
  const holder = new FakeHolder();
  const claude = new FakeClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir, webRoot, holder, ...ports.range,
      commands: { claude, claudeTerminal: async () => ({ executable: "/test/claude" }) } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(4_000);
    await page.goto(await pairingLink(stateDir));
    await waitForLive(page);
    await visible(page, "No chats yet.");
    expect(await page.getByRole("dialog", { name: "New chat" }).count()).toBe(0);
    const plus = page.getByRole("button", { name: "New chat", exact: true });
    await plus.focus();
    await plus.press("Enter");
    // Enter opens the + menu on its first row, Claude Code, which opens the dialog while no project is chosen.
    await page.getByRole("menu").waitFor();
    await page.keyboard.press("Enter");
    const picker = page.getByRole("dialog", { name: "New chat" });
    await picker.waitFor();
    const folder = picker.getByLabel("Folder", { exact: true });
    const name = picker.getByLabel("Name", { exact: true });
    const cancel = picker.getByRole("button", { name: "Cancel", exact: true });
    expect(await folder.evaluate((field) => document.activeElement === field)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    expect(await cancel.evaluate((button) => document.activeElement === button)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await folder.evaluate((field) => document.activeElement === field)).toBe(true);
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    expect(await plus.evaluate((button) => document.activeElement === button)).toBe(true);

    await plus.click();
    await page.getByRole("menuitem", { name: /Claude Code/ }).click();
    await picker.waitFor();
    for (const field of [folder, name]) {
      await field.fill("Select this text");
      const bounds = (await field.boundingBox())!;
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(bounds.x + bounds.width - 10, y);
      await page.mouse.down();
      await page.mouse.move(bounds.x + 5, y, { steps: 6 });
      await page.mouse.move(8, y, { steps: 6 });
      await page.mouse.up();
      expect(await picker.isVisible()).toBe(true);
      expect(await field.inputValue()).toBe("Select this text");
    }
    // Chromium can collapse selection on the datalist-backed Folder input.
    expect(await name.evaluate((input: HTMLInputElement) => input.selectionStart !== input.selectionEnd)).toBe(true);
    const bounds = (await name.boundingBox())!;
    await page.mouse.move(8, bounds.y);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 20, bounds.y + 10, { steps: 6 });
    await page.mouse.up();
    expect(await picker.isVisible()).toBe(true);
    await page.mouse.click(8, 8);
    await picker.waitFor({ state: "hidden" });
    expect(await plus.evaluate((button) => document.activeElement === button)).toBe(true);

    await page.setViewportSize({ width: 390, height: 800 });
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    await plus.click();
    await page.getByRole("menuitem", { name: /Claude Code/ }).click();
    await picker.waitFor();
    // The dialog scales in; measure it once it has landed.
    await picker.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    await expectNoPhoneOverflow(page, picker);
    expect((await picker.boundingBox())?.width).toBe(390);
    expect(await name.getAttribute("placeholder")).toBe("Optional");
    await folder.fill(project);
    await picker.locator('button[type="submit"]:enabled').waitFor();
    await folder.press("Enter");
    await picker.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByText("Write a message to start the conversation.", { exact: true }).waitFor();
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    expect(await sidebar(page).isVisible()).toBe(true);
    expect(await page.getByRole("button", { name: "plain-folder", exact: true }).isVisible()).toBe(true);
    expect(await page.getByRole("navigation", { name: "Projects" }).locator(".chats-fold").count()).toBe(0);
    await composer.fill("First typed message");
    expect(await composer.inputValue()).toBe("First typed message");
    expect(await page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true);
    expect(await page.getByRole("button", { name: "Open terminal", exact: true }).count()).toBe(1);
    const openShell = page.getByRole("button", { name: "Open terminal", exact: true });
    await openShell.click();
    const shell = page.locator(".room-terminal");
    await shell.waitFor();
    await visible(page, "You have control");
    expect(await composer.isEnabled()).toBe(true);
    expect(await composer.inputValue()).toBe("First typed message");
    expect((await shell.boundingBox())!.x).toBeGreaterThan((await composer.boundingBox())!.x);
    await openShell.click();
    expect(holder.spawnCalls).toHaveLength(1);
    expect(holder.spawnSpecs[0]).toMatchObject({ cwd: project, argv: [expect.any(String), "-l"] });
    await page.setViewportSize({ width: 390, height: 800 });
    expect((await shell.boundingBox())!.y).toBeGreaterThan((await composer.boundingBox())!.y);
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.getByRole("button", { name: "Command palette" }).click();
    await page.getByRole("combobox", { name: "Search commands" }).fill("New Claude terminal");
    await page.getByRole("option", { name: "New Claude terminal", exact: true }).click();
    await page.getByRole("button", { name: "Open Claude terminal", exact: true }).click();
    await page.locator(".terminal-view").waitFor();
    expect(await page.getByRole("button", { name: "Lanes", exact: true }).count()).toBe(0);
    // The terminal room's menu offers Close… alone.
    await page.locator(".main").getByRole("button", { name: /^Actions for / }).click();
    await page.getByRole("menuitem").first().waitFor();
    expect(await page.getByRole("menuitem").allInnerTexts()).toEqual(["Close…"]);
    await page.keyboard.press("Escape");
    expect(holder.spawnSpecs).toHaveLength(2);
    expect(holder.spawnSpecs[1]).toMatchObject({ role: "lead", profile: "first-chat", cwd: project, argv: ["/test/claude"] });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("Chats assigns, replaces and clears the project lead using the shared chat actions", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-leads-browser-")));
  const primary = join(stateDir, "primary");
  const ordinary = join(stateDir, "ordinary");
  const webRoot = join(stateDir, "web");
  const ports = await reserveTestPorts();
  const holder = new FakeHolder();
  const fake = new FakeClaude();
  let workspaceAllowed = true;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let writer: WireClient | undefined;
  try {
    await Promise.all([mkdir(primary), mkdir(ordinary), copyTestWeb(webRoot)]);
    server = await startServer({ stateDir, webRoot, holder, ...ports.range,
      commands: { claude: fake, workspaceAllowed: () => workspaceAllowed } });
    writer = new WireClient(server, true);
    await writer.open();
    await writer.snapshot();
    const ordinaryChat = await writer.command(command("session.open", {
      projectRoot: ordinary, title: "Second-project chat", profile: "conversation",
    }));
    expect(ordinaryChat.status).toBe("applied");
    const first = await writer.command(command("session.open", {
      projectRoot: primary, title: "Demo lead", profile: "conversation",
    }));
    const second = await writer.command(command("session.open", {
      projectRoot: primary, title: "Primary-project chat", profile: "conversation",
    }));
    expect(first.status).toBe("applied");
    expect(second.status).toBe("applied");
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(4_000);
    await page.goto(await pairingLink(stateDir));
    const rail = page.getByRole("navigation", { name: "Projects", exact: true });
    const inbox = sidebar(page);
    const room = page.getByRole("region", { name: "Chat", exact: true });
    const agents = rail.getByRole("region", { name: "primary", exact: true });
    const ordinaryInbox = inbox.getByRole("link", { name: "Second-project chat", exact: true });
    await ordinaryInbox.waitFor();
    expect(await agents.locator(".chats-fold").count()).toBe(0);
    await clickRow(ordinaryInbox, () => page.locator(".room-header").getByRole("heading", { name: "Second-project chat", exact: true }).isVisible());
    await room.getByRole("textbox", { name: "Message", exact: true }).waitFor();
    expect(await room.getByRole("button", { name: "Lanes", exact: true }).count()).toBe(0);

    const leadInbox = inbox.getByRole("link", { name: "Demo lead", exact: true });
    await leadInbox.click({ button: "right" });
    // A closed menu fades out for 100 ms; only the open one counts.
    const menu = page.getByRole("menu").and(page.locator('[data-state="open"]'));
    await menu.getByRole("menuitem", { name: "Make project lead", exact: true }).click();
    await agents.getByText("Lead", { exact: true }).waitFor();
    expect(await agents.locator(".row-title").allTextContents()).toEqual(["Demo lead", "Primary-project chat"]);
    expect(await rail.locator(".chats-fold").count()).toBe(1);
    await clickRow(leadInbox, () => page.locator(".room-header").getByRole("heading", { name: "Demo lead", exact: true }).isVisible());
    await room.getByRole("heading", { name: "Demo lead", exact: true }).waitFor();
    await room.getByRole("button", { name: /^Model and mode:/ }).waitFor();
    await room.getByText("Write a message to start the conversation.", { exact: true }).waitFor();
    const composer = room.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Check the demo plan");
    await room.getByRole("button", { name: "Send", exact: true }).click();
    const query = await fake.liveQuery(0);
    expect(query.options.cwd).toBe(primary);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    const answer = query.ask([fruitQuestion]);
    const deck = room.locator(".question-deck");
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await agents.locator('[data-group="needs"]').and(leadInbox).waitFor();
    await deck.getByRole("button", { name: /Plum/ }).click();
    await deck.getByRole("button", { name: "Send answers" }).click();
    expect(await answer).toMatchObject({ behavior: "allow", updatedInput: {
      answers: { [fruitQuestion.question]: "Plum" },
    } });
    query.final("lead-reply", { type: "text", text: "Demo plan checked" });
    query.result();
    await room.getByText("Demo plan checked", { exact: true }).waitFor();
    await room.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
    const native = query.options.sessionId!;
    fake.save(native, primary, [{ ...prompt, uuid: prompt.uuid!, session_id: native, parent_agent_id: null }]);
    const leadRoute = new URL(page.url()).hash;
    expect(holder.spawnCalls).toEqual([]);

    const lanes = room.getByRole("button", { name: "Lanes", exact: true });
    await lanes.click();
    expect(await lanes.getAttribute("aria-pressed")).toBe("true");
    await composer.waitFor({ state: "hidden" });
    await room.getByText("No lanes yet.", { exact: true }).waitFor();
    await room.getByRole("button", { name: "Actions for Demo lead", exact: true }).click();
    await menu.getByRole("menuitem", { name: "Open terminal", exact: true }).click();
    const terminal = room.locator(".room-terminal");
    await terminal.waitFor();
    expect(await lanes.getAttribute("aria-pressed")).toBe("false");
    expect(holder.spawnSpecs[0]).toMatchObject({ cwd: primary, argv: [expect.any(String), "-l"] });

    expect(new URL(page.url()).hash).toBe(leadRoute);
    const challenger = agents.getByRole("link", { name: "Primary-project chat", exact: true });
    await challenger.press("Shift+F10");
    await menu.getByRole("menuitem", { name: "Make project lead", exact: true }).click();
    const replace = page.getByRole("alertdialog", { name: "Replace project lead?" });
    await replace.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(await agents.locator(".row-title").allTextContents()).toEqual(["Demo lead", "Primary-project chat"]);
    await agents.getByRole("button", { name: "Actions for Primary-project chat", exact: true }).press("Enter");
    await menu.getByRole("menuitem", { name: "Make project lead", exact: true }).click();
    await replace.getByRole("button", { name: "Replace lead", exact: true }).click();
    await challenger.getByText("Lead", { exact: true }).waitFor();
    expect(await agents.locator(".row-title").allTextContents()).toEqual(["Primary-project chat", "Demo lead"]);
    await lanes.waitFor({ state: "hidden" });
    await terminal.waitFor();

    await page.setViewportSize({ width: 390, height: 800 });
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    const phoneActions = agents.getByRole("button", { name: "Actions for Primary-project chat", exact: true });
    await phoneActions.waitFor();
    const bounds = await phoneActions.boundingBox();
    expect(bounds?.width).toBeGreaterThanOrEqual(40);
    expect(bounds?.height).toBeGreaterThanOrEqual(40);
    await expectNoPhoneOverflow(page, agents);
    await clickRow(phoneActions, () => menu.isVisible());
    await menu.getByRole("menuitem", { name: "Stop being lead", exact: true }).waitFor();
    await expectNoPhoneOverflow(page, menu);
    await page.keyboard.press("Escape");
    await clickRow(challenger, () => page.locator(".room-header").getByRole("heading", { name: "Primary-project chat", exact: true }).isVisible());
    await lanes.waitFor();
    await expectNoPhoneOverflow(page, room);
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    const clearLead = async () => {
      await page.getByRole("button", { name: "Command palette", exact: true }).click();
      const commands = page.getByRole("dialog", { name: "Command palette", exact: true });
      await commands.getByRole("combobox", { name: "Search commands" }).fill("stop being lead");
      await commands.getByRole("option", { name: /Stop being lead.*Primary-project chat.*primary/ }).click();
    };
    workspaceAllowed = false;
    await clearLead();
    await page.getByRole("alert").filter({ hasText: "Could not change the project lead." }).waitFor();
    await challenger.getByText("Lead", { exact: true }).waitFor();
    workspaceAllowed = true;
    await clearLead();
    await challenger.getByText("Lead", { exact: true }).waitFor({ state: "detached" });
    expect(await ordinaryInbox.isVisible()).toBe(true);
    expect(holder.spawnCalls).toHaveLength(1);
  } finally {
    writer?.socket.close();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 30_000);

test("Conversation keeps a failed draft, guards Enter and IME, and renders Markdown without active markup", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-chat-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const clock = new FakeClock();
  const holder = new FakeHolder();
  const webRoot = join(dir, "web");
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    await addPairingFont(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder, ...ports.range,
      commands: { claude: fake, chatClock: clock } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
    const page = await context.newPage();
    const pairingRequests: string[] = [];
    let redeemRequested = false;
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.endsWith(`/${extraFont}`)) pairingRequests.push("font requested");
      if (!redeemRequested && request.method() === "POST" && pathname === BROWSER_SESSION_PATH) {
        redeemRequested = true;
        pairingRequests.push("redeem");
      }
    });
    page.on("requestfinished", (request) => {
      if (new URL(request.url()).pathname.endsWith(`/${extraFont}`)) pairingRequests.push("font finished");
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    expect(pairingRequests).toEqual(["font requested", "font finished", "redeem"]);
    const faces = await page.evaluate(() => [...document.fonts].map(({ family, status, weight }) => ({ family, status, weight })));
    const interWeights = faces.filter(({ family }) => family === "Inter").map(({ weight }) => weight).sort();
    expect(interWeights).toEqual(["400", "500", "600"]);
    expect(faces.some(({ family }) => family.includes("Pairing test"))).toBe(true);
    expect(faces.filter(({ status }) => status !== "loaded")).toEqual([]);
    expect(await page.evaluate(async () => (await document.fonts.load('italic 700 14px "Pairing test"')).length)).toBe(1);
    expect(pairingRequests).toEqual(["font requested", "font finished", "redeem"]);
    const collapse = page.getByRole("button", { name: "Collapse projects", includeHidden: true });
    expect(await collapse.isVisible()).toBe(true);
    await openNewChatDialog(page);
    const picker = page.getByRole("dialog", { name: "New chat" });
    await picker.getByLabel("Folder").fill(project);
    await picker.getByLabel("Name", { exact: true }).fill("Stream test");
    await picker.getByText("Conversation profiles can run project settings and hooks. Use them in projects you trust.", { exact: true }).waitFor();
    fake.signIn = { state: "signed_out", label: "Signed out", hint: "Sign in using the terminal." };
    await picker.locator('button[type="submit"]:enabled').waitFor();
    await picker.getByLabel("Name", { exact: true }).press("Enter");
    await page.getByRole("heading", { name: "Conversation" }).waitFor();
    const signInHelp = page.locator(".sign-in-banner");
    await signInHelp.getByText("claude auth login").waitFor();
    expect(await signInHelp.textContent()).toContain("in the shell");


    const composer = page.getByRole("textbox", { name: "Message" });
    const empty = page.getByRole("button", { name: "Send, nothing written yet", exact: true });
    expect(await empty.isDisabled()).toBe(true);
    expect(await empty.evaluate((button) => getComputedStyle(button).cursor)).toBe("default");
    const send = page.getByRole("button", { name: "Send", exact: true });

    await composer.fill("A browser draft");
    await composer.press("Shift+Enter");
    await page.keyboard.insertText("on two lines");
    const draft = "A browser draft\non two lines";
    expect(await composer.inputValue()).toBe(draft);
    await composer.dispatchEvent("compositionstart");
    await composer.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
    await composer.dispatchEvent("compositionend");
    await composer.dispatchEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    expect(await composer.inputValue()).toBe(draft);
    expect(fake.queries).toHaveLength(0);

    await composer.press("Enter");
    await visible(page, "Sign in to send a message. Your draft was kept.");
    expect(await composer.inputValue()).toBe(draft);
    expect(fake.queries).toHaveLength(0);
    const signedOutStorage = await browserStorage(page);
    expect(Object.values(signedOutStorage.local)).not.toContain(draft);
    expect(Object.values(signedOutStorage.session)).toContain(draft);

    fake.signIn = { state: "signed_in", label: "Signed in" };
    await composer.fill("/clear");
    await send.click();
    const fresh = page.getByText("Your next message starts a fresh session", { exact: true });
    await fresh.waitFor();
    expect(await composer.inputValue()).toBe("");
    expect(fake.queries).toHaveLength(0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await fresh.waitFor({ state: "hidden" });
    await composer.fill(draft);
    await page.clock.install();
    await composer.press("Enter");
    for (let i = 0; i < 200 && !fake.queries.length; i++) await Bun.sleep(10);
    const query = fake.queries[0]!;
    expect(query).toBeDefined();
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe(draft);
    const promptRow = page.locator(".conversation-message").filter({ hasText: "A browser draft" });
    await promptRow.getByText("Pending", { exact: true }).waitFor({ timeout: 2000 });
    expect(await composer.inputValue()).toBe("");
    expect(await composer.evaluate((input) => document.activeElement === input)).toBe(true);
    expect(await page.getByText("Write a message to start the conversation.").count()).toBe(0);
    clock.advance(6_000);
    query.init();
    await page.locator(".conversation-usage > summary").click();
    await visible(page, "Test plan");
    await signInHelp.waitFor({ state: "hidden" });
    clock.advance(5_000);
    await page.clock.fastForward(11_000);
    await promptRow.getByText("Pending", { exact: true }).waitFor();
    expect(await page.locator('[data-feedback="unconfirmed"]').count()).toBe(0);
    query.echo(prompt);
    const sentFeedback = page.getByText("Message sent.", { exact: true });
    await sentFeedback.waitFor();
    await page.clock.fastForward(2_500);
    await sentFeedback.waitFor({ state: "hidden", timeout: 2000 });
    query.partial({ type: "message_start", message: { id: "browser-reply", model: "Test model" } });
    query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "**Streamed**" } });
    await page.locator(".conversation-thread strong").getByText("Streamed").waitFor();
    expect(await promptRow.getByText("Pending", { exact: true }).count()).toBe(0);
    expect(await promptRow.count()).toBe(1);
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.locator(".room-header").getByRole("button", { name: "Open terminal", exact: true }).click();
    await page.locator(".room-terminal").waitFor();
    expect(holder.spawnCalls).toHaveLength(1);
    expect(await composer.isEnabled()).toBe(true);
    query.partial({ type: "message_start", message: { id: "browser-tool" } });
    query.partial({ type: "content_block_start", index: 0,
      content_block: { type: "tool_use", id: "empty-tool", name: "List", input: {} } });
    const tools = page.locator(".conversation-work");
    const groupSummary = tools.locator(":scope > summary");
    const emptyTool = tools.locator(".conversation-tool").filter({ hasText: "List" });
    await emptyTool.getByText("Running").waitFor({ timeout: 2000 });
    expect(await emptyTool.innerText()).not.toContain("{}");
    await groupSummary.press("Space");
    expect(await emptyTool.isVisible()).toBe(false);
    await groupSummary.press("Enter");
    expect(await emptyTool.isVisible()).toBe(true);
    const firstResult = "The first tool finished";
    query.emit({ type: "user", uuid: crypto.randomUUID(), message: { content: [
      { type: "tool_result", tool_use_id: "empty-tool", content: firstResult },
    ] } });
    await emptyTool.getByText("Succeeded").waitFor({ timeout: 2000 });
    const firstToolSummary = emptyTool.locator("summary");
    await firstToolSummary.press("Enter");
    expect(await emptyTool.locator("pre:visible").innerText()).toBe(firstResult);
    query.partial({ type: "content_block_start", index: 1,
      content_block: { type: "tool_use", id: "command-tool", name: "Shell", input: {} } });
    await tools.getByText("Shell", { exact: true }).waitFor({ timeout: 2000 });
    expect(await groupSummary.getAttribute("aria-expanded")).toBe("true");
    expect(await firstToolSummary.getAttribute("aria-expanded")).toBe("true");
    expect(await emptyTool.locator("pre:visible").innerText()).toBe(firstResult);
    await firstToolSummary.press("Space");
    expect(await emptyTool.locator("pre:visible").count()).toBe(0);
    await groupSummary.press("Space");
    expect(await groupSummary.getAttribute("aria-expanded")).toBe("false");

    const inbox = sidebar(page).getByRole("link", { name: "Stream test" });
    await inbox.locator(".row-phrase").filter({ hasText: /^Working \d+s · Shell$/u }).waitFor();
    await page.getByRole("button", { name: "Peek at Stream test" }).click();
    const peek = page.getByRole("complementary", { name: "Peek" });
    await peek.locator(".peek-status").filter({ hasText: /^Working for \d+s · Shell$/u }).waitFor();

    const longCommand = "ls -la <folder> " + "x".repeat(1500);
    query.final("browser-tool",
      { type: "tool_use", id: "empty-tool", name: "List", input: {} },
      { type: "tool_use", id: "command-tool", name: "Shell", input: { command: longCommand, description: "List the folder" } },
      { type: "tool_use", id: "test-tool", name: "Read", input: { file_path: "<img src=x>" } },
      { type: "tool_use", id: "other-tool", name: "Custom", input: { query: "<script>query</script>", limit: 2 } },
    );
    query.emit({ type: "user", uuid: crypto.randomUUID(), message: { content: [
      { type: "tool_result", tool_use_id: "test-tool", content: "<script>tool result</script>", is_error: true },
    ] } });
    query.final("browser-reply", {
      type: "text",
      text: "**Complete**\nNext line\n\n<img src=x onerror=alert(1)>\n\n[unsafe](javascript:alert(1))\n\n[room](#/sessions/example)\n\n"
        + "The checklist is ready to review. ".repeat(16),
    });
    query.emit({ type: "result", subtype: "success", usage: { input_tokens: 25, output_tokens: 10 } });
    await page.locator(".conversation-thread strong").getByText("Complete").waitFor();
    await peek.getByText("Ready", { exact: true }).waitFor({ timeout: 4000 });
    const peekQuote = peek.locator(".peek-reply");
    expect(await peekQuote.locator("img, a").count()).toBe(0);
    expect(await peekQuote.innerText()).toContain("<img src=x");
    const quoteLines = await peekQuote.locator("p").evaluate((paragraph) => ({
      height: paragraph.getBoundingClientRect().height,
      contentHeight: paragraph.scrollHeight,
      lineHeight: Number.parseFloat(getComputedStyle(paragraph).lineHeight),
    }));
    expect(quoteLines.height).toBeLessThanOrEqual(5 * quoteLines.lineHeight + 1);
    expect(quoteLines.contentHeight).toBeGreaterThan(quoteLines.height);
    expect(await inbox.locator(".row-phrase").innerText()).toContain("Ready");
    expect(await page.locator(".conversation-markdown p").filter({ hasText: "Next line" }).locator("br").count()).toBe(1);
    expect(await sentFeedback.count()).toBe(0);
    expect(await composer.inputValue()).toBe("");
    expect(await page.locator(".conversation-thread img, .conversation-thread [href^='javascript:']").count()).toBe(0);
    expect(await page.locator(".conversation-thread [href^='#']").count()).toBe(0);
    expect(await page.locator(".conversation-thread").innerText()).toContain("<img src=x onerror=alert(1)>");
    // The details closed when the focus went elsewhere.
    await page.locator(".conversation-usage > summary").click();
    await visible(page, "Test model");
    await page.locator(".context-details p").getByText("Context 123 / 10,000", { exact: true }).waitFor();
    await visible(page, "Input 25 · Output 10");
    await page.keyboard.press("Escape");
    expect(await groupSummary.getAttribute("aria-expanded")).toBe("false");
    await tools.locator(":scope > summary").filter({ hasText: "4 steps · 1 failed" }).click();
    const commandTool = tools.locator(".conversation-tool").filter({ hasText: "List the folder" });
    const fileTool = tools.locator(".conversation-tool").filter({ hasText: "Read" });
    const otherTool = tools.locator(".conversation-tool").filter({ hasText: "Custom" });
    expect(await commandTool.locator("summary").innerText()).toContain("List the folder");
    expect(await commandTool.locator("summary").innerText()).not.toContain("ls -la <folder>");
    expect(await fileTool.locator("summary").innerText()).toContain("<img src=x>");
    expect(await otherTool.locator("summary").innerText()).toContain("query: <script>query</script> · limit: 2");
    expect(await tools.locator("pre:visible").count()).toBe(0);
    await fileTool.locator("summary").click();
    expect(await fileTool.locator("pre:visible").allTextContents()).toEqual(["<script>tool result</script>"]);
    await commandTool.locator("summary").click();
    expect(await commandTool.locator("code:visible").allTextContents()).toContainEqual(expect.stringContaining("ls -la <folder>"));
    expect(await tools.locator("img, script").count()).toBe(0);
    expect(fake.queries).toHaveLength(1);
    await composer.fill("One more with the shell open");
    await composer.press("Enter");
    const followup = (await query.nextPrompt())!;
    query.echo(followup);
    await sentFeedback.waitFor();
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await stop.waitFor({ timeout: 4000 });
    query.result();
    await stop.waitFor({ state: "hidden", timeout: 4000 });
    // Work in the room closed the card.
    expect(await peek.count()).toBe(0);
    await inbox.getByText("Ready", { exact: true }).waitFor({ timeout: 4000 });
    const native = query.options.sessionId!;
    fake.save(native, project, [prompt, followup].map((item) => ({
      ...item, uuid: item.uuid!, session_id: native, parent_agent_id: null,
    })));
    await chooseRowAction(page, "Stream test", "Open terminal");
    expect(holder.spawnCalls).toHaveLength(1);
    await page.locator(".room-terminal").waitFor();
    await visible(page, "You have control");
    holder.output(holder.spawnCalls.at(-1)!, new TextEncoder().encode(
      "\x1b[97;40mWhite on black\x1b[0m\r\n" +
      "\x1b[38;2;255;215;0mTruecolor yellow\x1b[0m\r\n" +
      "\x1b[97;41mWhite on red\x1b[0m\r\n",
    ));
    const terminalRows = page.locator(".room-terminal .xterm-rows");
    const whiteOnBlack = terminalRows.getByText("White on black", { exact: true });
    const yellow = terminalRows.getByText("Truecolor yellow", { exact: true });
    const whiteOnRed = terminalRows.getByText("White on red", { exact: true });
    await yellow.waitFor();
    await setTerminalTheme(page, "Light");
    const light = await yellow.evaluate((cell) => ({
      foreground: getComputedStyle(cell).color,
      defaultForeground: getComputedStyle(cell.closest(".xterm-rows")!).color,
      background: getComputedStyle(cell.closest(".xterm")!.querySelector(".xterm-scrollable-element")!).backgroundColor,
    }));
    expect(light.foreground).not.toBe(light.defaultForeground);
    expect(contrast(hexColor(light.foreground), hexColor(light.background))).toBeGreaterThanOrEqual(4.5);
    expect(await whiteOnBlack.evaluate((cell) => getComputedStyle(cell).backgroundColor)).toBe("rgb(0, 0, 0)");
    await setTerminalTheme(page, "Dark");
    const dark = await whiteOnRed.evaluate((cell) => ({
      foreground: getComputedStyle(cell).color, background: getComputedStyle(cell).backgroundColor,
    }));
    expect(contrast(hexColor(dark.foreground), hexColor(dark.background))).toBeGreaterThanOrEqual(4.5);

    const terminalFits = () => {
      const host = document.querySelector(".room-terminal .terminal-host");
      const screen = host?.querySelector(".xterm-screen");
      return !!host && !!screen && Math.abs(host.clientWidth - screen.clientWidth) < 24;
    };
    await page.waitForFunction(terminalFits, undefined, { timeout: 1000 });
    await page.getByRole("button", { name: "Expand terminal", exact: true }).click();
    await page.waitForFunction(terminalFits, undefined, { timeout: 1000 });
    await page.getByRole("button", { name: "Restore layout", exact: true }).click();
    await page.waitForFunction(terminalFits, undefined, { timeout: 1000 });
    await page.getByRole("button", { name: "Stop terminal", exact: true }).click();
    await page.locator(".room-terminal").waitFor({ state: "hidden" });
    expect(await composer.isEnabled()).toBe(true);
    const history = Array.from({ length: 135 }, (_, index) => ({
      type: "user" as const, uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: `Saved prompt ${index}` },
    }));
    fake.save(native, project, [...history, {
      ...prompt, uuid: crypto.randomUUID(), session_id: native, parent_agent_id: null,
      message: { role: "user", content: "Latest saved prompt" },
    }]);
    await server.stop();
    server = await startServer({ stateDir: dir, webRoot, holder, ...ports.range,
      commands: { claude: fake, chatClock: clock } });
    await page.reload();
    await visible(page, "Latest saved prompt");
    expect(await composer.isEnabled()).toBe(true);
    const older = page.getByRole("button", { name: "Load older messages" });
    const thread = page.locator(".conversation-thread");
    await thread.evaluate((element) => { element.scrollTop = 0; });
    const firstVisible = thread.locator("[data-entry-id]").first();
    const firstId = await firstVisible.getAttribute("data-entry-id");
    const retained = thread.locator(`[data-entry-id="${firstId}"]`);
    const top = (await retained.boundingBox())!.y;
    await older.click();
    await visible(page, "Saved prompt 12");
    await page.waitForFunction(({ id, y }) => {
      const node = document.querySelector(`[data-entry-id="${id}"]`);
      return node != null && Math.abs(node.getBoundingClientRect().y - y) < 3;
    }, { id: firstId, y: top });
    await page.setViewportSize({ width: 1440, height: 900 });
    const jumpToLatest = page.getByRole("button", { name: "Jump to latest" });
    await jumpToLatest.click();
    // The jump glides, so wait for it to land.
    await page.waitForFunction(() => {
      const thread = document.querySelector(".conversation-thread");
      return !!thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
    }, undefined, { timeout: 2000 });
    await page.setViewportSize({ width: 1120, height: 800 });
    await page.waitForFunction(() => {
      const thread = document.querySelector(".conversation-thread");
      return !!thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2;
    }, undefined, { timeout: 1000 });
    await jumpToLatest.waitFor({ state: "hidden", timeout: 1000 });

    await thread.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll"));
    });
    await jumpToLatest.waitFor({ timeout: 2000 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await jumpToLatest.waitFor({ timeout: 2000 });
    const otherTab = await context.newPage();
    await otherTab.goto(page.url());
    await waitForLive(otherTab);
    const otherComposer = otherTab.getByRole("textbox", { name: "Message" });
    const otherSend = otherTab.getByRole("button", { name: "Send", exact: true });
    const beforeSend = await browserStorage(page);
    expect(beforeSend.session).toEqual({});
    expect(beforeSend.databases).toEqual([]);
    const expectStoredDraft = async (tab: Page, text: string) => {
      const storage = await browserStorage(tab);
      const entries = Object.entries(storage.session);
      const prefix = "lanehouse.chats.draft.";
      expect(entries.filter(([key]) => key.startsWith(prefix)).map(([, value]) => value)).toEqual([text]);
      expect({ ...storage, session: Object.fromEntries(entries.filter(([key]) => !key.startsWith(prefix))) }).toEqual(beforeSend);
    };
    await otherComposer.fill("Draft in the other tab");
    const expectOtherComposer = async (pending = false) => {
      expect(await otherComposer.inputValue()).toBe("Draft in the other tab");
      if (pending) {
        expect(await otherSend.count()).toBe(0);
        await otherComposer.press("Enter");
        expect(await otherComposer.inputValue()).toBe("Draft in the other tab");
      } else {
        await otherSend.click({ trial: true });
      }
      expect(await otherTab.locator("[data-feedback]").count()).toBe(0);
      await expectStoredDraft(otherTab, "Draft in the other tab");
    };

    await composer.fill("Keep this lost draft");
    await composer.press("Enter");
    for (let i = 0; i < 200 && fake.queries.length < 2; i++) await Bun.sleep(10);
    const lost = fake.queries[1]!;
    expect((await lost.nextPrompt())?.message.content).toBe("Keep this lost draft");
    const lostRow = (tab: Page) => tab.locator("[data-entry-id]").filter({ hasText: "Keep this lost draft" });
    await lostRow(page).getByText("Pending", { exact: true }).waitFor();
    await lostRow(otherTab).getByText("Pending", { exact: true }).waitFor();
    await expectOtherComposer(true);
    const commandId = await lostRow(page).getAttribute("data-entry-id");
    expect(commandId).toMatch(/^[0-9a-f-]{36}$/);
    const pendingStorage = { ...beforeSend, session: { "lanehouse.pending-chat-sends": JSON.stringify([commandId]) } };
    expect(await browserStorage(page)).toEqual(pendingStorage);
    const [openedTab] = await Promise.all([
      page.waitForEvent("popup"),
      page.evaluate(() => { window.open(location.href, "_blank"); }),
    ]);
    await lostRow(openedTab).getByText("Pending", { exact: true }).waitFor();
    expect((await browserStorage(openedTab)).session).toEqual({});
    expect(await openedTab.locator("[data-feedback]").count()).toBe(0);
    await openedTab.close();
    await page.reload();
    await lostRow(page).getByText("Pending", { exact: true }).waitFor();
    await visible(page, "Sending…");
    expect(await composer.inputValue()).toBe("");
    expect(await browserStorage(page)).toEqual(pendingStorage);
    await composer.fill("Typed after reload");
    clock.advance(STARTUP_MS);
    await visible(page, "Send unconfirmed. Check the conversation before trying again.");
    expect(await composer.inputValue()).toBe("Typed after reload\n\nKeep this lost draft");
    expect(await page.locator(".conversation-message").filter({ hasText: "Keep this lost draft" }).count()).toBe(0);
    await lostRow(otherTab).getByText("Pending", { exact: true }).waitFor({ state: "hidden" });
    await expectOtherComposer();
    await expectStoredDraft(page, "Typed after reload");

    // A cold start whose prompt hook delays init by 20 s still answers when the CLI started the prompt first.
    await composer.fill("Survive a slow hook");
    await composer.press("Enter");
    for (let i = 0; i < 200 && fake.queries.length < 3; i++) await Bun.sleep(10);
    const hooked = fake.queries[2]!;
    const hookedPrompt = (await hooked.nextPrompt())!;
    expect(hookedPrompt.message.content).toBe("Survive a slow hook");
    hooked.emit({ type: "command_lifecycle", command_uuid: hookedPrompt.uuid, state: "started" });
    // started is not delivery: a prompt hook can still block it, so the row stays pending until the echo.
    await page.locator(".conversation-message").filter({ hasText: "Survive a slow hook" })
      .getByText("Pending", { exact: true }).waitFor();
    const otherHookedRow = otherTab.locator(".conversation-message").filter({ hasText: "Survive a slow hook" });
    await otherHookedRow.getByText("Pending", { exact: true }).waitFor();
    await expectOtherComposer(true);
    clock.advance(20_000);
    hooked.init();
    hooked.echo(hookedPrompt);
    await sentFeedback.waitFor();
    hooked.final("hooked-reply", { type: "text", text: "Answered after the hook" });
    hooked.result();
    await visible(page, "Answered after the hook");
    await visible(otherTab, "Answered after the hook");
    await otherHookedRow.getByText("Pending", { exact: true }).waitFor({ state: "hidden" });
    await expectOtherComposer();
    expect(await browserStorage(page)).toEqual(beforeSend);
    await otherTab.close();
    expect(await page.getByText(/unconfirmed|did not confirm/i).count()).toBe(0);

    await page.setViewportSize({ width: 390, height: 880 });
    const phoneHeader = page.locator(".room-header");
    expect((await phoneHeader.boundingBox())?.height).toBeLessThanOrEqual(56);
    const { scrollWidth, clientWidth } = await phoneHeader.evaluate((element) =>
      ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    expect(await phoneHeader.locator(".room-breadcrumb, .room-separator").filter({ visible: true }).count()).toBe(0);
    const barButtons = await phoneHeader.locator(".header-actions button:visible").evaluateAll((buttons) =>
      buttons.map((button) => ({ name: button.getAttribute("aria-label"), title: button.getAttribute("title"), text: button.textContent?.trim() })));
    expect(barButtons.length).toBeGreaterThan(0);
    expect(barButtons.every(({ name, title, text }) => name && title && !text)).toBe(true);
    expect(await phoneHeader.locator(".room-status-label").evaluate((label) => {
      const { width, height } = label.getBoundingClientRect();
      return { width, height };
    })).toEqual({ width: 1, height: 1 });
    expect(await phoneHeader.locator(".header-actions").evaluate((element) => getComputedStyle(element).flexWrap)).toBe("nowrap");
    await phoneHeader.getByRole("button", { name: "Open terminal", exact: true }).waitFor();
    await phoneHeader.getByRole("button", { name: "Sessions", exact: true }).waitFor();
    await expectPhoneHeader(phoneHeader);
    const main = page.getByRole("region", { name: "Chat", exact: true });
    await expectNoPhoneOverflow(page, main);
    const composerBounds = (await page.locator(".conversation-composer").boundingBox())!;
    expect(composerBounds.y + composerBounds.height).toBeLessThanOrEqual(880);
    for (const control of await page.locator(".composer-controls button:visible").all()) {
      const bounds = (await control.boundingBox())!;
      expect(bounds.width).toBeGreaterThanOrEqual(40);
      expect(bounds.height).toBeGreaterThanOrEqual(40);
    }
    expect(await composer.evaluate((input) => {
      const { left, top, width, height } = input.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) === input;
    })).toBe(true);

    // Peek opened over the room must keep its visible controls out of the tab order.
    await phoneHeader.locator("h2").focus();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search commands" }).fill("Stream test");
    await page.getByRole("option", { name: /Stream test/ }).press("Space");
    await peek.waitFor();
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.closest(".main") === null)).toBe(true);
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "hidden" });

    const phoneBack = phoneHeader.getByRole("link", { name: "Projects", exact: true });
    expect((await phoneBack.innerText()).trim()).toBe("");
    await phoneBack.click();
    const phoneList = page.getByRole("complementary", { name: "Projects and chats" });
    await phoneList.waitFor();
    expect(await collapse.isVisible()).toBe(false);
    await expectPhoneHeader(phoneList.locator(".brand"));
    await expectNoPhoneOverflow(page, phoneList);
    const openPeek = phoneList.getByRole("button", { name: "Peek at Stream test" });
    await openPeek.click();
    await expectPhoneHeader(peek.locator(".peek-header"));
    await expectPhoneHeader(peek.locator(".peek-actions"));
    expect((await peek.boundingBox())?.width).toBe(390);
    await expectNoPhoneOverflow(page, peek);
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement?.closest(".list, .main") === null)).toBe(true);
    await page.keyboard.press("Escape");
    expect(await openPeek.evaluate((button) => button === document.activeElement)).toBe(true);
    await openPeek.click();
    await peek.getByRole("button", { name: "Open", exact: true }).click();
    await phoneHeader.waitFor();
    await expectNoPhoneOverflow(page, main);

    await visible(page, "Answered after the hook");
    await composer.fill("A prompt that resets outside chat");
    await composer.press("Enter");
    const resetPrompt = (await hooked.nextPrompt())!;
    hooked.echo(resetPrompt);
    hooked.emit({ type: "conversation_reset", trigger: "clear", new_conversation_id: crypto.randomUUID() });
    const resetNotice = main.getByRole("alert").filter({ hasText: "The conversation was reset outside this chat." });
    await resetNotice.waitFor({ state: "visible", timeout: 20_000 });
    expect(await resetNotice.innerText()).toContain("Start a fresh session");
    expect(await page.getByText("The last reply could not finish.", { exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Send, nothing written yet", exact: true }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Start a fresh session", exact: true }).click();
    await fresh.waitFor();
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

const fruitQuestion = {
  header: "Fruit",
  question: "Which fruit should we order?",
  multiSelect: false,
  options: [
    { label: "Pear (Recommended)", description: "Firm and easy to pack." },
    { label: "Plum", description: "A softer choice." },
  ],
};

test.each(["Claude", "Codex"] as const)("%s question deck advances through three questions without sending", async (agent) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-question-flow-")));
  const project = await mkdtemp(join(dir, "project-"));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const webRoot = join(dir, "web");
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: fake,
      codexChat: { command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "../../server/test/fake-app-server.ts")],
        unavailable: () => undefined, env: () => ({ FAKE_STATE: join(dir, "codex.json") }) },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 }, colorScheme: "light" });
    page.setDefaultTimeout(8_000);
    const sent: unknown[] = [];
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const frame = JSON.parse(message);
          if (frame.type === "command" && frame.op === "question.answer") sent.push(frame.args.reply);
        }
        upstream.send(message);
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const dialog = await openNewChatDialog(page);
    await dialog.getByLabel("Folder", { exact: true }).fill(project);
    await dialog.getByLabel("Name", { exact: true }).fill("Order questions");
    await dialog.getByRole("radio", { name: agent === "Claude" ? "Claude Code" : "Codex", exact: true }).check();
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const questions = [fruitQuestion, { question: "How should it be packed?", options: [{ label: "Paper" }, { label: "Cloth" }] },
      { question: "Where should we deliver it?", options: [{ label: "Office" }, { label: "Home" }] }];
    const shots = agent === "Claude" ? process.env.LANEHOUSE_FIRST_START_SHOTS : undefined;
    const reviewShots = agent === "Claude" ? process.env.LANEHOUSE_FIRST_START_REVIEW_SHOTS : undefined;
    const deck = page.locator(".question-deck");
    const shot = async (name: string, width: number, folder = shots) => {
      if (!folder) return;
      await mkdir(folder, { recursive: true });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: join(folder, `${name}-${width}-${colorScheme}.png`), animations: "disabled" });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 880 });
      await composer.fill(agent === "Claude" ? "Ask before ordering" : "ask order questions");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      if (agent === "Claude") {
        const query = await fake.liveQuery(0);
        if (width === 1280) query.init();
        query.echo((await query.nextPrompt())!);
        void query.ask(questions);
      }
      await deck.getByRole("heading", { name: questions[0]!.question }).waitFor();
      await deck.getByText("Choose an answer or skip.", { exact: true }).waitFor();
      await shot("questions-first", width);
      if (width === 1280) {
        await deck.getByRole("button", { name: /Plum/ }).dblclick();
      } else {
        await deck.focus();
        await page.keyboard.down("2");
        await page.keyboard.down("2");
        await page.keyboard.up("2");
      }
      await deck.getByRole("heading", { name: questions[1]!.question }).waitFor();
      expect(await deck.getByRole("status").textContent()).toContain(questions[1]!.question);
      expect(await deck.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      expect(await deck.locator(".question-body").evaluate((element) => element.scrollTop)).toBe(0);
      if (width === 1280) await deck.getByRole("button", { name: "Skip", exact: true }).dblclick();
      else await deck.press("1");
      await deck.getByRole("heading", { name: questions[2]!.question }).waitFor();
      const send = deck.getByRole("button", { name: "Send answers", exact: true });
      expect(await send.isDisabled()).toBe(true);
      if (reviewShots) await shot("questions-last-open", width, reviewShots);
      await deck.getByRole("button", { name: /Office/ }).click();
      expect(await deck.getByRole("heading", { name: questions[2]!.question }).isVisible()).toBe(true);
      await send.waitFor();
      await shot("questions-last", width);
      expect(sent).toHaveLength(width === 1280 ? 0 : 1);
      await send.click();
      await deck.waitFor({ state: "hidden" });
      if (agent === "Claude") (await fake.liveQuery(0)).result();
    }
    expect(sent).toHaveLength(2);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 65_000);

async function createConversation(page: Page, project: string, title: string) {
  await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
  await openNewChatDialog(page);
  const picker = page.getByRole("dialog", { name: "New chat" });
  await picker.getByLabel("Folder", { exact: true }).fill(project);
  await picker.getByLabel("Name", { exact: true }).fill(title);
  await picker.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.locator(".room-header").getByRole("heading", { name: title, exact: true }).waitFor();
  await visible(page, "Write a message to start the conversation.");
  return page.url();
}

test.each(["room", "Peek"] as const)("a stopped chat keeps its composer disabled when a shell opens from %s", async (surface) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-stopped-browser-")));
  const workspace = await mkdtemp(join(dir, "workspace-"));
  const outside = await mkdtemp(join(dir, "outside-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const holder = new FakeHolder();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let finishClose = () => {};
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder, ...ports.range, commands: { claude: fake } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(5_000);
    let sends = 0;
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") return;
        const frame: ClientMessage = JSON.parse(payload);
        if (frame.type === "command" && frame.op === "chat.send") sends++;
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const title = "Stopped conversation";
    await createConversation(page, workspace, title);
    const openTerminal = page.locator(".room-header").getByRole("button", { name: "Open terminal", exact: true });
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Save this conversation");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    const nativeId = query.options.sessionId!;
    fake.save(nativeId, workspace, [{ ...prompt, uuid: prompt.uuid!, session_id: nativeId, parent_agent_id: null }]);
    query.init();
    query.echo(prompt);
    query.final("saved-reply", { type: "text", text: "Saved reply" });
    query.result();
    await visible(page, "Saved reply");
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });

    await composer.fill("Stop in a different workspace");
    await composer.press("Enter");
    await query.nextPrompt();
    const closing = Promise.withResolvers<void>();
    finishClose = closing.resolve;
    const close = query.close.bind(query);
    query.close = async () => { await closing.promise; close(); };
    query.emit(surface === "room" ? { type: "system", subtype: "init", cwd: outside }
      : { type: "system", subtype: "init", cwd: workspace, session_id: crypto.randomUUID() });
    const reason = page.getByRole("alert").filter({ hasText: surface === "room"
      ? "Claude chat opened in a different folder." : "This chat's Claude session changed" });
    await reason.waitFor();
    expect(await composer.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
    await page.locator(".conversation-composer").dispatchEvent("submit");

    const inbox = sidebar(page);
    await inbox.getByRole("link", { name: title, exact: true }).getByText("Stopped", { exact: true }).waitFor();
    await inbox.getByRole("button", { name: `Peek at ${title}` }).click();
    const peek = page.getByRole("complementary", { name: "Peek", exact: true });
    await peek.getByText("Stopped", { exact: true }).waitFor();
    if (surface === "room") {
      await page.keyboard.press("Escape");
      await openTerminal.click();
    } else {
      await chooseRowAction(page, title, "Open terminal");
    }
    await page.locator(".room-terminal").waitFor();
    expect(holder.spawnSpecs).toEqual([expect.objectContaining({ cwd: workspace, argv: [expect.any(String), "-l"] })]);
    expect(sends).toBe(2);
    expect(await composer.isDisabled()).toBe(true);
    await reason.waitFor();
  } finally {
    finishClose();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("an own wake shows Working in the chat, sidebar and Home and marks an off-room reply unread", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lh-own-wake-browser-")));
  const project = await mkdtemp(join(dir, "workspace-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage();
    const queued = Promise.withResolvers<string>();
    let queueRequest: string | undefined;
    let hideChatView = false;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) as ServerMessage : undefined;
        if (frame?.type === "command.ack" && frame.requestId === queueRequest) queued.resolve(frame.status);
        if (!hideChatView || frame?.type !== "chat.view") socket.send(message);
      });
      socket.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) as ClientMessage : undefined;
        if (frame?.type === "command" && frame.op === "chat.queue") queueRequest = frame.requestId;
        upstream.send(message);
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const chat = await createConversation(page, project, "Wake chat");
    const composer = page.locator(".conversation-composer textarea");
    await composer.fill("Start a watcher");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.final("watcher-seed", { type: "text", text: "Watcher started." });
    query.result();
    await visible(page, "Watcher started.");
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.init();
    query.final("watcher-step", { type: "tool_use", id: "toolu_watcher", name: "Read", input: {} });
    await visible(page, "A watched command reported something.");
    await page.locator(".conversation-composer").getByRole("button", { name: "Stop", exact: true }).waitFor();
    const row = sidebar(page).getByRole("link", { name: "Wake chat", exact: true });
    await row.getByText(/^Working/u).waitFor();
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await page.getByRole("link", { name: /^Wake chat Working/u }).waitFor();
    query.final("watcher-answer", { type: "text", text: "The watcher reported a change." });
    query.result();
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    await row.getByRole("img", { name: "Unread reply", exact: true }).waitFor();

    await clickRow(row, async () => page.url() === chat);
    await visible(page, "The watcher reported a change.");
    hideChatView = true;
    query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
    query.init();
    await row.getByText(/^Working/u).waitFor();
    await composer.fill("Follow up on the watcher");
    await composer.press("Enter");
    expect(await queued.promise).toBe("applied");
    hideChatView = false;
    query.final("second-watcher-answer", { type: "text", text: "The watcher reported again." });
    query.result();
    query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
    const followUp = (await query.nextPrompt())!;
    expect(followUp.message.content).toBe("Follow up on the watcher");
    query.echo(followUp);
    query.result();
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

test("a standalone chat marks unread, alerts off-room, and opens and clears from the alert", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-unread-browser-")));
  const project = await mkdtemp(join(dir, "plain-folder-"));
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  const webRoot = join(dir, "web");
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 880 } });
    await context.addInitScript(() => {
      const alerts: Array<{ title: string; notification: EventTarget }> = [];
      const failure = { enabled: false, attempts: 0 };
      Object.assign(window, { unreadAlerts: alerts, unreadAlertFailure: failure });
      class BrowserNotification extends EventTarget {
        static permission: NotificationPermission =
          localStorage.getItem("lanehouse.chats.notifications") === "true" ? "granted" : "default";
        static async requestPermission() {
          if (!navigator.userActivation.isActive) throw new Error("Missing user gesture");
          this.permission = "granted";
          return this.permission;
        }
        constructor(title: string) {
          super();
          if (failure.enabled) {
            failure.attempts++;
            throw new Error("Notification construction failed");
          }
          alerts.push({ title, notification: this });
        }
        close() { /* Nothing to close in the browser fixture. */ }
      }
      Object.defineProperty(window, "Notification", { value: BrowserNotification, configurable: true });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    let disconnect = async () => {};
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      socket.connectToServer();
      disconnect = () => socket.close();
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const side = await createConversation(page, project, "Side chat");
    const reply = await createConversation(page, project, "Reply chat");
    expect(await page.evaluate(() => Notification.permission)).toBe("default");
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Chat notifications", checked: false }).click();
    await settings.getByRole("switch", { name: "Chat notifications", checked: true }).waitFor();
    await settings.getByRole("button", { name: "Close Settings" }).click();

    async function send(text: string, initial: boolean) {
      const composer = page.locator(".conversation-composer textarea");
      await composer.fill(text);
      await composer.press("Enter");
      const query = await fake.liveQuery(0);
      const prompt = (await query.nextPrompt())!;
      if (initial) query.init();
      query.echo(prompt);
      return query;
    }
    const inbox = sidebar(page);
    const row = inbox.getByRole("link", { name: "Reply chat", exact: true });
    const badge = row.getByRole("img", { name: "Unread reply", exact: true });
    const alerts = (tab = page) => tab.evaluate(() => (window as unknown as { unreadAlerts: { title: string }[] })
      .unreadAlerts.map(({ title }) => title));

    const query = await send("Finish in the background", true);
    await clickRow(inbox.getByRole("link", { name: "Side chat", exact: true }), async () => page.url() === side);
    await page.waitForURL(side);
    const observer = await context.newPage();
    let resumeObserver = () => {};
    let paused = false;
    await observer.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      const buffered: Array<string | Buffer> = [];
      upstream.onMessage((message) => {
        if (paused) buffered.push(message);
        else socket.send(message);
      });
      resumeObserver = () => {
        paused = false;
        for (const message of buffered.splice(0)) socket.send(message);
      };
    });
    await observer.goto(side);
    await waitForLive(observer);
    const observerSettings = await openSettings(observer);
    await observerSettings.getByRole("switch", { name: "Chat notifications", checked: true }).waitFor();
    await observerSettings.getByRole("button", { name: "Close Settings" }).click();
    await page.bringToFront();
    paused = true;
    query.final("background-reply", { type: "text", text: "A background reply." });
    query.result();
    await badge.waitFor();
    await page.waitForFunction(() => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length === 1);
    expect(await alerts()).toEqual(["Chat completed"]);
    resumeObserver();
    await observer.getByRole("link", { name: "Reply chat", exact: true }).getByRole("img", { name: "Unread reply" }).waitFor();
    const duplicate = await observer.waitForFunction(
      () => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length > 0, undefined, { timeout: 500 },
    ).then(() => true, () => false);
    const observerAlerts = await alerts(observer);

    const shots = process.env.LANEHOUSE_UNREAD_SHOTS;
    if (shots) {
      await mkdir(shots, { recursive: true });
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 880 });
        if (width === 390) await page.getByRole("link", { name: "Projects", exact: true }).click();
        await badge.waitFor();
        for (const scheme of ["Light", "Dark"] as const) {
          await setTerminalTheme(page, scheme);
          await page.screenshot({ path: join(shots, `unread-${width}-${scheme.toLowerCase()}.png`), animations: "disabled" });
        }
      }
      await page.setViewportSize({ width: 1280, height: 880 });
    }

    await page.getByRole("button", { name: "Command palette" }).click();
    const palette = page.getByRole("combobox", { name: "Search commands" });
    await palette.waitFor();
    await page.evaluate(() => (window as unknown as { unreadAlerts: { notification: EventTarget }[] })
      .unreadAlerts[0]!.notification.dispatchEvent(new Event("click")));
    await page.waitForURL(reply);
    const paletteStillOpen = await palette.isVisible();
    if (paletteStillOpen) await page.keyboard.press("Escape");
    await visible(page, "A background reply.");
    await badge.waitFor({ state: "hidden" });

    const activeQuery = await send("Finish in view", false);
    const delayedRow = observer.getByRole("link", { name: "Reply chat", exact: true });
    await delayedRow.locator(".row-phrase").filter({ hasText: /^Working \d+s$/u }).waitFor({ timeout: 5_000 });
    paused = true;
    for (let i = 0; i < 20; i++) {
      activeQuery.final(`scroll-reply-${i}`, { type: "text", text: `Reply section ${i}\n\n` + "A line of reply text. ".repeat(25) });
    }
    activeQuery.final("foreground-reply", { type: "text", text: "A foreground reply." });
    activeQuery.result();
    await visible(page, "A foreground reply.");
    const markUnread = () => chooseRowAction(page, "Reply chat", "Mark unread");
    // Wait for the foreground read to commit before leaving the room and releasing the observer: only a read reply can
    // be marked unread.
    await inbox.getByRole("button", { name: "Actions for Reply chat", exact: true }).click();
    await page.getByRole("menuitem", { name: "Mark unread", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await clickRow(inbox.getByRole("link", { name: "Side chat", exact: true }), async () => page.url() === side);
    resumeObserver();
    await delayedRow.getByText("Ready", { exact: true }).waitFor({ timeout: 5_000 });
    const delayedForegroundAlert = await observer.waitForFunction(
      (known) => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length > known,
      observerAlerts.length, { timeout: 500 },
    ).then(() => true, () => false);
    const afterForeground = await alerts(observer);

    await row.click();
    await visible(page, "A foreground reply.");
    await markUnread();
    await badge.waitFor();
    await page.locator(".conversation-thread").evaluate((thread) => { thread.scrollTop = 0; });
    await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
    const clearsBadge = () => badge.waitFor({ state: "hidden", timeout: 500 }).then(() => true, () => false);
    const clearedAfterScroll = await clearsBadge();
    if (clearedAfterScroll) {
      await markUnread();
      await badge.waitFor();
    }
    await disconnect();
    await visible(page, "Reconnecting");
    await waitForLive(page);
    await page.locator(".conversation-composer textarea:enabled").waitFor();
    const clearedAfterReconnect = await clearsBadge();
    if (clearedAfterReconnect) {
      await markUnread();
      await badge.waitFor();
    }
    expect(await alerts()).toEqual(["Chat completed"]);
    expect(await alerts(observer)).toEqual(afterForeground);
    const phone = await browser.newPage({ viewport: { width: 390, height: 880 } });
    await phone.addInitScript(() => Object.defineProperty(window, "Notification", { value: undefined, configurable: true }));
    await phone.goto(await pairingLink(dir));
    await phone.getByRole("link", { name: "Projects", exact: true }).click();
    await phone.getByRole("link", { name: "Reply chat", exact: true })
      .getByRole("img", { name: "Unread reply", exact: true }).waitFor();
    const phoneSettings = await openSettings(phone);
    expect(await phoneSettings.getByRole("switch", { name: "Chat notifications" }).count()).toBe(0);
    await phoneSettings.getByRole("button", { name: "Close Settings" }).click();

    await page.bringToFront();
    await page.getByRole("button", { name: "Peek at Reply chat" }).click();
    await page.getByRole("complementary", { name: "Peek" }).getByRole("button", { name: "Open", exact: true }).click();
    await badge.waitFor({ state: "hidden" });
    const waiting = await send("Ask while I am away", false);
    await page.getByRole("button", { name: "Command palette" }).click();
    await palette.waitFor();
    paused = true;
    const question = waiting.ask([fruitQuestion]);
    await page.waitForFunction(() => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length === 2);
    const approval = fake.approve("Bash", { command: "printf sample" });
    await page.waitForFunction(() => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length === 3);
    expect(await alerts()).toEqual(["Chat completed", "Answer needed", "Approval needed"]);
    resumeObserver();
    await observer.getByRole("link", { name: "Reply chat", exact: true })
      .getByText("Asks you a question", { exact: true }).waitFor();
    const duplicateRequest = await observer.waitForFunction(
      (known) => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length > known,
      afterForeground.length, { timeout: 500 },
    ).then(() => true, () => false);
    await page.reload();
    await waitForLive(page);
    await row.getByText("Asks you a question", { exact: true }).waitFor();
    expect(await alerts()).toEqual([]);

    // This tab gets the next completion first, but only the delayed tab can construct its alert.
    await clickRow(inbox.getByRole("link", { name: "Side chat", exact: true }), async () => page.url() === side);
    await page.evaluate(() => {
      (window as unknown as { unreadAlertFailure: { enabled: boolean } }).unreadAlertFailure.enabled = true;
    });
    const beforeFailure = (await alerts(observer)).length;
    paused = true;
    waiting.result();
    await Promise.all([question, approval.answer]);
    await page.waitForFunction(() =>
      (window as unknown as { unreadAlertFailure: { attempts: number } }).unreadAlertFailure.attempts === 1);
    resumeObserver();
    await delayedRow.getByText("New reply", { exact: true }).waitFor({ timeout: 5_000 });
    const deliveredAfterFailure = await observer.waitForFunction(
      (known) => (window as unknown as { unreadAlerts: unknown[] }).unreadAlerts.length > known,
      beforeFailure, { timeout: 1_000 },
    ).then(() => true, () => false);

    expect({ duplicate, duplicateRequest, paletteStillOpen, clearedAfterScroll, clearedAfterReconnect }).toEqual({
      duplicate: false, duplicateRequest: false, paletteStillOpen: false, clearedAfterScroll: false, clearedAfterReconnect: false,
    });
    expect({ delayedForegroundAlert, deliveredAfterFailure }).toEqual({
      delayedForegroundAlert: false, deliveredAfterFailure: true,
    });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

async function withMenuPage(run: (page: Page, project: string, server: Awaited<ReturnType<typeof startServer>>) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-menus-review-")));
  const project = join(dir, "ReviewProject");
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await mkdir(project);
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: new FakeClaude() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
    page.setDefaultTimeout(5_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await run(page, project, server);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}

function menuPalette(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  return {
    dialog,
    search: dialog.getByRole("combobox", { name: "Search commands" }),
    trigger: page.getByRole("button", { name: "Command palette", exact: true }),
    option: (name: string | RegExp) => dialog.getByRole("option", { name, exact: typeof name === "string" }),
  };
}

async function highlightedOption(search: Locator) {
  return search.evaluate((input) => {
    const active = document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
    const options = [...document.querySelectorAll(".command-option")];
    const selected = options.filter((element) => element.getAttribute("aria-selected") === "true");
    const tabbable = options.filter((element) => element.getAttribute("tabindex") === "0");
    return {
      title: active?.querySelector(".command-label")?.textContent,
      highlighted: active?.hasAttribute("data-highlighted"),
      selected: selected.length === 1 && selected[0] === active,
      tabbable: tabbable.length === 1 && tabbable[0] === active,
      background: active ? getComputedStyle(active).backgroundColor : undefined,
    };
  });
}

test("pointer exit keeps the keyboard highlight and Enter target", async () => {
  await withMenuPage(async (page) => {
    const { dialog, search, trigger, option } = menuPalette(page);
    await trigger.press("Enter");
    await search.and(page.locator(":focus")).waitFor();
    await page.keyboard.type("toggle theme");
    const toggle = option("Toggle theme");
    await search.and(page.locator(`[aria-activedescendant="${await toggle.getAttribute("id")}"]`)).waitFor();
    const selected = await highlightedOption(search);
    expect(selected).toMatchObject({ title: "Toggle theme", selected: true, tabbable: true });
    await toggle.hover();
    await page.mouse.move(4, 4);
    expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
    expect(await highlightedOption(search)).toEqual(selected);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
  });
}, 30_000);

test("live results follow ranking until the keyboard moves the highlight", async () => {
  await withMenuPage(async (page, project, server) => {
    const { dialog, search, trigger, option } = menuPalette(page);
    const peer = new WireClient(server, true);
    try {
      await peer.open();
      await peer.snapshot();
      await trigger.press("Enter");
      await search.and(page.locator(":focus")).waitFor();
      expect((await highlightedOption(search)).title).toBe("New Claude Code chat");
      await peer.command(command("session.open", { projectRoot: project, title: "Fresh arrival" }));
      await option(/^Fresh arrival/).waitFor();
      expect((await highlightedOption(search)).title).toBe("ReviewProject");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      await page.waitForURL(/#\/project\//u);

      await trigger.press("Enter");
      await search.and(page.locator(":focus")).waitFor();
      await page.keyboard.press("ArrowDown");
      expect((await highlightedOption(search)).title).toBe("Fresh arrival");
      await peer.command(command("session.open", { projectRoot: project, title: "Another arrival" }));
      await option(/^Another arrival/).waitFor();
      expect(await dialog.getByRole("option").nth(1).locator(".command-label").textContent()).toBe("Another arrival");
      expect(await highlightedOption(search)).toMatchObject({ title: "Fresh arrival", selected: true, tabbable: true });
      await page.keyboard.press("Enter");
      await page.locator(".room-header").getByRole("heading", { name: "Fresh arrival", exact: true }).waitFor();
    } finally {
      peer.socket.close();
    }
  });
}, 30_000);

test.each([["Amber", "Enter"], ["Violet", "Space"]] as const)(
  "Tab keeps %s notes selected across a new exact match and %s acts on it",
  async (query, key) => {
    await withMenuPage(async (page, project, server) => {
      const { dialog, search, trigger, option } = menuPalette(page);
      const peer = new WireClient(server, true);
      const original = `${query} notes`;
      const choice = option(new RegExp(`^${original}`));
      try {
        await peer.open();
        await peer.snapshot();
        await peer.command(command("session.open", { projectRoot: project, title: original }));
        await trigger.press("Enter");
        await search.and(page.locator(":focus")).waitFor();
        await page.keyboard.type(query);
        await choice.waitFor();
        await page.keyboard.press("Tab");
        await choice.and(page.locator(":focus")).waitFor();

        await peer.command(command("session.open", { projectRoot: project, title: query }));
        await dialog.getByRole("option").first().locator(".command-label").getByText(query, { exact: true }).waitFor();
        expect(await choice.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await highlightedOption(search)).toMatchObject({ title: original, highlighted: true, selected: true, tabbable: true });

        const currentUrl = page.url();
        await page.keyboard.press(key);
        await dialog.waitFor({ state: "hidden" });
        const surface = key === "Enter" ? page.locator(".room-header") : page.getByRole("complementary", { name: "Peek" });
        await surface.getByRole("heading", { name: original, exact: true }).waitFor();
        if (key === "Space") expect(page.url()).toBe(currentUrl);
      } finally {
        peer.socket.close();
      }
    });
  }, 30_000,
);

test("the focused theme action stays selected when the first project arrives", async () => {
  await withMenuPage(async (page, project, server) => {
    const { dialog, search, trigger, option } = menuPalette(page);
    const peer = new WireClient(server, true);
    const toggle = option("Toggle theme");
    try {
      await peer.open();
      await peer.snapshot();
      await trigger.press("Enter");
      await search.and(page.locator(":focus")).waitFor();
      // The new chats and Home come before it.
      for (let step = 0; step < 4 && (await highlightedOption(search)).title !== "Toggle theme"; step++) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Tab");
      await toggle.and(page.locator(":focus")).waitFor();

      await peer.command(command("session.open", { projectRoot: project, title: "Fresh arrival" }));
      await dialog.getByRole("option").first().locator(".command-label").getByText("ReviewProject", { exact: true }).waitFor();
      expect(await toggle.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(await highlightedOption(search)).toMatchObject({ title: "Toggle theme", highlighted: true, selected: true, tabbable: true });
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "hidden" });
      expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
      expect(page.url()).not.toContain("#/project/");
    } finally {
      peer.socket.close();
    }
  });
}, 30_000);

test("focus follows the fallback when the tabbed result leaves the displayed list", async () => {
  await withMenuPage(async (page, project, server) => {
    const { dialog, search, trigger, option } = menuPalette(page);
    const peer = new WireClient(server, true);
    try {
      await peer.open();
      await peer.snapshot();
      for (const title of ["Alpha", "Bravo", "Charlie", "Delta"]) {
        await peer.command(command("session.open", { projectRoot: project, title }));
      }
      await trigger.press("Enter");
      await search.and(page.locator(":focus")).waitFor();
      const lastTitle = await dialog.getByRole("option").nth(4).locator(".command-label").textContent();
      const last = option(new RegExp(`^${lastTitle}`));
      for (let index = 0; index < 4; index++) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Tab");
      await last.and(page.locator(":focus")).waitFor();
      await peer.command(command("session.open", { projectRoot: project, title: "Latest arrival" }));
      await last.waitFor({ state: "hidden" });
      const fallback = option("ReviewProject");
      expect(await fallback.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(await highlightedOption(search)).toMatchObject({ title: "ReviewProject", highlighted: true, selected: true, tabbable: true });
    } finally {
      peer.socket.close();
    }
  });
}, 30_000);

test("choosing the already open Peek focuses its close button", async () => {
  await withMenuPage(async (page, project) => {
    await createConversation(page, project, "Already in Peek");
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
    await page.getByRole("button", { name: "Peek at Already in Peek", exact: true }).press("Enter");
    const closePeek = page.getByRole("button", { name: "Close Peek", exact: true });
    await closePeek.and(page.locator(":focus")).waitFor();
    const { dialog, search, option } = menuPalette(page);
    await page.keyboard.press("Control+k");
    await search.and(page.locator(":focus")).waitFor();
    await page.keyboard.type("Already in Peek");
    await option(/^Already in Peek/).waitFor();
    await page.keyboard.press("Tab");
    await option(/^Already in Peek/).and(page.locator(":focus")).waitFor();
    const url = page.url();
    await page.keyboard.press("Space");
    await dialog.waitFor({ state: "hidden" });
    expect(page.url()).toBe(url);
    expect(await closePeek.evaluate((button) => button === document.activeElement)).toBe(true);
  });
}, 30_000);

test("shipped notices include the bundled positioning and ARIA libraries", async () => {
  const manifest = await Bun.file(new URL("../../../package.json", import.meta.url)).json();
  const notices = await Bun.file(new URL("../../../THIRD_PARTY_NOTICES.md", import.meta.url)).text();
  expect(manifest.files).toContain("THIRD_PARTY_NOTICES.md");
  expect(notices).toContain("Floating UI contributors");
  expect(notices).toContain("Anton Korzunov");
});

test("readable steps keep their reason and page saved output after reload at desktop and touch widths", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-steps-browser-")));
  const root = join(dir, "Handbook");
  await mkdir(root);
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const clock = new FakeClock();
  const webRoot = join(dir, "web");
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let peer: WireClient | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: clock } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    peer = new WireClient(server, true, 4000);
    const welcome = await peer.open();
    await peer.snapshot();
    const opened = await peer.command(command("session.open", { projectRoot: root, profile: welcome.chatProfiles![0]!.id,
      title: "Setup guide" }));
    const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", watchId, ...target });
    const shown = await peer.find((value): value is ChatView =>
      !(value instanceof Uint8Array) && value.type === "chat.view" && value.watchId === watchId && value.state === "ready");
    await peer.command({ ...command("chat.send", { ...target, generation: shown.generation, effort: "default", approvals: true,
      text: "Update the setup guide and check its links." }), serverLaunchId: welcome.serverLaunchId });
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.initializationResult = async () => ({ commands: [], agents: [], output_style: "default",
      available_output_styles: [], account: {}, models: [{ value: "default", displayName: "Default", description: "" }],
    });
    query.emit({ type: "system", subtype: "init", cwd: root, claude_code_version: "2.1.358", slash_commands: [] });
    query.echo(prompt);
    const call = { type: "tool_use", id: "links", name: "Bash", input: { command: "bun run docs:links", description: "Check the links in the docs" } };
    const read = { type: "tool_use", id: "read-guides", name: "Read", input: { file_path: join(root, "docs/setup.md") } };
    const output = "Exit code 1\n" + Array.from({ length: 500 }, (_, i) => "Checked reference " + (i + 1) + "\n").join("")
      + "docs/setup.md:44 → guide moved\n docs/faq.md:12 → link no longer available\nError: Two links need updating.";
    const after = { type: "tool_result", tool_use_id: call.id, is_error: true, content: output };
    const protectedRead = { type: "tool_use", id: "protected-read", name: "Read",
      input: { description: "Look up the local example settings", file_path: "local-settings.txt" } };
    const nativeId = query.options.sessionId!;
    const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
    const start = new Date(clock.now()).toISOString();
    const tools = { ...base, uuid: crypto.randomUUID(), type: "assistant" as const,
      timestamp: start, message: { id: "steps", content: [read, protectedRead, call] } };
    const results = { ...base, uuid: crypto.randomUUID(), type: "user" as const, message: { content: [
      { type: "tool_result", tool_use_id: read.id, content: "Setup instructions" }, after,
      { type: "tool_result", tool_use_id: protectedRead.id, is_error: true,
        content: "PreToolUse:Read hook error: BLOCKED: Local settings are protected." },
    ] } };
    query.emit(tools);
    const approval = query.options.canUseTool!("Bash", call.input, {
      signal: new AbortController().signal, toolUseID: call.id, requestId: crypto.randomUUID(),
    });
    const pending = await peer.find((value): value is ChatView => !(value instanceof Uint8Array) &&
      value.type === "chat.view" && !!value.approvals?.length);
    expect(pending.entries.find(({ id }) => id === "tool:links")?.tool?.command).toBe(call.input.command);
    const card = pending.approvals![0]!;
    expect(await peer.command({ ...command("approval.decide", { ...target, generation: pending.generation,
      requestId: card.id, revision: card.revision, decision: "allow_once" }), serverLaunchId: welcome.serverLaunchId }))
      .toMatchObject({ status: "applied" });
    expect(await approval).toMatchObject({ behavior: "allow" });
    query.emit(results);
    clock.advance(42_000);
    const reply = { ...base, uuid: crypto.randomUUID(), type: "assistant" as const,
      timestamp: new Date(clock.now()).toISOString(),
      message: { id: "reply", content: [{ type: "text", text: "The guide is updated. Two links still need attention." }] } };
    fake.save(nativeId, root, [{ ...results, uuid: prompt.uuid!, message: { content: prompt.message.content } }, tools, results, reply]);
    query.emit(reply);
    query.result();
    await peer.find((value): value is ChatView => !(value instanceof Uint8Array) &&
      value.type === "chat.view" && value.turn?.outcome === "completed");

    const shots = process.env.LANEHOUSE_STEP_SHOTS;
    if (shots) await mkdir(shots, { recursive: true, mode: 0o700 });
    for (const width of [1280, 390]) for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width, height: 880 }, colorScheme, hasTouch: width === 390, reducedMotion: "reduce" });
      try {
        const page = await context.newPage();
        const pairing = new URL(await pairingLink(dir));
        pairing.hash = "/chat/" + target.sessionId;
        await page.goto(pairing.href);
        await waitForLive(page);
        await page.reload();
        const group = page.locator(".work-summary").filter({ hasText: "2 steps · 1 refused" });
        await group.waitFor();
        expect(await group.getAttribute("aria-expanded")).toBe("false");
        await group.press("Enter");
        const readStep = page.locator(".tool-summary").filter({ hasText: /^Read docs\/setup\.md/u });
        await readStep.press("Enter");
        await visible(page, "Setup instructions");
        expect(await page.locator(".step-details pre:visible").allTextContents()).toEqual(["Setup instructions"]);
        await readStep.press("Enter");
        const step = page.locator(".tool-summary").filter({ hasText: "Check the links in the docs" });
        await step.getByText("Exit code 1: Error: Two links need updating.", { exact: true }).waitFor();
        expect(await step.evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(width === 390 ? 40 : 24);
        expect(await step.getAttribute("aria-expanded")).toBe("false");
        await step.press("Enter");
        await visible(page, "$ bun run docs:links");
        const open = page.getByRole("button", { name: /Open full output/u });
        await page.getByText("Your own hook refused this: BLOCKED: Local settings are protected.", { exact: true }).waitFor();
        expect(await page.locator(".step-details pre:visible").innerText()).toBe(
          "docs/setup.md:44 → guide moved\n docs/faq.md:12 → link no longer available\nError: Two links need updating.");
        if (width === 390) await expectNoPhoneOverflow(page, page.locator(".conversation-thread"));
        const docked = page.locator(".room-content.with-details > .chat-details");
        if (width === 1280) {
          await docked.waitFor();
          // The steps are below the pane's end: the messages scroll, and the wheel beside them never moves the pane.
          await page.setViewportSize({ width, height: 280 });
          const pane = page.locator(".chats-view .main");
          expect(await page.locator(".conversation-thread").evaluate((node) => {
            const step = [...node.querySelectorAll(".tool-summary")].at(-1)!;
            return step.getBoundingClientRect().bottom + node.scrollTop > innerHeight;
          })).toBe(true);
          await docked.hover();
          await page.mouse.wheel(0, 600);
          await Bun.sleep(300);
          expect(await pane.evaluate((node) => [node.scrollTop, node.scrollHeight - node.clientHeight])).toEqual([0, 0]);
          await page.setViewportSize({ width, height: 880 });
        }
        if (shots) await page.screenshot({ path: join(shots, "steps-" + width + "-" + colorScheme + ".png") });
        await open.press("Enter");
        const panel = page.getByRole("dialog", { name: "Check the links in the docs" });
        await panel.getByText("Error: Two links need updating.", { exact: false }).waitFor();
        const box = (await panel.boundingBox())!;
        const frame = (await page.locator(".room-header").boundingBox())!;
        const pane = await page.locator(".conversation").evaluate((node) => ({
          right: node.getBoundingClientRect().right,
          reserved: Number.parseFloat(getComputedStyle(node).marginRight) || 0,
        }));
        expect(box.y).toBeGreaterThanOrEqual(frame.y + frame.height - 1);
        expect(Math.abs(box.x + box.width - pane.right - pane.reserved)).toBeLessThan(1);
        if (width === 1280) {
          const details = (await docked.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(pane.right - 1);
          expect(box.x + box.width).toBeLessThanOrEqual(details.x + 1);
        }
        const centered = await panel.getByRole("button", { name: "Close output" }).evaluate((button) => {
          const box = button.getBoundingClientRect();
          const icon = button.querySelector("svg")!.getBoundingClientRect();
          return Math.abs(box.left + box.width / 2 - icon.left - icon.width / 2) < 1
            && Math.abs(box.top + box.height / 2 - icon.top - icon.height / 2) < 1;
        });
        expect(centered).toBe(true);
        if (shots) await page.screenshot({ path: join(shots, "output-" + width + "-" + colorScheme + ".png") });
        const older = panel.getByRole("button", { name: "Load earlier output" });
        await older.click();
        await panel.locator("pre").filter({ hasText: "Exit code 1" }).waitFor();
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "hidden" });
        expect(await open.evaluate((el) => document.activeElement === el)).toBe(true);
      } finally {
        await context.close();
      }
    }
  } finally {
    peer?.socket.close();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);

test("shipped notices include the installed VueUse and ohash credits", async () => {
  const notices = await Bun.file(new URL("../../../THIRD_PARTY_NOTICES.md", import.meta.url)).text();
  expect(notices).toContain("Copyright (c) 2019-PRESENT Anthony Fu<https://github.com/antfu>");
  expect(notices).toContain("Copyright (c) Pooya Parsa <pooya@pi0.io>");
});

test("opening the palette closes Settings and Escape returns to the palette trigger", async () => {
  await withMenuPage(async (page) => {
    const { dialog, search, trigger } = menuPalette(page);
    const settings = await openSettings(page);
    await settings.getByRole("button", { name: "Close Settings" }).and(page.locator(":focus")).waitFor();
    await page.keyboard.press("Control+k");
    await search.and(page.locator(":focus")).waitFor();
    await settings.waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await trigger.evaluate((button) => button === document.activeElement)).toBe(true);
  });
}, 30_000);

test("theme navigation and palette Peek keep keyboard focus on their intended controls", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-menus-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: new FakeClaude() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Palette keyboard chat");
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();

    const theme = page.getByRole("button", { name: "Settings", exact: true });
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    const radio = (name: string) => settings.getByRole("radio", { name, exact: true });
    const focus = async (control: Locator) => control.and(page.locator(":focus")).waitFor();
    await theme.press("Enter");
    await focus(settings.getByRole("button", { name: "Close Settings" }));
    await page.keyboard.press("Tab");
    await focus(radio("System"));
    await page.keyboard.press("Tab");
    await focus(radio("Graphite"));
    await page.keyboard.press("ArrowLeft");
    await focus(radio("Orchid"));
    await page.keyboard.press("Escape");
    await focus(theme);
    expect(await page.locator(".chats-view").getAttribute("data-chats-palette")).toBe("orchid");
    await theme.press("Enter");
    await page.keyboard.press("Tab");
    await focus(radio("System"));
    await page.keyboard.press("ArrowLeft");
    await focus(radio("Dark"));
    await page.keyboard.press("Escape");
    await focus(theme);
    expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
    expect(await page.evaluate(() => localStorage.getItem("lanehouse.chats.theme:v1"))).toBe('"dark"');
    await theme.press("Enter");
    await page.keyboard.press("Tab");
    await focus(radio("Dark"));
    await page.keyboard.press("Shift+Tab");
    await focus(settings.getByRole("button", { name: "Close Settings" }));
    await page.keyboard.press("Escape");
    await focus(theme);
    await settings.waitFor({ state: "hidden" });
    await page.keyboard.press("Tab");
    await focus(page.getByRole("separator", { name: "Resize projects" }));

    const trigger = page.getByRole("button", { name: "Command palette" });
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const search = palette.getByRole("combobox", { name: "Search commands" });
    const close = palette.getByRole("button", { name: "Close command palette" });
    const result = palette.getByRole("option", { name: /^Palette keyboard chat/ });
    await trigger.press("Enter");
    await focus(search);
    const options = palette.getByRole("option");
    await page.keyboard.press("ArrowDown");
    expect(await search.getAttribute("aria-activedescendant")).toBe(await options.nth(1).getAttribute("id"));
    await page.keyboard.press("Tab");
    await focus(options.nth(1));
    await page.keyboard.press("ArrowUp");
    await focus(options.first());
    await page.keyboard.press("Shift+Tab");
    await focus(search);
    await page.keyboard.type("palette keyboard");
    const resultId = await result.getAttribute("id");
    await search.and(page.locator(`[aria-activedescendant="${resultId}"]`)).waitFor();
    await page.keyboard.press("Tab");
    await focus(result);
    await page.keyboard.press("Tab");
    await focus(close);
    await page.keyboard.press("Tab");
    await focus(search);
    await page.keyboard.press("Shift+Tab");
    await focus(close);
    await page.keyboard.press("Escape");
    await focus(trigger);

    await theme.press("Control+k");
    await focus(search);
    await page.keyboard.type("palette keyboard");
    await result.waitFor();
    await page.keyboard.press("Tab");
    await focus(result);
    const openerUrl = page.url();
    await page.keyboard.press("Space");
    const peek = page.getByRole("complementary", { name: "Peek", exact: true });
    const closePeek = peek.getByRole("button", { name: "Close Peek" });
    await focus(closePeek);
    await palette.waitFor({ state: "hidden" });
    expect(page.url()).toBe(openerUrl);
    await page.keyboard.press("Control+k");
    await focus(search);
    await page.keyboard.press("Tab");
    await focus(options.first());
    await page.keyboard.press("Escape");
    await focus(closePeek);
    await page.keyboard.press("Escape");
    await peek.waitFor({ state: "hidden" });
    await focus(theme);

    await trigger.press("Enter");
    await focus(search);
    await page.keyboard.type("toggle");
    const toggle = palette.getByRole("option", { name: "Toggle theme", exact: true });
    await toggle.waitFor();
    await page.keyboard.press("Tab");
    await focus(toggle);
    await page.keyboard.press("Space");
    await focus(toggle);
    expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
    await page.keyboard.press("Shift+Tab");
    await focus(search);
    await page.keyboard.press("Enter");
    await focus(trigger);
    expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("light");
    await trigger.press("Enter");
    await focus(search);
    await page.mouse.move(4, 4);
    await page.mouse.down();
    await palette.waitFor();
    await page.mouse.up();
    await palette.waitFor({ state: "hidden" });
    await focus(trigger);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 40_000);

test("Claude questions work in the room, phone and Peek, and the first answer wins across tabs", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-question-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const holder = new FakeHolder();
  const webRoot = join(dir, "web");
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder, ...ports.range,
      commands: { claude: fake } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 880 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const answersSent: unknown[] = [];
    let disconnect = async () => {};
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      disconnect = () => socket.close();
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const frame = JSON.parse(message);
          if (frame.type === "command" && frame.op === "question.answer") answersSent.push(frame.args.reply);
        }
        upstream.send(message);
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Side conversation");
    const roomAddress = await createConversation(page, project, "Question workspace");
    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.fill("Ask me before ordering");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    for (let i = 0; i < 200 && !fake.queries.length; i++) await Bun.sleep(10);
    const query = fake.queries[0]!;
    expect(query).toBeDefined();
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe("Ask me before ordering");
    query.init();
    query.echo(prompt);
    query.emit({ type: "assistant", timestamp: "2026-12-05T08:00:00.000Z", parent_tool_use_id: null,
      message: { id: "peek-initial-reply", content: [{ type: "text", text: "I’ve drafted the order and need your choices." }] } });
    query.result();
    await page.locator(".conversation-usage > summary").getByText("Context 123 / 10,000", { exact: true }).waitFor();
    await composer.fill("Ask for my choices");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    query.echo((await query.nextPrompt())!);

    const otherTab = await context.newPage();
    otherTab.setDefaultTimeout(8_000);
    // Hold the losing tab's updated view until it has received the actual stale receipt.
    let holdView = false;
    let flushView = () => {};
    await otherTab.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      let latest: string | undefined;
      upstream.onMessage((message) => {
        if (holdView && typeof message === "string" && JSON.parse(message).type === "chat.view") latest = message;
        else socket.send(message);
      });
      flushView = () => {
        holdView = false;
        if (latest) socket.send(latest);
        latest = undefined;
      };
    });
    await otherTab.goto(roomAddress);
    await waitForLive(otherTab);

    const deck = page.locator(".question-deck");
    const otherDeck = otherTab.locator(".question-deck");
    const single = query.ask([fruitQuestion]);
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await otherDeck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await otherDeck.press("1");
    await otherTab.getByRole("textbox", { name: "Message" }).focus();
    await deck.press("Escape");
    expect(await deck.isVisible()).toBe(true);
    await deck.press("1");
    const plum = deck.getByRole("button", { name: /Plum/ });
    await plum.focus();
    await page.keyboard.press("Enter");
    expect(await plum.getAttribute("aria-pressed")).toBe("true");
    expect(answersSent).toHaveLength(0);
    const sendAnswers = deck.getByRole("button", { name: "Send answers" });
    await sendAnswers.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await single).toMatchObject({ behavior: "allow", updatedInput: {
      answers: { [fruitQuestion.question]: "Plum" },
    } });
    expect(answersSent).toHaveLength(1);
    await otherDeck.waitFor({ state: "hidden" });
    const losingNotice = otherTab.getByText("Already answered", { exact: true });
    await losingNotice.waitFor();
    await otherTab.locator(".question-record").getByText("Plum", { exact: true }).waitFor();
    await losingNotice.waitFor({ state: "hidden" });

    const preview = ("<img src=x onerror=alert(1)>\n" + "Plain text line that stays in the preview.\n".repeat(185)).padEnd(8000, "x");
    const multi = query.ask([
      { ...fruitQuestion, multiSelect: true, options: [
        { label: "Pear (Recommended)", description: "Firm and easy to pack.", preview },
        { label: "Plum", description: "A softer choice." },
        { label: "Apricot", description: "Small and ready to share." },
      ] },
      { header: "Delivery", question: "When should we deliver it?",
        options: [{ label: "Today" }, { label: "Tomorrow" }] },
      { header: "Packaging", question: "Which bag should we use?", options: [{ label: "Paper" }, { label: "Cloth" }] },
      { header: "Label", question: "What name goes on the bag?", options: [
        { label: "Office", description: "Use the address on the office order. ".repeat(30) }, { label: "Kitchen" },
      ] },
    ]);
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await clickRow(sidebar(page).getByRole("link", { name: "Side conversation", exact: true }),
      () => page.locator(".room-header").getByRole("heading", { name: "Side conversation" }).isVisible());
    await composer.fill("Stream a reply in the side room");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    for (let i = 0; i < 200 && fake.queries.length < 2; i++) await Bun.sleep(10);
    const sideQuery = fake.queries[1]!;
    const sidePrompt = (await sideQuery.nextPrompt())!;
    const native = sideQuery.options.sessionId!;
    fake.save(native, project, Array.from({ length: 140 }, (_, index) => ({
      type: "user" as const, uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: `Saved side prompt ${index}` },
    })));
    sideQuery.init();
    sideQuery.echo(sidePrompt);
    for (let index = 0; index < 55; index++) {
      sideQuery.final(`side-history-${index}`, { type: "text", text: `Earlier side reply ${index} ` + "x".repeat(1000) });
    }
    const older = page.getByRole("button", { name: "Load older messages" });
    await older.waitFor();
    const questionPeek = page.getByRole("button", { name: "Peek at Question workspace" });
    await page.locator('[data-chat-row][data-group="needs"]').and(page.getByRole("link", { name: "Question workspace" }))
      .getByText("Asks you a question", { exact: true }).waitFor();
    await questionPeek.click();
    const peek = page.getByRole("complementary", { name: "Peek" });
    await peek.getByText("Asks you a question", { exact: true }).waitFor();
    await peek.getByRole("button", { name: "Open question" }).waitFor();
    await peek.getByText("I’ve drafted the order and need your choices.", { exact: true }).waitFor();
    await page.locator(".room-header").getByRole("heading", { name: "Side conversation" }).waitFor();
    await composer.fill("A draft in the open room");
    query.emit({ type: "assistant", timestamp: "2026-12-05T08:01:00.000Z", parent_tool_use_id: null,
      message: { id: "peek-new-reply", content: [{ type: "text", text: "The order is ready to review. <draft>" }] } });
    await peek.getByText("The order is ready to review. <draft>", { exact: true }).waitFor();
    expect(await peek.locator("draft").count()).toBe(0);
    expect(await composer.inputValue()).toBe("A draft in the open room");
    await composer.fill("");
    const peekShots = fileURLToPath(new URL("../../../state/screenshots/peek/", import.meta.url));
    for (const scheme of ["Light", "Dark"] as const) {
      await page.setViewportSize({ width: 1280, height: 880 });
      await setTerminalTheme(page, scheme);
      // The theme menu is a press elsewhere, which closes the card.
      await questionPeek.click();
      await peek.getByRole("button", { name: "Open question" }).waitFor();
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 880 });
        if (width === 390) await expectNoPhoneOverflow(page, peek);
        if (process.env.LANEHOUSE_SCREENSHOTS === "1") {
          await mkdir(peekShots, { recursive: true });
          await page.screenshot({ path: join(peekShots, `peek-${width}-${scheme.toLowerCase()}.png`), animations: "disabled" });
        }
      }
    }
    await page.setViewportSize({ width: 1280, height: 880 });
    function streamSideReply(id: string, text: string) {
      sideQuery.partial({ type: "message_start", message: { id } });
      sideQuery.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      sideQuery.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    }
    streamSideReply("side-peek", "Streaming with Peek open");
    await visible(page, "Streaming with Peek open");
    expect(await peek.getByText(fruitQuestion.question, { exact: true }).count()).toBe(0);
    expect(await peek.getByRole("button", { name: "Send answers" }).count()).toBe(0);
    // A press in the room closes the card and does its own work.
    await older.click();
    await visible(page, "Saved side prompt 138");
    await peek.waitFor({ state: "hidden" });
    for (let index = 0; index < 3; index++) {
      await questionPeek.click();
      await peek.getByRole("button", { name: "Close Peek" }).click();
    }
    await questionPeek.click();
    await disconnect();
    await waitForLive(page);
    await peek.getByText("Asks you a question", { exact: true }).waitFor();
    streamSideReply("side-reconnected", "Streaming after reconnect with Peek open");
    await visible(page, "Streaming after reconnect with Peek open");
    if (process.env.LANEHOUSE_SCREENSHOTS === "1") {
      const directory = fileURLToPath(new URL("../../../state/screenshots/reconnect/", import.meta.url));
      await mkdir(directory, { recursive: true });
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 880 });
        await page.screenshot({ path: join(directory, `peek-waiting-${width}.png`), animations: "disabled" });
      }
      await page.setViewportSize({ width: 1280, height: 880 });
    }
    sideQuery.result();
    await peek.getByRole("button", { name: "Close Peek" }).click();
    await composer.fill("Draft in the side room");
    await questionPeek.click();
    await peek.getByRole("button", { name: "Open question" }).click();
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    expect(await deck.evaluate((element) => document.activeElement === element)).toBe(true);
    await deck.getByRole("button", { name: /Pear\s+Recommended/ }).click();
    expect(await deck.getByRole("button", { name: /Pear\s+Recommended/ }).getAttribute("aria-pressed")).toBe("true");
    const apricot = deck.getByRole("button", { name: /Apricot/ });
    await apricot.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await apricot.getAttribute("aria-pressed")).toBe("true");
    await deck.getByRole("textbox", { name: "Other answer" }).fill("Kiwi");
    await deck.getByText("Part of the question was shortened.").waitFor();
    expect(await page.getByRole("button", { name: "Open terminal", exact: true }).isEnabled()).toBe(true);
    await page.getByRole("button", { name: "Stop", exact: true }).click({ trial: true });

    const screenshotDir = fileURLToPath(new URL("../../../state/screenshots/working/", import.meta.url));
    if (process.env.LANEHOUSE_SCREENSHOTS === "1") await mkdir(screenshotDir, { recursive: true });
    for (const scheme of ["Light", "Dark"] as const) {
      await page.setViewportSize({ width: 1280, height: 880 });
      await setTerminalTheme(page, scheme);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 880 });
        if (process.env.LANEHOUSE_SCREENSHOTS === "1") {
          await page.screenshot({ path: join(screenshotDir, `question-deck-${width}-${scheme.toLowerCase()}.png`), animations: "disabled" });
        }
      }
    }
    await expectNoPhoneOverflow(page, deck);
    const controls = await deck.locator("button, input").evaluateAll((elements) => elements.map((element) => {
      const { width, height } = element.getBoundingClientRect();
      return { width, height };
    }));
    expect(controls.every(({ width, height }) => width >= 40 && height >= 40)).toBe(true);
    const messageBounds = (await composer.boundingBox())!;
    expect(messageBounds.y + messageBounds.height).toBeLessThanOrEqual(880);
    await deck.getByRole("button", { name: "Preview for Pear" }).click();
    const pre = deck.locator("pre");
    expect(await pre.textContent()).toBe(preview);
    expect(await pre.locator("img").count()).toBe(0);
    expect(await pre.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await expectNoPhoneOverflow(page, deck);

    await deck.getByRole("button", { name: "Next question", exact: true }).click();
    await deck.getByRole("button", { name: /Tomorrow/ }).click();
    await deck.getByRole("button", { name: "Skip", exact: true }).click();
    const otherAnswer = deck.getByRole("textbox", { name: "Other answer" });
    await otherAnswer.fill("<Kitchen>");
    await otherAnswer.press("Enter");
    expect(await otherAnswer.inputValue()).toBe("<Kitchen>");
    expect(answersSent).toHaveLength(1);
    await otherDeck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    holdView = true;
    await deck.press("Enter");
    expect(await multi).toMatchObject({ behavior: "allow", updatedInput: { answers: {
      [fruitQuestion.question]: "Pear (Recommended), Apricot, Kiwi",
      "When should we deliver it?": "Tomorrow",
      "Which bag should we use?": "[No preference]",
      "What name goes on the bag?": "<Kitchen>",
    } } });
    await deck.waitFor({ state: "hidden" });
    await otherDeck.getByRole("button", { name: "Decline", exact: true }).click();
    await otherDeck.getByRole("alert").getByText("This question is still pending.", { exact: true }).waitFor();
    expect(await otherDeck.isVisible()).toBe(true);
    flushView();
    await otherTab.getByText("Already answered", { exact: true }).waitFor();
    await otherDeck.waitFor({ state: "hidden" });
    for (const tab of [page, otherTab]) {
      const history = tab.locator(".question-record");
      await history.getByText("Pear (Recommended), Apricot, Kiwi", { exact: true }).waitFor();
      await history.getByText("<Kitchen>", { exact: true }).waitFor();
      await history.getByText("Skipped", { exact: true }).waitFor();
    }

    const declined = query.ask([fruitQuestion]);
    await deck.getByRole("button", { name: "Decline", exact: true }).click();
    expect(await declined).toMatchObject({ behavior: "deny", message: "The user declined to answer these questions." });
    await page.locator(".question-record").getByText("Declined", { exact: true }).waitFor();

    const stopped = query.ask([fruitQuestion]);
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(await stopped).toMatchObject({ behavior: "deny", interrupt: true });
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    await page.locator(".question-record").getByText("Cancelled", { exact: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 880 });
    await clickRow(sidebar(page).getByRole("link", { name: "Side conversation", exact: true }),
      () => page.locator(".room-header").getByRole("heading", { name: "Side conversation" }).isVisible());
    expect(await composer.inputValue()).toBe("Draft in the side room");
    await composer.fill("Ask while a shell opens");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    const nextQuery = sideQuery;
    const nextPrompt = (await nextQuery.nextPrompt())!;
    nextQuery.init();
    nextQuery.echo(nextPrompt);
    await visible(page, "Message sent.");
    const shellQuestion = nextQuery.ask([fruitQuestion]);
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await page.locator(".room-header").getByRole("button", { name: "Open terminal", exact: true }).click();
    await page.locator(".room-terminal").waitFor();
    await deck.getByRole("heading", { name: fruitQuestion.question }).waitFor();
    await deck.getByRole("button", { name: "Decline", exact: true }).click();
    expect(await shellQuestion).toMatchObject({ behavior: "deny" });
    nextQuery.result();
    await deck.waitFor({ state: "hidden" });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

class ApprovalClaude extends FakeClaude {
  nextQuery() { return this.liveQuery(this.queries.length); }

  approve(tool: string, input: Record<string, unknown>, subagent?: string) {
    const query = this.queries.at(-1)!;
    const toolUseID = "tool_" + crypto.randomUUID();
    query.emit({
      type: "assistant", parent_tool_use_id: subagent ? "tool_lead" : null,
      message: { id: "msg_" + toolUseID, content: [{ type: "tool_use", id: toolUseID, name: tool, input }] },
    });
    const answer = query.options.canUseTool!(tool, input, {
      signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(), agentID: subagent,
    });
    return { answer, toolUseID };
  }
}

async function withCliCompatibilityBrowser(
  check: (page: Page, project: string, fake: ApprovalClaude, setCodexReason: (reason: string) => void) => Promise<void>,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-cli-compatibility-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  let codexReason: string | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: fake, chatClock: new FakeClock(), codexChat: {
        command: "/fake/codex", env: () => ({}), unavailable: () => codexReason,
      },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1440, height: 880 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await check(page, project, fake, (reason) => { codexReason = reason; });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}

async function startCompatibilityTurn(page: Page, fake: ApprovalClaude, version: string) {
  const opening = fake.nextQuery();
  const composer = page.getByRole("textbox", { name: "Message" });
  await composer.fill("Review this request.");
  await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
  await composer.press("Enter");
  const query = await opening;
  query.initializationResult = async () => ({ commands: [], agents: [], output_style: "default",
    available_output_styles: [], account: {},
    models: [{ value: "default", displayName: "Default", description: "" }],
  });
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, claude_code_version: version, slash_commands: [] });
  query.echo((await query.nextPrompt())!);
  await visible(page, "Message sent.");
  return query;
}

test("CLI compatibility approval cards expose complete extra fields before an explicit decision", async () => {
  await withCliCompatibilityBrowser(async (page, project, fake) => {
    await createConversation(page, project, "Approval options");
    await startCompatibilityTurn(page, fake, "2.1.358");
    const input = { command: "printf sample", futureOption: { text: "<img src=x>", detail: "x".repeat(420) } };
    const command = fake.approve("Bash", input);
    let answered = false;
    void command.answer.then(() => { answered = true; });
    const card = page.locator(".approval-card");
    const extras = card.getByRole("region", { name: "New in Claude Code, not known to Lanehouse" });
    const allow = card.getByRole("button", { name: "Allow once", exact: true });
    await extras.getByText(JSON.stringify(input.futureOption), { exact: true }).waitFor();
    expect(await extras.locator("img").count()).toBe(0);
    expect(await card.getAttribute("aria-describedby")).toBe(await extras.getAttribute("id"));
    expect(await extras.evaluate((node) =>
      !!(node.compareDocumentPosition(node.closest(".approval-card")!.querySelector(".approval-actions")!) &
        Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    const shots = fileURLToPath(new URL("../../../.develop/team/shots/", import.meta.url));
    const capture = process.env.LANEHOUSE_CARD_SCREENSHOTS === "1";
    if (capture) await mkdir(shots, { recursive: true });
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 880 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await page.waitForFunction((scheme) =>
          matchMedia("(prefers-color-scheme: " + scheme + ")").matches && matchMedia("(prefers-reduced-motion: reduce)").matches,
        colorScheme);
        expect(await extras.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
        if (capture) await page.screenshot({ path: join(shots, "approval-" + width + "-" + colorScheme + ".png"),
          animations: "disabled" });
      }
    }
    expect(answered).toBe(false);
    await allow.click();
    expect(await command.answer).toMatchObject({ behavior: "allow", updatedInput: input });
    await card.waitFor({ state: "hidden" });

    for (const [tool, options, button, deny] of [
      ["Write", { file_path: "/tmp/sample", content: "file text" }, "Allow once", "Deny"],
      ["ExitPlanMode", { plan: "# Proposed plan" }, "Approve", "Keep planning"],
    ] as const) {
      const request = fake.approve(tool, { ...options, futureOption: true });
      await extras.getByText("true", { exact: true }).waitFor();
      const action = card.getByRole("button", { name: button, exact: true });
      await page.waitForFunction((text) => [...document.querySelectorAll<HTMLButtonElement>(".approval-actions button")]
        .some((element) => element.textContent?.trim() === text && !element.disabled), button);
      expect(await action.isEnabled()).toBe(true);
      await card.getByRole("button", { name: deny, exact: true }).click();
      expect(await request.answer).toMatchObject({ behavior: "deny" });
      await card.waitFor({ state: "hidden" });
    }
    const fallback = fake.approve("Bash", { command: "printf sample", opaqueOption: "\u202Ehidden" });
    await extras.getByText('"opaqueOption"', { exact: true }).waitFor();
    expect(await allow.count()).toBe(0);
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    expect(await fallback.answer).toMatchObject({ behavior: "deny" });
  });
}, 60_000);

test("CLI compatibility notice is quiet when healthy and returns for new findings or versions", async () => {
  await withCliCompatibilityBrowser(async (page, project, fake, setCodexReason) => {
    await createConversation(page, project, "Compatibility");
    let query = await startCompatibilityTurn(page, fake, "2.1.358");
    const notice = page.locator(".cli-compatibility-notice");
    const dismiss = notice.getByRole("button", { name: "Dismiss", exact: true });
    const card = page.locator(".approval-card");
    expect(await notice.count()).toBe(0);
    const observer = await page.context().newPage();
    observer.setDefaultTimeout(7_000);
    await observer.goto(page.url());
    await waitForLive(observer);
    const observerNotice = observer.locator(".cli-compatibility-notice");
    const deny = async () => {
      await card.getByRole("button", { name: "Deny", exact: true }).click();
      await card.waitFor({ state: "hidden" });
    };
    fake.approve("Bash", { command: "printf sample", futureOption: true });
    await notice.getByRole("status").filter({ hasText: /2\.1\.358.*futureOption/ }).waitFor();
    await observerNotice.getByRole("status").filter({ hasText: /futureOption/ }).waitFor();
    await dismiss.click();
    await observerNotice.waitFor({ state: "hidden" });
    await deny();
    fake.approve("Bash", { command: "printf sample", futureOption: false });
    await card.waitFor();
    expect(await notice.count()).toBe(0);
    await deny();
    await page.reload();
    await waitForLive(page);
    expect(await notice.count()).toBe(0);
    fake.approve("Bash", { command: "printf sample", anotherOption: true });
    await notice.getByRole("status").filter({ hasText: /anotherOption/ }).waitFor();
    await observerNotice.getByRole("button", { name: "Dismiss", exact: true }).click();
    await notice.waitFor({ state: "hidden" });
    await deny();
    query.result();

    await createConversation(page, project, "Updated version");
    query = await startCompatibilityTurn(page, fake, "2.1.359");
    fake.approve("Bash", { command: "printf sample", futureOption: true });
    await notice.getByRole("status").filter({ hasText: /2\.1\.359.*futureOption/ }).waitFor();
    if (process.env.LANEHOUSE_CARD_SCREENSHOTS === "1") {
      const shots = fileURLToPath(new URL("../../../.develop/team/shots/", import.meta.url));
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: join(shots, "compatibility-notice.png"), animations: "disabled" });
    }
    await dismiss.click();
    await deny();
    query.result();
    setCodexReason("Codex 0.177.4 not supported yet");
    await notice.getByRole("status").getByText("Codex 0.177.4 not supported yet").waitFor();
    await dismiss.click();
    await notice.waitFor({ state: "hidden" });
  });
}, 60_000);

const approvalReviewSizes = [
  { width: 390, height: 844 }, { width: 390, height: 664 }, { width: 390, height: 500 },
  { width: 844, height: 390 }, { width: 1440, height: 880 },
];
const longApprovalLine = "Review the sample content before approving.\n";

test.each([
  ["ExitPlanMode", { plan: "# Long plan\n\n" + (longApprovalLine + "\n").repeat(250) }, "Approve", "Keep planning"],
  ["Write", { file_path: "/tmp/sample", content: longApprovalLine.repeat(250) }, "Allow once", "Deny"],
  ["Bash", { command: "printf sample\n".repeat(180) }, "Allow once", "Deny"],
] as const)("CLI compatibility keeps fields reachable next to long %s content", async (tool, input, allow, deny) => {
  await withCliCompatibilityBrowser(async (page, project, fake) => {
    await createConversation(page, project, "Long approval review");
    await startCompatibilityTurn(page, fake, "2.1.358");
    const request = fake.approve(tool, { ...input, futureOption: "review the entire value" });
    const card = page.locator(".approval-card");
    const extras = card.getByRole("region", { name: "New in Claude Code, not known to Lanehouse" });
    const name = extras.getByText('"futureOption"', { exact: true });
    const value = extras.getByText('"review the entire value"', { exact: true });
    await value.waitFor({ state: "attached" });
    const action = card.getByRole("button", { name: allow, exact: true });
    await page.waitForFunction((label) => [...document.querySelectorAll<HTMLButtonElement>(".approval-actions button")]
      .some((button) => button.textContent?.trim() === label && !button.disabled), allow);
    const shots = fileURLToPath(new URL("../../../.develop/team/shots/", import.meta.url));
    const clippedAt: string[] = [];
    for (const size of approvalReviewSizes) {
      await page.setViewportSize(size);
      const { width, height } = size;
      const label = width + "x" + height;
      const box = await extras.boundingBox();
      if (!box?.height || !await reachableApprovalDetail(name) || !await reachableApprovalDetail(value)) clippedAt.push(label);
      if (tool === "ExitPlanMode" && (label === "390x664" || label === "1440x880") && !clippedAt.includes(label) &&
          process.env.LANEHOUSE_CARD_SCREENSHOTS === "1") {
        await mkdir(shots, { recursive: true });
        await page.screenshot({ path: join(shots, "long-plan-" + label + ".png"), animations: "disabled" });
      }
      expect(await action.isEnabled()).toBe(true);
    }
    expect(clippedAt).toEqual([]);
    await card.getByText(/Scroll to review it\./).waitFor();
    await card.getByRole("button", { name: deny, exact: true }).click();
    expect(await request.answer).toMatchObject({ behavior: "deny" });
  });
}, 60_000);

async function reachableApprovalDetail(detail: Locator) {
  return detail.evaluate((node) => {
    node.scrollIntoView({ block: "nearest" });
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= 0 || rect.top >= innerHeight) return false;
    let bottom = Math.min(innerHeight, rect.bottom);
    let top = Math.max(0, rect.top);
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY === "visible") continue;
      if (!parent.clientHeight) return false;
      const bounds = parent.getBoundingClientRect();
      const innerTop = bounds.top + parent.clientTop;
      top = Math.max(top, innerTop);
      bottom = Math.min(bottom, innerTop + parent.clientHeight);
    }
    return bottom > top;
  });
}

test("CLI compatibility warns about scrolling five long fields while keeping the short command readable", async () => {
  await withCliCompatibilityBrowser(async (page, project, fake) => {
    await createConversation(page, project, "Several approval options");
    await startCompatibilityTurn(page, fake, "2.1.358");
    await page.setViewportSize({ width: 390, height: 500 });
    const command = "printf sample";
    const additions = Object.fromEntries([1, 2, 3, 4, 5].map((n) => ["future" + n, String(n).repeat(500)]));
    const request = fake.approve("Bash", { command, ...additions });
    const card = page.locator(".approval-card");
    const summary = card.getByLabel("Command", { exact: true });
    await summary.waitFor({ state: "attached" });
    expect(await summary.textContent()).toBe(command);
    expect(await reachableApprovalDetail(summary)).toBe(true);
    await card.getByText("Scroll to review it.", { exact: true }).waitFor();
    const last = card.getByText(JSON.stringify(additions.future5), { exact: true });
    expect(await reachableApprovalDetail(last)).toBe(true);
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    expect(await request.answer).toMatchObject({ behavior: "deny" });
  });
}, 60_000);

test("/clear waits for a pending approval and keeps its row above the new session", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-approval-clear-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let peer: WireClient | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);

    const sends: Extract<Command, { op: "chat.send" }>[] = [];
    let offeredVersion: number | undefined;
    let view: ChatView | undefined;
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") return;
        const frame: ClientMessage = JSON.parse(payload);
        if (frame.type === "hello") offeredVersion = frame.version;
        if (frame.type === "command" && frame.op === "chat.send") sends.push(frame);
      });
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        const frame: ChatView = JSON.parse(payload);
        if (frame.type === "chat.view") view = frame;
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Approval then fresh session");
    expect(offeredVersion).toBe(PROTOCOL_VERSION);

    const composer = page.getByRole("textbox", { name: "Message" });
    const send = page.getByRole("button", { name: "Send", exact: true });
    await composer.fill("Ask to run a sample command.");
    await send.click();
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    await visible(page, "Message sent.");
    expect(sends[0]?.args.approvals).toBe(true);

    const input = { command: "printf sample" };
    const approval = fake.approve("Bash", input);
    const card = page.locator(".approval-card");
    await card.getByRole("heading", { name: "Approve Bash" }).waitFor();
    await composer.pressSequentially("/clear");
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    expect(await send.count()).toBe(0);

    // A tab with a stale view can still ask the server to arm a fresh session.
    const { sessionId, agentId, generation } = view!;
    peer = new WireClient(server);
    const { serverLaunchId } = await peer.open();
    await peer.snapshot();
    const refusal = await peer.command({
      ...command("chat.fresh_context", { sessionId, agentId, generation, action: "arm" }), serverLaunchId,
    });
    expect(refusal).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    const armed = page.getByText("Your next message starts a fresh session", { exact: true });
    expect(await armed.count()).toBe(0);

    await page.getByRole("listbox", { name: "Claude commands" }).waitFor();
    await composer.press("Escape");
    const allowed = page.locator('[data-approval-state="allowed"]');
    await card.getByRole("button", { name: "Allow once" }).click();
    await allowed.waitFor();
    expect(await approval.answer).toMatchObject({ behavior: "allow", updatedInput: input });
    const native = query.options.sessionId!;
    fake.save(native, project, [
      { ...prompt, uuid: prompt.uuid!, session_id: native, parent_agent_id: null },
      { type: "assistant", uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
        message: { id: "msg_" + approval.toolUseID, role: "assistant",
          content: [{ type: "tool_use", id: approval.toolUseID, name: "Bash", input }] } },
    ]);
    query.result();

    expect(await composer.inputValue()).toBe("/clear");
    await send.click();
    await armed.waitFor();
    await composer.fill("Continue in a fresh session.");
    await send.click();
    const divider = page.getByRole("separator", { name: "New session" });
    await divider.waitFor();
    const fresh = await fake.liveQuery(1);
    const freshPrompt = (await fresh.nextPrompt())!;
    expect(fresh.options.sessionId).not.toBe(native);
    expect(freshPrompt.message.content).toBe("Continue in a fresh session.");
    expect(sends[1]?.args).toMatchObject({ approvals: true, freshIntentId: expect.any(String) });
    fresh.init();
    fresh.echo(freshPrompt);
    fresh.result();

    await allowed.waitFor();
    const dividerId = await page.locator('[data-role="session_boundary"]').getAttribute("data-entry-id");
    expect(await allowed.evaluate((row, id) => {
      const boundary = document.querySelector(`[data-entry-id="${id}"]`)!;
      return !!(row.compareDocumentPosition(boundary) & Node.DOCUMENT_POSITION_FOLLOWING);
    }, dividerId)).toBe(true);
    const freshRow = page.locator('[data-role="user"]').filter({ hasText: "Continue in a fresh session." });
    expect(await freshRow.getAttribute("data-entry-id")).toMatch(/^1:/);
  } finally {
    peer?.socket.close();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

test("a plan file that changes before Approve turns the plan card into the fallback card", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-plan-change-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const plans = join(dir, "home", ".claude", "plans");
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  fake.plansDirectory = plans;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await mkdir(plans, { recursive: true });
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Plan file changes");

    await page.getByRole("textbox", { name: "Message" }).fill("Plan a small change.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    await visible(page, "Message sent.");

    // Claude Code writes its plan file, then calls ExitPlanMode with an empty input.
    const planFile = join(plans, "small-change.md");
    await Bun.write(planFile, "# Reviewed plan\n\n- Step one.");
    const writeId = "tool_" + crypto.randomUUID();
    query.emit({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_" + writeId,
      content: [{ type: "tool_use", id: writeId, name: "Write", input: { file_path: planFile, content: "x" } }] } });
    query.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: writeId, content: "ok" }] } });
    await page.locator(`[data-entry-id="tool:${writeId}"]`).waitFor();
    const approval = fake.approve("ExitPlanMode", {});
    const card = page.locator(".approval-card");
    await card.getByRole("heading", { name: "Proposed plan" }).waitFor();
    await card.getByText("Reviewed plan").waitFor();

    await Bun.write(planFile, "# Changed after review");
    await card.getByRole("button", { name: "Approve" }).click();
    await card.getByRole("heading", { name: "Approve ExitPlanMode" }).waitFor();
    await card.getByRole("button", { name: "Deny" }).waitFor();
    await card.getByText("This tool or its input cannot be reviewed here.", { exact: true }).waitFor();
    expect(await page.getByText("This approval is no longer pending.").count()).toBe(0);
    expect(await card.getByRole("button", { name: "Approve" }).count()).toBe(0);

    await card.getByRole("button", { name: "Deny" }).click();
    await page.locator('[data-approval-state="denied"]').waitFor();
    expect(await approval.answer).toMatchObject({ behavior: "deny" });
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

test("Claude approvals review exact text, page files and resolve across tabs, room and Peek", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-approval-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  const clock = new FakeClock();
  const holder = new FakeHolder();
  const webRoot = join(dir, "web");
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder, ...ports.range,
      commands: { claude: fake, chatClock: clock } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 880 } });
    const page = await context.newPage();
    page.setDefaultTimeout(7_000);
    const sent: import("@lanehouse/contracts").Command[] = [];
    let releaseDetails: (() => void) | undefined;
    let holdDetails = false;
    let holdAfterOffset = -1;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      let pages: string[] = [];
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const frame = JSON.parse(message);
          if (frame.type === "command") sent.push(frame);
        }
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        if (holdDetails && typeof message === "string" && JSON.parse(message).approvalDetail?.offset > holdAfterOffset) pages.push(message);
        else socket.send(message);
      });
      releaseDetails = () => {
        holdDetails = false;
        holdAfterOffset = -1;
        for (const detail of pages) socket.send(detail);
        pages = [];
      };
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const sideAddress = await createConversation(page, project, "Side room");
    const roomAddress = await createConversation(page, project, "Approval room");
    const composer = page.getByRole("textbox", { name: "Message" });
    const card = page.locator(".approval-card");
    const allow = card.getByRole("button", { name: "Allow once" });
    const deny = card.getByRole("button", { name: "Deny", exact: true });
    async function askFor(text: string, afterStop = false) {
      await composer.fill(text);
      const send = page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled"));
      await send.waitFor();
      // Send can take a fresh click as soon as Stop finishes. The composer still holds rapid Enter presses.
      if (afterStop) await send.click();
      else await composer.press("Enter");
      await page.getByText(text, { exact: true }).waitFor();
    }
    const opening = fake.nextQuery();
    await askFor("Ask to run a sample command.");
    const query = await opening;
    query.init();
    query.echo((await query.nextPrompt())!);
    fake.save(query.options.sessionId ?? query.options.resume!, project, []);
    await visible(page, "Message sent.");
    const send = sent.find(({ op }) => op === "chat.send");
    expect(send).toMatchObject({ args: { approvals: true } });

    const observer = await context.newPage();
    observer.setDefaultTimeout(7_000);
    let holdViews = false;
    let releaseViews: (() => void) | undefined;
    await observer.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      let last: string | undefined;
      upstream.onMessage((message) => {
        if (holdViews && typeof message === "string" && JSON.parse(message).type === "chat.view") last = message;
        else socket.send(message);
      });
      releaseViews = () => {
        holdViews = false;
        if (last) socket.send(last);
        last = undefined;
      };
    });
    await observer.goto(roomAddress);
    await waitForLive(observer);

    const screenshots = fileURLToPath(new URL("../../../state/screenshots/narrow/", import.meta.url));
    async function capture(stage: string) {
      for (const scheme of ["Light", "Dark"] as const) {
        await page.setViewportSize({ width: 1280, height: 880 });
        await setTerminalTheme(page, scheme);
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 880 });
          if (width === 390) {
            await expectNoPhoneOverflow(page, card);
            const controls = await card.locator("button").evaluateAll((elements) =>
              elements.map((element) => element.getBoundingClientRect().toJSON() as { width: number; height: number }));
            expect(controls.every(({ width, height }) => width >= 40 && height >= 40)).toBe(true);
            const bounds = (await composer.boundingBox())!;
            expect(bounds.y + bounds.height).toBeLessThanOrEqual(880);
          }
          if (process.env.LANEHOUSE_SCREENSHOTS === "1") {
            await mkdir(screenshots, { recursive: true });
            await page.screenshot({ path: join(screenshots, `${stage}-${width}-${scheme.toLowerCase()}.png`), animations: "disabled" });
          }
        }
      }
      await page.setViewportSize({ width: 1280, height: 880 });
    }

    const command = { command: "printf '%s' '<em>sample</em>'", description: "Print one literal line" };
    await composer.blur();
    const bash = fake.approve("Bash", command);
    await card.getByRole("heading", { name: "Approve Bash" }).waitFor();
    expect(await card.evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await card.locator("em").count()).toBe(0);
    expect(await card.locator("code").textContent()).toBe(command.command);
    for (let index = 0; index < 12 && !await allow.evaluate((node) => node === document.activeElement); index++) {
      await page.keyboard.press("Tab");
    }
    expect(await allow.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    expect(sent.filter(({ op }) => op === "approval.decide")).toHaveLength(0);
    await page.keyboard.press("Tab");
    expect(await deny.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    const observerCard = observer.locator(".approval-card");
    await observerCard.getByRole("heading", { name: "Approve Bash" }).waitFor();
    await capture("command");

    await observer.goto(sideAddress);
    await visible(observer, "Write a message to start the conversation.");
    await observer.getByRole("button", { name: "Peek at Approval room" }).click();
    const peek = observer.getByRole("complementary", { name: "Peek" });
    await peek.locator(".peek-approval").getByText(command.command, { exact: true }).waitFor();
    await peek.getByText("Bash", { exact: true }).waitFor();
    await observer.locator('[data-chat-row][data-group="needs"]').and(observer.getByRole("link", { name: "Approval room" })).waitFor();
    expect(await peek.getByRole("button", { name: "Deny", exact: true }).count()).toBe(0);
    await peek.getByRole("button", { name: "Open approval" }).click();
    await observerCard.getByRole("heading", { name: "Approve Bash" }).waitFor();
    expect(await observerCard.evaluate((node) => node === document.activeElement)).toBe(true);

    holdViews = true;
    await allow.click();
    expect(await bash.answer).toMatchObject({ behavior: "allow", updatedInput: command });
    await card.waitFor({ state: "hidden" });
    await observerCard.getByRole("button", { name: "Deny", exact: true }).click();
    await visible(observer, "This approval is no longer pending.");
    releaseViews!();
    for (const tab of [page, observer]) await tab.locator('[data-approval-state="allowed"]').getByText("Allowed").waitFor();

    holdDetails = true;
    holdAfterOffset = 0;
    const steps = "# Verify each item in the release checklist before publishing.\n".repeat(165);
    const longInput = { command: steps + "\n".repeat(24) + "printf '%s\\n' 'All checks complete'", description: "Review two pages of command text" };
    const long = fake.approve("Bash", longInput);
    await card.getByText(`Reading command… ${CHAT_APPROVAL_PAGE_UNITS} / ${longInput.command.length}`).waitFor();
    expect(await allow.isDisabled()).toBe(true);
    expect(await card.getByRole("button").allTextContents()).toEqual(["Allow once", "Deny"]);
    await capture("long-command-reading");
    releaseDetails!();
    await card.getByText("Full command loaded. Scroll to review it.").waitFor();
    await card.getByText("Contains 24 blank lines in a row.", { exact: true }).waitFor();
    const fullCommand = card.getByLabel("Command", { exact: true });
    expect(await fullCommand.textContent()).toBe(longInput.command);
    await capture("long-command-complete");
    await page.setViewportSize({ width: 390, height: 880 });
    await fullCommand.focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => (document.activeElement?.scrollTop ?? 0) > 0);
    await page.keyboard.press("Tab");
    expect(await allow.evaluate((node) => node.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press("Space");
    expect(await long.answer).toMatchObject({ behavior: "allow", updatedInput: longInput });
    await card.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1280, height: 880 });

    const fetch = fake.approve("WebFetch", { url: "https://example.invalid/preview", prompt: "<b>Find the heading</b>" });
    await card.getByRole("heading", { name: "Approve WebFetch" }).waitFor();
    await card.getByText("https://example.invalid/preview", { exact: true }).waitFor();
    await card.getByText("<b>Find the heading</b>", { exact: true }).waitFor();
    expect(await card.locator("a, b").count()).toBe(0);
    await deny.click();
    expect(await fetch.answer).toMatchObject({ behavior: "deny" });
    query.emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [
      { type: "tool_result", tool_use_id: fetch.toolUseID, is_error: true, content: "The user declined this tool call." },
    ] } });
    const deniedRow = page.locator(".conversation-tool").filter({ has: page.locator('[data-approval-state="denied"]') });
    await deniedRow.getByText("Failed", { exact: true }).waitFor();
    if (process.env.LANEHOUSE_SCREENSHOTS === "1") {
      await setTerminalTheme(page, "Light");
      await deniedRow.screenshot({ path: join(screenshots, "denied-failed.png"), animations: "disabled" });
    }

    const cdp = await context.newCDPSession(page);
    await composer.focus();
    await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
    holdDetails = true;
    const emoji = "👨‍👩‍👧";
    const notes = "# Preview checklist\n\nReview the proposed path.\nRead the entire file before allowing the write.\n\n";
    const line = "Sample entry for the paginated review. This line is intentionally long to test wrapping. ";
    const prefix = (notes + line.repeat(100)).slice(0, 8190).padEnd(8190, " ");
    const content = prefix + emoji + "\n" + line.repeat(120) + "\nlast line";
    const writeInput = { file_path: join(project, "preview.txt"), content };
    const write = fake.approve("Write", writeInput);
    await card.getByText(/Reading file text/).waitFor();
    expect(await composer.evaluate((node) => node === document.activeElement)).toBe(true);
    await cdp.send("Input.imeSetComposition", { text: "日本", selectionStart: 2, selectionEnd: 2 });
    expect(await composer.inputValue()).toBe("日本");
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    expect(await allow.isDisabled()).toBe(true);
    await capture("write-reading");
    releaseDetails!();
    await card.getByText("All file text loaded. Scroll to review it.").waitFor();
    expect(await allow.isEnabled()).toBe(true);
    expect(await card.getByLabel("File content", { exact: true }).textContent()).toBe(content);
    await capture("write-complete");
    await allow.click();
    expect(await write.answer).toMatchObject({ behavior: "allow", updatedInput: writeInput });
    await card.waitFor({ state: "hidden" });

    const editInput = { file_path: writeInput.file_path, old_string: "last line", new_string: "new line", replace_all: true };
    const search = page.getByPlaceholder("Search chats");
    await search.focus();
    await page.keyboard.type("zz");
    const edit = fake.approve("Edit", editInput);
    await card.getByRole("heading", { name: "Approve Edit" }).waitFor();
    expect(await search.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.type("q");
    expect(await search.inputValue()).toBe("zzq");
    await search.fill("");
    await card.getByText("All file text loaded.", { exact: true }).waitFor();
    const currentText = card.getByLabel("Current text", { exact: true });
    expect(await currentText.textContent()).toBe("last line");
    expect(await card.getByLabel("Replacement text", { exact: true }).textContent()).toBe("new line");
    await currentText.evaluate((node) => { node.style.maxBlockSize = "1px"; });
    await card.getByText("All file text loaded. Scroll to review it.", { exact: true }).waitFor();
    await currentText.evaluate((node) => { node.style.removeProperty("max-block-size"); });
    await card.getByText("All file text loaded.", { exact: true }).waitFor();
    await allow.click();
    expect(await edit.answer).toMatchObject({ behavior: "allow", updatedInput: editInput });
    await card.waitFor({ state: "hidden" });

    const unknownTool = fake.approve("ExampleTool", { example: "unsupported" });
    await card.getByText("This tool or its input cannot be reviewed here.").waitFor();
    await card.getByText("Stop cancels this approval.").waitFor();
    expect(await allow.count()).toBe(0);
    await page.locator(".room-header").getByRole("button", { name: "Open terminal", exact: true }).click();
    await page.locator(".room-terminal").waitFor();
    expect(await deny.isEnabled()).toBe(true);
    await capture("not-reviewable");
    await deny.click();
    expect(await unknownTool.answer).toMatchObject({ behavior: "deny" });
    await card.waitFor({ state: "hidden" });

    const child = fake.approve("Write", { file_path: writeInput.file_path, content: "From a child" }, "child_1");
    await card.getByText("Requested by a subagent.").waitFor();
    query.result();
    await card.waitFor({ state: "hidden" });
    await visible(page, "Subagent tool declined because the main turn ended.");
    await page.locator('[data-approval-state="cancelled"]').waitFor();
    expect(await child.answer).toMatchObject({ behavior: "deny", interrupt: true });

    await askFor("Ask for a command I can stop.");
    query.echo((await query.nextPrompt())!);
    await visible(page, "Message sent.");
    const stopped = fake.approve("Bash", command);
    await card.getByRole("heading", { name: "Approve Bash" }).waitFor();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    expect(await stopped.answer).toMatchObject({ behavior: "deny", interrupt: true });
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    await card.waitFor({ state: "hidden" });

  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);

test("new Claude and Codex chats show their command menus before either sends a message", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-first-commands-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const state = join(dir, "fake-codex.json");
  const fake = new FakeClaude();
  const commands = [
    { name: "workbench:review", description: "Review changes in this folder" },
    { name: "workbench:write-notes", description: "Draft a concise summary" },
  ];
  fake.onUserProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: commands });
  fake.onProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: ["builtin"] });
  const shots = process.env.LANEHOUSE_FIRST_COMMANDS_SCREENSHOTS;
  const ports = await reserveTestPorts();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await writeFile(state + ".skills", JSON.stringify({
      [project]: commands.map((command) => ({ ...command, enabled: true, path: join(project, command.name, "SKILL.md") })),
    }));
    if (shots) await mkdir(shots, { recursive: true, mode: 0o700 });
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: fake, chatClock: new FakeClock(), codexChat: {
        command: process.execPath, args: [fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
        env: () => ({ FAKE_STATE: state }), unavailable: () => undefined,
      },
    } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 }, colorScheme: "light", reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    let holdReady = true;
    let releaseReady: (() => void) | undefined;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        const frame: ServerMessage | undefined = typeof message === "string" ? JSON.parse(message) : undefined;
        if (holdReady && frame?.type === "chat.view" && frame.state === "ready") releaseReady = () => socket.send(message);
        else socket.send(message);
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    for (const agent of ["Claude", "Codex"] as const) {
      await page.setViewportSize({ width: 1280, height: 880 });
      await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
      await openNewChatDialog(page);
      const dialog = page.getByRole("dialog", { name: "New chat" });
      if (agent === "Codex") await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
      await dialog.getByLabel("Folder", { exact: true }).fill(project);
      await dialog.getByLabel("Name", { exact: true }).fill(agent + " chat");
      await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
      const box = page.getByRole("textbox", { name: "Message" });
      const menu = page.getByRole("listbox", { name: agent === "Claude" ? "Claude commands" : "Codex skills", exact: true });
      if (agent === "Claude") {
        await visible(page, "Loading conversation…");
        await box.pressSequentially("/work");
        expect(await box.inputValue()).toBe("/work");
        expect(await menu.count()).toBe(0);
        holdReady = false;
        releaseReady?.();
        await visible(page, "Write a message to start the conversation.");
        await menu.getByRole("option", { name: /workbench:review/ }).waitFor();
      } else {
        await visible(page, "Write a message to start the conversation.");
      }
      for (const theme of ["Light", "Dark"] as const) {
        await page.setViewportSize({ width: 1280, height: 880 });
        await setTerminalTheme(page, theme);
        await box.fill("");
        await box.pressSequentially("/");
        await menu.getByRole("option", { name: /workbench:review/ }).waitFor();
        const form = page.locator(".conversation-composer");
        if (shots) await page.screenshot({
          path: join(shots, `${agent.toLowerCase()}-1280-${theme.toLowerCase()}.png`), animations: "disabled",
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await menu.getByRole("option", { name: /workbench:review/ }).waitFor();
        await expectNoPhoneOverflow(page, form);
        if (shots) await page.screenshot({
          path: join(shots, `${agent.toLowerCase()}-390-${theme.toLowerCase()}.png`), animations: "disabled",
        });
      }
      if (agent === "Claude") {
        await visible(page, "This project's own commands show after the first message.");
      } else {
        expect(await menu.getByRole("option", { name: /\/(help|clear)/ }).count()).toBe(0);
        await menu.getByRole("option", { name: /workbench:review/ }).click();
        expect(await box.inputValue()).toBe("/workbench:review ");
        await box.fill("/review");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await visible(page, "This command is available in the command-line app. Your draft was kept.");
        expect(await box.inputValue()).toBe("/review");
      }
    }
    expect(fake.queries).toHaveLength(0);
    expect(fakeRecords(state, "thread")).toHaveLength(0);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

test("Claude command completion selects with keyboard and tap and preserves manual refusals", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-slash-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const rows = [
    { name: "kit:auto-research", description: "Distinctive catalog description 9k4", argumentHint: "<research goal>" },
    { name: "kit:automate", description: "Automation example" },
    { name: "resume", description: "Resume a previous session" },
  ];
  fake.onUserProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: rows });
  fake.onProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: ["builtin"] });
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 880 }, hasTouch: true });
    const page = await context.newPage();
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openNewChatDialog(page);
    const picker = page.getByRole("dialog", { name: "New chat" });
    await picker.getByLabel("Folder").fill(project);
    await picker.getByLabel("Name", { exact: true }).fill("Slash catalog");
    await picker.getByRole("button", { name: "Start chat", exact: true }).click();

    const composer = page.getByRole("textbox", { name: "Message" });
    await composer.waitFor();
    const menu = page.getByRole("listbox", { name: "Claude commands" });
    const option = page.getByRole("option", { name: /kit:auto-research/ });
    const send = page.getByRole("button", { name: "Send", exact: true });
    const form = page.locator(".conversation-composer");
    await form.locator(".model-mode-trigger:enabled").waitFor({ timeout: 5_000 });
    page.setDefaultTimeout(8_000);
    const shots = join(dir, "command-screenshots");
    await mkdir(shots, { mode: 0o700 });

    await composer.fill("/src/a.ts");
    expect(await menu.count()).toBe(0);
    await composer.fill("");
    await composer.dispatchEvent("compositionstart");
    await page.keyboard.insertText("/kit:au");
    expect(await menu.count()).toBe(0);
    await composer.dispatchEvent("compositionend");
    await menu.waitFor();
    await composer.press("Escape");
    expect(await composer.inputValue()).toBe("/kit:au");
    await composer.fill("");
    await page.keyboard.type("/kit:au");
    await option.waitFor();
    expect(await composer.inputValue()).toBe("/kit:au");
    const optionId = await option.getAttribute("id");
    await composer.pressSequentially("to-");
    expect(await option.getAttribute("id")).toBe(optionId);
    for (let step = 0; step < 3; step++) await composer.press("Backspace");
    await composer.dispatchEvent("compositionstart");
    expect(await send.isDisabled()).toBe(true);
    await composer.dispatchEvent("compositionend");
    expect(await page.getByRole("option", { name: /resume/ }).count()).toBe(0);
    await composer.press("ArrowDown");
    expect(await page.getByRole("option", { name: /kit:automate/ }).getAttribute("aria-selected")).toBe("true");
    await composer.press("ArrowUp");
    for (const scheme of ["Light", "Dark"] as const) {
      await setTerminalTheme(page, scheme);
      // The theme menu takes focus. Restore the leading-token edit for the screenshot.
      if (!await menu.isVisible()) {
        await composer.press("ArrowLeft");
        await composer.press("ArrowRight");
      }
      await option.waitFor();
      await page.screenshot({ path: join(shots, `commands-1280-${scheme.toLowerCase()}.png`), animations: "disabled" });
    }

    await composer.dispatchEvent("keydown", { key: "Enter", repeat: true });
    expect(await composer.inputValue()).toBe("/kit:au");
    expect(fake.queries).toHaveLength(0);
    await composer.press("Enter");
    await composer.waitFor();
    expect(await composer.inputValue()).toBe("/kit:auto-research ");
    expect(fake.queries).toHaveLength(0);
    await visible(page, "<research goal>");
    await page.keyboard.insertText("keyboard argument");
    const opening = Promise.withResolvers<import("../../server/test/fake-claude.ts").FakeQuery>();
    fake.onQuery = opening.resolve;
    await send.click();
    const query = await opening.promise;
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe("/kit:auto-research keyboard argument");
    query.emit({ type: "system", subtype: "commands_changed", commands: rows });
    query.init();
    query.echo(prompt);
    query.result();
    await composer.waitFor();
    await visible(page, "Message sent.");

    await composer.fill("/login");
    await send.click();
    await form.getByRole("status").filter({ hasText: "This command is available in the command-line app. Your draft was kept." }).waitFor();
    expect(await composer.inputValue()).toBe("/login");

    await composer.fill("");
    for (const scheme of ["Light", "Dark"] as const) {
      await page.setViewportSize({ width: 1280, height: 880 });
      await setTerminalTheme(page, scheme);
      await page.setViewportSize({ width: 390, height: 740 });
      await composer.tap();
      await composer.pressSequentially("/kit:au");
      await option.waitFor();
      await expectNoPhoneOverflow(page, form);
      expect(await send.isVisible()).toBe(true);
      await page.screenshot({ path: join(shots, `commands-390-${scheme.toLowerCase()}.png`), animations: "disabled" });
      if (scheme === "Light") {
        await composer.press("Tab");
        expect(await composer.inputValue()).toBe("/kit:auto-research ");
        await composer.fill("");
      }
    }
    await option.tap();
    expect(await composer.inputValue()).toBe("/kit:auto-research ");
    await page.keyboard.insertText("touch argument");
    await send.tap();
    const tapped = (await query.nextPrompt())!;
    expect(tapped.message.content).toBe("/kit:auto-research touch argument");
    query.echo(tapped);
    query.result();
    await visible(page, "Message sent.");
    expect(JSON.stringify(await browserStorage(page))).not.toContain("Distinctive catalog description 9k4");
    const native = query.options.sessionId!;
    const saved = Array.from({ length: 135 }, (_, index) => ({
      type: "user" as const, uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
      message: { role: "user", content: `Prior session row ${index}` },
    }));
    fake.save(native, project, saved);

    await composer.fill("/clear extra");
    await send.click();
    await visible(page, "Use /clear, /reset, or /new without arguments.");
    expect(await composer.inputValue()).toBe("/clear extra");
    await composer.fill("");
    await composer.pressSequentially("/reset");
    const clear = page.getByRole("option", { name: /\/clear/ });
    await clear.click();
    expect(await composer.inputValue()).toBe("/clear ");
    await send.click();
    const armed = page.getByText("Your next message starts a fresh session", { exact: true });
    await armed.waitFor();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await armed.waitFor({ state: "hidden" });
    await composer.fill("");
    await composer.pressSequentially("/new");
    if (await menu.isVisible()) await composer.press("Escape");
    await send.click();
    await armed.waitFor();

    await composer.fill("/kit:auto-research new context");
    const opened = Promise.withResolvers<typeof query>();
    fake.onQuery = opened.resolve;
    await send.click();
    const fresh = await opened.promise;
    const freshPrompt = (await fresh.nextPrompt())!;
    expect(freshPrompt.message.content).toBe("/kit:auto-research new context");
    expect(fresh.options.sessionId).not.toBe(native);
    const divider = page.locator("[data-role='session_boundary']").getByText("New session", { exact: true });
    await divider.waitFor();
    const pending = page.getByText("/kit:auto-research new context", { exact: true });
    await pending.first().waitFor();
    expect(await pending.count()).toBe(1);
    fresh.init();
    fresh.echo(freshPrompt);
    fresh.result();
    const older = page.getByRole("button", { name: "Load older messages" });
    await older.click();
    await page.getByText(/^Prior session row [0-9]+$/).first().waitFor();
    expect(await page.locator("[data-role='session_boundary']").count()).toBe(1);
    expect(await divider.evaluate((row) => row.compareDocumentPosition(
      document.querySelector("[data-role='user']:last-child")!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();

  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a quiet Claude menu keeps plugin matches after Refresh commands", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-quiet-menu-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const clock = new FakeClock();
  fake.onProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: ["builtin"] });
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: { claude: fake, chatClock: clock } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Quiet command list");
    const composer = page.getByRole("textbox", { name: "Message" });
    const menu = page.getByRole("listbox", { name: "Claude commands" });
    await composer.pressSequentially("/bu");
    await menu.getByRole("option", { name: "/builtin", exact: true }).waitFor();
    const coldHint = await page.getByText("Commands from plugins and this project show after the first message.", { exact: true }).isVisible();

    await composer.fill("Load project commands.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const query = await fake.liveQuery(0);
    query.emit({ type: "system", subtype: "init", cwd: project, slash_commands: ["builtin", "plugin:review"] });
    query.echo((await query.nextPrompt())!);
    query.result();
    await visible(page, "Message sent.");
    await composer.pressSequentially("/plugin:re");
    const match = menu.getByRole("option", { name: "/plugin:review", exact: true });
    await match.waitFor();

    clock.advance(600_001);
    const refresh = page.getByRole("button", { name: "Refresh commands", exact: true });
    await refresh.click();
    await (await fake.probe(1)).nextPrompt();
    await visible(page, "Commands from plugins and this project update when the chat next runs.");
    await match.waitFor();
    await composer.fill("Use ");
    await composer.press("End");
    await composer.pressSequentially("/plugin:re");
    await match.waitFor();
    await composer.fill("Use ");
    await composer.press("End");
    await composer.pressSequentially("/no-match");
    await menu.waitFor({ state: "hidden" });
    expect(coldHint).toBe(true);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 45_000);

async function withSlashComposer(run: (
  page: Page, box: Locator, menu: Locator, fake: FakeClaude, sends: string[], releaseCatalog: () => Promise<void>,
) => Promise<void>, holdCatalog = false) {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-slash-caret-"));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const rows = [
    { name: "review", argumentHint: "<topic>" }, { name: "review-more" },
    { name: "other", description: "Unique wording" }, { name: "resume" },
    ...["mcp", "config", "effort", "output-style", "rename", "agents"].map((name) => ({ name })),
    ...Array.from({ length: 20 }, (_, index) => ({ name: "reference-" + index })),
  ];
  const catalogGate = Promise.withResolvers<void>();
  if (!holdCatalog) catalogGate.resolve();
  fake.onProbe = (query) => {
    void catalogGate.promise.then(() =>
      query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: rows }));
  };
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 }, hasTouch: true });
    page.setDefaultTimeout(5_000);
    const sends: string[] = [];
    const catalogReady = Promise.withResolvers<void>();
    page.on("websocket", (socket) => {
      socket.on("framesent", ({ payload }) => {
        if (typeof payload !== "string") return;
        const frame = JSON.parse(payload);
        if (frame.op === "chat.send" || frame.op?.startsWith("chat.queue")) sends.push(frame.op);
      });
      socket.on("framereceived", ({ payload }) => {
        const frame = JSON.parse(typeof payload === "string" ? payload : payload.toString());
        if (frame.type === "chat.commands" && frame.state === "ready") catalogReady.resolve();
      });
    });
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Command editing");
    await page.locator(".conversation-composer .model-mode-trigger:enabled").waitFor();
    await run(page, page.getByRole("textbox", { name: "Message", exact: true }),
      page.getByRole("listbox", { name: "Claude commands" }), fake, sends, async () => {
        catalogGate.resolve();
        await catalogReady.promise;
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      });
  } finally {
    catalogGate.resolve();
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}

test.each([
  { width: 390, height: 508, open: "typing" },
  { width: 390, height: 508, open: "tap" },
  { width: 1280, height: 600, open: "typing" },
  { width: 1280, height: 600, open: "tap" },
] as const)("slash review keeps a long draft visible at $width x $height when opening by $open", async ({ width, height, open }) => {
  await withSlashComposer(async (page, box, menu) => {
    await page.setViewportSize({ width, height });
    const prefix = Array.from({ length: 13 }, (_, index) => "Draft line " + (index + 1)).join("\n") + "\nUse ";
    await box.fill(prefix + (open === "tap" ? "/re" : ""));
    if (open === "tap") {
      await box.evaluate((node: HTMLTextAreaElement) => {
        node.setSelectionRange(0, 0);
        node.dispatchEvent(new Event("select", { bubbles: true }));
      });
      await menu.waitFor({ state: "hidden" });
      const y = await box.evaluate((node: HTMLTextAreaElement) => {
        node.scrollTop = node.scrollHeight;
        return 0.5 + parseFloat(getComputedStyle(node).paddingTop) +
          13.5 * parseFloat(getComputedStyle(node).lineHeight) - node.scrollTop;
      });
      await box.tap({ position: { x: 120, y } });
    } else {
      await box.pressSequentially("/");
    }
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    const field = await box.evaluate((node: HTMLTextAreaElement) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const line = parseFloat(style.lineHeight);
      const row = node.value.slice(0, node.selectionStart).split("\n").length;
      const caret = rect.top + parseFloat(style.paddingTop) + (row - 1) * line - node.scrollTop;
      return { row, caret, line, top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    expect(field.row).toBe(14);
    const header = (await page.locator(".room-header").boundingBox())!;
    const send = (await page.getByRole("button", { name: "Send", exact: true }).boundingBox())!;
    expect(header.y).toBeGreaterThanOrEqual(0);
    expect(send.y + send.height).toBeLessThanOrEqual(height);
    expect(field.caret).toBeGreaterThanOrEqual(field.top - 1);
    expect(field.caret + field.line).toBeLessThanOrEqual(Math.min(field.bottom + 1, height));
    await box.press("Escape");
    await menu.waitFor({ state: "hidden" });
    expect((await box.boundingBox())!.height).toBeGreaterThan(field.height);
  });
}, 45_000);

test("slash review Tab and Shift leave an unfinished word alone", async () => {
  await withSlashComposer(async (page, box, menu) => {
    await box.fill("Use /re");
    await box.evaluate((node) => {
      const before = document.createElement("button");
      before.type = "button";
      node.closest("form")!.before(before);
      before.focus();
    });
    await menu.waitFor({ state: "hidden" });
    await page.keyboard.press("Tab");
    expect(await box.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Shift");
    const choices = await menu.count();
    await page.keyboard.press("Tab");
    expect(await box.inputValue()).toBe("Use /re");
    expect(choices).toBe(0);
    expect(await box.evaluate((node) => node === document.activeElement)).toBe(false);
  });
}, 45_000);

test("slash review walking past a lone slash leaves the arrows free", async () => {
  await withSlashComposer(async (_page, box, menu) => {
    await box.fill("one\nx /\nthree");
    await box.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(3, 3));
    await box.press("ArrowDown");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(7);
    expect(await menu.count()).toBe(0);
    await box.press("ArrowDown");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBeGreaterThan(8);
    await box.press("ArrowUp");
    await box.press("Backspace");
    await box.pressSequentially("/");
    await menu.waitFor();
  });
}, 45_000);

test("slash review excludes management commands in the middle even at the end", async () => {
  await withSlashComposer(async (_page, box, menu) => {
    await box.pressSequentially("/mcp");
    await menu.getByRole("option", { name: "/mcp", exact: true }).waitFor();
    for (const name of ["mcp", "config", "effort", "output-style", "rename", "agents"]) {
      await box.fill("Use ");
      await box.pressSequentially("/" + name);
      expect(await menu.count(), name).toBe(0);
    }
  });
}, 45_000);

test.each(["paste", "insert"] as const)("slash review %s leaves the list closed until typing", async (edit) => {
  await withSlashComposer(async (page, box, menu) => {
    await box.focus();
    if (edit === "paste") {
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.evaluate(() => navigator.clipboard.writeText("Use /re"));
      await box.press("ControlOrMeta+v");
    } else {
      await page.keyboard.insertText("Use /re");
    }
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "Use /re");
    expect(await menu.count()).toBe(0);
    await box.pressSequentially("v");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
  });
}, 45_000);

test("slash review undo and redo leave the list closed", async () => {
  await withSlashComposer(async (_page, box, menu) => {
    await box.fill("Use /re  today");
    await box.press("Home");
    for (let step = 0; step < 7; step++) await box.press("ArrowRight");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    await box.press("Tab");
    expect(await box.inputValue()).toBe("Use /review  today");
    await box.press("ControlOrMeta+z");
    expect(await box.inputValue()).toBe("Use /re  today");
    const undo = await menu.count();
    await box.press("ControlOrMeta+Shift+z");
    expect(await box.inputValue()).toBe("Use /review  today");
    expect([undo, await menu.count()]).toEqual([0, 0]);
    await box.press("ArrowLeft");
    await box.pressSequentially("w");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
  });
}, 45_000);

test("slash review the Message textarea advertises the listbox before it opens", async () => {
  await withSlashComposer(async (_page, box, menu) => {
    expect(await menu.count()).toBe(0);
    expect(await box.getAttribute("aria-haspopup")).toBe("listbox");
  });
}, 45_000);

test("slash caret completion keeps both lines and both words editable with browser undo", async () => {
  await withSlashComposer(async (page, box, menu, fake) => {
    await box.fill("Use /review\nThen ");
    await box.press("ArrowUp");
    expect(await menu.count()).toBe(0);
    await box.press("ControlOrMeta+End");
    await box.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(node.value.length, node.value.length));
    await page.keyboard.type("/rev");
    const review = menu.getByRole("option", { name: "/review", exact: true });
    await review.waitFor();
    expect(await box.inputValue()).toBe("Use /review\nThen /rev");
    expect(await box.evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await box.getAttribute("aria-controls")).toBe(await menu.getAttribute("id"));
    expect(await box.getAttribute("aria-autocomplete")).toBe("list");
    expect(await box.getAttribute("aria-activedescendant")).toBe(await review.getAttribute("id"));
    await box.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await box.press("ArrowLeft");
    expect(await menu.count()).toBe(0);
    await box.press("Home");
    await page.keyboard.type("Again ");
    await box.press("End");
    expect(await menu.count()).toBe(0);
    await page.keyboard.type("i");
    await review.waitFor();
    await box.press("Tab");
    expect(await box.inputValue()).toBe("Use /review\nAgain Then /review ");
    await box.press("ControlOrMeta+z");
    expect(await box.inputValue()).toBe("Use /review\nAgain Then /revi");
    await box.fill("Use /review\nThen /revi  next");
    await box.press("Home");
    for (let step = 0; step < 8; step++) await box.press("ArrowRight");
    await review.waitFor();
    await box.press("Shift+ArrowRight");
    await menu.waitFor({ state: "hidden" });
    await box.press("ArrowLeft");
    await review.waitFor();
    await box.press("Enter");
    expect(await box.inputValue()).toBe("Use /review\nThen /review  next");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe("Use /review\nThen /review".length);
    expect(fake.queries).toHaveLength(0);
  });
}, 45_000);

test("slash caret navigation across a complete word stays closed when the catalog arrives", async () => {
  await withSlashComposer(async (page, box, menu, _fake, _sends, releaseCatalog) => {
    await box.fill("Use /review next");
    await box.press("Home");
    for (let step = 0; step < 8; step++) await box.press("ArrowRight");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(8);
    await releaseCatalog();
    expect(await menu.count()).toBe(0);
    await page.keyboard.type("i");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
  }, true);
}, 45_000);

test("slash caret Escape leaves a second identical word eligible for completion", async () => {
  await withSlashComposer(async (page, box, menu) => {
    const option = menu.getByRole("option", { name: "/review", exact: true });
    await box.pressSequentially("Use /re");
    await option.waitFor();
    await box.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await page.keyboard.type(" /re");
    await option.waitFor();
    await box.press("Tab");
    expect(await box.inputValue()).toBe("Use /re /review ");
    await box.press("Home");
    for (let step = 0; step < 6; step++) await box.press("ArrowRight");
    expect(await menu.count()).toBe(0);
  });
}, 45_000);

test("slash caret menu leaves Shift+ArrowUp to select text in the editor", async () => {
  await withSlashComposer(async (_page, box, menu) => {
    await box.fill("Earlier\nUse ");
    await box.pressSequentially("/re");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    await box.press("Shift+ArrowUp");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart < node.selectionEnd)).toBe(true);
    await menu.waitFor({ state: "hidden" });
  });
}, 45_000);

test("slash caret menu with a match does not send on modified Enter", async () => {
  await withSlashComposer(async (_page, box, menu, fake, sends) => {
    await box.pressSequentially("Use /re");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    await box.press("ControlOrMeta+Enter");
    expect(await box.inputValue()).toBe("Use /re");
    expect(sends).toEqual([]);
    expect(fake.queries).toHaveLength(0);
  });
}, 45_000);

test.each(["middle", "leading"] as const)("slash caret matching filters middle words and Enter sends the %s unmatched draft once", async (location) => {
  await withSlashComposer(async (page, box, menu, fake, sends) => {
    await box.pressSequentially("Use /re");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    for (const word of ["/clear", "/reset", "/new", "/help", "/resume", "a/b", "and/or", "1/2", "12/31/26", "/usr/bin", "https://x", "/unique"]) {
      await box.fill("Use ");
      await box.pressSequentially(word);
      expect(await menu.count(), word).toBe(0);
    }
    const text = location === "middle" ? "Use /unique" : "/unmatched";
    if (location === "leading") {
      await box.fill("");
      await box.pressSequentially("/unique");
      await menu.getByRole("option", { name: /\/other/ }).waitFor();
    }
    await box.fill("");
    await box.pressSequentially(text);
    if (location === "leading") await visible(page, "No matching commands.");
    await page.getByRole("button", { name: "Send", exact: true }).and(page.locator(":enabled")).waitFor();
    await box.press("Enter");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    expect(prompt.message.content).toBe(text);
    query.init();
    query.echo(prompt);
    query.result();
    await visible(page, "Message sent.");
    expect(sends).toEqual(["chat.send"]);
  });
}, 45_000);

test("slash caret suggestions wait for IME and keep the phone editor in view", async () => {
  await withSlashComposer(async (page, box, menu, fake) => {
    await page.setViewportSize({ width: 390, height: 508 });
    await box.fill("One line");
    await box.press("Shift+Enter");
    await box.dispatchEvent("compositionstart");
    await page.keyboard.insertText("Use /re");
    await box.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    expect(await menu.count()).toBe(0);
    expect(fake.queries).toHaveLength(0);
    await box.dispatchEvent("compositionend");
    const option = menu.getByRole("option", { name: "/review", exact: true });
    await option.waitFor();
    expect(await box.inputValue()).toBe("One line\nUse /re");
    const editor = (await box.boundingBox())!;
    const list = (await menu.boundingBox())!;
    expect(editor.y).toBeGreaterThanOrEqual(list.y + list.height);
    expect(editor.y + editor.height).toBeLessThanOrEqual(508);
    await expectNoPhoneOverflow(page, page.locator(".conversation-composer"));
    await option.tap();
    expect(await box.inputValue()).toBe("One line\nUse /review ");
    expect(await page.getByText("<topic>", { exact: true }).count()).toBe(0);
  });
}, 45_000);

test("slash caret replacement falls back to the model and respects the draft limit", async () => {
  await withSlashComposer(async (page, box, menu) => {
    const review = menu.getByRole("option", { name: "/review", exact: true });
    await box.pressSequentially("Use /re");
    await review.waitFor();
    await page.evaluate(() => { document.execCommand = () => false; });
    await box.press("Enter");
    expect(await box.inputValue()).toBe("Use /review ");
    expect(await box.page().locator(".composer-count").textContent()).toMatch(/^12 \/ /u);
    await box.press("Space");
    expect(await box.inputValue()).toBe("Use /review  ");
    const long = "x".repeat(15_996) + " /re";
    await box.fill(long.slice(0, -3));
    await box.pressSequentially("/re");
    await review.waitFor();
    await box.press("Tab");
    expect(await box.inputValue()).toBe(long);
  });
}, 45_000);

test("an approval arriving with the slash menu open preserves the draft and keyboard focus", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-approval-slash-browser-")));
  const project = await mkdtemp(join(dir, "project-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new ApprovalClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await createConversation(page, project, "Approval and slash commands");

    const composer = page.getByRole("textbox", { name: "Message" });
    const send = page.getByRole("button", { name: "Send", exact: true });
    await composer.fill("Ask for approval.");
    await send.click();
    const query = await fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.emit({ type: "system", subtype: "commands_changed", commands: [{ name: "review" }, { name: "review-status" }] });
    await visible(page, "Message sent.");

    const menu = page.getByRole("listbox", { name: "Claude commands" });
    await composer.pressSequentially("/rev");
    await visible(page, "Claude updates this list when it loads command changes.");
    await menu.getByRole("option", { name: "/review", exact: true }).waitFor();
    expect(await composer.evaluate((node) => node === document.activeElement)).toBe(true);

    fake.approve("Bash", { command: "printf sample" });
    const card = page.locator(".approval-card");
    await card.getByRole("heading", { name: "Approve Bash" }).waitFor();
    expect(await menu.isVisible()).toBe(true);
    expect(await composer.inputValue()).toBe("/rev");
    expect(await composer.evaluate((node) => node === document.activeElement)).toBe(true);

    await page.keyboard.press("ArrowDown");
    expect(await menu.getByRole("option", { name: "/review-status" }).getAttribute("aria-selected")).toBe("true");
    const deny = card.getByRole("button", { name: "Deny" });
    const allow = card.getByRole("button", { name: "Allow once" });
    // Text is typed while a reply runs, so Stop is the first stop on the way back.
    await page.keyboard.press("Shift+Tab");
    expect(await page.locator(".turn-stop").evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    expect(await deny.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Shift+Tab");
    expect(await allow.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Tab");
    expect(await deny.evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await composer.inputValue()).toBe("/rev");
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a standalone chat queues messages while Claude works, shares the queue across tabs and reloads, and runs the survivor", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-queue-browser-")));
  const project = await mkdtemp(join(dir, "plain-folder-"));
  const webRoot = join(dir, "web");
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: { claude: fake } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1280, height: 880 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const room = await createConversation(page, project, "Queue chat");
    const composer = page.locator(".conversation-composer textarea");
    await composer.fill("First message");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    const first = (await query.nextPrompt())!;
    query.init();
    query.echo(first);
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();

    // Claude is working: Enter and the Queue button queue the next messages.
    await composer.fill("Second message");
    // Queue opens once Claude has the first prompt (no longer Pending).
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.composer-button[data-mode="queue"]')?.disabled === false);
    await composer.press("Enter");
    const strip = page.getByRole("region", { name: "Queued messages", exact: true });
    await strip.getByText("Queued · 1").waitFor();
    expect(await composer.inputValue()).toBe("");
    await composer.fill("Third message");
    await page.getByRole("button", { name: "Queue message", exact: true }).click();
    await strip.getByText("Queued · 2").waitFor();
    expect(await strip.locator(".queue-text").allTextContents()).toEqual(["Second message", "Third message"]);

    // A second tab, and a reload of it, show the same server queue.
    const other = await context.newPage();
    other.setDefaultTimeout(5_000);
    await other.goto(room);
    const otherStrip = other.getByRole("region", { name: "Queued messages", exact: true });
    await otherStrip.getByText("Queued · 2").waitFor();
    await other.reload();
    await otherStrip.getByText("Queued · 2").waitFor();
    await otherStrip.getByRole("button", { name: "Remove queued message 1", exact: true }).click();
    await strip.getByText("Queued · 1").waitFor();
    expect(await strip.locator(".queue-text").allTextContents()).toEqual(["Third message"]);

    // The reply ends; the survivor starts as a normal turn and the strip goes away.
    const next = query.nextPrompt();
    query.final("msg_first", { type: "text", text: "First reply" });
    query.result();
    const third = (await next)!;
    expect(third.message.content).toBe("Third message");
    query.echo(third);
    query.final("msg_third", { type: "text", text: "Third reply" });
    query.result();
    await visible(page, "Third reply");
    await strip.waitFor({ state: "detached" });
    await otherStrip.waitFor({ state: "detached" });
    const prompts = await page.locator(".conversation-prompt").allTextContents();
    expect(prompts).toEqual(["First message", "Third message"]);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

// A terminal kept across a room switch takes a theme changed in another room when it comes back.
test("a kept terminal comes back in the theme chosen while it was away", async () => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-kept-theme-")));
  const webRoot = join(stateDir, "web");
  const ports = await reserveTestPorts();
  const holder = new FakeHolder();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await copyTestWeb(webRoot);
    server = await startServer({ stateDir, webRoot, holder, ...ports.range });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(stateDir));
    await waitForLive(page);
    const terminal = page.locator(".room-terminal");
    const colors = () => terminal.evaluate((room) => {
      const xterm = room.querySelector(".xterm")!;
      return {
        background: getComputedStyle(xterm.querySelector(".xterm-scrollable-element")!).backgroundColor,
        foreground: getComputedStyle(xterm.querySelector(".xterm-rows")!).color,
      };
    });
    await createSession(page, stateDir, "Kept shell");
    await visible(page, "You have control");
    const kept = new URL(page.url()).hash;
    await setTerminalTheme(page, "Light");
    await createSession(page, stateDir, "Other shell");
    await visible(page, "You have control");
    await setTerminalTheme(page, "Dark");
    const fresh = await colors();
    await page.evaluate((hash) => { location.hash = hash; }, kept);
    await page.locator(".room-header").getByRole("heading", { name: "Kept shell" }).waitFor();
    await visible(page, "You have control");
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await colors()).toEqual(fresh);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 30_000);
