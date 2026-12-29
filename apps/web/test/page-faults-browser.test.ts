import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatView, ClientMessage, ServerMessage } from "@lanehouse/contracts";
import type { Locator, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openNewChatDialog, openSettings, pairingLink, sidebar, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

type World = { page: Page; fake: FakeClaude; folder: string; address: string; restart(): Promise<void> };
let webRoot: string;
let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-page-build-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 90_000);

afterAll(async () => {
  await browser?.close();
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

async function withPage(run: (world: World) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-page-")));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  const stateDir = join(dir, "state");
  const folder = join(dir, "workspace");
  fake.plansDirectory = join(dir, "plans");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let page: Page | undefined;
  const boot = () => startServer({ stateDir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
    claude: fake, codexChat: {
      command: process.execPath, args: ["--no-env-file", fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
      unavailable: () => undefined, env: () => ({ FAKE_STATE: join(dir, "codex-state.json") }),
    },
  } });
  try {
    await mkdir(folder);
    await mkdir(fake.plansDirectory);
    server = await boot();
    page = await browser!.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5_000);
    await run({ page, fake, folder, address: await pairingLink(stateDir), async restart() {
      await server?.stop();
      server = await boot();
    } });
  } finally {
    await page?.context().close();
    await server?.stop();
    ports.release();
    await rm(dir, { recursive: true, force: true });
  }
}

async function enterApp({ page, address }: World) {
  await page.goto(address);
  await waitForLive(page);
}

async function createChat({ page, folder }: World, name: string, codex = false) {
  const dialog = await openNewChatDialog(page);
  await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  if (codex) await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
  await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.locator(".room-header").getByRole("heading", { name, exact: true }).waitFor();
  await visible(page, "Write a message to start the conversation.");
}

const messageBox = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const stopChat = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const shell = (page: Page) => page.locator(".room-terminal");
const viewportSizes = [{ width: 390, height: 844 }, { width: 1280, height: 800 }];

async function startTurn({ page, fake }: World) {
  const index = fake.queries.length;
  await messageBox(page).fill("Review the work.");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const query = await fake.liveQuery(index);
  query.init();
  query.echo((await query.nextPrompt())!);
  await stopChat(page).waitFor();
  return query;
}

function requestApproval(query: FakeQuery, name: string, input: Record<string, unknown>, toolUseID = "tool_" + crypto.randomUUID()) {
  query.final("msg_" + toolUseID, { type: "tool_use", id: toolUseID, name, input });
  return query.options.canUseTool!(name, input, { signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID() });
}

async function proposePlan(world: World, query: FakeQuery, body: string) {
  const path = join(world.fake.plansDirectory!, "review.md");
  await Bun.write(path, body);
  const id = "tool_" + crypto.randomUUID();
  query.final("msg_" + id, { type: "tool_use", id, name: "Write", input: { file_path: path, content: "Plan" } });
  query.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
  await world.page.locator(`[data-entry-id="tool:${id}"]`).waitFor();
  void requestApproval(query, "ExitPlanMode", {});
  const card = world.page.locator(".approval-card");
  await card.getByRole("heading", { name: "Proposed plan" }).waitFor();
  await card.locator(".conversation-markdown").waitFor();
  return card;
}

const planProse = "The review should check how the whole paragraph stays readable when the work is shown next to an open terminal.";
const longPlan = "# Review plan\n\n" + Array.from({ length: 38 }, (_, i) => `${i + 1}. ${planProse}\n`).join("");

async function screenshots(page: Page, name: string) {
  const folder = process.env.LANEHOUSE_PAGE_FAULT_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(folder, `${name}-${page.viewportSize()!.width}-${colorScheme}.png`), animations: "disabled" });
  }
}

async function assertOnScreen(locator: Locator) {
  const rect = (await locator.boundingBox())!;
  const viewport = locator.page().viewportSize()!;
  expect(rect).toBeDefined();
  expect(rect.y, await locator.getAttribute("class") ?? undefined).toBeGreaterThanOrEqual(0);
  expect(rect.y + rect.height, await locator.getAttribute("class") ?? undefined).toBeLessThanOrEqual(viewport.height + 1);
}

