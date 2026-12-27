import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { CHAT_PEEK_REPLY_UNITS, type ChatView } from "@lanehouse/contracts";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { chooseRowAction, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Lane under lane: the lanes a lane started, in a real browser, on the fake Claude and Codex.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
// One build for the whole file: the tests only read it.
beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-lane-under-lane-web-")));
  const { buildWeb } = await import("../build.ts");
  await buildWeb(false, web);
}, 60_000);
afterAll(() => rm(web, { recursive: true, force: true }));
beforeEach(async () => {
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-lane-under-lane-browser-");
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
}, 60_000);
afterEach(async () => {
  await browser?.close();
  await world.tearDown();
});

const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
async function lanehouse(chat: Chat, ...args: string[]) {
  const io = world.io(chat);
  expect(await runAgentCli(["lane", ...args], io)).toBe(EXIT.ok);
  return io.stdout.join("\n");
}

// A lane titled by its task file. `reply` plays its first turn to the end; without one a Claude lane works on.
async function lane(caller: Chat, title: string, { reply, codex }: { reply?: string; codex?: boolean } = {}) {
  const before = world.fake.queries.length;
  await lanehouse(caller, "start", "--role", "build", ...(codex ? ["--agent", "codex"] : []), "--task", join(world.dir, `${title}.md`));
  const row = (await lanes()).find((lane) => lane.title === title)!;
  const chat = { agentId: row.id, sessionId: row.sessionId };
  if (reply !== undefined) await world.reply(chat, reply, before);
  else if (!codex) {
    const query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
  }
  return { ...chat, id: row.id.slice(0, 8) };
}

// The roster: a working lane with a Codex child that asks, another working lane, and the child of a closed lane.
async function roster() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Plan the batch.", "Three lanes are running.");
  await world.setLead(lead, null);
  const parent = await lane(lead, "Menus on Reka", { reply: "Started." });
  const child = await lane(parent, "Menu tests", { codex: true });
  await world.finishLaneWake(parent, "Favourite colour?");
  const other = await lane(lead, "Peek working time");
  const closed = await lane(lead, "Close a lane", { reply: "Started." });
  const orphan = await lane(closed, "Docs pass", { reply: "Docs are done." });
  await lanehouse(lead, "close", closed.id);
  return { lead, parent, child, other, closed, orphan };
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

test("#71 a split lane header leaves space for the name before the identifier", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Plan the batch.", "Ready.");
  await world.setLead(lead, null);
  const first = "An especially long title for a lane";
  const second = "Another especially long lane title";
  await lane(lead, first);
  const neighbour = await lane(lead, second);
  const page = await open(first);
  await page.setViewportSize({ width: 1280, height: 800 });
  await chooseRowAction(page, second, "Open beside");
  const split = page.getByRole("group", { name: "Two chats side by side" });
  const name = split.locator(".room-name").filter({ hasText: second });
  await name.waitFor();
  const heading = name.locator("..");
  expect((await name.boundingBox())!.width).toBeGreaterThanOrEqual(80);
  expect(await heading.getAttribute("aria-description")).toBe(`Lane ${neighbour.id}`);
}, 45_000);

test("#71 a waiting report names its lane and keeps the read command usable", async () => {
  const lead = await world.openChat("Lead");
  const parent = await world.say(lead, "Plan the batch.", "Ready.");
  await world.setLead(lead, null);
  const beforeLane = world.fake.queries.length;
  const child = await lane(lead, "Menu audit");
  const page = await open("Lead");
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Keep working.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  parent.echo((await parent.nextPrompt())!);
  const worker = await world.fake.liveQuery(beforeLane);
  worker.final("waiting-report", { type: "text", text: "STATUS: DONE audit findings" });
  worker.result();
  const notice = page.locator('[data-role="notice"]').filter({ hasText: `lanehouse lane read ${child.id}` });
  await notice.waitFor();
  expect(await notice.innerText()).toContain("A report from Menu audit is waiting.");
  const args = (await notice.innerText()).match(/lanehouse (lane read [a-f0-9]{8})/u)?.[1]?.split(" ");
  expect(args).toBeDefined();
  const io = world.io(lead);
  expect(await runAgentCli(args!, io)).toBe(EXIT.ok);
  expect(io.stdout.join("\n")).toContain("STATUS: DONE audit findings");
}, 45_000);

