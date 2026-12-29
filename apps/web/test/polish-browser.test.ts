import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { EXIT, runAgentCli } from "../../server/src/lanes/cli.ts";
import { type Chat, LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";
import { chooseRowAction, openNewLaneDialog, pairingLink, sidebar } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

// Small behaviours, in a real browser on the fake agents. Two projects have a lead, the third has none.
let world: LaneWorld;
let web: string;
let browser: Browser | undefined;
let garden: string;
let shed: string;
let gardenLead: Chat;
let shedNotes: Chat;

async function openIn(root: string, title: string): Promise<Chat> {
  return world.wire(async (peer) => {
    const ack = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title }));
    expect(ack.status).toBe("applied");
    return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
  });
}
async function lead(root: string, title: string) {
  const chat = await openIn(root, title);
  await world.say(chat, "Plan the batch.", "Planned.");
  await world.wire(async (peer, _launch, rows) => {
    const project = rows.find((row) => row.entity === "project" && row.value.root === root)!;
    expect((await peer.command(command("project.set_lead", { projectId: project.value.id, sessionId: chat.sessionId, expectedSessionId: null }))).status).toBe("applied");
  });
  return chat;
}

beforeAll(async () => {
  web = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-polish-web-")));
  const build = Bun.spawn([process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);", new URL("../build.ts", import.meta.url).href, web],
  { stdout: "ignore", stderr: "inherit" });
  expect(await build.exited).toBe(0);
  world = new LaneWorld();
  world.webRoot = web;
  await world.setUp("lanehouse-polish-browser-");
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  garden = join(world.dir, "garden");
  shed = join(world.dir, "shed");
  await Promise.all([mkdir(garden), mkdir(shed)]);
  await lead(world.root, "Main lead");
  gardenLead = await lead(garden, "Garden lead");
  shedNotes = await openIn(shed, "Shed notes");
  await world.say(shedNotes, "Write it down.", "Written.");
  browser = await launchHeadlessBrowser();
  if (!browser) throw new Error("An installed headless browser is required.");
}, 120_000);
afterAll(async () => {
  await browser?.close();
  await world?.tearDown();
  if (web) await rm(web, { recursive: true, force: true });
});

