import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readlink, realpath, rm } from "node:fs/promises";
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

async function withChat(run: (page: Page, fake: FakeClaude) => Promise<void>, reducedMotion = false, showScrollbars = false) {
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
    if (showScrollbars) {
      const chromium = browser.browserType();
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      const pid = processInfo.find(({ type }) => type === "browser")?.id;
      if (!pid) throw new Error("The running browser did not report its process");
      const executablePath = process.platform === "linux" ? await readlink(`/proc/${pid}/exe`)
        : (await Bun.$`ps -p ${pid} -o comm=`.quiet().text()).trim();
      await browser.close();
      browser = await chromium.launch({ executablePath, headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
    }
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

test("scrolling down through opened work stays at the reading position when a reply arrives", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    for (let index = 0; index < 14; index++) {
      const id = `step-${index}`;
      query.final(id, { type: "tool_use", id, name: "Read", input: { file_path: `file-${index}.txt` } });
      query.emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Fixture" }] } });
    }
    query.final("short-reply", { type: "text", text: "Short reply." });
    await visible(page, "Short reply.");
    const group = page.locator('.work-summary[aria-expanded="false"]').last();
    await group.click();
    const thread = page.locator(".conversation-thread");
    const box = (await thread.boundingBox())!;
    const position = () => thread.evaluate((list) => ({ top: list.scrollTop, gap: list.scrollHeight - list.clientHeight - list.scrollTop }));
    const opened = await position();
    expect(opened.gap).toBeGreaterThan(100);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 50);
    await page.waitForFunction((top) => document.querySelector(".conversation-thread")!.scrollTop > top, opened.top);
    const reading = await position();
    expect(reading.gap).toBeGreaterThan(48);

    query.final("later", { type: "text", text: "A later reply.\n\nSecond line." });
    await visible(page, "Second line.");
    expect((await position()).top).toBe(reading.top);
    const jump = page.getByRole("button", { name: /^Jump to latest/ });
    await jump.waitFor();
    await page.mouse.wheel(0, (await position()).gap - 30);
    await jump.waitFor({ state: "hidden" });
    expect((await position()).gap).toBeGreaterThan(3);
  }, true);
}, 60_000);

test("an approval takes focus after a click in the messages", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    await page.getByText("Reply line 59", { exact: true }).click();
    expect(await page.locator(".conversation-thread").evaluate((list) => list === document.activeElement)).toBe(true);
    const input = { command: "printf fixture" };
    const toolUseID = "tool-focus";
    query.final("approval-focus", { type: "tool_use", id: toolUseID, name: "Bash", input });
    const answer = query.options.canUseTool!("Bash", input, {
      signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
    });
    const card = page.locator(".approval-card");
    await card.waitFor();
    expect(await card.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    expect(await answer).toMatchObject({ behavior: "deny" });
  }, true);
}, 60_000);

test("small upward trackpad steps keep their position through quiet view updates", async () => {
  await withChat(async (page, fake) => {
    const query = await firstTurn(page, fake);
    query.result();
    await visible(page, "Message sent.");
    let views = 0;
    page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => {
      if (JSON.parse(String(payload)).type === "chat.view") views++;
    }));
    await page.reload();
    await visible(page, "Reply line 60");
    await send(page, "Pending prompt");
    const pending = (await query.nextPrompt())!;
    await visible(page, "Sending…");
    const thread = page.locator(".conversation-thread");
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    const box = (await thread.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const wheel = (deltaY: number) => cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel", x: box.x + box.width / 2, y: box.y + box.height / 2, deltaX: 0, deltaY,
    });
    const position = () => thread.evaluate((node) => node.scrollTop);
    const end = await position();
    await thread.evaluate((node) => {
      const trace: number[] = [];
      node.addEventListener("scroll", () => {
        trace.push(node.scrollTop);
        node.setAttribute("data-scroll-trace", JSON.stringify(trace));
      });
    });
    const startViews = views;
    const samples: { moved: number; afterUpdate: number }[] = [];
    const updates = setInterval(() => query.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }), 75);
    try {
      for (const step of [-7, -5, -3, 0, -2, -1]) {
        const before = await position();
        const beforeViews = views;
        if (step) {
          await wheel(step);
          await page.waitForFunction((top) => document.querySelector(".conversation-thread")!.scrollTop < top, before);
        }
        const moved = await position();
        await Bun.sleep(105);
        if (!step) expect(views).toBeGreaterThan(beforeViews);
        samples.push({ moved, afterUpdate: await position() });
      }
    } finally {
      clearInterval(updates);
    }
    expect(views - startViews).toBeGreaterThanOrEqual(4);
    expect(samples.map(({ afterUpdate }) => afterUpdate)).toEqual(samples.map(({ moved }) => moved));
    const trace: number[] = JSON.parse((await thread.getAttribute("data-scroll-trace"))!);
    expect(trace).toEqual([...trace].sort((a, b) => b - a));
    expect(end - await position()).toBe(18);

    await wheel(16);
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    await jump.waitFor({ state: "hidden" });
    query.echo(pending);
    query.result();
    await visible(page, "Message sent.");
    await wheel(-8);
    await jump.waitFor();
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Follow this message");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await jump.waitFor({ state: "hidden" });
    await page.waitForFunction(() => {
      const node = document.querySelector(".conversation-thread")!;
      return node.scrollHeight - node.clientHeight - node.scrollTop <= 3;
    });
  }, true);
}, 60_000);

