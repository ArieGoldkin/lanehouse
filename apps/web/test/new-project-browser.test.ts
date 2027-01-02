import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { startServer } from "../../server/src/server.ts";
import { FakeClaude } from "../../server/test/fake-claude.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { openSettings, pairingLink, waitForLive } from "./browser-fixture.ts";
import { launchHeadlessBrowser } from "./headless-browser.ts";

let webRoot: string;

beforeAll(async () => {
  webRoot = await mkdtemp(join(tmpdir(), "lanehouse-project-web-"));
  const build = Bun.spawn([
    process.execPath, "--no-env-file", "-e",
    "const { buildWeb } = await import(Bun.argv[1]); await buildWeb(false, Bun.argv[2]);",
    new URL("../build.ts", import.meta.url).href, webRoot,
  ], { stdout: "inherit", stderr: "inherit" });
  expect(await build.exited).toBe(0);
}, 240_000);

afterAll(async () => {
  if (webRoot) await rm(webRoot, { recursive: true, force: true });
});

async function withPage(run: (page: Page, parent: string) => Promise<void>, missingAgents = false) {
  const temp = process.platform === "darwin" ? "/tmp" : tmpdir();
  const scratch = await realpath(await mkdtemp(join(temp, "lanehouse-project-")));
  const ports = await reserveTestPorts();
  const stateDir = join(scratch, "state");
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof launchHeadlessBrowser>>;
  try {
    const parent = join(scratch, "Projects");
    await mkdir(parent);
    const path = join(scratch, "bin");
    if (missingAgents) await mkdir(path);
    launch = await startServer({ stateDir, webRoot, ...ports.range,
      ...(missingAgents && { codexChats: true, terminalEnvironment: { PATH: path, HOME: scratch } }), commands: {
        claude: new FakeClaude(),
        ...(missingAgents && { resolveClaudeExecutable: () => {
          const executable = Bun.which("claude", { PATH: path });
          return executable ? { executable, path } : undefined;
        } }),
      } });
    browser = await launchHeadlessBrowser();
    if (!browser) throw new Error("An installed headless browser is required");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8_000);
    await page.goto(await pairingLink(stateDir));
    await waitForLive(page);
    await run(page, parent);
  } finally {
    await browser?.close();
    await launch?.stop();
    ports.release();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function newProject(page: Page) {
  const direct = page.getByRole("button", { name: "New project", exact: true });
  if (await direct.isVisible()) {
    await direct.click();
  } else {
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.getByRole("menuitem", { name: "New project", exact: true }).click();
  }
  const dialog = page.getByRole("dialog", { name: "New project", exact: true });
  await dialog.waitFor();
  return dialog;
}

async function newChat(page: Page) {
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Chat in another folder…", exact: true }).click();
  return page.getByRole("dialog", { name: "New chat", exact: true });
}

async function changeParent(dialog: Locator, parent: string) {
  await dialog.getByText("Change location", { exact: true }).click();
  await dialog.getByLabel("Parent folder", { exact: true }).fill(parent);
}

test("empty Home and both start forms explain missing agents and update when agents are found", async () => {
  await withPage(async (page, parent) => {
    const home = page.locator(".home-empty");
    const help = home.getByText("Install Claude Code or Codex to start a chat.", { exact: true });
    const profiles = [
      { name: "Claude", program: "Claude Code", url: "https://code.claude.com/docs/en/quickstart#step-1-install-claude-code" },
      { name: "Codex", program: "Codex", url: "https://learn.chatgpt.com/docs/codex/cli" },
    ];
    const shots = process.env.LANEHOUSE_FIRST_START_SHOTS;
    const shot = async (name: string, width: number, folder = shots) => {
      if (!folder) return;
      await mkdir(folder, { recursive: true });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({ path: join(folder, `${name}-${width}-${colorScheme}.png`), animations: "disabled" });
      }
      await page.emulateMedia({ colorScheme: "light" });
    };
    await help.waitFor();
    await home.getByText("If it does not appear after you install it, restart Lanehouse.", { exact: true }).waitFor();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 880 });
      for (const { program, url } of profiles) {
        expect(await home.getByRole("link", { name: `Install ${program}`, exact: true }).getAttribute("href")).toBe(url);
      }
      const copy = (await help.boundingBox())!;
      const actions = (await home.locator(".home-start").boundingBox())!;
      expect(Math.abs(copy.x + copy.width / 2 - actions.x - actions.width / 2)).toBeLessThanOrEqual(1);
      await shot("home-no-agents", width);
      const reviewShots = process.env.LANEHOUSE_FIRST_START_REVIEW_SHOTS;
      if (reviewShots) await shot("home-no-agents", width, reviewShots);
      for (const [trigger, title, filename] of [
        ["Start a new chat", "New chat", "new-chat-no-agents"], ["New project", "New project", "new-project-no-agents"],
      ] as const) {
        await home.getByRole("button", { name: trigger, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: title, exact: true });
        await dialog.waitFor();
        for (const { name, program, url } of profiles) {
          expect(await dialog.getByRole("radio", { name, exact: true }).isDisabled()).toBe(true);
          await dialog.getByText(`${program} not found`, { exact: true }).waitFor();
          expect(await dialog.getByRole("link", { name: `Install ${program}`, exact: true }).getAttribute("href")).toBe(url);
        }
        if (shots && title === "New project") {
          await changeParent(dialog, parent);
          await dialog.getByText("Change location", { exact: true }).click();
        }
        await shot(filename, width);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      }
    }

    await home.getByRole("button", { name: "Start a new chat", exact: true }).click();
    const form = page.getByRole("dialog", { name: "New chat", exact: true });
    const path = join(parent, "..", "bin");
    await writeFile(join(path, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await form.getByRole("radio", { name: "Claude", exact: true, disabled: false }).waitFor();
    await form.getByText("Codex not found", { exact: true }).waitFor();
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await home.getByText("Work with one agent, or let a lead run several for you.", { exact: true }).waitFor();
    await home.getByRole("button", { name: "New project", exact: true }).click();
    const project = page.getByRole("dialog", { name: "New project", exact: true });
    const local = join(parent, "..", ".local", "bin");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await project.getByText("Could not check Codex", { exact: true }).waitFor();
    expect(await project.getByRole("link", { name: "Install Codex" }).count()).toBe(0);
  }, true);
}, 60_000);

