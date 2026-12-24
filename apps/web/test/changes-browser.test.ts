import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { chooseRowAction, clickRow, openNewLaneDialog, openSettings, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The Changes panel on lanes with real git, in a real browser.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-changes-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 120_000);
afterAll(() => rm(web, { recursive: true, force: true }));
beforeEach(async () => {
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-changes-browser-");
  await writeFile(join(world.root, "README.md"), "one\ntwo\nthree\n");
  await git(world.root, "init", "-q", "-b", "main");
  await commit(world.root, "init");
}, 60_000);
afterEach(async () => {
  await browser?.close();
  await world.tearDown();
});

const git = (cwd: string, ...args: string[]) => Bun.$`git -C ${cwd} -c user.name=t -c user.email=t@example.invalid ${args}`.quiet().text();
async function commit(cwd: string, message: string) {
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "-m", message);
}

// A Claude lane that works on its first turn, with its folder.
async function lane(lead: Chat, title: string) {
  const before = world.fake.queries.length;
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--task", join(world.dir, `${title}.md`)], io)).toBe(EXIT.ok);
  const folder = /worktree: (\S+)/u.exec(io.stdout.join("\n"))![1]!;
  const row = (await world.wire(async (_peer, _launch, rows) => rows)).find((row) => row.entity === "lane" && row.value.title === title);
  if (row?.entity !== "lane") throw new Error("Missing lane");
  return { folder, chat: { agentId: row.value.id, sessionId: row.value.sessionId }, before };
}

async function twoLanes() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Plan the batch.", "Two lanes are running.");
  await world.setLead(lead, null);
  const label = await lane(lead, "Label");
  await mkdir(join(label.folder, "src", "a", "very", "long", "way", "down", "to", "the", "one"), { recursive: true });
  await writeFile(join(label.folder, "README.md"), "one\n2\nthree\nfour\n");
  await commit(label.folder, "label");
  await writeFile(join(label.folder, "src", "a", "very", "long", "way", "down", "to", "the", "one", "file-that-matters.ts"), "a\nb\n");
  await writeFile(join(label.folder, "src", "<img src=x onerror=alert(1)>.ts"), "a\n");
  const idle = await lane(lead, "Reader");
  return { lead, label, idle };
}

async function open(width = 1440, height = 900): Promise<Page> {
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  const page = await browser.newPage({ viewport: { width: 1440, height } });
  page.setDefaultTimeout(8_000);
  await page.goto(await pairingLink(world.dir));
  if (width !== 1440) await page.setViewportSize({ width, height });
  return page;
}
const openLane = (page: Page, title: string) => clickRow(sidebar(page).getByRole("link", { name: title, exact: true }),
  () => page.getByRole("heading", { name: new RegExp(`^${title}`, "u"), level: 2 }).first().isVisible());
const panel = (page: Page) => page.getByRole("complementary", { name: "Changes", exact: true });
const button = (page: Page) => page.locator(".room-header:visible").getByRole("button", { name: /^Changes(?:,|$)/u });
const message = (page: Page) => page.getByRole("textbox", { name: "Message" }).filter({ visible: true });
const summary = (page: Page) => panel(page).locator("[data-changes-summary]");
const until = (page: Page, text: string) => summary(page).filter({ hasText: text }).waitFor();
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
const box = async (page: Page, selector: string) => (await page.locator(selector).filter({ visible: true }).first().boundingBox())!;