test("an upward wheel move interrupts a short Jump to latest glide", async () => {
  await withChat(async (page, fake) => {
    await firstTurn(page, fake);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    const thread = page.locator(".conversation-thread");
    const end = await thread.evaluate((node) => node.scrollTop);
    const box = (await thread.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -40);
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    await jump.waitFor();
    await jump.dispatchEvent("click");
    expect(await thread.evaluate((node) => node.scrollTop)).toBeLessThan(end);
    await page.mouse.wheel(0, -12);
    await jump.waitFor();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const stopped = await thread.evaluate((node) => node.scrollTop);
    expect(stopped).toBeLessThan(end);
    await page.waitForTimeout(250);
    expect(await thread.evaluate((node) => node.scrollTop)).toBe(stopped);
  });
}, 60_000);

async function waitForFollowingAtEnd(page: Page) {
  await page.waitForFunction(() => {
    const thread = document.querySelector(".conversation-thread")!;
    return thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 1;
  }, undefined, { timeout: 3_000 });
  await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor({ state: "hidden" });
}

test("Jump to latest reaches the end after Page Up and an immediate click", async () => {
  await withChat(async (page, fake) => {
    await firstTurn(page, fake);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    await page.locator(".conversation-thread").focus();
    await page.keyboard.press("PageUp");
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    await jump.waitFor();
    const box = (await jump.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay: 40 });
    await waitForFollowingAtEnd(page);
  });
}, 60_000);

test("Jump to latest reaches the end after a downward wheel step during the glide", async () => {
  await withChat(async (page, fake) => {
    await firstTurn(page, fake);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    await scrollToTop(page);
    await page.getByRole("button", { name: "Jump to latest", exact: true }).click();
    await page.waitForFunction(() => {
      const thread = document.querySelector(".conversation-thread")!;
      return thread.scrollTop > 20 && thread.scrollHeight - thread.clientHeight - thread.scrollTop > 48;
    });
    const box = (await page.locator(".conversation-thread").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 20);
    await waitForFollowingAtEnd(page);
  });
}, 60_000);

test("keyboard, touch and the scrollbar can leave follow", async () => {
  await withChat(async (page, fake) => {
    await firstTurn(page, fake);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    const thread = page.locator(".conversation-thread");
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    const box = (await thread.boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    const watchScrollEnd = () => thread.evaluate((node) => {
      node.removeAttribute("data-scroll-settled");
      node.addEventListener("scrollend", () => node.setAttribute("data-scroll-settled", ""), { once: true });
    });
    const settled = page.locator(".conversation-thread[data-scroll-settled]");
    await page.mouse.click(x, y);
    for (const key of ["ArrowUp", "PageUp", "Home"]) {
      await watchScrollEnd();
      await page.keyboard.press(key);
      await jump.waitFor();
      await settled.waitFor();
      await jump.click();
      await jump.waitFor({ state: "hidden" });
      await page.mouse.click(x, y);
    }

    // Give the native scrollbar a track even on systems with overlay scrollbars.
    await page.route("**/scrollbar-fixture.css", (route) => route.fulfill({ contentType: "text/css",
      body: ".conversation-thread::-webkit-scrollbar { width: 16px } .conversation-thread::-webkit-scrollbar-thumb { background: gray }" }));
    await page.addStyleTag({ url: "/lanehouse/scrollbar-fixture.css" });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const { end, trackWidth, thumbX, thumbY } = await thread.evaluate((node) => {
      const { right, bottom, width } = node.getBoundingClientRect();
      const trackWidth = width - node.clientWidth;
      return { end: node.scrollHeight - node.clientHeight, trackWidth, thumbX: right - trackWidth / 2,
        thumbY: bottom - node.clientHeight ** 2 / node.scrollHeight / 2 };
    });
    expect(trackWidth).toBeGreaterThan(0);
    await page.waitForFunction((top) => document.querySelector(".conversation-thread")!.scrollTop === top, end);
    await page.mouse.move(thumbX, thumbY);
    await page.mouse.down();
    await page.mouse.move(thumbX, thumbY - 6);
    await page.mouse.up();
    await page.waitForFunction((top) => document.querySelector(".conversation-thread")!.scrollTop < top, end);
    await jump.waitFor();
    expect(end - await thread.evaluate((node) => node.scrollTop)).toBeLessThan(48);
    await jump.click();
    await jump.waitFor({ state: "hidden" });

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await watchScrollEnd();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 20 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await jump.waitFor();
    await settled.waitFor();
  }, true, true);
}, 60_000);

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
