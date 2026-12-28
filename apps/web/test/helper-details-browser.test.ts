import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { BROWSER_APP_PATH } from "@lanehouse/contracts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { buildWeb } from "../build.ts";
import { chooseRowAction, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let web: string;
beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-helper-web-"));
  await buildWeb(false, web);
}, 240_000);
afterAll(() => rm(web, { recursive: true, force: true }));

const chatActions = (page: Page, title: string) =>
  page.locator(".room-header").getByRole("button", { name: `Actions for ${title}`, exact: true });

async function openHelperHistory(page: Page, title: string) {
  await chatActions(page, title).press("Enter");
  await page.getByRole("menuitem", { name: "Helpers and commands", exact: true }).press("Enter");
}

test("helper history opens by keyboard, polls only while visible, and reopens after reload", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Shelf checks");
    const query = await world.say(chat, "Check the shelves");
    const task = { task_id: "shelf", run_id: "run-shelf", task_type: "local_agent", description: "Shelf helper", is_backgrounded: true };
    query.emit({ type: "system", subtype: "task_started", ...task, prompt: "Show <img src=x onerror=alert(1)>" });
    Object.assign(query, { stopTask: async () => query.emit({ type: "system", subtype: "task_notification", ...task, status: "stopped" }) });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => document.documentElement?.dataset.hidden ? "hidden" : "visible" });
    });
    const reads: number[] = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") reads.push(performance.now());
    }));
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Shelf checks", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 820 });
    await page.getByRole("button", { name: "Sessions", exact: true }).waitFor();
    const details = chatActions(page, "Shelf checks");
    await openHelperHistory(page, "Shelf checks");
    const panel = page.getByRole("complementary", { name: "Helper details" });
    await panel.getByText("Show <img src=x onerror=alert(1)>", { exact: true }).waitFor();
    expect(await panel.locator("img").count()).toBe(0);
    expect(await panel.getByRole("heading", { name: "Steps", exact: true }).count()).toBe(0);
    expect(await panel.getByText("Result", { exact: true }).count()).toBe(0);
    const colors: string[] = [];
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      expect(await panel.evaluate((node) => node.scrollWidth <= 390 && getComputedStyle(node).animationName === "none")).toBe(true);
      colors.push(await panel.evaluate((node) => getComputedStyle(node).backgroundColor));
    }
    expect(colors[0]).not.toBe(colors[1]);
    while (reads.length < 2) await Bun.sleep(50);
    expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(3000);
    await page.evaluate(() => { document.documentElement.dataset.hidden = "yes"; });
    const hiddenReads = reads.length;
    await Bun.sleep(3100);
    expect(reads).toHaveLength(hiddenReads);
    await page.evaluate(() => { delete document.documentElement.dataset.hidden; });
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    expect(await details.evaluate((button) => button === document.activeElement)).toBe(true);
    const closedReads = reads.length;
    await Bun.sleep(3100);
    expect(reads).toHaveLength(closedReads);
    await page.reload();
    await openHelperHistory(page, "Shelf checks");
    await panel.getByRole("button", { name: "Stop Shelf helper" }).click();
    const result = page.getByRole("button", { name: /^Shelf helper · Stopped/u });
    await panel.getByText("Stopped", { exact: true }).first().waitFor();
    expect(await panel.getByRole("heading", { name: "Result", exact: true }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await result.waitFor();
    expect(await result.evaluate((node) => getComputedStyle(node).borderTopWidth !== "0px" && !!node.querySelector("svg"))).toBe(true);
    await result.click();
    await panel.getByText("Stopped", { exact: true }).first().waitFor();
    await page.keyboard.press("Escape");
    expect(await result.evaluate((button) => button === document.activeElement)).toBe(true);
    await openHelperHistory(page, "Shelf checks");
    await panel.getByRole("button", { name: "Shelf helper · helper · Stopped" }).waitFor();
    const guest = await browser.newPage();
    await guest.goto(new URL(BROWSER_APP_PATH, world.launch.url).href);
    expect(await guest.getByRole("menuitem", { name: /^Helpers and commands/u }).count()).toBe(0);
    expect(await guest.locator(".helper-tray").count()).toBe(0);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 45_000);

test("helper details shares the Changes column, keeps the composer inside its chat and shows the grouped steps", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    await world.openChat("Second conversation");
    await Bun.$`git -C ${world.root} init -q -b main`.quiet();
    await Bun.$`git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m initial`.quiet();
    const chat = await world.wire(async (peer) => {
      const receipt = await peer.command(command("session.open", { projectRoot: world.root, profile: "conversation",
        title: "Garden check", workspace: { kind: "new_worktree" } }));
      expect(receipt.status).toBe("applied");
      return { agentId: receipt.result!.agentId!, sessionId: receipt.result!.sessionId! };
    });
    const query = await world.say(chat, "Check the garden and report back");
    const start = (id: string, description: string, fields = {}) => query.emit({ type: "system", subtype: "task_started",
      task_id: id, run_id: id, task_type: "local_agent", description, is_backgrounded: true, ...fields });
    start("shed", "Check the shed", { prompt: "Check the shed and report whether it is secure." });
    start("finished", "Count the trees");
    query.emit({ type: "system", subtype: "task_notification", task_id: "finished", status: "completed", summary: "Five trees" });
    start("shelf", "A shelf helper with a deliberately long name that needs to fit", { parent_task_id: "shed" });
    start("watch", "Watch the gate", { task_type: "local_bash" });
    Object.assign(query, { taskOutput: async () => ({ output: "", truncated: false }) });
    Object.assign(world.fake.history, { subagentMessages: async () => [{ type: "assistant", message: { content: [
      { type: "tool_use", name: "Read", input: { file_path: "shed.txt" } },
      { type: "tool_use", name: "Bash", input: { description: "List the tools", command: "ls tools" } },
    ] } }] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(7000);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Garden check", exact: true }).click();
    const changesButton = page.getByRole("button", { name: "Changes", exact: true });
    const changes = page.getByRole("complementary", { name: "Changes", exact: true });
    const panel = page.getByRole("complementary", { name: "Helper details" });
    const resultCard = page.getByRole("button", { name: /^Count the trees · Finished/u });
    const resultHeading = panel.getByRole("heading", { name: "Count the trees" });
    const trayHead = page.getByRole("button", { name: "2 helpers and 1 command running", exact: true });
    const trayRows = page.getByRole("list", { name: "Running helpers and commands" }).getByRole("button");
    await trayHead.press("Enter");
    await trayRows.nth(2).waitFor();
    const namesInTray = await trayRows.locator(".helper-names").allTextContents();
    expect(namesInTray.indexOf("Check the shed")).toBeLessThan(namesInTray.findIndex((name) => name.startsWith("A shelf helper")));
    await resultCard.click();
    await resultHeading.waitFor();
    await panel.getByRole("button", { name: /^Check the shed/u }).click();
    await panel.getByRole("heading", { name: "Check the shed" }).waitFor();
    await resultCard.click();
    await resultHeading.waitFor();
    await panel.getByRole("button", { name: "Close helper details" }).click();
    await trayHead.press("Enter");
    await changesButton.click();
    await changes.waitFor();
    const changesBox = (await changes.boundingBox())!;
    await openHelperHistory(page, "Garden check");
    await panel.waitFor();
    expect(await changes.count()).toBe(0);
    expect(await panel.boundingBox()).toEqual(changesBox);
    await panel.getByRole("button", { name: /^Watch the gate/u }).click();
    await panel.getByRole("heading", { name: "Watch the gate", exact: true }).waitFor();
    expect(await panel.getByRole("heading", { name: "Output", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Chat details", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    await page.locator(".chat-details:visible").waitFor();
    await openHelperHistory(page, "Garden check");
    await panel.waitFor();
    expect(await page.locator(".chat-details:visible").count()).toBe(0);
    await changesButton.click();
    await changes.waitFor();
    expect(await panel.count()).toBe(0);
    await changes.getByRole("button", { name: "Close changes" }).click();

    const shots = process.env.LANEHOUSE_HELPER_SHOTS;
    if (shots) await mkdir(shots, { recursive: true });
    const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
    if (await dismiss.isVisible()) await dismiss.click();
    for (const width of [1280, 900, 390]) {
      await page.setViewportSize({ width, height: 820 });
      if (width <= 900) await page.getByRole("button", { name: "Sessions", exact: true }).waitFor();
      await openHelperHistory(page, "Garden check");
      const shed = panel.getByRole("button", { name: /^Check the shed/u });
      await shed.click();
      const steps = panel.getByRole("list", { name: "Steps" });
      await steps.getByText("Read shed.txt", { exact: true }).waitFor();
      expect(await steps.locator("svg").count()).toBe(2);
      await panel.getByRole("button", { name: "1 finished", exact: true }).press("Enter");
      const buttons = panel.getByRole("list", { name: "Helpers and commands" }).locator("button[data-helper-row]");
      const names = await buttons.locator(".helper-name").allTextContents();
      expect(names[1]).toContain("Check the shed");
      expect(names[2]).toContain("A shelf helper");
      expect(names[3]).toContain("Count the trees");
      expect(await buttons.nth(2).locator(".helper-name").evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
      if (width === 390) expect(await buttons.nth(2).locator(".helper-name").evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      const colors = await buttons.evaluateAll((rows) => rows.map((row) => {
        const ring = row.querySelector("[data-lamp-status]");
        return ring ? getComputedStyle(ring).borderBottomColor : getComputedStyle(row.querySelector("svg")!).color;
      }));
      expect(colors[0]).not.toBe(colors[3]);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (width === 1280) expect(await page.locator(".composer-button:visible").evaluate((node) =>
          node.getBoundingClientRect().right <= node.closest(".room-content")!.getBoundingClientRect().right)).toBe(true);
        if (shots) await page.screenshot({ path: join(shots, `details-${width}-${colorScheme}.png`), animations: "disabled" });
      }
      await panel.getByRole("button", { name: "Close helper details" }).click();
    }
    query.emit({ type: "system", subtype: "task_notification", task_id: "shelf", status: "completed", summary: "Shelf clear" });
    await openHelperHistory(page, "Garden check");
    await panel.getByRole("button", { name: "2 finished", exact: true }).press("Enter");
    const endedChild = panel.getByRole("button", { name: /under Check the shed · helper · Finished$/u });
    await endedChild.waitFor();
    expect(await panel.getByRole("list", { name: "Helpers and commands" }).locator("button[data-helper-row]").nth(2).getAttribute("aria-label"))
      .toBe(await endedChild.getAttribute("aria-label"));
    await panel.getByRole("button", { name: "Close helper details" }).click();
    await page.setViewportSize({ width: 1280, height: 820 });
    await chooseRowAction(page, "Second conversation", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    await split.getByRole("separator", { name: "Resize the two chats" }).waitFor();
    await openHelperHistory(page, "Garden check");
    await panel.waitFor();
    expect(await split.locator(".conversation-composer:visible").count()).toBe(1);
    expect(await split.locator(".room-header:visible").count()).toBe(2);
    expect(await split.getByRole("complementary", { name: "Helper details" }).count()).toBe(1);
    expect(await split.locator(".composer-button:visible").evaluate((node) =>
      node.getBoundingClientRect().right <= node.closest(".room-content")!.getBoundingClientRect().right)).toBe(true);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 90_000);

test("Chat details opens from Helper Details without toggling off the docked card", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Wide garden check");
    const query = await world.say(chat, "Check the shed");
    query.emit({ type: "system", subtype: "task_started", task_id: "shed", task_type: "local_agent", description: "Shed", is_backgrounded: true });
    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
    page.setDefaultTimeout(5000);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Wide garden check", exact: true }).click();
    const card = page.getByRole("complementary", { name: "Chat details", exact: true });
    const panel = page.getByRole("complementary", { name: "Helper details" });
    const chatDetails = page.getByRole("button", { name: "Chat details", exact: true });
    const preference = () => page.evaluate(() => localStorage.getItem("lanehouse.chats.chat-details"));
    await card.waitFor();
    const original = await preference();
    await openHelperHistory(page, "Wide garden check");
    await panel.getByRole("heading", { name: "Shed" }).waitFor();
    await card.waitFor({ state: "hidden" });
    await chatDetails.click();
    await panel.waitFor({ state: "hidden" });
    expect(await preference()).toBe(original);
    await card.waitFor();
    expect(await chatDetails.getAttribute("aria-pressed")).toBe("true");
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 35_000);

test("a Codex helper uses the shared activity, result card and details panel", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    await world.wire(async (peer, serverLaunchId) => {
      const opened = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex-chat", title: "Garden helper" }));
      expect(opened.status).toBe("applied");
      const chat = { sessionId: opened.result!.sessionId!, agentId: opened.result!.agentId! };
      const { generation } = await world.view(peer, chat);
      const send = await peer.command({ ...command("chat.send", { ...chat, generation, text: "Helper fixture WORKING", effort: "default" }), serverLaunchId });
      expect(send.status).toBe("accepted");
    }, true);
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    page.setDefaultTimeout(5000);
    await page.goto(await pairingLink(world.dir));
    const chat = sidebar(page).getByRole("link", { name: "Garden helper", exact: true });
    await chat.click();
    const tray = page.getByRole("button", { name: "1 helper running", exact: true });
    await page.getByRole("status").filter({ hasText: "1 helper running" }).waitFor();
    await chat.getByText(/Working.*1 helper/u).waitFor();
    await page.getByRole("link", { name: "Home", exact: true }).click();
    await page.getByRole("link", { name: /^Garden helper Working/u }).waitFor();
    await chat.click();
    await tray.click();
    await page.getByRole("list", { name: "Running helpers and commands" }).getByRole("button", { name: /^Shed note/u }).press("Enter");
    const panel = page.getByRole("complementary", { name: "Helper details" });
    await panel.getByRole("heading", { name: "Shed note" }).waitFor();
    expect(await panel.getByRole("button", { name: /^Stop/u }).count()).toBe(0);
    expect(await panel.getByText("Asked", { exact: true }).count()).toBe(0);
    await Bun.write(join(world.dir, "fake-codex-state.json.helper-end"), "");
    const result = page.getByRole("button", { name: /^Shed note · Finished/u });
    await result.click();
    await panel.getByText("The shed holds 9 rakes.", { exact: true }).waitFor();
    await Bun.write(join(world.dir, "fake-codex-state.json.child-more"), "");
    await page.reload();
    await result.click();
    await panel.getByText("Read note.txt", { exact: true }).waitFor();
    await panel.getByText("Earlier steps are not shown", { exact: true }).waitFor();
    expect(await panel.getByText(/Duration not available/u).count()).toBe(0);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 35_000);

test("selection reads immediately, and Escape closes outside the pane without stealing the composer's keys", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Shed checks");
    const query = await world.say(chat, "Check both sheds");
    const pending = Promise.withResolvers<[]>();
    Object.assign(world.fake.history, { subagentMessages: async (_session: string, id: string) => id === "second" ? pending.promise : [] });
    Object.assign(query, { stopTask: async () => {} });
    query.emit({ type: "system", subtype: "task_started", task_id: "first", run_id: "first-1",
      task_type: "local_agent", description: "First helper", is_backgrounded: true });
    query.emit({ type: "system", subtype: "task_notification", task_id: "first", run_id: "first-1", status: "completed" });
    for (const [id, name] of [["second", "Second helper"], ["first", "First helper"]]) {
      query.emit({ type: "system", subtype: "task_started", task_id: id, task_type: "local_agent",
        run_id: `${id}-2`, description: name, prompt: `${name} instructions`, is_backgrounded: true });
    }
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
    const requests: string[] = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") requests.push(payload);
    }));
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Shed checks", exact: true }).click();
    await openHelperHistory(page, "Shed checks");
    const panel = page.getByRole("complementary", { name: "Helper details" });
    await panel.getByRole("heading", { name: "First helper" }).waitFor();
    await panel.getByText(/Ran more than once/u).waitFor();
    await panel.getByRole("button", { name: /^Second helper/u }).click();
    await panel.getByText("Reading details…", { exact: true }).waitFor({ timeout: 800 });
    await Bun.sleep(100);
    expect(requests).toHaveLength(2);
    pending.resolve([]);
    await panel.getByRole("heading", { name: "Second helper" }).waitFor();
    query.emit({ type: "system", subtype: "task_progress", task_id: "second", run_id: "second-2" });
    await panel.getByRole("button", { name: "Stop Second helper" }).click();
    await panel.getByText("Stopping", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "2 helpers running", exact: true }).press("Enter");
    const tray = page.getByRole("list", { name: "Running helpers and commands" });
    await tray.getByRole("button", { name: "Second helper Stopping", exact: true }).waitFor();
    expect(await panel.getByText("Second helper instructions", { exact: true }).isVisible()).toBe(true);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    expect(await panel.isVisible()).toBe(true);
    await page.locator(".conversation-composer textarea").focus();
    await page.keyboard.press("Escape");
    expect(await panel.isVisible()).toBe(true);
    await panel.getByText("Asked", { exact: true }).click();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 35_000);

test("the helpers tray preserves the draft and reading position when it opens and closes", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  const firstRead = Promise.withResolvers<void>();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Garden checks");
    for (let i = 0; i < 12; i++) await world.say(chat, `Check row ${i}`, `Row ${i} is ready to plant.`);
    const query = await world.say(chat, "Check the shelves");
    const tasks = Array.from({ length: 7 }, (_, i) => ({
      task_id: `shelf-${i}`, run_id: `run-${i}`, task_type: "local_agent",
      description: `Shelf helper ${i}`, is_backgrounded: true,
    }));
    for (const task of tasks) query.emit({ type: "system", subtype: "task_started", ...task });
    const page = await browser.newPage({ viewport: { width: 1280, height: 780 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(2500);
    await page.routeWebSocket(/.*/, (socket) => {
      socket.connectToServer().onMessage((payload) => {
        if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers.result") {
          void firstRead.promise.then(() => socket.send(payload));
        } else socket.send(payload);
      });
    });
    const reads: number[] = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") reads.push(performance.now());
    }));
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Garden checks", exact: true }).click();
    const head = page.getByRole("button", { name: "7 helpers running", exact: true });
    await head.waitFor();
    expect(await head.getAttribute("aria-expanded")).toBe("false");
    const arrow = head.locator("svg").last();
    expect(await arrow.getAttribute("class")).toContain("lucide-chevron-up");
    expect(await arrow.evaluate((node) => getComputedStyle(node).transform)).toBe("none");
    expect(reads).toHaveLength(0);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const thread = page.locator(".conversation-thread");
    await composer.fill("Keep this draft");
    await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(5, 9));
    const composerState = () => composer.evaluate((node: HTMLTextAreaElement) => [
      node.getBoundingClientRect().toJSON(), node.selectionStart, node.selectionEnd, node.value,
      node.form?.querySelector(".composer-button")?.getBoundingClientRect().toJSON(),
    ]);
    const initial = await composerState();
    const list = page.getByRole("list", { name: "Running helpers and commands" });
    for (const viewport of [{ width: 1280, height: 780 }, { width: 390, height: 580 }]) {
      await page.setViewportSize(viewport);
      const draft = await composerState();
      await thread.evaluate((node) => { node.scrollTop = 160; });
      await page.getByRole("button", { name: /^Jump to latest/u }).waitFor();
      const readingAt = await thread.evaluate((node) => node.scrollTop);
      await head.press("Enter");
      expect(await arrow.evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a)).toBe(-1);
      if (viewport.width === 1280) {
        await list.getByText(/^Shelf helper/u).first().waitFor();
        expect(await list.getByRole("button").count()).toBe(0);
        expect(await list.getByText(/loading/iu).count()).toBe(0);
        firstRead.resolve();
      }
      await list.getByRole("button", { name: /^Shelf helper/u }).last().waitFor();
      expect(await composerState()).toEqual(draft);
      expect(await thread.evaluate((node) => node.scrollTop)).toBe(readingAt);
      expect(await list.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
      expect((await head.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      expect(await head.locator('[data-lamp-status="working"]').evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
      await head.press("Space");
      expect(await thread.evaluate((node) => node.scrollTop)).toBe(readingAt);
      await page.getByRole("button", { name: /^Jump to latest/u }).click();
      await head.press("Enter");
      await page.waitForFunction(() => {
        const node = document.querySelector(".conversation-thread")!;
        return node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
      });
      await head.press("Enter");
      await page.waitForFunction(() => {
        const node = document.querySelector(".conversation-thread")!;
        return node.scrollHeight - node.clientHeight - node.scrollTop <= 2;
      });
    }
    expect((await composerState()).slice(1, 4)).toEqual(initial.slice(1, 4));
    await head.press("Enter");
    const row = list.getByRole("button", { name: /^Shelf helper 0\b/u });
    await row.focus();
    const listPosition = await list.evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
    expect(listPosition).toBeGreaterThan(0);
    query.emit({ type: "system", subtype: "task_notification", ...tasks[0], status: "completed" });
    await row.waitFor({ state: "detached", timeout: 6000 });
    expect(await list.evaluate((node) => node.scrollTop)).toBeCloseTo(listPosition, 0);
    expect(await page.getByRole("button", { name: "6 helpers running", exact: true })
      .evaluate((node) => node === document.activeElement)).toBe(true);
    const commandTask = { task_id: "soil", run_id: "run-soil", task_type: "local_bash", description: "Soil report", is_backgrounded: true };
    query.emit({ type: "system", subtype: "task_started", ...commandTask });
    await page.getByRole("button", { name: "6 helpers and 1 command running", exact: true }).waitFor();
    for (const task of tasks.slice(1)) query.emit({ type: "system", subtype: "task_notification", ...task, status: "completed" });
    await page.getByRole("button", { name: "1 command running", exact: true }).waitFor();
    query.emit({ type: "system", subtype: "task_notification", ...commandTask, status: "completed" });
    await list.waitFor({ state: "detached" });
    expect(await composer.evaluate((node) => node === document.activeElement)).toBe(true);
  } finally {
    firstRead.resolve();
    await browser?.close();
    await world.tearDown();
  }
}, 45_000);

test("the chat header menu explains an empty history and opens an ended helper", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Flower checks");
    const page = await browser.newPage();
    page.setDefaultTimeout(2500);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Flower checks", exact: true }).click();
    const trigger = page.locator(".room-header").getByRole("button", { name: "Actions for Flower checks", exact: true });
    const item = page.getByRole("menuitem", { name: /^Helpers and commands/u });
    await trigger.press("Enter");
    await item.waitFor();
    const items = page.getByRole("menuitem");
    expect(await items.last().locator("span").first().innerText()).toBe("Close…");
    expect(await items.nth(await items.count() - 2).locator("span").first().innerText()).toBe("Helpers and commands");
    expect(await items.last().evaluate((node) => node.previousElementSibling?.getAttribute("role"))).toBe("separator");
    expect(await item.getAttribute("aria-disabled")).toBe("true");
    expect(await item.innerText()).toContain("No helpers or commands yet");
    await page.keyboard.press("Escape");
    const query = await world.say(chat, "Check the flowers");
    const task = { task_id: "flower", run_id: "run-flower", task_type: "local_agent", description: "Flower helper", is_backgrounded: true };
    query.emit({ type: "system", subtype: "task_started", ...task });
    query.emit({ type: "system", subtype: "task_notification", ...task, status: "completed", summary: "The flowers are in bloom" });
    await page.getByRole("button", { name: /^Flower helper · Finished/u }).waitFor();
    await page.reload();
    await trigger.press("Enter");
    await item.click();
    const panel = page.getByRole("complementary", { name: "Helper details" });
    await panel.getByText("The flowers are in bloom", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    expect(await trigger.evaluate((node) => node === document.activeElement)).toBe(true);
    expect(await page.getByRole("button", { name: "Details", exact: true }).count()).toBe(0);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 35_000);
