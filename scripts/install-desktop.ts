import { constants, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { requireSupportedBun } from "../packages/bun-version.ts";
import { BUN_RUNTIME_ARGS } from "../packages/bun-runtime.ts";
import { readLiveLaunchState } from "../apps/server/src/state.ts";
import { appName as name, bundledFiles, ELECTRON_VERSION, ownedApp, ownerFile, plistEntries, previewConfig, userDirectory } from "./desktop-bundle.ts";

const root = resolve(import.meta.dir, "..");
const zip = `electron-v${ELECTRON_VERSION}-darwin-arm64.zip`;
const sha256 = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const removedPlistEntries = ["NSCameraUsageDescription", "NSBluetoothAlwaysUsageDescription", "NSBluetoothPeripheralUsageDescription"];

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
    const response = await fetch(`https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/${zip}`);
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
  for (const [source, target] of Object.entries(bundledFiles)) await copyFile(join(root, source), join(bundle, target));
  await writeFile(join(appDir, "package.json"), JSON.stringify({ name: "lanehouse-preview", main: "main.cjs" }));
  await writeFile(join(appDir, "preview.json"), previewConfig(root));
  await writeFile(join(bundle, ownerFile), root, { mode: 0o600 });
  for (const file of ["LICENSE", "LICENSES.chromium.html"]) await copyFile(join(staging, file), join(resources, file));
  const plist = join(bundle, "Contents/Info.plist");
  for (const [key, value] of Object.entries(plistEntries)) await run(["plutil", "-replace", key, "-string", value, plist]);
  for (const key of removedPlistEntries) {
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
const parent = dirname(output);
if (!path && !uninstall) {
  // Older servers do not record their checkout. Protect those launches too.
  const live = await readLiveLaunchState(join(homedir(), ".lanehouse"));
  if (live && (!live.checkout || live.checkout === realpathSync(root))) {
    console.error("Stop the running Lanehouse server before building Lanehouse Preview. See “Stop the server” in docs/usage.md.");
    process.exit(1);
  }
}
const parentError = () => new Error(`Use a real, user-owned Applications folder that only you can write: ${parent}`);
if (!path && (lstatSync(parent, { throwIfNoEntry: false }) || !uninstall)) {
  if (!lstatSync(parent, { throwIfNoEntry: false })) await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!userDirectory(parent)) throw parentError();
  await access(parent, constants.W_OK | constants.X_OK).catch(() => { throw parentError(); });
}
const existing = await ownedApp(output, root);
if (uninstall) {
  if (existing) {
    if (!path && !userDirectory(parent)) throw parentError();
    rmSync(output, { recursive: true });
    console.log(`Removed ${output}`);
  } else console.log(`No Lanehouse Preview app at ${output}.`);
} else {
  if (path) await mkdir(parent, { recursive: true, mode: 0o700 });
  const archive = await verifiedArchive();
  await run([process.execPath, ...BUN_RUNTIME_ARGS, "run", "build"]);
  if (!path && !userDirectory(parent)) throw parentError();
  const staging = await mkdtemp(join(parent, ".lanehouse-preview-"));
  const previous = join(staging, "previous.app");
  let keepBackup = false;
  try {
    const candidate = await assemble(staging, archive);
    if (!path && !userDirectory(parent)) throw parentError();
    if (await ownedApp(output, root)) {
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