async function assertReadablePlan(card: Locator) {
  const plan = await card.locator(".approval-body").evaluate((body) => {
    body.scrollTop = 0;
    const viewport = body.getBoundingClientRect();
    const card = body.closest(".approval-card")!.getBoundingClientRect();
    const text = document.createRange();
    const nodes = document.createTreeWalker(body.querySelector(".conversation-markdown")!, NodeFilter.SHOW_TEXT);
    const visibleLines = new Set<number>();
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      if (!node.textContent?.trim()) continue;
      text.selectNodeContents(node);
      for (const line of text.getClientRects()) {
        if (line.top >= Math.max(viewport.top, card.top) && line.bottom <= Math.min(viewport.bottom, card.bottom)) {
          visibleLines.add(Math.round(line.top));
        }
      }
    }
    return { lines: visibleLines.size, bodyHeight: viewport.height, cardHeight: card.height };
  });
  expect(plan.lines, JSON.stringify(plan)).toBeGreaterThanOrEqual(3);
}

test.each([
  "question", "approval", "plan", "question with limit", "approval with limit", "plan with limit",
] as const)("#68 keeps controls visible with a waiting %s", async (kind) => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Waiting room");
    await page.getByRole("button", { name: "Open terminal", exact: true }).click();
    await shell(page).waitFor();
    const query = await startTurn(world);
    for (let index = 1; index <= 3; index++) {
      await messageBox(page).fill(`Queued note ${index} ${planProse}`);
      await messageBox(page).press("Enter");
      await page.locator(".queue-text").filter({ hasText: `Queued note ${index}` }).waitFor();
    }
    const plan = kind === "plan" || kind === "plan with limit";
    const hasLimit = kind.endsWith(" with limit");
    const lines = plan ? 18 : 5;
    await messageBox(page).fill(Array.from({ length: lines }, (_, i) => `Draft line ${i + 1}`).join("\n"));
    let card: Locator;
    let action: Locator;
    if (plan) {
      card = await proposePlan(world, query, longPlan);
      action = card.getByRole("button", { name: "Keep planning", exact: true });
    } else if (kind === "approval" || kind === "approval with limit") {
      void requestApproval(query, "Bash", { command: "printf '%s\\n' review\n".repeat(60) });
      card = page.locator(".approval-card");
      action = card.getByRole("button", { name: "Deny", exact: true });
    } else {
      void query.ask([{ header: "Review", question: "Choose a review step", multiSelect: false,
        options: Array.from({ length: 4 }, (_, i) => ({ label: `Choice ${i + 1}`, description: planProse })) }]);
      card = page.locator(".question-deck");
      action = card.getByRole("button", { name: "Skip", exact: true });
    }
    await card.waitFor();
    const limit = page.locator(".chat-usage-limit");
    if (hasLimit) {
      query.emit({ type: "rate_limit_event", rate_limit_info: {
        status: "rejected", rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 25 * 3600,
      } });
      await limit.waitFor();
    }
    for (const viewport of viewportSizes) {
      await page.setViewportSize(viewport);
      await assertOnScreen(page.locator(".conversation-composer"));
      await assertOnScreen(stopChat(page));
      await assertOnScreen(shell(page).locator(".terminal-strip"));
      const composer = (await page.locator(".conversation-composer").boundingBox())!;
      const terminal = (await shell(page).boundingBox())!;
      if (viewport.width === 390) {
        expect(composer.y + composer.height).toBeLessThanOrEqual(terminal.y + 1);
        const stop = (await stopChat(page).boundingBox())!;
        expect(Math.min(stop.width, stop.height)).toBeGreaterThanOrEqual(40);
      }
      else expect(composer.x + composer.width).toBeLessThanOrEqual(terminal.x + 1);
      const stopTerminal = shell(page).getByRole("button", { name: "Stop terminal", exact: true });
      await assertOnScreen(stopTerminal);
      await stopTerminal.click({ trial: true });
      await stopChat(page).click({ trial: true });
      if (plan && viewport.width === 390) {
        expect((await card.boundingBox())!.height).toBeGreaterThanOrEqual(120);
        await assertReadablePlan(card);
        const scroll = (target: Locator) => target.evaluate((element) => element.scrollHeight > element.clientHeight);
        expect(await scroll(card.locator(".approval-body")) || await scroll(card)).toBe(true);
        expect(await scroll(page.locator(".queue-list")) || await scroll(page.locator(".queue-strip"))).toBe(true);
      }
      if (hasLimit) {
        await assertOnScreen(limit);
        expect((await limit.boundingBox())!.y).toBeLessThan(composer.y);
      }
      await page.getByRole("button", { name: "Remove queued message 3", exact: true }).click({ trial: true });
      await action.click({ trial: true });
      await card.focus();
      for (let i = 0; i < 20 && !(await action.evaluate((element) => document.activeElement === element)); i++) {
        await page.keyboard.press("Tab");
      }
      expect(await action.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      if (plan) {
        await card.locator(".approval-body").evaluate((body) => { body.scrollTop = 0; });
        await page.locator(".queue-strip").evaluate((queue) => { queue.scrollTop = 0; });
      }
      if (!hasLimit || viewport.width === 390) {
        await screenshots(page, `68-${kind.replace(" with limit", "-limit")}`);
      }
    }
    if (kind === "plan") {
      await page.setViewportSize({ width: 390, height: 508 });
      expect(await page.locator(".queue-item").count()).toBe(3);
      expect((await messageBox(page).inputValue()).split("\n")).toHaveLength(18);
      await assertOnScreen(page.locator(".composer-button"));
    }
  });
}, 60_000);