test("the panel beside the chat: real numbers, the cursor stays in the message box, and it follows the lane's turn", async () => {
  const { label } = await twoLanes();
  const page = await open();
  await openLane(page, "Label");
  await message(page).fill("half a message");
  await button(page).click();
  await until(page, "+5 −1 since main");
  expect(await message(page).evaluate((node) => node === document.activeElement)).toBe(true);
  await page.keyboard.type(" ]");
  expect(await message(page).inputValue()).toBe("half a message ]");
  expect(await summary(page).innerText()).toMatch(/^\+5 −1 since main \([0-9a-f]{7}\), 2 files not committed$/u);
  const names = await panel(page).locator(".path").allInnerTexts();
  expect(names).toEqual(["src/<img src=x onerror=alert(1)>.ts", "src/a/very/long/way/down/to/the/one/file-that-matters.ts", "README.md"]);
  expect(await panel(page).locator("img").count()).toBe(0);
  const width = (await panel(page).boundingBox())!.width;
  expect(Math.abs(width - 430)).toBeLessThan(8);
  expect((await box(page, ".main")).width).toBeGreaterThanOrEqual(420);

  // The lane's turn ends with one more file, and nobody touches the page.
  await writeFile(join(label.folder, "done.txt"), "1\n2\n3\n");
  await world.reply(label.chat, "Done.\n\nSTATUS: DONE the label fits", label.before);
  await until(page, "3 files not committed");
  await until(page, "+8 −1");

  // ] outside the message box, and Close from inside the panel, which gives the focus back.
  await page.getByRole("heading", { name: /^Label/u, level: 2 }).first().focus();
  await page.keyboard.press("]");
  await panel(page).waitFor({ state: "hidden" });
  await page.keyboard.press("]");
  await panel(page).getByRole("button", { name: "Close changes" }).focus();
  await page.keyboard.press("Enter");
  await panel(page).waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Changes");

  // It stays open from lane to lane.
  await page.keyboard.press("Enter");
  await openLane(page, "Reader");
  await panel(page).getByRole("heading", { name: "No changes" }).waitFor();
}, 90_000);

test("a folder that is gone says so, and the chat still sends", async () => {
  const { label } = await twoLanes();
  await world.reply(label.chat, "Done.\n\nSTATUS: DONE ok", label.before);
  await rm(label.folder, { recursive: true, force: true });
  const page = await open();
  await openLane(page, "Label");
  await button(page).click();
  await panel(page).getByRole("heading", { name: "The lane’s folder is gone" }).waitFor();
  expect(await message(page).isEditable()).toBe(true);
}, 90_000);

test("between 901 and 1119 px the sidebar folds, and the chat keeps its room", async () => {
  await twoLanes();
  const page = await open(1000);
  await openLane(page, "Label");
  await button(page).click();
  await until(page, "+5 −1");
  expect((await box(page, ".main")).width).toBeGreaterThanOrEqual(420);
  expect(await sideways(page)).toBe(0);
  // The folded sidebar opens over the page, and a menu opened there closes on its own.
  await page.getByRole("button", { name: "Toggle project flyout" }).click();
  const settings = await openSettings(page);
  expect((await settings.boundingBox())?.width).toBeGreaterThan(180);
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  expect(await page.locator(".list-flyout").isVisible()).toBe(true);
  await panel(page).getByRole("button", { name: "Close changes" }).click();
  await page.locator(".list:not(.list-flyout)").waitFor();
  // The narrowest window with a full sidebar, and both columns pulled as wide as they go.
  await page.setViewportSize({ width: 1120, height: 900 });
  await button(page).click();
  await page.getByRole("separator", { name: "Resize projects" }).press("End");
  await page.getByRole("separator", { name: "Resize changes" }).press("End");
  await page.waitForFunction(() => document.querySelector(".work-panel")!.getBoundingClientRect().width < 340);
  expect((await box(page, ".main")).width).toBeGreaterThanOrEqual(420);
  expect((await box(page, ".room-header h2")).width).toBeGreaterThan(40);
}, 90_000);

test("in a split the panel shows the side with the focus, and both chats stay", async () => {
  await twoLanes();
  const page = await open(1500);
  await openLane(page, "Label");
  await button(page).click();
  await until(page, "+5 −1");
  await chooseRowAction(page, "Reader", "Open beside");
  const split = page.getByRole("group", { name: "Two chats side by side" });
  await split.getByRole("heading", { name: /^Reader/u, level: 2 }).waitFor();
  // Opening a split closes the panel.
  expect(await panel(page).count()).toBe(0);
  const side = (name: string) => split.locator(".room-header").filter({ has: page.getByRole("heading", { name: new RegExp(`^${name}`, "u") }) });
  const press = (name: string) => side(name).getByRole("button", { name: "Changes", exact: true }).click();
  await press("Reader");
  await panel(page).getByRole("heading", { name: "No changes" }).waitFor();
  expect(await split.locator(".room-header:visible").count()).toBe(2);
  expect((await panel(page).boundingBox())!.width).toBeGreaterThanOrEqual(290);
  // One press on the other side's button shows that side; it does not close the panel.
  await press("Label");
  await until(page, "+5 −1");
  expect(await side("Label").getByRole("button", { name: "Changes", exact: true }).getAttribute("aria-expanded")).toBe("true");
  expect(await side("Reader").getByRole("button", { name: "Changes", exact: true }).getAttribute("aria-expanded")).toBe("false");
  await press("Label");
  await panel(page).waitFor({ state: "hidden" });
}, 90_000);

