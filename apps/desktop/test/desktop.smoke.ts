import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { _electron, type ElectronApplication, type Page } from "../../web/node_modules/playwright-core/index.js";
import { BROWSER_SESSION_PATH, SUBPROTOCOL } from "../../../packages/contracts/src/index.ts";
import { assertCleanAddress, createSession, openSettings, waitForLive, visible } from "../../web/test/browser-fixture.ts";
import { stopHolder } from "../../server/src/holder-stop.ts";
import { migrations } from "../../server/src/migrations.ts";
import { acquireLaunchLock } from "../../server/src/owner.ts";
import { readLiveLaunchState, writeLaunchState } from "../../server/src/state.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { eventually } from "../../server/test/real-terminal-fixture.ts";
import { HolderClient, readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { ELECTRON_VERSION } from "../../../scripts/desktop-bundle.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";

const root = resolve(import.meta.dir, "../../..");
const bundle = resolve(process.env.LANEHOUSE_DESKTOP_BUNDLE ?? join(root, ".develop/Lanehouse Preview.app"));
const electron = join(bundle, "Contents/MacOS/Lanehouse Preview");
const cachedElectron = `.develop/electron/electron-v${ELECTRON_VERSION}-darwin-arm64.zip`;

type LaunchOptions = { cwd?: string; env?: Record<string, string> };

function desktopEnvironment(state: string) {
  return { HOME: state, ZDOTDIR: state, PATH: process.env.PATH!, LANEHOUSE_DESKTOP_HIDDEN: "1",
    LANEHOUSE_DESKTOP_BUN: process.execPath };
}

function launchDesktop(state: string, args: string[], { cwd = root, env }: LaunchOptions = {}) {
  return _electron.launch({
    executablePath: electron, args: ["--state-dir", state, ...args], cwd,
    env: { ...desktopEnvironment(state), ...env },
  });
}

function mainPage(app: ElectronApplication, previous?: Page, timeout = 20_000) {
  return eventually(() => app.windows().find((page) =>
    page !== previous && !page.isClosed() && page.url().startsWith("http://127.0.0.1:")), timeout);
}

function reconnect(app: ElectronApplication) {
  return app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu().getMenuItemById("reconnect").click();
  });
}

function output(app: ElectronApplication, stream: "stderr" | "stdout" = "stderr") {
  let value = "";
  app.process()[stream]?.on("data", (chunk) => { value += String(chunk); });
  return () => value;
}

async function fixture(run: (f: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const f = await prepare();
  try {
    await run(f);
  } finally {
    await f.close();
  }
}

async function prepare() {
  const state = await mkdtemp("/tmp/lh-desktop-");
  const ports = await reserveTestPorts();
  const args = ["--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit)];
  const env = { HOME: state, ZDOTDIR: state, PATH: process.env.PATH! };
  let desktopApp: ElectronApplication | undefined;
  let server: Bun.Subprocess | undefined;
  return {
    state,
    port: ports.range.portBase,
    async startServer(port?: number) {
      const range = port ? ["--port-base", String(port), "--port-limit", String(port)] : args;
      server = Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/bin.ts", "--no-open", "--state-dir", state, ...range], {
        cwd: root, env, stdout: "ignore", stderr: "inherit",
      });
      return eventually(() => readLiveLaunchState(state), 25_000);
    },
    async launch(options?: LaunchOptions) {
      desktopApp = await launchDesktop(state, args, options);
      return desktopApp;
    },
    async open(options?: LaunchOptions) {
      desktopApp = await launchDesktop(state, args, options);
      const page = await mainPage(desktopApp);
      await waitForLive(page);
      await page.locator("[data-home]").waitFor();
      await assertCleanAddress(page);
      expect(await desktopApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((win: { isVisible(): boolean }) => win.isVisible()))).toBe(false);
      return { page, app: desktopApp };
    },
    async quit() {
      await desktopApp?.close();
      desktopApp = undefined;
    },
    async close() {
      try {
        await desktopApp?.close();
        const active = await readLiveLaunchState(state);
        if (active) {
          process.kill(active.pid, "SIGTERM");
          await eventually(async () => !(await readLiveLaunchState(state)) || undefined, 10_000);
        }
        await server?.exited;
        await stopHolder(state);
      } finally {
        ports.release();
        await rm(state, { recursive: true, force: true });
      }
    },
  };
}

test("a hidden window starts Lanehouse and opens signed-in Home", async () => {
  await fixture(async ({ open, state }) => {
    const { page, app } = await open();
    expect(await readLiveLaunchState(state)).toBeDefined();
    expect((await stat(join(state, "desktop-profile"))).mode & 0o777).toBe(0o700);
    expect(await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      return contents.navigationHistory.getAllEntries().length;
    })).toBe(1);
    if (process.env.LANEHOUSE_DESKTOP_SCREENSHOT) {
      await page.screenshot({ path: process.env.LANEHOUSE_DESKTOP_SCREENSHOT });
    }
  });
}, 60_000);

