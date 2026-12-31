import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openNewChatDialog, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// The chat's motion and the round button, in a real browser.
let webRoot: string | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-composer-web-"));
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

async function send(page: Page, text: string) {
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(text);
  await composer.press("Enter");
}

async function withChat(run: (page: Page, fake: FakeClaude) => Promise<void>, reducedMotion = false,
  localSpeech?: "good" | "before-words" | "late-failure" | "silent") {
  if (!webRoot) throw new Error("Browser test build is unavailable");
  const fake = new FakeClaude();
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-composer-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      dictation: localSpeech ? async () => [process.execPath, "--no-env-file",
        new URL("../../server/test/fixtures/dictation-helper.ts", import.meta.url).pathname, localSpeech] : undefined,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 560 }, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
    page.setDefaultTimeout(4_000);
    await page.addInitScript(recordTravel);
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

// Counts how each sent message's travel starts, ends or is cut.
function recordTravel() {
  const events: string[] = [];
  Object.assign(window, { __travel: events, __moves: 0 });
  // Rows that move to a new place do so with element.animate. So does the fade of a whole screen (.main), which moves nothing.
  const animate = Element.prototype.animate;
  Element.prototype.animate = function (...args) {
    if (!this.matches(".main")) (window as unknown as { __moves: number }).__moves++;
    return animate.apply(this, args);
  };
  for (const type of ["animationstart", "animationend", "animationcancel"] as const) {
    document.addEventListener(type, (event) => { if (event.animationName === "chats-travel") events.push(type); }, true);
  }
}
const moves = (page: Page) => page.evaluate(() => (window as unknown as { __moves: number }).__moves);
const travel = (page: Page) => page.evaluate(() => (window as unknown as { __travel: string[] }).__travel);

// Slows every animation, so a check in the middle of one does not depend on how fast the computer is.
async function slowMotion(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  return (playbackRate: number) => cdp.send("Animation.setPlaybackRate", { playbackRate });
}

const paragraphs = (name: string, count: number) => Array.from({ length: count }, (_, index) => `${name} ${index + 1}`).join("\n\n");
const fromEnd = (page: Page) => page.locator(".conversation-thread").evaluate((thread) => thread.scrollHeight - thread.scrollTop - thread.clientHeight);

async function longTurn(page: Page, fake: FakeClaude) {
  await send(page, "First prompt");
  const query = await fake.liveQuery(0);
  const prompt = (await query.nextPrompt())!;
  query.init();
  query.echo(prompt);
  query.final("reply-one", { type: "text", text: paragraphs("Line", 40) });
  await visible(page, "Line 40");
  await page.waitForFunction(() => !document.querySelector(".chats-enter") && !document.querySelector("[data-moving]"));
  return query;
}

async function installRecognition(page: Page) {
  await page.evaluate(() => {
    class Recognition {
      static available = async () => "available";
      processLocally = false;
      onstart?: () => void;
      onend?: () => void;
      onresult?: (result: { results: { 0: { transcript: string } }[] }) => void;
      start() {
        document.addEventListener("test-words", (event) => {
          this.onresult?.({ results: [{ 0: { transcript: (event as CustomEvent<string>).detail } }] });
        });
        document.addEventListener("test-end", () => this.onend?.(), { once: true });
        this.onstart?.();
      }
      stop() {}
      abort() {}
    }
    Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Recognition });
  });
}

const voiceEvent = (page: Page, type: "test-words" | "test-end", detail?: string) =>
  page.evaluate(([name, words]) => document.dispatchEvent(new CustomEvent(name!, { detail: words })), [type, detail]);

async function arrow(editor: Locator, key: string, count: number) {
  for (let i = 0; i < count; i++) await editor.press(key);
}

async function dictate(page: Page) {
  await page.getByRole("button", { name: "Dictate", exact: true }).click();
  await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
}

async function finishTake(page: Page) {
  await page.getByRole("button", { name: "Stop dictation", exact: true }).click();
  await voiceEvent(page, "test-end");
}

test("dictation Enter twice sends the latest typed and spoken text once after a reply ends", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.press("Control+Meta+m");
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await editor.pressSequentially("Typed while speaking");
    await voiceEvent(page, "test-words", "spoken afterward");
    await editor.press("Enter");
    await editor.press("Enter");
    await page.getByText("Finishing dictation…", { exact: true }).waitFor();
    expect(await page.locator(".queue-item").count()).toBe(0);
    query.result();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
    await voiceEvent(page, "test-end");
    const prompt = (await query.nextPrompt())!;
    expect(JSON.stringify(prompt)).toContain("Typed while speaking spoken afterward");
    query.echo(prompt);
    const row = page.locator(".conversation-entry[data-role=user]", { hasText: "Typed while speaking spoken afterward" });
    await row.waitFor();
    expect(await row.count()).toBe(1);
    expect(await page.locator(".queue-item").count()).toBe(0);
  });
}, 60_000);