test("recheck B3 a phone plan without a queue shows three complete lines", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Plan without queue");
    await page.getByRole("button", { name: "Open terminal", exact: true }).click();
    await shell(page).waitFor();
    const query = await startTurn(world);
    await messageBox(page).fill(Array.from({ length: 18 }, (_, i) => `Draft line ${i + 1}`).join("\n"));
    const card = await proposePlan(world, query, longPlan);
    await page.setViewportSize(viewportSizes[0]!);
    expect(await page.locator(".queue-strip").count()).toBe(0);
    await assertReadablePlan(card);
    await assertOnScreen(page.locator(".composer-button"));
    await assertOnScreen(stopChat(page));
    await page.getByRole("button", { name: "Stop terminal", exact: true }).click({ trial: true });
  });
}, 25_000);

test("#69 plan paragraphs and lists wrap beside individually scrollable code and tables", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Review room");
    await page.getByRole("button", { name: "Open terminal", exact: true }).click();
    await shell(page).waitFor();
    const query = await startTurn(world);
    const body = `# Review plan\n\n${planProse}\n\n- ${planProse}\n\n\x60\x60\x60txt\n${"wideCode".repeat(75)}\n\x60\x60\x60\n\n| Key | Value |\n| --- | --- |\n| Result | ${"wideCell".repeat(75)} |\n`;
    const card = await proposePlan(world, query, body);
    for (const viewport of viewportSizes) {
      await page.setViewportSize(viewport);
      const size = await card.locator(".approval-body").evaluate((element) => ({
        inner: element.clientWidth, content: element.scrollWidth,
      }));
      expect(size.content).toBeLessThanOrEqual(size.inner + 1);
      for (const selector of ["p", "li"]) {
        expect(await card.locator(`.conversation-markdown ${selector}`).first().evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const width = element.closest(".approval-body")!.getBoundingClientRect();
          const lines = [...range.getClientRects()];
          return lines.length > 1 && lines.every((line) => line.right <= width.right + 1);
        })).toBe(true);
      }
      for (const selector of ["pre", "table"]) {
        expect(await card.locator(selector).evaluate((element) => {
          element.scrollLeft = 50;
          const moved = element.scrollLeft > 0;
          element.scrollLeft = 0;
          return moved;
        })).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      await screenshots(page, "69-plan");
    }
  });
}, 45_000);

async function watchWire(page: Page, hooks: {
  receive?: (frame: ServerMessage, deliver: (frame: unknown) => void) => void;
  send?: (frame: ClientMessage, deliver: (frame: unknown) => void) => boolean | void;
} = {}) {
  let connections = 0;
  await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
    connections++;
    const upstream = socket.connectToServer();
    const deliver = (frame: unknown) => socket.send(JSON.stringify(frame));
    upstream.onMessage((message) => {
      if (typeof message === "string" && hooks.receive) hooks.receive(JSON.parse(message), deliver);
      else socket.send(message);
    });
    socket.onMessage((message) => {
      if (typeof message !== "string" || !hooks.send?.(JSON.parse(message), deliver)) upstream.send(message);
    });
  });
  return () => connections;
}

