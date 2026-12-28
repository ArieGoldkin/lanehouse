import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { Locator, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { createSession, openNewChatDialog, pairingLink, visible, chooseRowAction, sidebar, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

async function createChat(page: Page, folder: string, title: string) {
  await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
  const picker = await openNewChatDialog(page);
  await picker.getByLabel("Folder").fill(folder);
  await picker.getByLabel("Name", { exact: true }).fill(title);
  await picker.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
  await visible(page, "Write a message to start the conversation.");
}

async function beginReply(chat: FakeQuery, id: string, text: string) {
  chat.init();
  chat.echo((await chat.nextPrompt())!);
  chat.final(id, { type: "text", text });
}

async function captureThemes(page: Page, width: number) {
  const screenshots = process.env.LANEHOUSE_SPLIT_SCREENSHOTS;
  if (!screenshots) return;
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(screenshots, `split-view-${width}-${colorScheme}.png`), animations: "disabled" });
  }
}

async function checkSplitHeaders(split: Locator) {
  const headers = await split.locator(".room-header").evaluateAll((rooms) => rooms.map((header) => {
    const center = (element: Element) => {
      const box = element.getBoundingClientRect();
      return box.top + box.height / 2;
    };
    const identity = header.querySelector(".room-identity")!;
    const controls = [...header.querySelectorAll(".header-actions > :is(button, .room-status)")];
    const box = header.getBoundingClientRect();
    return { top: box.top, height: box.height, width: box.width,
      centerDifferences: controls.map((control) => Math.abs(center(control) - center(identity))),
      overflow: header.scrollWidth - header.clientWidth };
  }));
  expect(headers).toHaveLength(2);
  expect(headers[0]!.top).toBe(headers[1]!.top);
  expect(headers[0]!.height).toBe(headers[1]!.height);
  for (const header of headers) {
    expect(header.overflow).toBeLessThanOrEqual(1);
    expect(Math.max(...header.centerDifferences)).toBeLessThanOrEqual(1);
  }
  return headers;
}

let webRoot: string;
beforeAll(async () => {
  webRoot = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-split-build-")));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 240_000);
afterAll(async () => { if (webRoot) await rm(webRoot, { recursive: true, force: true }); });

async function withSplitBrowser(run: (page: Page, fake: FakeClaude, dir: string) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-split-browser-")));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range,
      commands: { claude: fake, chatClock: new FakeClock() } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(dir));
    await waitForLive(page);
    await run(page, fake, dir);
  } finally {
    await browser?.close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}

async function openBeside(page: Page, title: string) {
  await chooseRowAction(page, title, "Open beside");
  const split = page.getByRole("group", { name: "Two chats side by side" });
  await split.getByRole("heading", { name: title, exact: true }).waitFor();
  return split;
}

async function closeFromRow(page: Page, title: string) {
  await chooseRowAction(page, title, "Close…");
}

test.each(["while speaking", "after Enter"])("switching a pane %s saves the last words to its original draft", async (when) => {
  await withSplitBrowser(async (page, _, dir) => {
    await createChat(page, dir, "Other draft");
    await createChat(page, dir, "Spoken draft");
    await page.evaluate(() => {
      class Recognition {
        static available = async () => "available";
        processLocally = false;
        onend?: () => void;
        onresult?: (result: { results: { 0: { transcript: string } }[] }) => void;
        start() { this.onresult?.({ results: [{ 0: { transcript: "kept speech" } }] }); }
        finish = () => {
          this.onresult?.({ results: [{ 0: { transcript: "kept speech and the end" } }] });
          this.onend?.();
        };
        stop() { document.addEventListener("test-finish", this.finish, { once: true }); }
        abort() { document.removeEventListener("test-finish", this.finish); }
      }
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Recognition });
    });
    const message = page.getByRole("textbox", { name: "Message", exact: true });
    await page.getByRole("button", { name: "Dictate", exact: true }).click();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("textarea")?.value === "kept speech");
    await sidebar(page).getByText("Other draft", { exact: true }).click();
    expect(await message.inputValue()).toBe("");
    await sidebar(page).getByText("Spoken draft", { exact: true }).click();
    expect(await message.inputValue()).toBe("kept speech");

    const split = await openBeside(page, "Other draft");
    const left = split.locator('.room-content[data-chat-pane="0"] .conversation');
    const right = split.locator('.room-content[data-chat-pane="1"] .conversation');
    const leftEditor = left.getByRole("textbox", { name: "Message", exact: true });
    const rightEditor = right.getByRole("textbox", { name: "Message", exact: true });
    await leftEditor.click();
    await leftEditor.press("Control+Meta+m");
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-chat-pane="0"] textarea')?.value === "kept speech kept speech");
    if (when === "after Enter") {
      await leftEditor.press("Enter");
      await left.getByText("Finishing dictation…", { exact: true }).waitFor();
    }
    await rightEditor.click();
    await page.evaluate(() => document.dispatchEvent(new Event("test-finish")));
    expect(await rightEditor.inputValue()).toBe("");
    expect(await leftEditor.inputValue()).toBe("kept speech kept speech and the end");
    expect(await left.locator(".queue-item, .conversation-entry[data-role=user]").count()).toBe(0);
    await leftEditor.focus();
    await leftEditor.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    expect(await leftEditor.inputValue()).toBe("kept speech");
  });
}, 60_000);