test("the round button finishes empty dictation safely and queues heard words once while a reply runs", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await installRecognition(page);
    const mic = page.getByRole("button", { name: "Dictate", exact: true });
    const round = page.getByRole("button", { name: "Finish dictation and queue", exact: true });
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    const stop = page.getByRole("button", { name: "Stop", exact: true }).and(page.locator(":enabled:not([aria-disabled])"));
    await mic.click();
    await page.locator(".turn-stop").getByText("Stop", { exact: true }).waitFor();
    await round.and(page.locator(":enabled:not([aria-disabled])")).focus();
    await page.keyboard.down("Enter");
    await page.getByText("Finishing dictation…", { exact: true }).waitFor();
    expect(await editor.evaluate((element) => element === document.activeElement)).toBe(true);
    await voiceEvent(page, "test-end");
    await mic.waitFor();
    expect(await editor.evaluate((element) => element === document.activeElement)).toBe(true);
    await stop.waitFor();
    await stop.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    expect(await stop.count()).toBe(1);
    expect(await editor.inputValue()).toBe("");
    expect(await page.locator(".queue-item").count()).toBe(0);
    expect(query.interrupts).toBe(0);
    await mic.click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "discard these words");
    await editor.press("Escape");
    expect(await editor.inputValue()).toBe("");
    await mic.click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "queue these words");
    await round.click();
    await voiceEvent(page, "test-end");
    const queued = page.locator(".queue-item", { hasText: "queue these words" });
    await queued.waitFor();
    expect(await queued.count()).toBe(1);
    await mic.click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "words during Stop");
    await page.locator(".turn-stop").and(stop).click();
    await page.getByText("Stopping…", { exact: true }).first().waitFor();
    for (let i = 0; i < 60 && !query.interrupts; i++) await frames(page);
    expect(query.interrupts).toBe(1);
    await voiceEvent(page, "test-end");
    expect(await editor.inputValue()).toBe("words during Stop");
  });
}, 60_000);

test("native Enter finishes dictation without deciding a network approval that arrives during it", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.press("Control+Meta+m");
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "words during approval");
    const useTool = query.options.canUseTool!;
    const input = { host: "example.invalid", port: 443 };
    const toolUseID = crypto.randomUUID();
    query.final("network-request", { type: "tool_use", id: toolUseID, name: "SandboxNetworkAccess", input });
    let decision: string | null | undefined;
    const approval = useTool("SandboxNetworkAccess", input, {
      toolUseID, requestId: crypto.randomUUID(), defaultToNo: true, signal: new AbortController().signal,
    } as Parameters<typeof useTool>[2]).then((result) => { decision = result?.behavior ?? null; });
    const deny = page.locator(".approval-card").getByRole("button", { name: "Deny", exact: true });
    await deny.waitFor();
    await page.keyboard.press("Enter");
    await page.getByText("Finishing dictation…", { exact: true }).waitFor();
    await voiceEvent(page, "test-end");
    await page.locator(".queue-item").getByText("words during approval").waitFor();
    expect(await editor.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await deny.isVisible()).toBe(true);
    expect(decision).toBeUndefined();
    await deny.click();
    await approval;
    expect(decision).toBe("deny");
  });
}, 60_000);

test("native Enter during the stop for a new question leaves the question unanswered", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.press("Control+Meta+m");
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "words before a question");
    let answered = false;
    void query.ask([{ question: "Which color?", header: "Color", multiSelect: false,
      options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }])
      .then(() => { answered = true; });
    const deck = page.locator(".question-deck");
    await deck.getByRole("heading", { name: "Which color?" }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByText("Finishing dictation…", { exact: true }).waitFor();
    await voiceEvent(page, "test-words", "words before a question and the ending");
    await voiceEvent(page, "test-end");
    expect(await editor.inputValue()).toBe("words before a question and the ending");
    expect(await editor.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await deck.isVisible()).toBe(true);
    expect(answered).toBe(false);
  });
}, 60_000);

test("a sent message travels from the box once, also when Claude confirms it on the way", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    query.result();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
    const rate = await slowMotion(page);
    await rate(0.02);
    const before = (await travel(page)).length;
    const next = query.nextPrompt();
    const box = (await page.locator(".conversation-composer textarea").boundingBox())!;
    await send(page, "Second prompt");
    const row = page.locator(".conversation-entry[data-role=user]", { hasText: "Second prompt" });
    await row.waitFor();
    const start = await row.evaluate((element) => {
      const animation = element.getAnimations().find((item) => (item as CSSAnimation).animationName === "chats-travel")!;
      animation.currentTime = 0;
      const { left, top } = element.querySelector(".conversation-prompt")!.getBoundingClientRect();
      return { left, top };
    });
    expect(Math.abs(start.left - box.x)).toBeLessThan(2);
    expect(Math.abs(start.top - box.y)).toBeLessThan(2);
    query.echo((await next)!);
    await row.locator(".message-pending").waitFor({ state: "detached" });
    // The browser reports the start with its next frame, which can come after all of the above.
    await page.waitForFunction((count) => (window as unknown as { __travel: string[] }).__travel.length > count, before);
    expect((await travel(page)).slice(before)).toEqual(["animationstart"]);
    // The row on its way must not count as the reader scrolling up.
    expect(await page.getByRole("button", { name: /^Jump to latest/ }).count()).toBe(0);
    await rate(1);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    expect((await travel(page)).slice(before)).toEqual(["animationstart", "animationend"]);
    expect(await fromEnd(page)).toBeLessThan(2);
  });
}, 60_000);

