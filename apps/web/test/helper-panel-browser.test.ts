import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import type { FakeQuery } from "../../server/test/fake-claude.ts";
import { buildWeb } from "../build.ts";
import { pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let web: string;
beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-helper-panel-"));
  await buildWeb(false, web);
}, 240_000);
afterAll(() => rm(web, { recursive: true, force: true }));

const panel = (page: Page) => page.getByRole("complementary", { name: "Helper details" });
const task = (id: string, name: string) => ({ task_id: id, run_id: `run-${id}`, description: name,
  task_type: "local_agent", is_backgrounded: true });
type FakeTask = ReturnType<typeof task>;
function finish(query: FakeQuery, item: FakeTask, status = "completed", summary = "The check is complete.") {
  query.emit({ type: "system", subtype: "task_notification", ...item, status, summary });
}

async function withPanel(run: (page: Page, world: LaneWorld, query: FakeQuery) => Promise<void>, prepare?: (page: Page) => Promise<void>) {
  const world = new LaneWorld();
  const browser = await launchHeadlessBrowser();
  try {
    if (!browser) throw new Error("An installed headless browser is required.");
    world.webRoot = web;
    await world.setUp();
    const chat = await world.openChat("Garden notes");
    const query = await world.say(chat, "Check the garden", "The checks can run in the background.", true);
    const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5500);
    await prepare?.(page);
    await page.goto(await pairingLink(world.dir));
    await sidebar(page).getByRole("link", { name: "Garden notes", exact: true }).click();
    await run(page, world, query);
  } finally {
    await browser?.close();
    await world.tearDown();
  }
}

async function openPanel(page: Page) {
  await page.locator(".room-header").getByRole("button", { name: "Actions for Garden notes" }).press("Enter");
  await page.getByRole("menuitem", { name: "Helpers and commands", exact: true }).press("Enter");
}

