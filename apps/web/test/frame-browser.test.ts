import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatView, ClientMessage } from "@lanehouse/contracts";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude, type FakeQuery } from "../../server/test/fake-claude.ts";
import { FakeHolder } from "../../server/test/fake-holder.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { command, WireClient } from "../../server/test/wire-client.ts";
import { chooseRowAction, openNewChatDialog, openSettings, pairingLink, sidebar, visible, waitForLive } from "./browser-fixture.ts";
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

function watchConnection(page: Page, model = "Model 5.6 1M") {
  let gate = Promise.withResolvers<void>();
  let disconnect: (() => void) | undefined;
  let refuseTerminal = false;
  return {
    install: () => page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
      const upstream = socket.connectToServer();
      socket.onMessage((message) => {
        const frame = typeof message === "string" ? JSON.parse(message) as ClientMessage : undefined;
        if (refuseTerminal && frame?.type === "command" && frame.op === "terminal.open") {
          refuseTerminal = false;
          const { commandId, requestId } = frame;
          socket.send(JSON.stringify({ type: "command.ack", commandId, requestId, status: "rejected", code: "UNAVAILABLE" }));
        } else upstream.send(message);
      });
      const ready = gate.promise;
      disconnect = () => socket.close();
      upstream.onMessage(async (message) => {
        await ready;
        const frame = typeof message === "string" ? JSON.parse(message) as ChatView | { type: string } : undefined;
        if (frame?.type === "chat.view" && "sessionId" in frame) {
          socket.send(JSON.stringify({ ...frame,
            context: { used: 30_000, limit: 80_000, window: 100_000, compactAt: 80_000 },
            settings: { model: "frame-model", effort: "medium", mode: "bypass" },
            selectedModel: { id: "frame-model", label: model, effortLevels: ["medium"] },
          }));
        } else socket.send(message);
      });
    }),
    release: () => gate.resolve(),
    refuseNextTerminal: () => { refuseTerminal = true; },
    drop: () => {
      gate = Promise.withResolvers<void>();
      if (!disconnect) throw new Error("No socket to disconnect");
      disconnect();
    },
  };
}

const barControls = ".room-header :is(button, a):visible";
const composerControls = ".conversation-composer:visible";

