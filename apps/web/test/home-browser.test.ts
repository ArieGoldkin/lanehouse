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
const question = "Which branch should the fix start from?";

async function startLane(lead: Chat, name: string) {
  const before = world.fake.queries.length;
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--name", name, "--message", "Read the task file."], io)).toBe(EXIT.ok);
  const query = await world.fake.liveQuery(before);
  query.init();
  query.echo((await query.nextPrompt())!);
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
  await world.say(lead, "Plan the batch.", "Four lanes are running.");
  await world.setLead(lead, null);
  void (await startLane(lead, "Codex lanes commit")).ask([{ question, header: "Branch", multiSelect: false,
    options: [{ label: "main", description: "The default branch" }, { label: "release", description: "The release branch" }] }]);
  for (const [name, reply] of [["Default context window", "STATUS: BLOCKED the test key is missing"], ["Fix the lane label", "STATUS: DONE tests pass"]] as const) {
    const query = await startLane(lead, name);
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: reply });
    query.result();
  }
  await startLane(lead, "Docs for the holder");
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