async function launch(viewport: { width: number; height: number }, run: (page: Page) => Promise<void>) {
  const context = await browser!.newContext({ viewport, colorScheme: "light" });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(world.dir));
    await page.locator("[data-home] h1").waitFor();
    await run(page);
  } finally { await context.close(); }
}
// Light and dark, into the folder LANEHOUSE_POLISH_SHOTS names.
async function shots(page: Page, name: string) {
  const folder = process.env.LANEHOUSE_POLISH_SHOTS;
  if (!folder) return;
  await mkdir(folder, { recursive: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(folder, `${name}-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}
const wide = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };
const inBox = (page: Page) => page.waitForFunction(() => document.activeElement?.id === "conversation-message");
const plus = (page: Page) => sidebar(page).getByRole("button", { name: "New chat", exact: true });

test("a new chat puts the cursor in the message box, and it stays there", async () => {
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("link", { name: "Garden lead", exact: true }).click();
    await page.getByRole("heading", { name: "Garden lead", exact: true }).waitFor();
    // Hold the menu exit until the new chat has focused its composer.
    const holdExit = await page.evaluate(() => {
      const sheet = document.styleSheets[0]!;
      return sheet.insertRule('.new-chat-menu[data-state="closed"] { animation-play-state: paused !important; }', sheet.cssRules.length);
    });
    await plus(page).click();
    await page.getByRole("menuitem", { name: /^Claude Code/u }).click();
    await inBox(page);
    expect(await page.locator(".new-chat-menu").count()).toBe(1);
    // The menu gives the focus back to its button as it leaves.
    await page.evaluate((rule) => document.styleSheets[0]!.deleteRule(rule), holdExit);
    await page.locator(".new-chat-menu").waitFor({ state: "detached" });
    await inBox(page);
    await page.keyboard.type("hello");
    expect(await page.locator("#conversation-message").inputValue()).toBe("hello");
  });
}, 60_000);

test("on a phone a new chat leaves the box alone, so no keyboard opens", async () => {
  await launch(phone, async (page) => {
    await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
    await plus(page).click();
    await page.getByRole("menuitem", { name: /^Claude Code/u }).click();
    // Lanehouse knows no project to start in here, so it asks.
    const dialog = page.getByRole("dialog", { name: "New chat" });
    await dialog.locator("#new-chat-folder").fill(garden);
    await dialog.locator('button[type="submit"]').click();
    await page.locator("#conversation-message").waitFor();
    await page.getByText("Write a message to start the conversation.").waitFor();
    expect(await page.evaluate(() => document.activeElement?.id)).not.toBe("conversation-message");
  });
}, 60_000);

test("a started lane puts the cursor in its message box", async () => {
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("link", { name: "Main lead", exact: true }).click();
    await openNewLaneDialog(page);
    const form = page.getByRole("dialog", { name: /^New lane in /u });
    await form.getByRole("textbox", { name: /task/iu }).fill("Name the colours");
    const before = world.fake.queries.length;
    await form.getByRole("button", { name: "Start lane", exact: true }).click();
    const query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
    await page.getByRole("heading", { name: /^Name the colours/u }).waitFor();
    await inBox(page);
  });
}, 60_000);

const menuItems = (page: Page) => page.getByRole("menuitem").filter({ hasText: "New lane in " });
test("on Home, + offers New lane for each project with a lead and opens that project's form", async () => {
  await launch(wide, async (page) => {
    await plus(page).click();
    const project = world.root.split("/").at(-1)!;
    expect((await menuItems(page).allInnerTexts()).toSorted()).toEqual([`New lane in ${project}…`, "New lane in garden…"].toSorted());
    await menuItems(page).filter({ hasText: "garden" }).click();
    await page.getByRole("dialog", { name: "New lane in garden", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    // Inside a project it is that project's alone, and one with no lead has none.
    await sidebar(page).getByRole("link", { name: "Main lead", exact: true }).click();
    await page.getByRole("heading", { name: "Main lead", exact: true }).waitFor();
    await plus(page).click();
    expect(await menuItems(page).allInnerTexts()).toEqual([`New lane in ${project}…`]);
    await page.keyboard.press("Escape");
    await sidebar(page).getByRole("link", { name: "Shed notes", exact: true }).click();
    await page.getByRole("heading", { name: "Shed notes", exact: true }).waitFor();
    await plus(page).click();
    await page.getByRole("menuitem", { name: "Chat in another folder…" }).waitFor();
    expect(await menuItems(page).count()).toBe(0);
  });
}, 60_000);

test("a Codex lane's chat and the lanes table name the commit Lanehouse made", async () => {
  await Bun.$`git -C ${garden} init -q -b main && git -C ${garden} config user.name t && git -C ${garden} config user.email t@example.invalid && git -C ${garden} commit -q --allow-empty -m init`;
  const io = world.io(gardenLead);
  const start = await runAgentCli(["lane", "start", "--role", "build", "--agent", "codex", "--name", "Plant the bed", "--message", "hi"], io);
  expect(start).toBe(EXIT.ok);
  const [, id] = /^lane ([0-9a-f]{8}) started/u.exec(io.stdout.join("\n"))!;
  const [, worktree] = /worktree: (\S+)/u.exec(io.stdout.join("\n"))!;
  expect(await runAgentCli(["lane", "wait", id!, "--timeout", "20"], world.io(gardenLead))).toBe(EXIT.ok);
  await Bun.write(join(worktree!, "bed.txt"), "rose\n");
  expect(await runAgentCli(["lane", "send", id!, "again"], world.io(gardenLead))).toBe(EXIT.ok);
  expect(await runAgentCli(["lane", "wait", id!, "--timeout", "20"], world.io(gardenLead))).toBe(EXIT.ok);
  const commit = (await Bun.$`git -C ${worktree} rev-parse --short HEAD`.text()).trim();
  for (const [size, name] of [[wide, "1440"], [phone, "390"]] as const) await launch(size, async (page) => {
    if (size === phone) await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
    await sidebar(page).getByRole("link", { name: "Plant the bed", exact: true }).click();
    const line = page.locator('[data-role="notice"]').filter({ hasText: `Lanehouse committed ${commit} on ` });
    await line.waitFor();
    expect(await line.count()).toBe(1);
    await shots(page, `commit-chat-${name}`);
    if (size === phone) await page.getByRole("link", { name: "Projects", exact: true }).click();
    await sidebar(page).getByRole("link", { name: "Garden lead", exact: true }).click();
    await page.getByRole("button", { name: "Lanes", exact: true }).click();
    expect(await page.locator("[data-lane-commit]").innerText()).toMatch(new RegExp(`^Committed\\s+${commit}$`, "u"));
    expect(await page.locator(".lanes-view").evaluate((view) => view.scrollWidth - view.clientWidth)).toBe(0);
    await shots(page, `commit-table-${name}`);
  });
}, 90_000);

test("a paused queue shows in the sidebar and on Home, and Remove clears it", async () => {
  const notes = shedNotes;
  const before = world.fake.queries.length;
  const watch = await world.wire(async (peer, launchId) => {
    const ready = await world.view(peer, notes);
    const args = { ...notes, generation: ready.generation, effort: "default" as const };
    expect((await peer.command({ ...command("chat.send", { ...args, text: "A" }), serverLaunchId: launchId })).status).toBe("accepted");
    const query = world.queries.get(notes.agentId) ?? await world.fake.liveQuery(before);
    const prompt = (await query.nextPrompt())!;
    query.echo(prompt);
    expect((await peer.command({ ...command("chat.queue", { ...args, text: "Then water the roses" }), serverLaunchId: launchId })).status).toBe("applied");
    // The reply fails, so the queue pauses.
    query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["failed"] });
    return ready.agentId;
  });
  expect(watch).toBe(notes.agentId);
  for (const [size, name] of [[wide, "1440"], [phone, "390"]] as const) await launch(size, async (page) => {
    const row = page.locator('[data-home-group="needs"] li').filter({ hasText: "Shed notes" });
    await row.getByText("Queue paused", { exact: true }).waitFor();
    await shots(page, `paused-home-${name}`);
    if (size === phone) await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
    const side = sidebar(page).getByRole("link", { name: "Shed notes", exact: true });
    expect(await side.locator(".row-phrase").innerText()).toBe("Queue paused");
    expect(await side.getAttribute("data-group")).toBe("needs");
    await side.click();
    await page.getByText("Kept until you resume or remove them, even if Lanehouse restarts", { exact: true }).waitFor();
    await shots(page, `paused-chat-${name}`);
  });
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("link", { name: "Shed notes", exact: true }).click();
    await page.getByRole("button", { name: "Remove queued message 1", exact: true }).click();
    await page.waitForFunction(() => ![...document.querySelectorAll(".row-phrase")].some((node) => node.textContent === "Queue paused"));
  });
}, 90_000);

test("a project's page shows the sidebar's rows, in its order, with their phrase, agent and time", async () => {
  for (const [size, name] of [[wide, "1440"], [phone, "390"]] as const) await launch(size, async (page) => {
    if (size === phone) await page.locator("[data-home]").getByRole("link", { name: "Projects", exact: true }).click();
    const read = (rows: Element[]) => rows.map((row) => [".row-title", ".row-phrase", ".row-end"].map((part) => row.querySelector(part)?.textContent?.trim())
      .concat(row.querySelector(".row-agent")?.getAttribute("data-agent-icon") ?? ""));
    const side = await sidebar(page).locator('[data-project]').filter({ has: page.getByRole("button", { name: "garden", exact: true }) }).locator("[data-chat-row]").evaluateAll(read);
    expect(side.length).toBeGreaterThanOrEqual(3);
    await sidebar(page).getByRole("button", { name: "garden", exact: true }).click();
    const view = page.getByRole("region", { name: "Chats of garden", exact: true });
    await view.waitFor();
    expect(await view.locator("[data-chat-row]").evaluateAll(read)).toEqual(side);
    expect(await view.evaluate((node) => Math.max(node.scrollWidth - node.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth))).toBe(0);
    await shots(page, `project-${name}`);
    await view.getByRole("button", { name: "Peek at Garden lead", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("complementary", { name: "Peek", exact: true }).getByRole("button", { name: "Close Peek", exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Peek at Garden lead");
    await view.getByRole("link", { name: "Plant the bed", exact: true }).click();
    await page.getByRole("heading", { name: /^Plant the bed/u }).waitFor();
  });
}, 90_000);

test("what you typed in New lane is there after a reload, and Cancel lets it go", async () => {
  await launch(wide, async (page) => {
    const form = page.getByRole("dialog", { name: "New lane in garden", exact: true });
    const open = async () => {
      await plus(page).click();
      await menuItems(page).filter({ hasText: "garden" }).click();
      await form.waitFor();
    };
    await open();
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Prune");
    await form.getByRole("textbox", { name: "Task", exact: true }).fill("Prune the roses");
    await page.reload();
    await page.locator("[data-home] h1").waitFor();
    await open();
    expect(await form.getByRole("textbox", { name: "Task", exact: true }).inputValue()).toBe("Prune the roses");
    expect(await form.getByRole("textbox", { name: "Name", exact: true }).inputValue()).toBe("Prune");
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.reload();
    await page.locator("[data-home] h1").waitFor();
    await open();
    expect(await form.getByRole("textbox", { name: "Task", exact: true }).inputValue()).toBe("");
  });
}, 60_000);

test("Mark unread keeps the focus on its row's control, and Peek shows no Markdown marks", async () => {
  const older = await openIn(shed, "Older notes");
  await world.say(older, "Sum up.", "**Commit:** `abc123` is [on the branch](https://example.invalid/x).\n\n- one\n- two");
  await world.say(await openIn(shed, "Newer notes"), "Sum up.", "Done.");
  await launch(wide, async (page) => {
    for (const name of ["Newer notes", "Older notes"]) {
      await sidebar(page).getByRole("link", { name, exact: true }).click();
      await page.getByRole("heading", { name, exact: true }).waitFor();
      await page.waitForFunction((title) => !document.querySelector(`.list [data-chat-row][aria-label="${title}"] .unread-dot`), name);
    }
    await sidebar(page).getByRole("link", { name: "Home", exact: true }).click();
    await page.locator("[data-home] h1").waitFor();
    await chooseRowAction(page, "Older notes", "Mark unread");
    await sidebar(page).getByRole("link", { name: "Older notes", exact: true }).locator(".unread-dot").waitFor();
    await page.locator('[role="menu"]').waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement !== document.body);
    expect(await page.evaluate(() => document.activeElement?.closest<HTMLElement>(".chat-item")?.querySelector(".row-title")?.textContent)).toBe("Older notes");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Actions for Older notes");

    await sidebar(page).getByRole("button", { name: "Peek at Older notes", exact: true }).click();
    expect(await page.locator(".peek-reply p").innerText()).toBe("Commit: abc123 is on the branch. one two");
  });
}, 60_000);

test("the last queued bubble has room for its border, and after Deny the next approval card takes the focus", async () => {
  await openIn(shed, "Careful notes");
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("link", { name: "Careful notes", exact: true }).click();
    const box = page.locator("#conversation-message");
    // The box can be there before it can send, and Enter does nothing then.
    const ready = (mode: "send" | "queue") => page.locator(`.composer-button[data-mode=${mode}]:enabled:not([aria-disabled])`).waitFor();
    await box.fill("Change the file.");
    await ready("send");
    const before = world.fake.queries.length;
    await page.keyboard.press("Enter");
    const query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
    await page.getByRole("button", { name: "Stop", exact: true }).first().waitFor();
    for (const text of ["Then water the roses", "And the lawn"]) {
      await box.fill(text);
      await ready("queue");
      await page.keyboard.press("Enter");
      await page.locator(".queue-text").filter({ hasText: text }).waitFor();
    }
    // The list clips at its edge, and a border on that edge can fall outside it.
    // A new bubble rises into its place first.
    await page.waitForFunction(() => {
      const list = document.querySelector(".queue-list")!;
      return !list.getAnimations({ subtree: true }).length;
    });
    expect(await page.locator(".queue-list").evaluate((list) =>
      list.getBoundingClientRect().bottom - list.lastElementChild!.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(1);
    const toolUseID = `toolu_${crypto.randomUUID()}`;
    query.final(`msg_${toolUseID}`, { type: "tool_use", id: toolUseID, name: "Bash", input: { command: "ls" } });
    const answer = query.options.canUseTool!("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID, requestId: crypto.randomUUID() } as never);
    const deny = page.locator(".approval-card").getByRole("button", { name: "Deny", exact: true });
    await deny.click();
    expect(await answer).toMatchObject({ behavior: "deny" });
    await page.locator(".approval-card").waitFor({ state: "detached" });
    // The reply goes on: the focus waits in the room, so the next card takes it, and no phone opens its keyboard.
    await page.waitForFunction(() => document.activeElement?.matches(".conversation"));
    const next = `toolu_${crypto.randomUUID()}`;
    query.final(`msg_${next}`, { type: "tool_use", id: next, name: "Bash", input: { command: "pwd" } });
    const second = query.options.canUseTool!("Bash", { command: "pwd" }, { signal: new AbortController().signal, toolUseID: next, requestId: crypto.randomUUID() } as never);
    await page.waitForFunction(() => document.activeElement?.matches(".approval-card"));
    await deny.click();
    expect(await second).toMatchObject({ behavior: "deny" });
    await page.waitForFunction(() => document.activeElement?.matches(".conversation"));
  });
}, 60_000);

test("an update of the list leaves an open menu and its focus alone", async () => {
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("button", { name: "Actions for Garden lead", exact: true }).click();
    const menu = page.getByRole("menu").and(page.locator('[data-state="open"]'));
    await menu.waitFor();
    await page.keyboard.press("ArrowDown");
    const item = () => page.evaluate(() => document.activeElement?.closest('[role="menuitem"]')?.textContent);
    await page.waitForFunction(() => !!document.activeElement?.closest('[role="menuitem"]'));
    const chosen = await item();
    await openIn(shed, "Late notes");
    await sidebar(page).getByRole("link", { name: "Late notes", exact: true }).waitFor();
    expect(await item()).toBe(chosen);
  });
}, 60_000);

test("on the project page a row that moves keeps the focus, and a click on it at once does nothing", async () => {
  const orchard = join(world.dir, "orchard");
  await mkdir(orchard);
  const older = await openIn(orchard, "Apple notes");
  await openIn(orchard, "Pear notes");
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("button", { name: "orchard", exact: true }).click();
    const view = page.getByRole("region", { name: "Chats of orchard", exact: true });
    const row = view.getByRole("link", { name: "Apple notes", exact: true });
    expect(await view.locator(".row-title").allInnerTexts()).toEqual(["Pear notes", "Apple notes"]);
    await row.focus();
    // As in the sidebar's test: a click under way when the row moves, with the guard's clock standing still.
    await page.evaluate(() => {
      const clock = performance.now.bind(performance);
      const stopped = clock();
      performance.now = () => stopped;
      const list = document.querySelector(".project-view")!;
      const moved = list.querySelector('[aria-label="Apple notes"][data-chat-row]')!;
      new MutationObserver((_, observer) => {
        if (list.querySelector("[data-chat-row]") !== moved) return;
        observer.disconnect();
        setTimeout(() => {
          moved.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
          performance.now = clock;
          Object.assign(window, { clickedAt: location.hash });
        }, 0);
      }).observe(list, { childList: true, subtree: true });
    });
    await world.say(older, "Sum up.", "Done.");
    await page.waitForFunction(() => "clickedAt" in window);
    expect(await page.evaluate(() => (window as unknown as { clickedAt: string }).clickedAt)).toContain("#/project/");
    expect(await row.evaluate((node) => node === document.activeElement)).toBe(true);
  });
}, 60_000);

test("a queue outlives a restart under an open page: it comes back paused, needs you, and Edit still has its text", async () => {
  await openIn(shed, "Pot notes");
  await launch(wide, async (page) => {
    await sidebar(page).getByRole("link", { name: "Pot notes", exact: true }).click();
    const box = page.locator("#conversation-message");
    // The box can be there before it can send, and Enter does nothing then.
    const ready = (mode: "send" | "queue") => page.locator(`.composer-button[data-mode=${mode}]:enabled:not([aria-disabled])`).waitFor();
    await box.fill("Count the pots.");
    await ready("send");
    const before = world.fake.queries.length;
    await page.keyboard.press("Enter");
    const query = await world.fake.liveQuery(before);
    query.init();
    query.echo((await query.nextPrompt())!);
    await page.getByRole("button", { name: "Stop", exact: true }).first().waitFor();
    await box.fill("Then the rakes.");
    await ready("queue");
    await page.keyboard.press("Enter");
    await page.locator(".queue-head strong").getByText("Queued · 1", { exact: true }).waitFor();

    for (const saved of world.fake.queries) world.fake.save(saved.options.sessionId ?? saved.options.resume!, saved.options.cwd!, []);
    await world.launch.stop();
    await world.start();
    await page.locator(".queue-head strong").getByText("Queue paused · 1", { exact: true }).waitFor({ timeout: 20_000 });
    const side = sidebar(page).getByRole("link", { name: "Pot notes", exact: true });
    await side.locator(".row-phrase").getByText("Cut off by a restart", { exact: true }).waitFor();
    expect(await side.getAttribute("data-group")).toBe("needs");
    await page.getByRole("button", { name: "Edit queued message 1", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".queue-strip"));
    expect(await box.inputValue()).toBe("Then the rakes.");
  });
}, 90_000);
