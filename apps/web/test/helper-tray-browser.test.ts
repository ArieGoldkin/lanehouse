import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page, WebSocketRoute } from "playwright-core";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import type { FakeQuery } from "../../server/test/fake-claude.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let web: string;
beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-tray-web-"));
  await buildWeb(false, web);
}, 240_000);
afterAll(() => rm(web, { recursive: true, force: true }));

const head = (page: Page) => page.locator(".helper-head");
const list = (page: Page) => page.getByRole("list", { name: "Running helpers and commands" });
const panel = (page: Page) => page.getByRole("complementary", { name: "Helper details" });
const row = (page: Page, name: string) => list(page).getByRole("button", { name, exact: true });
const task = (id: number) => ({ task_id: `helper-${id}`, run_id: `run-${id}`, task_type: "local_agent",
  description: `Helper ${id}`, is_backgrounded: true });
function start(query: FakeQuery, ...ids: number[]) {
  for (const id of ids) query.emit({ type: "system", subtype: "task_started", ...task(id) });
}
function finish(query: FakeQuery, id: number) {
  query.emit({ type: "system", subtype: "task_notification", ...task(id), status: "completed" });
}
async function showHistory(page: Page) {
  await page.locator(".room-header").getByRole("button", { name: "Actions for Garden checks" }).press("Enter");
  await page.getByRole("menuitem", { name: "Helpers and commands", exact: true }).press("Enter");
}
async function withTray(
  run: (page: Page, world: LaneWorld, query: FakeQuery) => Promise<void>,
  prepare?: (page: Page) => Promise<void>,
) {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Garden checks");
    const query = await world.say(chat, "Check the garden", "The checks are ready.", true);
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5500);
    await prepare?.(page);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Garden checks", exact: true }).click();
    await run(page, world, query);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}

test("the open tray grows again after a row ends and more helpers start", () => withTray(async (page, _world, query) => {
  start(query, 1, 2);
  await head(page).click();
  await row(page, "Helper 2").waitFor();
  finish(query, 1);
  await row(page, "Helper 1").waitFor({ state: "detached" });
  start(query, 3, 4, 5, 6, 7);
  await row(page, "Helper 7").waitFor();
  expect(await list(page).evaluate((node) => node.clientHeight)).toBe(200);
}), 30_000);

test("closing details returns focus to a tray row supplied by the panel's read", () => withTray(async (page, _world, query) => {
  start(query, 1, 2);
  await head(page).waitFor();
  await showHistory(page);
  await panel(page).getByRole("heading", { level: 3 }).waitFor();
  await head(page).press("Enter");
  const selected = row(page, "Helper 1");
  await selected.press("Enter");
  await panel(page).getByRole("heading", { name: "Helper 1", exact: true }).waitFor();
  await panel(page).getByRole("button", { name: "Close helper details" }).click();
  expect(await selected.evaluate((node) => node === document.activeElement)).toBe(true);
  expect(await list(page).getByRole("button").count()).toBe(2);
}), 30_000);

async function queueAndPlan(page: Page, query: FakeQuery) {
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await editor.fill("Plant a new bed");
  await editor.press("Enter");
  query.echo((await query.nextPrompt())!);
  query.final("first-bed", { type: "text", text: "I am laying out the first bed." });
  for (const draft of ["Queue the seeds", "Queue the soil"]) {
    await editor.fill(draft);
    await page.getByRole("button", { name: "Queue message", exact: true }).click();
    await page.locator(".queue-item").getByText(draft).waitFor();
  }
  const toolUseID = "toolu_garden_plan";
  const input = { plan: "# Planting plan\n\n" + "Prepare one bed at a time.\n\n".repeat(30) };
  query.final("garden-plan", { type: "tool_use", id: toolUseID, name: "ExitPlanMode", input });
  void query.options.canUseTool!("ExitPlanMode", input, {
    toolUseID, requestId: crypto.randomUUID(), signal: new AbortController().signal,
  });
  await page.locator(".approval-card[data-plan]").getByText("Planting plan", { exact: true }).waitFor();
}

