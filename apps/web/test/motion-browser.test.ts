import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openNewChatDialog, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Fresh rows, cards and Jump to latest enter with the motion spec; history and reduced motion do not move.
type Enter = { name: string; className: string; enter: string; text: string; transform: boolean; duration: number };

let webRoot: string | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-motion-web-"));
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

// Records every Chats motion that starts, with its keyframes, so a test can tell a rise from a fade.
function recordEnters() {
  const records: unknown[] = [];
  Object.assign(window, { __enters: records });
  document.addEventListener("animationstart", (event) => {
    // The surface and row motions (chats-pop, -fade-out, -moved) are surfaces-browser.test.ts's to check.
    if (!["chats-rise", "chats-fade", "chats-sink", "chats-travel"].includes(event.animationName)) return;
    if ((event.target as Element).closest(".command-palette, .command-backdrop, .new-chat-dialog, .chat-item")) return;
    const target = event.target as HTMLElement;
    const animation = target.getAnimations().find((item) => (item as CSSAnimation).animationName === event.animationName);
    const frames = (animation?.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
    records.push({
      name: event.animationName, className: target.className, enter: target.dataset.enter ?? "",
      text: (target.textContent ?? "").trim().slice(0, 60),
      transform: frames.some((frame) => typeof frame.transform === "string" && frame.transform !== "none"),
      duration: Number(animation?.effect?.getTiming().duration ?? 0),
    });
  }, true);
}

async function enters(page: Page) {
  return page.evaluate(() => (window as unknown as { __enters: Enter[] }).__enters);
}

async function waitForEnter(page: Page, match: (enter: Enter) => boolean) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const found = (await enters(page)).find(match);
    if (found) return found;
    await page.waitForTimeout(20);
  }
  throw new Error(`No enter matched; saw ${JSON.stringify(await enters(page))}`);
}

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(text);
  await composer.press("Enter");
}

async function withChat(run: (page: Page, fake: FakeClaude) => Promise<void>, reducedMotion = false) {
  if (!webRoot) throw new Error("Browser test build is unavailable");
  const fake = new FakeClaude();
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-motion-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 560 }, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
    page.setDefaultTimeout(4_000);
    await page.addInitScript(recordEnters);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const dialog = await openNewChatDialog(page);
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");
    await run(page, fake);
  } finally {
    await browser?.close();
    await server?.stop();
    ports?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

const longReply = Array.from({ length: 60 }, (_, index) => `Reply line ${index + 1}`).join("\n\n");

async function firstTurn(page: Page, fake: FakeClaude) {
  await send(page, "First prompt");
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("tool-turn", { type: "tool_use", id: "tool-read", name: "Read", input: { file_path: "fixture.txt" } });
  query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-read", content: "Fixture" }] } });
  // The turn stays open so a question can follow it.
  query.final("reply-one", { type: "text", text: longReply });
  await visible(page, "Reply line 60");
  return query;
}

function question(query: FakeQuery) {
  return query.ask([{ question: "Pick a fixture", header: "Fixture", multiSelect: false,
    options: [{ label: "One", description: "First fixture" }, { label: "Two", description: "Second fixture" }] }]);
}

async function scrollToTop(page: Page) {
  await page.locator(".conversation-thread").evaluate((thread) => {
    thread.scrollTop = 0;
    thread.dispatchEvent(new Event("scroll"));
  });
}

// Samples the thread's scrollTop every frame from the click until it reaches the end.
async function jumpPath(page: Page) {
  await page.locator(".conversation-thread").evaluate((thread) => {
    const samples: number[] = [];
    Object.assign(window, { __jump: samples });
    const sample = () => {
      samples.push(thread.scrollTop);
      if (thread.scrollHeight - thread.scrollTop - thread.clientHeight > 1 && samples.length < 300) requestAnimationFrame(sample);
    };
    document.querySelector(".conversation-jump")!.addEventListener("click", () => requestAnimationFrame(sample), { once: true });
  });
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
  await page.waitForFunction(() => {
    const thread = document.querySelector(".conversation-thread")!;
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2;
  });
  const end = await page.locator(".conversation-thread").evaluate((thread) => thread.scrollTop);
  return { end, samples: await page.evaluate(() => (window as unknown as { __jump: number[] }).__jump) };
}

test("fresh rows, a question card and Jump to latest enter with motion; history does not", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    const user = await waitForEnter(page, ({ enter, text }) => enter === "travel" && text.includes("First prompt"));
    expect(user).toMatchObject({ name: "chats-travel", transform: true, duration: 300 });
    expect(await waitForEnter(page, ({ enter, text }) => enter === "reply" && text.includes("Reply line 1")))
      .toMatchObject({ name: "chats-rise", transform: true, duration: 220 });
    expect(await waitForEnter(page, ({ enter, text }) => enter === "fade" && text.includes("Read 1 file")))
      .toMatchObject({ name: "chats-fade", transform: false, duration: 140 });
    // The confirmed prompt replaces the pending row without entering again.
    expect((await enters(page)).filter(({ text }) => text.includes("First prompt"))).toHaveLength(1);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));

    await scrollToTop(page);
    expect(await waitForEnter(page, ({ className }) => className.includes("chats-jump-enter-active")))
      .toMatchObject({ name: "chats-rise", transform: true, duration: 140 });
    const { end, samples } = await jumpPath(page);
    expect(samples.some((top) => top > 0 && top < end - 1)).toBe(true);
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor({ state: "hidden" });
    expect(await waitForEnter(page, ({ name }) => name === "chats-sink")).toMatchObject({ transform: true, duration: 100 });

    void question(query);
    expect(await waitForEnter(page, ({ className }) => className.includes("chats-card-enter-active")))
      .toMatchObject({ name: "chats-rise", transform: true, duration: 220 });

    // A reload loads the same history and the same pending card: nothing enters.
    await page.reload();
    await visible(page, "Reply line 60");
    await page.getByText("Pick a fixture", { exact: true }).first().waitFor();
    await page.waitForTimeout(300);
    expect(await enters(page)).toEqual([]);
    expect(await page.locator(".chats-enter").count()).toBe(0);
  });
}, 60_000);

