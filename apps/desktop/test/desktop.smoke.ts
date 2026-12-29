import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { _electron, type ElectronApplication } from "../../web/node_modules/playwright-core/index.js";
import { assertCleanAddress, waitForLive } from "../../web/test/browser-fixture.ts";
import { stopHolder } from "../../server/src/holder-stop.ts";
import { readLiveLaunchState } from "../../server/src/state.ts";
import { reserveTestPorts } from "../../server/test/ports.ts";
import { eventually } from "../../server/test/real-terminal-fixture.ts";

const root = resolve(import.meta.dir, "../../..");
const desktop = join(root, "apps/desktop");
const electron = join(desktop, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");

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
  const args = ["--state-dir", state, "--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit)];
  const env = { HOME: state, ZDOTDIR: state, PATH: process.env.PATH!, LANEHOUSE_DESKTOP_HIDDEN: "1",
    LANEHOUSE_DESKTOP_BUN: process.execPath };
  let desktopApp: ElectronApplication | undefined;
  let server: Bun.Subprocess | undefined;
  return {
    state,
    async startServer() {
      server = Bun.spawn([process.execPath, "--no-env-file", "apps/server/src/bin.ts", "--no-open", ...args], {
        cwd: root, env, stdout: "ignore", stderr: "inherit",
      });
      return eventually(() => readLiveLaunchState(state), 25_000);
    },
    async open() {
      desktopApp = await _electron.launch({ executablePath: electron, args: [desktop, ...args], cwd: root, env });
      const page = await desktopApp.firstWindow();
      await waitForLive(page);
      await page.locator("[data-home]").waitFor();
      await assertCleanAddress(page);
      expect(await desktopApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((win: { isVisible(): boolean }) => win.isVisible()))).toBe(false);
      return { page, app: desktopApp };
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
      return contents.navigationHistory.getAllEntries().some(({ url }: { url: string }) =>
        new URL(url).pathname.startsWith("/pair"));
    })).toBe(false);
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
