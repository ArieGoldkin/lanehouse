import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Lane under lane: the lanes a lane started, in a real browser, on the fake Claude and Codex.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
// One build for the whole file: the tests only read it.
beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-lane-under-lane-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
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

test("the child's question is in the sidebar and its own chat, not in its parent's, which shows no lane rows and no Lanes switch", async () => {
  await roster();
  const page = await open("Menus on Reka");
  const chat = page.getByRole("region", { name: "Chat", exact: true });
  await chat.getByText("Started.", { exact: true }).waitFor();
  expect(await chat.locator("[data-lane-row]").count()).toBe(0);
  expect(await chat.getByRole("button", { name: "Lanes", exact: true }).count()).toBe(0);
  expect(await chat.getByRole("button", { name: "Submit", exact: false }).count()).toBe(0);
  await page.locator('[data-chat-row][data-group="needs"]').and(page.getByRole("link", { name: "Menu tests", exact: true })).waitFor();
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
async function named() {
  const models = [{ value: "default", displayName: "Default", resolvedModel: "claude-opus-5-5", description: "" },
    ...[["claude-opus-5-5", "Opus 5.5"], ["claude-sonnet-5-5", "Sonnet 5.5"]].map(([value, displayName]) => ({ value: value!, displayName: displayName!,
      description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] }))];
  world.fake.onQuery = (query) => { Object.assign(query, { supportedModels: async () => models }); };
  const lead = await world.openChat("Lead");
  await world.say(lead, "Run three lanes.", "Three lanes are running.");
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
  const color = await start(door, "Color choice", "STATUS: DONE red");
  await world.reply(door, "STATUS: DONE red");
  await world.reply(lead, "The door is red.");
  return { lead, bell, door, color };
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
  expect((await reports.allInnerTexts()).map((text) => text.replace(/\s+/gu, " ").trim())).toEqual([
    `Report from lane Bell tests ${bell.id} DONE the bell says done`,
    `Report from lane ${LONG} ${door.id} NEEDS_CONTEXT child started`,
    `Report from lane ${LONG} ${door.id} DONE red`,
  ]);
  expect(await chat.locator(".user-message").count()).toBe(1);
  expect(await row("Color choice").getAttribute("aria-description")).toContain(`from ${LONG}`);
  await reports.first().getByRole("button").click();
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