test("real first presses activate controls in the unfocused header", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    await createChat(page, dir, "Beside chat");
    await createChat(page, dir, "First chat");
    const split = await openBeside(page, "Beside chat");
    const left = split.locator('.room-header[data-chat-pane="0"]');
    const right = split.locator('.room-header[data-chat-pane="1"]');

    async function press(name: string) {
      await right.getByRole("heading", { name: "Beside chat", exact: true }).focus();
      const button = left.getByRole("button", { name, exact: true });
      await button.click({ trial: true });
      const { x, y, width, height } = (await button.boundingBox())!;
      await page.mouse.move(x + width / 2, y + height / 2);
      await page.mouse.down();
      await page.waitForFunction(() => document.querySelector('[data-chat-pane="0"][data-chat-focus]'));
      await page.mouse.up();
    }

    await press("Expand First chat");
    await left.getByRole("button", { name: "Restore split", exact: true }).waitFor();
    await left.getByRole("button", { name: "Restore split", exact: true }).click();
    await press("Actions for First chat");
    await page.getByRole("menu").waitFor();
  });
}, 60_000);

test("closing the addressed chat in another tab keeps the beside chat", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    await createChat(page, dir, "Surviving chat");
    const survivor = new URL(page.url()).hash;
    await createChat(page, dir, "Addressed chat");
    const address = page.url();
    const split = await openBeside(page, "Surviving chat");
    await split.locator('.room-content[data-chat-pane="0"] .conversation').getByRole("textbox", { name: "Message" }).fill("Discard with the closed chat.");
    await split.locator('.room-content[data-chat-pane="1"] .conversation').getByRole("textbox", { name: "Message" }).fill("Keep with the surviving chat.");
    const other = await page.context().newPage();
    await other.goto(address);
    await closeFromRow(other, "Addressed chat");
    await page.getByRole("region", { name: "Chat", exact: true }).getByRole("heading", { name: "Surviving chat", exact: true }).waitFor();
    expect(new URL(page.url()).hash).toBe(survivor);
    expect(await page.getByRole("textbox", { name: "Message" }).inputValue()).toBe("Keep with the surviving chat.");
    expect(await page.evaluate(() => Object.values(sessionStorage).includes("Discard with the closed chat."))).toBe(false);
  });
}, 60_000);

test("a draft reloads only in the tab that wrote it", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    await createChat(page, dir, "Draft chat");
    await createChat(page, dir, "Second chat");
    await openBeside(page, "Draft chat");
    const draft = "Keep this draft in its original tab.";
    const current = page.locator('.room-content[data-chat-pane="1"] .conversation').getByRole("textbox", { name: "Message" });
    await current.fill(draft);
    const second = await page.context().newPage();
    await second.goto(page.url());
    const other = second.locator('.room-content[data-chat-pane="1"] .conversation').getByRole("textbox", { name: "Message" });
    expect(await other.inputValue()).toBe("");
    await page.reload();
    expect(await current.inputValue()).toBe(draft);
    const [popup] = await Promise.all([
      page.waitForEvent("popup"), page.evaluate(() => { window.open(location.href, "_blank"); }),
    ]);
    expect(await popup.locator('.room-content[data-chat-pane="1"] .conversation').getByRole("textbox", { name: "Message" }).inputValue()).toBe("");
    await popup.close();
    await second.close();
    await page.getByRole("button", { name: "Close this side" }).click();
    await page.getByRole("group", { name: "Two chats side by side" }).waitFor({ state: "hidden" });
    const single = page.getByRole("textbox", { name: "Message", exact: true });
    await single.fill("This standalone draft also survives reload.");
    await page.reload();
    expect(await single.inputValue()).toBe("This standalone draft also survives reload.");
  });
}, 60_000);

test("reloading never offers text restored from an unconfirmed send", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    await createChat(page, dir, "Unconfirmed chat");
    await createChat(page, dir, "Side chat");
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type === "command" && frame.op === "chat.send") {
          const { requestId, commandId } = frame;
          return socket.send(JSON.stringify({ type: "command.ack", requestId, commandId, status: "outcome_unknown" }));
        }
        upstream.send(message);
      });
    });
    await page.reload();
    const split = await openBeside(page, "Unconfirmed chat");
    const room = split.locator('.room-content[data-chat-pane="1"] .conversation');
    const composer = room.getByRole("textbox", { name: "Message" });
    const message = "Check if this message was sent.";
    await composer.fill(message);
    await room.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    await visible(page, "Send unconfirmed. Check the conversation before trying again.");
    expect(await composer.inputValue()).toBe(message);
    await page.reload();
    expect(await composer.inputValue()).toBe("");
  });
}, 60_000);

