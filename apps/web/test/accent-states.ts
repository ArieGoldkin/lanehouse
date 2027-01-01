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
import { openNewChatDialog, openNewLaneDialog, openSettings, pairingLink, sidebar, waitForLive } from "./browser-fixture.ts";
import { contrast } from "./color-contrast.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Selected items, hover, keyboard focus and field edges, read from the pixels of the page: a token that looks right in
// the stylesheet can still paint another palette's color, or a ring that is cut off.
// Each scheme has a test file of its own, so that CI can run the two at the same time.
export function accentStates(scheme: "light" | "dark") {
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
  const models = [{ value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "" },
    { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] as ("low" | "medium" | "high")[] }];
  world.fake.onProbe = world.fake.onQuery = (query) => {
    Object.assign(query, { supportedModels: async () => models,
      getSettings: async () => ({ effective: {}, sources: [], applied: { ultracodeAvailable: true, ultracode: false, ultracodeRequested: false } }) });
    query.initializationResult = async () => ({ commands: [], models, agents: [], output_style: "default", available_output_styles: [], account: {} });
  };
  world.claudeChatDefaults = { model: "claude-opus-5-5", effort: "medium" };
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
  const two = await openTurn(await world.openChat("Delivery times"), "Ask me twice");
  void two.ask([
    { question: "Which days?", header: "Days", multiSelect: false, options: [{ label: "Weekdays", description: "Monday to Friday" }, { label: "Every day", description: "Sunday too" }] },
    { question: "Which hours?", header: "Hours", multiSelect: false, options: [{ label: "Morning", description: "From eight" }, { label: "Evening", description: "Until nine" }] },
  ]);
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

async function declaredAccent(palette: PaletteChoice, scheme: "light" | "dark") {
  const css = await Bun.file(new URL("../src/tokens.css", import.meta.url)).text();
  const block = css.slice(css.indexOf(palette === "graphite" ? ":root" : `[data-chats-palette="${palette}"]`));
  const [, light, dark] = /--accent: light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\)/.exec(block)!;
  return scheme === "light" ? light! : dark!;
}

// Where an item is once it stands still: the page moves a little while it loads.
async function settled(target: Locator): Promise<Box> {
  let before = await target.boundingBox();
  for (let tries = 0; tries < 40; tries++) {
    await Bun.sleep(50);
    const now = await target.boundingBox();
    if (before && now && Bun.deepEquals(before, now)) return now;
    before = now;
  }
  throw new Error("The item never stood still");
}

// Takes its pictures again when the item moved meanwhile, as a dialog does when it grows.
async function steady<T>(target: Locator, take: (box: Box) => Promise<T>) {
  for (let tries = 0; tries < 5; tries++) {
    const box = await settled(target);
    const taken = await take(box);
    if (Bun.deepEquals(box, await target.boundingBox())) return { box, taken };
  }
  throw new Error("The item kept moving");
}

// What surrounds an item, its fill, and its edge: the weakest of the four, each read at the middle of its side.
async function painted(page: Page, target: Locator, inset = 4) {
  await target.scrollIntoViewIfNeeded();
  const { box, taken } = await steady(target, (at) => picture(page, at));
  // Whole pixels the item touches, from its first to its last.
  const width = Math.ceil(box.x + box.width) - Math.floor(box.x), height = Math.ceil(box.y + box.height) - Math.floor(box.y);
  const [middle, center] = [PAD + Math.floor(width / 2), PAD + Math.floor(height / 2)];
  // An item can sit on a part of a pixel, and the browser may draw it a pixel away from its reported place, so an edge
  // is the strongest line within two pixels of its side.
  const near = [-2, -1, 0, 1, 2];
  const sides: [number, number][][] = [near.map((at) => [middle, PAD + at]), near.map((at) => [middle, PAD + height - 1 + at]),
    near.map((at) => [PAD + at, center]), near.map((at) => [PAD + width - 1 + at, center])];
  const row = [0.2, 0.35, 0.5, 0.65, 0.8].map((part): [number, number] => [PAD + Math.floor(width * part), PAD + inset]);
  const [outside, ...rest] = await pixels(taken, [[middle, PAD - 4], ...row, ...sides.flat()]);
  const [fills, found] = [rest.slice(0, row.length), rest.slice(row.length)];
  const often = (color: string) => fills.filter((other) => other === color).length;
  const fill = fills.reduce((best, color) => often(color) > often(best) ? color : best);
  const from = (color: string) => contrast(color, outside!);
  const edges = sides.map((_, side) => found.slice(near.length * side, near.length * (side + 1)).reduce((best, color) => from(color) > from(best) ? color : best));
  const edge = edges.reduce((weakest, color) => from(color) < from(weakest) ? color : weakest);
  return { outside: outside!, edge, fill, top: found.slice(0, near.length) };
}

