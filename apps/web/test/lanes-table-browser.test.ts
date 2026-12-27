import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The lead's lanes as a table on a wide screen and as a list on a phone, in a real browser.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
// One build for the whole file: the tests only read it.
beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-lanes-table-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 60_000);
afterAll(() => rm(web, { recursive: true, force: true }));
beforeEach(async () => {
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-lanes-table-browser-");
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
    const prompt = (await query.nextPrompt())!;
    query.echo(prompt);
    const native = query.options.sessionId!;
    world.fake.save(native, query.options.cwd!, [{ type: "user", uuid: prompt.uuid!, session_id: native,
      message: prompt.message, parent_agent_id: null, parent_tool_use_id: null }]);
  }
  return { ...chat, id: row.id.slice(0, 8) };
}


async function roster() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Plan the batch.", "Three lanes are running.");
  await world.setLead(lead, null);
  await lane(lead, "Peek working time");
  await lane(lead, "Docs pass", { reply: "The docs are done.\n\nSTATUS: DONE the docs name every command, with an example for each of them" });
  await lane(lead, "Menu tests", { reply: "I need a choice.\n\nSTATUS: BLOCKED two menus share one name" });
}

async function open(width: number, notifications = false): Promise<Page> {
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8_000);
  if (notifications) await page.addInitScript(() => {
    localStorage.setItem("lanehouse.chats.notifications", "true");
    const alerts: string[] = [];
    Object.assign(window, { alerts });
    Object.defineProperty(window, "Notification", { value: class extends EventTarget {
      static permission = "granted";
      static requestPermission() { return Promise.resolve("granted"); }
      constructor(title: string) { super(); alerts.push(title); }
    } });
  });
  await page.goto(await pairingLink(world.dir));
  await sidebar(page).getByRole("link", { name: "Lead", exact: true }).click();
  await page.setViewportSize({ width, height: 900 });
  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  return page;
}

test("the table has the sidebar's order and phrases; a DONE lane offers Close… only after its reply is read", async () => {
  await roster();
  const page = await open(1440);
  const table = page.getByRole("table", { name: "Open lanes" });
  const rows = table.locator("[data-lane-row]");
  const side = page.getByRole("list", { name: / lead and lanes$/u });
  const names = ["Docs pass", "Peek working time", "Menu tests"];
  expect(await rows.locator(".lane-title").allInnerTexts()).toEqual(names);
  expect(await side.locator(".row-title").allInnerTexts()).toEqual(["Lead", ...names]);
  expect((await rows.locator(".lane-phrase").allInnerTexts()).filter((_, index) => index !== 1))
    .toEqual((await side.locator(".row-phrase").allInnerTexts()).slice(-3).filter((_, index) => index !== 1));
  expect(await rows.last().locator(".lane-phrase").innerText()).toBe("Asked the lead");
  const row = (name: string) => rows.filter({ hasText: name });
  await row("Docs pass").getByRole("button", { name: "Open Docs pass", exact: true }).click();
  await page.getByRole("heading", { name: /^Docs pass/u }).waitFor();
  await side.getByRole("link", { name: "Lead", exact: true }).click();
  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  await row("Docs pass").getByRole("button", { name: "Close… Docs pass", exact: true }).click();
  await page.getByRole("alertdialog", { name: "Close Docs pass?" }).waitFor();
}, 60_000);