test("restoring a split does not autofocus an unfocused terminal", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    await createSession(page, dir, "Background shell");
    await page.getByRole("heading", { name: "Background shell", exact: true }).waitFor();
    await page.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    await createChat(page, dir, "Focused conversation");
    const split = await openBeside(page, "Background shell");
    const focused = split.locator('.room-header[data-chat-pane="0"]');
    await focused.getByRole("heading", { name: "Focused conversation", exact: true }).focus();
    await page.reload();
    await split.locator(".xterm-helper-textarea").waitFor({ state: "attached" });
    expect(await focused.getAttribute("data-chat-focus")).toBe("");
    expect(await page.evaluate(() => !!document.activeElement?.closest(".xterm"))).toBe(false);
  });
}, 60_000);

test.each(["chat.queue", "chat.fresh_context"] as const)("%s completion leaves focus in the other pane", async (op) => {
  await withSplitBrowser(async (page, fake, dir) => {
    await createChat(page, dir, "Other composer");
    await createChat(page, dir, "Sending composer");
    const held = Promise.withResolvers<() => void>();
    let id: string | undefined;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type === "command" && frame.op === op) id = frame.commandId;
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) : undefined;
        if (frame?.type === "command.ack" && frame.commandId === id) held.resolve(() => socket.send(message));
        else socket.send(message);
      });
    });
    await page.reload();
    const split = await openBeside(page, "Other composer");
    const left = split.locator('.room-content[data-chat-pane="0"] .conversation');
    const right = split.locator('.room-content[data-chat-pane="1"] .conversation').getByRole("textbox", { name: "Message" });
    const composer = left.getByRole("textbox", { name: "Message" });
    if (op === "chat.queue") {
      await composer.fill("Start a turn.");
      await left.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
      await composer.press("Enter");
      await beginReply(await fake.liveQuery(0), "busy", "The first turn is running.");
      await visible(page, "The first turn is running.");
    }
    await composer.fill(op === "chat.queue" ? "Queue the next turn." : "/clear");
    await left.getByRole("button", { name: op === "chat.queue" ? "Queue message" : "Send", exact: true }).click();
    const release = await held.promise;
    await right.fill("Keep focus here.");
    release();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".room-content[data-chat-pane='0'] .conversation textarea")?.value === "");
    expect(await right.evaluate((element) => document.activeElement === element)).toBe(true);
  });
}, 60_000);

