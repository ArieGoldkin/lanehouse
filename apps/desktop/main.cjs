const { app, BrowserWindow, dialog, Menu, nativeTheme, powerMonitor, session, shell, systemPreferences } = require("electron");
const { execFile } = require("node:child_process");
const { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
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
const hidden = process.env.LANEHOUSE_DESKTOP_HIDDEN === "1";
function tell(message) {
  if (hidden) console.error(message);
  else dialog.showErrorBox("Lanehouse Preview", message);
}
try {
  for (const directory of [state, profile]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw new Error();
  }
} catch {
  tell(`Make the Lanehouse state folder and desktop profile private (mode 0700): ${state}`);
  process.exit(1);
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);

if (hidden) {
  dialog.showMessageBox = async ({ cancelId }) => ({ response: cancelId ?? 0 });
  systemPreferences.askForMediaAccess = async () => false;
}
const preview = app.isPackaged ? require("./preview.json") : undefined;
const checkout = preview?.root ?? resolve(__dirname, "../..");
const bun = preview?.bun ?? (process.env.LANEHOUSE_DESKTOP_BUN || "bun");
const bunArgs = preview?.bunArgs ?? require("../../packages/bun-runtime.ts").BUN_RUNTIME_ARGS;
const appPath = "/lanehouse/";
const proofHeader = "x-lanehouse-page-proof";
const proofKey = "lanehouse.page-proof";
const run = promisify(execFile);
const pageStatus = new WeakMap();
let window;
let opening;
let quitting = false;
let checkingQuit = false;

async function broker(action, ...args) {
  const reinstall = "Run scripts/install-desktop.ts again from the checkout.";
  const helper = join(checkout, "apps/desktop/launch.ts");
  if (!existsSync(helper)) throw new Error(reinstall);
  const { stdout } = await run(bun, [...bunArgs, helper, state, action, ...args], {
    cwd: checkout, timeout: action === "locate" ? 64_000 : 24_000, maxBuffer: 8192,
  }).catch((error) => {
    throw new Error(error.code === "ENOENT" || error.code === "EACCES" ? reinstall :
      "The Lanehouse Bun launcher did not complete. Choose Reload or Reconnect to try again.");
  });
  const result = JSON.parse(stdout);
  if (result.error) throw new Error(result.error);
  return result;
}

async function signIn(view, origin, storage, signal) {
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
  signal.throwIfAborted();
  const reply = await storage.fetch(origin + appPath + "session", {
    method: "POST", redirect: "error", credentials: "include", signal,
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
}
function restrictRequests(storage, origin) {
  const socketOrigin = origin.replace(/^http:/, "ws:");
  storage.webRequest.onBeforeRequest(({ url }, callback) => {
    callback({ cancel: !url.startsWith(origin + "/") && !url.startsWith(socketOrigin + "/") && !url.startsWith("data:") });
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
      void systemPreferences.askForMediaAccess("microphone").then(callback, () => callback(false));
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

async function openWindow(origin, previousAddress, startingBounds) {
  const storage = session.fromPartition("persist:lanehouse");
  await storage.setProxy({ mode: "direct" });
  const view = new BrowserWindow({
    title: "Lanehouse Preview", ...(window?.getNormalBounds() ?? startingBounds() ?? windowSize()), show: false,
    webPreferences: { session: storage, nodeIntegration: false, contextIsolation: true, sandbox: true, devTools: false },
  });
  if (hidden) view.show = () => {};
  const contents = view.webContents;
  contents.on("did-navigate", (_event, _url, status) => pageStatus.set(contents, status));
  view.on("close", () => {
    const { width, height } = view.getNormalBounds();
    writeFileSync(join(profile, "window-size.json"), JSON.stringify({ width, height }), { mode: 0o600 });
  });
  view.on("closed", () => { if (window === view) window = undefined; });
  const abort = new AbortController();
  const crashMessage = "The Lanehouse window closed unexpectedly. Choose Reload or Reconnect.";
  view.webContents.on("render-process-gone", () => {
    if (window === view) {
      view.destroy();
      tell(crashMessage);
    } else abort.abort(new Error(crashMessage));
  });
  guard(view, origin);
  restrictRequests(storage, origin);
  permissions(view, origin, storage);
  const timer = setTimeout(() => abort.abort(new Error("Lanehouse timed out opening the page. Choose Reload or Reconnect to try again.")), 20_000);
  try {
    await Promise.race([
      signIn(view, origin, storage, abort.signal).then(() => view.loadURL(origin + appPath + (previousAddress?.hash ?? ""))),
      new Promise((_, reject) => abort.signal.addEventListener("abort", () => reject(abort.signal.reason), { once: true })),
    ]);
    view.webContents.navigationHistory.clear();
    const bounds = startingBounds();
    if (bounds) view.setBounds(bounds);
    view.show();
    const previous = window;
    window = view;
    previous?.close();
  } catch (error) {
    if (!view.isDestroyed()) view.destroy();
    if (window && previousAddress) {
      restrictRequests(storage, previousAddress.origin);
      permissions(window, previousAddress.origin, storage);
    }
    throw abort.signal.reason ?? error;
  } finally {
    clearTimeout(timer);
  }
}

function showStartingWindow() {
  const page = readFileSync(join(__dirname, "starting.html"), "utf8");
  const view = new BrowserWindow({
    title: "Lanehouse Preview", ...windowSize(), show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1b1d24" : "#fbfbfd",
    webPreferences: { partition: "lanehouse-starting", javascript: false, sandbox: true },
  });
  if (!hidden) view.once("ready-to-show", () => view.show());
  view.webContents.on("will-navigate", (event) => event.preventDefault());
  void view.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page)).catch(() => {});
  return view;
}

function reconnect() {
  if (opening) return opening;
  let starting;
  const timer = setTimeout(() => { if (!window) starting = showStartingWindow(); }, 300);
  const startingBounds = () => starting && !starting.isDestroyed() ? starting.getBounds() : undefined;
  const dismiss = () => {
    clearTimeout(timer);
    if (starting && !starting.isDestroyed()) starting.destroy();
  };
  const ports = ["port-base", "port-limit"].flatMap((name) => values[name] ? ["--" + name, values[name]] : []);
  opening = broker("locate", ...ports).then(async ({ origin, updateRequired }) => {
    if (updateRequired) {
      dismiss();
      const { response } = await dialog.showMessageBox({ type: "warning", buttons: ["Update", "Cancel"], defaultId: 1, cancelId: 1,
        message: "Lanehouse needs to update your data for this version. Older versions cannot open it afterwards." });
      if (response !== 0) return;
      if (!window) starting = showStartingWindow();
      ({ origin } = await broker("locate", ...ports, "--desktop-update", "approved"));
    }
    const contents = window?.webContents;
    const address = URL.parse(contents?.getURL() ?? "");
    if (address?.origin === origin && address.pathname === appPath && !contents.isCrashed() && pageStatus.get(contents) !== 401) {
      contents.reload();
    }
    else return openWindow(origin, address, startingBounds);
  }).then(dismiss, (error) => { dismiss(); tell(error.message); }).finally(() => { opening = undefined; });
  return opening;
}

function activate() {
  if (!window) void reconnect();
  else window.show();
}

async function noticeOnQuit(marker) {
  const { working } = await broker("working").catch(() => ({}));
  if (working === false || quitting) return;
  const message = working ? "Your agents keep working. Open Lanehouse again to see them." :
    "Your agents keep working if any are running. Open Lanehouse again to see them.";
  await dialog.showMessageBox({ type: "info", message });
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
  powerMonitor.on("shutdown", () => { quitting = true; });
  if (hidden) await app.dock?.hide();
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" },
    { label: "File", submenu: [{ id: "reconnect", label: "Reload or Reconnect", accelerator: "Command+R", click: reconnect }, { role: "close" }] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }] },
  ]));
  await reconnect();
});
