const { app, BrowserWindow, dialog, session } = require("electron");
const { execFile } = require("node:child_process");
const { lstatSync, mkdirSync, realpathSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { homedir } = require("node:os");
const { promisify, parseArgs } = require("node:util");

process.umask(0o077);
const { values } = parseArgs({ args: process.argv.slice(1), strict: false, allowPositionals: true, options: {
  "state-dir": { type: "string", default: join(homedir(), ".lanehouse") },
  "port-base": { type: "string" }, "port-limit": { type: "string" },
} });
const state = resolve(values["state-dir"]);
const profile = join(state, "desktop-profile");
for (const directory of [state, profile]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) {
    throw new Error("Lanehouse needs a private state directory and desktop profile (mode 0700).");
  }
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);

const hidden = process.env.LANEHOUSE_DESKTOP_HIDDEN === "1";
const bun = app.isPackaged ? join(process.resourcesPath, "bun") : process.env.LANEHOUSE_DESKTOP_BUN || "bun";
const appPath = "/lanehouse/";
const proofHeader = "x-lanehouse-page-proof";
const proofKey = "lanehouse.page-proof";
const run = promisify(execFile);

async function broker(action, ...args) {
  const helper = realpathSync(join(__dirname, "launch.ts"));
  const { stdout } = await run(bun, ["--no-env-file", helper, state, action, ...args], {
    timeout: 24_000, maxBuffer: 8192,
    env: { ...process.env, NO_PROXY: [process.env.NO_PROXY, "127.0.0.1"].filter(Boolean).join(",") },
  }).catch(() => { throw new Error("Could not run the Lanehouse Bun launcher."); });
  const result = JSON.parse(stdout);
  if (result.error) throw new Error(result.error);
  return result;
}

async function signIn(view, origin, storage) {
  await view.loadURL(origin + appPath + "signed-out");
  const status = await view.webContents.executeJavaScript(`
    fetch(${JSON.stringify(appPath + "session")}, {
      method: "POST", redirect: "error", credentials: "same-origin",
      headers: { ${JSON.stringify(proofHeader)}: localStorage.getItem(${JSON.stringify(proofKey)}) || "" }
    }).then(response => response.status)
  `);
  if (status === 200) return;
  if (status !== 401) throw new Error("The Lanehouse server could not check the sign-in.");
  const { code } = await broker("pair", origin);
  const reply = await storage.fetch(origin + appPath + "session", {
    method: "POST", redirect: "error", credentials: "include",
    headers: { origin, authorization: `Bearer ${code}` },
  });
  const proof = reply.headers.get(proofHeader);
  if (reply.status !== 204 || !/^[A-Za-z0-9_-]{43}$/.test(proof ?? "")) {
    throw new Error("Lanehouse could not sign in this window.");
  }
  await view.webContents.executeJavaScript(`localStorage.setItem(${JSON.stringify(proofKey)}, ${JSON.stringify(proof)})`);
  await storage.cookies.flushStore();
}

function guard(view, origin) {
  const contents = view.webContents;
  const allowed = (address) => URL.canParse(address) && new URL(address).origin === origin;
  const check = (event) => {
    if (!event.isMainFrame || !allowed(event.url)) event.preventDefault();
  };
  contents.on("will-frame-navigate", check);
  contents.on("will-redirect", check);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

async function openWindow() {
  const ports = ["port-base", "port-limit"].flatMap((name) => values[name] ? ["--" + name, values[name]] : []);
  const { origin } = await broker("locate", ...ports);
  const storage = session.fromPartition("persist:lanehouse");
  await storage.setProxy({ mode: "direct" });
  storage.setPermissionCheckHandler(() => false);
  storage.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const view = new BrowserWindow({
    title: "Lanehouse Preview", width: 1200, height: 820, show: false,
    webPreferences: { session: storage, nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  guard(view, origin);
  try {
    await signIn(view, origin, storage);
    await view.loadURL(origin + appPath);
    view.webContents.navigationHistory.clear();
    if (!hidden) view.show();
  } catch {
    view.destroy();
    throw new Error("Lanehouse could not open the signed-in page.");
  }
}

app.whenReady().then(async () => {
  if (hidden) await app.dock?.hide();
  await openWindow();
}).catch((error) => {
  if (hidden) console.error(error.message);
  else dialog.showErrorBox("Lanehouse Preview", error.message);
  app.exit(1);
});