test("reduced motion: rows and cards only fade within --d-s, tool rows stay still, Jump scrolls at once", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    expect(await waitForEnter(page, ({ enter, text }) => enter === "rise" && text.includes("First prompt")))
      .toMatchObject({ name: "chats-rise", transform: false, duration: 140 });
    expect(await waitForEnter(page, ({ enter }) => enter === "reply")).toMatchObject({ transform: false, duration: 140 });
    await page.waitForTimeout(300);
    // Tool rows stay still: their fade lasts 1 ms only so that it ends and the row is no longer fresh.
    expect((await enters(page)).filter(({ name, duration }) => name === "chats-fade" && duration > 1)).toEqual([]);

    await scrollToTop(page);
    expect(await waitForEnter(page, ({ className }) => className.includes("chats-jump-enter-active")))
      .toMatchObject({ transform: false, duration: 140 });
    const { end, samples } = await jumpPath(page);
    expect(samples.every((top) => top >= end - 1)).toBe(true);

    void question(query);
    expect(await waitForEnter(page, ({ className }) => className.includes("chats-card-enter-active")))
      .toMatchObject({ transform: false, duration: 140 });
  }, true);
}, 60_000);

// Chrome glides a long thread for over a second. The glide must keep following until it lands, so a resize
// near its end still follows at once and Jump to latest does not come back mid-glide.
test("a long Jump glide keeps following until it lands; a resize near its end follows at once", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    for (let reply = 1; reply <= 8; reply++) {
      query.final(`reply-long-${reply}`, { type: "text", text: Array.from({ length: 60 }, (_, index) => `Long ${reply}.${index + 1}`).join("\n\n") });
    }
    await visible(page, "Long 8.60");
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    await scrollToTop(page);
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    await jump.waitFor();
    await page.evaluate(() => {
      const thread = document.querySelector(".conversation-thread")!;
      const glide = { start: 0, longest: 0, reappeared: false };
      Object.assign(window, { __glide: glide });
      document.querySelector(".conversation-jump")!.addEventListener("click", () => { glide.start = performance.now(); }, { once: true });
      thread.addEventListener("scroll", () => {
        // The scroll to the top before the click still sends its own event.
        if (!glide.start) return;
        if (thread.scrollHeight - thread.scrollTop - thread.clientHeight > 48) glide.longest = performance.now() - glide.start;
        if (document.querySelector(".conversation-jump:not(.chats-jump-leave-active)")) glide.reappeared = true;
      });
    });
    // A slower CI runner: frames drop and scroll events lag the scroll position.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await jump.click();
    await page.waitForFunction(() => {
      const thread = document.querySelector(".conversation-thread")!;
      return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 48;
    }, undefined, { timeout: 4000 });
    await page.setViewportSize({ width: 900, height: 480 });
    await page.waitForFunction(() => {
      const thread = document.querySelector(".conversation-thread")!;
      return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 2;
    }, undefined, { timeout: 1000 });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    const glide = await page.evaluate(() => (window as unknown as { __glide: { longest: number; reappeared: boolean } }).__glide);
    // The case under test: the glide was still far from the end after the old one-second deadline.
    expect(glide.longest).toBeGreaterThan(1000);
    expect(glide.reappeared).toBe(false);
    await page.waitForTimeout(300);
    expect(await jump.isVisible()).toBe(false);
  });
}, 60_000);