// How much of each side of a focused item changes by 3:1 or more, `thickness` pixels deep, when the item loses its focus.
// The weakest side counts, so a ring that is cut off on one side fails.
async function ring(page: Page, target: Locator, thickness = 2, holder = target) {
  const { taken: [focused, plain] } = await steady(target, async (box) => {
    await holder.evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
    const before = await picture(page, box);
    await holder.evaluate((element: HTMLElement) => element.blur());
    return [before, await picture(page, box)] as const;
  });
  await holder.evaluate((element: HTMLElement) => element.focus({ preventScroll: true }));
  return reader.evaluate(async ({ images, depth, deep }) => {
    const [first, second] = await Promise.all(images.map(async (data) => {
      const source = new Image();
      source.src = "data:image/png;base64," + data;
      await source.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: source.width, height: source.height }).getContext("2d")!;
      canvas.drawImage(source, 0, 0);
      return canvas.getImageData(0, 0, source.width, source.height);
    }));
    const { width, height } = first!;
    const light = (data: Uint8ClampedArray, at: number) => [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
      const value = data[at + index]! / 255;
      return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    }, 0);
    const changed = (x: number, y: number) => {
      const [a, b] = [light(first!.data, 4 * (y * width + x)), light(second!.data, 4 * (y * width + x))];
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 3;
    };
    // The middle 40% of a side: clear of rounded corners.
    const side = (length: number, hit: (along: number, inward: number) => boolean) => {
      const [from, to] = [Math.ceil(length * 0.3), Math.floor(length * 0.7)];
      let full = 0;
      for (let along = from; along < to; along++) {
        let count = 0;
        for (let inward = 0; inward < depth; inward++) if (hit(along, inward)) count++;
        if (count >= deep) full++;
      }
      return full / (to - from);
    };
    return Math.min(
      side(width, (along, inward) => changed(along, inward)), side(width, (along, inward) => changed(along, height - 1 - inward)),
      side(height, (along, inward) => changed(inward, along)), side(height, (along, inward) => changed(width - 1 - inward, along)));
  }, { images: [focused, plain], depth: PAD + 6, deep: thickness });
}

async function shownIn(scheme: "light" | "dark", palette: PaletteChoice, run: (page: Page) => Promise<void>) {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    await page.addInitScript(() => {
      Object.defineProperty(window, "Notification", { configurable: true, value: class { static permission = "granted"; static requestPermission = async () => "granted"; close() {} } });
    });
    await page.addInitScript((entries) => { for (const [key, value] of entries) localStorage.setItem(key!, JSON.stringify(value)); },
      [[CHATS_THEME_KEY, scheme], [CHATS_PALETTE_KEY, palette]]);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Website lead", exact: true }).waitFor();
    await waitForLive(page);
    const shell = page.locator(".chats-view");
    expect([await shell.getAttribute("data-chats-palette"), await shell.getAttribute("data-chats-theme")]).toEqual([palette, scheme]);
    expect(await checks(page, palette).token("--accent"), `${palette} accent`).toBe(await declaredAccent(palette, scheme));
    await run(page);
  } finally { await context.close(); }
}

