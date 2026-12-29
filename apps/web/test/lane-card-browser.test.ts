import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command, settle } from "../../server/test/wire-client.ts";
import { openNewLaneDialog, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The Start a lane card in a real browser, on the fake Claude and Codex.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
beforeEach(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-lane-card-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-lane-card-browser-");
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
}, 60_000);
afterEach(async () => {
  await browser?.close();
  await world.tearDown();
  await rm(web, { recursive: true, force: true });
});

async function leadChat() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Start a lane for the bell.", "Here is the lane. Check the task, then start it.");
  await world.setLead(lead, null);
  return lead;
}

async function draft(lead: Chat, ...args: string[]) {
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "draft", "--role", "build", ...args], io)).toBe(EXIT.ok);
}

async function open(title: string): Promise<Page> {
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
  page.setDefaultTimeout(8_000);
  await page.goto(await pairingLink(world.dir));
  await sidebar(page).getByRole("link", { name: title, exact: true }).click();
  await page.getByRole("region", { name: "Chat", exact: true }).getByRole("textbox", { name: "Message", exact: true }).waitFor();
  return page;
}

const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));

type Box = { x: number; y: number; width: number; height: number };

test("the user edits the lead's Codex card; a failed start keeps it; then it gives way to the lane's row", async () => {
  const lead = await leadChat();
  const page = await open("Lead");
  // It arrives in the open room, at the end of the thread.
  await draft(lead, "--agent", "codex", "--message", "Fix the bell");
  const card = page.getByRole("form", { name: "Start a lane" });
  const task = card.getByRole("textbox", { name: "Task" });
  await task.waitFor();
  expect(await task.inputValue()).toBe("Fix the bell");
  expect(await card.getByLabel("Mode", { exact: true }).inputValue()).toBe("default");
  expect(await card.getByRole("radio", { name: /^New, from main at [0-9a-f]{7}$/ }).isChecked()).toBe(true);
  await task.fill("Fix the bell, with a test");

  world.codexReason = "Codex not found";
  await card.getByText("Codex not found", { exact: true }).waitFor();
  await card.getByRole("button", { name: "Start lane" }).click();
  await card.getByRole("alert").getByText("Could not start the lane: Codex not found. Your fields are kept; fix it and press Start lane again.").waitFor();
  expect(await task.inputValue()).toBe("Fix the bell, with a test");
  expect(await card.getByRole("radio", { name: /^Codex/ }).isChecked()).toBe(true);
  expect(await lanes()).toEqual([]);

  world.codexReason = undefined;
  await card.getByLabel("Mode", { exact: true }).selectOption("bypass");
  await card.getByRole("button", { name: "Start lane" }).click();
  await page.locator("[data-lane-row]").getByText("Fix the bell, with a test").waitFor();
  await card.waitFor({ state: "detached" });
  const [lane] = await lanes();
  expect(lane).toMatchObject({ parentAgentId: lead.agentId, role: "build", title: "Fix the bell, with a test" });
  const settings = await world.wire(async (_peer, _launchId, rows) =>
    rows.flatMap((row) => row.entity === "session" && row.value.id === lane!.sessionId ? [row.value.chatSettings] : []));
  expect(settings[0]?.mode).toBe("bypass");
}, 60_000);

const newLane = (page: Page) => page.getByRole("dialog", { name: /^New lane in / });

const codexEfforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const ultraHint = "Thinks the most, and hands parts of the work to helpers by itself.";
const persistentHint = "Keeps working on long tasks.";
const unavailableHint = "Codex also offers “future-level”, which this version of Lanehouse cannot use yet.";

async function screenshotEffort(page: Page, surface: Locator, name: string) {
  const directory = process.env.LANEHOUSE_SMOKE_SCREENSHOTS;
  if (directory) await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 880 });
      await surface.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
      expect(await surface.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (directory) await page.screenshot({ path: join(directory, `${name}-${width}-${theme}.png`), animations: "disabled" });
    }
  }
}

