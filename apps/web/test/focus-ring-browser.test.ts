import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator } from "playwright-core";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { buildWeb } from "../build.ts";
import { CHATS_PALETTE_KEY, CHATS_THEME_KEY, PALETTES } from "../src/chats/theme.ts";
import { openNewChatDialog, pairingLink, sidebar } from "./browser-fixture.ts";
import { contrast } from "./color-contrast.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let web: string;
beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-focus-web-"));
  await buildWeb(false, web);
}, 240_000);
afterAll(() => rm(web, { recursive: true, force: true }));

// The painted colors of a control: its ring, its fill and what is around it, as hex.
const paint = (target: Locator) => target.evaluate((element) => {
  const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
  const painted = (colors: string[]) => {
    canvas.clearRect(0, 0, 1, 1);
    for (const color of colors) { canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); }
    return "#" + [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => value.toString(16).padStart(2, "0")).join("");
  };
  const fills = (from: Element | null) => {
    const colors: string[] = [];
    for (let node = from; node; node = node.parentElement) colors.unshift(getComputedStyle(node).backgroundColor);
    return colors;
  };
  const style = getComputedStyle(element);
  return { ring: painted([...fills(element.parentElement), style.outlineColor]), fill: painted(fills(element)), around: painted(fills(element.parentElement)),
    width: Number.parseFloat(style.outlineWidth), offset: Number.parseFloat(style.outlineOffset), style: style.outlineStyle };
});

test("a filled button shows keyboard focus outside its fill, in every palette and scheme", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp("lanehouse-focus-");
    await world.openChat("Garden checks");
    for (const scheme of ["light", "dark"] as const) for (const palette of PALETTES) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      await page.addInitScript(([themeKey, theme, paletteKey, color]) => {
        localStorage.setItem(themeKey!, JSON.stringify(theme));
        localStorage.setItem(paletteKey!, JSON.stringify(color));
      }, [CHATS_THEME_KEY, scheme, CHATS_PALETTE_KEY, palette]);
      await page.goto(await pairingLink(world.dir));
      const row = sidebar(page).getByRole("link", { name: "Garden checks", exact: true });
      await row.click();
      const label = `${palette} ${scheme}`;

      // The open chat keeps its tint under the mouse, and its ring is not its edge's color.
      await page.mouse.move(900, 300);
      const rest = (await paint(row)).fill;
      await row.hover();
      expect((await paint(row)).fill, label).toBe(rest);

      const dialog = await openNewChatDialog(page);
      await dialog.getByLabel("Folder", { exact: true }).fill(world.root);
      const start = dialog.getByRole("button", { name: "Start chat", exact: true });
      await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("dialog[open] button[type=submit]")?.disabled);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).focus();
      await page.keyboard.press("Shift+Tab");
      expect(await start.evaluate((button) => button === document.activeElement), label).toBe(true);
      const focused = await paint(start);
      expect(focused, label).toMatchObject({ style: "solid", width: 2, offset: 2 });
      expect(contrast(focused.ring, focused.around), label).toBeGreaterThanOrEqual(3);
      await context.close();
    }
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 120_000);
