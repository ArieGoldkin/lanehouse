import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { buildWeb } from "../build.ts";
import { CHATS_PALETTE_KEY, CHATS_THEME_KEY, PALETTES, type PaletteChoice } from "../src/chats/theme.ts";
import { openNewChatDialog, openNewLaneDialog, pairingLink, sidebar } from "./browser-fixture.ts";
import { contrast } from "./color-contrast.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Selected items, hover, keyboard focus and field edges, read from the pixels of the page: a token that looks right in
// the stylesheet can still paint another palette's color, or a ring that is cut off.
let web: string;
let browser: Browser | undefined;
let reader: Page;
const world = new LaneWorld();

async function git(...args: string[]) {
  const run = Bun.spawn(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: world.root, stdout: "ignore",
    env: { HOME: world.dir, PATH: process.env.PATH ?? "" } });
  expect(await run.exited).toBe(0);
}

// A turn that stays open, as the page would send it.
async function openTurn(chat: Chat, text: string) {
  const before = world.fake.queries.length;
  await world.wire(async (peer, launchId) => {
    const { generation } = await world.view(peer, chat);
    const ack = await peer.command({ ...command("chat.send", { ...chat, generation, text, effort: "default", approvals: true }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
  const query = await world.fake.liveQuery(before);
  query.init();
  query.echo((await query.nextPrompt())!);
  return query;
}

beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-accent-web-"));
  await buildWeb(false, web);
  world.webRoot = web;
  await world.setUp("lanehouse-accent-");
  await mkdir(join(world.root, "src"));
  await Bun.write(join(world.root, "src/menu.js"), "export const menu = [];\n");
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-q", "-m", "First version");
  const lead = await world.openChat("Website lead");
  await world.say(lead, "Plan the work", "One lane is running.");
  await world.setLead(lead, null);
  const before = world.fake.queries.length;
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--name", "Menu filter", "--message", "Add a filter."], world.io(lead))).toBe(EXIT.ok);
  const lane = await world.fake.liveQuery(before);
  lane.init();
  lane.echo((await lane.nextPrompt())!);
  lane.emit({ type: "system", subtype: "task_started", task_id: "helper", run_id: "run-helper", task_type: "local_agent", description: "Menu helper", is_backgrounded: true });
  await Bun.write(join(world.root, "src/menu.js"), "export const menu = [];\nexport const tags = [];\n");

  const question = await openTurn(await world.openChat("Opening days"), "Ask me first");
  void question.ask([{ question: "Does Monday stay closed?", header: "Monday", multiSelect: false,
    options: [{ label: "Stays closed", description: "As today" }, { label: "Opens", description: "As Tuesday" }] }]);
  const approval = await openTurn(await world.openChat("Test run"), "Run the tests");
  const toolUseID = `toolu_${crypto.randomUUID()}`;
  const input = { command: "node --test" };
  approval.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: "Bash", input });
  void approval.options.canUseTool!("Bash", input, { signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID() } as never);

  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
  reader = await browser.newPage();
}, 240_000);
afterAll(async () => {
  await browser?.close();
  await world.tearDown();
  if (web) await rm(web, { recursive: true, force: true });
});

type Box = { x: number; y: number; width: number; height: number };
const PAD = 6;

async function picture(page: Page, box: Box) {
  const clip = { x: Math.floor(box.x) - PAD, y: Math.floor(box.y) - PAD, width: Math.ceil(box.width) + 2 * PAD, height: Math.ceil(box.height) + 2 * PAD };
  return (await page.screenshot({ clip, caret: "hide", animations: "disabled" })).toString("base64");
}

// The pixels at the given points of a picture, as hex.
const pixels = (image: string, points: [number, number][]) => reader.evaluate(async ([data, at]) => {
  const source = new Image();
  source.src = "data:image/png;base64," + data;
  await source.decode();
  const canvas = Object.assign(document.createElement("canvas"), { width: source.width, height: source.height }).getContext("2d")!;
  canvas.drawImage(source, 0, 0);
  return at.map(([x, y]) => "#" + [...canvas.getImageData(x, y, 1, 1).data].slice(0, 3).map((value) => value.toString(16).padStart(2, "0")).join(""));
}, [image, points] as const);

// What surrounds an item, its edge and its fill, from the middle of its top side inwards.
async function painted(page: Page, target: Locator, inset = 4) {
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  const middle = PAD + Math.floor(box.width / 2);
  // An item can sit on a part of a pixel, so its edge is the strongest line within one pixel of its top.
  const [outside, fill, ...edges] = await pixels(await picture(page, box), [[middle, PAD - 3], [middle, PAD + inset], [middle, PAD - 1], [middle, PAD], [middle, PAD + 1]]);
  const edge = edges.reduce((best, color) => contrast(color, outside!) > contrast(best, outside!) ? color : best);
  return { outside: outside!, edge, fill: fill! };
}

// How many pixels change by 3:1 or more when the focused item loses its focus. A cut-off ring changes too few.
async function ring(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  const focused = await picture(page, box);
  await target.evaluate((element: HTMLElement) => element.blur());
  const plain = await picture(page, box);
  await target.evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
  const changed = await reader.evaluate(async (images) => {
    const [first, second] = await Promise.all(images.map(async (data) => {
      const source = new Image();
      source.src = "data:image/png;base64," + data;
      await source.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: source.width, height: source.height }).getContext("2d")!;
      canvas.drawImage(source, 0, 0);
      return canvas.getImageData(0, 0, source.width, source.height).data;
    }));
    const light = (data: Uint8ClampedArray, at: number) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
      const value = data[at + index]! / 255;
      return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    let count = 0;
    for (let at = 0; at < first!.length; at += 4) {
      const [a, b] = [light(first!, at), light(second!, at)];
      if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 3) count++;
    }
    return count;
  }, [focused, plain]);
  // A ring two pixels wide all around; rounded corners take a little away.
  return changed / (4 * (box.width + box.height));
}