test("a slow login shows the starting window and reaches Home after 20 seconds", async () => {
  await fixture(async ({ launch, port, state }) => {
    for (const name of [".zprofile", ".bash_profile", ".profile"]) {
      await writeFile(join(state, name), ': > "$HOME/login-started"\nsleep 21\n', { mode: 0o600 });
    }
    const began = performance.now();
    const app = await launch();
    const serverReady = eventually(() => readLiveLaunchState(state), 32_000).catch(() => undefined);
    try {
      const starting = await eventually(() => app.windows().find((page) => page.url().startsWith("data:text/html")), 7000);
      await starting.getByRole("heading", { name: "Lanehouse" }).waitFor();
      expect(await starting.getByText("Starting…", { exact: true }).isVisible()).toBe(true);
      expect(await app.evaluate(({ BrowserWindow, session }) => {
        const view = BrowserWindow.getAllWindows().find((win: { webContents: { getURL(): string } }) =>
          win.webContents.getURL().startsWith("data:text/html"));
        return [view.isVisible(), view.webContents.getLastWebPreferences().javascript,
          view.webContents.session === session.fromPartition("persist:lanehouse")];
      })).toEqual([false, false, false]);
      const bounds = await app.evaluate(({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows().find((win: { webContents: { getURL(): string } }) =>
          win.webContents.getURL().startsWith("data:text/html"));
        const original = view.getBounds();
        view.setBounds({ ...original, width: 900, height: 640 });
        return { original, resized: view.getBounds() };
      });
      expect(bounds.original).toMatchObject({ width: 1200, height: 820 });
      const pictures = process.env.LANEHOUSE_DESKTOP_STARTING_PICTURES;
      if (pictures) {
        await mkdir(pictures, { recursive: true });
        for (const [width, height] of [[1200, 820], [900, 640]]) {
          await app.evaluate(({ BrowserWindow }, size) => {
            BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height);
          }, { width, height });
          for (const colorScheme of ["light", "dark"] as const) {
            for (const reducedMotion of ["no-preference", "reduce"] as const) {
              await starting.emulateMedia({ colorScheme, reducedMotion });
              const png = await eventually(async () => {
                const frame = await starting.screenshot({ scale: "css" });
                if (frame.readUInt32BE(16) === width && frame.readUInt32BE(20) === height) return frame;
              });
              await Bun.write(join(pictures, `${width}x${height}-${colorScheme}-${reducedMotion}.png`), png);
            }
          }
        }
        await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), bounds.resized);
      }
      await starting.getByText("Still starting…", { exact: true }).waitFor({ timeout: 11_000 });
      expect(await starting.getByText("Starting…", { exact: true }).isVisible()).toBe(false);
      await starting.emulateMedia({ reducedMotion: "reduce" });
      expect(await starting.locator(".prompt").evaluateAll((prompts) =>
        prompts.map((prompt) => getComputedStyle(prompt).animationName))).toEqual(["none", "none"]);
      await app.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        contents.once("will-navigate", (event: { defaultPrevented: boolean }) => {
          Reflect.set(globalThis, "desktopStartingNavigationBlocked", event.defaultPrevented);
        });
      });
      await starting.evaluate((url) => {
        const link = document.createElement("a");
        link.href = url;
        link.textContent = "Fixture navigation";
        document.body.append(link);
      }, `http://127.0.0.1:${port}/fixture-navigation`);
      const link = starting.getByRole("link", { name: "Fixture navigation" });
      await link.click({ noWaitAfter: true });
      expect(await eventually(() => app.evaluate((): boolean | undefined =>
        Reflect.get(globalThis, "desktopStartingNavigationBlocked")))).toBe(true);
      expect(starting.url()).toStartWith("data:text/html");
      const page = await mainPage(app, undefined, 33_000);
      await waitForLive(page);
      expect(await Bun.file(join(state, "login-started")).exists()).toBe(true);
      expect(performance.now() - began).toBeGreaterThan(20_000);
      await eventually(() => starting.isClosed() || undefined, 4000);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((win: { getBounds(): unknown }) =>
        win.getBounds()))).toEqual([bounds.resized]);
    } finally {
      await serverReady;
    }
  });
}, 65_000);

test("a hidden window reuses the running Lanehouse owner", async () => {
  await fixture(async ({ open, startServer, state }) => {
    const owner = await startServer();
    await open();
    expect((await readLiveLaunchState(state))?.pid).toBe(owner.pid);
  });
}, 60_000);