test("a child lane is one step in under its parent; a closed parent's child is at the top and says where it came from", async () => {
  const { child } = await roster();
  const page = await open("Lead");
  const tree = page.getByRole("list", { name: / lead and lanes$/u });
  const row = (title: string) => tree.getByRole("link", { name: title, exact: true });
  await row("Menu tests").waitFor();
  expect(await tree.locator(".row-title").allInnerTexts()).toEqual(["Lead", "Menus on Reka", "Menu tests", "Docs pass", "Peek working time"]);
  // The name, not the dot before it: a dot grows in each time its state changes, so its box moves.
  const left = async (title: string) => (await row(title).locator(".row-title").boundingBox())!.x;
  expect(await left("Menu tests") - await left("Menus on Reka")).toBeCloseTo(16, 1);
  expect(await left("Docs pass")).toBeCloseTo(await left("Menus on Reka"), 1);
  // The id is not in the row, only in its description.
  expect(await row("Menu tests").innerText()).not.toContain(child.id);
  expect(await row("Menu tests").getAttribute("aria-description")).toMatch(new RegExp(`^Lane build ${child.id}, from Menus on Reka, .*Codex`, "u"));
  expect(await row("Docs pass").locator(".row-extra").innerText()).toContain("from Close a lane");
  expect(await row("Docs pass").locator(".row-phrase").innerText()).toBe("Ended without a STATUS line");
  expect(await row("Docs pass").getAttribute("aria-description")).toContain("from Close a lane (closed)");

  // Where a lane came from may end in an ellipsis; the tooltip has it whole.
  expect(await row("Docs pass").getAttribute("title")).toContain("from Close a lane (closed)");

  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  const rows = page.locator(".lanes-view [data-lane-row]");
  // The table has the sidebar's order.
  expect(await rows.locator(".lane-title").allInnerTexts()).toEqual(["Menus on Reka", "Menu tests", "Docs pass", "Peek working time"]);
  const related = async (index: number) => (await rows.nth(index).locator(".lane-related").allInnerTexts()).join();
  expect(await related(0)).toBe("started 1 lane");
  expect(await related(1)).toBe("from Menus on Reka");
  expect(await related(2)).toBe("from Close a lane (closed)");
  expect(await related(3)).toBe("");
  expect(await rows.nth(1).locator(".lane-open").getAttribute("title")).toContain(child.id);
  const nameLeft = async (index: number) => (await rows.nth(index).locator(".lane-title").boundingBox())!.x;
  expect(await nameLeft(1) - await nameLeft(0)).toBeCloseTo(28, 1);
  expect(await nameLeft(2)).toBeCloseTo(await nameLeft(0), 1);
}, 60_000);

test("the parent sees a folded question and the child keeps the answer card", async () => {
  await roster();
  const page = await open("Menus on Reka");
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  await chat.getByText("Started.", { exact: true }).waitFor();
  await chat.getByRole("button", { name: /Menu tests asks.*Favourite colour\?/u }).waitFor();
  expect(await chat.locator(".question-deck").count()).toBe(0);
  expect(await chat.locator("[data-lane-row]").count()).toBe(0);
  expect(await chat.getByRole("button", { name: "Lanes", exact: true }).count()).toBe(0);
  expect(await chat.getByRole("button", { name: "Submit", exact: false }).count()).toBe(0);
  const row = page.locator('[data-chat-row][data-group="needs"]').and(page.getByRole("link", { name: "Menu tests", exact: true }));
  await row.waitFor();
  await row.press("Enter");
  await chat.locator(".question-deck").getByText("Favourite colour?", { exact: true }).waitFor();
}, 60_000);