test("a tray with no room for one row opens the details panel and stays closed", () => withTray(async (page, _world, query) => {
  start(query, 1, 2, 3, 4, 5, 6, 7);
  await queueAndPlan(page, query);
  for (const viewport of [{ width: 1280, height: 420 }, { width: 390, height: 450 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width === 390) await page.getByRole("button", { name: "Sessions", exact: true }).waitFor();
    await head(page).press("Enter");
    await panel(page).waitFor({ timeout: 2500 });
    expect(await head(page).getAttribute("aria-expanded")).toBe("false");
    expect(await list(page).count()).toBe(0);
    await panel(page).getByRole("button", { name: "Close helper details" }).click();
  }
}), 35_000);

test("the whole composer button fits a short window beside a queue and a plan", () => withTray(async (page, _world, query) => {
  start(query, 1, 2, 3, 4, 5, 6, 7);
  await queueAndPlan(page, query);
  for (const viewport of [{ width: 1280, height: 480 }, { width: 390, height: 500 }]) {
    await page.setViewportSize(viewport);
    if (viewport.width === 390) await page.getByRole("button", { name: "Sessions", exact: true }).waitFor();
    await page.locator(".conversation-composer").getByText("Message sent.", { exact: true }).waitFor({ state: "hidden" });
    const button = page.locator(".conversation-composer .composer-button");
    await button.waitFor();
    const geometry = await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return { fits: box.top >= 0 && box.bottom <= innerHeight,
        reachable: node.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2)) };
    });
    expect(geometry).toEqual({ fits: true, reachable: true });
    if (viewport.width === 390) expect((await head(page).boundingBox())!.height).toBeGreaterThanOrEqual(40);
  }
}), 35_000);

test("the tray polls for rows without reading an individual helper transcript", () => withTray(async (page, world, query) => {
  const transcriptIds: string[] = [];
  Object.assign(world.fake.history, { subagentMessages: async (_session: string, id: string) => {
    transcriptIds.push(id);
    return [];
  } });
  start(query, 1, 2);
  await head(page).click();
  await row(page, "Helper 1").waitFor();
  expect(transcriptIds).toEqual([]);
  await row(page, "Helper 1").press("Enter");
  await panel(page).getByRole("heading", { name: "Helper 1", exact: true }).waitFor();
  expect(transcriptIds).toEqual(["helper-1"]);
}), 30_000);

test("a helper's remaining background command keeps its name in the tray preview", () => withTray(async (page, _world, query) => {
  start(query, 1);
  query.emit({ type: "system", subtype: "task_started", ...task(2), task_type: "local_bash",
    parent_task_id: task(1).task_id, description: "Watch the garden" });
  await page.getByRole("button", { name: "1 helper and 1 command running", exact: true }).waitFor();
  finish(query, 1);
  const trayHead = page.getByRole("button", { name: "1 command running", exact: true });
  await trayHead.waitFor();
  expect(await trayHead.innerText()).toContain("Watch the garden");
  expect(await trayHead.innerText()).not.toContain("and 1 more");
  await trayHead.press("Enter");
  const note = "and 1 more, started by helpers";
  await list(page).getByText(note, { exact: true }).waitFor();
  expect(await list(page).getByRole("listitem").allTextContents()).toEqual([note]);
}), 30_000);

