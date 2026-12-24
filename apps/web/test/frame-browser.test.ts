import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatView } from "@lanehouse/contracts";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { command, WireClient } from "../../server/test/wire-client.ts";
import { openNewChatDialog, openSettings, pairingLink, sidebar, visible, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let webRoot: string;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-frame-web-"));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 90_000);

afterAll(async () => { if (webRoot) await rm(webRoot, { recursive: true, force: true }); });

type FrameServer = Awaited<ReturnType<typeof startServer>>;

async function withFrame(run: (page: Page, root: string, pair: string, fake: FakeClaude, app: FrameServer) => Promise<void>, width = 1280) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-frame-")));
  const ports = await reserveTestPorts();
  const fake = new FakeClaude();
  let app: FrameServer | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const root = join(stateDir, "garden");
    await mkdir(root);
    app = await startServer({ stateDir, webRoot, holder: new FakeHolder(), commands: { claude: fake }, ...ports.range });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required.");
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 390, reducedMotion: "reduce" });
    page.setDefaultTimeout(4_000);
    await run(page, root, await pairingLink(stateDir), fake, app);
  } finally {
    await browser?.close();
    await app?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function startChat(page: Page, root: string, title: string) {
  await page.getByRole("link", { name: "Lanehouse", exact: true }).click();
  const dialog = await openNewChatDialog(page);
  await dialog.getByLabel("Folder", { exact: true }).fill(root);
  await dialog.getByLabel("Name", { exact: true }).fill(title);
  await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.locator(".room-header").getByRole("heading", { name: title, exact: true }).waitFor();
  await visible(page, "Write a message to start the conversation.");
  return page.url();
}

const details = (page: Page) => page.getByRole("complementary", { name: "Chat details", exact: true });
const detailsButton = (page: Page) => page.getByRole("button", { name: "Chat details", exact: true });

function watchConnection(page: Page) {
  let gate = Promise.withResolvers<void>();
  let disconnect: (() => void) | undefined;
  return {
    install: () => page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      const ready = gate.promise;
      disconnect = () => socket.close();
      upstream.onMessage(async (message) => {
        await ready;
        const frame = typeof message === "string" ? JSON.parse(message) as ChatView | { type: string } : undefined;
        if (frame?.type === "chat.view" && "sessionId" in frame) {
          socket.send(JSON.stringify({ ...frame,
            context: { used: 30_000, limit: 80_000, window: 100_000, compactAt: 80_000 },
            settings: { model: "frame-model", effort: "medium", mode: "bypass" },
            selectedModel: { id: "frame-model", label: "Model 5.6 1M", effortLevels: ["medium"] },
          }));
        } else socket.send(message);
      });
    }),
    release: () => gate.resolve(),
    drop: () => {
      gate = Promise.withResolvers<void>();
      if (!disconnect) throw new Error("No socket to disconnect");
      disconnect();
    },
  };
}

async function checkNotice(page: Page, state: "connecting" | "reconnecting", label: string) {
  const notice = page.locator(`[data-connection="${state}"]`);
  expect((await notice.innerText()).trim()).toBe(label);
  const box = (await notice.boundingBox())!;
  expect(box.height).toBeGreaterThan(0);
  expect(await notice.evaluate((element) => ({
    pointer: getComputedStyle(element).pointerEvents, tabIndex: element.tabIndex, children: element.childElementCount,
  }))).toEqual({ pointer: "none", tabIndex: -1, children: 0 });
  const protectedControls = [
    ".room-header :is(button, a):visible", ".brand :is(button, a):visible", ".tower-header button:visible",
    ".approval-card button:visible", ".question-deck :is(button, input):visible", ".conversation-composer:visible",
  ];
  const overlaps = await page.locator(protectedControls.join(", ")).evaluateAll(
    (controls, box) => controls.filter((control) => {
      const { x, y, width, height } = control.getBoundingClientRect();
      if (control.closest("[inert], [aria-hidden=true]")) return false;
      return x < box.x + box.width && x + width > box.x &&
        y < box.y + box.height && y + height > box.y;
    }).map((control) => control.getAttribute("aria-label") ?? control.textContent), box);
  expect(overlaps).toEqual([]);
  return box;
}