test("desktop database updates require approval and preserve a private copy of the old schema", async () => {
  await fixture(async ({ launch, state }) => {
    const path = join(state, "lanehouse.sqlite");
    await writeFile(path, "", { mode: 0o600 });
    const old = migrations.slice(0, -1);
    {
      using db = new Database(path);
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL) STRICT");
      for (const [index, migration] of old.entries()) {
        db.exec(migration.sql);
        const checksum = Bun.CryptoHasher.hash("sha256", migration.sql, "hex");
        db.run("INSERT INTO schema_migrations VALUES (?, ?, ?)", [index + 1, migration.name, checksum]);
      }
      db.exec("CREATE TABLE fixture_note (message TEXT); INSERT INTO fixture_note VALUES ('A scratch note')");
    }
    for (const name of [".zprofile", ".bash_profile", ".profile"]) {
      await writeFile(join(state, name), "sleep 2\n", { mode: 0o600 });
    }
    const launchForUpdate = async (response: number) => {
      const app = await launch();
      await app.evaluate(({ app: electronApp, BrowserWindow, dialog }, response) => {
        const prompts: unknown[] = [];
        const updateSplashIds: number[] = [];
        Reflect.set(globalThis, "desktopUpdatePrompts", prompts);
        Reflect.set(globalThis, "desktopUpdateSplashIds", updateSplashIds);
        electronApp.on("browser-window-created", (_event: unknown, view: {
          id: number; webContents: { once(event: string, callback: () => void): void; getURL(): string };
        }) => {
          if (prompts.length) view.webContents.once("did-finish-load", () => {
            if (view.webContents.getURL().startsWith("data:text/html")) updateSplashIds.push(view.id);
          });
        });
        const original = dialog.showMessageBox;
        dialog.showMessageBox = async (options: { buttons?: string[]; message: string; cancelId?: number }) => {
          if (!options.buttons?.includes("Update")) return original(options);
          prompts.push({ ...options, windows: BrowserWindow.getAllWindows().length });
          return { response };
        };
      }, response);
      return { app, prompts: () => app.evaluate((): unknown[] => Reflect.get(globalThis, "desktopUpdatePrompts")) };
    };
    const backups = async () => (await readdir(state)).filter((name) => name.startsWith("desktop-backup-"));
    const inspect = (file: string) => {
      using db = new Database(file, { readonly: true });
      return { ledger: db.query("SELECT COUNT(*) AS count FROM schema_migrations").get(), note: db.query("SELECT message FROM fixture_note").get() };
    };
    const prompt = {
      message: "Lanehouse needs to update your data for this version. Older versions cannot open it afterwards.",
      type: "warning", buttons: ["Update", "Cancel"], defaultId: 1, cancelId: 1, windows: 0,
    };
    const waitForPrompt = (prompts: () => Promise<unknown[]>) => eventually(async () => {
      const result = await prompts();
      if (result.length) return result;
    }, 15_000);
    const cancelled = await launchForUpdate(1);
    expect(await waitForPrompt(cancelled.prompts)).toEqual([prompt]);
    expect(await backups()).toEqual([]);
    expect(await readLiveLaunchState(state)).toBeUndefined();
    expect(inspect(path).ledger).toEqual({ count: old.length });
    expect(await quitMessage(cancelled.app)).toBe("");
    expect(await Bun.file(join(state, "desktop-profile", "quit-notice-shown")).exists()).toBe(false);

    const { app, prompts } = await launchForUpdate(0);
    expect(await waitForPrompt(prompts)).toEqual([prompt]);
    await waitForLive(await mainPage(app, undefined, 25_000));
    expect(await app.evaluate(({ BrowserWindow }) => {
      const ids: number[] = Reflect.get(globalThis, "desktopUpdateSplashIds");
      return ids.map((id) => BrowserWindow.fromId(id) === null);
    })).toEqual([true]);
    expect(await prompts()).toEqual([prompt]);
    const [folder] = await backups();
    expect(await backups()).toHaveLength(1);
    const backupDirectory = join(state, folder!);
    const backup = join(backupDirectory, "lanehouse.sqlite");
    expect((await stat(backupDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect(inspect(backup)).toEqual({ ledger: { count: old.length }, note: { message: "A scratch note" } });
    expect(inspect(path)).toEqual({ ledger: { count: migrations.length }, note: { message: "A scratch note" } });
  });
}, 65_000);

test("the desktop health probe never contacts a configured proxy", async () => {
  await fixture(async ({ open, startServer }) => {
    const owner = await startServer();
    const port = await reserveTestPorts();
    const proxy = createServer((_request, response) => response.writeHead(200).end());
    let connections = 0;
    proxy.on("connection", () => { connections++; });
    try {
      await new Promise<void>((resolve, reject) => {
        proxy.once("error", reject);
        proxy.listen(port.range.portBase, "127.0.0.1", resolve);
      });
      const { page } = await open({ env: { http_proxy: `http://127.0.0.1:${port.range.portBase}`, no_proxy: "example.test" } });
      expect(new URL(page.url()).origin).toBe(new URL(owner.url).origin);
      expect(connections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      port.release();
    }
  });
}, 60_000);

test("the desktop helper ignores Bun preloads in the caller's working directory", async () => {
  await fixture(async ({ open, state }) => {
    const caller = join(state, "caller");
    await mkdir(caller, { mode: 0o700 });
    await writeFile(join(caller, "bunfig.toml"), 'preload = ["./preload.ts"]\n', { mode: 0o600 });
    await writeFile(join(caller, "preload.ts"),
      'await Bun.write(new URL("preload-ran", import.meta.url), "ran");\n', { mode: 0o600 });
    await open({ cwd: caller });
    expect(await Bun.file(join(caller, "preload-ran")).exists()).toBe(false);
  });
}, 60_000);

const draftText = "Keep this half-written message";
async function withDraft(run: (app: ElectronApplication, page: Page, directory: string) => Promise<void>) {
  const world = new LaneWorld();
  world.webRoot = join(root, "apps/web/dist");
  await world.setUp("lanehouse-desktop-draft-");
  let app: ElectronApplication | undefined;
  try {
    const chat = await world.openChat("Draft fixture");
    app = await launchDesktop(world.dir, []);
    const page = await mainPage(app);
    await waitForLive(page);
    await page.getByRole("link", { name: "Draft fixture" }).first().click();
    await page.locator("#conversation-message").fill(draftText);
    await run(app, page, world.dir);
  } finally {
    await app?.close();
    await world.tearDown();
  }
}

test("Cmd+R reloads the same renderer and keeps a half-written message", async () => {
  await withDraft(async (app, page) => {
    const loaded = page.waitForEvent("domcontentloaded", { timeout: 10_000 });
    await reconnect(app);
    await loaded;
    await waitForLive(page);
    expect(await page.locator("#conversation-message").inputValue()).toBe(draftText);
  });
}, 60_000);

test("a version mismatch leaves the existing composer and draft in place", async () => {
  await withDraft(async (app, page, directory) => {
    const messages = output(app);
    const launch = (await readLiveLaunchState(directory))!;
    await writeLaunchState(directory, { ...launch, version: "0.0.0-fixture" });
    await reconnect(app);
    await eventually(() => messages().includes("Another version of Lanehouse is already running.") || undefined, 10_000);
    expect(page.isClosed()).toBe(false);
    expect(await page.locator("#conversation-message").inputValue()).toBe(draftText);
  });
}, 60_000);

test("Cmd+R signs back in after a 401 at the main page URL", async () => {
  await fixture(async ({ open }) => {
    const { app, page } = await open();
    await app.evaluate(({ session }) => session.fromPartition("persist:lanehouse").clearStorageData({ storages: ["cookies"] }));
    expect((await page.goto(new URL("/lanehouse/", page.url()).href))?.status()).toBe(401);
    const replacement = mainPage(app, page, 10_000);
    await reconnect(app);
    const home = await replacement;
    await waitForLive(home);
    await home.locator("[data-home]").waitFor();
    await eventually(() => page.isClosed() || undefined, 4000);
  });
}, 45_000);

test("reconnect on a new origin replaces the old window after sign-in", async () => {
  await fixture(async ({ open, state, startServer }) => {
    const { app, page } = await open();
    const old = (await readLiveLaunchState(state))!;
    const port = await reserveTestPorts();
    try {
      process.kill(old.pid, "SIGTERM");
      await eventually(async () => !(await readLiveLaunchState(state)) || undefined, 10_000);
      const next = await startServer(port.range.portBase);
      await reconnect(app);
      const replacement = await mainPage(app, page, 10_000);
      await waitForLive(replacement);
      expect(new URL(replacement.url()).origin).toBe(new URL(next.url).origin);
      await eventually(() => page.isClosed() || undefined, 4000);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    } finally {
      port.release();
    }
  });
}, 55_000);

async function duplicateLaunch(state: string) {
  const child = Bun.spawn([electron, "--state-dir", state], {
    cwd: root, env: desktopEnvironment(state), stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(8000),
  });
  expect(await child.exited).toBe(0);
}

test("a stalled or crashed replacement keeps the old window, accepts a second launch, and allows a retry", async () => {
  await fixture(async ({ open, state }) => {
    const { app, page } = await open();
    const launch = (await readLiveLaunchState(state))!;
    const port = await reserveTestPorts();
    const otherOrigin = `http://127.0.0.1:${port.range.portBase}`;
    let requested = false;
    const stalled = createServer((request, response) => {
      if (request.url === BROWSER_SESSION_PATH) requested = true;
      else response.writeHead(200, { "content-type": "text/html" }).end("<title>Lanehouse fixture</title>");
    });
    const messages = output(app);
    try {
      await new Promise<void>((resolve, reject) => {
        stalled.once("error", reject);
        stalled.listen(port.range.portBase, "127.0.0.1", resolve);
      });
      await writeLaunchState(state, { ...launch, url: otherOrigin + "/" });
      await reconnect(app);
      await eventually(() => requested || undefined, 10_000);
      await app.evaluate(({ BrowserWindow }) => {
        const old = BrowserWindow.getAllWindows().find((view: { webContents: { getURL(): string } }) =>
          URL.parse(view.webContents.getURL())?.pathname === "/lanehouse/");
        Reflect.set(globalThis, "foregroundRequests", 0);
        old.show = () => Reflect.set(globalThis, "foregroundRequests", Reflect.get(globalThis, "foregroundRequests") + 1);
      });
      await duplicateLaunch(state);
      const foreground = () => app.evaluate((): number => Reflect.get(globalThis, "foregroundRequests"));
      await eventually(async () => (await foreground()) === 1 || undefined, 4000);
      await app.evaluate(({ app }) => app.emit("activate"));
      expect(await foreground()).toBe(2);
      await eventually(() => messages().includes("Lanehouse timed out opening the page") || undefined, 25_000);
      expect(page.isClosed()).toBe(false);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

      requested = false;
      await reconnect(app);
      await eventually(() => requested || undefined, 10_000);
      await app.evaluate(({ BrowserWindow }, origin) => {
        const candidate = BrowserWindow.getAllWindows().find((win: { webContents: { getURL(): string } }) =>
          win.webContents.getURL().startsWith(origin + "/"));
        candidate.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      }, otherOrigin);
      await eventually(() => messages().includes("The Lanehouse window closed unexpectedly") || undefined, 5000);
      expect(page.isClosed()).toBe(false);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);

      await writeLaunchState(state, launch);
      const recovered = page.waitForEvent("domcontentloaded", { timeout: 10_000 });
      await reconnect(app);
      await recovered;
      await waitForLive(page);
    } finally {
      await writeLaunchState(state, launch);
      stalled.closeAllConnections();
      await new Promise<void>((resolve) => stalled.close(() => resolve()));
      port.release();
    }
  });
}, 75_000);

test("an early server exit reports a private log with the startup error", async () => {
  await fixture(async ({ state }) => {
    const app = await launchDesktop(state, ["--port-base", "0"]);
    try {
      const messages = output(app);
      const log = join(state, "app-launch.log");
      await eventually(() => messages().includes(`Lanehouse could not start. See ${log}`) || undefined, 15_000);
      expect(await Bun.file(log).text()).toContain("Invalid port range");
      expect((await stat(log)).mode & 0o777).toBe(0o600);
    } finally {
      await app.close();
    }
  });
}, 40_000);

test("close and Quit keep the owner alive and reopen retains the browser session and window size", async () => {
  await fixture(async ({ open, quit, state }) => {
    const { page, app } = await open();
    const owner = await readLiveLaunchState(state);
    const settings = await openSettings(page);
    await settings.getByRole("radio", { name: "Dark", exact: true }).check();
    await settings.getByRole("button", { name: "Close Settings" }).click();
    const proof = () => localStorage.getItem("lanehouse.page-proof");
    const originalProof = await page.evaluate(proof);
    await app.evaluate(({ BrowserWindow }) => {
      const view = BrowserWindow.getAllWindows()[0];
      view.setSize(930, 680);
      view.close();
    });
    expect((await readLiveLaunchState(state))?.pid).toBe(owner?.pid);
    await reconnect(app);
    await waitForLive(await mainPage(app, page));
    await quit();
    expect((await readLiveLaunchState(state))?.pid).toBe(owner?.pid);
    const reopened = await open();
    expect(await reopened.page.evaluate(proof)).toBe(originalProof);
    expect(await reopened.page.locator(".chats-view").getAttribute("data-chats-theme")).toBe("dark");
    expect(await reopened.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())).toEqual([930, 680]);
  });
}, 90_000);

test("a renderer crash leaves the server alive and reconnect after a server crash keeps the terminal", async () => {
  await fixture(async ({ open, state }) => {
    const { page, app } = await open();
    const project = join(state, "project");
    await mkdir(project);
    await createSession(page, project, "Desktop terminal");
    await visible(page, "You have control");
    const owner = (await readLiveLaunchState(state))!;
    const holder = readHolderLaunch(state);
    const identity = async () => {
      const client = await HolderClient.connect(state);
      try { return (await client.inventory()).terminals[0]?.processIdentity; } finally { client.close(); }
    };
    const terminal = await identity();
    expect(terminal).toBeDefined();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    await eventually(async () => (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 0)) || undefined, 10_000);
    expect((await readLiveLaunchState(state))?.pid).toBe(owner.pid);
    process.kill(owner.pid, "SIGKILL");
    await eventually(async () => !(await readLiveLaunchState(state)) || undefined, 10_000);
    await reconnect(app);
    await waitForLive(await mainPage(app, page));
    expect((await readLiveLaunchState(state))?.pid).not.toBe(owner.pid);
    expect(readHolderLaunch(state).pid).toBe(holder.pid);
    expect(await identity()).toBe(terminal);
  });
}, 90_000);

