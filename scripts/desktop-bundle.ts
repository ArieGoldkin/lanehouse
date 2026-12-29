import { execFileSync } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { BUN_RUNTIME_ARGS } from "../packages/bun-runtime.ts";

export const ELECTRON_VERSION = "45.8.2";
export const ELECTRON_SHA256 = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
export const appName = "Lanehouse Preview";
export const ownerFile = "Contents/Resources/desktop-install-owner";
export const bundledFiles = {
  "apps/desktop/main.cjs": "Contents/Resources/app/main.cjs",
  "apps/desktop/starting.html": "Contents/Resources/app/starting.html",
  "scripts/Lanehouse.icns": "Contents/Resources/electron.icns",
};
export const plistEntries = {
  CFBundleIdentifier: "com.lanehouse.desktop.preview",
  CFBundleExecutable: appName,
  CFBundleName: appName,
  CFBundleDisplayName: appName,
  NSMicrophoneUsageDescription: "Lanehouse uses your microphone when you dictate a message.",
};
export const removedPlistEntries = ["NSCameraUsageDescription", "NSBluetoothAlwaysUsageDescription", "NSBluetoothPeripheralUsageDescription"];

export function appMetadata(root: string, bun = Bun.which("bun") ?? process.execPath) {
  return {
    "package.json": JSON.stringify({ name: "lanehouse-preview", main: "main.cjs" }),
    "preview.json": JSON.stringify({ root, bun, bunArgs: BUN_RUNTIME_ARGS }),
  };
}

export function userDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry?.isDirectory() && entry.uid === process.getuid?.() && (entry.mode & 0o022) === 0;
}

export async function ownedApp(path: string, root: string) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current) return;
  const refuse = () => new Error(`Lanehouse kept the existing app at ${path}. Choose another location or move it aside.`);
  if (!userDirectory(path) || !["Contents", "Contents/Resources"].every((part) => userDirectory(join(path, part)))) throw refuse();
  const marker = await open(join(path, ownerFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw refuse(); });
  try {
    const info = await marker.stat();
    if (!info.isFile() || info.uid !== current.uid || info.nlink !== 1 ||
        info.size !== Buffer.byteLength(root) || await marker.readFile("utf8") !== root) throw refuse();
  } finally {
    await marker.close();
  }
  const latest = lstatSync(path, { throwIfNoEntry: false });
  if (latest?.dev !== current.dev || latest.ino !== current.ino) throw refuse();
  return current;
}

async function readBundleFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Invalid desktop bundle file");
    return await file.readFile();
  } finally { await file.close(); }
}

async function needsRebuild(root: string) {
  const applications = join(homedir(), "Applications");
  const bundle = join(applications, appName + ".app");
  const app = join(bundle, "Contents/Resources/app");
  if (!userDirectory(applications) || !await ownedApp(bundle, root) || !lstatSync(app, { throwIfNoEntry: false })?.isDirectory()) return false;

  // Read every input before deciding, so a partial or unreadable bundle is silent.
  const filesMatch = await Promise.all(Object.entries(bundledFiles).map(async ([source, target]) => {
    const [expected, installed] = await Promise.all([readFile(join(root, source)), readBundleFile(join(bundle, target))]);
    return expected.equals(installed);
  }));
  const preview = (await readBundleFile(join(app, "preview.json"))).toString("utf8");
  // This path was chosen at install time and can differ across shells.
  const { bun } = JSON.parse(preview) as { bun?: unknown };
  if (typeof bun !== "string" || !isAbsolute(bun)) return false;
  const expected = appMetadata(root, bun);
  const installedPackage = (await readBundleFile(join(app, "package.json"))).toString("utf8");
  const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", "--", "-"], {
    input: await readBundleFile(join(bundle, "Contents/Info.plist")), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 3000,
  })) as Record<string, unknown>;
  if (typeof plist.CFBundleShortVersionString !== "string") return false;
  return plist.CFBundleShortVersionString !== ELECTRON_VERSION || filesMatch.includes(false) ||
    preview !== expected["preview.json"] || installedPackage !== expected["package.json"] ||
    Object.entries(plistEntries).some(([key, value]) => plist[key] !== value) || removedPlistEntries.some((key) => Object.hasOwn(plist, key));
}

if (import.meta.main && await needsRebuild(resolve(import.meta.dir, ".."))) console.log("stale");