test.each([1280, 390])("connection transitions leave controls clear and the frame in place at %i px", async (width) => {
  await withFrame(async (page, root, pair) => {
    const connection = watchConnection(page);
    await connection.install();
    await page.goto(pair);
    const position = () => page.locator(".chats-view").boundingBox();
    await visible(page, "Connecting");
    const beforeWelcome = await position();
    await checkNotice(page, "connecting", "Connecting");
    connection.release();
    await page.locator('[data-connection="connecting"]').waitFor({ state: "hidden" });
    expect(await position()).toEqual(beforeWelcome);

    if (width === 390) await page.setViewportSize({ width: 1280, height: 844 });
    await startChat(page, root, "Frame notes");
    if (width === 390) {
      await page.setViewportSize({ width, height: 844 });
      await page.getByRole("button", { name: "Sessions", exact: true }).click();
      await page.locator(".chats-tower").waitFor();
    }
    const beforeReconnect = await position();
    connection.drop();
    await visible(page, "Reconnecting");
    await checkNotice(page, "reconnecting", "Reconnecting");
    expect(await position()).toEqual(beforeReconnect);
    if (width === 1280) {
      const dialog = await openSettings(page);
      const layer = await dialog.evaluate((element) => Number(getComputedStyle(element).zIndex));
      const noticeLayer = await page.locator(".transient-connection").evaluate((element) => Number(getComputedStyle(element).zIndex));
      expect(layer).toBeGreaterThan(noticeLayer);
      await dialog.getByRole("button", { name: "Close Settings" }).click();
    }
    connection.release();
    await page.locator('[data-connection="reconnecting"]').waitFor({ state: "hidden" });
    expect(await position()).toEqual(beforeReconnect);
  }, width);
}, 45_000);

test("a tap through the phone Projects notice opens Home", async () => {
  await withFrame(async (page, _root, pair) => {
    const connection = watchConnection(page);
    await connection.install();
    connection.release();
    await page.goto(pair);
    await waitForLive(page);
    await page.getByRole("link", { name: "Projects", exact: true }).tap();
    const home = sidebar(page).getByRole("link", { name: "Home", exact: true });
    await home.waitFor();
    const before = await page.locator(".chats-view").boundingBox();
    connection.drop();
    await visible(page, "Reconnecting");
    const notice = await checkNotice(page, "reconnecting", "Reconnecting");
    const link = (await home.boundingBox())!;
    const x = notice.x + notice.width / 2;
    const y = notice.y + notice.height / 2;
    expect(x).toBeGreaterThan(link.x);
    expect(x).toBeLessThan(link.x + link.width);
    expect(y).toBeGreaterThan(link.y);
    expect(y).toBeLessThan(link.y + link.height);
    await page.touchscreen.tap(x, y);
    await page.locator("[data-home]").waitFor();
    expect(await page.locator(".chats-view").boundingBox()).toEqual(before);
    connection.release();
    await waitForLive(page);
  }, 390);
}, 30_000);

