import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatQuestionRequest, ChatView, Entity, ServerMessage } from "@lanehouse/contracts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { chooseRowAction, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

const world = new LaneWorld();
const titles = ["Count plums", "Count pears", "Count apples", "Count peaches"];
const lanes = new Map<string, { chat: Chat; index: number }>();
const missingLanes = [crypto.randomUUID(), crypto.randomUUID()];
let web: string;
let browser: Browser | undefined;
let lead: Chat;

beforeAll(async () => {
  web = await mkdtemp(join(tmpdir(), "lanehouse-notice-web-"));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, web], { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  world.webRoot = web;
  await world.setUp("lanehouse-notice-");
  lead = await world.openChat("Fruit lead");
  await world.say(lead, "Count the fruit.", "I will check the totals.");
  await world.setLead(lead, null);
  await world.openChat("Other chat");
  for (const [index, title] of titles.entries()) {
    const chat = await world.openChat(title);
    lanes.set(chat.sessionId, { chat, index });
  }
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await world.tearDown();
  if (web) await rm(web, { recursive: true, force: true });
});

const question: ChatQuestionRequest = {
  id: crypto.randomUUID(), turnId: crypto.randomUUID(), revision: 1, askedAt: new Date().toISOString(),
  state: "pending", truncated: false,
  questions: [{ id: "fruit", text: "Which fruit?", multiSelect: false, allowOther: false,
    options: [{ id: "plums", label: "Plums" }, { id: "pears", label: "Pears" }] }],
};

type Scenario = {
  cut?: boolean; reports?: number; olderReport?: boolean; cards?: boolean; question?: boolean; queue?: boolean; width?: number; height?: number;
  held?: readonly number[]; cutCards?: readonly number[];
  theme?: "light" | "dark";
};

function rowsFor(row: Entity, { reports, cards, olderReport }: Scenario): Entity[] {
  const lane = row.entity === "session" && lanes.get(row.value.id);
  if (!lane || row.entity !== "session") return [row];
  const { id: sessionId, projectId, worktreeId, title, createdAt } = row.value;
  const { chat, index } = lane;
  const report = !cards && index < (reports ?? 0) + Number(!!olderReport);
  const at = new Date(Date.parse(createdAt) + index * 1000).toISOString();
  return [row, { entity: "lane", value: {
    id: chat.agentId, sessionId, projectId, worktreeId, title, parentAgentId: lead.agentId,
    role: "build", provider: "claude", state: report ? "reported" : cards ? "stopped" : "working",
    ...(report && { report: { kind: "DONE", word: "DONE", line: "STATUS: DONE counted" } }),
    startedAt: at,
  } }];
}

function chatView(frame: ChatView, scenario: Scenario): ChatView {
  const { cut, reports, queue, held } = scenario;
  const ids = [...lanes.values()].map(({ chat }) => chat.agentId);
  const reportLanes = (held ?? (reports ? titles.slice(0, reports).map((_, index) => index) : [-1]))
    .map((index) => (index < 0 ? missingLanes[-index - 1] : ids[index])!);
  return { ...frame,
    restart: { ...(cut && { cut: frame.agentId }),
      ...(reports !== undefined && { reports: frame.sessionId, reportLanes }) },
    ...(scenario.question && { requests: [question], activeRequestId: question.id }),
    ...(queue && { queue: { paused: true, items: ["One", "Two", "Three"].map((preview) => ({ id: crypto.randomUUID(), preview })) } }),
  };
}