test("the tray and panel explain counted commands that have no row", () => withTray(async (page, _world, query) => {
  start(query, 1, 2);
  const command = (id: number, name: string, parent?: number) => ({
    ...task(id), task_type: "local_bash", description: name, parent_task_id: parent && task(parent).task_id,
  });
  for (const item of [command(3, "Check the soil", 1), command(4, "Check the seeds", 2), command(5, "Watch the garden")]) {
    query.emit({ type: "system", subtype: "task_started", ...item });
  }
  finish(query, 1);
  finish(query, 2);
  const trayHead = page.getByRole("button", { name: "3 commands running", exact: true });
  await trayHead.press("Enter");
  const note = "and 2 more, started by helpers";
  await list(page).getByText(note, { exact: true }).waitFor();
  expect(await list(page).getByRole("listitem").allTextContents()).toEqual([expect.stringMatching(/^Watch the garden/u), note]);
  expect(await list(page).getByRole("button").count()).toBe(1);

  await showHistory(page);
  const panelRows = panel(page).getByRole("list", { name: "Helpers and commands" });
  await panelRows.getByText(note, { exact: true }).waitFor();
  const rows = await panelRows.locator(":scope > li").allTextContents();
  expect(rows[0]).toContain("Watch the garden");
  expect(rows[1]).toBe(note);
  expect(rows[2]).toBe("2 finished");

  query.emit({ type: "system", subtype: "task_notification", ...command(5, "Watch the garden"), status: "completed" });
  await page.getByRole("button", { name: "2 commands running", exact: true }).waitFor();
  await row(page, "Watch the garden").waitFor({ state: "detached" });
  expect(await list(page).getByRole("listitem").allTextContents()).toEqual([note]);
}), 30_000);

test("the tray and panel update the helper command count between row reads", async () => {
  let holdReads = false;
  await withTray(async (page, _world, query) => {
    start(query, 1);
    const own = { ...task(2), task_type: "local_bash", description: "Watch the garden" };
    const hidden = [3, 4].map((id) => ({ ...task(id), task_type: "local_bash", parent_task_id: task(1).task_id }));
    for (const item of [own, ...hidden]) query.emit({ type: "system", subtype: "task_started", ...item });
    finish(query, 1);
    await page.getByRole("button", { name: "3 commands running", exact: true }).press("Enter");
    const note = "and 2 more, started by helpers";
    await list(page).getByText(note, { exact: true }).waitFor();
    await showHistory(page);
    await panel(page).getByText(note, { exact: true }).waitFor();
    holdReads = true;

    query.emit({ type: "system", subtype: "task_notification", ...hidden[0]!, status: "completed" });
    await page.getByRole("button", { name: "2 commands running", exact: true }).waitFor();
    for (const surface of [list(page), panel(page)]) {
      expect(await surface.getByText("and 1 more, started by helpers", { exact: true }).count()).toBe(1);
      expect(await surface.getByText(note, { exact: true }).count()).toBe(0);
    }
    query.emit({ type: "system", subtype: "task_notification", ...hidden[1]!, status: "completed" });
    await page.getByRole("button", { name: "1 command running", exact: true }).waitFor();
    expect(await list(page).getByText(/started by helpers/u).count()).toBe(0);
    expect(await panel(page).getByText(/started by helpers/u).count()).toBe(0);
    expect(await row(page, "Watch the garden").count()).toBe(1);
  }, (page) => page.routeWebSocket(/.*/, (socket) => {
    const upstream = socket.connectToServer();
    upstream.onMessage((payload) => {
      if (holdReads && typeof payload === "string" && JSON.parse(payload).type === "chat.helpers.result") return;
      socket.send(payload);
    });
  }));
}, 30_000);

test("a command started after a row snapshot is never counted as started by a helper", async () => {
  const pending = Promise.withResolvers<{ socket: WebSocketRoute; payload: string }>();
  let held = false;
  await withTray(async (page, _world, query) => {
    start(query, 1);
    await page.getByRole("button", { name: "1 helper running", exact: true }).press("Enter");
    const reply = await pending.promise;
    query.emit({ type: "system", subtype: "task_started", ...task(2), task_type: "local_bash", description: "Watch the garden" });
    await page.getByRole("button", { name: "1 helper and 1 command running", exact: true }).waitFor();
    reply.socket.send(reply.payload);
    await row(page, "Helper 1").waitFor();
    expect(await list(page).getByText(/started by helpers/u).count()).toBe(0);
  }, (page) => page.routeWebSocket(/.*/, (socket) => {
    const upstream = socket.connectToServer();
    upstream.onMessage((payload) => {
      if (!held && typeof payload === "string" && JSON.parse(payload).type === "chat.helpers.result") {
        held = true;
        pending.resolve({ socket, payload });
      } else socket.send(payload);
    });
  }));
}, 30_000);