test("open beside keeps two conversations live, replaces the other side, and closes only the view", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    const leftProject = join(dir, "lanehouse");
    const rightProject = join(dir, "release-notes-for-the-next-desktop-update");
    await Promise.all([mkdir(leftProject), mkdir(rightProject)]);
    await createChat(page, rightProject, "Release notes");
    await createChat(page, leftProject, "Browser checks");
    await createChat(page, leftProject, "Split view");

    const chat = page.getByRole("region", { name: "Chat", exact: true });
    const singleComposer = chat.getByRole("textbox", { name: "Message", exact: true });
    const singleShape = await chat.evaluate((element) => Array.from(element.children, (child) => child.className));
    await singleComposer.fill("Check the desktop layout and keyboard focus.");
    await chat.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await singleComposer.press("Enter");
    const leftQuery = await fake.liveQuery(0);
    await beginReply(leftQuery, "left-reply", "The desktop layout is ready. I’m checking keyboard focus with both conversations open.");
    await visible(page, "The desktop layout is ready. I’m checking keyboard focus with both conversations open.");

    const inbox = sidebar(page);
    await chooseRowAction(page, "Release notes", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const left = split.locator('.room-content[data-chat-pane="0"] .conversation');
    const right = split.locator('.room-content[data-chat-pane="1"] .conversation');
    const leftHeader = split.locator('.room-header[data-chat-pane="0"]');
    const rightHeader = split.locator('.room-header[data-chat-pane="1"]');
    const leftComposer = left.getByRole("textbox", { name: "Message", exact: true });
    const rightComposer = right.getByRole("textbox", { name: "Message", exact: true });
    await rightHeader.getByRole("heading", { name: "Release notes" }).waitFor();
    expect(await rightHeader.getAttribute("data-chat-focus")).toBe("");
    expect(await leftComposer.getAttribute("id")).toBe("conversation-message");
    expect(await rightComposer.getAttribute("id")).toBe("conversation-message-beside");
    await rightComposer.fill("Write a short release note for the new chat layout.");
    await right.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await rightComposer.press("Enter");
    const rightQuery = await fake.liveQuery(1);
    await beginReply(rightQuery, "right-reply", "Drafted a note on opening a second chat and keeping replies visible. I’ll review the local diff before finalizing it.");
    await right.getByText(/Drafted a note/).waitFor();
    leftQuery.final("left-update", { type: "text", text: "Both composers keep their own draft. The focused room has the accent line." });
    await left.getByText(/Both composers/).waitFor();

    await leftComposer.fill("Please include the keyboard checks in the review.");
    expect(await leftHeader.getAttribute("data-chat-focus")).toBe("");
    const input = { command: "git diff --stat" };
    const toolUseID = `toolu_${crypto.randomUUID()}`;
    rightQuery.final("right-approval", { type: "tool_use", id: toolUseID, name: "Bash", input });
    const approval = rightQuery.options.canUseTool!("Bash", input, {
      toolUseID, requestId: crypto.randomUUID(), signal: new AbortController().signal,
    } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
    const allow = right.getByRole("button", { name: "Allow once", exact: true });
    await allow.waitFor();
    expect(await leftComposer.evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await left.getByRole("button", { name: "Allow once", exact: true }).count()).toBe(0);

    await rightHeader.getByRole("heading", { name: "Release notes" }).focus();
    await checkSplitHeaders(split);
    expect(await rightHeader.locator(".room-breadcrumb span").evaluate((project) => project.scrollWidth > project.clientWidth)).toBe(true);
    expect(await rightHeader.locator("h2").evaluate((title) => title.scrollWidth <= title.clientWidth)).toBe(true);
    if (process.env.LANEHOUSE_SPLIT_SCREENSHOTS) {
      await captureThemes(page, 1440);
    }
    const roomWidth = (await split.boundingBox())!.width;
    await page.setViewportSize({ width: 1440 - roomWidth + 808, height: 900 });
    await split.getByRole("separator", { name: "Resize the two chats" }).waitFor();
    await page.waitForFunction(() => document.querySelector(".chat-split-divider")?.getAttribute("aria-valuenow") === "420");
    const minimum = await checkSplitHeaders(split);
    expect(minimum[0]!.width).toBe(420);
    expect(minimum[1]!.width).toBe(380);
    await page.setViewportSize({ width: 1440, height: 900 });
    await allow.click();
    expect(await approval).toMatchObject({ behavior: "allow", updatedInput: input });
    expect(await leftComposer.inputValue()).toBe("Please include the keyboard checks in the review.");

    await inbox.getByRole("button", { name: "Peek at Browser checks", exact: true }).click();
    const peek = page.locator(".chats-peek");
    await peek.getByRole("button", { name: "Open beside", exact: true }).click();
    await peek.waitFor({ state: "hidden" });
    const browserChecks = leftHeader.getByRole("heading", { name: "Browser checks" });
    await browserChecks.waitFor();
    expect(await browserChecks.evaluate((element) => document.activeElement === element)).toBe(true);
    await rightHeader.getByRole("heading", { name: "Release notes" }).waitFor();
    expect(fake.queries.every(({ closed }) => !closed)).toBe(true);
    await leftHeader.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    await chat.getByRole("heading", { name: "Release notes" }).waitFor();
    if (singleShape.some((classes) => String(classes).includes("with-details"))) {
      await chat.getByRole("complementary", { name: "Chat details", exact: true }).waitFor();
    }
    expect(await chat.evaluate((element) => Array.from(element.children, (child) => child.className))).toEqual(singleShape);
    expect(await singleComposer.getAttribute("id")).toBe("conversation-message");
    rightQuery.final("right-after-close", { type: "text", text: "The conversation stays live after the other side closes." });
    await visible(page, "The conversation stays live after the other side closes.");

    await chooseRowAction(page, "Split view", "Open beside");
    await split.getByRole("heading", { name: "Split view", exact: true }).waitFor();
    expect(await split.locator('.room-content[data-chat-pane="0"] .conversation').getByRole("textbox", { name: "Message" }).inputValue())
      .toBe("Please include the keyboard checks in the review.");
    await page.setViewportSize({ width: 390, height: 800 });
    await split.waitFor({ state: "hidden" });
    await chat.getByRole("heading", { name: "Split view", exact: true }).waitFor();
    expect(await chat.getByRole("textbox", { name: "Message", exact: true }).count()).toBe(1);
    expect(fake.queries.every(({ closed }) => !closed)).toBe(true);
  });
}, 60_000);

async function addLongReply(page: Page, fake: FakeClaude, index: number, label: string) {
  const room = page.getByRole("region", { name: "Chat", exact: true });
  const composer = room.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(`Start ${label.toLowerCase()} reading example.`);
  await room.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
  await composer.press("Enter");
  const query = await fake.liveQuery(index);
  await beginReply(query, `paragraph-${index}-1`, `${label} paragraph 1\n\n${"A line of conversation. ".repeat(40)}`);
  for (let row = 2; row <= 24; row++) {
    query.final(`paragraph-${index}-${row}`, { type: "text", text: `${label} paragraph ${row}\n\n${"A line of conversation. ".repeat(40)}` });
  }
  await visible(page, `${label} paragraph 24`);
  return query;
}

function inThreadViewport(mark: Locator) {
  return mark.evaluate((element) => {
    const thread = element.closest(".conversation-thread")!.getBoundingClientRect();
    const item = element.getBoundingClientRect();
    return item.bottom > thread.top && item.top < thread.bottom;
  });
}