test("on a phone the table is a list: nothing scrolls sideways, role, id and branch are in the row, controls are 40 px", async () => {
  await roster();
  const page = await open(390);
  const rows = page.locator(".lanes-view [data-lane-row]");
  await rows.first().waitFor();
  const open_ = await lanes();
  for (const name of ["Menu tests", "Docs pass", "Peek working time"]) {
    const row = rows.filter({ hasText: name });
    const { id } = open_.find(({ title }) => title === name)!;
    // A short name keeps to one line.
    expect((await row.locator(".lane-title").boundingBox())!.height).toBeLessThan(24);
    const facts = row.locator(".lane-facts");
    expect(await facts.isVisible()).toBe(true);
    expect(await facts.innerText()).toMatch(new RegExp(`build · ${id.slice(0, 8)} · .*lanehouse/`, "u"));
    const box = (await row.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    for (const control of await row.locator(".lane-action, .chat-action-trigger").all()) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  }
  const sideways = await page.locator(".lanes-view").evaluate((view) => view.scrollWidth - view.clientWidth);
  expect(sideways).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  // The phone on its side is wide enough for the table, but still has no tooltip.
  await page.setViewportSize({ width: 844, height: 390 });
  for (const facts of await rows.locator(".lane-facts").all()) expect(await facts.isVisible()).toBe(true);
  expect(await page.locator(".lanes-view").evaluate((view) => view.scrollWidth - view.clientWidth)).toBe(0);
}, 60_000);

test("the page keeps a question answerable while the lead has it and shows the lead's pass", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  const worker = await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const answer = query.ask([{ question: "Which menu?", header: "Menu", options: [
    { label: "Main", description: "Main menu" }, { label: "Other", description: "Other menu" },
  ] }]);
  const page = await open(1440);
  const table = page.getByRole("table", { name: "Open lanes" });
  const row = table.locator("[data-lane-row]").filter({ hasText: "Menu question" });
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  await sidebar(page).getByRole("link", { name: "Menu question", exact: true }).click();
  const question = page.locator(".question-deck");
  await question.getByText("Which menu?", { exact: true }).waitFor();
  const frame = await world.wire((peer) => world.view(peer, { sessionId: worker.sessionId, agentId: worker.agentId }));
  await lanehouse(lead, "pass", worker.id, frame.requests![0]!.id, "The owner knows", "Choose Main");
  await question.getByText("The owner knows", { exact: true }).waitFor();
  await question.getByText("Choose Main", { exact: true }).waitFor();
  await question.getByText("Main", { exact: true }).click();
  await question.getByRole("button", { name: "Send answers" }).click();
  expect(await answer).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which menu?": "Main" } } });
}, 60_000);

test.each(["question", "report"] as const)("desktop alerts once when a held %s becomes the user's", async (kind) => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const page = await open(1440, true);
  const alerts = () => page.evaluate(() => (window as unknown as { alerts: string[] }).alerts);
  const row = page.locator("[data-lane-row]").filter({ hasText: "Menu question" });
  if (kind === "question") void query.ask([{ question: "Which menu?", options: [{ label: "Main", description: "Main menu" }] }]);
  else {
    query.final("msg_report", { type: "text", text: "STATUS: CHECKPOINT Did the menu change?" });
    query.result();
  }
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  await Bun.sleep(180);
  expect(await alerts()).toEqual([]);
  if (kind === "question") {
    void query.options.canUseTool!("Bash", { command: "printf sample" }, {
      signal: new AbortController().signal, toolUseID: "toolu_permission", requestId: crypto.randomUUID(),
    });
    await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Approval needed"));
    expect(await alerts()).toEqual(["Approval needed"]);
  }
  world.clock.advance(180_001);
  const title = kind === "question" ? "Answer needed" : "Chat completed";
  await page.waitForFunction((title) => (window as unknown as { alerts: string[] }).alerts.includes(title), title);
  await Bun.sleep(180);
  expect(await alerts()).toEqual(kind === "question" ? ["Approval needed", title] : [title]);
}, 60_000);

test("the lead's question preview folds command details and survives a page reload", async () => {
  const lead = await world.openChat("Lead");
  const leadQuery = await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const page = await open(1440);
  await page.getByRole("button", { name: "Lanes", exact: true }).click();
  void query.ask([{ question: "Which menu?", options: [{ label: "Main", description: "Main menu" }] }]);
  const prompt = (await leadQuery.nextPrompt())!;
  leadQuery.echo(prompt);
  const row = page.getByRole("button", { name: /Menu question asks.*Which menu/u });
  await row.waitFor();
  await page.reload();
  await row.waitFor();
  const detail = page.getByText(/lane answer .*--pick q1=OPTION/u);
  expect(await detail.isVisible()).toBe(false);
  await row.click();
  await detail.waitFor();
}, 60_000);