test("Settings is one window and returns focus to its gear", async () => {
  await withFrame(async (page, root, pair) => {
    await page.goto(pair);
    await startChat(page, root, "Frame notes");
    const gear = page.getByRole("button", { name: "Settings", exact: true });
    await gear.click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("radio", { name: "Light", exact: true }).check();
    await dialog.getByRole("radio", { name: "Teal", exact: true }).check();
    await dialog.getByRole("button", { name: "Sign out", exact: true }).waitFor();
    await visible(page, "Live");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await gear.and(page.locator(":focus")).waitFor();
    expect(await page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("light");
    expect(await page.locator(".chats-view").getAttribute("data-chats-palette")).toBe("teal");
    await page.getByRole("button", { name: "Collapse projects" }).click();
    await gear.click();
    await dialog.waitFor();
  });
}, 35_000);

test("Chat details remembers docked choices and resets the narrow overlay", async () => {
  await withFrame(async (page, root, pair) => {
    const connection = watchConnection(page);
    await connection.install();
    connection.release();
    await page.goto(pair);
    const first = await startChat(page, root, "First notes");
    const second = await startChat(page, root, "Second notes");
    const card = details(page);
    const toggle = detailsButton(page);
    await card.getByText("compacts at 80k", { exact: false }).waitFor();
    await card.getByText("garden", { exact: true }).waitFor();
    expect((await card.boundingBox())?.width).toBe(280);
    await toggle.click();
    await card.waitFor({ state: "hidden" });
    await page.goto(first);
    await toggle.waitFor();
    expect(await toggle.getAttribute("aria-pressed")).toBe("false");
    await toggle.click();
    await card.waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    await card.waitFor({ state: "hidden" });
    await toggle.click();
    await card.waitFor();
    await toggle.click();
    await card.waitFor({ state: "hidden" });
    await toggle.click();
    await card.waitFor();
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "hidden" });
    await toggle.and(page.locator(":focus")).waitFor();
    await toggle.click();
    await page.locator(".room-header h2").click();
    await card.waitFor({ state: "hidden" });
    await toggle.click();
    await page.evaluate((url) => { location.hash = new URL(url).hash; }, second);
    await page.getByRole("heading", { name: "Second notes" }).waitFor();
    await card.waitFor({ state: "hidden" });
    await toggle.click();
    await page.reload();
    await toggle.waitFor();
    expect(await toggle.getAttribute("aria-pressed")).toBe("false");
    await page.setViewportSize({ width: 1280, height: 844 });
    await card.waitFor();
    await page.getByRole("button", { name: "Open terminal", exact: true }).click();
    await page.locator(".room-terminal").waitFor();
    await card.waitFor({ state: "hidden" });
    const box = page.locator(".conversation-composer");
    const before = (await box.boundingBox())!.width;
    await toggle.click();
    await card.waitFor();
    expect((await box.boundingBox())!.width).toBe(before);
  });
}, 45_000);

async function captureFrame(page: Page, width: number) {
  const shots = process.env.LANEHOUSE_FRAME_SHOTS;
  if (!shots) return;
  await mkdir(shots, { recursive: true, mode: 0o700 });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `frame-${width}-${colorScheme}.png`), animations: "disabled" });
  }
}

async function startTranscript(query: FakeQuery) {
  query.initializationResult = async () => ({
    commands: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    models: [{ value: "default", displayName: "Default", description: "" }],
  });
  query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, claude_code_version: "2.1.358", slash_commands: [] });
  query.echo((await query.nextPrompt())!);
}

async function seedLead(app: FrameServer, root: string, fake: FakeClaude) {
  await Bun.$`git -C ${root} init -q -b main`.quiet();
  await Bun.$`git -C ${root} -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m Initial`.quiet();
  const owner = new WireClient(app, true, 4000);
  let peer: WireClient | undefined;
  const lanes: FakeQuery[] = [];
  try {
    const { serverLaunchId } = await owner.open();
    await owner.snapshot();
    const opened = await owner.command({ ...command("session.open", {
      projectRoot: root, title: "Seed plan", profile: "conversation", workspace: { kind: "new_worktree" },
    }), serverLaunchId });
    expect(opened).toMatchObject({ status: "applied" });
    peer = await WireClient.page(app);
    await peer.open();
    const project = (await peer.snapshot()).rows.find((row) => row.entity === "project" && row.value.root === root);
    if (project?.entity !== "project" || !opened.result?.sessionId) throw new Error("Lead fixture is missing its project or session");
    const leadSessionId = opened.result.sessionId;
    expect((await peer.command(command("project.set_lead", { projectId: project.value.id, sessionId: leadSessionId, expectedSessionId: null }))).status)
      .toBe("applied");
    for (const [name, reply] of [
      ["Check the frost forecast", "Night temperatures stay above freezing next week."],
      ["Review the planting beds", "The sheltered bed is ready for the first row."],
    ] as const) {
      const before = fake.queries.length;
      const lane = await peer.command({
        ...command("lane.start", { leadSessionId, name, task: name, role: "research", agent: "claude", worktree: "new" }), serverLaunchId,
      });
      expect(lane).toMatchObject({ status: "applied" });
      const query = await fake.liveQuery(before);
      await startTranscript(query);
      query.final(crypto.randomUUID(), { type: "text", text: reply });
      lanes.push(query);
    }
    return lanes;
  } finally {
    peer?.socket.close();
    owner.socket.close();
  }
}

