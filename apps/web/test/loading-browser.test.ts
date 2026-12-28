import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { pairingLink, visible , openNewChatDialog, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let webRoot: string | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-loading-web-"));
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

async function openChat(page: Page, folder?: string, title?: string) {
  await openNewChatDialog(page);
  const dialog = page.getByRole("dialog", { name: "New chat" });
  if (folder) await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  if (title) await dialog.getByLabel("Name", { exact: true }).fill(title);
  await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
  await visible(page, "Write a message to start the conversation.");
}

async function withChat(fake: FakeClaude, clock: FakeClock, run: (page: Page) => Promise<void>, inProject = false) {
  if (!webRoot) throw new Error("Browser test build is unavailable");
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-loading-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      // About loading, not the new-chat default: a new chat keeps Claude Code's own settings.
      commands: { claude: fake, chatClock: clock, claudeChatDefaults: {} } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
    page.setDefaultTimeout(4_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await openChat(page, folder);
    if (inProject) {
      await page.getByRole("navigation", { name: "Projects" }).getByRole("button", { name: "Chat folder", exact: true }).click();
      await page.waitForURL(/#\/project\//);
      await openChat(page, undefined, "Loading project chat");
      await page.locator(".room-header").getByRole("heading", { name: "Loading project chat" }).waitFor();
    }
    await run(page);
  } finally {
    await browser?.close();
    await server?.stop();
    ports?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

test("the open picker keeps modes usable while models arrive after init", async () => {
  const fake = new FakeClaude();
  const metadata = Promise.withResolvers<Array<{ value: string; displayName: string }>>();
  fake.onProbe = (query) => {
    const frames = query[Symbol.asyncIterator].bind(query);
    Object.assign(query, {
      supportedModels: () => metadata.promise,
      // Returning the SDK iterator closes its query, so init must leave it open for metadata.
      async *[Symbol.asyncIterator]() {
        try { yield* { [Symbol.asyncIterator]: frames }; }
        finally { if (!query.closed) query.exit(); }
      },
    });
    query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: ["review"] });
  };
  await withChat(fake, new FakeClock(), async (page) => {
    await fake.probe(0);
    const trigger = page.getByRole("button", { name: /^Model and mode:/ });
    const menu = page.getByRole("menu", { name: "Model and mode" });
    await trigger.click();
    await menu.getByText("Loading models…", { exact: true }).waitFor();
    await menu.getByRole("menuitemradio", { name: "Plan", exact: true }).click();
    await page.getByRole("button", { name: "Model and mode: Claude Code's setting · Plan" }).waitFor();
    // A pick leaves the menu open, still loading, with Plan checked and focused.
    const plan = menu.getByRole("menuitemradio", { name: "Plan", exact: true, checked: true });
    await plan.and(page.locator(":focus")).waitFor();
    await menu.getByText("Loading models…", { exact: true }).waitFor();
    // The models arrive into the open menu; the choice and the focus stay put.
    metadata.resolve([{ value: "claude-sonnet-5-5", displayName: "Sonnet 5.5" }]);
    await menu.getByRole("menuitemradio", { name: "Sonnet 5.5", exact: true }).waitFor();
    expect(await menu.getByText("Loading models…", { exact: true }).count()).toBe(0);
    expect(await menu.getByText("Models unavailable", { exact: true }).count()).toBe(0);
    await plan.and(page.locator(":focus")).waitFor();
    await menu.getByRole("menuitemradio", { name: "Sonnet 5.5", exact: true }).click();
    await page.getByRole("button", { name: "Model and mode: Sonnet 5.5 · Plan" }).waitFor();
    await menu.getByRole("menuitemradio", { name: "Sonnet 5.5", exact: true, checked: true }).waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await trigger.and(page.locator(":focus")).waitFor();
  });
}, 30_000);

const verbs = /^(Pondering|Brewing|Untangling|Mulling)…$/;

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(text);
  await composer.press("Enter");
}

function conversationBounds(page: Page) {
  return page.locator(".conversation-thread, .conversation-composer").evaluateAll((elements) =>
    elements.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }));
}