test("a failed read keeps the tray's last clickable rows", async () => {
  let failRead = false;
  await withTray(async (page, _world, query) => {
    start(query, 1, 2);
    await head(page).press("Enter");
    const retained = row(page, "Helper 1");
    await retained.waitFor();
    failRead = true;
    await retained.press("Enter");
    await panel(page).getByText("Details are not available.", { exact: true }).waitFor();
    expect(await list(page).getByRole("button").count()).toBe(2);
    expect(await retained.isEnabled()).toBe(true);
    expect(await list(page).getByText("Details are not available.", { exact: true }).count()).toBe(0);
  }, (page) => page.routeWebSocket(/.*/, (socket) => {
    const upstream = socket.connectToServer();
    upstream.onMessage((payload) => {
      const frame = typeof payload === "string" ? JSON.parse(payload) : undefined;
      socket.send(failRead && frame?.type === "chat.helpers.result"
        ? JSON.stringify({ ...frame, rows: [], detail: undefined, more: undefined, stopFailed: undefined }) : payload);
    });
  }));
}, 30_000);

test("a count-only tray waits for a successful empty read before explaining the count", async () => {
  const reply = Promise.withResolvers<void>();
  try {
    await withTray(async (page, _world, query) => {
      for (const id of [1, 2]) {
        query.emit({ type: "system", subtype: "task_started", ...task(id), task_type: "local_bash",
          parent_task_id: "completed-helper", description: `Background command ${id}` });
      }
      await page.getByRole("button", { name: "2 commands running", exact: true }).press("Enter");
      const note = "and 2 more, started by helpers";
      expect(await list(page).getByText(note, { exact: true }).count()).toBe(0);
      reply.resolve();
      await list(page).getByText(note, { exact: true }).waitFor();
      expect(await list(page).getByRole("listitem").allTextContents()).toEqual([note]);
      expect(await list(page).getByRole("button").count()).toBe(0);
      await showHistory(page);
      await panel(page).getByText(note, { exact: true }).waitFor();
      expect(await panel(page).getByText("No helpers or commands yet.", { exact: true }).count()).toBe(0);
    }, (page) => page.routeWebSocket(/.*/, (socket) => {
      const upstream = socket.connectToServer();
      upstream.onMessage((payload) => {
        if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers.result") {
          void reply.promise.then(() => socket.send(payload));
        } else socket.send(payload);
      });
    }));
  } finally { reply.resolve(); }
}, 30_000);

test("the expanded tray keeps its count and rows across a reconnect", async () => {
  let connection: WebSocketRoute;
  await withTray(async (page, _world, query) => {
    start(query, 1, 2);
    query.emit({ type: "system", subtype: "task_started", ...task(3), task_type: "local_bash", parent_task_id: task(1).task_id });
    await page.getByRole("button", { name: "2 helpers and 1 command running", exact: true }).waitFor();
    await head(page).click();
    const note = list(page).getByText("and 1 more, started by helpers", { exact: true });
    await note.waitFor();
    await row(page, "Helper 1").focus();
    expect(await row(page, "Helper 1").evaluate((node) => node === document.activeElement)).toBe(true);
    await page.context().setOffline(true);
    await connection.close();
    await page.locator('.chats-view[data-live="false"]').waitFor();
    expect(await head(page).getAttribute("aria-expanded", { timeout: 800 })).toBe("true");
    expect(await head(page).innerText()).toContain("2 helpers");
    expect(await note.isVisible()).toBe(true);
    expect(await row(page, "Helper 1").isDisabled()).toBe(true);
    expect(await head(page).evaluate((node) => node === document.activeElement)).toBe(true);
    await page.context().setOffline(false);
    await waitForLive(page);
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".helper-tray-list button")?.disabled === false);
    expect(await head(page).getAttribute("aria-expanded")).toBe("true");
    expect(await head(page).evaluate((node) => node === document.activeElement)).toBe(true);
  }, (page) => page.routeWebSocket(/.*/, (socket) => { connection = socket; socket.connectToServer(); }));
}, 35_000);

