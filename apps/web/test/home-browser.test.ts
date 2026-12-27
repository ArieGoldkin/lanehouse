import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Home in a real browser, on the fake Claude. The tests share one roster and only read it,
// except the last one.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
let docsQuery: Awaited<ReturnType<typeof startLane>>;
let milestoneLead: Chat;
const question = "Which branch should the fix start from?";

async function startLane(lead: Chat, name: string) {
  const before = world.fake.queries.length;
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--name", name, "--message", "Read the task file."], io)).toBe(EXIT.ok);
  const query = await world.fake.liveQuery(before);
  query.init();
  const prompt = (await query.nextPrompt())!;
  query.echo(prompt);
  const sessionId = query.options.sessionId ?? query.options.resume!;
  world.fake.save(sessionId, world.root, [{ type: "user", uuid: prompt.uuid!, session_id: sessionId,
    message: prompt.message, parent_agent_id: null, parent_tool_use_id: null }]);
  return query;
}

beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-home-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-home-browser-");
  const lead = await world.openChat("Milestone lead");
  milestoneLead = lead;
  await world.say(lead, "Plan the batch.", "Four lanes are running.");
  await world.setLead(lead, null);
  void (await startLane(lead, "Codex lanes commit")).ask([{ question, header: "Branch", multiSelect: false,
    options: [{ label: "main", description: "The default branch" }, { label: "release", description: "The release branch" }] }]);
  await world.finishLaneWake(lead, question);
  for (const [name, reply] of [["Default context window", "STATUS: BLOCKED the test key is missing"], ["Fix the lane label", "STATUS: DONE tests pass"]] as const) {
    const query = await startLane(lead, name);
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: reply });
    query.result();
    await world.finishLaneWake(lead, reply);
  }
  docsQuery = await startLane(lead, "Docs for the holder");
  await world.say(await world.openChat("Release notes"), "Draft the notes.", "The draft is ready.");
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await world?.tearDown();
  if (web) await rm(web, { recursive: true, force: true });
});

async function launch(viewport: { width: number; height: number }, run: (page: Page) => Promise<void>) {
  const context = await browser!.newContext({ viewport, colorScheme: "light" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(world.dir));
    await page.getByRole("heading", { name: "2 lanes need you", exact: true }).waitFor();
    await run(page);
  } finally { await context.close(); }
}

async function shots(page: Page, width: number) {
  const folder = process.env.LANEHOUSE_HOME_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(folder, `home-app-${width}-${colorScheme}.png`), animations: "disabled" });
  }
}

const rows = (page: Page, group: string) => page.getByRole("region", { name: group, exact: true }).getByRole("listitem");
const sideways = (page: Page) => page.evaluate(() => {
  const main = document.querySelector(".main")!;
  return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, main.scrollWidth - main.clientWidth);
});

test("a launch opens Home with one phrase per chat, and the finished ones are not in the number", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await rows(page, "Needs you").filter({ hasText: "Codex lanes commit" }).getByText("Asks you a question", { exact: true }).waitFor();
    await rows(page, "Needs you").filter({ hasText: "Default context window" }).getByText("BLOCKED the test key is missing", { exact: true }).waitFor();
    await rows(page, "Working").filter({ hasText: "Docs for the holder" }).getByText(/^Working/u).waitFor();
    await rows(page, "Finished").filter({ hasText: "Fix the lane label" }).getByText("DONE tests pass", { exact: true }).waitFor();
    await rows(page, "Finished").filter({ hasText: "Release notes" }).getByText("New reply", { exact: true }).waitFor();
    expect(await rows(page, "Needs you").count()).toBe(2);
    expect(await sidebar(page).locator('[data-chat-row][data-group="needs"]').count()).toBe(2);
    expect(await sidebar(page).locator("[data-needs-count]").innerText()).toBe("2");
    expect(await page.getByRole("button", { name: /^Answer /u }).count()).toBe(1);
    expect(await sideways(page)).toBe(0);
    await shots(page, 1440);
  });
}, 60_000);

test("Back and forward move between Home and a chat, and a reload stays on the chat", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    const room = page.getByRole("heading", { name: /^Default context window/u });
    await rows(page, "Needs you").getByRole("link", { name: /^Default context window/u }).click();
    await room.waitFor();
    await page.goBack();
    await page.getByRole("heading", { name: "2 lanes need you", exact: true }).waitFor();
    await page.goForward();
    await room.waitFor();
    await page.reload();
    await room.waitFor();
    expect(await page.locator("[data-home]").count()).toBe(0);
  });
}, 60_000);

test("on a phone Home fits, its arrow opens the list, and Back returns", async () => {
  await launch({ width: 390, height: 844 }, async (page) => {
    expect(await sideways(page)).toBe(0);
    const answer = (await page.getByRole("button", { name: "Answer Codex lanes commit", exact: true }).boundingBox())!;
    expect(answer.height).toBeGreaterThanOrEqual(40);
    expect(answer.x + answer.width).toBeLessThanOrEqual(390);
    const arrow = page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true });
    const arrowBox = (await arrow.boundingBox())!;
    expect(arrowBox.height).toBeGreaterThanOrEqual(40);
    expect(arrowBox.x).toBeLessThan(20);
    await shots(page, 390);
    await arrow.click();
    await sidebar(page).waitFor();
    expect(await page.locator("[data-home]").isVisible()).toBe(false);
    await page.goBack();
    await page.getByRole("heading", { name: "2 lanes need you", exact: true }).waitFor();
  });
}, 60_000);