const refusal = "This chat cannot be shown right now. The agent may still be working. Other chats are unaffected.";
const invalidText = "Raw data that must stay off screen";
const badView = (view: ChatView) => ({ ...view, entries: [{ text: invalidText.repeat(800) }] });

test("review F3 a refused view hides retry and usage notices while the turn finishes", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let refuse = false;
    const connections = await watchWire(page, { receive(frame, deliver) {
      deliver(frame.type === "chat.view" && refuse ? badView(frame) : frame);
    } });
    await enterApp(world);
    await createChat(world, "Stale waiting notices");
    const query = await startTurn(world);
    query.emit({ type: "system", subtype: "api_retry", error: "overloaded", attempt: 1, max_retries: 3, retry_delay_ms: 60_000 });
    query.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour" } });
    const retry = page.locator(".chat-retry-line");
    const limit = page.locator(".chat-usage-limit");
    await retry.waitFor();
    await limit.waitFor();
    refuse = true;
    query.final("before-completion", { type: "text", text: "The reply resumed." });
    await visible(page, refusal);
    const whileRunning = [await retry.count(), await limit.count()];
    await stopChat(page).click({ trial: true });
    query.result();
    await stopChat(page).waitFor({ state: "hidden" });
    await visible(page, "Review the work.");
    expect([whileRunning, [await retry.count(), await limit.count()]]).toEqual([[0, 0], [0, 0]]);
    expect(connections()).toBe(1);
  });
}, 25_000);

test("recheck B1 an accepted Stopping view clears when completion views are refused", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let acceptedStopping = false;
    const stoppingFrame = Promise.withResolvers<void>();
    const connections = await watchWire(page, { receive(frame, deliver) {
      if (frame.type === "chat.view") {
        if (acceptedStopping) return deliver(badView(frame));
        if (frame.interrupt === "stopping") {
          acceptedStopping = true;
          stoppingFrame.resolve();
        }
      }
      deliver(frame);
    } });
    await enterApp(world);
    await createChat(world, "Finishing Stop");
    const query = await startTurn(world);
    const interrupt = Promise.withResolvers<undefined>();
    query.interruptResponse = interrupt.promise;
    await stopChat(page).click();
    await stoppingFrame.promise;
    const stopping = page.locator(".composer-actions").getByText("Stopping…", { exact: true });
    await stopping.waitFor();
    interrupt.resolve(undefined);
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
    await visible(page, refusal);
    await stopping.waitFor({ state: "hidden" });
    expect(await stopChat(page).count()).toBe(0);
    expect(connections()).toBe(1);
  });
}, 25_000);

test("review A1 a turn that ends during refusal clears Stop and Enter sends once", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let refuse = false;
    const submitted: string[] = [];
    let commandId: string | undefined;
    const accepted = Promise.withResolvers<string>();
    const connections = await watchWire(page, {
      receive(frame, deliver) {
        if (frame.type === "command.ack" && frame.commandId === commandId) accepted.resolve(frame.status);
        deliver(frame.type === "chat.view" && refuse ? badView(frame) : frame);
      },
      send(frame) {
        if (!refuse || frame.type !== "command" || (frame.op !== "chat.send" && frame.op !== "chat.queue")) return;
        submitted.push(frame.op);
        commandId = frame.commandId;
      },
    });
    await enterApp(world);
    await createChat(world, "Stale turn");
    const query = await startTurn(world);
    refuse = true;
    query.final("before-completion", { type: "text", text: "One update while working." });
    await visible(page, refusal);
    await stopChat(page).click({ trial: true });
    query.result();
    await stopChat(page).waitFor({ state: "hidden" });
    await messageBox(page).fill("Next task.");
    await messageBox(page).press("Enter");
    expect(await accepted.promise).toBe("accepted");
    const next = (await query.nextPrompt())!;
    expect(next.message.content).toBe("Next task.");
    expect(submitted).toEqual(["chat.send"]);
    expect(connections()).toBe(1);
  });
}, 25_000);