test("a queued message travels from its bubble when its turn comes", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await send(page, "Queued prompt");
    const bubble = page.locator(".queue-item", { hasText: "Queued prompt" });
    await bubble.waitFor();
    await page.waitForFunction(() => !document.querySelector(".queue-item")!.getAnimations().length);
    const rate = await slowMotion(page);
    await rate(0.02);
    const box = (await bubble.boundingBox())!;
    query.result();
    const row = page.locator(".conversation-entry[data-role=user]", { hasText: "Queued prompt" });
    await row.waitFor();
    const start = await row.evaluate((element) => {
      const animation = element.getAnimations().find((item) => (item as CSSAnimation).animationName === "chats-travel")!;
      animation.currentTime = 0;
      const { left, top } = element.querySelector(".conversation-prompt")!.getBoundingClientRect();
      return { left, top };
    });
    expect(Math.abs(start.left - box.x)).toBeLessThan(2);
    expect(Math.abs(start.top - box.y)).toBeLessThan(2);
    await rate(1);
    await page.waitForFunction(() => !document.querySelector(".chats-enter"));
    expect(await fromEnd(page)).toBeLessThan(2);
  });
}, 60_000);

test("Read full reply keeps the reader where the text was cut, Show less keeps the button in place", async () => {
  await withChat(async (page, fake) => {
    await send(page, "First prompt");
    const query = await fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.final("reply-one", { type: "text", text: paragraphs("Long", 400) });
    query.result();
    await visible(page, "Long 400");
    await page.locator('.composer-button[data-mode="empty"]').waitFor();
    await send(page, "Second prompt");
    query.echo((await query.nextPrompt())!);
    query.final("reply-two", { type: "text", text: "Short" });
    query.result();
    await visible(page, "Short");
    // Opened again, the older reply is folded and the chat is at its end.
    await page.reload();
    await visible(page, "Short");
    const full = page.getByRole("button", { name: "Read full reply", exact: true });
    await full.waitFor();
    expect(await fromEnd(page)).toBeLessThan(2);
    const top = (text: string) => page.getByText(text, { exact: true }).evaluate((element) => element.getBoundingClientRect().top);
    const frames = () => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const before = await top("Long 125");
    await full.click();
    await visible(page, "Long 400");
    await frames();
    expect(Math.abs(await top("Long 125") - before)).toBeLessThan(1);
    // The chat is no longer at its end, so it offers the way back.
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
    const less = page.getByRole("button", { name: "Show less", exact: true });
    await less.scrollIntoViewIfNeeded();
    await frames();
    const place = (await less.boundingBox())!.y;
    await less.click();
    await full.waitFor();
    await frames();
    expect(Math.abs((await full.boundingBox())!.y - place)).toBeLessThan(2);
  });
}, 60_000);

test.each(["first", "scrolled up"])("a message sent from a chat that does not glide starts at the box too (%s)", async (from) => {
  await withChat(async (page, fake) => {
    if (from === "scrolled up") {
      (await longTurn(page, fake)).result();
      await page.locator('.composer-button[data-mode="empty"]').waitFor();
      await page.locator(".conversation-thread").evaluate((thread) => { thread.scrollTop = 100; });
      await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
    }
    const rate = await slowMotion(page);
    await rate(0.02);
    const box = (await page.locator(".conversation-composer textarea").boundingBox())!;
    await send(page, "Sent now");
    const row = page.locator(".conversation-entry[data-role=user]", { hasText: "Sent now" });
    await row.waitFor();
    const start = await row.evaluate((element) => {
      element.getAnimations().find((item) => (item as CSSAnimation).animationName === "chats-travel")!.currentTime = 0;
      return element.querySelector(".conversation-prompt")!.getBoundingClientRect().top;
    });
    expect(Math.abs(start - box.y)).toBeLessThan(2);
    // On its way the message must not make the thread longer than it is.
    const height = () => page.locator(".conversation-thread").evaluate((thread) => thread.scrollHeight);
    const during = await height();
    await rate(1);
    await page.waitForFunction(() => !document.querySelector(".chats-enter") && !document.querySelector("[data-moving]"));
    expect(during).toBe(await height());
    expect(await fromEnd(page)).toBeLessThan(2);
  });
}, 60_000);

test("on a phone, a waiting model change and the context details stay on the screen", async () => {
  await withChat(async (page) => {
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type !== "chat.view" || frame.state !== "ready") return socket.send(message);
        socket.send(JSON.stringify({ ...frame, settings: { ...frame.settings, model: "sonnet" },
          context: { used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000, model: "opus" },
          turn: { id: crypto.randomUUID(), outcome: "completed", usage: { input: 1_234_567, output: 234_567, cacheRead: 3_456_789, cacheWrite: 456_789 } } }));
      });
    });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.reload();
    await visible(page, "New model applies from your next message");
    const inside = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    };
    await inside(".composer-button");
    await page.locator(".conversation-usage > summary").click();
    await page.getByText(/^Input 1,234,567/).waitFor();
    await inside(".context-details");
    // Clicking the details, to select a number, keeps them open.
    await page.getByText(/^Input 1,234,567/).click();
    expect(await page.locator(".context-details").isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.locator(".context-details").waitFor({ state: "hidden" });
  });
}, 60_000);