async function quitMessage(app: ElectronApplication, shutdown = false) {
  const messages = output(app, "stdout");
  await app.evaluate(({ dialog, powerMonitor }, shutdown) => {
    dialog.showMessageBox = async ({ message }: { message: string }) => {
      console.log(message);
      return { response: 0 };
    };
    if (shutdown) powerMonitor.emit("shutdown");
  }, shutdown);
  await app.close();
  return messages().trim();
}

test("Quit asks for the notice text only once while an agent continues working", async () => {
  const world = new LaneWorld();
  world.webRoot = join(root, "apps/web/dist");
  await world.setUp("lanehouse-desktop-quit-");
  let app: ElectronApplication | undefined;
  try {
    const chat = await world.openChat();
    const marker = join(world.dir, "desktop-profile", "quit-notice-shown");
    app = await launchDesktop(world.dir, []);
    await waitForLive(await mainPage(app));
    expect(await quitMessage(app)).toBe("");
    app = undefined;
    expect(await Bun.file(marker).exists()).toBe(false);

    await world.wire(async (peer, launchId) => {
      const view = await world.view(peer, chat);
      const sent = await peer.command({ ...command("chat.send", { ...chat, generation: view.generation,
        text: "Stay busy", effort: "default" }), serverLaunchId: launchId });
      expect(sent.status).toBe("accepted");
    });
    const query = await world.fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    for (const [shutdown, expected] of [
      [true, ""], [false, "Your agents keep working. Open Lanehouse again to see them."], [false, ""],
    ] as const) {
      app = await launchDesktop(world.dir, []);
      await waitForLive(await mainPage(app));
      expect(await quitMessage(app, shutdown)).toBe(expected);
      app = undefined;
      if (shutdown) expect(await Bun.file(marker).exists()).toBe(false);
      else expect((await stat(marker)).mode & 0o777).toBe(0o600);
      expect(query.closed).toBe(false);
    }
  } finally {
    await app?.close();
    await world.tearDown();
  }
}, 120_000);