test.each(["approval", "question"] as const)("review A2 a refused first view explains the waiting %s", async (kind) => {
  await withPage(async (world) => {
    const { page } = world;
    let watched: string | undefined;
    let refuse: string | undefined;
    const connections = await watchWire(page, { receive(frame, deliver) {
      if (frame.type === "chat.view") {
        watched = frame.sessionId;
        if (watched === refuse) return deliver(badView(frame));
      }
      deliver(frame);
    } });
    await enterApp(world);
    await createChat(world, "Other room");
    await createChat(world, "Waiting room");
    const query = await startTurn(world);
    if (kind === "approval") void requestApproval(query, "Bash", { command: "printf review" });
    else void query.ask([{ header: "Review", question: "Choose a step", multiSelect: false,
      options: [{ label: "Read", description: "Read it again." }, { label: "Skip", description: "Continue." }] }]);
    await page.locator(kind === "approval" ? ".approval-card" : ".question-deck").waitFor();
    expect(watched).toBeDefined();
    refuse = watched;
    await sidebar(page).getByRole("link", { name: "Other room", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");
    await sidebar(page).getByRole("link", { name: "Waiting room", exact: true }).click();
    await visible(page, refusal);
    const notice = page.getByRole("status").filter({ hasText: kind === "approval"
      ? "An approval is waiting. You cannot answer it here right now."
      : "A question is waiting. You cannot answer it here right now." });
    await notice.waitFor();
    expect(await stopChat(page).count()).toBe(0);
    expect(await messageBox(page).count()).toBe(0);
    expect(connections()).toBe(1);
    await page.setViewportSize(viewportSizes[0]!);
    await screenshots(page, `review-a2-${kind}`);
  });
}, 25_000);

test("review A3 a refused view reports a NOT_FOUND Stop receipt", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let refuse = false;
    await watchWire(page, {
      receive(frame, deliver) { deliver(frame.type === "chat.view" && refuse ? badView(frame) : frame); },
      send(frame, deliver) {
        if (frame.type !== "command" || frame.op !== "chat.interrupt") return;
        deliver({ type: "command.ack", requestId: frame.requestId, commandId: frame.commandId, status: "rejected", code: "NOT_FOUND" });
        return true;
      },
    });
    await enterApp(world);
    await createChat(world, "Stop refusal");
    const query = await startTurn(world);
    refuse = true;
    query.final("working", { type: "text", text: "Still working." });
    await visible(page, refusal);
    await stopChat(page).click();
    await page.getByText("Could not stop this reply.", { exact: true }).waitFor();
  });
}, 25_000);

test("#66 a refused view keeps the accepted card, Stop, and the connection", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let rejectUpdate: (() => void) | undefined;
    let approvalMode: boolean | undefined;
    let stopped = false;
    const connections = await watchWire(page, {
      receive(frame, deliver) {
        if (frame.type === "chat.view" && frame.status.value === "waiting_approval") {
          rejectUpdate = () => deliver(badView(frame));
        }
        deliver(frame);
      },
      send(frame) {
        if (frame.type !== "command") return;
        if (frame.op === "chat.send") approvalMode = frame.args.approvals;
        if (frame.op === "chat.interrupt") stopped = true;
      },
    });
    await enterApp(world);
    await createChat(world, "Working chat");
    const query = await startTurn(world);
    expect(approvalMode).toBe(true);
    void requestApproval(query, "Bash", { command: "printf review" });
    const deny = page.getByRole("button", { name: "Deny", exact: true });
    await deny.waitFor();
    rejectUpdate!();
    await visible(page, refusal);
    expect(await deny.isVisible()).toBe(true);
    await stopChat(page).click({ trial: true });
    expect(await page.getByText(invalidText, { exact: false }).count()).toBe(0);
    expect(connections()).toBe(1);
    await waitForLive(page);
    await stopChat(page).click();
    await page.getByText(refusal, { exact: true }).waitFor({ state: "hidden" });
    expect(stopped).toBe(true);
    await createChat(world, "Other chat");
    await waitForLive(page);
    expect(connections()).toBe(1);
  });
}, 35_000);