// Holds the server's answers to the page's commands of one kind until released, or answers a command itself.
async function interceptCommands(page: Page, answer: (command: { op: string; commandId: string; requestId: string }) => "pass" | "hold" | "unconfirmed" | "late") {
  const held = new Set<string>();
  const dropped = new Set<string>();
  const waiting: (() => void)[] = [];
  await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = typeof message === "string" ? JSON.parse(message) : undefined;
      const how = frame?.op ? answer(frame) : "pass";
      // "late" also reaches the server, so the chat confirms it afterwards.
      if (how === "unconfirmed" || how === "late") {
        socket.send(JSON.stringify({ type: "command.ack", requestId: frame.requestId, commandId: frame.commandId,
          status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
        if (how === "unconfirmed") return;
        dropped.add(frame.commandId);
        upstream.send(message);
        return;
      }
      if (how === "hold") held.add(frame.commandId);
      upstream.send(message);
    });
    upstream.onMessage((message) => {
      const frame = typeof message === "string" ? JSON.parse(message) : undefined;
      if (frame?.type === "command.ack" && dropped.delete(frame.commandId)) return;
      if (frame?.type === "command.ack" && held.delete(frame.commandId)) waiting.push(() => socket.send(message));
      else socket.send(message);
    });
  });
  await page.reload();
  return { waiting, release: () => { for (const send of waiting.splice(0)) send(); } };
}

test("Edit while the next message is being queued never sends it twice", async () => {
  await withChat(async (page, fake) => {
    let hold = "";
    const { waiting, release } = await interceptCommands(page, ({ op }) => op === hold ? "hold" : "pass");
    await longTurn(page, fake);
    const box = page.getByRole("textbox", { name: "Message", exact: true });
    const edit = page.getByRole("button", { name: "Edit queued message 1", exact: true });
    const bubbles = page.locator(".queue-text");
    const received = async () => { while (!waiting.length) await page.evaluate(() => new Promise(requestAnimationFrame)); };
    await send(page, "A");
    await edit.waitFor();
    hold = "chat.queue";
    await send(page, "B");
    await bubbles.nth(1).waitFor();
    await received();
    expect(await edit.isDisabled()).toBe(true);
    release();
    await page.waitForFunction(() => !document.querySelector<HTMLTextAreaElement>(".conversation-composer textarea")!.value);
    expect(await bubbles.allTextContents()).toEqual(["A", "B"]);

    // The other way round: Enter while the Edit is on its way.
    hold = "chat.queue_remove";
    await box.fill("C");
    await edit.click();
    await received();
    await box.press("Enter");
    release();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".conversation-composer textarea")!.value === "A\n\nC");
    // The box and the queue change in separate updates.
    await page.waitForFunction(() => document.querySelectorAll(".queue-text").length === 1);
    expect(await bubbles.allTextContents()).toEqual(["B"]);
  });
}, 60_000);

const messageBox = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const firstEdit = (page: Page) => page.getByRole("button", { name: "Edit queued message 1", exact: true });
const inQueue = (page: Page) => page.locator(".queue-text").allTextContents();
const boxHolds = (page: Page, text: string) => page.waitForFunction((value) =>
  document.querySelector<HTMLTextAreaElement>(".conversation-composer textarea")!.value === value, text);
const frames = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// A paused queue with one message, and a later send that is unconfirmed and cleared from the box.
async function clearedUnconfirmed(page: Page, fake: FakeClaude, how: "unconfirmed" | "late", queued: string, text: string) {
  let sending = false;
  await interceptCommands(page, ({ op }) => sending && op === "chat.send" ? how : "pass");
  const query = await longTurn(page, fake);
  await send(page, queued);
  await firstEdit(page).waitFor();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  // The server closes a stopped Claude and resumes the chat with the next message. Before the Stop has reached it, the
  // same result is a plain failure; without the saved chat it cannot resume, and the next message is refused.
  while (!query.interrupts) await frames(page);
  fake.save(query.options.sessionId!, query.options.cwd!, []);
  query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
  await page.getByText("Queue paused · 1", { exact: true }).waitFor();
  sending = true;
  await messageBox(page).fill(text);
  await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").click();
  await page.locator('[data-feedback="unconfirmed"]').waitFor();
  expect(await messageBox(page).inputValue()).toBe(text);
  await messageBox(page).press("ControlOrMeta+a");
  await messageBox(page).press("Backspace");
}

test("Edit waits beside an unconfirmed send, and a reload loses nothing", async () => {
  await withChat(async (page, fake) => {
    await clearedUnconfirmed(page, fake, "unconfirmed", "Fix the bell", "Fix the door");
    expect(await firstEdit(page).getAttribute("aria-disabled")).toBe("true");
    await firstEdit(page).click({ force: true });
    await frames(page);
    expect(await messageBox(page).inputValue()).toBe("");
    await page.reload();
    await visible(page, "Line 40");
    expect(await inQueue(page)).toEqual(["Fix the bell"]);
  });
}, 60_000);