const hue = (hex: string) => {
  const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
  return Math.atan2(Math.sqrt(3) * (green - blue), 2 * red - green - blue) * 180 / Math.PI;
};
const rgb = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
// 1 when a fill lies on the straight line from the sidebar's color to the accent.
function tinted(fill: string, sidebarColor: string, accent: string) {
  const from = (color: string) => rgb(color).map((value, index) => value - rgb(sidebarColor)[index]!);
  const dot = (first: number[], second: number[]) => first.reduce((sum, value, index) => sum + value * second[index]!, 0);
  const [a, b] = [from(fill), from(accent)];
  return dot(a, b) / Math.sqrt(dot(a, a) * dot(b, b));
}
const hueDistance = (first: string, second: string) => Math.abs(((hue(first) - hue(second) + 540) % 360) - 180);

// A label shows the focus of the radio inside it: the radio covers the label, so its own box is measured.
async function focusInside(page: Page, what: string, label: Locator, focus: (what: string, target: Locator, thickness?: number) => Promise<void>, thickness?: number) {
  await focus(what, label.locator("input"), thickness);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

const rest = (page: Page) => page.mouse.move(page.viewportSize()!.width - 2, page.viewportSize()!.height - 2);

// The checks, each naming the palette, the scheme and the item when it fails.
function checks(page: Page, place: string) {
  const label = (what: string) => `${place}: ${what}`;
  const token = (name: string) => page.evaluate((property) => {
    const probe = document.querySelector(".chats-view")!.appendChild(document.createElement("i"));
    probe.style.color = `var(${property})`;
    const color = getComputedStyle(probe).color.match(/\d+/g)!.slice(0, 3).map((value) => Number(value).toString(16).padStart(2, "0")).join("");
    probe.remove();
    return "#" + color;
  }, name);
  return {
    label,
    token,
    // A system color, from a patch painted for a moment.
    async system(name: string) {
      await page.evaluate((color) => {
        const patch = document.querySelector(".chats-view")!.appendChild(document.createElement("i"));
        patch.id = "system-color";
        patch.style.cssText = `position: fixed; inset: 20px auto auto 20px; width: 20px; height: 20px; z-index: 99; background: Canvas`;
        // On a plain background: a system color can be see-through.
        patch.appendChild(document.createElement("i")).style.cssText = `display: block; height: 100%; background: ${color}`;
      }, name);
      const [color] = await pixels(await picture(page, { x: 20, y: 20, width: 20, height: 20 }), [[PAD + 10, PAD + 10]]);
      await page.evaluate(() => document.querySelector("#system-color")!.remove());
      return color!;
    },
    async selected(what: string, target: Locator, inset?: number) {
      await rest(page);
      const [still, color, base] = [await painted(page, target, inset), await token("--accent"), await token("--sidebar")];
      expect(hueDistance(still.edge, color), label(`${what} edge ${still.edge} has the accent's hue ${color}`)).toBeLessThan(14);
      expect(contrast(still.edge, still.outside), label(`${what} edge`)).toBeGreaterThanOrEqual(3);
      // The fill is a tint, so it only has to be a visible step away.
      expect(contrast(still.fill, still.outside), label(`${what} fill`)).toBeGreaterThan(1.07);
      expect(tinted(still.fill, base, color), label(`${what} fill ${still.fill} is a tint of ${color}`)).toBeGreaterThan(0.95);
      await target.hover();
      expect(await painted(page, target, inset), label(`${what} under the mouse`)).toEqual(still);
      await rest(page);
    },
    async field(what: string, target: Locator) {
      // Whatever has the focus, such as the input inside a search box, loses it: this is the edge at rest.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const { edge, outside } = await painted(page, target);
      expect(contrast(edge, outside), label(`${what} field`)).toBeGreaterThanOrEqual(3);
    },
    // `holder` takes the focus where another element, such as the frame of a search box, shows it.
    async focus(what: string, target: Locator, thickness?: number, holder = target) {
      await rest(page);
      await target.scrollIntoViewIfNeeded();
      await holder.focus();
      // A key press first, so the browser shows focus as it does for the keyboard.
      await page.keyboard.press("Shift");
      expect(await ring(page, target, thickness, holder), label(`${what} focus, weakest side`)).toBeGreaterThanOrEqual(0.9);
    },
  };
}

for (const palette of PALETTES) {
  test(`selected items, hover, focus and fields: ${palette}, ${scheme}`, async () => {
    await shownIn(scheme, palette, async (page) => {
      const { label, selected, field, focus } = checks(page, `${palette} ${scheme}`);
      const row = (name: string) => sidebar(page).getByRole("link", { name, exact: true });

      await selected("Home", page.locator(".home-link[aria-current]"));
      await row("Opening days").click();
      await selected("open chat", row("Opening days"));
      await focus("open chat", row("Opening days"));
      await focus("other chat", row("Test run"));
      const search = sidebar(page).locator(".chat-search");
      await field("search", search);
      await focus("search", search, 1, search.locator("input"));
      const composer = page.locator(".conversation-composer");
      await field("message", composer);
      await focus("message", composer, 1, composer.locator("textarea"));
      await selected("header button", page.locator(".room-header").getByRole("button", { name: "Chat details", exact: true }));
      const option = page.locator(".question-option").first();
      if (await option.getAttribute("aria-pressed") !== "true") await option.click();
      await selected("answer", option);
      await focus("answer", option);
      const start = (selector: string) => page.locator(selector).last().evaluate((item) => item.getBoundingClientRect().left);
      expect(await start(".question-body h3"), label("the question and its hint start at one line")).toBe(await start(".question-footer .question-hint"));
      await focus("other choice", page.locator(".question-option").nth(1));
      const other = page.getByRole("textbox", { name: "Other answer" });
      await field("other answer", other);
      await focus("other answer", other, 1);
      await focus("Send answers", page.getByRole("button", { name: "Send answers", exact: true }));

      await row("Delivery times").click();
      const number = page.locator(".question-nav [aria-current]");
      await selected("question number", number);
      await focus("question number", number);
      await focus("other question number", page.locator(".question-nav button:not([aria-current])"));

      await row("Test run").click();
      const left = (selector: string) => page.locator(selector).first().evaluate((item) => item.getBoundingClientRect().left);
      expect(await left(".approval-content > *"), label("the request and its buttons start at one line")).toBe(await left(".approval-actions"));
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
      await field("helper tray", page.locator(".helper-tray"));
      await page.locator(".room-header").getByRole("button", { name: "Actions for Menu filter", exact: true }).press("Enter");
      await page.getByRole("menuitem", { name: "Helpers and commands", exact: true }).press("Enter");
      const helper = page.locator('.helper-list button[aria-pressed="true"]');
      await selected("helper", helper);
      await focus("helper", helper);
      await page.locator('button[title^="Show or hide what changed"]').click();
      await page.getByRole("button", { name: "Review changes", exact: true }).click();
      await selected("changed file", page.locator('.review-files > [aria-current="true"]'), 3);
      await focus("changed file", page.locator('.review-files > [aria-current="true"]'));
      const mode = page.locator('.review-modes > [aria-pressed="true"]');
      await selected("review mode", mode, 3);
      await focus("review mode", mode);
      await page.getByRole("button", { name: "Comment on line 2", exact: true }).first().focus();
      await page.keyboard.press("Enter");
      await field("review comment", page.getByRole("textbox", { name: "Your comment" }));
      await page.keyboard.press("Escape");

      const chat = await openNewChatDialog(page);
      await chat.getByLabel("Folder", { exact: true }).fill(world.root);
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")?.disabled);
      await field("name", chat.getByLabel("Name", { exact: true }));
      const hint = await chat.getByLabel("Name", { exact: true }).evaluate((input) => {
        const probe = input.parentElement!.appendChild(document.createElement("i"));
        probe.style.color = "var(--muted)";
        const colors = [getComputedStyle(input, "::placeholder").color, getComputedStyle(probe).color];
        probe.remove();
        return colors;
      });
      expect(hint[0], label("the hint in an empty field has the color of secondary text")).toBe(hint[1]!);
      expect(await chat.getByRole("heading").first().evaluate((title) => getComputedStyle(title).fontWeight), label("dialog title")).toBe("600");
      await field("mode", chat.getByLabel("Mode", { exact: true }));
      await focus("Start chat", chat.getByRole("button", { name: "Start chat", exact: true }));
      await page.keyboard.press("Escape");

      await row("Website lead").click();
      await openNewLaneDialog(page);
      const choice = page.locator(".lane-card-option:has(> input:checked)").first();
      await selected("lane choice", choice);
      await focus("lane choice", choice, 2, choice.locator("input"));
      const unchosen = page.locator(".lane-card-option:has(> input:not(:checked, :disabled))").first();
      await focus("other lane choice", unchosen, 1, unchosen.locator("input"));
      await field("lane name", page.locator(".lane-card-field").first());
      await page.keyboard.press("Escape");

      const picker = page.getByRole("button", { name: /^Model and mode:/ });
      await picker.click();
      const level = page.locator('.effort-level[aria-checked="true"]');
      await selected("effort", level);
      await focus("effort", level);
      await page.keyboard.press("Escape");

      const settings = await openSettings(page);
      const theme = settings.locator(".theme-options .chosen");
      await selected("theme", theme);
      await focusInside(page, "theme", theme, focus);
      // Rings of a round item: one pixel deep everywhere.
      await focusInside(page, "color", settings.locator(".colour-options .chosen"), focus, 1);
      await focus("switch", settings.locator(".notification-switch").first());
      await page.keyboard.press("Escape");

      const project = page.locator(".project-link").first();
      await project.click();
      await selected("project", page.locator(".project-link[aria-current]"));
      await focus("project", page.locator(".project-link[aria-current]"));
      await page.getByRole("button", { name: "Collapse projects", exact: true }).click();
      await selected("project in the rail", page.locator("button.rail-project[aria-current]"));
      await focus("project in the rail", page.locator("button.rail-project[aria-current]"));
    });
  }, 90_000);
}

test(`the same on a phone, ${scheme}`, async () => {
  for (const palette of ["graphite", "rose"] as const) await shownIn(scheme, palette, async (page) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { label, selected, field, focus } = checks(page, `phone ${palette} ${scheme}`);
    const narrow = async (what: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth), label(`${what}: no sideways scroll`)).toBe(390);
    await page.getByRole("link", { name: "Projects", exact: true }).click();
    const search = page.locator(".chat-search:visible");
    await field("search", search);
    await focus("search", search, 1, search.locator("input"));
    await narrow("list");
    const settings = await openSettings(page);
    await selected("theme", settings.locator(".theme-options .chosen"));
    await focusInside(page, "color", settings.locator(".colour-options .chosen"), focus, 1);
    await narrow("Settings");
    await page.keyboard.press("Escape");

    const open = (name: string) => page.evaluate((title) => [...document.querySelectorAll<HTMLAnchorElement>("[data-chat-row]")]
      .find((link) => link.textContent!.includes(title))!.click(), name);
    await open("Opening days");
    const option = page.locator(".question-option").first();
    await option.waitFor();
    if (await option.getAttribute("aria-pressed") !== "true") await option.click();
    await selected("answer", option);
    await focus("answer", option);
    await field("other answer", page.getByRole("textbox", { name: "Other answer" }));
    await focus("Send answers", page.getByRole("button", { name: "Send answers", exact: true }));
    await field("message", page.locator(".conversation-composer"));
    await narrow("chat");
  });
}, 90_000);

