const { app, BrowserWindow, dialog, Menu, session, shell, systemPreferences } = require("electron");
const { execFile } = require("node:child_process");
const { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require("node:fs");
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
const preview = app.isPackaged ? require("./preview.json") : undefined;
const bun = preview?.bun ?? (process.env.LANEHOUSE_DESKTOP_BUN || "bun");
const appPath = "/lanehouse/";
const proofHeader = "x-lanehouse-page-proof";
const proofKey = "lanehouse.page-proof";
const run = promisify(execFile);
let window;
let opening;
let quitting = false;
let checkingQuit = false;

async function broker(action, ...args) {
  const helper = realpathSync(preview ? join(preview.root, "apps/desktop/launch.ts") : join(__dirname, "launch.ts"));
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

function guard(view, origin, storage) {
  const contents = view.webContents;
  const allowed = (address) => address.startsWith(origin + "/");
  const external = (address) => {
    if (!URL.canParse(address)) return;
    const url = new URL(address);
    if (url.origin !== origin && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      void shell.openExternal(url.href).catch(() => {});
    }
  };
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame && allowed(event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && event.initiator === contents.mainFrame) external(event.url);
  });
  contents.on("will-redirect", (event) => {
    if (!event.isMainFrame || !allowed(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: "deny" };
  });
  const socketOrigin = origin.replace(/^http:/, "ws:");
  storage.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !allowed(url) && !url.startsWith(socketOrigin + "/") && !url.startsWith("data:") });
  });
}

function permissions(view, origin, storage) {
  const permits = (sender, name, details, audioOnly) => {
    if (view.isDestroyed() || sender !== view.webContents || !details.isMainFrame ||
        sender.getURL().split(/[?#]/)[0] !== origin + appPath ||
        (details.requestingUrl && !details.requestingUrl.startsWith(origin + appPath))) return false;
    return name === "notifications" || name === "clipboard-sanitized-write" || (name === "media" && audioOnly);
  };
  storage.setPermissionCheckHandler((sender, name, requestingOrigin, details) =>
    requestingOrigin === origin && permits(sender, name, details, details.mediaType === "audio"));
  storage.setPermissionRequestHandler((sender, name, callback, details) => {
    const audioOnly = details.mediaTypes?.length === 1 && details.mediaTypes[0] === "audio";
    const allowed = permits(sender, name, details, audioOnly);
    if (allowed && name === "media") {
      if (hidden) callback(false);
      else void systemPreferences.askForMediaAccess("microphone").then(callback, () => callback(false));
    } else callback(allowed);
  });
}

function windowSize() {
  try {
    const { width, height } = JSON.parse(readFileSync(join(profile, "window-size.json"), "utf8"));
    if (Number.isInteger(width) && width >= 400 && Number.isInteger(height) && height >= 300) return { width, height };
  } catch {}
  return { width: 1200, height: 820 };
}

async function openWindow(hash) {
  const ports = ["port-base", "port-limit"].flatMap((name) => values[name] ? ["--" + name, values[name]] : []);
  const { origin } = await broker("locate", ...ports);
  const storage = session.fromPartition("persist:lanehouse");
  await storage.setProxy({ mode: "direct" });
  const view = window = new BrowserWindow({
    title: "Lanehouse Preview", ...windowSize(), show: false,
    webPreferences: { session: storage, nodeIntegration: false, contextIsolation: true, sandbox: true, devTools: false },
  });
  view.on("close", () => {
    const { width, height } = view.getNormalBounds();
    writeFileSync(join(profile, "window-size.json"), JSON.stringify({ width, height }), { mode: 0o600 });
  });
  view.on("closed", () => { if (window === view) window = undefined; });
  view.webContents.on("render-process-gone", () => {
    view.destroy();
    if (!hidden) dialog.showErrorBox("Lanehouse Preview", "The window closed unexpectedly. Choose File → Reload or Reconnect.");
  });
  guard(view, origin, storage);
  permissions(view, origin, storage);
  try {
    await signIn(view, origin, storage);
    await view.loadURL(origin + appPath + hash);
    view.webContents.navigationHistory.clear();
    if (!hidden) view.show();
  } catch {
    view.destroy();
    throw new Error("Lanehouse could not open the signed-in page.");
  }
}

function reconnect() {
  if (opening) return opening;
  const address = window?.webContents.getURL();
  const hash = address && URL.canParse(address) ? new URL(address).hash : "";
  window?.close();
  opening = openWindow(hash).catch((error) => {
    if (hidden) console.error(error.message);
    else dialog.showErrorBox("Lanehouse Preview", error.message);
  }).finally(() => { opening = undefined; });
  return opening;
}

function activate() {
  if (!window) void reconnect();
  else if (!hidden && !opening) window.show();
}

async function noticeOnQuit(marker) {
  const { working } = await broker("working").catch(() => ({}));
  if (!working) return;
  const message = "Your agents keep working. Open Lanehouse again to see them.";
  if (!hidden) await dialog.showMessageBox({ type: "info", message });
  writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
}

const marker = join(profile, "quit-notice-shown");
app.on("before-quit", (event) => {
  if (quitting || existsSync(marker)) return;
  event.preventDefault();
  if (checkingQuit) return;
  checkingQuit = true;
  void noticeOnQuit(marker).catch(() => {}).finally(() => {
    quitting = true;
    app.quit();
  });
});

app.on("window-all-closed", () => {});
app.on("activate", activate);
app.on("second-instance", activate);
if (!app.requestSingleInstanceLock()) app.exit();
app.whenReady().then(async () => {
  if (hidden) await app.dock?.hide();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" },
    { label: "File", submenu: [{ id: "reconnect", label: "Reload or Reconnect", accelerator: "Command+R", click: reconnect }, { role: "close" }] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }] },
  ]));
  await reconnect();
});