test("Codex effort fits the chat menu and New lane on a phone, with the same available choices", async () => {
  const levels = (values: string[]) => values.map((reasoningEffort) => ({ reasoningEffort }));
  await writeFile(join(world.dir, "codex-models.json"), JSON.stringify([
    { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, supportedReasoningEfforts: levels(codexEfforts) },
    { id: "gpt-6-luna", displayName: "GPT-6-Luna", supportedReasoningEfforts: levels(["low", "future-level"]) },
  ]));
  await leadChat();
  await world.wire(async (peer) => {
    expect((await peer.command(command("session.open", {
      projectRoot: world.root, profile: "codex-chat", title: "Codex effort", mode: "default",
    }))).status).toBe("applied");
  }, true);
  const page = await open("Codex effort");
  const fixtureNotice = page.locator(".cli-compatibility-notice").getByRole("button", { name: "Dismiss", exact: true });
  if (await fixtureNotice.isVisible()) await fixtureNotice.click();
  await page.getByRole("button", { name: /^Model and mode:/ }).click();
  const menu = page.getByRole("menu", { name: "Model and mode" });
  await menu.waitFor();
  await menu.getByRole("menuitemradio", { name: "GPT-6.3-Astra", exact: true }).click();
  const row = menu.getByRole("group", { name: "Effort for GPT-6.3-Astra", exact: true });
  await row.waitFor();
  const items = row.getByRole("menuitemradio");
  expect((await items.allTextContents()).map((text) => text.trim())).toEqual([
    "Default", "Low", "Medium", "High", "X-high", "Max", "Ultra", "Persistent",
  ]);
  await page.setViewportSize({ width: 390, height: 880 });
  const ultra = row.getByRole("menuitemradio", { name: "Ultra" });
  const persistent = row.getByRole("menuitemradio", { name: "Persistent" });
  await ultra.click();
  await menu.getByText(ultraHint, { exact: true }).waitFor();
  const boxes = await items.evaluateAll((nodes) => nodes.map((node) => {
    const { top, width, height } = node.getBoundingClientRect();
    return { top, width, height };
  }));
  expect(boxes.every(({ width, height }) => width >= 24 && height >= 24)).toBe(true);
  const wrap = boxes.findIndex(({ top }) => top > boxes[0]!.top);
  expect(wrap).toBeGreaterThan(0);
  await items.nth(wrap - 1).focus();
  await page.keyboard.press("ArrowRight");
  await items.nth(wrap).and(page.locator(":focus")).waitFor();
  await page.keyboard.press("ArrowLeft");
  await items.nth(wrap - 1).and(page.locator(":focus")).waitFor();
  await persistent.click();
  await menu.getByText(persistentHint, { exact: true }).waitFor();
  await ultra.click();
  await menu.getByText(ultraHint, { exact: true }).waitFor();
  await screenshotEffort(page, menu, "chat-effort");
  await menu.getByRole("menuitemradio", { name: "GPT-6-Luna", exact: true }).click();
  await menu.getByText(unavailableHint, { exact: true }).waitFor();
  expect(await menu.getByRole("menuitemradio", { name: /Ultra|Persistent|future-level/u }).count()).toBe(0);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });

  await page.setViewportSize({ width: 1280, height: 880 });
  await openNewLaneDialog(page);
  const card = newLane(page);
  await card.getByRole("radio", { name: "Codex", exact: true }).check();
  const model = card.getByRole("combobox", { name: "Model", exact: true });
  const effort = card.getByRole("combobox", { name: "Effort", exact: true });
  await model.selectOption("gpt-6-luna");
  await card.getByText(unavailableHint, { exact: true }).waitFor();
  expect(await effort.locator("option").evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value)))
    .toEqual(["default", "low"]);
  await model.selectOption("gpt-6.3-astra");
  expect(await effort.locator("option").evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value)))
    .toEqual(["default", ...codexEfforts]);
  await effort.selectOption("ultra");
  await card.getByText(ultraHint, { exact: true }).waitFor();
  await effort.selectOption("persistent");
  await card.getByText(persistentHint, { exact: true }).waitFor();
  await card.getByRole("textbox", { name: "Task" }).fill("Check how the model and effort reach this lane.");
  await screenshotEffort(page, card, "new-lane-effort");
  await card.getByRole("button", { name: "Start lane" }).click();
  await card.waitFor({ state: "detached" });
  const [lane] = await lanes();
  const settings = await world.wire(async (_peer, _launchId, rows) =>
    rows.flatMap((row) => row.entity === "session" && row.value.id === lane!.sessionId ? [row.value.chatSettings] : []));
  expect(settings[0]).toMatchObject({ model: "gpt-6.3-astra", effort: "persistent" });
}, 60_000);

