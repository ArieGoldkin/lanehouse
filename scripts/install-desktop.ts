import { constants, lstatSync, renameSync, rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { requireSupportedBun } from "../packages/bun-version.ts";
import { BUN_RUNTIME_ARGS } from "../packages/bun-runtime.ts";

const root = resolve(import.meta.dir, "..");
const version = "45.8.2";
const zip = `electron-v${version}-darwin-arm64.zip`;
const sha256 = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const name = "Lanehouse Preview";
const ownerFile = "Contents/Resources/desktop-install-owner";

async function ownedApp(path: string) {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!current) return;
  const directory = (entry: typeof current | undefined) =>
    entry?.isDirectory() && entry.uid === process.getuid?.() && (entry.mode & 0o022) === 0;
  const refuse = () => new Error(`Lanehouse kept the existing app at ${path}. Choose another location or move it aside.`);
  if (!directory(current) || !["Contents", "Contents/Resources"].every((part) =>
    directory(lstatSync(join(path, part), { throwIfNoEntry: false })))) throw refuse();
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

async function run(args: string[]) {
  const child = Bun.spawn(args, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (await child.exited !== 0) throw new Error(`Failed: ${args[0]}`);
}

async function verifiedArchive() {
  const cache = join(root, ".develop/electron");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const path = join(cache, zip);
  const archive = Bun.file(path);
  if (!await archive.exists()) {
    const response = await fetch(`https://github.com/electron/electron/releases/download/v${version}/${zip}`);
    if (!response.ok) throw new Error("Could not download Electron from GitHub.");
    await Bun.write(path, response);
  }
  if (Bun.CryptoHasher.hash("sha256", await archive.arrayBuffer(), "hex") !== sha256) {
    await rm(path, { force: true });
    throw new Error("Electron's archive does not match the published SHA-256.");
  }
  return path;
}

async function assemble(staging: string, archive: string) {
  await run(["ditto", "-x", "-k", archive, staging]);
  const bundle = join(staging, "Electron.app");
  const resources = join(bundle, "Contents/Resources");
  const executables = join(bundle, "Contents/MacOS");
  await rename(join(executables, "Electron"), join(executables, name));
  const appDir = join(resources, "app");
  await mkdir(appDir);
  await rm(join(resources, "default_app.asar"), { force: true });
  await copyFile(join(root, "apps/desktop/main.cjs"), join(appDir, "main.cjs"));
  await copyFile(join(root, "apps/desktop/starting.html"), join(appDir, "starting.html"));
  await writeFile(join(appDir, "package.json"), JSON.stringify({ name: "lanehouse-preview", main: "main.cjs" }));
  await writeFile(join(appDir, "preview.json"), JSON.stringify({ root, bun: Bun.which("bun") ?? process.execPath, bunArgs: BUN_RUNTIME_ARGS }));
  await writeFile(join(bundle, ownerFile), root, { mode: 0o600 });
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) await copyFile(join(staging, file), join(resources, file));
  await copyFile(join(import.meta.dir, "Lanehouse.icns"), join(resources, "electron.icns"));
  const plist = join(bundle, "Contents/Info.plist");
  for (const [key, value] of Object.entries({
    CFBundleIdentifier: "com.lanehouse.desktop.preview",
    CFBundleExecutable: name,
    CFBundleName: name,
    CFBundleDisplayName: name,
    NSMicrophoneUsageDescription: "Lanehouse uses your microphone when you dictate a message.",
  })) await run(["plutil", "-replace", key, "-string", value, plist]);
  for (const key of ["NSCameraUsageDescription", "NSBluetoothAlwaysUsageDescription", "NSBluetoothPeripheralUsageDescription"]) {
    await run(["plutil", "-remove", key, plist]);
  }
  await run(["codesign", "--force", "--deep", "--sign", "-", bundle]);
  await run(["codesign", "--verify", "--deep", "--strict", bundle]);
  return bundle;
}

requireSupportedBun();
if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("The local preview requires an Apple Silicon Mac.");
const args = Bun.argv.slice(2);
const uninstall = args[0] === "uninstall";
if (uninstall) args.shift();
const [option, path, extra] = args;
if (option && (option !== "--output" || !path || extra)) throw new Error("Usage: install-desktop.ts [uninstall] [--output path]");
const output = resolve(path ?? join(homedir(), "Applications", name + ".app"));
const existing = await ownedApp(output);
if (uninstall) {
  if (existing) {
    rmSync(output, { recursive: true });
    console.log(`Removed ${output}`);
  }
} else {
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const archive = await verifiedArchive();
  await run([process.execPath, ...BUN_RUNTIME_ARGS, "run", "build"]);
  const staging = await mkdtemp(join(dirname(output), ".lanehouse-preview-"));
  const previous = join(staging, "previous.app");
  let keepBackup = false;
  try {
    const candidate = await assemble(staging, archive);
    if (await ownedApp(output)) {
      renameSync(output, previous);
      keepBackup = true;
    }
    try {
      renameSync(candidate, output);
    } catch (error) {
      if (keepBackup) {
        if (lstatSync(output, { throwIfNoEntry: false })) throw new Error(`The previous app is at ${previous}.`, { cause: error });
        renameSync(previous, output);
      }
      throw error;
    }
    keepBackup = false;
    console.log(output);
  } finally {
    if (!keepBackup || !lstatSync(previous, { throwIfNoEntry: false })) await rm(staging, { recursive: true, force: true });
  }
}
