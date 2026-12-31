import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { chooseRowAction, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The sidebar in a real browser, on the fake Claude: the order of the rows, what a moving row does to the focus and to
// a click, and where the Peek card goes. The first tests only read the roster; the later ones change it, in this order.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
let milestoneLead: Chat;
const queries = new Map<string, Awaited<ReturnType<LaneWorld["fake"]["liveQuery"]>>>();

async function startLane(lead: Chat, name: string) {
  const before = world.fake.queries.length;
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--name", name, "--message", "Read the task file."], world.io(lead))).toBe(EXIT.ok);
  const query = await world.fake.liveQuery(before);
  query.init();
  query.echo((await query.nextPrompt())!);
  queries.set(name, query);
  return query;
}
function ask(name: string, question: string) {
  void queries.get(name)!.ask([{ question, header: "Branch", multiSelect: false,
    options: [{ label: "main", description: "The default branch" }, { label: "release", description: "The release branch" }] }]);
}

beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-sidebar-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-sidebar-browser-");
  const lead = await world.openChat("Milestone lead");
  milestoneLead = lead;
  await world.say(lead, "Plan the batch.", "Four lanes are running.");
  await world.setLead(lead, null);
  await startLane(lead, "Docs for the holder");
  await startLane(lead, "Codex lanes commit");
  ask("Codex lanes commit", "Which branch should the fix start from?");
  await world.finishLaneWake(lead, "Which branch should the fix start from?");
  for (const [name, reply] of [["Fix the lane label", "STATUS: DONE tests pass"], ["Default context window", "STATUS: BLOCKED the test key is missing"]] as const) {
    const query = await startLane(lead, name);
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: reply });
    query.result();
    await world.finishLaneWake(lead, reply);
  }
  await world.say(await world.openChat("Release notes"), "Draft the notes.", "The draft is ready.");
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await world?.tearDown();
  if (web) await rm(web, { recursive: true, force: true });
});