test("a late confirmation does not take the text of an Edit out of the box", async () => {
  await withChat(async (page, fake) => {
    await clearedUnconfirmed(page, fake, "late", "continue", "continue");
    await firstEdit(page).click({ force: true });
    const resumed = await fake.liveQuery(1);
    const prompt = (await resumed.nextPrompt())!;
    resumed.init();
    resumed.echo(prompt);
    await page.locator("[aria-label='Edit queued message 1']:not([aria-disabled])").click();
    await boxHolds(page, "continue");
    await frames(page);
    expect(await messageBox(page).inputValue()).toBe("continue");
    await page.waitForFunction(() => !document.querySelector(".queue-text"));
  });
}, 60_000);

test("two Edits around one composition lose no message", async () => {
  await withChat(async (page, fake) => {
    let hold = "";
    const { waiting, release } = await interceptCommands(page, ({ op }) => op === hold ? "hold" : "pass");
    await longTurn(page, fake);
    for (const [index, text] of ["First", "Second"].entries()) {
      await send(page, text);
      await page.locator(".queue-text").nth(index).waitFor();
      await boxHolds(page, "");
    }
    hold = "chat.queue_remove";
    await firstEdit(page).click();
    while (!waiting.length) await frames(page);
    hold = "";
    await messageBox(page).click();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "k", selectionStart: 1, selectionEnd: 1 });
    release();
    await page.waitForFunction(() => document.querySelectorAll(".queue-text").length === 1);
    // Without a pointer the composition stays open, so this one has to wait.
    await firstEdit(page).evaluate((button) => (button as HTMLButtonElement).click());
    await frames(page);
    expect(await inQueue(page)).toEqual(["Second"]);
    await cdp.send("Input.insertText", { text: "k" });
    await boxHolds(page, "k\n\nFirst");
    await firstEdit(page).click();
    await boxHolds(page, "Second\n\nk\n\nFirst");
    await page.waitForFunction(() => !document.querySelector(".queue-text"));
  });
}, 60_000);

test("a composition cancelled after the queue receipt leaves nothing in the box", async () => {
  await withChat(async (page, fake) => {
    let hold = "chat.queue";
    let queued = 0;
    const { waiting, release } = await interceptCommands(page, ({ op }) => {
      if (op === "chat.queue") queued++;
      return op === hold ? "hold" : "pass";
    });
    await longTurn(page, fake);
    await send(page, "B");
    while (!waiting.length) await frames(page);
    hold = "";
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text: "k", selectionStart: 1, selectionEnd: 1 });
    release();
    await frames(page);
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    await boxHolds(page, "");
    await messageBox(page).press("Enter");
    // The box and the queue change in separate updates.
    await page.locator(".queue-text").waitFor();
    await frames(page);
    expect(await inQueue(page)).toEqual(["B"]);
    expect(queued).toBe(1);
  });
}, 60_000);

test("at the end, a new row glides the chat by exactly the height it added", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    const rate = await slowMotion(page);
    await rate(0.02);
    const row = page.locator(".conversation-entry", { hasText: "Line 40" });
    const top = await row.evaluate((element) => element.getBoundingClientRect().top);
    query.final("reply-two", { type: "text", text: paragraphs("More", 5) });
    await visible(page, "More 5");
    const glide = await row.evaluate((element) => {
      const animation = element.getAnimations().find((item) => !(item instanceof CSSAnimation))!;
      animation.currentTime = 0;
      const start = element.getBoundingClientRect().top;
      animation.finish();
      return { start, end: element.getBoundingClientRect().top };
    });
    expect(Math.abs(glide.start - top)).toBeLessThan(1);
    expect(glide.end).toBeLessThan(top - 20);
    expect(await fromEnd(page)).toBeLessThan(2);
    await rate(1);
    await page.waitForFunction(() => !document.querySelector("[data-moving]"));
    expect(await page.getByRole("button", { name: /^Jump to latest/ }).count()).toBe(0);
  });
}, 60_000);

test("a reader who scrolled up is not moved, and a reload moves nothing", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await page.locator(".conversation-thread").evaluate((thread) => { thread.scrollTop = 200; });
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
    const top = () => page.getByText("Line 10", { exact: true }).evaluate((element) => element.getBoundingClientRect().top);
    const before = await top();
    query.final("reply-two", { type: "text", text: paragraphs("More", 5) });
    await page.getByRole("button", { name: "Jump to latest · 1 new", exact: true }).waitFor();
    expect(Math.abs(await top() - before)).toBeLessThan(1);
    expect(await page.locator("[data-moving]").count()).toBe(0);

    await page.reload();
    await visible(page, "More 5");
    expect(await moves(page)).toBe(0);
    expect(await travel(page)).toEqual([]);
  });
}, 60_000);

test("reduced motion: a sent message and the chat do not move", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    query.final("reply-two", { type: "text", text: paragraphs("More", 5) });
    await visible(page, "More 5");
    expect(await travel(page)).toEqual([]);
    expect(await moves(page)).toBe(0);
    expect(await fromEnd(page)).toBeLessThan(2);
  }, true);
}, 60_000);