test("opening and closing split panes preserves reading position and following", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    const project = join(dir, "reading");
    await mkdir(project);
    await createChat(page, project, "Second long chat");
    const otherQuery = await addLongReply(page, fake, 0, "Second");
    await createChat(page, project, "First long chat");
    const firstQuery = await addLongReply(page, fake, 1, "First");
    const mark = page.getByText("First paragraph 11", { exact: true });
    await mark.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await page.locator(".conversation-jump").waitFor();
    expect(await inThreadViewport(mark)).toBe(true);

    const inbox = sidebar(page);
    const openSecondBeside = () => chooseRowAction(page, "Second long chat", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    await openSecondBeside();
    await split.getByRole("heading", { name: "Second long chat" }).waitFor();
    expect(await inThreadViewport(mark)).toBe(true);
    await split.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    expect(await inThreadViewport(mark)).toBe(true);

    await page.locator(".conversation-jump").click();
    // The clicked Jump sinks out over 100 ms, and the steps below can finish within that. A leaving button is
    // already gone for the reader, so only a shown one means the pane stopped following.
    const shownJump = page.locator(".conversation-jump:not(.chats-jump-leave-active)");
    await openSecondBeside();
    await split.getByRole("heading", { name: "Second long chat" }).waitFor();
    firstQuery.final("first-tail", { type: "text", text: "First paragraph 25" });
    const firstTail = page.getByText("First paragraph 25", { exact: true });
    await firstTail.waitFor();
    expect(await inThreadViewport(firstTail)).toBe(true);
    await split.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    expect(await inThreadViewport(firstTail)).toBe(true);
    expect(await shownJump.count()).toBe(0);

    await openSecondBeside();
    await split.getByRole("heading", { name: "First long chat" }).focus();
    await split.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    otherQuery.final("second-tail", { type: "text", text: "Second paragraph 25" });
    const tail = page.getByText("Second paragraph 25", { exact: true });
    await tail.waitFor();
    expect(await inThreadViewport(tail)).toBe(true);
    expect(await shownJump.count()).toBe(0);
  });
}, 60_000);

test("the sidebar reflects sign-in status from both split panes", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    const project = join(dir, "sign-in");
    await mkdir(project);
    await createChat(page, project, "Second chat");
    await createChat(page, project, "First chat");
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((message) => {
        if (typeof message !== "string") return socket.send(message);
        const frame = JSON.parse(message);
        if (frame.type === "chat.view" && frame.state === "ready") {
          frame.auth = { state: "signed_out", label: "Claude signed out" };
          return socket.send(JSON.stringify(frame));
        }
        socket.send(message);
      });
    });
    await page.reload();
    const banner = page.getByText(/Claude Code is signed out/);
    await banner.waitFor();
    await chooseRowAction(page, "Second chat", "Open beside");
    await banner.nth(1).waitFor();
    for (const title of ["First chat", "Second chat"]) {
      expect(await page.getByRole("link", { name: title, exact: true }).locator(".row-phrase").count()).toBe(0);
    }
  });
}, 60_000);

test("closing the other pane keeps a send in flight and delivers it once", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    const project = join(dir, "sending");
    await mkdir(project);
    await createChat(page, project, "Sending chat");
    await createChat(page, project, "Other chat");

    const commands: string[] = [];
    const held = Promise.withResolvers<() => void>();
    let release = false;
    await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        if (typeof message === "string") {
          const frame = JSON.parse(message);
          if (frame.type === "command" && frame.op === "chat.send") commands.push(frame.commandId);
        }
        upstream.send(message);
      });
      upstream.onMessage((message) => {
        if (!release && typeof message === "string") {
          const frame = JSON.parse(message);
          if (frame.type === "command.ack" && commands.includes(frame.commandId)) {
            held.resolve(() => { release = true; socket.send(message); });
            return;
          }
        }
        socket.send(message);
      });
    });
    await page.reload();
    await waitForLive(page);
    await chooseRowAction(page, "Sending chat", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const conversation = split.locator('.room-content[data-chat-pane="1"] .conversation');
    const composer = conversation.getByRole("textbox", { name: "Message", exact: true });
    const message = "Send this message exactly once.";
    await composer.fill(message);
    await conversation.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    const sending = await held.promise;
    await split.getByRole("heading", { name: "Other chat" }).focus();
    await split.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    const single = page.getByRole("textbox", { name: "Message", exact: true });
    expect(await single.inputValue()).toBe("");
    sending();
    const query = await fake.liveQuery(0);
    await beginReply(query, "delivered-reply", "Received once.");
    await visible(page, "Received once.");
    expect(commands).toHaveLength(1);
    expect(await single.inputValue()).toBe("");
    expect(await page.getByText(message, { exact: true }).count()).toBe(1);
  });
}, 60_000);