test("with reduced motion nothing on Home moves", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await page.locator("[data-home] .home-mark").evaluateAll((marks) => marks.map((mark) => getComputedStyle(mark))
      .filter(({ animationName, animationIterationCount }) => animationName !== "none" && animationIterationCount === "infinite").length)).toBe(0);
  });
}, 60_000);

test("Answer goes straight to the question; once it is answered the lane works on and the number drops", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await page.getByRole("button", { name: "Answer Codex lanes commit", exact: true }).click();
    await page.getByRole("heading", { name: /^Codex lanes commit/u }).waitFor();
    await page.locator(".main").getByText(question, { exact: true }).first().waitFor();
    await page.waitForFunction(() => !!document.activeElement?.closest(".question-deck"));
    await page.locator(".question-option").filter({ hasText: "The default branch" }).click();
    await page.locator(".question-deck").getByRole("button", { name: "Send answers", exact: true }).click();
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
    await page.getByRole("heading", { name: "1 lane needs you", exact: true }).waitFor();
    await rows(page, "Working").filter({ hasText: "Codex lanes commit" }).waitFor();
  });
}, 60_000);

test("a user Stop puts a named lane link on the lead's Home and sidebar rows until the lane continues", async () => {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(await pairingLink(world.dir));
    const name = "Docs for the holder";
    const notice = "You stopped Docs for the holder. This chat has not been told.";
    await page.locator("[data-home]").getByRole("link", { name: new RegExp(name, "u") }).click();
    await stopInPage(page, docsQuery);
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
    const leadRow = page.locator("[data-home] li").filter({ has: page.getByText("Milestone lead", { exact: true }) });
    const sidebarRow = sidebar(page).getByRole("listitem").filter({ has: page.getByRole("link", { name: "Milestone lead", exact: true }) });
    await leadRow.getByText(notice, { exact: true }).waitFor();
    await sidebarRow.getByText(notice, { exact: true }).waitFor();
    expect(await page.locator('[data-home-group="needs"] li').count()).toBe(await sidebar(page).locator("[data-needs-count]").innerText().then(Number));

    const folder = process.env.LANEHOUSE_LANE_TRUST_SHOTS;
    if (folder) await mkdir(folder, { recursive: true });
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      const link = leadRow.getByRole("link", { name, exact: true });
      await link.waitFor();
      expect(await sideways(page)).toBe(0);
      if (width === 390) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(40);
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        if (folder) await page.screenshot({ path: join(folder, `stopped-lane-${width}-${colorScheme}.png`), animations: "disabled" });
      }
    }
    await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
    const mobileLink = sidebarRow.getByRole("link", { name, exact: true });
    await mobileLink.waitFor();
    expect((await mobileLink.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    if (folder) for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: join(folder, `stopped-lane-sidebar-390-${colorScheme}.png`), animations: "disabled" });
    }
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
    await leadRow.getByRole("link", { name, exact: true }).press("Enter");
    await page.getByRole("heading", { name: new RegExp(name, "u") }).waitFor();
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Continue the work.");
    const before = world.fake.queries.length;
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const resumed = docsQuery.closed ? await world.fake.liveQuery(before) : docsQuery;
    if (resumed !== docsQuery) resumed.init();
    const prompt = (await resumed.nextPrompt())!;
    expect(prompt.message.content).toBe("Continue the work.");
    resumed.echo(prompt);
    await page.goto(new URL("#/", page.url()).href);
    await leadRow.getByText(notice, { exact: true }).waitFor({ state: "hidden" });
    resumed.result();
  } finally {
    await context.close();
  }
}, 60_000);

async function stopInPage(page: Page, query: Awaited<ReturnType<typeof startLane>>) {
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  for (let attempt = 0; attempt < 50 && !query.interrupts; attempt++) await Bun.sleep(10);
  expect(query.interrupts).toBe(1);
  query.result(true);
}

test("the fourth stopped lane is reached through the Lanes view overflow link", async () => {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(world.dir));
    for (const title of ["Stop one", "Stop two", "Stop three", "Stop four"]) {
      const query = await startLane(milestoneLead, title);
      const row = sidebar(page).getByRole("link", { name: title, exact: true }).and(page.locator("[data-chat-row]"));
      await row.waitFor();
      await page.goto(new URL((await row.getAttribute("href"))!, page.url()).href);
      await page.getByRole("heading", { name: new RegExp(title, "u") }).waitFor();
      await stopInPage(page, query);
    }
    await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
    const leadRow = page.locator("[data-home] li").filter({ has: page.getByText("Milestone lead", { exact: true }) });
    const more = leadRow.getByRole("link", { name: "and 1 more", exact: true });
    await more.waitFor();
    expect(await leadRow.locator(".stopped-lanes p").count()).toBe(3);
    expect(await leadRow.getByRole("link", { name: "Stop four", exact: true }).count()).toBe(0);
    await more.press("Enter");
    const lastLane = page.getByRole("table", { name: "Open lanes" }).getByText("Stop four", { exact: true });
    await lastLane.waitFor();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    await lastLane.waitFor({ state: "hidden" });
    await sidebar(page).getByRole("link", { name: "and 1 more", exact: true }).press("Enter");
    await lastLane.waitFor();
  } finally {
    await context.close();
  }
}, 60_000);