test("on a phone the child takes the same step in and nothing runs past the screen", async () => {
  await roster();
  const page = await open("Lead");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  const rows = page.locator(".lanes-view [data-lane-row]");
  const name = async (index: number) => (await rows.nth(index).locator(".lane-title").boundingBox())!.x;
  expect(await name(1) - await name(0)).toBeCloseTo(28, 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // Where a lane came from is whole.
  for (const index of [0, 1, 2]) {
    expect(await rows.nth(index).locator(".lane-related").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  const tree = page.getByRole("list", { name: / lead and lanes$/u });
  await tree.waitFor();
  const left = async (title: string) => (await tree.getByRole("link", { name: title, exact: true }).locator(".row-title").boundingBox())!.x;
  expect(await left("Menu tests") - await left("Menus on Reka")).toBeCloseTo(16, 1);
  expect((await tree.getByRole("link", { name: "Menu tests", exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(40);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}, 60_000);

// The lanes have short names, models and reports.
const LONG = "Door test with a name that is far too long for one row of the list";
const REPLY = [
  "The door opens without resistance and closes without scraping the frame.",
  "The latch still needs a second check. I marked the parts that move under load.",
  "The hinge-side gap is even from top to bottom. The handle returns to the same position each time.",
  "The final check is to close the door slowly with the latch fully extended, then repeat with the handle held down.",
].join("\n");
const EXCERPT = REPLY.slice(0, CHAT_PEEK_REPLY_UNITS) + "…";
async function named(finalWord = "DONE") {
  const models = [{ value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" },
    ...[["claude-opus-5-5", "Opus 5.5"], ["claude-sonnet-5-5", "Sonnet 5.5"]].map(([value, displayName]) => ({ value: value!, displayName: displayName!,
      description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] }))];
  world.fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => models }); };
  const lead = await world.openChat("Lead");
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    const first = world.fake.queries.length;
    const sent = await peer.command({ ...command("chat.send", { ...lead, generation, text: "Run three lanes.", effort: "default", approvals: true }), serverLaunchId });
    expect(sent.status).toBe("accepted");
    await world.reply(lead, "Three lanes are running.", first);
    await peer.find((frame): frame is ChatView => !(frame instanceof Uint8Array) && frame.type === "chat.view"
      && frame.turn?.id === sent.result?.turnId && frame.turn?.outcome === "completed");
  }, true);
  await world.setLead(lead, null);
  const start = async (caller: Chat, name: string, reply: string, ...args: string[]) => {
    const before = world.fake.queries.length;
    await lanehouse(caller, "start", "--role", "build", "--here", "--name", name, "--message", "Read the task file and write the report.", ...args);
    const row = (await lanes()).find((lane) => lane.title === name)!;
    const chat = { agentId: row.id, sessionId: row.sessionId };
    await world.reply(chat, reply, before);
    return { ...chat, id: row.id.slice(0, 8) };
  };
  const bell = await start(lead, "Bell tests", "STATUS: DONE the bell says done", "--model", "claude-sonnet-5-5", "--effort", "low");
  await world.reply(lead, "The bell is done.");
  const door = await start(lead, LONG, "STATUS: NEEDS_CONTEXT child started", "--model", "claude-opus-5-5", "--effort", "medium");
  await world.reply(lead, "The door waits.");
  await start(door, "Color choice", "STATUS: DONE red");
  const text = `${REPLY}\nSTATUS: ${finalWord} red`;
  const newest = await world.reply(door, text);
  const native = newest.options.sessionId ?? newest.options.resume!;
  world.fake.save(native, newest.options.cwd ?? world.root, [{
    type: "assistant", uuid: crypto.randomUUID(), session_id: native, parent_tool_use_id: null, parent_agent_id: null,
    message: { id: "door-final-reply", role: "assistant", content: [{ type: "text", text }] },
  }]);
  if (finalWord === "DONE") await world.reply(lead, "The door is red.");
  else {
    // Keep the lead on this delivered report so the next lane report must wait.
    const query = world.queries.get(lead.agentId)!;
    const prompt = await query.nextPrompt();
    expect(prompt?.message.content).toContain(`STATUS: ${finalWord} red`);
    query.echo(prompt!);
  }
  return { lead, bell, door };
}

test("rows say the name and STATUS, their tooltips the model and effort; a report is a card that opens its lane", async () => {
  const { bell, door } = await named();
  const page = await open("Lead");
  const tree = page.getByRole("list", { name: / lead and lanes$/u });
  const row = (title: string) => tree.getByRole("link", { name: title, exact: true });
  await row("Bell tests").getByText("DONE the bell says done", { exact: true }).waitFor();
  await row("Bell tests").and(page.locator('[title*="Sonnet 5.5 · Low"]')).waitFor();
  await row(LONG).and(page.locator('[title*="Opus 5.5 · Medium"]')).waitFor();
  expect(await row("Lead").getAttribute("title")).toContain("Claude Code's model");
  expect(await row("Lead").locator(".row-lead").textContent()).toBe("Lead");
  const fits = async (width: number) => {
    // The long name ends in an ellipsis; the check before it is level with it.
    const name = row(LONG).locator(".row-title");
    const mark = row(LONG).locator('[data-agent-mark="done"]');
    expect(await name.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    const [a, b, line] = [(await name.boundingBox())!, (await mark.boundingBox())!, (await row(LONG).locator(".row-line").boundingBox())!];
    expect(a.x).toBeGreaterThanOrEqual(b.x + b.width);
    expect(Math.abs(a.y + a.height / 2 - b.y - b.height / 2)).toBeLessThan(4);
    expect(line.x).toBeCloseTo(a.x, 0);
    expect(line.y).toBeGreaterThanOrEqual(a.y + a.height - 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  };
  await fits(1280);

  const chat = page.getByRole("region", { name: "Chat", exact: true });
  const reports = chat.locator('[data-role="report"]');
  expect(await reports.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")))).toEqual([
    "Report from lane Bell tests, DONE, the bell says done",
    `Report from lane ${LONG}, NEEDS_CONTEXT, child started`,
    `Report from lane ${LONG}, DONE, red`,
  ]);
  expect(await chat.locator(".user-message").count()).toBe(1);
  expect(await row("Color choice").getAttribute("aria-description")).toContain(`from ${LONG}`);
  const older = reports.nth(1);
  await older.getByRole("button").click();
  await older.getByText("needs context child started", { exact: true }).waitFor();
  expect(await older.locator(".lane-reply").count()).toBe(0);
  await reports.first().getByRole("button").click();
  await reports.first().getByText("done the bell says done", { exact: true }).waitFor();
  expect(await reports.first().innerHTML()).not.toMatch(/Automatic report|lanehouse lane read/u);
  await chat.locator('[data-lane-row]').filter({ hasText: "Bell tests" }).getByText("started", { exact: true }).waitFor();
  await reports.first().getByRole("button", { name: "Open lane", exact: true }).click();
  await chat.getByRole("heading", { name: `Bell tests ${bell.id}`, exact: true }).waitFor();
  // The parent lane's own chat shows its child's report the same way.
  await row(LONG).click();
  await reports.getByText("Color choice", { exact: true }).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  // On a phone the header's room is the name's; the id is in its description. On desktop both show (above).
  expect(await chat.locator(".room-lane-id").isVisible()).toBe(false);
  expect(await chat.locator(".room-title h2").getAttribute("aria-description")).toBe(`Lane ${door.id}`);
  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await tree.waitFor();
  await fits(390);
}, 60_000);

test("Details opens the latest report by keyboard, keeps a finishing lane focused and opens it when its report is unavailable", async () => {
  const { lead } = await named("NEEDS_CONTEXT");
  world.clock.advance(180_000);
  const before = world.fake.queries.length;
  const working = await lane(lead, "Cover the edge");
  const query = await world.fake.liveQuery(before);
  const page = await open("Lead");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const dismiss = page.getByRole("button", { name: "Dismiss", exact: true });
  for (let index = 0; index < 2 && await dismiss.isVisible(); index++) await dismiss.click();
  const card = page.getByRole("complementary", { name: "Chat details", exact: true });
  const toggle = page.getByRole("button", { name: "Chat details", exact: true });
  const report = page.getByRole("button", { name: `Report from lane ${LONG}, NEEDS_CONTEXT, red`, exact: true });
  const workingButton = card.getByRole("button", { name: /^Lane Cover the edge, working/u });
  const thread = page.locator(".conversation-thread");
  const shots = process.env.LANEHOUSE_FRAME_SHOTS;
  const capture = async (name: string) => {
    if (!shots) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: join(shots, `lanes-card-${name}-${colorScheme}.png`), animations: "disabled" });
    }
  };
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (!(await card.isVisible())) await toggle.click();
    await card.getByText("1 needs you", { exact: true }).waitFor();
    await workingButton.getByText(/^\d+s$/u).waitFor();
    expect(await card.getByRole("button", { name: "2 done", expanded: false }).isVisible()).toBe(true);
    if (width === 390) expect((await workingButton.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await capture(`${width}-details`);
    await card.getByRole("button", { name: "2 done", expanded: false }).press("Enter");
    await card.getByRole("button", { name: `Lane ${LONG}, NEEDS_CONTEXT, red`, exact: true }).press("Enter");
    await report.and(page.locator(":focus")).waitFor();
    expect(await report.getAttribute("aria-expanded")).toBe("true");
    const expanded = report.locator("..");
    await expanded.getByText(EXCERPT, { exact: true }).waitFor();
    expect(await expanded.locator(".lane-reply").textContent()).toBe(EXCERPT);
    expect(await expanded.locator(".conversation-lane-body").textContent()).not.toMatch(/Automatic report|lanehouse lane read|needs context red/u);
    const openLane = await expanded.getByRole("button", { name: "Open lane", exact: true }).elementHandle();
    const checkOpenLane = () => page.waitForFunction((button) => {
      const viewport = button.closest(".conversation-thread")?.getBoundingClientRect();
      return !!viewport && button.getBoundingClientRect().bottom <= viewport.bottom + 1;
    }, openLane);
    await checkOpenLane();
    if (width === 390) expect(await card.isVisible()).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await capture(`${width}-report`);
    if (width === 390) {
      // The visible thread can get shorter after the reply has already been revealed.
      await page.setViewportSize({ width, height: 780 });
      await checkOpenLane();
      await page.setViewportSize({ width, height: 844 });
    }
    await report.press("Enter");
  }
  await page.setViewportSize({ width: 1280, height: 844 });
  await card.waitFor();
  const jump = page.getByRole("button", { name: /Jump to latest/u });
  if (await jump.isVisible()) await jump.click();
  await jump.waitFor({ state: "hidden" });
  await workingButton.focus();
  const reportTop = async () => (await report.boundingBox())!.y;
  const anchor = await reportTop();
  query.final("finish-edge", { type: "text", text: "STATUS: DONE_WITH_CONCERNS Checked." });
  query.result();
  const finished = card.getByRole("button", { name: /^Lane Cover the edge, DONE_WITH_CONCERNS/u });
  await finished.and(page.locator(":focus")).waitFor();
  await page.getByRole("button", { name: "Jump to latest · 1 new", exact: true }).waitFor();
  expect(await reportTop()).toBeCloseTo(anchor, 0);
  await card.getByRole("button", { name: "2 done · 1 done with concerns", expanded: true }).waitFor();
  await finished.press("Enter");
  await page.locator(".room-title h2").getByText("Cover the edge", { exact: true }).waitFor();
  expect(await page.locator(".room-title h2").getByText(working.id, { exact: true }).isVisible()).toBe(true);
}, 60_000);