test("split sizes, focus and drafts survive layout changes and reload", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    const project = join(dir, "review");
    await mkdir(project);
    fake.onProbe = (query) => query.emit({ type: "system", subtype: "init", cwd: query.options.cwd,
      slash_commands: [{ name: "review", description: "Review the current changes" }] });
    await createChat(page, project, "Release notes");
    await createChat(page, project, "Browser checks");
    await chooseRowAction(page, "Release notes", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const right = split.locator('.room-content[data-chat-pane="1"] .conversation');
    const left = split.locator('.room-content[data-chat-pane="0"] .conversation');
    const divider = split.getByRole("separator", { name: "Resize the two chats" });
    const originalWidth = Number(await divider.getAttribute("aria-valuenow"));
    await divider.press("ArrowRight");
    expect(Number(await divider.getAttribute("aria-valuenow"))).toBe(originalWidth + 8);

    const message = (pane: Locator) => pane.getByRole("textbox", { name: "Message", exact: true });
    const leftDraft = "Check the focus order with Tab and Shift+Tab.";
    const rightDraft = "Summarize the changes for the next release.";
    await message(left).fill(leftDraft);
    await right.locator(".model-mode-trigger:enabled").waitFor();
    await message(right).pressSequentially("/rev");
    await right.getByRole("listbox", { name: "Claude commands" }).waitFor();
    expect(await left.getByRole("listbox", { name: "Claude commands" }).count()).toBe(0);
    await message(right).press("Escape");
    await message(right).fill(rightDraft);

    await split.getByRole("button", { name: "Expand Release notes" }).click();
    await left.waitFor({ state: "hidden" });
    expect(await divider.count()).toBe(0);
    expect(await message(right).inputValue()).toBe(rightDraft);
    await split.getByRole("button", { name: "Restore split" }).click();
    await left.waitFor();
    expect(await message(left).inputValue()).toBe(leftDraft);

    await page.reload();
    await right.waitFor();
    expect(await message(right).inputValue()).toBe(rightDraft);
    expect(await message(left).inputValue()).toBe(leftDraft);
    expect(await split.locator('.room-header[data-chat-pane="1"]').getAttribute("data-chat-focus")).toBe("");
    expect(Number(await divider.getAttribute("aria-valuenow"))).toBe(originalWidth + 8);

    await page.setViewportSize({ width: 1024, height: 850 });
    await left.waitFor({ state: "hidden" });
    expect(await message(right).inputValue()).toBe(rightDraft);
    await captureThemes(page, 1024);
    await split.getByRole("button", { name: "Back to Browser checks", exact: true }).click();
    await right.waitFor({ state: "hidden" });
    expect(await message(left).inputValue()).toBe(leftDraft);
    await page.setViewportSize({ width: 390, height: 800 });
    await split.waitFor({ state: "hidden" });
    const standalone = page.getByRole("region", { name: "Chat", exact: true });
    await standalone.getByRole("heading", { name: "Browser checks", exact: true }).waitFor();
    expect(await message(standalone).inputValue()).toBe(leftDraft);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await captureThemes(page, 390);
    await standalone.getByRole("link", { name: "Back to Release notes", exact: true }).click();
    await standalone.getByRole("heading", { name: "Release notes", exact: true }).waitFor();
    expect(await message(standalone).inputValue()).toBe(rightDraft);
    await message(standalone).fill("");
    expect(await page.evaluate((draft) => Object.values(sessionStorage).includes(draft), rightDraft)).toBe(false);

    await page.setViewportSize({ width: 1440, height: 900 });
    await split.getByRole("heading", { name: "Browser checks", exact: true }).waitFor();
    await split.getByRole("heading", { name: "Browser checks", exact: true }).focus();
    await split.getByRole("button", { name: "Close this side" }).click();
    await split.waitFor({ state: "hidden" });
    await chooseRowAction(page, "Browser checks", "Open beside");
    const kept = split.locator('.room-content[data-chat-pane="0"] .conversation');
    expect(await message(kept).inputValue()).toBe(leftDraft);
    await kept.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await message(kept).press("Enter");
    expect(await page.evaluate((draft) => Object.values(sessionStorage).includes(draft), leftDraft)).toBe(false);
    const query = await fake.liveQuery(0);
    await beginReply(query, "draft-sent", "Checks received.");
    await visible(page, "Checks received.");
  });
}, 90_000);

test("a Needs you row opens its request in the pane the user was not using", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    const project = join(dir, "requests");
    await mkdir(project);
    await createChat(page, project, "Pending request");
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Ask for a review choice.");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    await beginReply(query, "asking", "I need one choice before continuing.");
    const question = "Which review should run first?";
    const answer = query.ask([{ question, header: "Review", multiSelect: false,
      options: [{ label: "Keyboard", description: "Review navigation" }, { label: "Layout", description: "Review sizing" }] }]);
    await page.getByRole("heading", { name: question, exact: true }).waitFor();

    await createChat(page, project, "Previous second pane");
    await createChat(page, project, "Current pane");
    await chooseRowAction(page, "Previous second pane", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const left = split.locator('.room-content[data-chat-pane="0"] .conversation');
    const right = split.locator('.room-content[data-chat-pane="1"] .conversation');
    await left.getByRole("textbox", { name: "Message" }).fill("Keep this draft in the current pane.");
    await page.locator('[data-chat-row][data-group="needs"]').and(page.getByRole("link", { name: "Pending request" })).click();
    await right.getByRole("heading", { name: question, exact: true }).waitFor();
    expect(await left.getByRole("textbox", { name: "Message" }).inputValue()).toBe("Keep this draft in the current pane.");
    await right.getByRole("button", { name: /Keyboard/ }).click();
    await right.getByRole("button", { name: "Send answers", exact: true }).click();
    expect(await answer).toMatchObject({ behavior: "allow", updatedInput: { answers: { [question]: "Keyboard" } } });
  });
}, 60_000);