test("capacity refusal keeps the chat message and New lane fields with the same retry advice", async () => {
  await leadChat();
  for (let index = 0; index < 12; index++) {
    const chat = await world.openChat(`Working ${index}`);
    await world.wire(async (peer, serverLaunchId) => {
      const { generation } = await world.view(peer, chat);
      const before = world.fake.queries.length;
      const send = command("chat.send", { ...chat, generation, text: "Keep working", effort: "default", approvals: true });
      expect(await peer.command({ ...send, serverLaunchId })).toMatchObject({ status: "accepted" });
      const query = await world.fake.liveQuery(before);
      query.init();
      query.echo((await query.nextPrompt())!);
      expect(await settle(peer, send.commandId)).toMatchObject({ status: "applied" });
    });
  }
  const page = await open("Lead");
  const words = "12 chats are working or waiting for you. Try again when one is done.";
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Keep this message");
  await composer.press("Enter");
  await page.locator(".composer-actions").getByText(words, { exact: true }).waitFor();
  expect(await composer.inputValue()).toBe("Keep this message");

  await openNewLaneDialog(page);
  const dialog = newLane(page);
  const task = dialog.getByRole("textbox", { name: "Task" });
  await task.fill("Keep this lane task");
  await dialog.getByRole("button", { name: "Start lane" }).click();
  await dialog.getByRole("alert").getByText(words, { exact: true }).waitFor();
  expect(await task.inputValue()).toBe("Keep this lane task");
  expect(await lanes()).toEqual([]);
}, 60_000);

async function fromPalette(page: Page) {
  await page.getByRole("button", { name: "Command palette" }).click();
  await page.getByRole("combobox", { name: "Search commands" }).fill("New lane");
  await page.getByRole("option", { name: /^New lane in / }).click();
}

test("the reason of a failed start scrolls into view on a draft in the conversation, with another draft under it", async () => {
  const lead = await leadChat();
  await draft(lead, "--agent", "codex", "--message", "Fix the bell");
  await draft(lead, "--message", "The next one");
  const page = await open("Lead");
  await page.setViewportSize({ width: 390, height: 600 });
  const card = page.getByRole("form", { name: "Start a lane" }).first();
  world.codexReason = "Codex not found";
  await card.getByText("Codex not found", { exact: true }).waitFor();
  // Start lane at the lower edge of the conversation, so the reason under it lands below that edge.
  await card.getByRole("button", { name: "Start lane" }).evaluate((button: HTMLElement) => {
    button.scrollIntoView({ block: "end" });
    button.click();
  });
  const reason = card.getByRole("alert");
  await reason.waitFor();
  await page.waitForFunction((line) => {
    const { left, top, bottom } = line!.getBoundingClientRect();
    return [top + 2, bottom - 4].every((y) => line!.contains(document.elementFromPoint(left + 30, y)));
  }, await reason.elementHandle());
}, 60_000);