async function open(scenario: Scenario) {
  const { width = 1280, height = 800, theme = "light" } = scenario;
  const page = await browser!.newPage({ viewport: { width, height }, hasTouch: width === 390, colorScheme: theme, reducedMotion: "reduce" });
  page.setDefaultTimeout(8_000);
  let shown: ChatView | undefined;
  let applied = false;
  let respond: ((status: "applied" | "rejected", showNow?: boolean) => (changes: Partial<ChatView>) => void) | undefined;
  const actions: string[] = [];
  const firstAction = Promise.withResolvers<void>();
  await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
    const upstream = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = typeof message === "string" ? JSON.parse(message) : undefined;
      if (frame?.op !== "chat.restart") return upstream.send(message);
      actions.push(frame.args.action);
      respond = (status, showNow = true) => {
        const show = (changes: Partial<ChatView>) => {
          applied = true;
          socket.send(JSON.stringify({ ...shown!, ...changes }));
        };
        if (status === "applied" && showNow) show({ restart: undefined });
        socket.send(JSON.stringify({ type: "command.ack", commandId: frame.commandId, requestId: frame.requestId, status,
          ...(status === "rejected" && { code: "UNAVAILABLE", detail: "The chat is busy. Try again." }) }));
        return show;
      };
      firstAction.resolve();
    });
    upstream.onMessage((message) => {
      const frame = typeof message === "string" ? JSON.parse(message) as ServerMessage : undefined;
      if (frame?.type === "chat.view" && frame.agentId === lead.agentId && frame.state === "ready") {
        shown = applied ? frame : chatView(frame, scenario);
        return socket.send(JSON.stringify(shown));
      }
      if (frame?.type === "state.snapshot.part") {
        return socket.send(JSON.stringify({ ...frame, rows: frame.rows.flatMap((row) => rowsFor(row, scenario)) }));
      }
      if (frame?.type === "chat.activity" && (scenario.cards || scenario.cutCards || scenario.reports !== undefined)) {
        const ids = [...lanes.values()].map(({ chat }) => chat.agentId);
        return socket.send(JSON.stringify({ ...frame,
          ...((scenario.cards || scenario.cutCards) && { restartCuts: (scenario.cutCards ?? [0]).map((index) => ids[index]!) }),
          ...(scenario.reports !== undefined && !scenario.cut && { restartReports: [lead.agentId] }) }));
      }
      socket.send(message);
    });
  });
  await page.goto(await pairingLink(world.dir));
  if (width === 390) await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
  await sidebar(page).getByRole("link", { name: "Fruit lead", exact: true }).click();
  await page.locator(".room-header").getByRole("heading", { name: "Fruit lead", exact: true }).waitFor();
  return { page, actions, reject: () => respond!("rejected"), apply: () => respond!("applied"),
    acknowledge: async () => { await firstAction.promise; return respond!("applied", false); } };
}

const notice = (page: Page) => page.locator(".restart-notice");
async function capture(page: Page, name: string) {
  const folder = process.env.LANEHOUSE_NOTICE_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await page.screenshot({ path: join(folder, name + ".png"), animations: "disabled" });
}

const states = [
  { name: "cut", cut: true, heading: "Cut off by a restart", line: "Helpers and commands it had running have ended." },
  { name: "unnamed", reports: 0, heading: "Waiting since a restart", line: "A lane's report" },
  { name: "one-report", reports: 1, heading: "Waiting since a restart", line: "A report of Count plums" },
  { name: "newer-report", reports: 1, olderReport: true, held: [1], heading: "Waiting since a restart", line: "A report of Count pears" },
  { name: "heard-cut-lane", reports: 1, cards: true, cutCards: [0, 1], held: [0], heading: "Waiting since a restart", line: "A report of Count plums" },
  { name: "two-reports", reports: 2, held: [1, 0], heading: "Waiting since a restart", line: "Reports of Count pears and Count plums" },
  { name: "missing-lanes", reports: 1, held: [-1, 0, -2], heading: "Waiting since a restart", line: "A report of Count plums and 2 more" },
  { name: "combined", cut: true, reports: 4, heading: "Cut off by a restart", line: "Reports of Count plums, Count pears and 2 more" },
  { name: "question", cut: true, question: true, heading: "Cut off by a restart", line: "Answer the question to go on." },
];

test("two held reports from one lane name that lane once", async () => {
  const { page } = await open({ reports: 1, held: [0, 0] });
  try {
    expect(await notice(page).locator('[role="status"] p').textContent()).toBe("A report of Count plums");
  } finally { await page.close(); }
}, 20_000);

test("the waiting report phrase fits the lead row at the default sidebar width", async () => {
  const { page } = await open({ reports: 2 });
  try {
    const list = sidebar(page);
    const leadRow = list.getByRole("link", { name: "Fruit lead", exact: true });
    const phrase = leadRow.locator(".row-phrase");
    await phrase.getByText("Waiting since a restart", { exact: true }).waitFor();
    expect((await list.boundingBox())!.width).toBe(272);
    expect(await leadRow.locator(".row-phrase, .row-extra").evaluateAll((items) =>
      items.every((item) => item.scrollWidth <= item.clientWidth))).toBe(true);
    await capture(page, "waiting-sidebar-default");
  } finally { await page.close(); }
}, 20_000);

