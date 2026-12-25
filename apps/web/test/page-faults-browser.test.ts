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
import { openNewChatDialog, pairingLink, sidebar, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

type World = { page: Page; fake: FakeClaude; folder: string; address: string };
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
  const folder = join(dir, "workspace");
  fake.plansDirectory = join(dir, "plans");
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let page: Page | undefined;
  try {
    await mkdir(folder);
    await mkdir(fake.plansDirectory);
    server = await startServer({ stateDir: dir, webRoot, holder: new FakeHolder(), ...ports.range, commands: {
      claude: fake, codexChat: {
        command: process.execPath, args: ["--no-env-file", fileURLToPath(new URL("../../server/test/fake-app-server.ts", import.meta.url))],
        unavailable: () => undefined, env: () => ({ FAKE_STATE: join(dir, "codex-state.json") }),
      },
    } });
    page = await browser!.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5_000);
    await run({ page, fake, folder, address: await pairingLink(dir) });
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

function requestApproval(query: FakeQuery, name: string, input: Record<string, unknown>) {
  const toolUseID = "tool_" + crypto.randomUUID();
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

test.each(["question", "approval", "plan"] as const)("#68 keeps controls visible with a waiting %s", async (kind) => {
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
    await messageBox(page).fill("First draft line\nSecond draft line\nThird draft line\nFourth draft line\nFifth draft line");
    let card: Locator;
    let action: Locator;
    if (kind === "plan") {
      card = await proposePlan(world, query, longPlan);
      action = card.getByRole("button", { name: "Keep planning", exact: true });
    } else if (kind === "approval") {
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
    for (const viewport of viewportSizes) {
      await page.setViewportSize(viewport);
      await assertOnScreen(page.locator(".conversation-composer"));
      await assertOnScreen(stopChat(page));
      await assertOnScreen(shell(page).locator(".terminal-strip"));
      const composer = (await page.locator(".conversation-composer").boundingBox())!;
      const terminal = (await shell(page).boundingBox())!;
      if (viewport.width === 390) expect(composer.y + composer.height).toBeLessThanOrEqual(terminal.y + 1);
      else expect(composer.x + composer.width).toBeLessThanOrEqual(terminal.x + 1);
      const stopTerminal = shell(page).getByRole("button", { name: "Stop terminal", exact: true });
      await assertOnScreen(stopTerminal);
      await stopTerminal.click({ trial: true });
      await stopChat(page).click({ trial: true });
      if (kind === "plan" && viewport.width === 390) {
        expect((await card.boundingBox())!.height).toBeGreaterThanOrEqual(120);
        const scroll = (target: Locator) => target.evaluate((element) => element.scrollHeight > element.clientHeight);
        expect(await scroll(card.locator(".approval-body")) || await scroll(card)).toBe(true);
        expect(await scroll(page.locator(".queue-list")) || await scroll(page.locator(".queue-strip"))).toBe(true);
      }
      await page.getByRole("button", { name: "Remove queued message 3", exact: true }).click({ trial: true });
      await action.click({ trial: true });
      await card.focus();
      for (let i = 0; i < 20 && !(await action.evaluate((element) => document.activeElement === element)); i++) {
        await page.keyboard.press("Tab");
      }
      expect(await action.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      await screenshots(page, `68-${kind}`);
    }
  });
}, 60_000);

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
  });
}, 35_000);