test("the helpers tray fits in a short split beside dictation and a question", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    await createChat(page, dir, "Other plot");
    await createChat(page, dir, "Garden checks");
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Check the garden.");
    await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
    await page.getByRole("textbox", { name: "Message", exact: true }).press("Enter");
    const query = await fake.liveQuery(0);
    await beginReply(query, "garden", "The checks are underway.");
    for (let index = 0; index < 6; index++) query.emit({
      type: "system", subtype: "task_started", task_id: `garden-${index}`, task_type: "local_agent",
      description: `Check garden bed ${index + 1}`, is_backgrounded: true,
    });
    const split = await openBeside(page, "Other plot");
    const room = split.locator(".conversation").filter({ has: page.getByRole("button", { name: "6 helpers running", exact: true }) });
    const trayHead = room.getByRole("button", { name: "6 helpers running", exact: true });
    const tray = room.getByRole("list", { name: "Running helpers and commands" });
    await trayHead.press("Enter");
    await tray.getByRole("button", { name: "Check garden bed 6", exact: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 510 });
    const checkFit = async (hasQuestion: boolean) => {
      const fit = await room.evaluate((node, questionPresent) => {
        const rect = (selector: string) => node.querySelector(selector)!.getBoundingClientRect();
        const area = node.closest(".room-content")!.getBoundingClientRect();
        const tray = rect(".helper-tray");
        const composer = rect(".conversation-composer");
        const contained = (box: DOMRect) => box.left >= area.left - 1 && box.right <= area.right + 1 &&
          box.top >= area.top - 1 && box.bottom <= Math.min(area.bottom, innerHeight) + 1;
        const question = questionPresent ? rect(".question-deck") : undefined;
        const list = node.querySelector(".helper-tray-list")!;
        return { tray: contained(tray), composer: contained(composer),
          noOverlap: tray.bottom <= composer.top + 1 && (!question || contained(question) && question.bottom <= tray.top + 1),
          noHorizontalScroll: node.scrollWidth <= node.clientWidth + 1 && list.scrollWidth <= list.clientWidth + 1 };
      }, hasQuestion);
      expect(fit).toEqual({ tray: true, composer: true, noOverlap: true, noHorizontalScroll: true });
    };

    await page.evaluate(() => {
      class Recognition {
        static available = async () => "available";
        processLocally = false;
        onend?: () => void;
        start() {}
        stop() { this.onend?.(); }
        abort() {}
      }
      Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: Recognition });
    });
    await room.getByRole("button", { name: "Dictate", exact: true }).click();
    const stopDictation = room.getByRole("button", { name: "Stop dictation", exact: true });
    await stopDictation.waitFor();
    await checkFit(false);
    await stopDictation.click();
    await stopDictation.waitFor({ state: "detached" });

    void query.ask([{ question: "Which bed should be checked first?", header: "Garden", multiSelect: false,
      options: [{ label: "North bed", description: "Start with the north bed" }, { label: "South bed", description: "Start with the south bed" }] }]);
    await room.getByRole("heading", { name: "Which bed should be checked first?", exact: true }).waitFor();
    await checkFit(true);
  });
}, 60_000);

test("a blocked split and draft store leaves the current view usable", async () => {
  await withSplitBrowser(async (page, _, dir) => {
    const project = join(dir, "blocked");
    await mkdir(project);
    await createChat(page, project, "Side room");
    await createChat(page, project, "Main room");
    await page.addInitScript(() => {
      const check = (key: string) => {
        if (key === "lanehouse.chats.split" || key.startsWith("lanehouse.chats.draft.")) throw new DOMException("Blocked", "SecurityError");
      };
      const { getItem, setItem, removeItem } = Storage.prototype;
      Storage.prototype.getItem = function (key) { check(key); return getItem.call(this, key); };
      Storage.prototype.setItem = function (key, value) { check(key); setItem.call(this, key, value); };
      Storage.prototype.removeItem = function (key) { check(key); removeItem.call(this, key); };
    });
    await page.reload();
    await chooseRowAction(page, "Side room", "Open beside");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const editor = split.locator('.room-content[data-chat-pane="0"] .conversation').getByRole("textbox", { name: "Message" });
    await editor.fill("Use a draft in this visit.");
    expect(await editor.inputValue()).toBe("Use a draft in this visit.");
    await editor.fill("");
    expect(await editor.inputValue()).toBe("");
    await page.reload();
    await page.getByRole("heading", { name: "Main room", exact: true }).waitFor();
    expect(await split.count()).toBe(0);
  });
}, 60_000);

