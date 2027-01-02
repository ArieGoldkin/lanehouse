import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude } from "../../server/test/fake-claude.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { chooseRowAction, openNewChatDialog, pairingLink, sidebar, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// From the first page to a lead, with the real server and the fake Claude.
let webRoot: string;
let browser: Browser | undefined;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-lead-web-"));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot], { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required");
}, 240_000);

afterAll(async () => {
  await browser?.close();
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

// `lose` drops this page's set_lead on its way to the server, or what the server says after it. `cut` closes the connection.
type Link = { lose?: "command" | "answer"; lost: number; cut(): Promise<void> };
type World = { page: Page; link: Link; fake: FakeClaude; folder: string; window(): Promise<Page> };
async function withPage(run: (world: World) => Promise<void>, viewport = { width: 1280, height: 800 }) {
  const scratch = await realpath(await mkdtemp(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "lanehouse-lead-")));
  const ports = await reserveTestPorts();
  const stateDir = join(scratch, "state");
  const contexts: BrowserContext[] = [];
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const open = async (link?: Link) => {
    const context = await browser!.newContext({ viewport });
    contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    if (link) await page.routeWebSocket(/\/ws\?/u, (socket) => {
      const upstream = socket.connectToServer();
      let silent = false;
      link.cut = () => socket.close();
      upstream.onMessage((message) => { if (!silent) socket.send(message); });
      socket.onMessage((message) => {
        if (link.lose && String(message).includes('"project.set_lead"')) {
          link.lost++;
          if (link.lose === "command") return;
          silent = true;
        }
        upstream.send(message);
      });
    });
    await page.goto(await pairingLink(stateDir));
    await waitForLive(page);
    return page;
  };
  try {
    const folder = join(scratch, "Projects", "Garden");
    await mkdir(folder, { recursive: true });
    const fake = new FakeClaude();
    server = await startServer({ stateDir, webRoot, ...ports.range, commands: { claude: fake,
      codexChat: { command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "../../server/test/fake-app-server.ts")],
        unavailable: () => undefined, canLead: () => true, takesNotices: () => true, env: () => ({ FAKE_STATE: join(scratch, "codex.json") }) } } });
    const link: Link = { lost: 0, cut: async () => {} };
    await run({ page: await open(link), link, fake, folder, window: () => open() });
  } finally {
    for (const context of contexts) await context.close();
    await server?.stop();
    ports.release();
    await rm(scratch, { recursive: true, force: true });
  }
}

const leads = (page: Page, project: string) => page.getByRole("heading", { name: `This chat leads ${project}`, exact: true });
const state = (page: Page) => page.locator(".lead-state");
const message = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const fits = (page: Page, selector: string) => page.locator(selector).evaluate((node) => {
  const { left, right } = node.getBoundingClientRect();
  return left >= 0 && right <= window.innerWidth && node.scrollWidth <= node.clientWidth;
});

async function singleChat(page: Page, folder: string, name: string) {
  const dialog = await openNewChatDialog(page);
  await dialog.getByLabel("Folder", { exact: true }).fill(folder);
  await dialog.getByLabel("Name", { exact: true }).fill(name);
  await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
  await page.getByText("Write a message to start the conversation.", { exact: true }).waitFor();
}