test("in a split of a lane and its lead, the panel stays when the focus moves, so a first press on the other side lands", async () => {
  await twoLanes();
  const page = await open(1500);
  await openLane(page, "Label");
  await chooseRowAction(page, "Lead", "Open beside");
  const split = page.getByRole("group", { name: "Two chats side by side" });
  const side = (name: string) => split.locator(".room-header").filter({ has: page.getByRole("heading", { name: new RegExp(`^${name}`, "u") }) });
  const press = async (name: string, label: string) => {
    const target = side(name).getByRole("button", { name: label, exact: true });
    // The split measures itself a frame after the panel comes or goes; a person aims at a button that stands still.
    await target.evaluate(async (node) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      for (let still = 0, left = NaN; still < 3; await frame()) {
        const now = node.getBoundingClientRect().left;
        still = now === left ? still + 1 : 0;
        left = now;
      }
    });
    const { x, y, width, height } = (await target.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await side(name).and(page.locator("[data-chat-focus]")).waitFor();
    expect((await target.boundingBox())!.x).toBe(x);
    await page.mouse.up();
  };
  await press("Label", "Changes");
  await until(page, "+5 −1");
  await panel(page).getByRole("heading", { name: "Changes in Label" }).waitFor();
  const lead = side("Lead");
  await lead.getByRole("heading", { name: /^Lead/u }).click();
  await lead.and(page.locator("[data-chat-focus]")).waitFor();
  await openNewLaneDialog(page);
  await page.getByRole("dialog").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await until(page, "+5 −1");
  // The panel is still about the lane, so a press on the lane's button closes it.
  await press("Label", "Changes");
  await panel(page).waitFor({ state: "hidden" });
  // A split that becomes a phone's window does not bring the panel along.
  await press("Label", "Changes");
  await until(page, "+5 −1");
  await page.setViewportSize({ width: 390, height: 844 });
  await panel(page).waitFor({ state: "hidden" });
  await message(page).waitFor();
}, 90_000);

test("on a phone nothing opens by itself; Changes has the chat's place until it is closed, and the chat is as it was", async () => {
  const { label } = await twoLanes();
  await world.reply(label.chat, `${"A long reply that scrolls.\n\n".repeat(80)}STATUS: DONE ok`, label.before);
  const page = await open();
  await openLane(page, "Label");
  await button(page).click();
  await panel(page).waitFor();
  // The window becomes a phone's: the panel does not come along.
  await page.setViewportSize({ width: 390, height: 844 });
  await message(page).waitFor();
  await panel(page).waitFor({ state: "hidden" });
  await message(page).fill("a draft");
  const thread = page.locator(".conversation-thread").filter({ visible: true });
  const scrolled = await thread.evaluate((node) => { node.scrollTop = 300; return node.scrollTop; });
  expect(scrolled).toBe(300);
  await button(page).click();
  await until(page, "+5 −1");
  expect(await message(page).count()).toBe(0);
  expect(await sideways(page)).toBe(0);
  for (const control of await panel(page).getByRole("button").all()) {
    const { width, height } = (await control.boundingBox())!;
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(40);
  }
  // A long name shows in full there.
  const { x, width } = (await panel(page).locator(".path").nth(1).boundingBox())!;
  expect(x + width).toBeLessThanOrEqual(390);
  await panel(page).getByRole("button", { name: "Close changes" }).click();
  await message(page).waitFor();
  expect(await message(page).inputValue()).toBe("a draft");
  await page.waitForFunction((top) => [...document.querySelectorAll(".conversation-thread")].some((node) => node.clientHeight && Math.abs(node.scrollTop - top) < 2), scrolled);
  // Another chat never opens with the panel over it.
  await button(page).click();
  await panel(page).waitFor();
  await page.goBack();
  await page.goForward();
  await message(page).waitFor();
  expect(await panel(page).count()).toBe(0);
  // Nor does the same one, opened again from the palette.
  await button(page).click();
  await panel(page).waitFor();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill("Label");
  await page.getByRole("option", { name: /^Label/u }).first().click();
  await panel(page).waitFor({ state: "hidden" });
  await message(page).waitFor();
}, 90_000);