test("Quit uses protocol 55 for the activity probe to an older server", async () => {
  await fixture(async ({ open, state }) => {
    const { app } = await open();
    const launch = (await readLiveLaunchState(state))!;
    const ports = await reserveTestPorts();
    const versions: number[] = [];
    const older = Bun.serve({
      hostname: "127.0.0.1", port: ports.range.portBase,
      fetch(request, server) {
        if (request.headers.get("authorization") !== `Bearer ${launch.token}`) return new Response(null, { status: 401 });
        if (server.upgrade(request, { headers: { "sec-websocket-protocol": SUBPROTOCOL } })) return;
        return new Response(null, { status: 400 });
      },
      websocket: {
        message(socket, data) {
          const frame = JSON.parse(String(data));
          if (frame.type !== "hello") return;
          versions.push(frame.version);
          if (frame.version !== 55) return socket.close(1002, "Unsupported protocol version");
          socket.send(JSON.stringify({ type: "chat.activity", active: ["fixture"], unread: [] }));
        },
      },
    });
    try {
      await writeLaunchState(state, { ...launch, url: older.url.href, protocol: 55 });
      expect(await quitMessage(app)).toBe("Your agents keep working. Open Lanehouse again to see them.");
      expect(versions).toEqual([55]);
    } finally {
      await writeLaunchState(state, launch);
      await older.stop(true);
      ports.release();
    }
  });
}, 60_000);