async function checkNotice(page: Page, state: "connecting" | "reconnecting", label: string, protectedControls: string[]) {
  const notice = page.locator(`[data-connection="${state}"]`);
  expect((await notice.innerText()).trim()).toBe(label);
  const box = (await notice.boundingBox())!;
  expect(box.height).toBeGreaterThan(0);
  expect(await notice.evaluate((element) => ({
    pointer: getComputedStyle(element).pointerEvents, tabIndex: element.tabIndex, children: element.childElementCount,
  }))).toEqual({ pointer: "none", tabIndex: -1, children: 0 });
  for (const selector of protectedControls) expect(await page.locator(selector).count(), selector).toBeGreaterThan(0);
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
    await page.locator('[data-connection="connecting"]').waitFor();
    const beforeWelcome = await position();
    await checkNotice(page, "connecting", "Connecting",
      [width === 390 ? "[data-home] .phone-back:visible" : ".brand :is(button, a):visible"]);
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
    await page.locator('[data-connection="reconnecting"]').waitFor();
    await checkNotice(page, "reconnecting", "Reconnecting", width === 390
      ? [barControls, ".tower-header button:visible"] : [barControls, ".brand :is(button, a):visible", composerControls]);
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
    await page.locator('[data-connection="reconnecting"]').waitFor();
    const notice = await checkNotice(page, "reconnecting", "Reconnecting", [".brand :is(button, a):visible"]);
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

test("Settings eases in and out, and another screen fades in while a chat that stays does not", async () => {
  await withFrame(async (page, root, pair) => {
    await page.addInitScript(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      document.addEventListener("animationend", ({ target, animationName }) => {
        if ((target as Element).matches(".settings-dialog")) seen.push(animationName);
      }, true);
      const animate = Element.prototype.animate;
      Element.prototype.animate = function (...args) {
        if (this.matches(".main")) seen.push(this.querySelector("[data-home]") ? "home" : this.querySelector(".room-empty") ? "empty" : "screen");
        return animate.apply(this, args);
      };
    });
    const seen = () => page.evaluate(() => (window as unknown as { seen: string[] }).seen.splice(0));
    await page.goto(pair);
    await startChat(page, root, "First notes");
    await startChat(page, root, "Second notes");
    await seen();
    const dialog = await openSettings(page);
    const durations = () => page.locator(".settings-dialog, .settings-backdrop").evaluateAll((parts) => parts.map((part) => getComputedStyle(part).animationDuration));
    expect(await durations()).toEqual(["0.14s", "0.14s"]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    expect(await durations()).toEqual(["0.22s", "0.22s"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => (window as unknown as { seen: string[] }).seen.includes("chats-pop"));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.locator(".settings-backdrop").waitFor({ state: "detached" });
    const played = await seen();
    expect([played[0], played.at(-1)]).toEqual(["chats-pop", "chats-fade-out"]);
    // Opened again while it still fades out, it has the focus.
    await page.evaluate(() => {
      const slow = new CSSStyleSheet();
      slow.replaceSync('.settings-dialog[data-state="closed"], .settings-backdrop[data-state="closed"] { animation-duration: 5s !important; }');
      document.adoptedStyleSheets.push(slow);
    });
    await openSettings(page);
    await page.keyboard.press("Escape");
    await page.locator('.settings-dialog[data-state="closed"]').waitFor();
    await page.locator(".settings-gear:focus").press("Enter");
    await page.locator('.settings-dialog[data-state="open"]').waitFor();
    await page.waitForFunction(() => document.querySelector(".settings-dialog")?.contains(document.activeElement));
    await page.locator('.settings-dialog[data-state="open"]').getByRole("button", { name: "Close Settings" }).click();
    await page.reload();
    await sidebar(page).getByRole("link", { name: "First notes", exact: true }).waitFor();
    // A page that loads replays nothing.
    expect(await seen()).toEqual([]);
    const heading = (name: string) => page.locator(".main").getByRole("heading", { name, exact: true });
    await sidebar(page).getByRole("link", { name: "First notes", exact: true }).click();
    await heading("First notes").waitFor();
    expect(await seen()).toEqual(["screen"]);
    await sidebar(page).getByRole("link", { name: "Home", exact: true }).click();
    await page.locator("[data-home] h1").waitFor();
    expect(await seen()).toEqual(["home"]);
    await page.goBack();
    await heading("First notes").waitFor();
    expect(await seen()).toEqual(["screen"]);
    // Beside it: the first chat stays, so nothing fades, and the focus may move between the two.
    await chooseRowAction(page, "Second notes", "Open beside");
    await heading("Second notes").waitFor();
    await page.locator(".main").getByRole("textbox", { name: /Message/u }).first().click();
    await page.locator(".main").getByRole("textbox", { name: /Message/u }).last().click();
    expect(await seen()).toEqual([]);
    // One of the two closes: the other stays, so nothing fades. Then the last one: Home fades in, not the note in between.
    await chooseRowAction(page, "Second notes", "Close…");
    await page.waitForFunction(() => document.querySelectorAll(".chat-item").length === 1);
    expect(await seen()).toEqual([]);
    await chooseRowAction(page, "First notes", "Close…");
    await page.locator(".chat-item").waitFor({ state: "detached" });
    await page.locator("[data-home]").waitFor();
    expect(await seen()).toEqual(["home"]);
  });
}, 35_000);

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
    await dialog.getByText("Live", { exact: true }).waitFor();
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

test("wide split Details always overlays and preserves both conversation widths", async () => {
  await withFrame(async (page, root, pair) => {
    await page.goto(pair);
    await startChat(page, root, "First split chat");
    await startChat(page, root, "Second split chat");
    await chooseRowAction(page, "First split chat", "Open beside");
    const panes = page.getByRole("group", { name: "Two chats side by side" });
    await panes.waitFor();
    await details(page).waitFor({ state: "hidden", timeout: 1_000 });
    const widths = () => panes.locator(".conversation-composer").evaluateAll((boxes) => boxes.map((box) => box.getBoundingClientRect().width));
    const before = await widths();
    expect(before).toHaveLength(2);
    for (const pane of await panes.locator(".room-header").all()) {
      await pane.getByRole("button", { name: "Chat details", exact: true }).click();
      await details(page).waitFor();
      expect(await widths()).toEqual(before);
    }
    await page.keyboard.press("Escape");
    await details(page).waitFor({ state: "hidden" });
    expect(await widths()).toEqual(before);
  }, 2500);
}, 45_000);

test("the dialog, chat menu and Peek take Escape ahead of narrow Details", async () => {
  await withFrame(async (page, root, pair) => {
    await page.goto(pair);
    await startChat(page, root, "Peek target");
    await startChat(page, root, "Current chat");
    await page.setViewportSize({ width: 390, height: 844 });
    const toggle = detailsButton(page);
    await toggle.click();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search commands" }).fill("Peek target");
    await page.getByRole("option", { name: /Peek target/ }).press("Space");
    const peek = page.getByRole("complementary", { name: "Peek", exact: true });
    await peek.getByRole("button", { name: "Close Peek", exact: true }).and(page.locator(":focus")).waitFor();
    await page.keyboard.press("Escape");
    expect(await peek.isVisible()).toBe(false);
    await details(page).waitFor({ state: "hidden" });

    await page.setViewportSize({ width: 1024, height: 844 });
    await toggle.click();
    const trigger = page.locator(".room-header").getByRole("button", { name: "Actions for Current chat" });
    await trigger.press("Enter");
    const menu = page.getByRole("menu");
    await menu.waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await trigger.and(page.locator(":focus")).waitFor();

    await toggle.click();
    const gear = page.getByRole("button", { name: "Settings", exact: true });
    await gear.press("Enter");
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    await settings.waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await gear.and(page.locator(":focus")).waitFor();
  });
}, 45_000);

test("Escape from the palette returns to the Settings gear in the collapsed rail", async () => {
  await withFrame(async (page, root, pair) => {
    await page.goto(pair);
    await startChat(page, root, "Frame notes");
    await page.getByRole("button", { name: "Collapse projects" }).click();
    const gear = page.getByRole("button", { name: "Settings", exact: true });
    await gear.press("Enter");
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("combobox", { name: "Search commands" });
    await search.waitFor();
    await page.keyboard.press("Escape");
    await search.waitFor({ state: "hidden" });
    await gear.and(page.locator(":focus")).waitFor();
  });
}, 30_000);

test.each(["approval", "question"] as const)("reconnect clears the pending %s buttons and the phone bar", async (kind) => {
  await withFrame(async (page, root, pair, fake) => {
    const connection = watchConnection(page);
    await connection.install();
    connection.release();
    await page.goto(pair);
    await startChat(page, root, "Pending request");
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Ask before continuing");
    await composer.press("Enter");
    const query = await fake.liveQuery(0);
    await startTranscript(query);
    const toolUseID = "tool_" + crypto.randomUUID();
    const input = { command: "printf sample" };
    if (kind === "approval") query.final("msg_" + toolUseID, { type: "tool_use", id: toolUseID, name: "Bash", input });
    const pending = kind === "approval" ? query.options.canUseTool!("Bash", input, {
      signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID(),
    }) : query.ask([{
      header: "Fruit", question: "Which fruit?", multiSelect: false,
      options: [{ label: "Pear", description: "Firm" }, { label: "Plum", description: "Soft" }],
    }]);
    void pending.catch(() => {});
    const card = kind === "approval" ? ".approval-card" : ".question-deck";
    await page.locator(card).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    connection.drop();
    await page.locator('[data-connection="reconnecting"]').waitFor();
    await checkNotice(page, "reconnecting", "Reconnecting", [barControls, composerControls, card + " button:visible"]);
    connection.release();
    await waitForLive(page);
  });
}, 45_000);

async function captureFrame(page: Page, width: number, suffix = "") {
  const shots = process.env.LANEHOUSE_FRAME_SHOTS;
  if (!shots) return;
  await mkdir(shots, { recursive: true, mode: 0o700 });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(shots, `frame-${width}${suffix}-${colorScheme}.png`), animations: "disabled" });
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


test("the phone chat bar and a long model label fit with a lead or lane shell", async () => {
  await withFrame(async (page, root, pair, fake, app) => {
    const lanes = await seedLead(app, root, fake);
    try {
      const connection = watchConnection(page, "Orchard reasoning model with extended context");
      await connection.install();
      connection.release();
      await page.goto(pair);
      await sidebar(page).getByRole("link", { name: "Seed plan", exact: true }).click();
      const bar = page.locator(".room-header");
      connection.refuseNextTerminal();
      await bar.getByRole("button", { name: "Open terminal", exact: true }).click();
      await page.locator(".main .action-error").getByRole("alert").waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await bar.getByRole("button", { name: "Changes", exact: true }).waitFor();
      connection.drop();
      const notice = page.locator('[data-connection="reconnecting"]');
      await notice.waitFor();
      const noticeBox = await checkNotice(page, "reconnecting", "Reconnecting", [barControls, composerControls]);
      const barBox = (await bar.boundingBox())!;
      expect(noticeBox.y).toBe(barBox.y + barBox.height + 4);
      connection.release();
      await waitForLive(page);
      await page.setViewportSize({ width: 1280, height: 844 });

      async function checkShell(title: string) {
        await sidebar(page).getByRole("link", { name: title, exact: true }).click();
        await bar.getByRole("button", { name: "Open terminal", exact: true }).click();
        await page.locator(".room-terminal").waitFor();
        for (const width of [390, 360]) {
          await page.setViewportSize({ width, height: 844 });
          expect(await bar.getByRole("button", { name: "Expand terminal", exact: true }).count()).toBe(0);
          expect(await bar.locator(".room-name").evaluate((element) => element.getBoundingClientRect().width),
            `${title} at ${width} px`).toBeGreaterThanOrEqual(40);
          expect(await bar.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
          if (width === 390) {
            const trigger = page.locator(".model-mode-trigger");
            const name = (await trigger.locator(".trigger-name").boundingBox())!;
            const options = (await trigger.locator(".trigger-options").boundingBox())!;
            expect(options.y).toBeGreaterThanOrEqual(name.y + name.height - 1);
            const separator = (await trigger.locator(".model-separator").boundingBox())!;
            const clip = (await trigger.locator(".trigger-line").boundingBox())!;
            expect(separator.x).toBeGreaterThanOrEqual(clip.x + clip.width - 1);
            await captureFrame(page, width, title === "Seed plan" ? "-lead-shell" : "-lane-shell");
          }
        }
        await page.setViewportSize({ width: 1280, height: 844 });
      }

      await checkShell("Seed plan");
      await checkShell("Check the frost forecast");
    } finally {
      for (const lane of lanes) lane.result();
    }
  });
}, 60_000);