async function measureTyping(page: Page, composer: Locator, text: string, busy: () => void) {
  await composer.fill("");
  const recorder = await page.evaluateHandle(() => {
    const samples: number[] = [];
    const record = (event: Event) => {
      if (!(event.target instanceof HTMLTextAreaElement)) return;
      const input = performance.now();
      requestAnimationFrame(() => requestAnimationFrame(() => samples.push(performance.now() - input)));
    };
    document.addEventListener("input", record, true);
    return { samples, stop: () => document.removeEventListener("input", record, true) };
  });
  const activity = setInterval(busy, 50);
  try {
    await composer.pressSequentially(text, { delay: 12 });
    await page.waitForFunction(({ samples, count }) => samples.samples.length === count, { samples: recorder, count: text.length });
    expect(await composer.inputValue()).toBe(text);
    return await recorder.evaluate(({ samples }) => samples);
  } finally {
    clearInterval(activity);
    await recorder.evaluate(({ stop }) => stop());
    await recorder.dispose();
  }
}

if (process.env.LANEHOUSE_SPLIT_TIMING === "1") {
  test("compares typing with one and two busy chats on screen", async () => {
    await withSplitBrowser(async (page, fake, dir) => {
      const project = join(dir, "timing");
      await mkdir(project);
      const composer = page.locator('textarea[id="conversation-message"]');
      async function startBusy(title: string, index: number) {
        await createChat(page, project, title);
        await composer.fill("Start working on the review.");
        await page.locator(".composer-button[data-mode=send]:enabled:not([aria-disabled])").waitFor();
        await composer.press("Enter");
        const query = await fake.liveQuery(index);
        await beginReply(query, `warmup-${index}`, `Working on ${title.toLowerCase()}.`);
        await visible(page, `Working on ${title.toLowerCase()}.`);
        return query;
      }
      const background = await startBusy("Second review", 0);
      const foreground = await startBusy("First review", 1);
      const text = "Review the layout and document how keyboard focus changes between conversations.";
      const split = page.getByRole("group", { name: "Two chats side by side" });
      const readings: Record<"single" | "split", number[]> = { single: [], split: [] };
      let update = 0;
      for (const mode of ["single", "split", "split", "single", "single", "split"] as const) {
        if (mode === "split" && !await split.count()) {
          await chooseRowAction(page, "Second review", "Open beside");
          const second = split.locator('.room-content[data-chat-pane="1"] .conversation');
          await second.waitFor();
          await second.locator(".conversation-empty").waitFor({ state: "hidden" });
        } else if (mode === "single" && await split.count()) {
          await split.getByRole("heading", { name: "Second review", exact: true }).focus();
          await split.getByRole("button", { name: "Close this side" }).click();
          await split.waitFor({ state: "hidden" });
        }
        readings[mode].push(...await measureTyping(page, composer, text, () => {
          update++;
          foreground.final(`first-${update}`, { type: "text", text: `Checking keyboard order, step ${update}.` });
          background.final(`second-${update}`, { type: "text", text: `Checking the layout, step ${update}.` });
        }));
      }
      for (const mode of ["single", "split"] as const) {
        const samples = readings[mode].sort((a, b) => a - b);
        const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1]!.toFixed(1);
        console.log(`${mode}: ${samples.length} keystrokes, median ${percentile(0.5)} ms, p95 ${percentile(0.95)} ms`);
      }
      console.log(`${update} updates per chat, one update every 50 ms while typing`);
    });
  }, 90_000);
}

test("long helper names stay on one line and belong to their own chat after reload", async () => {
  await withSplitBrowser(async (page, fake, dir) => {
    await createChat(page, dir, "Receipt work");
    const textbox = page.getByRole("textbox", { name: "Message", exact: true });
    await textbox.fill("Start the checks");
    await textbox.press("Enter");
    const query = await fake.liveQuery(0);
    await beginReply(query, "first", "Checks started.");
    for (let i = 0; i < 8; i++) query.emit({ type: "system", subtype: "task_started",
      task_id: String(i), run_id: "run-1", task_type: "local_agent", is_backgrounded: true,
      description: `<Check ${i}> ${"a long description ".repeat(9)}` });
    query.result();
    const announcement = page.getByRole("status").filter({ hasText: "8 helpers running" });
    await announcement.waitFor({ timeout: 2_000 });
    expect(await announcement.innerText()).toBe("8 helpers running");
    const activity = page.locator(".helper-tray");
    await page.setViewportSize({ width: 390, height: 780 });
    const fits = await activity.evaluate((row) => {
      const names = row.querySelector(".helper-names")!;
      return row.getBoundingClientRect().right <= innerWidth &&
        getComputedStyle(names).whiteSpace === "nowrap" && names.scrollWidth > names.clientWidth &&
        names.textContent?.startsWith("<Check 7>");
    });
    expect(fits).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await createChat(page, dir, "Other conversation");
    await openBeside(page, "Receipt work");
    const split = page.getByRole("group", { name: "Two chats side by side" });
    const trayHead = split.locator('[data-chat-pane="1"]').getByRole("button", { name: "8 helpers running", exact: true });
    await trayHead.waitFor();
    expect(await split.locator('[data-chat-pane="0"]').getByRole("button", { name: "8 helpers running", exact: true }).count()).toBe(0);
    await trayHead.press("Enter");
    expect(await trayHead.getAttribute("aria-expanded")).toBe("true");
    await page.reload();
    await waitForLive(page);
    await trayHead.waitFor();
    expect(await trayHead.getAttribute("aria-expanded")).toBe("false");
  });
}, 25_000);