test("#66 a refused first view shows only its guidance and leaves other chats usable", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let target: string | undefined;
    let existing: string | undefined;
    let refuse = false;
    const connections = await watchWire(page, { receive(frame, deliver) {
      if (frame.type === "chat.view") {
        if (!refuse) existing = frame.sessionId;
        else if (frame.sessionId !== existing) {
          target ??= frame.sessionId;
          if (frame.sessionId === target) return deliver(badView(frame));
        }
      }
      deliver(frame);
    } });
    await enterApp(world);
    await createChat(world, "Other chat");
    refuse = true;
    const dialog = await openNewChatDialog(page);
    await dialog.getByLabel("Folder", { exact: true }).fill(world.folder);
    await dialog.getByLabel("Name", { exact: true }).fill("Unreadable chat");
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    await page.locator(".room-header").getByRole("heading", { name: "Unreadable chat" }).waitFor();
    await visible(page, refusal);
    expect(await page.getByText("Loading conversation…", { exact: true }).count()).toBe(0);
    expect(await messageBox(page).count()).toBe(0);
    expect(await page.getByText(invalidText, { exact: false }).count()).toBe(0);
    for (const viewport of viewportSizes) {
      await page.setViewportSize(viewport);
      await screenshots(page, "66-rejected-view");
    }
    await sidebar(page).getByRole("link", { name: "Other chat", exact: true }).click();
    await visible(page, "Write a message to start the conversation.");
    await waitForLive(page);
    expect(connections()).toBe(1);
  });
}, 35_000);

test("#66 Stop works when the first update about a running turn is refused", async () => {
  await withPage(async (world) => {
    const { page, fake } = world;
    let refusedTurn: string | undefined;
    const stopped = Promise.withResolvers<string>();
    const connections = await watchWire(page, {
      receive(frame, deliver) {
        if (frame.type === "chat.view" && frame.turn?.outcome === "running") {
          refusedTurn = frame.turn.id;
          return deliver(badView(frame));
        }
        deliver(frame);
      },
      send(frame) {
        if (frame.type === "command" && frame.op === "chat.interrupt") stopped.resolve(frame.args.turnId);
      },
    });
    await enterApp(world);
    await createChat(world, "Starting chat");
    await messageBox(page).fill("Review the work.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const query = await fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    await visible(page, refusal);
    expect(refusedTurn).toBeDefined();
    await stopChat(page).click();
    expect(await stopped.promise).toBe(refusedTurn!);
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });
    await page.getByText(refusal, { exact: true }).waitFor({ state: "hidden" });
    expect(connections()).toBe(1);
  });
}, 25_000);

test("#66 a rejected older page or Peek shows a local failure on the same connection", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let watched: ChatView | undefined;
    const before = crypto.randomUUID();
    const connections = await watchWire(page, {
      receive(frame, deliver) {
        if (frame.type === "chat.view" && frame.state === "ready" && frame.history) {
          watched = frame;
          return deliver({ ...frame, history: { ...frame.history, before } });
        }
        if (frame.type === "chat.peek.view" && frame.state === "ready") return deliver({
          ...frame, reply: { text: invalidText.repeat(20) },
        });
        deliver(frame);
      },
      send(frame, deliver) {
        if (frame.type !== "chat.history" || frame.before !== before || watched?.watchId !== frame.watchId) return;
        const { agentId, sessionId, watchId, history } = watched;
        deliver({ type: "chat.page", agentId, sessionId, watchId, history, before, entries: invalidText, gap: false });
        return true;
      },
    });
    await enterApp(world);
    await createChat(world, "History room");
    await page.getByRole("button", { name: "Load older messages", exact: true }).click();
    await visible(page, "Some conversation history is unavailable.");
    await sidebar(page).getByRole("button", { name: "Peek at History room", exact: true }).click();
    await visible(page, "Conversation summary unavailable.");
    expect(await page.getByText(invalidText, { exact: false }).count()).toBe(0);
    await waitForLive(page);
    expect(connections()).toBe(1);
  });
}, 35_000);

test("#66 the page accepts oversized Codex item payloads", async () => {
  await withPage(async (world) => {
    const { page } = world;
    let received: ChatView | undefined;
    let approvalMode: boolean | undefined;
    const connections = await watchWire(page, {
      receive(frame, deliver) {
        if (frame.type === "chat.view" && frame.entries.some(({ id }) => id === "tool:oversized-mcp")) received = frame;
        deliver(frame);
      },
      send(frame) { if (frame.type === "command" && frame.op === "chat.send") approvalMode = frame.args.approvals; },
    });
    await enterApp(world);
    await createChat(world, "Large items", true);
    await messageBox(page).fill("Review oversized items.");
    await messageBox(page).press("Enter");
    await page.getByText("Oversized reply", { exact: false }).first().waitFor();
    expect(received?.entries.map(({ id }) => id)).toEqual(expect.arrayContaining(
      ["command", "edit", "mcp", "dynamic", "web"].map((kind) => `tool:oversized-${kind}`),
    ));
    expect(await page.locator(".work-steps .conversation-tool").count()).toBe(5);
    expect(received?.entries.find(({ id }) => id === "tool:oversized-mcp")?.tool?.name).toHaveLength(128);
    expect(approvalMode).toBe(true);
    await waitForLive(page);
    expect(connections()).toBe(1);
    await world.restart();
    await page.reload();
    await waitForLive(page);
    const restored = page.locator('[data-role="user"]').filter({ hasText: "Oversized saved prompt" });
    await restored.waitFor();
    expect(received?.entries.find(({ id }) => id === "oversized-user")?.text).toHaveLength(16000);
  });
}, 35_000);