test("the lanes table has the numbers, and the narrow list leaves them out", async () => {
  await twoLanes();
  const page = await open();
  await openLane(page, "Lead");
  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  const cell = (name: string) => page.locator("[data-lane-row]").filter({ hasText: name }).locator(".lane-changes");
  await cell("Label").filter({ hasText: "3 files +5 −1" }).waitFor();
  await cell("Reader").filter({ hasText: "none" }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => [...document.querySelectorAll("td.lane-changes")].every((node) => getComputedStyle(node).display === "none"));
}, 90_000);

const review = (page: Page) => page.getByRole("region", { name: "Review", exact: true });
const openReview = async (page: Page) => {
  await button(page).click();
  await panel(page).getByRole("button", { name: /^Review changes/u }).click();
  await review(page).getByRole("button", { name: "Whole branch", exact: true }).waitFor();
};

test("review comments survive a reload and move below the lane draft without sending", async () => {
  const { label } = await twoLanes();
  await writeFile(join(label.folder, "README.md"), "one\n2\nthree\n\tfour\\value\n");
  const page = await open();
  page.setDefaultTimeout(20_000);
  await openLane(page, "Label");
  await message(page).fill("x".repeat(16_000));
  await openReview(page);
  const files = review(page).getByRole("navigation", { name: "Files" });
  await files.getByRole("button", { name: /README\.md/u }).press("Enter");
  const line = review(page).getByRole("button", { name: "Comment on line 4", exact: true });
  const code = review(page).locator(".review-line code").filter({ hasText: "four" });
  expect(await code.textContent()).toBe("\tfour\\value");
  expect(await code.evaluate((node) => getComputedStyle(node).tabSize)).toBe("4");
  if (process.env.LANEHOUSE_REVIEW_SHOTS) {
    await line.waitFor();
    await review(page).getByText("Reading…", { exact: true }).first().waitFor({ state: "hidden" });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.screenshot({ path: join(process.env.LANEHOUSE_REVIEW_SHOTS, "build-review.png"), animations: "disabled" });
  }
  await line.focus();
  await line.press("Enter");
  await review(page).getByRole("textbox", { name: "Your comment" }).fill("Explain this line.");
  await review(page).getByRole("button", { name: "Add comment", exact: true }).click();
  await review(page).getByText(/16,000-character message limit/u).waitFor();
  expect(await review(page).getByRole("button", { name: "Send to Label", exact: true }).isDisabled()).toBe(true);
  if (process.env.LANEHOUSE_REVIEW_SHOTS) {
    await page.screenshot({ path: join(process.env.LANEHOUSE_REVIEW_SHOTS, "build-review-comments.png"), animations: "disabled" });
  }
  await review(page).getByRole("button", { name: "‹ Chat", exact: true }).click();
  expect((await message(page).inputValue()).length).toBe(16_000);
  await message(page).fill("Keep this draft.");
  let sends = 0;
  page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
    if (typeof payload === "string" && JSON.parse(payload).op === "chat.send") sends++;
  }));
  await page.reload();
  await openLane(page, "Label");
  if (await panel(page).isVisible()) await panel(page).getByRole("button", { name: "Close changes" }).click();
  await openReview(page);
  await review(page).getByRole("navigation", { name: "Files" }).getByRole("button", { name: /README\.md/u }).press("Enter");
  await review(page).getByText("four\\value", { exact: true }).waitFor();
  await review(page).getByText("1 comment", { exact: true }).waitFor();
  await message(page).filter({ visible: true }).waitFor({ state: "hidden" });
  await writeFile(join(label.folder, "README.md"), "one\n2\nthree\n\tfour\\value\nagain\n");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await review(page).getByText("Changes moved on", { exact: true }).first().waitFor();
  await review(page).getByText("four\\value", { exact: true }).waitFor();
  await review(page).getByRole("button", { name: "Read again", exact: true }).click();
  await review(page).getByText(/File changed/u).waitFor();
  await review(page).getByRole("button", { name: "Send to Label", exact: true }).click();
  expect(await message(page).inputValue()).toMatch(/^Keep this draft\.\n\n[\s\S]*README\.md[\s\S]*> \tfour\\value\nExplain this line\./u);
  expect(sends).toBe(0);
}, 90_000);

