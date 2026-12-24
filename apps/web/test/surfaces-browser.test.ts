import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { chooseRowAction, openNewChatDialog, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Menus, dialogs, the palette and Peek enter with the motion spec; a sidebar row that changes group tints
// once and never on a reload. Reduced motion keeps opacity (and the tint) only.
type Motion = { name: string; className: string; role: string; pseudo: string; transform: boolean; duration: number };
const SURFACES = ["chats-pop", "chats-fade", "chats-fade-out", "chats-moved-tint"];

let webRoot: string | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-surfaces-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 90_000);

afterAll(async () => {
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

function recordMotions(names: string[]) {
  const records: unknown[] = [];
  Object.assign(window, { __motions: records });
  document.addEventListener("animationstart", (event) => {
    if (!names.includes(event.animationName)) return;
    const target = event.target as HTMLElement;
    const animation = (target.getAnimations({ subtree: true }) as CSSAnimation[]).find((item) =>
      item.animationName === event.animationName && (item.effect as KeyframeEffect | null)?.pseudoElement === (event.pseudoElement || null));
    const frames = (animation?.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
    records.push({
      name: event.animationName, className: String(target.className), role: target.getAttribute("role") ?? "",
      pseudo: event.pseudoElement,
      transform: frames.some((frame) => typeof frame.transform === "string" && frame.transform !== "none"),
      duration: Number(animation?.effect?.getTiming().duration ?? 0),
    });
  }, true);
}

async function motions(page: Page) {
  return page.evaluate(() => (window as unknown as { __motions: Motion[] }).__motions);
}

async function waitForMotion(page: Page, match: (motion: Motion) => boolean) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const found = (await motions(page)).find(match);
    if (found) return found;
    await page.waitForTimeout(20);
  }
  throw new Error(`No motion matched; saw ${JSON.stringify(await motions(page))}`);
}

async function surfaces(reduced: boolean) {
  if (!webRoot) throw new Error("Browser test build is unavailable");
  const fake = new FakeClaude();
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-surfaces-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  // Only the expectations differ under reduced motion: no transform, and nothing but the tint runs past --d-s.
  const moving = (normal: boolean) => reduced ? false : normal;
  const within = (duration: number) => reduced ? Math.min(duration, 140) : duration;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: reduced ? "reduce" : "no-preference" });
    page.setDefaultTimeout(4_000);
    await page.addInitScript(recordMotions, SURFACES);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);

    // The + menu fades out once an item is chosen (the model menu checks scale-in below: here the item can be
    // clicked before the first frame); the New chat dialog and its backdrop enter.
    const dialog = await openNewChatDialog(page);
    expect(await waitForMotion(page, ({ name, role }) => name === "chats-fade-out" && role === "menu"))
      .toMatchObject({ transform: false, duration: 100 });
    expect(await waitForMotion(page, ({ className, pseudo }) => className.includes("new-chat-dialog") && !pseudo))
      .toMatchObject({ name: "chats-pop", transform: moving(true), duration: within(220) });
    expect(await waitForMotion(page, ({ className, pseudo }) => className.includes("new-chat-dialog") && pseudo === "::backdrop"))
      .toMatchObject({ name: "chats-fade", transform: false, duration: within(220) });
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");

    // The row moves to Working and back to Idle; each move tints the row once.
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("hi");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    await page.locator('[data-chat-row][data-group="working"]').waitFor();
    expect(await waitForMotion(page, ({ name }) => name === "chats-moved-tint"))
      .toMatchObject({ className: "chat-row", transform: false, duration: 600 });
    expect(await waitForMotion(page, ({ name, className }) => name === "chats-fade" && className === "chat-item"))
      .toMatchObject({ transform: false, duration: within(220) });
    // The row is the same element in both places, so the second tint is its own only once the first has ended.
    await page.waitForFunction(() => !document.querySelector(".chat-item[data-moved]"));
    query.final("reply", { type: "text", text: "Done here" });
    query.result();
    // Slow CI: the move back waits on the server's turn end, so these get the longer condition timeout.
    await page.locator('[data-chat-row][data-group="idle"]').waitFor({ timeout: 10_000 });
    await page.waitForFunction(() => (window as unknown as { __motions: Motion[] }).__motions
      .filter(({ name }) => name === "chats-moved-tint").length === 2, undefined, { timeout: 10_000 });
    await page.waitForFunction(() => !document.querySelector(".chat-item[data-moved]"), undefined, { timeout: 10_000 });

    // Peek is a small card beside the row: it only fades.
    await page.getByRole("button", { name: /^Peek at / }).first().click();
    expect(await waitForMotion(page, ({ className }) => className.includes("chats-peek")))
      .toMatchObject({ name: "chats-fade", transform: false, duration: 100 });

    // The confirm AlertDialog (lead-confirm) scales in with its backdrop; Escape closes it at once and focus returns.
    await page.getByRole("button", { name: "Close Peek", exact: true }).click();
    const title = (await page.locator("[data-chat-row] .row-title").innerText()).trim();
    await chooseRowAction(page, title, "Open terminal");
    await page.getByText("You have control", { exact: true }).waitFor();
    await chooseRowAction(page, title, "Close…");
    const confirm = page.getByRole("alertdialog");
    await confirm.waitFor();
    expect(await waitForMotion(page, ({ className }) => className.includes("lead-confirm") && !className.includes("backdrop")))
      .toMatchObject({ name: "chats-pop", transform: moving(true), duration: within(220) });
    expect(await waitForMotion(page, ({ className }) => className.includes("lead-confirm-backdrop")))
      .toMatchObject({ name: "chats-fade", transform: false, duration: within(220) });
    await page.keyboard.press("Escape");
    await confirm.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.matches(".chat-item .chat-action-trigger") ?? false);

    // The palette from the keyboard only fades, for 100 ms; Escape still closes it and focus returns.
    const paletteButton = page.getByRole("button", { name: "Command palette", exact: true });
    await paletteButton.focus();
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.waitFor();
    expect(await waitForMotion(page, ({ className }) => className.includes("command-palette")))
      .toMatchObject({ name: "chats-fade", transform: false, duration: 100 });
    expect(await waitForMotion(page, ({ className }) => className.includes("command-backdrop")))
      .toMatchObject({ name: "chats-fade", transform: false, duration: 100 });
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Command palette");

    // A mouse-opened menu scales in; Escape fades it out, then focus is back on its trigger.
    const modelButton = page.getByRole("button", { name: /^Model and mode:/ });
    const before = (await motions(page)).length;
    await modelButton.click();
    const menu = page.getByRole("menu", { name: "Model and mode" });
    await menu.waitFor();
    const opened = await waitForMotion(page, ({ name, role, className }) => name === "chats-pop" && role === "menu" && className.includes("theme-menu"));
    expect(opened).toMatchObject({ transform: moving(true), duration: 140 });
    // It scales from Reka's popper origin (the trigger side), not from its centre.
    const origin = await menu.evaluate((element: HTMLElement) => {
      const style = getComputedStyle(element);
      return { variable: style.getPropertyValue("--reka-popper-transform-origin").trim(), used: style.transformOrigin,
        centre: `${element.offsetWidth / 2}px ${element.offsetHeight / 2}px` };
    });
    expect(origin.variable).not.toBe("");
    expect(origin.used).not.toBe(origin.centre);
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    expect((await motions(page)).slice(before).some(({ name, role }) => name === "chats-fade-out" && role === "menu")).toBe(true);
    expect(await modelButton.evaluate((button) => button === document.activeElement)).toBe(true);

    // A reload shows the same sidebar: nothing tints.
    await page.reload();
    await visible(page, "Done here");
    // The mark is set in the same render that shows the row, so two frames after the rows appear is enough.
    await page.locator(".chat-item").first().waitFor();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect((await motions(page)).filter(({ name }) => name === "chats-moved-tint")).toEqual([]);
    expect(await page.locator(".chat-item[data-moved]").count()).toBe(0);
  } finally {
    await browser?.close();
    await server?.stop();
    ports?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

test("menus, dialogs, the palette and Peek enter with the motion spec; a moved sidebar row tints once", async () => {
  await surfaces(false);
}, 60_000);

test("reduced motion: surfaces only fade within --d-s; the moved row keeps its tint", async () => {
  await surfaces(true);
}, 60_000);