for (const theme of ["light", "dark"] as const) {
  for (const state of states) {
    test(`${theme}: ${state.name} appears in the restart surface`, async () => {
      const { page } = await open({ ...state, theme });
      try {
        const card = notice(page);
        await card.getByText(state.heading, { exact: true }).waitFor();
        await card.getByText(state.line, { exact: true }).waitFor();
        expect(await card.locator('[data-lamp-status="needs"]').count()).toBe(1);
        const buttons = await card.getByRole("button").allTextContents();
        expect(buttons.map((text) => text.trim())).toEqual([
          ...("question" in state ? [] : ["Continue"]), ...("cut" in state ? ["Dismiss"] : []),
        ]);
        if ("question" in state) await page.getByText("Which fruit?", { exact: true }).waitFor();
        await capture(page, `${state.name}-1280-${theme}`);
      } finally { await page.close(); }
    }, 20_000);
  }

  test(`${theme}: the keyboard reaches both actions, and Continue shows pending and rejected feedback`, async () => {
    const { page, actions, reject, apply } = await open({ cut: true, theme });
    try {
      const card = notice(page);
      const proceed = card.getByRole("button", { name: "Continue", exact: true });
      const dismiss = card.getByRole("button", { name: "Dismiss", exact: true });
      await proceed.focus();
      await page.keyboard.press("Tab");
      expect(await dismiss.evaluate((button) => button === document.activeElement)).toBe(true);
      await page.keyboard.press("Shift+Tab");
      expect(await proceed.evaluate((button) => button === document.activeElement && getComputedStyle(button).outlineWidth === "2px")).toBe(true);
      await page.keyboard.press("Enter");
      await card.getByRole("button", { name: "Continuing…" }).waitFor();
      expect(await card.getByRole("button", { name: "Continuing…" }).isDisabled()).toBe(true);
      expect(await dismiss.isDisabled()).toBe(true);
      expect(actions).toEqual(["continue"]);
      await capture(page, `pending-1280-${theme}`);
      reject();
      await card.getByRole("alert").getByText("The chat is busy. Try again.", { exact: true }).waitFor();
      expect(await proceed.evaluate((button) => button === document.activeElement)).toBe(true);
      await capture(page, `error-1280-${theme}`);
      await page.keyboard.press("Tab");
      await page.keyboard.press("Space");
      await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".restart-notice button")?.disabled);
      expect(actions).toEqual(["continue", "dismiss"]);
      reject();
      await card.getByRole("alert").waitFor();
      expect(await dismiss.evaluate((button) => button === document.activeElement)).toBe(true);
      await page.keyboard.press("Space");
      await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".restart-notice button")?.disabled);
      expect(actions).toEqual(["continue", "dismiss", "dismiss"]);
      apply();
      await card.waitFor({ state: "detached" });
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      expect(await editor.evaluate((box) => box === document.activeElement)).toBe(true);
    } finally { await page.close(); }
  }, 20_000);
}

async function inReach(control: Locator) {
  expect(await control.evaluate((element) => {
    const { left, top, width, height, bottom } = element.getBoundingClientRect();
    const target = document.elementFromPoint(left + width / 2, top + height / 2);
    return { visible: bottom <= innerHeight && element.contains(target),
      ...(!element.contains(target) && { hit: target?.tagName, top, bottom, viewportHeight: innerHeight }) };
  })).toEqual({ visible: true });
}

test.each([[1280, 800], [390, 844], [1280, 460], [390, 460]])("the notice leaves 8 px before the queue at %i × %i", async (width, height) => {
  const { page } = await open({ cut: true, reports: 4, queue: true, width, height });
  try {
    const card = notice(page);
    const queue = page.getByRole("region", { name: "Queued messages, paused" });
    const composer = page.locator(".conversation-composer");
    const editor = composer.getByRole("textbox", { name: "Message", exact: true });
    const resume = queue.getByRole("button", { name: "Resume queue" });
    await editor.fill("My next message");
    await queue.getByText("Queue paused · 3", { exact: true }).waitFor();
    const [noticeBox, queueBox, composerBox, resumeBox] = await Promise.all(
      [card.boundingBox(), queue.boundingBox(), composer.boundingBox(), resume.boundingBox()]);
    expect(queueBox!.y - (noticeBox!.y + noticeBox!.height)).toBeCloseTo(8, 1);
    expect(noticeBox!.y).toBeGreaterThanOrEqual(0);
    expect(resumeBox!.y + resumeBox!.height).toBeLessThanOrEqual(queueBox!.y + queueBox!.height);
    expect(queueBox!.y + queueBox!.height).toBeLessThanOrEqual(composerBox!.y);
    expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(height);
    await inReach(card.getByRole("button", { name: "Continue", exact: true }));
    await inReach(card.getByRole("button", { name: "Dismiss", exact: true }));
    await inReach(resume);
    await inReach(editor);
    await inReach(composer.getByRole("button", { name: "Send", exact: true }));
    if (width === 390 && height === 460) await capture(page, "notice-queue-390x460");
  } finally { await page.close(); }
}, 20_000);