test("twelve comments from the other view stay inside the diff scroll at 900 and 390 pixels", async () => {
  await twoLanes();
  const page = await open();
  await openLane(page, "Label");
  await page.setViewportSize({ width: 900, height: 900 });
  await openReview(page);
  await review(page).getByRole("navigation", { name: "Files" }).getByRole("button", { name: /README\.md/u }).press("Enter");
  for (let i = 1; i <= 12; i++) {
    await review(page).getByRole("button", { name: "Comment on line 4", exact: true }).press("Enter");
    await review(page).getByRole("textbox", { name: "Your comment" }).fill("Review note " + i);
    await review(page).getByRole("button", { name: "Add comment" }).press("Enter");
  }
  await review(page).getByRole("button", { name: "Not committed" }).press("Enter");
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: width === 900 ? 900 : 844 });
    const file = review(page).getByRole("navigation", { name: "Files" }).getByRole("button", { name: /file-that-matters\.ts/u });
    if (await file.isVisible()) await file.press("Enter");
    const diff = review(page).locator(".review-stack");
    const send = review(page).getByRole("button", { name: "Send to Label", exact: true });
    await diff.getByText(/Review note 12/u).waitFor({ state: "attached" });
    expect((await diff.boundingBox())!.height).toBeGreaterThan(100);
    const bar = (await send.boundingBox())!;
    expect(bar.y + bar.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  }
}, 90_000);

test("split review keeps the other composer and shows a question from the covered lane", async () => {
  const { label } = await twoLanes();
  const page = await open(1500);
  await openLane(page, "Label");
  await chooseRowAction(page, "Reader", "Open beside");
  const split = page.getByRole("group", { name: "Two chats side by side" });
  const labelHeader = split.locator(".room-header").filter({ has: page.getByRole("heading", { name: /^Label/u }) });
  await labelHeader.getByRole("button", { name: "Changes", exact: true }).click();
  await panel(page).getByRole("button", { name: "Review changes", exact: true }).click();
  await review(page).getByRole("button", { name: "Whole branch", exact: true }).waitFor();
  await message(page).fill("The other lane's draft");
  const query = await world.fake.liveQuery(label.before);
  query.init();
  const prompt = await query.nextPrompt();
  if (!prompt) throw new Error("Expected the lane's initial prompt");
  query.echo(prompt);
  void query.ask([{ header: "Choice", question: "Which format?", options: [{ label: "List" }, { label: "Table" }] }]);
  await review(page).getByRole("button", { name: /Question waiting/u }).click();
  await page.getByRole("heading", { name: "Which format?", exact: true }).waitFor();
  expect(await message(page).first().inputValue() === "The other lane's draft" ||
    await message(page).last().inputValue() === "The other lane's draft").toBe(true);
}, 90_000);

test("review on a phone shows the list before the selected file and restores the chat", async () => {
  await twoLanes();
  const page = await open();
  await openLane(page, "Label");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openReview(page);
  const files = review(page).getByRole("navigation", { name: "Files" });
  const readme = files.getByRole("button", { name: /README\.md/u });
  await readme.focus();
  await readme.press("Enter");
  await review(page).getByRole("heading", { name: /README\.md/u }).waitFor();
  expect(await files.isVisible()).toBe(false);
  expect(await sideways(page)).toBeLessThanOrEqual(0);
  await review(page).getByRole("button", { name: "‹ Chat", exact: true }).click();
  await message(page).waitFor();
  expect(await button(page).evaluate((element) => document.activeElement === element)).toBe(true);
}, 90_000);