test("standalone activity follows delivery, elapsed time, streaming, completion and failure", async () => {
  const fake = new FakeClaude();
  // Isolate the activity row from the existing context summary that may appear on completion.
  fake.onQuery = (query) => { query.getContextUsage = async () => ({ maxTokens: 0, totalTokens: 0 }); };
  await withChat(fake, new FakeClock(), async (page) => {
    await page.clock.install();
    const activity = page.locator("[data-turn-activity]");
    await send(page, "Show activity");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    await activity.getByText("Sending…", { exact: true }).waitFor();
    expect(await page.getByText("Sending…", { exact: true }).count()).toBe(1);
    expect(await activity.getByRole("status").textContent()).toBe("Sending…");
    const elapsed = activity.locator("time");
    await elapsed.waitFor();
    const firstTime = await elapsed.textContent();
    await page.clock.fastForward(5_000);
    expect(await elapsed.textContent()).not.toBe(firstTime);

    query.init();
    query.echo(prompt);
    const generic = activity.getByText(verbs);
    await generic.waitFor();
    const firstVerb = await generic.textContent();
    const bounds = await conversationBounds(page);
    await page.clock.fastForward(4_000);
    expect(await generic.textContent()).not.toBe(firstVerb);
    expect(await conversationBounds(page)).toEqual(bounds);

    query.final("work", { type: "tool_use", id: "tool-activity", name: "Read", input: { file_path: "fixture.txt" } });
    await activity.getByText("Running Read…", { exact: true }).waitFor();
    expect(await activity.getByRole("status").textContent()).toBe("Running a tool");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const readStep = page.locator('.conversation-tool').filter({ hasText: "fixture.txt" }).first();
    const icon = readStep.locator(".tool-icon");
    expect(await icon.getAttribute("data-lamp-status")).toBe("working");
    expect(await icon.evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
    const iconPosition = () => icon.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      const parent = node.parentElement!.getBoundingClientRect();
      return { x: x - parent.x, y: y - parent.y, width, height };
    });
    const runningIcon = await iconPosition();
    query.final("next-work", { type: "tool_use", id: "tool-next", name: "Glob", input: { pattern: "*.txt" } });
    await activity.getByText("Running Glob…", { exact: true }).waitFor();
    expect(await activity.getByRole("status").textContent()).toBe("Running a tool");
    query.emit({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "tool-activity", content: "Fixture" },
      { type: "tool_result", tool_use_id: "tool-next", content: "fixture.txt" },
    ] } });
    await readStep.locator(".tool-icon.lucide-file-text").waitFor();
    expect(await iconPosition()).toEqual(runningIcon);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    query.partial({ type: "message_start", message: { id: "draft-reply" } });
    query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "First reply" } });
    await activity.getByText("Writing reply…", { exact: true }).waitFor();
    expect(await conversationBounds(page)).toEqual(bounds);
    query.result();
    await activity.waitFor({ state: "hidden" });
    expect(await conversationBounds(page)).toEqual(bounds);

    await send(page, "Fail this turn");
    query.echo((await query.nextPrompt())!);
    await generic.waitFor();
    query.result(true);
    await activity.waitFor({ state: "hidden" });
    await visible(page, "The last reply could not finish.");
  });
}, 30_000);

test("project chat activity is static with reduced motion and clears on Stop", async () => {
  const fake = new FakeClaude();
  await withChat(fake, new FakeClock(), async (page) => {
    await page.setViewportSize({ width: 390, height: 880 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.clock.install();
    const activity = page.locator("[data-turn-activity]");
    await send(page, "Wait for an answer");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    await activity.getByText("Sending…", { exact: true }).waitFor();
    query.init();
    query.echo(prompt);
    const generic = activity.getByText(verbs);
    await generic.waitFor();
    const firstVerb = await generic.textContent();
    await page.clock.fastForward(8_000);
    expect(await generic.textContent()).toBe(firstVerb);
    const spinner = activity.locator("[aria-hidden='true']").first();
    expect(await spinner.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

    const choice = query.ask([{
      question: "Pick a fixture", header: "Fixture", multiSelect: false,
      options: [{ label: "One", description: "First fixture" }, { label: "Two", description: "Second fixture" }],
    }]);
    await activity.getByText("Waiting for you", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await activity.waitFor({ state: "hidden" });
    expect(await choice).toMatchObject({ behavior: "deny", interrupt: true });
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
    expect(await activity.count()).toBe(0);
  }, true);
}, 30_000);

test("the picker reports unavailable after the model discovery deadline", async () => {
  const fake = new FakeClaude();
  const clock = new FakeClock();
  const metadata = Promise.withResolvers<never>();
  fake.onProbe = (query) => {
    Object.assign(query, { supportedModels: () => metadata.promise });
    query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, slash_commands: ["review"] });
  };
  await withChat(fake, clock, async (page) => {
    const probe = await fake.probe(0);
    await page.getByRole("button", { name: /^Model and mode:/ }).click();
    const menu = page.getByRole("menu", { name: "Model and mode" });
    await menu.getByText("Loading models…", { exact: true }).waitFor();
    clock.advance(25_000);
    await menu.getByText("Models unavailable", { exact: true }).waitFor();
    expect(await menu.getByText("Loading models…", { exact: true }).count()).toBe(0);
    expect(await menu.getByRole("menuitemradio", { name: "Plan", exact: true }).isEnabled()).toBe(true);
    expect(probe.closed).toBe(true);
  });
}, 30_000);
