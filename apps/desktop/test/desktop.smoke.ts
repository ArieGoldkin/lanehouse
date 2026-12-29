import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { _electron, type ElectronApplication, type Page } from "../../web/node_modules/playwright-core/index.js";
import { BROWSER_SESSION_PATH } from "../../../packages/contracts/src/index.ts";
import { assertCleanAddress, createSession, openSettings, waitForLive, visible } from "../../web/test/browser-fixture.ts";
import { stopHolder } from "../../server/src/holder-stop.ts";
import { readLiveLaunchState, writeLaunchState } from "../../server/src/state.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { eventually } from "../../server/test/real-terminal-fixture.ts";
import { HolderClient, readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { LaneWorld } from "../../server/test/lane-fixture.ts";
import { command } from "../../server/test/wire-client.ts";

const root = resolve(import.meta.dir, "../../..");
const bundle = resolve(process.env.LANEHOUSE_DESKTOP_BUNDLE ?? join(root, ".develop/Lanehouse Preview.app"));
const electron = join(bundle, "Contents/MacOS/Lanehouse Preview");

type LaunchOptions = { cwd?: string; env?: Record<string, string> };

function launchDesktop(state: string, args: string[], { cwd = root, env }: LaunchOptions = {}) {
  return _electron.launch({
    executablePath: electron, args: ["--state-dir", state, ...args], cwd,
    env: { HOME: state, ZDOTDIR: state, PATH: process.env.PATH!, LANEHOUSE_DESKTOP_HIDDEN: "1",
      LANEHOUSE_DESKTOP_BUN: process.execPath, ...env },
  });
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
    async startServer() {
      server = Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/bin.ts", "--no-open", "--state-dir", state, ...args], {
        cwd: root, env, stdout: "ignore", stderr: "inherit",
      });
      return eventually(() => readLiveLaunchState(state), 25_000);
    },
    async open(options?: LaunchOptions) {
      desktopApp = await launchDesktop(state, args, options);
      const page = await desktopApp.firstWindow();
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
          await eventually(async () => !(await readLiveLaunchState(state)), 10_000);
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

test("a hidden window reuses the running Lanehouse owner", async () => {
  await fixture(async ({ open, startServer, state }) => {
    const owner = await startServer();
    await open();
    expect((await readLiveLaunchState(state))?.pid).toBe(owner.pid);
  });
}, 60_000);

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
    const page = await app.firstWindow();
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

test("a stalled or crashed replacement keeps the old window and allows a retry", async () => {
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
    const reopenedWindow = app.waitForEvent("window");
    await reconnect(app);
    await waitForLive(await reopenedWindow);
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
    await eventually(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length === 0), 10_000);
    expect((await readLiveLaunchState(state))?.pid).toBe(owner.pid);
    process.kill(owner.pid, "SIGKILL");
    await eventually(async () => !(await readLiveLaunchState(state)), 10_000);
    const recoveredWindow = app.waitForEvent("window");
    await reconnect(app);
    await waitForLive(await recoveredWindow);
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
    await waitForLive(await app.firstWindow());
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
      await waitForLive(await app.firstWindow());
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

test("the page request filter and the redirect guard each block a load", async () => {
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

      const home = page.url();
      await app.evaluate(({ BrowserWindow }, targetUrl) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        const storage = contents.session;
        storage.webRequest.onBeforeRequest(null);
        storage.protocol.handle("http", (request: Request) => {
          if (new URL(request.url).pathname === "/fixture-redirect") return Response.redirect(targetUrl);
          return storage.fetch(request, { bypassCustomProtocolHandlers: true });
        });
        contents.on("will-redirect", (event: { url: string; defaultPrevented: boolean }) => {
          if (event.url === targetUrl) Reflect.set(globalThis, "desktopRedirectBlocked", event.defaultPrevented);
        });
      }, targetUrl);
      await page.evaluate(() => { location.assign("/fixture-redirect"); });
      const blocked = () => app.evaluate((): boolean | undefined => Reflect.get(globalThis, "desktopRedirectBlocked"));
      expect(await eventually(blocked, 5000)).toBe(true);
      expect(page.url()).toBe(home);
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
    const { app } = await open();
    await app.evaluate(({ BrowserWindow, session }) => {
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
      BrowserWindow.getAllWindows()[0].destroy();
    });
    const newWindow = app.waitForEvent("window");
    await reconnect(app);
    await waitForLive(await newWindow);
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
        request("media", true, ["video"]), request("clipboard-sanitized-write"), request("clipboard-read"),
        request("notifications", true, [], "https://example.test/")]).then((requests) => ({
        permissions: [check("media", "audio"), check("media", "video"), check("display-capture"),
          check("notifications"), check("clipboard-sanitized-write"), check("clipboard-read"),
          check("media", "audio", false), check("media", "audio", true, "https://example.test")],
        menus, requests,
      }));
    });
    expect(result.permissions).toEqual([true, false, false, true, true, false, false, false]);
    expect(result.requests).toEqual([true, false, false, true, false, false]);
    expect(result.menus).toEqual(expect.arrayContaining(["copy", "paste", "zoomin", "zoomout", "resetzoom"]));
  });
}, 60_000);

test("the installer removes a wrong-checksum archive before unpacking", async () => {
  const scratch = await mkdtemp("/tmp/lh-desktop-checksum-");
  try {
    for (const dir of ["scripts", "packages", ".develop/electron"]) await mkdir(join(scratch, dir), { recursive: true });
    for (const file of ["scripts/install-desktop.ts", "packages/bun-version.ts", "package.json"]) {
      await copyFile(join(root, file), join(scratch, file));
    }
    const archive = Bun.file(join(scratch, ".develop/electron/electron-v45.8.2-darwin-arm64.zip"));
    await Bun.write(archive, "invalid cached Electron archive");
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/install-desktop.ts"], { cwd: scratch });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("Electron's archive does not match the published SHA-256");
    expect(await archive.exists()).toBe(false);
    expect(await Bun.file(join(scratch, ".develop/Lanehouse Preview.app/Contents/Info.plist")).exists()).toBe(false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