test("the docked frame stays fixed through a stream and the phone keeps the full model name and controls", async () => {
  await withFrame(async (page, root, pair, fake, app) => {
    const lanes = await seedLead(app, root, fake);
    const connection = watchConnection(page);
    await connection.install();
    connection.release();
    await page.goto(pair);
    await sidebar(page).getByRole("link", { name: "Seed plan", exact: true }).click();
    await details(page).waitFor();
    expect(await details(page).locator("[data-chat-branch]").textContent()).toMatch(/^lanehouse\//);
    await sidebar(page).getByRole("link", { name: "Check the frost forecast", exact: true }).waitFor();
    await sidebar(page).getByRole("link", { name: "Review the planting beds", exact: true }).waitFor();
    const header = await page.locator(".room-header").boundingBox();
    const brand = await page.locator(".list .brand").boundingBox();
    expect([header?.height, brand?.height, header?.y]).toEqual([52, 52, brand?.y]);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const box = page.locator(".conversation-composer");
    const width = (await box.boundingBox())!.width;
    expect(width).toBeGreaterThanOrEqual(640);
    expect(await box.evaluate((element) => getComputedStyle(element).borderTopLeftRadius)).toBe("16px");
    expect(await details(page).evaluate((element) => getComputedStyle(element).borderTopLeftRadius)).toBe("16px");
    expect(await composer.getAttribute("placeholder")).toContain("/");
    const bar = page.locator(".room-header");
    await bar.getByRole("button", { name: "Lanes", exact: true }).waitFor();
    await bar.getByRole("button", { name: "Changes", exact: true }).waitFor();
    const previous = fake.queries.length;
    await composer.fill("Can we move the seedlings this week?");
    await composer.press("Enter");
    const query = await fake.liveQuery(previous);
    await startTranscript(query);
    query.partial({ type: "message_start", message: { id: "garden-reply" } });
    query.partial({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    const reply = "Wait until the evenings warm up. The sheltered bed can go first, with a cover ready for colder nights.";
    query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } });
    await visible(page, reply);
    expect((await box.boundingBox())!.width).toBe(width);
    await box.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await composer.blur();
    await captureFrame(page, 1280);

    await page.setViewportSize({ width: 390, height: 844 });
    await details(page).waitFor({ state: "hidden" });
    await bar.getByRole("button", { name: "Lanes", exact: true }).waitFor();
    await bar.getByRole("button", { name: "Changes", exact: true }).waitFor();
    const model = box.locator(".model-mode-trigger .model-name");
    expect(await model.innerText()).toBe("Model 5.6 1M");
    expect(await model.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const size = await page.locator(".room-header :is(a, button):visible, .composer-controls :is(button, summary):visible")
      .evaluateAll((controls) => controls.map((control) => {
        const { width, height } = control.getBoundingClientRect();
        return Math.min(width, height);
      }));
    expect(size.length).toBeGreaterThan(0);
    expect(Math.min(...size)).toBeGreaterThanOrEqual(40);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await captureFrame(page, 390);
    for (const lane of lanes) lane.result();
    query.final("garden-reply", { type: "text", text: reply });
    query.result();
    await box.getByRole("button", { name: "Send, nothing written yet", exact: true }).waitFor();
  });
}, 40_000);