test("Quit gives the one-time fallback when activity cannot be checked", async () => {
  await fixture(async ({ open, state }) => {
    const { app } = await open();
    const launch = (await readLiveLaunchState(state))!;
    try {
      // Only the record changes. The running server still rejects a protocol 55 hello.
      await writeLaunchState(state, { ...launch, protocol: 55 });
      expect(await quitMessage(app)).toBe("Your agents keep working if any are running. Open Lanehouse again to see them.");
      expect((await stat(join(state, "desktop-profile", "quit-notice-shown"))).mode & 0o777).toBe(0o600);
    } finally {
      await writeLaunchState(state, launch);
    }
    const reopened = await open();
    try {
      await writeLaunchState(state, { ...launch, protocol: 55 });
      expect(await quitMessage(reopened.app)).toBe("");
    } finally {
      await writeLaunchState(state, launch);
    }
  });
}, 90_000);

test("only Lanehouse loads in the window and safe links go to the browser", async () => {
  await fixture(async ({ open }) => {
    const { app, page } = await open();
    await app.evaluate(({ shell }) => {
      const links: string[] = [];
      Reflect.set(globalThis, "desktopExternalLinks", links);
      shell.openExternal = async (url: string) => { links.push(url); };
    });
    const home = page.url();
    expect(await page.evaluate(() => typeof Reflect.get(globalThis, "require"))).toBe("undefined");
    await page.evaluate(() => {
      window.open("file:///private/tmp/");
      window.open("https://account:private@example.test/");
      window.open("https://example.test/lanehouse");
      location.assign("https://example.test/other");
    });
    const links = () => app.evaluate((): string[] => Reflect.get(globalThis, "desktopExternalLinks"));
    await eventually(async () => (await links()).length === 2, 5000);
    expect(await links()).toEqual(["https://example.test/lanehouse", "https://example.test/other"]);
    expect(page.url()).toBe(home);
    expect(app.windows()).toHaveLength(1);
    await page.reload();
    await waitForLive(page);
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "Search commands" }).waitFor();
  });
}, 60_000);

test("the page request filter, subframe guard and redirect guard each block a load", async () => {
  await fixture(async ({ open }) => {
    const port = await reserveTestPorts();
    let requests = 0;
    const target = createServer((_request, response) => {
      requests++;
      response.writeHead(200, { "access-control-allow-origin": "*" }).end("fixture");
    });
    try {
      await new Promise<void>((resolve, reject) => {
        target.once("error", reject);
        target.listen(port.range.portBase, "127.0.0.1", resolve);
      });
      const { app, page } = await open();
      const cdp = await page.context().newCDPSession(page);
      // Isolate Electron's guards from the page's own content security policy.
      await cdp.send("Page.setBypassCSP", { enabled: true });
      await page.reload();
      await waitForLive(page);
      const targetUrl = `http://127.0.0.1:${port.range.portBase}/probe`;
      const requested = await page.evaluate(async (url) => {
        try { return (await fetch(url)).ok; } catch { return false; }
      }, targetUrl);
      expect(requested).toBe(false);
      expect(requests).toBe(0);

      const parent = new URL("/fixture-frame", page.url()).href;
      await app.evaluate(({ BrowserWindow }, targetUrl) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const storage = contents.session;
        storage.webRequest.onBeforeRequest(null);
        storage.protocol.handle("http", (request: Request) => {
          const pathname = new URL(request.url).pathname;
          if (pathname === "/fixture-redirect") return Response.redirect(targetUrl);
          if (pathname === "/fixture-frame") return new Response("<!doctype html><iframe title='Fixture frame'></iframe>", {
            headers: { "content-type": "text/html" },
          });
          return storage.fetch(request, { bypassCustomProtocolHandlers: true });
        });
        contents.on("will-redirect", (event: { url: string; defaultPrevented: boolean }) => {
          if (event.url === targetUrl) Reflect.set(globalThis, "desktopRedirectBlocked", event.defaultPrevented);
        });
        contents.on("will-frame-navigate", (event: { url: string; isMainFrame: boolean; defaultPrevented: boolean }) => {
          if (!event.isMainFrame && event.url === targetUrl) Reflect.set(globalThis, "desktopSubframeBlocked", event.defaultPrevented);
        });
      }, targetUrl);
      await page.goto(parent);
      await page.evaluate((url) => {
        const frame = document.querySelector("iframe")!.contentDocument!;
        const link = frame.createElement("a");
        link.href = url;
        link.textContent = "Open fixture target";
        frame.body.append(link);
      }, targetUrl);
      await page.frameLocator("iframe").getByRole("link", { name: "Open fixture target" }).click();
      const subframeBlocked = () => app.evaluate((): boolean | undefined => Reflect.get(globalThis, "desktopSubframeBlocked"));
      expect(await eventually(subframeBlocked, 5000)).toBe(true);
      expect(requests).toBe(0);

      await page.evaluate(() => { location.assign("/fixture-redirect"); });
      const blocked = () => app.evaluate((): boolean | undefined => Reflect.get(globalThis, "desktopRedirectBlocked"));
      expect(await eventually(blocked, 5000)).toBe(true);
      expect(page.url()).toBe(parent);
      expect(requests).toBe(0);
    } finally {
      target.closeAllConnections();
      await new Promise<void>((resolve) => target.close(() => resolve()));
      port.release();
    }
  });
}, 60_000);