test("dictation revisions appear at a real caret, and one undo keeps the original text", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("left right");
    await arrow(editor, "ArrowLeft", 5);
    const microphone = page.getByRole("button", { name: "Dictate", exact: true });
    await microphone.click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "one");
    expect(await editor.inputValue()).toBe("left one right");
    await voiceEvent(page, "test-words", "two words");
    expect(await editor.inputValue()).toBe("left two words right");
    await page.getByRole("button", { name: "Stop dictation", exact: true }).click();
    await voiceEvent(page, "test-end");
    await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    expect(await editor.inputValue()).toBe("left right");
  });
}, 60_000);

test("dictation waits for IME and preserves characters typed inside the transcript", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("left right");
    await arrow(editor, "ArrowLeft", 5);
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "one");
    await editor.press("Home");
    await arrow(editor, "ArrowRight", 8);
    await editor.evaluate((input: HTMLTextAreaElement) => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.setRangeText("字", input.selectionStart, input.selectionEnd, "end");
    });
    await voiceEvent(page, "test-words", "corrected two");
    expect(await editor.inputValue()).toBe("left one字 right");
    await editor.evaluate(input => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "left one字 two right");
    await editor.press("Escape");
    expect(await editor.inputValue()).toBe("left one字 right");
  });
}, 60_000);

test("one undo removes dictation without losing text typed after it", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("left right");
    await arrow(editor, "ArrowLeft", 5);
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "one");
    await editor.press("End");
    await editor.pressSequentially(" and typed");
    await voiceEvent(page, "test-words", "two words");
    expect(await editor.inputValue()).toBe("left two words right and typed");
    await page.getByRole("button", { name: "Stop dictation", exact: true }).click();
    await voiceEvent(page, "test-end");
    await editor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    expect(await editor.inputValue()).toBe("left right and typed");
  });
}, 60_000);

test("composer review C1 preserves dictation when typing after a correction at End", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("please ");
    await dictate(page);
    await voiceEvent(page, "test-words", "check");
    await editor.press("End");
    await voiceEvent(page, "test-words", "check the logs");
    await page.keyboard.type(" now");
    await finishTake(page);
    expect(await editor.inputValue()).toBe("please check the logs now");
  });
}, 60_000);

test("composer review C2 keeps real typing and consecutive takes in order", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await dictate(page);
    await voiceEvent(page, "test-words", "first");
    await page.keyboard.type(" typed");
    await voiceEvent(page, "test-words", "first part");
    await finishTake(page);
    await page.keyboard.type(" next");
    await dictate(page);
    await voiceEvent(page, "test-words", "second part");
    await finishTake(page);
    expect(await editor.inputValue()).toBe("first part typed next second part");
  });
}, 60_000);

test("composer review C2 keeps a real keyboard selection outside the dictated words", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("keep this text");
    await editor.press("Home");
    await arrow(editor, "ArrowRight", 5);
    await arrow(editor, "Shift+ArrowRight", 4);
    await dictate(page);
    await voiceEvent(page, "test-words", "one");
    await page.keyboard.type("that");
    await finishTake(page);
    expect(await editor.inputValue()).toBe("keep one that text");
  });
}, 60_000);

test("composer review C3 keeps focus in the draft between two network approvals", async () => {
  await withChat(async (page, fake) => {
    const query = await longTurn(page, fake);
    await installRecognition(page);
    await dictate(page);
    await voiceEvent(page, "test-words", "spoken");
    const request = (host: string) => {
      const input = { host, port: 443 };
      const useTool = query.options.canUseTool!;
      const toolUseID = crypto.randomUUID();
      query.final("request-" + host, { type: "tool_use", id: toolUseID, name: "SandboxNetworkAccess", input });
      return useTool("SandboxNetworkAccess", input, { toolUseID, requestId: crypto.randomUUID(), defaultToNo: true,
        signal: new AbortController().signal } as Parameters<typeof useTool>[2]);
    };
    const first = request("first.invalid");
    const card = page.locator(".approval-card");
    await card.getByText("first.invalid").first().waitFor();
    void request("second.invalid");
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    expect((await first)?.behavior).toBe("deny");
    await card.getByText("second.invalid").first().waitFor();
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    expect(await editor.evaluate(input => input === document.activeElement)).toBe(true);
    await page.keyboard.type(" with typing");
    await page.keyboard.press("Enter");
    await page.getByText("Finishing dictation…", { exact: true }).waitFor();
    await voiceEvent(page, "test-end");
    await page.locator(".queue-item").getByText("spoken with typing").waitFor();
    expect(await card.getByText("second.invalid").first().isVisible()).toBe(true);
  });
}, 60_000);

test("composer review C4 keeps new words after a corrected join or split", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await dictate(page);
    await voiceEvent(page, "test-words", "one two");
    await editor.press("Home");
    await arrow(editor, "ArrowRight", 3);
    await page.keyboard.type(",");
    await voiceEvent(page, "test-words", "onetwo three");
    expect(await editor.inputValue()).toBe("one, two three");
    await voiceEvent(page, "test-words", "on e two three four");
    await finishTake(page);
    expect(await editor.inputValue()).toBe("one, two three four");
  });
}, 60_000);