const alertsOn = (page: Page) => page.evaluate(() => (window as unknown as { alerts: string[] }).alerts);
const workerLink = (page: Page, title: string) => sidebar(page).getByRole("link", { name: title, exact: true });

test("a Codex question alerts only after its hold ends and keeps its live answer through reload", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  const page = await open(1440, true);
  await lanehouse(lead, "start", "--role", "build", "--agent", "codex", "--here", "--name", "Colour lane", "--message", "ask me");
  const child = (await lanes()).find(({ title }) => title === "Colour lane")!;
  const row = workerLink(page, "Colour lane");
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  expect(await alertsOn(page)).toEqual([]);
  await world.finishLaneWake(lead, "Favourite colour?");
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Answer needed"));
  expect(await alertsOn(page)).toEqual(["Answer needed"]);
  await row.press("Enter");
  await page.locator(".question-deck").getByText("Favourite colour?", { exact: true }).waitFor();
  const view = await world.wire((peer) => world.view(peer, { sessionId: child.sessionId, agentId: child.id }));
  await lanehouse(lead, "answer", child.id.slice(0, 8), view.requests![0]!.id, "--pick", "q1=o2");
  const attribution = page.locator(".question-record dd").filter({ hasText: /^Answered by the lead.*Blue$/u });
  await attribution.waitFor();
  await page.reload();
  await attribution.waitFor();
  await world.launch.stop();
  await page.locator('[data-connection="reconnecting"]').waitFor();
  await world.start();
  await page.getByText(/chosen Favourite colour\?/u).waitFor();
  await attribution.waitFor({ state: "detached" });
}, 60_000);

test("an unled lane alerts on a new question, and opening the page again is quiet", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const page = await open(1440, true);
  await world.setLead(null, lead);
  void query.ask([{ question: "Which menu?", options: [{ label: "Main" }] }]);
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Answer needed"));
  expect(await alertsOn(page)).toEqual(["Answer needed"]);
  await page.evaluate(() => localStorage.removeItem("lanehouse.chats.notification-claims"));
  await page.reload();
  await workerLink(page, "Menu question").getByText("Asks you a question", { exact: true }).waitFor();
  // A real new alert serves as a barrier for the notification queue after reload.
  void query.options.canUseTool!("Bash", { command: "printf sample" }, {
    signal: new AbortController().signal, toolUseID: "toolu_reload_permission", requestId: crypto.randomUUID(),
  });
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Approval needed"));
  expect(await alertsOn(page)).toEqual(["Approval needed"]);
}, 60_000);

test.each(["question", "BLOCKED", "CHECKPOINT"] as const)("a held %s alerts after server restart with the page open", async (kind) => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  const child = await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const page = await open(1440, true);
  const row = workerLink(page, "Menu question");
  const questions = [{ question: "Which menu?", options: [{ label: "Main" }] }];
  if (kind === "question") void query.ask(questions);
  else {
    query.final("msg_report", { type: "text", text: `STATUS: ${kind} Need the owner` });
    query.result();
  }
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  expect(await alertsOn(page)).toEqual([]);
  if (kind === "question") {
    const { requests } = await world.wire((peer) => world.view(peer, { agentId: child.agentId, sessionId: child.sessionId }));
    const native = query.options.sessionId!;
    const saved = world.fake.sessions.get(native)!;
    world.fake.save(native, query.options.cwd!, [...saved.messages, { type: "assistant", uuid: crypto.randomUUID(), session_id: native,
      message: { content: [{ type: "tool_use", id: requests![0]!.entryId!.slice(5), name: "AskUserQuestion", input: { questions } }] },
      parent_agent_id: null, parent_tool_use_id: null }]);
  }
  await world.launch.stop();
  await world.start();
  const alert = kind === "question" ? "Answer needed" : "Chat completed";
  await page.waitForFunction((title) => (window as unknown as { alerts: string[] }).alerts.includes(title), alert);
  expect(await alertsOn(page)).toEqual([alert]);
  expect(await row.getByText("Asked the lead", { exact: true }).count()).toBe(0);
}, 60_000);