test("the window grants only the expected capabilities to its signed-in top frame", async () => {
  await fixture(async ({ open }) => {
    const { app, page } = await open();
    await app.evaluate(({ BrowserWindow, session, systemPreferences }) => {
      const storage = session.fromPartition("persist:lanehouse");
      const install = storage.setPermissionCheckHandler.bind(storage);
      storage.setPermissionCheckHandler = (handler: unknown) => {
        Reflect.set(globalThis, "desktopPermissionCheck", handler);
        install(handler);
      };
      const installRequest = storage.setPermissionRequestHandler.bind(storage);
      storage.setPermissionRequestHandler = (handler: unknown) => {
        Reflect.set(globalThis, "desktopPermissionRequest", handler);
        installRequest(handler);
      };
      const consentRequests: string[] = [];
      Reflect.set(globalThis, "desktopConsentRequests", consentRequests);
      systemPreferences.askForMediaAccess = async (kind: string) => {
        consentRequests.push(kind);
        return true;
      };
      BrowserWindow.getAllWindows()[0].destroy();
    });
    await reconnect(app);
    await waitForLive(await mainPage(app, page));
    const result = await app.evaluate(({ BrowserWindow, Menu }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const testPermission = Reflect.get(globalThis, "desktopPermissionCheck");
      const testRequest = Reflect.get(globalThis, "desktopPermissionRequest");
      const requestingUrl = contents.getURL();
      const origin = new URL(requestingUrl).origin;
      const check = (name: string, mediaType?: string, isMainFrame = true, source = origin) =>
        testPermission(contents, name, source, { requestingUrl, mediaType, isMainFrame });
      const request = (name: string, isMainFrame = true, mediaTypes: string[] = [], url = requestingUrl) =>
        new Promise((resolve) => testRequest(contents, name, resolve, { requestingUrl: url, mediaTypes, isMainFrame }));
      const menus = Menu.getApplicationMenu().items.flatMap((item: { submenu?: { items: { role: string }[] } }) =>
        item.submenu?.items.map(({ role }) => role) || []);
      return Promise.all([request("notifications"), request("notifications", false),
        request("media", true, ["audio"]), request("media", true, ["video"]), request("media", true, ["audio", "video"]),
        request("clipboard-sanitized-write"), request("clipboard-read"),
        request("notifications", true, [], "https://example.test/")]).then((requests) => ({
        permissions: [check("media", "audio"), check("media", "video"), check("display-capture"),
          check("notifications"), check("clipboard-sanitized-write"), check("clipboard-read"),
          check("media", "audio", false), check("media", "audio", true, "https://example.test")],
        menus, requests, consentRequests: Reflect.get(globalThis, "desktopConsentRequests"),
      }));
    });
    expect(result.permissions).toEqual([true, false, false, true, true, false, false, false]);
    expect(result.requests).toEqual([true, false, true, false, false, true, false, false]);
    expect(result.consentRequests).toEqual(["microphone"]);
    expect(result.menus).toEqual(expect.arrayContaining(["copy", "paste", "zoomin", "zoomout", "resetzoom"]));
  });
}, 60_000);