test("composer review C5 follows a long take until the user scrolls up", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("please ");
    await dictate(page);
    const initial = "many words are spoken here ".repeat(90);
    const tailDistance = () => editor.evaluate((input: HTMLTextAreaElement) => input.scrollHeight - input.clientHeight - input.scrollTop);
    await voiceEvent(page, "test-words", initial);
    expect(await tailDistance()).toBeLessThan(3);
    await editor.hover();
    await page.mouse.wheel(0, -2500);
    await page.waitForFunction(() => document.querySelector("textarea")!.scrollTop === 0);
    await voiceEvent(page, "test-words", initial + "and there are more");
    expect(await tailDistance()).toBeGreaterThan(100);
  });
}, 60_000);

test("composer review C8 inserts speech inside brackets without padding punctuation", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("Look at ().");
    await arrow(editor, "ArrowLeft", 2);
    await dictate(page);
    await voiceEvent(page, "test-words", "this file");
    await finishTake(page);
    expect(await editor.inputValue()).toBe("Look at (this file).");
  });
}, 60_000);

test.each([
  { name: "start", from: 5, to: 5, expected: [5, 5], typed: "left xalpha beta right" },
  { name: "inside", from: 7, to: 7, expected: [16, 16], typed: "left alpha beta xright" },
  { name: "end", from: 9, to: 9, expected: [16, 16], typed: "left alpha beta xright" },
  { name: "an inside selection", from: 6, to: 8, expected: [6, 8], typed: "left axha beta right" },
  { name: "a backward selection crossing the end", from: 11, to: 8, expected: [8, 18], typed: "left alpxght" },
  { name: "an outside selection", from: 10, to: 12, expected: [17, 19], typed: "left alpha beta rxht" },
])("dictation correction preserves $name without selecting extra text", async ({ from, to, expected, typed }) => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("left right");
    await arrow(editor, "ArrowLeft", 5);
    await dictate(page);
    await voiceEvent(page, "test-words", "one");
    await editor.press("Home");
    await arrow(editor, "ArrowRight", from);
    await arrow(editor, from <= to ? "Shift+ArrowRight" : "Shift+ArrowLeft", Math.abs(to - from));
    await voiceEvent(page, "test-words", "alpha beta");
    const selection = await editor.evaluate((input: HTMLTextAreaElement) => [input.selectionStart, input.selectionEnd] as const);
    expect(selection).toEqual(expected);
    if (from > to) expect(await editor.evaluate((input: HTMLTextAreaElement) => input.selectionDirection)).toBe("backward");
    await page.keyboard.type("x");
    expect(await editor.inputValue()).toBe(typed);
  });
}, 60_000);

test("dictation only adds new words after a real edit and a change early in the transcript", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await dictate(page);
    await voiceEvent(page, "test-words", "please check the logs now");
    await editor.press("Home");
    await arrow(editor, "ArrowRight", 6);
    await page.keyboard.type(",");
    await voiceEvent(page, "test-words", "Kindly do check the Logs NOW, and restart");
    expect(await editor.inputValue()).toBe("please, check the logs now and restart");
    await voiceEvent(page, "test-words", "Try viewing all records today then reboot");
    expect(await editor.inputValue()).toBe("please, check the logs now then reboot");
  });
}, 60_000);

test.each([
  { name: "joins words", before: "open the web socket is ready", revised: "open the websocket is ready and then restart",
    expected: "open, the web socket is ready and then restart" },
  { name: "finishes a partial word", before: "Please check the lo", revised: "Please check the login page and",
    expected: "Please, check the lo login page and" },
  { name: "finishes a partial word after backspace", before: "Please check the lo", revised: "Please check the login page",
    expected: "Please check the login page" },
])("the sent draft keeps new words when recognition $name", async ({ name, before, revised, expected }) => {
  await withChat(async (page, fake) => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await dictate(page);
    await voiceEvent(page, "test-words", before);
    if (name.endsWith("backspace")) {
      await arrow(editor, "Backspace", 2);
    } else {
      await editor.press("Home");
      await arrow(editor, "ArrowRight", before.indexOf(" "));
      await page.keyboard.type(",");
    }
    await voiceEvent(page, "test-words", revised);
    expect(await editor.inputValue()).toBe(expected);
    await editor.press("Enter");
    await voiceEvent(page, "test-end");
    const query = await fake.liveQuery(0);
    expect(JSON.stringify(await query.nextPrompt())).toContain(expected);
  });
}, 60_000);