async function launch(viewport: { width: number; height: number }, run: (page: Page) => Promise<void>, hash = "#/") {
  const context = await browser!.newContext({ viewport, colorScheme: "light" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(world.dir));
    await page.locator("[data-home] h1").waitFor();
    if (hash !== "#/") await page.evaluate((next) => { location.hash = next; }, hash);
    await run(page);
  } finally { await context.close(); }
}
async function shots(page: Page, name: string) {
  const folder = process.env.LANEHOUSE_SIDEBAR_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(folder, `${name}-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
const row = (page: Page, title: string) => sidebar(page).getByRole("link", { name: title, exact: true });
const titles = (page: Page) => sidebar(page).locator("[data-chat-row] .row-title").allInnerTexts();
const waitForTitles = (page: Page, expected: string[]) => page.waitForFunction((names) =>
  JSON.stringify([...document.querySelectorAll("[data-chat-row] .row-title")].map((node) => node.textContent)) === names, JSON.stringify(expected));
const sideways = (page: Page) => page.evaluate(() => {
  const list = document.querySelector(".list")!;
  return Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, list.scrollWidth - list.clientWidth);
});
const START = ["Milestone lead", "Default context window", "Codex lanes commit", "Fix the lane label", "Docs for the holder", "Release notes"];

test("the sidebar sorts lanes by urgency under their lead, with Home's number and phrases", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await waitForTitles(page, START);
    expect(await sidebar(page).locator("[data-needs-count]").innerText()).toBe("2");
    const phrase = (title: string) => row(page, title).locator(".row-phrase").innerText();
    for (const title of ["Default context window", "Codex lanes commit", "Fix the lane label"]) {
      const home = await page.locator("[data-home] li").filter({ hasText: title }).locator(".home-phrase").innerText();
      expect(await phrase(title)).toBe(home);
    }
    expect(await page.locator('[data-home-group="needs"] .home-title').allInnerTexts()).toEqual(["Default context window", "Codex lanes commit"]);
    // Every name has the line to itself up to its age, and shows whole.
    expect(await sidebar(page).locator(".row-title").evaluateAll((names) => names.every((name) => name.scrollWidth <= name.clientWidth))).toBe(true);
    expect(await sideways(page)).toBe(0);
    await shots(page, "sidebar-app-1440");
  });
}, 60_000);

test("Peek opens beside its row, inside the window, and a press elsewhere closes it", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await row(page, "Fix the lane label").click();
    await page.getByRole("heading", { name: /^Fix the lane label/u }).waitFor();
    const peek = page.getByRole("complementary", { name: "Peek", exact: true });
    const inside = async () => {
      const [card, list, target] = [(await peek.boundingBox())!, (await sidebar(page).boundingBox())!, (await row(page, "Codex lanes commit").boundingBox())!];
      const { width, height } = page.viewportSize()!;
      expect(card.x).toBeGreaterThanOrEqual(list.x + list.width);
      expect(card.x + card.width).toBeLessThanOrEqual(width);
      expect(card.y + card.height).toBeLessThanOrEqual(height);
      return { card, target };
    };
    await row(page, "Codex lanes commit").press(" ");
    await peek.getByText("Asks you a question", { exact: true }).waitFor();
    const { card, target } = await inside();
    expect(Math.abs(card.y - target.y)).toBeLessThan(40);
    expect(await peek.getByRole("button", { name: "Open beside", exact: true }).count()).toBe(1);
    await shots(page, "peek-app-1440");
    await page.keyboard.press("Escape");
    expect(await row(page, "Codex lanes commit").evaluate((node) => node === document.activeElement)).toBe(true);
    await page.setViewportSize({ width: 960, height: 420 });
    await row(page, "Codex lanes commit").press(" ");
    await peek.waitFor();
    await inside();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".main .room-title").click();
    await peek.waitFor({ state: "hidden" });
  });
}, 60_000);

test("on a phone the list fits, its controls are 40 px, and Peek fills the screen", async () => {
  await launch({ width: 390, height: 844 }, async (page) => {
    await row(page, "Codex lanes commit").waitFor();
    expect(await sideways(page)).toBe(0);
    for (const control of [row(page, "Codex lanes commit"), sidebar(page).locator(".home-link"), sidebar(page).locator(".chats-fold"),
      sidebar(page).getByRole("button", { name: "Peek at Codex lanes commit" }), sidebar(page).getByRole("button", { name: "Actions for Codex lanes commit" })]) {
      expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    }
    await shots(page, "sidebar-app-390");
    await sidebar(page).getByRole("button", { name: "Peek at Codex lanes commit" }).click();
    const peek = page.getByRole("complementary", { name: "Peek", exact: true });
    await peek.getByRole("button", { name: "Open question", exact: true }).waitFor();
    expect((await peek.boundingBox())!.width).toBe(390);
    await shots(page, "peek-app-390");
    await peek.getByRole("button", { name: "Open question", exact: true }).click();
    await page.locator(".question-deck").waitFor();
  }, "#/chats");
}, 60_000);

test("a folded project shows its most urgent chat, and Escape in the Close dialog returns to the row's button", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await waitForTitles(page, START);
    const fold = sidebar(page).locator(".project-fold");
    const name = sidebar(page).locator(".project-link");
    await fold.click();
    expect(await titles(page)).toEqual([]);
    expect(await name.locator('[data-summary="needs"]').innerText()).toBe("2");
    await shots(page, "folded-app-1440");
    await fold.click();
    await chooseRowAction(page, "Release notes", "Open terminal");
    await page.getByText("You have control", { exact: true }).waitFor();
    await chooseRowAction(page, "Release notes", "Close…");
    await page.getByRole("alertdialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("alertdialog").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Actions for Release notes");
  });
}, 60_000);

test("a row that moves keeps the keyboard's focus, and a click on it at once does nothing", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await waitForTitles(page, START);
    await row(page, "Docs for the holder").focus();
    ask("Docs for the holder", "Which page comes first?");
    await row(page, "Docs for the holder").getByText("Asked the lead", { exact: true }).waitFor();
    // Clicks the row right after it is shown in its new place, as a click under way would. The guard's clock stands
    // still from the move to the click, so a slow machine is inside the half second too.
    await page.evaluate(() => {
      const clock = performance.now.bind(performance);
      const stopped = clock();
      performance.now = () => stopped;
      const moved = document.querySelector<HTMLElement>('[aria-label="Docs for the holder"][data-chat-row]')!;
      const list = document.querySelector(".list")!;
      const place = () => [...list.querySelectorAll("[data-chat-row]")].indexOf(moved);
      const before = place();
      new MutationObserver((_, observer) => {
        if (place() === before || moved.dataset.group !== "needs") return;
        observer.disconnect();
        setTimeout(() => {
          moved.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
          performance.now = clock;
          Object.assign(window, { clickedAt: location.hash });
        }, 0);
      }).observe(list, { childList: true, subtree: true });
    });
    await world.finishLaneWake(milestoneLead, "Which page comes first?");
    await waitForTitles(page, ["Milestone lead", "Default context window", "Docs for the holder", "Codex lanes commit", "Fix the lane label", "Release notes"]);
    await page.waitForFunction(() => "clickedAt" in window);
    expect(await page.evaluate(() => (window as unknown as { clickedAt: string }).clickedAt)).not.toContain("#/chat/");
    expect(await row(page, "Docs for the holder").evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: /^Docs for the holder/u }).waitFor();
  });
}, 60_000);

test("a row keeps its highlight across its buttons and the space to the next row, and its age and buttons cross-fade", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    const item = (title: string) => sidebar(page).locator(".chat-item").filter({ has: page.getByRole("link", { name: title, exact: true }) });
    const look = (title: string) => item(title).evaluate((node) => {
      const style = (part: string) => getComputedStyle(node.querySelector(part)!);
      return { row: style(".chat-row").backgroundColor, age: style(".row-end").opacity,
        buttons: [".chat-action-trigger", ".row-peek"].map((part) => style(part).opacity) };
    });
    const settled = () => sidebar(page).evaluate(async (list) => { await Promise.all(list.getAnimations({ subtree: true })
      .filter((animation) => animation instanceof CSSTransition).map(({ finished }) => finished)); });
    const title = "Fix the lane label";
    await row(page, title).waitFor();
    const rest = await look(title);
    expect(rest).toMatchObject({ age: "1", buttons: ["0", "0"] });
    // Each part fades there, not at once. The browser says so itself, so a slow machine cannot miss it.
    const parts = [".chat-row", ".row-end", ".chat-action-trigger", ".row-peek"];
    await item(title).evaluate((node, parts) => {
      node.addEventListener("transitionend", ({ target }) => {
        const part = parts.find((name) => (target as Element).matches(name));
        if (part) (target as HTMLElement).dataset.faded = "";
      });
    }, parts);
    await row(page, title).locator(".row-title").hover();
    for (const part of parts) await item(title).locator(`${part}[data-faded]`).waitFor({ state: "attached" });
    await settled();
    const over = await look(title);
    expect(over).toMatchObject({ age: "0", buttons: ["1", "1"] });
    expect(over.row).not.toBe(rest.row);
    // The two buttons are one pair: same size, height and background.
    const pair = await item(title).locator(".chat-action-trigger, .row-peek").evaluateAll((buttons) => buttons.map((button) => {
      const { top, width, height } = button.getBoundingClientRect();
      return [top, width, height, getComputedStyle(button).backgroundColor];
    }));
    expect(pair[0]).toEqual(pair[1]!);
    // Each button answers the pointer with the same chip, and the row keeps its highlight.
    const chips: string[] = [];
    for (const part of [".chat-action-trigger", ".row-peek"]) {
      const button = item(title).locator(part);
      await button.hover();
      await page.waitForFunction((name) => document.querySelector(`.chat-item:hover ${name}:hover`), part);
      await settled();
      chips.push(await button.evaluate((node) => getComputedStyle(node).backgroundColor));
      expect((await look(title)).row).toBe(over.row);
    }
    expect(chips[0]).toBe(chips[1]!);
    expect(chips[0]).not.toBe(over.row);
    // No pixel between two rows belongs to neither of them.
    const gaps = await sidebar(page).locator(".project ul").first().evaluate((list) => {
      const rows = [...list.children].map((node) => node.getBoundingClientRect());
      return rows.slice(1).map((next, index) => next.top - rows[index]!.bottom);
    });
    expect(gaps.length).toBeGreaterThan(2);
    expect(gaps.every((gap) => gap === 0)).toBe(true);
    await page.mouse.move(900, 500);
    await page.waitForFunction(() => !document.querySelector(".chat-item:hover"));
    await settled();
    expect(await look(title)).toEqual(rest);
  });
}, 60_000);

test("with reduced motion nothing in the sidebar moves", async () => {
  await launch({ width: 1440, height: 900 }, async (page) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await sidebar(page).locator("*").evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node))
      .filter(({ animationName, animationIterationCount }) => animationName !== "none" && animationIterationCount === "infinite").length)).toBe(0);
    for (const part of [".fold-mark", ".home-link", ".project-link", ".chat-row", ".row-end", ".row-peek", ".chat-action-trigger"]) {
      expect([part, await sidebar(page).locator(part).first().evaluate((node) => getComputedStyle(node).transitionDuration)]).toEqual([part, "0s"]);
    }
  });
}, 60_000);

test("each row has its agent's icon before the phrase, and a long name keeps its full width", async () => {
  const long = "Compare the new holder restart with the old one on a slow machine";
  await world.wire(async (peer) => {
    for (const args of [{ profile: "codex-chat", title: "Codex review" }, { title: "Garden shell" }, { profile: "conversation", title: long }]) {
      expect((await peer.command(command("session.open", { projectRoot: world.root, ...args }))).status).toBe("applied");
    }
  });
  for (const width of [1440, 390]) {
    await launch({ width, height: width === 390 ? 844 : 900 }, async (page) => {
      for (const [title, name] of [["Milestone lead", "Claude"], ["Fix the lane label", "Claude"], ["Codex review", "Codex"], ["Garden shell", "Terminal"], [long, "Claude"]] as const) {
        const target = row(page, title);
        const icon = target.locator(".row-line > :first-child");
        expect(await icon.getAttribute("data-agent-icon")).toBe(name);
        const [mark, box, titleBox, phrase, line] = await Promise.all([target.locator("[data-agent-mark]"), icon, target.locator(".row-title"),
          target.locator(".row-phrase"), target.locator(".row-line")].map(async (part) => (await part.boundingBox())!));
        for (const size of [box!.width, box!.height]) { expect(size).toBeGreaterThanOrEqual(12); expect(size).toBeLessThanOrEqual(14); }
        expect(mark!.x + mark!.width).toBeLessThanOrEqual(box!.x);
        expect(box!.x).toBeCloseTo(titleBox!.x, 0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(phrase!.x);
        // Level with the phrase, and on its own line under the name.
        expect(Math.abs(box!.y + box!.height / 2 - phrase!.y - phrase!.height / 2)).toBeLessThanOrEqual(2);
        expect(line!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height - 1);
      }
      expect(await row(page, long).locator(".row-title").evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
      expect(await sideways(page)).toBe(0);
      await shots(page, `icons-app-${width}`);
    }, width === 390 ? "#/chats" : "#/");
  }
}, 60_000);