test("New project previews the named folder, creates on confirmation, and starts beside it next time", async () => {
  await withPage(async (page, parent) => {
    const dialog = await newProject(page);
    const name = dialog.getByLabel("Project name", { exact: true });
    expect(await name.evaluate((node) => node === document.activeElement)).toBe(true);
    await name.fill("Garden Notes");
    await changeParent(dialog, parent);
    const root = join(parent, "Garden Notes");
    await dialog.getByText(root, { exact: true }).waitFor();
    expect(existsSync(root)).toBe(false);
    await dialog.getByRole("button", { name: "Start project with a lead", exact: true }).click();
    await page.getByRole("heading", { name: "Garden Notes", exact: true }).waitFor();
    expect(existsSync(join(root, ".git", "HEAD"))).toBe(true);
    const next = await newProject(page);
    await next.getByLabel("Project name", { exact: true }).fill("Field Notes");
    await next.getByText(join(parent, "Field Notes"), { exact: true }).waitFor();
    expect(existsSync(join(parent, "Field Notes"))).toBe(false);
  });
}, 30_000);

test("New chat offers to create a missing folder, then offers a separate copy from its first version", async () => {
  await withPage(async (page, parent) => {
    const dialog = await newChat(page);
    const root = join(parent, "New Folder");
    await dialog.getByLabel("Folder", { exact: true }).fill(root);
    await dialog.getByRole("button", { name: "Start chat", exact: true }).click();
    const create = dialog.getByRole("button", { name: "Create folder and start chat", exact: true });
    await create.waitFor();
    await dialog.getByText(root, { exact: true }).waitFor();
    expect(existsSync(root)).toBe(false);
    await create.click();
    await dialog.waitFor({ state: "hidden" });
    expect(existsSync(join(root, ".git", "HEAD"))).toBe(true);
    const copy = await newChat(page);
    await copy.getByLabel("Folder", { exact: true }).fill(root);
    const separate = copy.getByRole("radio", { name: "In a separate copy", exact: true });
    await separate.waitFor();
    await copy.getByText("A separate copy lets you try changes without changing this folder.", { exact: true }).waitFor();
    await separate.check();
    await copy.getByRole("button", { name: "Start chat", exact: true }).click();
    await copy.waitFor({ state: "hidden" });
    const git = Bun.spawnSync(["git", "-C", root, "worktree", "list", "--porcelain"]);
    expect(git.stdout.toString().match(/^worktree /gmu)).toHaveLength(2);
  });
}, 30_000);