test(`the divider between two chats shows its focus, ${scheme}`, async () => {
  for (const palette of ["graphite", "olive"] as const) await shownIn(scheme, palette, async (page) => {
    await sidebar(page).getByRole("link", { name: "Opening days", exact: true }).click();
    await sidebar(page).getByRole("link", { name: "Website lead", exact: true }).hover();
    await page.getByRole("button", { name: "Peek at Website lead", exact: true }).click();
    await page.locator(".peek-button.primary").click();
    const divider = page.locator(".chat-split-divider");
    // One row of pixels across its upper part, away from the small bar in its middle.
    const across = async () => {
      const box = await settled(divider);
      const image = await picture(page, { ...box, y: box.y + box.height / 4, height: 40 });
      return pixels(image, Array.from({ length: Math.ceil(box.width) + 2 * PAD }, (_, x): [number, number] => [x, 26]));
    };
    for (const forcedColors of ["none", "active"] as const) {
      await page.emulateMedia({ forcedColors, reducedMotion: "reduce" });
      await rest(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const before = await across();
      await divider.focus();
      await page.keyboard.press("Shift");
      const changed = (await across()).filter((color, x) => contrast(color, before[x]!) >= 3).length;
      expect(changed, `${palette} ${scheme}, forced colors ${forcedColors}: pixels across that show the divider's focus`).toBeGreaterThanOrEqual(3);
    }
  });
}, 90_000);

test(`with forced colors a selected item still differs from its neighbor, ${scheme}`, async () => {
  await shownIn(scheme, "graphite", async (page) => {
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    const row = (name: string) => sidebar(page).getByRole("link", { name, exact: true });
    // Focus stays where the mouse put it: a click focuses an item without showing a focus ring.
    const highlight = await checks(page, scheme).system("Highlight"), canvas = await checks(page, scheme).system("Canvas");
    const near = (color: string) => rgb(color).every((value, index) => Math.abs(value - rgb(highlight)[index]!) <= 24);
    const marked = async (what: string, chosen: Locator, other?: Locator) => {
      await rest(page);
      const first = await painted(page, chosen);
      expect(contrast(first.edge, first.outside), `${what} edge`).toBeGreaterThanOrEqual(3);
      // The highlight can be see-through, so it is darker where it lies over a border, and it blends a little where an item
      // sits between two pixels. A plain border is black or white.
      expect(near(first.fill) || first.top.some(near), `${what} has the highlight color ${highlight}: ${first.fill}, ${first.top.join(" ")}`).toBe(true);
      if (other) expect(first.edge, `${what} against its neighbor`).not.toBe((await painted(page, other)).edge);
    };
    // Chosen and focused are two marks: the focus must show on a chosen item, and the chosen item must stay marked under it.
    async function focusedToo(what: string, chosen: Locator, other: Locator | undefined, holder = chosen) {
      await rest(page);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const all = async () => {
        const { box, taken } = await steady(chosen, (at) => picture(page, at));
        const [width, height] = [Math.ceil(box.width) + 2 * PAD, Math.ceil(box.height) + 2 * PAD];
        return pixels(taken, Array.from({ length: width * height }, (_, at): [number, number] => [at % width, Math.floor(at / width)]));
      };
      const before = await all();
      await holder.focus();
      await page.keyboard.press("Shift");
      expect(await holder.evaluate((item) => item.matches(":focus-visible")), `${what} has keyboard focus`).toBe(true);
      expect((await all()).filter((color, at) => contrast(color, before[at]!) >= 3).length, `${what}: pixels that show its focus`).toBeGreaterThanOrEqual(40);
      const under = await painted(page, chosen, 5);
      expect(near(under.fill) || under.top.some(near), `${what} stays marked under its focus: ${under.fill}, ${under.top.join(" ")}`).toBe(true);
      // A focused item that is not chosen: its ring has gaps, so it is not the mark of a chosen one.
      if (other) {
        await other.focus();
        await page.keyboard.press("Shift");
        expect(await other.evaluate((item) => getComputedStyle(item).outlineStyle), `${what}: ring of its neighbor`).toBe("dashed");
        expect(near((await painted(page, other, 5)).fill), `${what}: its focused neighbor is not filled`).toBe(false);
      }
    }
    const filled = async (what: string, button: Locator) => {
      await rest(page);
      const { fill } = await painted(page, button);
      expect(contrast(fill, canvas), `${what} is a filled button: ${fill} on ${canvas}`).toBeGreaterThanOrEqual(3);
    };
    await marked("Home", page.locator(".home-link[aria-current]"));
    await focusedToo("Home", page.locator(".home-link[aria-current]"), undefined);
    await row("Opening days").hover();
    await page.getByRole("button", { name: "Peek at Opening days", exact: true }).click();
    await filled("Peek", page.locator(".peek-button.primary"));
    await page.keyboard.press("Escape");
    await row("Opening days").click();
    await marked("open chat", row("Opening days"), row("Test run"));
    await focusedToo("open chat", row("Opening days"), row("Test run"));
    const options = page.locator(".question-option");
    for (const [chosen, other] of [[0, 1], [1, 0]] as const) {
      if (await options.nth(chosen).getAttribute("aria-pressed") !== "true") await options.nth(chosen).click();
      await marked(`answer ${chosen + 1}`, options.nth(chosen), options.nth(other));
    }
    expect(await options.nth(1).evaluate((button) => button === document.activeElement && !button.matches(":focus-visible"))).toBe(true);
    await focusedToo("answer", options.nth(1), options.nth(0));
    const dot = async (option: Locator) => {
      const mark = option.locator(".option-mark");
      const { box, taken } = await steady(mark, (at) => picture(page, at));
      const [center, beside] = await pixels(taken, [[PAD + Math.floor(box.width / 2), PAD + Math.floor(box.height / 2)], [PAD + 2, PAD + Math.floor(box.height / 2)]]);
      return contrast(center!, beside!);
    };
    await options.nth(0).focus();
    await page.keyboard.press("Space");
    await options.nth(0).and(page.locator('[aria-pressed="true"]')).waitFor();
    expect(await options.nth(0).evaluate((button) => button.matches(":focus-visible"))).toBe(true);
    expect(await dot(options.nth(0)), "dot of the answer chosen by keyboard").toBeGreaterThanOrEqual(3);
    expect(await dot(options.nth(1)), "dot of the other answer").toBeLessThan(1.5);

    await filled("Send answers", page.getByRole("button", { name: "Send answers", exact: true }));
    await row("Test run").click();
    await filled("Allow once", page.getByRole("button", { name: "Allow once", exact: true }));
    await row("Delivery times").click();
    await marked("question number", page.locator(".question-nav [aria-current]"), page.locator(".question-nav button:not([aria-current])"));
    await focusedToo("question number", page.locator(".question-nav [aria-current]"), page.locator(".question-nav button:not([aria-current])"));

    const grip = page.getByRole("separator", { name: "Resize projects", exact: true });
    // One row of pixels across its middle: the grip is as tall as the page.
    const across = async () => {
      const box = await settled(grip);
      const image = await picture(page, { ...box, y: box.y + box.height / 2, height: 40 });
      return pixels(image, Array.from({ length: Math.ceil(box.width) + 2 * PAD }, (_, x): [number, number] => [x, 26]));
    };
    await rest(page);
    const atRest = await across();
    await grip.focus();
    await page.keyboard.press("Shift");
    const changed = (await across()).filter((color, x) => contrast(color, atRest[x]!) >= 3).length;
    // Two pixels on each side; a dividing line beside the grip can already have the ring's color.
    expect(changed, "pixels across that show the grip's focus").toBeGreaterThanOrEqual(3);

    const header = (name: string) => page.locator(".room-header").getByRole("button", { name, exact: true });
    await header("Chat details").click();
    await header("Chat details").click();
    expect(await header("Chat details").getAttribute("aria-pressed")).toBe("true");
    await marked("header button", header("Chat details"), header("Open terminal"));
    await header("Chat details").focus();
    const fills: string[] = [];
    for (const pressed of ["true", "false"]) {
      await page.keyboard.press("Shift");
      await header("Chat details").and(page.locator(`[aria-pressed="${pressed}"]`)).waitFor();
      expect(await header("Chat details").evaluate((button) => button.matches(":focus-visible"))).toBe(true);
      fills.push((await painted(page, header("Chat details"), 5)).fill);
      await page.keyboard.press("Space");
    }
    expect(contrast(fills[0]!, fills[1]!), `header button switched by keyboard: ${fills.join(" and ")}`).toBeGreaterThanOrEqual(3);

    await page.keyboard.press("ControlOrMeta+k");
    await marked("search result", page.locator(".command-option[data-highlighted]"), page.locator(".command-option:not([data-highlighted], [data-disabled])").first());
    await page.keyboard.press("Escape");

    await row("Menu filter").click();
    // The lane is working: an empty message box offers Stop, a typed one offers to queue.
    await filled("Stop", page.locator('.composer-button[data-mode="stop"]'));
    await page.locator(".conversation-composer textarea").fill("Later");
    await filled("Queue", page.locator('.composer-button[data-mode="queue"]'));
    await page.locator(".conversation-composer textarea").fill("");
    await page.locator('button[title^="Show or hide what changed"]').click();
    await page.getByRole("button", { name: "Review changes", exact: true }).click();
    await marked("changed file", page.locator('.review-files > [aria-current="true"]'));
    await focusedToo("changed file", page.locator('.review-files > [aria-current="true"]'), undefined);
    const plus = page.getByRole("button", { name: "Comment on line 2", exact: true }).first();
    await plus.focus();
    await page.keyboard.press("Shift");
    expect(await plus.evaluate((button) => getComputedStyle(button).forcedColorAdjust), "the plus button keeps its fill").toBe("none");
    await page.locator('.review-modes > [aria-pressed="true"]').click();
    await marked("review mode", page.locator('.review-modes > [aria-pressed="true"]'));
    await focusedToo("review mode", page.locator('.review-modes > [aria-pressed="true"]'), undefined);

    await row("Website lead").click();
    await openNewLaneDialog(page);
    const choices = page.locator('.lane-card-option:has(> input[value="claude"], > input[value="codex"])');
    await choices.first().click();
    await marked("lane choice", choices.first(), choices.nth(1));
    await focusedToo("lane choice", choices.first(), undefined, choices.first().locator("input"));
    await page.keyboard.press("Escape");

    // The knob stands out from the other end of its track, on the left when off and on the right when on.
    const knob = async (what: string, track: Locator, on: boolean) => {
      await rest(page);
      const { box, taken } = await steady(track, (at) => picture(page, at));
      const y = PAD + Math.floor(box.height / 2), end = Math.floor(box.height / 2);
      const [left, right] = await pixels(taken, [[PAD + end, y], [PAD + Math.floor(box.width) - end, y]]);
      expect(contrast(left!, right!), `${what} ${on ? "on" : "off"}: ${left} and ${right}`).toBeGreaterThanOrEqual(3);
      return left!;
    };
    async function switches(what: string, control: Locator, track: Locator) {
      for (let turn = 0; turn < 2; turn++) {
        await knob(what, track, await control.getAttribute("aria-checked") === "true");
        const before = await control.getAttribute("aria-checked");
        await control.click();
        await control.and(page.locator(`[aria-checked="${before === "true" ? "false" : "true"}"]`)).waitFor();
      }
    }
    await page.getByRole("button", { name: /^Model and mode:/ }).click();
    const ultracode = page.getByRole("menuitemcheckbox", { name: "Ultracode", exact: true });
    await switches("Ultracode", ultracode, ultracode.locator(".ultracode-switch"));
    await marked("effort", page.locator('.effort-level[aria-checked="true"]'), page.locator('.effort-level[aria-checked="false"]').last());
    await focusedToo("effort", page.locator('.effort-level[aria-checked="true"]'), page.locator('.effort-level[aria-checked="false"]').last());
    await page.keyboard.press("Escape");

    const settings = await openSettings(page);
    const notifications = settings.getByRole("switch", { name: "Chat notifications", exact: true });
    await switches("notifications", notifications, notifications.locator("i"));
    await settings.locator(".theme-options .chosen").click();
    await marked("theme", settings.locator(".theme-options .chosen"), settings.locator(".theme-options label:not(.chosen)").first());
    await focusedToo("theme", settings.locator(".theme-options .chosen"), undefined, settings.locator(".theme-options .chosen input"));
    await page.keyboard.press("Escape");

    await page.locator(".project-link").first().click();
    await marked("project", page.locator(".project-link[aria-current]"));
    await focusedToo("project", page.locator(".project-link[aria-current]"), undefined);
    await page.getByRole("button", { name: "Collapse projects", exact: true }).click();
    await marked("project in the rail", page.locator("button.rail-project[aria-current]"), page.locator(".rail-home"));
    await focusedToo("project in the rail", page.locator("button.rail-project[aria-current]"), page.locator(".rail-home"));
  });
}, 90_000);
}