async function startupDiagnostic(executable: string, state: string, message: string, exitCode?: number) {
  const child = Bun.spawn([executable, "--state-dir", state, "--port-base", "0"], {
    cwd: root, env: desktopEnvironment(state), stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  let stderr = "";
  const output = child.stderr.pipeTo(new WritableStream({ write(chunk) { stderr += Buffer.from(chunk).toString(); } }));
  try {
    await eventually(() => stderr.includes(message) || undefined, 8000);
    if (exitCode !== undefined) {
      expect(await eventually(() => child.exitCode ?? undefined, 3000)).toBe(exitCode);
      expect(stderr).not.toContain("Unhandled");
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
    await output;
  }
}

for (const [field, problem] of [["bun", "missing Bun"], ["root", "a moved checkout"]] as const) {
  test(`startup explains how to fix ${problem}`, async () => {
    const scratch = await mkdtemp("/tmp/lh-desktop-diagnostic-");
    try {
      const preview = join(scratch, "Lanehouse Preview.app");
      expect(Bun.spawnSync(["ditto", bundle, preview]).exitCode).toBe(0);
      const config = join(preview, "Contents/Resources/app/preview.json");
      const missing = join(scratch, "absent");
      if (field === "root") await mkdir(missing);
      await Bun.write(config, JSON.stringify({ ...await Bun.file(config).json(), [field]: missing }));
      expect(Bun.spawnSync(["codesign", "--force", "--sign", "-", preview]).exitCode).toBe(0);
      await startupDiagnostic(join(preview, "Contents/MacOS/Lanehouse Preview"), join(scratch, "state"),
        "Run scripts/install-desktop.ts again from the checkout.");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }, 35_000);
}

test("startup reports a nonprivate state folder and exits with status one", async () => {
  const scratch = await mkdtemp("/tmp/lh-desktop-private-");
  try {
    const state = join(scratch, "state");
    await mkdir(state);
    await chmod(state, 0o755);
    await startupDiagnostic(electron, state, "Make the Lanehouse state folder and desktop profile private", 1);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 20_000);

type InstallerResult = { exitCode: number; stderr: Buffer };

async function withInstallerFixture(run: (scratch: string, invoke: (...args: string[]) => InstallerResult) => Promise<void>) {
  const scratch = await mkdtemp("/tmp/lh-desktop-installer-");
  try {
    for (const dir of ["scripts", "packages", "apps/server/src", ".develop/electron"]) await mkdir(join(scratch, dir), { recursive: true });
    for (const file of ["scripts/install-desktop.ts", "scripts/download-verified.ts", "scripts/desktop-bundle.ts", "packages/bun-version.ts", "packages/bun-runtime.ts", "package.json",
      "apps/server/src/state.ts", "apps/server/src/owner.ts"]) {
      await copyFile(join(root, file), join(scratch, file));
    }
    await run(scratch, (...args) => Bun.spawnSync([process.execPath, "--no-env-file", "scripts/install-desktop.ts", ...args], {
      cwd: scratch, env: desktopEnvironment(scratch), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("the installer removes a wrong-checksum archive before unpacking", async () => {
  await withInstallerFixture(async (scratch, invoke) => {
    const archive = Bun.file(join(scratch, cachedElectron));
    await Bun.write(archive, "invalid cached Electron archive");
    const result = invoke("--output", "preview.app");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Electron's archive does not match the published SHA-256");
    expect(await archive.exists()).toBe(false);
    expect(await Bun.file(join(scratch, "preview.app/Contents/Info.plist")).exists()).toBe(false);
  });
});

test("the installer blocks a running checkout and ignores the record of a server that has gone", async () => {
  await withInstallerFixture(async (scratch, invoke) => {
    const state = join(scratch, ".lanehouse");
    await mkdir(state, { mode: 0o700 });
    const launch = { pid: process.pid, version: "0.1.0" as const, token: "d".repeat(43), url: "http://127.0.0.1:47283/" };
    const archive = Bun.file(join(scratch, cachedElectron));
    await Bun.write(archive, "invalid cached Electron archive");
    const release = acquireLaunchLock(state);
    try {
      for (const checkout of [await realpath(scratch), undefined]) {
        await writeLaunchState(state, { ...launch, checkout });
        const stopped = invoke();
        expect(stopped.exitCode).toBe(1);
        expect(stopped.stderr.toString().trim())
          .toBe("Stop the running Lanehouse server before building Lanehouse Preview. See “Stop the server” in docs/usage.md.");
        expect(await archive.exists()).toBe(true);
      }
      expect(invoke("--output", "scratch.app").stderr.toString()).toContain("Electron's archive does not match the published SHA-256");
      await writeLaunchState(state, { ...launch, checkout: "/another-checkout" });
      await Bun.write(archive, "invalid cached Electron archive");
      expect(invoke().stderr.toString()).toContain("Electron's archive does not match the published SHA-256");
    } finally {
      release();
    }
    // After a crash the record stays, and its number can belong to any other program.
    await writeLaunchState(state, { ...launch, checkout: await realpath(scratch) });
    await Bun.write(archive, "invalid cached Electron archive");
    expect(invoke().stderr.toString()).toContain("Electron's archive does not match the published SHA-256");
  });
});

test("the installer refuses writable-by-others and symlinked default Applications folders", async () => {
  await withInstallerFixture(async (scratch, invoke) => {
    const parent = join(scratch, "Applications");
    const alternate = join(scratch, "elsewhere");
    const archive = Bun.file(join(scratch, cachedElectron));
    await Bun.write(archive, "invalid cached Electron archive");
    await mkdir(parent);
    await chmod(parent, 0o775);
    const expected = "Use a real, user-owned Applications folder that only you can write";
    expect(invoke().stderr.toString()).toContain(expected);
    expect(invoke("uninstall").stderr.toString()).toContain(expected);
    await rm(parent, { recursive: true });
    await mkdir(alternate);
    await symlink(alternate, parent);
    expect(invoke().stderr.toString()).toContain(expected);
    expect(invoke("uninstall").stderr.toString()).toContain(expected);
    expect(await readdir(alternate)).toEqual([]);
    expect(await archive.exists()).toBe(true);
  });
});

test("the installer keeps unrelated directories and does not follow an app symlink", async () => {
  const scratch = await mkdtemp("/tmp/lh-desktop-foreign-");
  const target = join(scratch, "Other.app");
  try {
    await mkdir(target);
    const note = join(target, "keep");
    await Bun.write(note, "another app");
    const alias = join(scratch, "Alias.app");
    await symlink(target, alias);
    for (const args of [["--output", target], ["uninstall", "--output", target], ["uninstall", "--output", alias]]) {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/install-desktop.ts", ...args], { cwd: root });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("Lanehouse kept the existing app");
      expect(await Bun.file(note).text()).toBe("another app");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 20_000);

test("the installer uninstalls its own signed app and keeps neighboring state", async () => {
  const scratch = await mkdtemp("/tmp/lh-desktop-uninstall-");
  try {
    const app = join(scratch, "Lanehouse Preview.app");
    expect(Bun.spawnSync(["ditto", bundle, app]).exitCode).toBe(0);
    const state = join(scratch, "sample-state");
    await Bun.write(state, "scratch data");
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/install-desktop.ts", "uninstall", "--output", app], { cwd: root });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(attempt === 0 ? `Removed ${app}` : `No Lanehouse Preview app at ${app}.`);
      expect(await readdir(scratch)).toEqual(["sample-state"]);
      expect(await Bun.file(state).text()).toBe("scratch data");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 25_000);

test("the installer replaces its own app with a newly signed bundle", async () => {
  const scratch = await mkdtemp("/tmp/lh-desktop-replace-");
  try {
    expect(await Bun.file(join(root, cachedElectron)).exists()).toBe(true);
    const app = join(scratch, "Lanehouse Preview.app");
    const home = join(scratch, "home");
    await mkdir(home, { mode: 0o700 });
    expect(Bun.spawnSync(["ditto", bundle, app]).exitCode).toBe(0);
    const previous = await stat(app);
    const old = join(app, "Contents/Resources/old-build");
    await writeFile(old, "old build");
    const result = Bun.spawn([process.execPath, "--no-env-file", "scripts/install-desktop.ts", "--output", app], {
      cwd: root, env: desktopEnvironment(home), stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([result.exited, new Response(result.stdout).text(), new Response(result.stderr).text()]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect((await stat(app)).ino).not.toBe(previous.ino);
    expect(await Bun.file(old).exists()).toBe(false);
    expect((await readdir(scratch)).sort()).toEqual(["Lanehouse Preview.app", "home"]);
    expect(Bun.spawnSync(["codesign", "--verify", "--deep", "--strict", app]).exitCode).toBe(0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}, 120_000);
