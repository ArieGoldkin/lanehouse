import { homedir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

type Installation = {
  label: string;
  executablePath?: string;
  channel?: string;
};

function cachedHeadlessShells(): Installation[] {
  const { PLAYWRIGHT_BROWSERS_PATH, XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
  if (PLAYWRIGHT_BROWSERS_PATH === "0") return [];
  const home = homedir();
  const cache = process.platform === "darwin" ? join(home, "Library", "Caches")
    : process.platform === "win32" ? LOCALAPPDATA ?? join(home, "AppData", "Local")
    : XDG_CACHE_HOME ?? join(home, ".cache");
  const root = PLAYWRIGHT_BROWSERS_PATH || join(cache, "ms-playwright");
  try {
    const matches = new Bun.Glob("chromium_headless_shell-*/chrome-headless-shell-*/chrome-headless-shell{,.exe}");
    return [...matches.scanSync({ cwd: root, absolute: true })]
      .sort((first, second) => second.localeCompare(first, undefined, { numeric: true }))
      .map((executablePath) => ({ label: "cached Chromium headless shell", executablePath }));
  } catch {
    return [];
  }
}

export async function launchHeadlessBrowser() {
  const override = process.env.LANEHOUSE_SMOKE_BROWSER;
  const installations: Installation[] = override ? [{ label: "LANEHOUSE_SMOKE_BROWSER", executablePath: override }] : [
    { label: "Playwright's installed Chromium" },
    ...cachedHeadlessShells(),
    ...["chromium", "chromium-browser"].flatMap((label) => {
      const executablePath = Bun.which(label);
      return executablePath ? [{ label, executablePath }] : [];
    }),
    { label: "the system-installed browser", channel: "chrome" },
  ];
  for (const { label, executablePath, channel } of installations) {
    try {
      const browser = await chromium.launch({ executablePath, channel, headless: true, timeout: 10_000 });
      console.log(`Headless browser: ${label}`);
      return browser;
    } catch {
      // Keep looking for a usable installation without downloading a browser.
    }
  }
}