test("an answered checkpoint stays quiet when the lane needs a new answer or approval", async () => {
  const lead = await world.openChat("Lead");
  const leadQuery = await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  const child = await lane(lead, "Menu question");
  const query = world.fake.queries.at(-1)!;
  const page = await open(1440, true);
  const row = workerLink(page, "Menu question");
  const report = "STATUS: CHECKPOINT Did the menu change?";
  query.final("msg_checkpoint", { type: "text", text: report });
  query.result();
  const wake = (await leadQuery.nextPrompt())!;
  expect(wake.message.content).toContain(report);
  leadQuery.echo(wake);
  await row.getByText("Asked the lead", { exact: true }).waitFor();

  await lanehouse(lead, "send", child.id, "The menu did change.");
  query.echo((await query.nextPrompt())!);
  await row.locator(".row-phrase").getByText(/^Working/u).waitFor();
  void query.ask([{ question: "Which menu?", options: [{ label: "Main" }] }]);
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  void query.options.canUseTool!("Bash", { command: "printf sample" }, {
    signal: new AbortController().signal, toolUseID: "toolu_after_checkpoint", requestId: crypto.randomUUID(),
  });
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Approval needed"));
  expect(await alertsOn(page)).toEqual(["Approval needed"]);
}, 60_000);

test("a report already waiting when the page opens stays quiet", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  await lane(lead, "Other menu");
  const query = world.fake.queries.at(-1)!;
  const report = "STATUS: BLOCKED Need the owner";
  await lane(lead, "Menu report", { reply: report });
  await world.finishLaneWake(lead, report);
  const page = await open(1440, true);
  await workerLink(page, "Menu report").getByText("BLOCKED Need the owner", { exact: true }).waitFor();
  void query.options.canUseTool!("Bash", { command: "printf sample" }, {
    signal: new AbortController().signal, toolUseID: "toolu_after_loading", requestId: crypto.randomUUID(),
  });
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Approval needed"));
  expect(await alertsOn(page)).toEqual(["Approval needed"]);
}, 60_000);

test("a working lane's prior reply stays quiet when it asks, and a new DONE report alerts", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "Watch this lane.");
  await world.setLead(lead, null);
  const child = await lane(lead, "Menu question", { reply: "The last reply." });
  const target = { agentId: child.agentId, sessionId: child.sessionId };
  await world.wire(async (peer, serverLaunchId) => {
    const view = await world.view(peer, target);
    if (view.turn?.outcome !== "completed") await peer.find((frame): frame is typeof view => !(frame instanceof Uint8Array)
      && frame.type === "chat.view" && frame.watchId === view.watchId && frame.turn?.outcome === "completed");
    expect(await peer.command({ ...command("chat.send", { ...target, generation: view.generation, text: "Keep working", effort: "default", approvals: true }),
      serverLaunchId })).toMatchObject({ status: "accepted" });
  });
  const query = world.queries.get(child.agentId)!;
  query.echo((await query.nextPrompt())!);
  const page = await open(1440, true);
  const row = workerLink(page, "Menu question");
  const decision = query.ask([{ question: "Which menu?", options: [{ label: "Main" }] }]);
  await row.getByText("Asked the lead", { exact: true }).waitFor();
  const view = await world.wire((peer) => world.view(peer, target));
  await lanehouse(lead, "answer", child.id, view.requests![0]!.id, "--pick", "q1=o1");
  await decision;
  query.final("msg_done", { type: "text", text: "STATUS: DONE Covered both menus" });
  query.result();
  await row.getByText("DONE Covered both menus", { exact: false }).waitFor();
  await page.waitForFunction(() => (window as unknown as { alerts: string[] }).alerts.includes("Chat completed"));
  expect(await alertsOn(page)).toEqual(["Chat completed"]);
}, 60_000);
