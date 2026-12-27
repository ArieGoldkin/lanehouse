import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_APP_PATH } from "@lanehouse/contracts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let web: string;
beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-helper-web-"));
  await buildWeb(false, web);
}, 240_000);
afterAll(() => rm(web, { recursive: true, force: true }));

test("helper Details opens by keyboard, polls only while visible, and reopens after reload", async () => {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Shelf checks");
    const query = await world.say(chat, "Check the shelves");
    const task = { task_id: "shelf", run_id: "run-shelf", task_type: "local_agent", description: "Shelf helper", is_backgrounded: true };
    query.emit({ type: "system", subtype: "task_started", ...task, prompt: "Show <img src=x onerror=alert(1)>" });
    Object.assign(query, { stopTask: async () => query.emit({ type: "system", subtype: "task_notification", ...task, status: "stopped" }) });
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => document.documentElement?.dataset.hidden ? "hidden" : "visible" });
    });
    const reads: number[] = [];
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") reads.push(performance.now());
    }));
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Shelf checks", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 820 });
    const details = page.getByRole("button", { name: "Details", exact: true });
    await details.focus();
    await details.press("Enter");
    const panel = page.getByRole("complementary", { name: "Helper details" });
    await panel.getByText("Show <img src=x onerror=alert(1)>", { exact: true }).waitFor();
    expect(await panel.locator("img").count()).toBe(0);
    const colors: string[] = [];
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      expect(await panel.evaluate((node) => node.scrollWidth <= 390 && getComputedStyle(node).animationName === "none")).toBe(true);
      colors.push(await panel.evaluate((node) => getComputedStyle(node).backgroundColor));
    }
    expect(colors[0]).not.toBe(colors[1]);
    while (reads.length < 2) await Bun.sleep(50);
    expect(reads[1]! - reads[0]!).toBeGreaterThanOrEqual(3000);
    await page.evaluate(() => { document.documentElement.dataset.hidden = "yes"; });
    const hiddenReads = reads.length;
    await Bun.sleep(3100);
    expect(reads).toHaveLength(hiddenReads);
    await page.evaluate(() => { delete document.documentElement.dataset.hidden; });
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    expect(await details.evaluate((button) => button === document.activeElement)).toBe(true);
    const closedReads = reads.length;
    await Bun.sleep(3100);
    expect(reads).toHaveLength(closedReads);
    await page.reload();
    await details.click();
    await panel.getByRole("button", { name: "Stop Shelf helper" }).click();
    const result = page.getByRole("button", { name: /^Shelf helper · Stopped/u });
    await result.waitFor();
    await page.keyboard.press("Escape");
    await result.click();
    await panel.getByText("Stopped", { exact: true }).first().waitFor();
    await page.keyboard.press("Escape");
    await details.click();
    await panel.getByRole("button", { name: "Shelf helper · helper · Stopped" }).waitFor();
    const guest = await browser.newPage();
    await guest.goto(new URL(BROWSER_APP_PATH, world.launch.url).href);
    expect(await guest.getByRole("button", { name: "Details", exact: true }).count()).toBe(0);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}, 45_000);