test("New lane from the palette: a dialog closed by mistake keeps the text, Cancel clears it, and Start opens the lane's chat", async () => {
  await leadChat();
  const other = await world.openChat("Other");
  await world.say(other, "hi");
  const page = await open("Other");
  const dialog = newLane(page);
  const task = dialog.getByRole("textbox", { name: "Task" });
  await fromPalette(page);
  await task.waitFor();
  expect(await task.evaluate((field) => field === document.activeElement)).toBe(true);
  expect(await dialog.getByLabel("Mode", { exact: true }).inputValue()).toBe("bypass");
  const shots = process.env.LANEHOUSE_ACCESS_SHOTS;
  if (shots) await page.screenshot({ path: join(shots, "lane-mode.png"), animations: "disabled" });
  expect(await dialog.getByRole("button", { name: "Start lane" }).isDisabled()).toBe(true);
  await page.keyboard.type("Say hello");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await fromPalette(page);
  expect(await task.inputValue()).toBe("Say hello");
  await page.mouse.click(5, 5);
  await dialog.waitFor({ state: "detached" });
  await fromPalette(page);
  expect(await task.inputValue()).toBe("Say hello");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  await fromPalette(page);
  expect(await task.inputValue()).toBe("");
  await task.fill("Say hello");
  await dialog.getByRole("button", { name: "Start lane" }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("heading", { name: /^Say hello/u }).waitFor();
  const [lane] = await lanes();
  expect(lane).toMatchObject({ role: "build", title: "Say hello" });
  expect(new URL(page.url()).hash).toBe(`#/chat/${lane!.sessionId}`);
}, 60_000);

test("New lane stays in the + menu while Lanes is open and the lead's thread shows only its own drafts", async () => {
  const lead = await leadChat();
  await draft(lead, "--message", "Not this one");
  const page = await open("Lead");
  const card = page.getByRole("form", { name: "Start a lane" });
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.waitFor({ state: "detached" });
  expect(await page.getByRole("heading", { name: "Lead", exact: true }).evaluate((title) => title === document.activeElement)).toBe(true);
  expect((await world.wire((peer) => world.view(peer, lead))).laneDrafts).toBeUndefined();

  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  expect(await page.locator(".room-header").getByRole("button", { name: "New lane", exact: true }).count()).toBe(0);
  const plus = page.getByRole("button", { name: "New chat", exact: true }).first();
  await openNewLaneDialog(page);
  const task = newLane(page).getByRole("textbox", { name: "Task" });
  await task.fill("Half a thought");
  await page.keyboard.press("Escape");
  await newLane(page).waitFor({ state: "detached" });
  expect(await plus.evaluate((button) => button === document.activeElement)).toBe(true);
  expect(await card.count()).toBe(0);

  await openNewLaneDialog(page);
  await task.waitFor();
  expect(await task.inputValue()).toBe("Half a thought");
  expect(await task.evaluate((field) => field === document.activeElement)).toBe(true);
  await page.keyboard.press("Escape");
  await newLane(page).waitFor({ state: "detached" });
  expect(await plus.evaluate((button) => button === document.activeElement)).toBe(true);
}, 60_000);

test("a failed start stays in the dialog; one that fails after the dialog was closed says so in the page", async () => {
  await leadChat();
  const page = await open("Lead");
  const dialog = newLane(page);
  await openNewLaneDialog(page);
  await dialog.getByRole("textbox", { name: "Task" }).fill("Fix the bell");
  await dialog.getByRole("radio", { name: "Codex" }).check();
  world.codexReason = "Codex not found";
  await dialog.getByText("Codex not found", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Start lane" }).click();
  await dialog.getByRole("alert").getByText(/^Could not start the lane: Codex not found\./u).waitFor();
  // The start and Escape in one step, so the answer always comes after the dialog is gone.
  await dialog.getByRole("button", { name: "Start lane" }).evaluate((button: HTMLElement) => {
    button.click();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await dialog.waitFor({ state: "detached" });
  await page.getByRole("region", { name: "Chat", exact: true }).getByRole("alert").getByText(/^Could not start the lane: Codex not found\./u).waitFor();
  expect(await lanes()).toEqual([]);

  // One that starts after the dialog was closed leaves you where you are.
  world.codexReason = undefined;
  const address = page.url();
  await openNewLaneDialog(page);
  await dialog.getByRole("radio", { name: "Claude" }).check();
  await dialog.getByRole("button", { name: "Start lane" }).evaluate((button: HTMLElement) => {
    button.click();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await dialog.waitFor({ state: "detached" });
  await sidebar(page).getByRole("link", { name: "Fix the bell", exact: true }).waitFor();
  // The form is empty again once the page has had the answer.
  await openNewLaneDialog(page);
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".new-lane textarea")?.value === "");
  expect(page.url()).toBe(address);
}, 60_000);

test("a project without a lead offers no New lane, in its chat, the + menu or the palette", async () => {
  const chat = await world.openChat("Plain");
  await world.say(chat, "hi");
  const page = await open("Plain");
  await page.getByRole("button", { name: "Open terminal", exact: true }).waitFor();
  expect(await page.getByRole("button", { name: "New lane", exact: true }).count()).toBe(0);
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  await page.getByRole("menuitem", { name: /Claude Code/u }).waitFor();
  expect(await page.getByRole("menuitem", { name: /New lane/u }).count()).toBe(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Command palette" }).click();
  await page.getByRole("combobox", { name: "Search commands" }).fill("New lane");
  await page.getByRole("option").or(page.getByText("No matching commands.")).first().waitFor();
  expect(await page.getByRole("option", { name: /New lane/u }).count()).toBe(0);
}, 60_000);

test("the worktree, model and effort the user picks reach the lane; on a phone the card is one column", async () => {
  const listed = (query: object) => { Object.assign(query, { supportedModels: async () => [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "", supportedEffortLevels: ["low", "high"] },
    { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportedEffortLevels: ["low", "medium"] },
  ] }); };
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  const roots: string[] = [];
  for (const name of ["peek", "bell"]) {
    const root = join(await realpath(world.dir), name);
    await Bun.$`git -C ${world.root} worktree add -q -b ${name} ${root}`;
    roots.push(root);
    await world.wire((peer) => peer.command(command("session.open", { projectRoot: world.root, worktreeRoot: root, profile: "conversation", title: name } as never)));
  }
  const page = await open("Lead");
  await openNewLaneDialog(page);
  const card = newLane(page);
  await card.getByRole("textbox", { name: "Task" }).fill("Pick");
  expect((await card.getByText("Existing:", { exact: true }).boundingBox())!.height).toBeLessThan(24);
  await page.setViewportSize({ width: 390, height: 940 });
  // Measured in one step: the form may still move, and two calls would see two positions.
  const fields = await Promise.all(["Worktree", "Agent kind", "Model", "Effort"].map(async (name) =>
    (await card.getByLabel(name, { exact: true }).elementHandle())!));
  const [worktrees, agents, model, effort] = (await page.evaluate((elements) => elements.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  }), fields)) as [Box, Box, Box, Box];
  expect(agents.y).toBeGreaterThan(worktrees.y + worktrees.height);
  expect([effort.y, effort.x > model.x + model.width]).toEqual([model.y, true]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  // Only the picked choice looks picked: the select's own chosen option does not count.
  const look = (name: RegExp) => card.locator("label").filter({ hasText: name }).first().evaluate((option) => getComputedStyle(option).backgroundColor);
  expect(await look(/^Existing:/)).toBe(await look(/^Codex/));
  expect(await look(/^New/)).toBe(await look(/^Claude/));
  expect(await look(/^New/)).not.toBe(await look(/^Existing:/));

  // The reason of a failed start is in sight, also when the form is taller than the screen.
  await page.setViewportSize({ width: 390, height: 600 });
  await card.getByRole("radio", { name: "Codex" }).check();
  world.codexReason = "Codex not found";
  await card.getByText("Codex not found", { exact: true }).waitFor();
  await card.getByRole("button", { name: "Start lane" }).click();
  const reason = card.getByRole("alert");
  await reason.waitFor();
  await page.waitForTimeout(300);
  expect(await reason.evaluate((line) => {
    const { left, bottom } = line.getBoundingClientRect();
    return line.contains(document.elementFromPoint(left + 30, bottom - 4));
  })).toBe(true);
  await card.getByRole("radio", { name: "Claude" }).check();

  await card.getByRole("combobox", { name: "Existing worktree" }).selectOption({ label: roots[0]!.split("/").at(-1)! });
  await card.getByRole("combobox", { name: "Model" }).selectOption({ label: "Sonnet 5.5" });
  await card.getByRole("combobox", { name: "Effort" }).selectOption({ label: "Medium" });
  await card.getByRole("button", { name: "Start lane" }).click();
  await card.waitFor({ state: "detached" });
  const started = await world.wire(async (_peer, _launchId, rows) => {
    const session = rows.flatMap((row) => row.entity === "session" && row.value.title === "Pick" ? [row.value] : [])[0]!;
    const worktree = rows.flatMap((row) => row.entity === "worktree" && row.value.id === session.worktreeId ? [row.value] : [])[0]!;
    return { settings: session.chatSettings, root: worktree.root };
  });
  expect(started).toEqual({ settings: { model: "claude-sonnet-5-5", effort: "medium", mode: "bypass" }, root: roots[0]! });
}, 60_000);