test("#71 the colour word stays whole and the swatches stay touch-sized at 390 px", async () => {
  await withPage(async (world) => {
    await enterApp(world);
    await world.page.setViewportSize(viewportSizes[0]!);
    await world.page.getByRole("link", { name: "Projects", exact: true }).click();
    const settings = await openSettings(world.page);
    const colour = settings.getByText("Graphite", { exact: true });
    expect(await colour.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    })).toBe(1);
    expect((await settings.getByRole("radio", { name: "Graphite" }).boundingBox())!.width).toBeGreaterThanOrEqual(40);
  });
}, 25_000);

test("#71 Peek preserves table rows and cells", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Table preview");
    const query = await startTurn(world);
    query.final("table-preview", { type: "text", text: "| Fruit | Count |\n| --- | --- |\n| Pear | 2 |\n| Apple | 3 |" });
    query.result();
    await page.getByRole("table").waitFor();
    await sidebar(page).getByRole("button", { name: "Peek at Table preview", exact: true }).click();
    const reply = page.locator(".peek-reply");
    await reply.waitFor();
    expect((await reply.innerText()).trim().split("\n")).toEqual(["Fruit · Count", "Pear · 2", "Apple · 3"]);
  });
}, 25_000);

test("#71 Peek hides the raw start of a link cut at the excerpt boundary", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Link preview");
    const query = await startTurn(world);
    query.final("link-preview", { type: "text", text: `Open [the review](https://example.invalid/Guide_(topic)/${"x".repeat(400)}) for the details.` });
    query.result();
    await page.getByRole("link", { name: "the review", exact: true }).waitFor();
    await sidebar(page).getByRole("button", { name: "Peek at Link preview", exact: true }).click();
    const reply = page.locator(".peek-reply");
    await reply.waitFor();
    expect((await reply.innerText()).trim()).toBe("Open the review…");
  });
}, 25_000);

async function openPalette(page: Page) {
  await page.getByRole("button", { name: "Command palette", exact: true }).click();
  return page.getByRole("combobox", { name: "Search commands", exact: true });
}

test("#71 the palette uses one hue for the project and actions in that project", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Palette chat");
    const search = await openPalette(page);
    await search.fill("workspace");
    const project = page.getByRole("option", { name: "workspace", exact: true });
    const nextChat = page.getByRole("option", { name: /New Claude Code chat.*workspace/u });
    const colour = (option: Locator) => option.locator(".command-dot").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(await colour(nextChat)).toBe(await colour(project));
  });
}, 25_000);

test("#71 the palette keyboard focus frame leaves space before the text", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await page.keyboard.press("Control+k");
    const search = page.getByRole("combobox", { name: "Search commands", exact: true });
    await search.waitFor();
    expect(await search.evaluate((input) => {
      const style = getComputedStyle(input);
      return style.outlineStyle === "none" || parseFloat(style.paddingInlineStart) + parseFloat(style.outlineOffset) >= 4;
    })).toBe(true);
    await search.fill("Home");
    await page.keyboard.press("Tab");
    const option = page.getByRole("option", { name: "Home", exact: true });
    expect(await option.evaluate((row) => {
      const left = row.querySelector(".command-label")!.getBoundingClientRect().left;
      return document.activeElement === row && left - row.getBoundingClientRect().left >= 6;
    })).toBe(true);
    await page.setViewportSize(viewportSizes[0]!);
    expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    const close = (await page.getByRole("button", { name: "Close command palette" }).boundingBox())!;
    expect(Math.min(close.height, close.width)).toBeGreaterThanOrEqual(40);
  });
}, 25_000);

