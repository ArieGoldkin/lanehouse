import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { renderMessage } from "../src/chats/conversation.ts";
import { openNewChatDialog, pairingLink, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// New words of a streaming reply fade in and nothing moves.
let webRoot: string | undefined;
let browser: Browser | undefined;
let fadeModule = "";

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-fade-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  const bundle = await Bun.build({ entrypoints: [Bun.fileURLToPath(new URL("../src/chats/fade-words.ts", import.meta.url))], target: "browser" });
  fadeModule = await bundle.outputs[0]!.text();
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required");
}, 90_000);

afterAll(async () => {
  await browser?.close();
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

type Wrapped = { text: string; delay: string };
type Harness = { show(html: string): Wrapped[]; wrapped(): Wrapped[]; root: HTMLElement };

// The module alone, on a page whose clock only the test moves.
async function withModule(run: (page: Page) => Promise<void>, reducedMotion = false) {
  const page = await browser!.newPage({ reducedMotion: reducedMotion ? "reduce" : "no-preference" });
  try {
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000);
    await page.setContent('<div id="root" style="width: 300px; font: 16px/1.65 sans-serif"></div>');
    await page.evaluate(async (code) => {
      const { createWordFade } = await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      const root = document.querySelector<HTMLElement>("#root")!;
      const fade = createWordFade();
      const wrapped = () => [...root.querySelectorAll<HTMLElement>(".fade-words")]
        .map((span) => ({ text: span.textContent ?? "", delay: span.style.animationDelay }));
      const show = (html: string) => { root.innerHTML = html; fade.update(root); return wrapped(); };
      Object.assign(window, { harness: { show, wrapped, root } });
    }, fadeModule);
    await run(page);
  } finally {
    await page.close();
  }
}
const show = (page: Page, html: string) => page.evaluate((next) => (window as unknown as { harness: Harness }).harness.show(next), html);
const wrapped = (page: Page) => page.evaluate(() => (window as unknown as { harness: Harness }).harness.wrapped());

test("only words younger than 420 ms are wrapped, with their age taken off, and the wrappers go away", async () => {
  await withModule(async (page) => {
    // What is there first is not new.
    expect(await show(page, "<p>one two</p>")).toEqual([]);
    expect(await show(page, "<p>one two three four</p>")).toEqual([{ text: "three four", delay: "0ms" }]);
    await page.clock.runFor(200);
    expect(await show(page, "<p>one two three four <a href=\"#x\">five</a></p>"))
      .toEqual([{ text: "three four ", delay: "-200ms" }, { text: "five", delay: "0ms" }]);
    await page.clock.runFor(300);
    expect(await show(page, "<p>one two three four <a href=\"#x\">five</a> six</p>"))
      .toEqual([{ text: "five", delay: "-300ms" }, { text: " ", delay: "-300ms" }, { text: "six", delay: "0ms" }]);
    await page.clock.runFor(420);
    expect(await wrapped(page)).toEqual([]);
    // The text is whole again, not split where a wrapper was.
    expect(await page.evaluate(() => document.querySelector("#root")!.innerHTML)).toBe("<p>one two three four <a href=\"#x\">five</a> six</p>");
    expect(await page.evaluate(() => document.querySelector("#root p")!.childNodes.length)).toBe(3);
  });
}, 30_000);

test("code blocks and settled blocks are left alone", async () => {
  await withModule(async (page) => {
    await show(page, "<p>intro</p>");
    expect(await show(page, "<p>intro</p>\n<pre><code>const fresh = 1;</code></pre>")).toEqual([]);
    expect(await show(page, "<p>intro</p>\n<pre><code>const fresh = 1;\nmore();</code></pre>\n<p>after it</p>"))
      .toEqual([{ text: "after it", delay: "0ms" }]);
    await page.clock.runFor(420);
    expect(await show(page, "<p>intro</p>\n<pre><code>const fresh = 1;\nmore();</code></pre>\n<p>after it</p>\n<ul>\n<li>a</li>\n<li>b c</li>\n</ul>"))
      .toEqual([{ text: "a", delay: "0ms" }, { text: "b c", delay: "0ms" }]);
  });
}, 30_000);

test("a paragraph's last words keep fading when the next block starts, but not two blocks later", async () => {
  await withModule(async (page) => {
    await show(page, "<p>one</p>");
    await show(page, "<p>one two</p>");
    await page.clock.runFor(100);
    expect(await show(page, "<p>one two</p>\n<p>three</p>")).toEqual([{ text: "two", delay: "-100ms" }, { text: "three", delay: "0ms" }]);
    await page.clock.runFor(100);
    expect(await show(page, "<p>one two</p>\n<p>three</p>\n<p>four</p>")).toEqual([{ text: "three", delay: "-100ms" }, { text: "four", delay: "0ms" }]);
  });
}, 30_000);

test("markup that closes next to punctuation does not fade a settled word again", async () => {
  // Each pair is the reply before and after one closing mark: no new word.
  for (const [open, closed] of [
    ["now (`bun run test", "now (`bun run test`"], ["now (`bun run test`", "now (`bun run test`)."],
    ["(**very important note", "(**very important note**"], ["non-**breaking change here", "non-**breaking change here**"],
    ["([the long guide](https://e.com/a", "([the long guide](https://e.com/a)"],
  ] as const) {
    await withModule(async (page) => {
      await show(page, renderMessage("Start"));
      await show(page, renderMessage(open));
      await page.clock.runFor(500);
      expect({ closed, wrapped: await show(page, renderMessage(closed)) }).toEqual({ closed, wrapped: [] });
      expect((await show(page, renderMessage(`${closed} next`))).map(({ text }) => text.trim())).toEqual(["next"]);
    });
  }
}, 30_000);

test("a selection in the reply keeps its wrappers, so it survives the end of the fade", async () => {
  await withModule(async (page) => {
    await show(page, "<p>one</p>");
    await show(page, "<p>one two three</p>");
    await page.evaluate(() => {
      const text = document.querySelector(".fade-words")!.firstChild!;
      getSelection()!.setBaseAndExtent(document.querySelector("#root p")!.firstChild!, 1, text, 7);
    });
    const selected = () => page.evaluate(() => getSelection()!.toString());
    const before = await selected();
    expect(before).toBe("ne two thr".slice(0, before.length));
    expect(before.length).toBeGreaterThan(5);
    await page.clock.runFor(1000);
    expect(await selected()).toBe(before);
    // What stays is inert: showing the chat again cannot replay a fade.
    expect(await wrapped(page)).toEqual([]);
  });
}, 30_000);

test("reduced motion wraps nothing", async () => {
  await withModule(async (page) => {
    await show(page, "<p>one</p>");
    expect(await show(page, "<p>one two three</p>")).toEqual([]);
  }, true);
}, 30_000);

// The real app, a fake Claude streaming into it.
type Seen = { text: string; name: string; duration: string; moved: number; words: number };

async function withChat(run: (page: Page, query: FakeQuery) => Promise<void>, reducedMotion = false, width = 1440) {
  const fake = new FakeClaude();
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-fade-")));
  let ports: Awaited<ReturnType<typeof reserveTestPorts>> | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let page: Page | undefined;
  try {
    const folder = join(dir, "Chat folder");
    await mkdir(folder);
    ports = await reserveTestPorts();
    server = await startServer({ stateDir: dir, webRoot: webRoot!, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    page = await browser!.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: reducedMotion ? "reduce" : "no-preference" });
    page.setDefaultTimeout(20_000);
    await page.addInitScript(recordFades);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    const dialog = await openNewChatDialog(page);
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");
    await page.setViewportSize({ width, height: 900 });
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Go");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    const prompt = (await query.nextPrompt())!;
    query.init();
    query.echo(prompt);
    query.partial({ type: "message_start", message: { id: "reply" } });
    query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    await run(page, query);
  } finally {
    await page?.close();
    await server?.stop();
    ports?.release();
    await rm(dir, { recursive: true, force: true });
  }
}

// On every update of a reply that wraps words: compares each word's place with the same reply without wrappers.
function recordFades() {
  const seen: unknown[] = [];
  Object.assign(window, { __seen: seen });
  const boxes = (root: Element) => {
    const found: DOMRect[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      for (const match of node.data.matchAll(/\S+/gu)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        found.push(...range.getClientRects());
      }
    }
    return found;
  };
  const observer = new MutationObserver((changes) => {
    const root = document.querySelector(".fade-words")?.closest(".conversation-markdown");
    // The line that says what Claude does can change while words fade: that is not an update of the reply.
    if (!root || !changes.some(({ target }) => root.contains(target))) return;
    const span = root.querySelector(".fade-words")!;
    const { animationName: name, animationDuration: duration } = getComputedStyle(span);
    const faded = boxes(root);
    const html = root.innerHTML;
    const plain = root.cloneNode(true) as Element;
    for (const item of plain.querySelectorAll(".fade-words")) item.replaceWith(...item.childNodes);
    plain.normalize();
    const text = span.textContent;
    const kept = [...root.childNodes];
    root.replaceChildren(...plain.childNodes);
    const still = boxes(root);
    root.replaceChildren(...kept);
    if (root.innerHTML !== html) throw new Error("The check changed the reply");
    // Lines must match exactly. Along a line, the browser rounds each piece of split text to 1/64 px, which nobody sees.
    const moved = faded.filter((box, index) => {
      const other = still[index];
      return !other || box.y !== other.y || box.height !== other.height || Math.abs(box.x - other.x) > 0.25;
    }).length + Math.max(0, still.length - faded.length);
    seen.push({ text, name, duration, words: faded.length, moved });
    // The swap above is not an update.
    observer.takeRecords();
  });
  observer.observe(document, { childList: true, subtree: true });
}
const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen[] }).__seen);
const write = (query: FakeQuery, text: string) => query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
const reply = (page: Page) => page.locator(".assistant-message .conversation-markdown").last();
async function has(page: Page, text: string) {
  await page.waitForFunction((part) => [...document.querySelectorAll(".assistant-message .conversation-markdown")].at(-1)?.textContent?.includes(part), text);
}
async function settled(page: Page) {
  await page.waitForFunction(() => !document.querySelector(".fade-words"));
}