test("dictation follows the growing take ahead of typed text until the user scrolls away", async () => {
  await withChat(async page => {
    await installRecognition(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    for (let i = 0; i < 24; i++) {
      await editor.pressSequentially("typed");
      await editor.press("Shift+Enter");
    }
    await editor.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
    await dictate(page);
    const scroll = () => editor.evaluate((input: HTMLTextAreaElement) =>
      [input.scrollTop, input.scrollHeight - input.clientHeight] as const);
    const initial = "many words are spoken here ".repeat(90);
    await voiceEvent(page, "test-words", initial);
    const [top, bottom] = await scroll();
    expect(top).toBeGreaterThan(100);
    expect(bottom - top).toBeGreaterThan(100);
    await editor.hover();
    await page.mouse.wheel(0, -2500);
    await page.waitForFunction(() => document.querySelector("textarea")!.scrollTop === 0);
    await voiceEvent(page, "test-words", initial + "and there are more");
    expect((await scroll())[0]).toBe(0);
    await finishTake(page);
    expect((await scroll())[0]).toBe(0);
  });
}, 60_000);

async function installMicrophone(page: Page, denied = false) {
  await page.evaluate(refuse => {
    navigator.mediaDevices.getUserMedia = async () => {
      document.documentElement.dataset.mic = "requested";
      if (refuse) throw new DOMException("Fixture refused the microphone", "NotAllowedError");
      const context = new AudioContext();
      const destination = context.createMediaStreamDestination();
      const signal = context.createConstantSource();
      signal.connect(destination);
      signal.start();
      const track = destination.stream.getAudioTracks()[0]!;
      const stop = track.stop.bind(track);
      track.stop = () => {
        document.documentElement.dataset.mic = "stopped";
        stop();
        if (context.state !== "closed") void context.close();
      };
      document.addEventListener("fixture-mic-ended", () => {
        stop();
        track.dispatchEvent(new Event("ended"));
      }, { once: true });
      return destination.stream;
    };
  }, denied);
}

test("a startup timeout leaves the next dictation click to the ready browser recognizer", async () => {
  await withChat(async page => {
    await installRecognition(page);
    await installMicrophone(page);
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("typed draft");
    await editor.press("Control+Meta+m");
    await visible(page, "Dictation couldn’t start. Nothing was heard.");
    // Pointer entry prepares the helper before the retry click.
    await page.getByRole("button", { name: "Retry dictation", exact: true }).click({ delay: 200 });
    await page.getByRole("button", { name: "Stop dictation", exact: true }).waitFor();
    await voiceEvent(page, "test-words", "browser words");
    expect(await editor.inputValue()).toBe("typed draft browser words");
    expect(await page.locator("html").getAttribute("data-mic")).toBe("stopped");
  }, false, "silent");
}, 60_000);

test.each([false, true])("local capture waits for the click and handles microphone denial: %s", async denied => {
  await withChat(async page => {
    await installRecognition(page);
    await installMicrophone(page, denied);
    const mic = page.getByRole("button", { name: "Dictate", exact: true });
    await mic.hover();
    expect(await page.locator("html").getAttribute("data-mic")).toBeNull();
    await mic.click();
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    if (denied) {
      await visible(page, "Microphone access was denied. Allow microphone access in your browser and retry.");
      expect(await editor.inputValue()).toBe("");
    } else {
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "first words");
      await page.getByRole("button", { name: "Stop dictation", exact: true }).click();
      expect(await page.locator("html").getAttribute("data-mic")).toBe("stopped");
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "finished words");
    }
  }, false, "good");
}, 60_000);

test.each(["unplugged", "woke up"] as const)("local dictation keeps its last words across %s", async interruption => {
  await withChat(async page => {
    await installRecognition(page);
    await installMicrophone(page);
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "first words");
    await page.evaluate(reason => {
      if (reason === "unplugged") document.dispatchEvent(new Event("fixture-mic-ended"));
      else {
        const clock = Date.now;
        Date.now = () => clock() + 11_000;
      }
    }, interruption);
    await visible(page, interruption === "unplugged" ? "The microphone went away. Your draft was kept."
      : "Dictation ended after a long pause. Your draft was kept.");
    expect(await page.getByRole("textbox", { name: "Message", exact: true }).inputValue()).toBe("finished words");
    expect(await page.locator("html").getAttribute("data-mic")).toBe("stopped");
    expect(await page.locator(".queue-item, .conversation-entry[data-role=user]").count()).toBe(0);
  }, false, "good");
}, 60_000);

test("local failure before any words shows the failure and a follow-up shortcut cannot install a pack", async () => {
  await withChat(async page => {
    await installMicrophone(page);
    await page.evaluate(() => {
      const NeedsPack = {
        available: async () => "downloadable",
        install: async () => { document.documentElement.dataset.pack = "installed"; return true; },
      };
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: NeedsPack });
    });
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("typed draft");
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await visible(page, "Dictation couldn’t start. Nothing was heard.");
    expect(await editor.inputValue()).toBe("typed draft");
    expect(await page.locator("html").getAttribute("data-mic")).toBe("stopped");
    await editor.press("Control+Meta+m");
    await page.getByRole("button", { name: "Download English speech pack", exact: true }).waitFor();
    await editor.press("Control+Meta+m");
    expect(await page.locator("html").getAttribute("data-pack")).toBeNull();
  }, false, "before-words");
}, 60_000);

test("composer review C6 a late helper failure keeps a typed draft without changing recognizers", async () => {
  await withChat(async page => {
    await installMicrophone(page);
    await page.evaluate(() => {
      class ReadyRecognition {
        static available = async () => "available";
        processLocally = false;
        start() { document.documentElement.dataset.browserDictation = "started"; }
      }
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: ReadyRecognition });
    });
    const editor = page.getByRole("textbox", { name: "Message", exact: true });
    await editor.pressSequentially("keep this");
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await visible(page, "Dictation couldn’t start. Nothing was heard.");
    expect(await editor.inputValue()).toBe("keep this");
    expect(await page.locator("html").getAttribute("data-browser-dictation")).toBeNull();
    expect(await page.locator("html").getAttribute("data-mic")).toBe("stopped");
  }, false, "late-failure");
}, 60_000);