async function shownIn(scheme: "light" | "dark", palette: PaletteChoice, run: (page: Page) => Promise<void>) {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.addInitScript((entries) => { for (const [key, value] of entries) localStorage.setItem(key!, JSON.stringify(value)); },
      [[CHATS_THEME_KEY, scheme], [CHATS_PALETTE_KEY, palette]]);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Website lead", exact: true }).waitFor();
    await run(page);
  } finally { await context.close(); }
}

const hue = (hex: string) => {
  const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
  return Math.atan2(Math.sqrt(3) * (green - blue), 2 * red - green - blue) * 180 / Math.PI;
};
const hueDistance = (first: string, second: string) => Math.abs(((hue(first) - hue(second) + 540) % 360) - 180);

for (const scheme of ["light", "dark"] as const) {
  test(`selected items, hover, focus and fields in every palette, ${scheme}`, async () => {
    for (const palette of PALETTES) await shownIn(scheme, palette, async (page) => {
      const label = (what: string) => `${palette} ${scheme}: ${what}`;
      const accent = await page.evaluate(() => {
        const probe = document.querySelector(".chats-view")!.appendChild(document.createElement("i"));
        probe.style.color = "var(--accent)";
        const color = getComputedStyle(probe).color.match(/\d+/g)!.slice(0, 3).map((value) => Number(value).toString(16).padStart(2, "0")).join("");
        probe.remove();
        return "#" + color;
      });
      const rest = () => page.mouse.move(1270, 890);
      const row = (name: string) => sidebar(page).getByRole("link", { name, exact: true });
      async function selected(what: string, target: Locator, inset?: number) {
        await rest();
        const still = await painted(page, target, inset);
        expect(hueDistance(still.edge, accent), label(`${what} edge ${still.edge} has the accent's hue ${accent}`)).toBeLessThan(12);
        expect(contrast(still.edge, still.outside), label(`${what} edge`)).toBeGreaterThanOrEqual(3);
        expect(still.fill, label(`${what} has a fill`)).not.toBe(still.outside);
        await target.hover();
        expect(await painted(page, target, inset), label(`${what} under the mouse`)).toEqual(still);
        await rest();
      }
      async function field(what: string, target: Locator) {
        await target.evaluate((element: HTMLElement) => element.blur());
        const { edge, outside } = await painted(page, target);
        expect(contrast(edge, outside), label(`${what} field`)).toBeGreaterThanOrEqual(3);
      }
      async function focus(what: string, target: Locator) {
        await rest();
        await target.focus();
        // A key press first, so the browser shows focus as it does for the keyboard.
        await page.keyboard.press("Shift");
        expect(await ring(page, target), label(`${what} focus`)).toBeGreaterThanOrEqual(0.8);
      }

      await row("Opening days").click();
      await selected("open chat", row("Opening days"));
      await focus("open chat", row("Opening days"));
      await field("search", sidebar(page).locator(".chat-search"));
      await field("message", page.locator(".conversation-composer"));
      const option = page.locator(".question-option").first();
      if (await option.getAttribute("aria-pressed") !== "true") await option.click();
      await selected("answer", option);
      await focus("answer", option);
      await field("other answer", page.getByRole("textbox", { name: "Other answer" }));
      await focus("Send answers", page.getByRole("button", { name: "Send answers", exact: true }));

      await row("Test run").click();
      await focus("Allow once", page.getByRole("button", { name: "Allow once", exact: true }));
      await focus("Deny", page.getByRole("button", { name: "Deny", exact: true }));

      await page.keyboard.press("ControlOrMeta+k");
      await selected("search result", page.locator(".command-option[data-highlighted]"));
      await page.keyboard.press("Escape");

      await row("Website lead").hover();
      await page.getByRole("button", { name: "Peek at Website lead", exact: true }).click();
      await focus("Peek", page.locator(".peek-button.primary"));
      await page.keyboard.press("Escape");

      await row("Menu filter").click();
      await page.locator(".room-header").getByRole("button", { name: "Actions for Menu filter", exact: true }).press("Enter");
      await page.getByRole("menuitem", { name: "Helpers and commands", exact: true }).press("Enter");
      const helper = page.locator('.helper-list button[aria-pressed="true"]');
      await selected("helper", helper);
      await focus("helper", helper);
      await page.locator('button[title^="Show or hide what changed"]').click();
      await page.getByRole("button", { name: "Review changes", exact: true }).click();
      await selected("changed file", page.locator('.review-files > [aria-current="true"]'), 3);
      await focus("changed file", page.locator('.review-files > [aria-current="true"]'));
      await page.getByRole("button", { name: "Comment on line 2", exact: true }).first().focus();
      await page.keyboard.press("Enter");
      await field("review comment", page.getByRole("textbox", { name: "Your comment" }));
      await page.keyboard.press("Escape");

      const chat = await openNewChatDialog(page);
      await chat.getByLabel("Folder", { exact: true }).fill(world.root);
      await field("name", chat.getByLabel("Name", { exact: true }));
      await field("mode", chat.getByLabel("Mode", { exact: true }));
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")?.disabled);
      await focus("Start chat", chat.getByRole("button", { name: "Start chat", exact: true }));
      await page.keyboard.press("Escape");

      await row("Website lead").click();
      await openNewLaneDialog(page);
      await selected("lane choice", page.locator(".lane-card-option:has(> input:checked)").first());
      await field("lane name", page.locator(".lane-card-field").first());
    });
  }, 240_000);
}