// The project's own page offers the lead.
async function startLead(page: Page) {
  await sidebar(page).locator(".project-link").filter({ hasText: "Garden" }).click();
  await page.locator(".lead-offer").getByRole("button", { name: "Start a lead", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Start a lead in Garden", exact: true });
  await dialog.getByRole("button", { name: "Start lead", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
}

test("by keyboard alone: from the first page to a lead that takes its first message", async () => {
  await withPage(async ({ page, fake, folder }) => {
    await page.getByRole("heading", { name: "Start a project", exact: true }).waitFor();
    await page.locator(".home-empty").getByRole("button", { name: "New project", exact: true }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "New project", exact: true });
    await dialog.getByLabel("Project name", { exact: true }).waitFor();
    await page.keyboard.type("Field Notes");
    await dialog.getByText("Change location", { exact: true }).press("Enter");
    await dialog.getByLabel("Parent folder", { exact: true }).fill(join(folder, ".."));
    await dialog.getByText(join(folder, "..", "Field Notes"), { exact: true }).waitFor();
    const lead = dialog.getByRole("radio", { name: "With a lead" });
    const single = dialog.getByRole("radio", { name: "Single chat" });
    for (let i = 0; i < 12 && !await lead.evaluate((node) => node === document.activeElement); i++) await page.keyboard.press("Tab");
    expect(await lead.isChecked()).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await single.isChecked()).toBe(true);
    await dialog.getByRole("button", { name: "Start project", exact: true }).waitFor();
    await page.keyboard.press("ArrowUp");
    expect(await lead.isChecked()).toBe(true);
    await dialog.getByRole("button", { name: "Start project with a lead", exact: true }).waitFor();
    await page.keyboard.press("Enter");
    await leads(page, "Field Notes").waitFor();
    await page.keyboard.type("Plan the notes");
    await page.keyboard.press("Enter");
    const query = await fake.liveQuery(0);
    expect(JSON.stringify((await query.nextPrompt())!.message)).toContain("Plan the notes");
    // A project with a lead has lanes, and no offer of a second lead.
    await page.getByRole("button", { name: "New chat", exact: true }).first().press("Enter");
    await page.getByRole("menuitem", { name: "New lane in Field Notes…", exact: true }).waitFor();
    expect(await page.getByRole("menuitem", { name: /^Start a lead/u }).count()).toBe(0);
  });
}, 60_000);

test("a Codex chat leads a new project, and stops and leads again from its menu", async () => {
  await withPage(async ({ page, folder }) => {
    await page.locator(".home-empty").getByRole("button", { name: "New project", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New project", exact: true });
    await dialog.getByLabel("Project name", { exact: true }).fill("Field Notes");
    await dialog.getByText("Change location", { exact: true }).click();
    await dialog.getByLabel("Parent folder", { exact: true }).fill(join(folder, ".."));
    await dialog.getByText(join(folder, "..", "Field Notes"), { exact: true }).waitFor();
    await dialog.getByRole("radio", { name: "Codex", exact: true }).check();
    await dialog.getByRole("button", { name: "Start project with a lead", exact: true }).click();
    await leads(page, "Field Notes").waitFor();
    await message(page).fill("Plan the notes");
    await message(page).press("Enter");
    await page.getByText("Reply to Plan the notes", { exact: false }).first().waitFor();
    await chooseRowAction(page, "Field Notes", "Stop being lead");
    await page.getByText("This chat no longer leads Field Notes. Codex is told on your next message.", { exact: true }).waitFor();
    await chooseRowAction(page, "Field Notes", "Make project lead");
    await page.getByText("This chat now leads Field Notes. Codex is told on your next message.", { exact: true }).waitFor();
  });
}, 60_000);

test("on a phone: a single chat first, then Start a lead on the project's page", async () => {
  await withPage(async ({ page, folder }) => {
    await page.locator(".home-empty").getByRole("button", { name: "Start a new chat", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New chat", exact: true });
    await dialog.getByLabel("Folder", { exact: true }).fill(folder);
    expect(await dialog.getByRole("radio", { name: "Single chat" }).isChecked()).toBe(true);
    await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    expect(await fits(page, ".new-chat-dialog")).toBe(true);
    // The fields scroll; the buttons stay in view.
    const start = dialog.getByRole("button", { name: "Start chat", exact: true });
    const box = (await start.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(600);
    await start.click();
    await page.getByText("Write a message to start the conversation.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Projects", exact: true }).first().click();
    await sidebar(page).locator(".project-link").filter({ hasText: "Garden" }).click();
    await page.locator(".lead-offer").waitFor();
    expect(await fits(page, ".lead-offer")).toBe(true);
    await page.locator(".lead-offer").getByRole("button", { name: "Start a lead", exact: true }).click();
    await page.getByRole("dialog", { name: "Start a lead in Garden", exact: true }).getByRole("button", { name: "Start lead", exact: true }).click();
    await leads(page, "Garden").waitFor();
    expect(await fits(page, ".lead-start")).toBe(true);
  }, { width: 390, height: 600 });
}, 60_000);

test("the server set the lead and its answer was lost: a reload shows the lead and the draft", async () => {
  await withPage(async ({ page, link, folder, window }) => {
    await singleChat(page, folder, "First chat");
    const other = await window();
    link.lose = "answer";
    await startLead(page);
    await state(page).getByText("Making this chat the lead…", { exact: true }).waitFor();
    await message(page).fill("Plan the beds");
    expect(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()).toBe(true);
    // The command did reach the server.
    await sidebar(other).getByText("Lead", { exact: true }).nth(1).waitFor();
    await page.reload();
    await leads(page, "Garden").waitFor();
    expect(await state(page).count()).toBe(0);
    expect(await message(page).inputValue()).toBe("Plan the beds");
    expect(link.lost).toBe(1);
  });
}, 60_000);

test("that lead was stopped before the page came back: it does not lead again until the user says so", async () => {
  await withPage(async ({ page, link, folder, window }) => {
    await singleChat(page, folder, "First chat");
    const other = await window();
    link.lose = "answer";
    await startLead(page);
    await state(page).getByText("Making this chat the lead…", { exact: true }).waitFor();
    await chooseRowAction(other, "Lead", "Stop being lead");
    await sidebar(other).getByText("Lead", { exact: true }).nth(1).waitFor({ state: "detached" });
    link.lose = undefined;
    await link.cut();
    const failed = state(page).getByText("This chat does not lead. Lanehouse could not set it.", { exact: true });
    await failed.waitFor();
    await page.reload();
    await failed.waitFor();
    expect(await leads(page, "Garden").count()).toBe(0);
    await state(page).getByRole("button", { name: "Try again", exact: true }).click();
    await leads(page, "Garden").waitFor();
  });
}, 60_000);

test("the command never reached the server: after a reload Try again sets the lead", async () => {
  await withPage(async ({ page, link, folder }) => {
    await singleChat(page, folder, "First chat");
    link.lose = "command";
    await startLead(page);
    await state(page).getByText("Making this chat the lead…", { exact: true }).waitFor();
    await link.cut();
    const again = state(page).getByRole("button", { name: "Try again", exact: true });
    await again.waitFor();
    await page.reload();
    await again.waitFor();
    expect(link.lost).toBe(1);
    link.lose = undefined;
    await again.click();
    await leads(page, "Garden").waitFor();
    expect(await state(page).count()).toBe(0);
  });
}, 60_000);

test("a second window gives the project a lead first: the new chat stays single and says who leads", async () => {
  await withPage(async ({ page, link, folder, window }) => {
    await singleChat(page, folder, "First chat");
    const other = await window();
    link.lose = "command";
    await startLead(page);
    await state(page).getByText("Making this chat the lead…", { exact: true }).waitFor();
    await chooseRowAction(other, "First chat", "Make project lead");
    await state(page).getByText("Another chat leads this project: First chat. This one is a single chat.", { exact: true }).waitFor();
    expect(await leads(page, "Garden").count()).toBe(0);
    await message(page).fill("Hello");
    await page.getByRole("button", { name: "Send", exact: true, disabled: false }).waitFor();
  });
}, 60_000);

test("with forced colors the chosen, focused and plain choices still look different", async () => {
  await withPage(async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
    await page.locator(".home-empty").getByRole("button", { name: "New project", exact: true }).click();
    const cards = page.locator(".work-card");
    const look = (index: number) => cards.nth(index).evaluate((node) => {
      const { outlineStyle, outlineWidth, borderColor } = getComputedStyle(node);
      return { outline: outlineStyle === "none" ? "none" : `${outlineStyle} ${outlineWidth}`, borderColor };
    });
    const chosen = await look(0);
    const plain = await look(1);
    expect(chosen.outline).not.toBe("none");
    expect(plain.outline).toBe("none");
    expect(chosen.borderColor).not.toBe(plain.borderColor);
    await page.getByRole("radio", { name: "With a lead" }).focus();
    await page.keyboard.press("ArrowDown");
    const focused = await look(1);
    expect(focused.outline).not.toBe("none");
    expect(focused.outline).not.toBe(chosen.outline);
    expect((await look(0)).outline).toBe("none");
  });
}, 60_000);