test("the helper panel shares the working ring and folds ended work without hiding a selection", () => withPanel(async (page, _world, query) => {
  const live = task("active", "Water the beds");
  const done = task("done", "Count the seeds");
  const failed = task("failed", "Check the pump");
  for (const item of [done, failed, live]) query.emit({ type: "system", subtype: "task_started", ...item });
  finish(query, done);
  finish(query, failed, "failed", "The pump stopped responding.");
  const tray = page.getByRole("button", { name: "1 helper running", exact: true });
  await tray.locator('[data-lamp-status="working"]').waitFor();
  await openPanel(page);
  await panel(page).getByRole("heading", { name: "Helpers", exact: true }).waitFor();
  const active = panel(page).getByRole("button", { name: "Water the beds · helper · Running", exact: true });
  expect(await active.innerText()).toBe("Water the beds\n0:00");
  expect((await active.boundingBox())!.height).toBe(32);
  expect(await active.locator('[data-lamp-status="working"]').evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
  const fold = panel(page).getByRole("button", { name: "1 finished, 1 failed", exact: true });
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  await fold.press("Enter");
  const finishedRow = panel(page).getByRole("button", { name: "Count the seeds · helper · Finished", exact: true });
  expect(await finishedRow.innerText()).toBe("Count the seeds\n0:00");
  await panel(page).getByRole("button", { name: "Check the pump · helper · Failed", exact: true }).press("Enter");
  await panel(page).getByText("The pump stopped responding.", { exact: true }).waitFor();
  await fold.press("Enter");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  finish(query, live);
  const ended = panel(page).getByRole("button", { name: "2 finished, 1 failed", exact: true });
  await ended.waitFor({ timeout: 8000 });
  expect(await ended.getAttribute("aria-expanded")).toBe("false");
  await panel(page).getByRole("button", { name: "Close helper details" }).press("Enter");
  await openPanel(page);
  await ended.waitFor();
  expect(await ended.getAttribute("aria-expanded")).toBe("true");
}), 35_000);

test("stopped and ended helpers use a quiet stop sign while finished and failed keep their signs", () => withPanel(async (page, _world, query) => {
  const states = [
    ["stopped", "Stopped", "circle-stop"], ["ended", "Ended", "circle-stop"],
    ["completed", "Finished", "check"], ["failed", "Failed", "x"],
  ] as const;
  for (const [status] of states) {
    const item = task(status, `Garden ${status}`);
    query.emit({ type: "system", subtype: "task_started", ...item });
    finish(query, item, status === "ended" ? "stopped" : status);
  }
  await page.getByRole("button", { name: /^Garden completed · Finished/u }).waitFor();
  await openPanel(page);
  await panel(page).getByRole("button", { name: "1 finished, 1 failed, 1 stopped, 1 ended", exact: true }).waitFor();
  for (const [key, state, icon] of states) {
    const kind = state === "Ended" ? "command" : "helper";
    const row = panel(page).getByRole("button", { name: `Garden ${key} · ${kind} · ${state}`, exact: true });
    await row.waitFor();
    expect(await row.locator(`svg.lucide-${icon}`).count()).toBe(1);
    if (icon === "circle-stop") expect(await row.locator("svg.lucide-check").count()).toBe(0);
  }
}, (page) => page.routeWebSocket(/.*/, (socket) => {
  const upstream = socket.connectToServer();
  upstream.onMessage((payload) => {
    const frame = typeof payload === "string" ? JSON.parse(payload) : undefined;
    if (frame?.type === "chat.helpers.result") {
      for (const row of frame.rows) if (row.name === "Garden ended") Object.assign(row, { kind: "command", state: "Ended" });
      socket.send(JSON.stringify(frame));
    } else socket.send(payload);
  });
})), 35_000);

test("a failed command shows its non-zero exit code in the panel", () => withPanel(async (page, _world, query) => {
  const command = { ...task("check", "Check the soil"), task_type: "local_bash" };
  query.emit({ type: "system", subtype: "task_started", ...command });
  await page.getByRole("button", { name: "1 command running", exact: true }).waitFor();
  await openPanel(page);
  await panel(page).getByRole("heading", { name: "Check the soil", exact: true }).waitFor();
  finish(query, command, "failed");
  await panel(page).getByText(/Exit code 7/u).waitFor({ timeout: 8000 });
}, (page) => page.routeWebSocket(/.*/, (socket) => {
  const upstream = socket.connectToServer();
  upstream.onMessage((payload) => {
    const frame = typeof payload === "string" ? JSON.parse(payload) : undefined;
    if (frame?.type === "chat.helpers.result" && frame.detail?.kind === "command" && frame.detail.state === "Failed") {
      frame.detail.exitCode = 7;
      socket.send(JSON.stringify(frame));
    } else socket.send(payload);
  });
})), 35_000);

test("the panel shows the 40-row limit with the finished rows folded or open", () => withPanel(async (page, _world, query) => {
  for (let index = 0; index < 41; index++) {
    const item = task(`ended-${index}`, `Garden check ${index}`);
    query.emit({ type: "system", subtype: "task_started", ...item });
    finish(query, item);
  }
  query.emit({ type: "system", subtype: "task_started", ...task("active", "Watch the gate") });
  await page.getByRole("button", { name: "1 helper running", exact: true }).waitFor();
  await openPanel(page);
  const note = panel(page).getByText("Showing the first 40 helpers and commands.", { exact: true });
  const fold = panel(page).getByRole("button", { name: "39 finished", exact: true });
  await note.waitFor();
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  const buttons = panel(page).locator("button[data-helper-row]");
  expect(await buttons.count()).toBe(1);
  await fold.press("Enter");
  expect(await buttons.count()).toBe(40);
  expect(await note.isVisible()).toBe(true);
}), 35_000);

test("reopening the finished fold keeps the rows unselected after a poll", () => withPanel(async (page, _world, query) => {
  const done = task("done", "Count the seeds");
  query.emit({ type: "system", subtype: "task_started", ...done });
  finish(query, done);
  await page.getByRole("button", { name: /^Count the seeds · Finished/u }).waitFor();
  await openPanel(page);
  await panel(page).getByRole("heading", { name: "Count the seeds", exact: true }).waitFor();
  const fold = panel(page).getByRole("button", { name: "1 finished", exact: true });
  await fold.press("Enter");
  expect(await fold.getAttribute("aria-expanded")).toBe("false");
  expect(await panel(page).getByRole("heading", { level: 3 }).count()).toBe(0);
  await fold.press("Enter");
  expect(await fold.getAttribute("aria-expanded")).toBe("true");

  const next = task("next", "Count the bulbs");
  query.emit({ type: "system", subtype: "task_started", ...next });
  finish(query, next);
  await panel(page).getByRole("button", { name: "Count the bulbs · helper · Finished", exact: true }).waitFor({ timeout: 8000 });
  expect(await panel(page).getByRole("button", { pressed: true }).count()).toBe(0);
  expect(await panel(page).getByRole("heading", { level: 3 }).count()).toBe(0);
}), 35_000);

test("the finished fold counts stopped helpers separately and aligns row names", () => withPanel(async (page, _world, query) => {
  const live = task("watch", "Watch the gate");
  query.emit({ type: "system", subtype: "task_started", ...live });
  for (const [id, name, status] of [
    ["first", "Check the shed", "completed"], ["second", "Check the fence", "completed"], ["halted", "Check the pump", "stopped"],
  ] as const) {
    const item = task(id, name);
    query.emit({ type: "system", subtype: "task_started", ...item });
    finish(query, item, status);
  }
  await page.getByRole("button", { name: "1 helper running", exact: true }).waitFor();
  await openPanel(page);
  await panel(page).getByRole("button", { name: "2 finished, 1 stopped", exact: true }).press("Enter");
  const nameX = (name: string) => panel(page).getByRole("button", { name, exact: true }).locator(".helper-name")
    .evaluate((node) => node.getBoundingClientRect().x);
  expect(await nameX("Check the pump · helper · Stopped")).toBe(await nameX("Watch the gate · helper · Running"));
}), 35_000);

test("a running helper's latest message is labeled before its final result", () => withPanel(async (page, _world, query) => {
  const item = task("progress", "Check the gate");
  query.emit({ type: "system", subtype: "task_started", ...item });
  await page.getByRole("button", { name: "1 helper running", exact: true }).waitFor();
  await openPanel(page);
  await panel(page).getByText("The latch is loose.", { exact: true }).waitFor();
  expect(await panel(page).getByRole("heading", { name: "Last message", exact: true }).count()).toBe(1);
  expect(await panel(page).getByRole("heading", { name: "Result", exact: true }).count()).toBe(0);
  finish(query, item, "completed", "The latch is fixed.");
  await panel(page).getByText("The latch is fixed.", { exact: true }).waitFor({ timeout: 8000 });
  expect(await panel(page).getByRole("heading", { name: "Result", exact: true }).count()).toBe(1);
  expect(await panel(page).getByRole("heading", { name: "Last message", exact: true }).count()).toBe(0);
}, (page) => page.routeWebSocket(/.*/, (socket) => {
  const upstream = socket.connectToServer();
  upstream.onMessage((payload) => {
    const frame = typeof payload === "string" ? JSON.parse(payload) : undefined;
    if (frame?.type === "chat.helpers.result" && frame.detail?.name === "Check the gate" && frame.detail.state === "Running") {
      frame.detail.result = "The latch is loose.";
      socket.send(JSON.stringify(frame));
    } else socket.send(payload);
  });
})), 35_000);

test("command details show a compact clock and a bounded output that follows only at the end", () => withPanel(async (page, world, query) => {
  const command = Array.from({ length: 7 }, (_, i) => `printf 'Command line ${i + 1}\\n'`).join("\n");
  let output = Array.from({ length: 80 }, (_, i) => `Output line ${i + 1}`).join("\n");
  Object.assign(query, { taskOutput: async () => ({ output, truncated: false }) });
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await editor.fill("Read the soil report");
  await editor.press("Enter");
  query.echo((await query.nextPrompt())!);
  query.final("garden-tool", { type: "tool_use", id: "toolu-garden-command", name: "Bash", input: { command } });
  query.emit({ type: "system", subtype: "task_started", ...task("command", "Read the soil report"),
    task_type: "local_bash", tool_use_id: "toolu-garden-command" });
  await page.getByRole("button", { name: "1 command running", exact: true }).waitFor();
  world.clock.advanceWithoutTimers(3_605_000);
  await openPanel(page);
  const row = panel(page).getByRole("button", { name: "Read the soil report · command · Running", exact: true });
  await row.waitFor();
  expect(await row.innerText()).toBe("Read the soil report\n1:00:05");
  const prompt = panel(page).locator("pre").filter({ hasText: "Command line 1" });
  const outputBox = panel(page).getByRole("region", { name: "Output", exact: true });
  await outputBox.waitFor();
  expect(await prompt.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  await panel(page).getByRole("button", { name: "Show all", exact: true }).press("Enter");
  expect(await prompt.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
  await panel(page).getByRole("button", { name: "Show less", exact: true }).press("Enter");
  const distance = () => outputBox.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);
  expect(await distance()).toBeLessThanOrEqual(2);
  output += "\nThe soil report is ready.";
  await outputBox.getByText(/The soil report is ready/u).waitFor();
  expect(await distance()).toBeLessThanOrEqual(2);
  await outputBox.evaluate((node) => { node.scrollTop = 80; });
  output += "\nThe next bed is ready.";
  await outputBox.getByText(/The next bed is ready/u).waitFor();
  expect(await outputBox.evaluate((node) => node.scrollTop)).toBe(80);
}), 35_000);

test("the Asked text can expand, and the selected helper's result stays full", () => withPanel(async (page, _world, query) => {
  const item = task("shelf", "Check the shelf");
  const asked = Array.from({ length: 8 }, (_, i) => `Check shelf ${i + 1}.`).join("\n");
  const result = Array.from({ length: 12 }, (_, i) => `Result line ${i + 1}.`).join("\n");
  query.emit({ type: "system", subtype: "task_started", ...item, prompt: asked });
  await page.getByRole("button", { name: "1 helper running", exact: true }).waitFor();
  await openPanel(page);
  const prompt = panel(page).getByText("Check shelf 1.", { exact: false });
  await prompt.waitFor();
  expect(await prompt.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  await panel(page).getByRole("button", { name: "Show all", exact: true }).press("Enter");
  expect(await prompt.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
  await prompt.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await panel(page).getByRole("button", { name: "Show less", exact: true }).press("Enter");
  const showAll = panel(page).getByRole("button", { name: "Show all", exact: true });
  expect(await showAll.evaluate((node) => node === document.activeElement)).toBe(true);
  expect(await prompt.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  const active = panel(page).getByRole("button", { name: "Check the shelf · helper · Running", exact: true });
  await active.focus();
  finish(query, item, "completed", result);
  const ended = panel(page).getByRole("button", { name: "Check the shelf · helper · Finished", exact: true });
  await ended.waitFor();
  expect(await ended.evaluate((node) => node === document.activeElement)).toBe(true);
  const fullResult = panel(page).getByText("Result line 12.", { exact: false });
  await fullResult.waitFor();
  expect(await fullResult.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true);
}), 35_000);