test("New project and New chat fit desktop and phone in both themes", async () => {
  await withPage(async (page, parent) => {
    const pictures = process.env.LANEHOUSE_NEW_PROJECT_SCREENSHOTS;
    if (pictures) await mkdir(pictures, { recursive: true });
    const repo = join(parent, "Existing Project");
    await mkdir(repo);
    const gitEnv = { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    expect(Bun.spawnSync(["git", "init", "-q", "--template=", "-b", "main"], { cwd: repo, env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "commit", "-qm", "Start project", "--allow-empty", "--no-gpg-sign"], { cwd: repo, env: gitEnv }).exitCode).toBe(0);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const theme of ["Light", "Dark"]) {
        if (width === 390 && !await page.getByRole("button", { name: "Settings", exact: true }).isVisible()) {
          await page.getByRole("link", { name: "Projects", exact: true }).first().click();
        }
        const settings = await openSettings(page);
        await settings.getByRole("radio", { name: theme, exact: true }).check();
        await settings.getByRole("button", { name: "Close Settings" }).click();
        const project = await newProject(page);
        await project.getByLabel("Project name", { exact: true }).fill("Garden Notes");
        const location = width === 1280 && theme === "Light" ? repo : parent;
        await changeParent(project, location);
        await project.getByText(join(location, "Garden Notes"), { exact: true }).waitFor();
        await project.getByText("Full access. Runs as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts.", { exact: true }).waitFor();
        if (location === repo) {
          await project.getByText("This place is inside another project. That project will not include the new files.", { exact: true }).waitFor();
        }
        const box = await project.boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
        expect(await project.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (pictures) await page.screenshot({ path: join(pictures, `new-project-${width}-${theme.toLowerCase()}.png`), animations: "disabled" });
        await project.getByRole("button", { name: "Cancel", exact: true }).click();
        const chat = await newChat(page);
        const missing = join(parent, "Missing Folder");
        await chat.getByLabel("Folder", { exact: true }).fill(missing);
        await chat.getByRole("button", { name: "Start chat", exact: true }).click();
        await chat.getByRole("button", { name: "Create folder and start chat", exact: true }).waitFor();
        await chat.getByText(missing, { exact: true }).waitFor();
        expect(await chat.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (pictures) await page.screenshot({ path: join(pictures, `missing-folder-${width}-${theme.toLowerCase()}.png`), animations: "disabled" });
        await chat.getByRole("button", { name: "Cancel", exact: true }).click();
        const copy = await newChat(page);
        await copy.getByLabel("Folder", { exact: true }).fill(repo);
        await copy.getByRole("radio", { name: "In a separate copy", exact: true }).check();
        expect(await copy.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (pictures) await page.screenshot({ path: join(pictures, `separate-copy-${width}-${theme.toLowerCase()}.png`), animations: "disabled" });
        await copy.getByRole("button", { name: "Cancel", exact: true }).click();
      }
    }
  });
}, 45_000);