test.each(["Continue", "Message"])("keyboard Dismiss moves focus to %s after a late reports view", async (targetName) => {
  const { page, actions, acknowledge } = await open({ cut: true, reports: 1 });
  const fresh = targetName === "Message";
  try {
    const card = notice(page);
    const dismiss = card.getByRole("button", { name: "Dismiss", exact: true });
    await dismiss.focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>(".restart-notice .chats-ghost")?.disabled);
    const show = await acknowledge();
    expect(actions).toEqual(["dismiss"]);
    await page.waitForFunction(() => {
      const button = document.querySelector<HTMLButtonElement>(".restart-notice .chats-ghost");
      return button && !button.disabled && document.activeElement === button;
    });
    show({ restart: { reports: lead.sessionId }, ...(fresh && { freshIntentId: crypto.randomUUID() }) });
    await dismiss.waitFor({ state: "detached" });
    const target = fresh ? page.getByRole("textbox", { name: "Message", exact: true })
      : card.getByRole("button", { name: "Continue", exact: true });
    expect(await target.evaluate((element) => element === document.activeElement)).toBe(true);
  } finally { await page.close(); }
}, 20_000);

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: short touch layout keeps the queue, message box and Send in reach`, async () => {
    const { page } = await open({ cut: true, reports: 4, queue: true, width: 390, height: 460, theme });
    try {
      const card = notice(page);
      const composer = page.locator(".conversation-composer");
      const editor = composer.getByRole("textbox", { name: "Message", exact: true });
      await editor.fill("My next message");
      await page.getByRole("button", { name: "Resume queue", exact: true }).waitFor();
      const box = (await card.boundingBox())!;
      const message = (await composer.boundingBox())!;
      const primary = (await card.getByRole("button", { name: "Continue", exact: true }).boundingBox())!;
      const quiet = (await card.getByRole("button", { name: "Dismiss", exact: true }).boundingBox())!;
      const text = (await card.getByText(/^Reports of/).boundingBox())!;
      expect(Math.abs(box.width - message.width)).toBeLessThan(1);
      expect(Math.abs(primary.y - quiet.y)).toBeLessThan(1);
      expect(primary.y).toBeGreaterThanOrEqual(text.y + text.height);
      expect(Math.min(primary.height, quiet.height)).toBeGreaterThanOrEqual(40);
      expect(quiet.x + quiet.width).toBeLessThanOrEqual(box.x + box.width);
      await capture(page, `queue-390-${theme}`);
      await inReach(editor);
      await inReach(composer.getByRole("button", { name: "Send", exact: true }));
    } finally { await page.close(); }
  }, 20_000);

  test(`${theme}: the notice fits a split pane and both composers stay in reach`, async () => {
    const { page } = await open({ cut: true, reports: 2, theme, height: 550 });
    try {
      await chooseRowAction(page, "Other chat", "Open beside");
      const split = page.getByRole("group", { name: "Two chats side by side" });
      await split.waitFor();
      const card = notice(page);
      await card.waitFor();
      const pane = split.locator(".conversation").filter({ has: card });
      const box = (await card.boundingBox())!;
      const editorBox = (await pane.locator(".conversation-composer").boundingBox())!;
      expect(Math.abs(box.x - editorBox.x)).toBeLessThan(1);
      expect(Math.abs(box.width - editorBox.width)).toBeLessThan(1);
      for (const composer of await split.locator(".conversation-composer").all()) {
        const editor = composer.getByRole("textbox", { name: "Message", exact: true });
        await editor.fill("My next message");
        await inReach(editor);
        await inReach(composer.getByRole("button", { name: "Send", exact: true }));
      }
      await capture(page, `split-1280-${theme}`);
    } finally { await page.close(); }
  }, 20_000);
}

test("a cut lane has the same meaning in the thread, details and sidebar", async () => {
  const { page } = await open({ cut: true, cards: true });
  try {
    const thread = page.locator(".conversation-thread");
    await thread.getByRole("button", { name: /^Open lane Count plums/ }).getByText("cut off", { exact: true }).waitFor();
    await thread.getByRole("button", { name: /^Open lane Count pears/ }).getByText("stopped", { exact: true }).waitFor();
    await sidebar(page).getByRole("link", { name: "Count plums", exact: true }).getByText("Cut off by a restart", { exact: true }).waitFor();
    const details = page.getByRole("complementary", { name: "Chat details", exact: true });
    if (!(await details.isVisible())) await page.getByRole("button", { name: "Chat details", exact: true }).click();
    await details.getByRole("button", { name: /^Lane Count plums/ }).getByText("cut off", { exact: true }).waitFor();
    await details.getByRole("button", { name: /^Lane Count pears/ }).getByText("stopped", { exact: true }).waitFor();
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await capture(page, `lane-cards-1280-${colorScheme}`);
    }
  } finally { await page.close(); }
}, 20_000);