const parts = ["Checked", " the label, it fits on **one line** at phone", " width and AVATAR To. kerning pairs", " wrap `code-words` and [the docs](https://example.com/docs) too",
  ".\n\n- first item with some words", " in it\n- second", " item\n\n", "> a quote that", " goes on\n\n| a | b |\n|---|---|\n| cell one", " | cell two |\n\n", "The very last words."];

for (const width of [1440, 390]) {
  test(`new words of a streaming reply fade and no word moves, at ${width} px`, async () => {
    await withChat(async (page, query) => {
      let text = "";
      for (const part of parts) {
        write(query, part);
        text += part;
        const tail = part.replace(/[*`>|\n[\]-]|\(.*?\)/gu, " ").trim().split(/\s+/u).at(-1);
        if (tail) await has(page, tail);
      }
      query.final("reply", { type: "text", text });
      await page.getByRole("button", { name: "Copy Markdown" }).last().waitFor({ state: "attached" });
      const records = await seen(page);
      expect(records.length).toBeGreaterThan(3);
      expect(records[0]).toMatchObject({ name: "chats-fade", duration: "0.42s" });
      expect(records.filter(({ moved }) => moved)).toEqual([]);
      await settled(page);
    }, false, width);
  }, 30_000);
}

test("links, selection, find in page and the screen reader text are the same as without the fade", async () => {
  await withChat(async (page, query) => {
    write(query, "Start");
    await has(page, "Start");
    write(query, " and read [the long guide](https://example.com/guide) before **you** go on");
    await has(page, "go on");
    // While it fades: the text a screen reader gets, find across a wrapper, and the link.
    expect(await reply(page).evaluate((root) => root.textContent!.trim())).toBe("Start and read the long guide before you go on");
    const link = page.getByRole("link", { name: "the long guide", exact: true });
    expect(await link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(await link.evaluate((node) => {
      let hit = "";
      node.addEventListener("click", (event) => { event.preventDefault(); hit = (event.target as Element).closest("a")!.href; }, { once: true });
      node.querySelector(".fade-words")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return hit;
    })).toBe("https://example.com/guide");
    expect(await page.evaluate(() => {
      getSelection()!.removeAllRanges();
      return (window as unknown as { find(text: string): boolean }).find("Start and read the long") && getSelection()!.toString();
    })).toBe("Start and read the long");
    await page.evaluate(() => getSelection()!.removeAllRanges());
    write(query, " today");
    await has(page, "today");
    await settled(page);
    const spoken = await reply(page).ariaSnapshot();
    const plain = await reply(page).evaluate((root) => { root.innerHTML = root.innerHTML; return root.innerHTML; });
    expect(plain).not.toContain("fade-words");
    expect(await reply(page).ariaSnapshot()).toBe(spoken);
    expect(await reply(page).evaluate((root) => { getSelection()!.selectAllChildren(root); return getSelection()!.toString().trim(); }))
      .toBe("Start and read the long guide before you go on today");
  });
}, 30_000);

test("opening a chat in the middle of a reply shows it at once; its next words fade", async () => {
  await withChat(async (page, query) => {
    write(query, "Half of the reply");
    await has(page, "Half of the reply");
    await page.reload();
    await has(page, "Half of the reply");
    expect(await seen(page)).toEqual([]);
    write(query, " and the rest");
    await has(page, "and the rest");
    expect((await seen(page)).map(({ text }) => text.trim())).toEqual(["and the rest"]);
  });
}, 30_000);

test("nothing fades when a chat opens or a long reply is folded and expanded", async () => {
  await withChat(async (page, query) => {
    write(query, "Short start");
    await has(page, "Short start");
    const long = `Short start ${"many words ".repeat(200)}the end`;
    write(query, long.slice("Short start".length));
    await has(page, "the end");
    query.final("reply", { type: "text", text: long });
    // The newest long reply stays open when it ends; the reader can fold it.
    const less = page.getByRole("button", { name: "Show less" });
    await less.waitFor();
    await settled(page);
    const before = (await seen(page)).length;
    expect(before).toBeGreaterThan(0);
    await less.click();
    await page.getByRole("button", { name: "Read full reply" }).click();
    await less.waitFor();
    await has(page, "the end");
    expect(await page.locator(".fade-words").count()).toBe(0);
    expect((await seen(page)).length).toBe(before);
    await page.reload();
    await less.waitFor();
    expect(await seen(page)).toEqual([]);
  });
}, 30_000);

test("reduced motion: a streaming reply appears at once", async () => {
  await withChat(async (page, query) => {
    write(query, "Short start");
    await has(page, "Short start");
    write(query, " and more words");
    await has(page, "more words");
    expect(await seen(page)).toEqual([]);
  }, true);
}, 30_000);