test("#71 the palette and plus menu name the two terminal actions consistently", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    const search = await openPalette(page);
    await search.fill("terminal");
    await page.getByRole("option", { name: "New terminal", exact: true }).waitFor();
    await page.getByRole("option", { name: "New Claude terminal", exact: true }).waitFor();
    await search.fill("shell");
    await page.getByRole("option", { name: "New terminal", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.getByRole("menuitem", { name: "New terminal", exact: true }).waitFor();
    const agent = page.getByRole("menuitem", { name: "New Claude terminal", exact: true });
    await agent.click();
    await page.getByRole("heading", { name: "New Claude terminal", exact: true }).waitFor();
    await page.getByRole("button", { name: "Open Claude terminal", exact: true }).waitFor();
  });
}, 25_000);

test("#71 a rejected folder is described by the alert next to Folder", async () => {
  await withPage(async (world) => {
    await enterApp(world);
    const dialog = await openNewChatDialog(world.page);
    const folder = dialog.getByLabel("Folder", { exact: true });
    await folder.fill(join(world.folder, "missing"));
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    const alert = dialog.getByRole("alert");
    await alert.waitFor();
    expect(await alert.innerText()).toBe("This folder doesn’t exist. Create it and start a chat here?");
    expect(await folder.getAttribute("aria-invalid")).toBe("true");
    expect(await folder.getAttribute("aria-describedby")).toBe(await alert.getAttribute("id"));
    expect(await folder.evaluate((input) => input.parentElement!.contains(document.getElementById(input.getAttribute("aria-describedby")!)))).toBe(true);
  });
}, 25_000);

test("#71 a denied command announces one step outcome", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Step outcomes", true);
    await messageBox(page).fill("approve this");
    await messageBox(page).press("Enter");
    await page.getByRole("button", { name: "Deny", exact: true }).click();
    await visible(page, "Not allowed");
    const deniedRow = page.locator(".conversation-tool[data-outcome=denied]");
    await deniedRow.waitFor({ state: "attached" });
    expect(await deniedRow.textContent()).toContain("Denied");
    expect(await deniedRow.textContent()).not.toContain("Failed");
  });
}, 25_000);

test("#71 a stopped plan announces one step outcome", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Stopped plan");
    const query = await startTurn(world);
    const plan = await proposePlan(world, query, "# Plan\n\nReview the changes.");
    await stopChat(page).click();
    await plan.waitFor({ state: "hidden" });
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    const stoppedRow = page.locator(".conversation-tool").filter({ hasText: "You stopped this step." });
    await stoppedRow.waitFor({ state: "attached" });
    expect(await stoppedRow.textContent()).not.toMatch(/Cancelled|Failed/u);
  });
}, 30_000);

test.each(["Edit", "Write"] as const)("review A5 a denied %s has one outcome", async (tool) => {
  await withPage(async (world) => {
    const { page, folder } = world;
    await enterApp(world);
    await createChat(world, "File approval");
    const query = await startTurn(world);
    const path = join(folder, "draft.txt");
    await Bun.write(path, "old");
    const toolUseID = "tool_" + crypto.randomUUID();
    const result = requestApproval(query, tool, { file_path: path,
      ...(tool === "Edit" ? { old_string: "old", new_string: "new" } : { content: "new" }) }, toolUseID);
    await page.getByRole("button", { name: "Deny", exact: true }).click();
    expect(await result).toMatchObject({ behavior: "deny" });
    query.emit({ type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: toolUseID, is_error: true, content: "The user declined this tool call." },
    ] } });
    query.result();
    await stopChat(page).waitFor({ state: "hidden" });
    const row = page.locator(".conversation-tool").filter({ has: page.locator('[data-approval-state="denied"]') });
    expect(await row.locator(".tool-status").allTextContents()).toEqual(["Denied"]);
  });
}, 25_000);

test("#71 Codex edit labels shorten only paths inside the workspace", async () => {
  await withPage(async (world) => {
    const { page } = world;
    await enterApp(world);
    await createChat(world, "Edit labels", true);
    await messageBox(page).fill("Show edit paths.");
    await messageBox(page).press("Enter");
    await visible(page, "Edit paths shown.");
    await page.locator(".conversation-work > summary").click();
    await visible(page, "Edit src/inside.ts");
    await visible(page, `Edit ${world.folder}-next/outside.ts`);
  });
}, 25_000);