test("closing details during a slow read keeps the tray's rows while it waits", async () => {
  const pending = Promise.withResolvers<[]>();
  try {
    await withTray(async (page, world, query) => {
      start(query, 1, 2);
      await head(page).click();
      await row(page, "Helper 1").waitFor();
      Object.assign(world.fake.history, { subagentMessages: () => pending.promise });
      await row(page, "Helper 1").press("Enter");
      await panel(page).getByText("Reading details…", { exact: true }).waitFor();
      await panel(page).getByRole("button", { name: "Close helper details" }).click();
      await Bun.sleep(3400);
      expect(await list(page).getByRole("button").count()).toBe(2);
      expect(await list(page).getByText("Details are not available.").count()).toBe(0);
      pending.resolve([]);
    });
  } finally { pending.resolve([]); }
}, 30_000);

test("a pointer click on a displaced row is ignored while the keyboard can open it", () => withTray(async (page, _world, query) => {
  start(query, 1, 2, 3);
  await head(page).click();
  await row(page, "Helper 3").waitFor();
  const firstName = (await list(page).getByRole("button").first().innerText()).split("\n")[0]!;
  await list(page).evaluate((node) => {
    const original = node.querySelector("button[data-place]")!;
    const observer = new MutationObserver(() => {
      if (original.isConnected) return;
      observer.disconnect();
      const first = node.querySelector("button[data-place]")!;
      node.setAttribute("data-displaced-click", String(first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))));
    });
    observer.observe(node, { childList: true, subtree: true });
  });
  finish(query, Number(firstName.at(-1)));
  await row(page, firstName).waitFor({ state: "detached" });
  await list(page).and(page.locator("[data-displaced-click]")).waitFor();
  expect(await list(page).getAttribute("data-displaced-click")).toBe("false");
  const first = list(page).getByRole("button").first();
  expect(await panel(page).count()).toBe(0);
  await first.press("Enter");
  await panel(page).waitFor();
}), 30_000);

test("an expanded tray makes no reads while the page is hidden", async () => {
  let reads = 0;
  await withTray(async (page, _world, query) => {
    start(query, 1, 2);
    await head(page).click();
    await row(page, "Helper 1").waitFor();
    await page.evaluate(() => { document.documentElement.dataset.trayHidden = ""; });
    const before = reads;
    await Bun.sleep(3300);
    expect(reads).toBe(before);
  }, async (page) => {
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") reads++;
    }));
    await page.addInitScript(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true, get: () => document.documentElement?.dataset.trayHidden !== undefined ? "hidden" : "visible",
      });
    });
  });
}, 35_000);

test("an expanded tray leaves polling to the open details panel", async () => {
  let reads = 0;
  await withTray(async (page, _world, query) => {
    start(query, 1, 2);
    await head(page).click();
    await row(page, "Helper 1").waitFor();
    await Bun.sleep(400);
    await showHistory(page);
    await panel(page).getByRole("heading", { level: 3 }).waitFor();
    const panelReads = reads;
    await Bun.sleep(3400);
    expect(reads - panelReads).toBe(1);
  }, async (page) => {
    page.on("websocket", (socket) => socket.on("framesent", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "chat.helpers") reads++;
    }));
  });
}, 35_000);

test("a failed tray read keeps the ordered preview, the remaining count and a list-item status", () => withTray(async (page, _world, query) => {
  start(query, 1, 2, 3, 4, 5, 6, 7);
  await head(page).getByText(/and 3 more$/u).waitFor();
  await head(page).click();
  await list(page).getByRole("status").getByText("Details are not available.", { exact: true }).waitFor();
  expect(await list(page).getByRole("listitem").allTextContents()).toEqual([
    "Helper 7", "Helper 6", "Helper 5", "Helper 4", "and 3 more", "Details are not available.",
  ]);
}, (page) => page.routeWebSocket(/.*/, (socket) => {
  const upstream = socket.connectToServer();
  upstream.onMessage((payload) => {
    const frame = typeof payload === "string" ? JSON.parse(payload) : undefined;
    socket.send(frame?.type === "chat.helpers.result" ? JSON.stringify({ ...frame, rows: [], detail: undefined, more: undefined, stopFailed: undefined }) : payload);
  });
})), 30_000);
