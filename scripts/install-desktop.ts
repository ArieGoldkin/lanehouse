import { lstatSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { requireSupportedBun } from "../packages/bun-version.ts";

const root = resolve(import.meta.dir, "..");
const version = "45.8.2";
const zip = `electron-v${version}-darwin-arm64.zip`;
const sha256 = "4b70082b29acbb746d1a0d4f20290ca7f988f2c07a29a2082b2b3b88bac79b1e";
const name = "Lanehouse Preview";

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
  await writeFile(join(appDir, "package.json"), JSON.stringify({ name: "lanehouse-preview", main: "main.cjs" }));
  await writeFile(join(appDir, "preview.json"), JSON.stringify({ root, bun: process.execPath }));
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
const [option, path, extra] = Bun.argv.slice(2);
if (option && (option !== "--output" || !path || extra)) throw new Error("Usage: install-desktop.ts [--output path]");
const output = resolve(path ?? join(root, ".develop", name + ".app"));
if (lstatSync(output, { throwIfNoEntry: false })) throw new Error("The preview output already exists. Choose a fresh destination.");
await mkdir(dirname(output), { recursive: true, mode: 0o700 });
const archive = await verifiedArchive();
await run([process.execPath, "--no-env-file", "install", "--frozen-lockfile"]);
await run([process.execPath, "--no-env-file", "install", "--cwd", "apps/desktop", "--frozen-lockfile", "--ignore-scripts"]);
await run([process.execPath, "--no-env-file", "run", "build"]);
const staging = await mkdtemp(join(dirname(output), ".lanehouse-preview-"));
try {
  await rename(await assemble(staging, archive), output);
  console.log(output);
} finally {
  await rm(staging, { recursive: true, force: true });
}
