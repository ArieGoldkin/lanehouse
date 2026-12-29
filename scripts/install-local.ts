#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
import { constants, type Stats } from "node:fs";
import {
  access, copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const checkoutLauncher = fileURLToPath(new URL("../bin/lanehouse", import.meta.url));
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export const launcher = `#!/bin/sh\n# Installed by Lanehouse for this checkout.\nexec ${quote(checkoutLauncher)} "$@"\n`;
const launcherBytes = Buffer.from(launcher);
const stagingPrefix = ".lanehouse-install-";
const uid = process.getuid?.();
const appName = "Lanehouse.app";
const appOwnerFile = ".lanehouse-local-install";
const macIcon = fileURLToPath(new URL("./Lanehouse.icns", import.meta.url));
const appPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>CFBundleName</key>
<string>Lanehouse</string>
<key>CFBundleIdentifier</key>
<string>com.lanehouse.local</string>
<key>CFBundlePackageType</key>
<string>APPL</string>
<key>CFBundleVersion</key>
<string>1</string>
<key>CFBundleExecutable</key>
<string>Lanehouse</string>
<key>CFBundleIconFile</key>
<string>Lanehouse.icns</string>
<key>LSUIElement</key>
<true/>
</dict>
</plist>
`;

async function entryAt(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return undefined;
  });
}

function userDirectory(entry: Stats | undefined): boolean {
  return !!entry?.isDirectory() && entry.uid === uid && (entry.mode & 0o022) === 0;
}

async function ownsApp(path: string, entry: Stats) {
  if (!userDirectory(entry)) return false;
  try {
    const marker = await open(join(path, appOwnerFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await marker.stat();
      return info.isFile() && info.uid === uid && info.nlink === 1 &&
        info.size === Buffer.byteLength(checkoutLauncher) && (await marker.readFile("utf8")) === checkoutLauncher;
    } finally {
      await marker.close();
    }
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export async function writeApp(path: string, installedLauncher: string) {
  const contents = join(path, "Contents");
  const macOS = join(contents, "MacOS");
  const resources = join(contents, "Resources");
  // Let the app exit after dispatch so another click can reopen a running server.
  const executable = `#!/bin/sh
resources="\${0%/*}/../Resources"
export PATH="$resources:/usr/bin:/bin:/usr/sbin:/sbin"
# Lets the server still read the login shell PATH (where claude lives) despite the extra entry.
export LANEHOUSE_APP_RESOURCES="$resources"
launcher=${quote(installedLauncher)}
state="\${HOME:?}/.lanehouse"
log="$state/app-launch.log"

(
  trap '' HUP
  umask 077
  if [ ! -L "$state" ] && mkdir -p "$state" && [ -O "$state" ] &&
     [ "$(stat -f %p "$state")" = 40700 ]; then
    { cd "$HOME" && "$launcher"; } >>"$log" 2>&1 && exit
    message="See $log. To try again, run lanehouse in a terminal."
  else
    message="~/.lanehouse must be private (mode 0700)"
  fi
  # Resolve osascript through PATH so tests can substitute a stub.
  osascript -e 'on run argv' \\
    -e 'display alert "Lanehouse could not start or stopped unexpectedly" message (item 1 of argv)' \\
    -e 'end run' "$message"
) </dev/null >/dev/null 2>&1 &
`;
  await mkdir(macOS, { recursive: true });
  await mkdir(resources);
  await symlink(Bun.which("bun") ?? process.execPath, join(resources, "bun"));
  await writeFile(join(contents, "Info.plist"), appPlist);
  await writeFile(join(macOS, "Lanehouse"), executable, { mode: 0o755 });
  await copyFile(macIcon, join(resources, "Lanehouse.icns"));
  await writeFile(join(path, appOwnerFile), checkoutLauncher, { mode: 0o600 });
}

async function replaceableApp(target: string) {
  const current = await entryAt(target);
  if (!current) return false;
  if (!await ownsApp(target, current) || !sameFile(await entryAt(target), current)) {
    throw new Error(`Lanehouse kept existing app at ${target}. Move it aside to install here.`);
  }
  return true;
}

async function precheckApp(home: string) {
  const applications = join(home, "Applications");
  await mkdir(applications, { recursive: true, mode: 0o755 });
  if (!userDirectory(await entryAt(applications))) throw new Error(`Check that ${applications} is user-owned.`);
  try {
    await access(applications, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(`Check that ${applications} is user-owned and writable.`);
  }
  const target = join(applications, appName);
  await replaceableApp(target);
  return target;
}

async function installApp(target: string, installedLauncher: string) {
  const applications = dirname(target);
  if (!userDirectory(await entryAt(applications))) throw new Error(`Check that ${applications} is user-owned.`);
  const staging = await mkdtemp(join(applications, stagingPrefix));
  const previous = join(staging, "previous.app");
  let keepBackup = false;
  try {
    const candidate = join(staging, appName);
    await writeApp(candidate, installedLauncher);
    if (await replaceableApp(target)) {
      await rename(target, previous);
      keepBackup = true;
    }
    await rename(candidate, target).catch(async (error: unknown) => {
      if (keepBackup) {
        await rename(previous, target);
        keepBackup = false;
      }
      throw error;
    });
    keepBackup = false;
  } finally {
    if (!keepBackup) await rm(staging, { recursive: true, force: true });
  }
  console.log(`Installed the Lanehouse app at ${target}`);
}

async function uninstallApp(home: string) {
  const applications = join(home, "Applications");
  const parent = await entryAt(applications);
  const target = join(applications, appName);
  const current = await entryAt(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
  });
  if (!current) return;
  if (!userDirectory(parent) || !await ownsApp(target, current) || !sameFile(await entryAt(target), current)) {
    console.log(`Lanehouse kept existing app at ${target}.`);
    return;
  }
  await rm(target, { recursive: true });
  console.log(`Removed ${target}`);
}

async function ownedDirectory(path: string) {
  try {
    const directory = await realpath(path);
    const info = await stat(directory);
    if (info.isDirectory() && info.uid === uid && (info.mode & 0o022) === 0) {
      await access(directory, constants.W_OK | constants.X_OK);
      return directory;
    }
  } catch {
    // PATH can contain entries that are missing or unusable.
  }
}

async function sameLauncher(path: string, { restoreExecute = false, links = 1 } = {}): Promise<Stats | undefined> {
  const entry = await lstat(path).catch(() => undefined);
  if (!entry?.isFile() || entry.uid !== uid || entry.nlink !== links || entry.size !== launcherBytes.length) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!sameFile(info, entry) || info.nlink !== links || !(await file.readFile()).equals(launcherBytes)) return;
    if (restoreExecute && (info.mode & 0o100) === 0) await file.chmod((info.mode & 0o777) | 0o100);
    return info;
  } finally {
    await file.close();
  }
}

function sameFile(left: Stats | undefined, right: Stats): boolean {
  return left?.dev === right.dev && left.ino === right.ino;
}

async function recoverInterruptedInstall(directory: string) {
  const target = await sameLauncher(join(directory, "lanehouse"), { links: 2 });
  if (!target) return;
  for (const name of await readdir(directory)) {
    if (!name.startsWith(stagingPrefix) || !/^[a-zA-Z0-9]{6}$/.test(name.slice(stagingPrefix.length))) continue;
    const staging = join(directory, name);
    const info = await lstat(staging).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700) continue;
    const files = await readdir(staging).catch((): string[] => []);
    if (files.length !== 1 || files[0] !== "launcher") continue;
    const file = join(staging, "launcher");
    if (!sameFile(await sameLauncher(file, { links: 2 }), target)) continue;
    await rm(file, { force: true });
    await rmdir(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
    });
    return;
  }
}

async function install(directory: string) {
  const target = join(directory, "lanehouse");
  if (await sameLauncher(target, { restoreExecute: true })) {
    console.log(`Lanehouse is already installed at ${target}`);
    return;
  }
  const temporary = await mkdtemp(join(directory, stagingPrefix));
  try {
    const file = join(temporary, "launcher");
    await writeFile(file, launcher, { mode: 0o755 });
    await link(file, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Lanehouse kept existing file at ${target}. Move it aside to install here.`);
    }
    throw error;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log(`Installed Lanehouse at ${target}`);
}

async function uninstall(directories: string[]) {
  let removed = false;
  for (const directory of directories) {
    const target = join(directory, "lanehouse");
    const owned = await sameLauncher(target);
    if (!owned) continue;
    const current = await lstat(target).catch(() => undefined);
    if (!sameFile(current, owned)) continue;
    await rm(target, { force: true });
    console.log(`Removed ${target}`);
    removed = true;
  }
  if (!removed) console.log("No Lanehouse launcher from this checkout was found. Existing files were kept.");
}

async function main() {
  const action = Bun.argv[2];
  if (Bun.argv.length !== 3 || (action !== "install" && action !== "uninstall")) {
    throw new Error("Usage: ./scripts/install-local.ts install|uninstall");
  }
  return updateLauncher(action, homedir());
}

async function updateLauncher(action: "install" | "uninstall", home: string) {
  const fallback = join(home, ".local", "bin");
  const entries = (process.env.PATH ?? "").split(":").filter(isAbsolute);
  const directories = [...new Set((await Promise.all(entries.map(ownedDirectory))).filter((path) => path !== undefined))];
  let localBin = await ownedDirectory(fallback);
  const installationDirectories = [...new Set([...directories, ...(localBin ? [localBin] : [])])];
  for (const directory of installationDirectories) await recoverInterruptedInstall(directory);
  if (action === "uninstall") {
    if (process.platform === "darwin") await uninstallApp(home);
    return uninstall(installationDirectories);
  }

  const existing = Bun.which("lanehouse");
  // A different command earlier on PATH would keep running after installation.
  if (existing && !await sameLauncher(existing)) {
    const bin = dirname(existing);
    if (basename(bin) === "bin" && await readlink(existing).catch(() => undefined) === "../apps/server/src/bin.ts") {
      throw new Error(`Lanehouse kept existing command at ${existing}. Remove the old checkout bin directory ${bin} from PATH, then retry.`);
    }
    throw new Error(`Lanehouse kept existing command at ${existing}. Move it off PATH to install this checkout.`);
  }
  const app = process.platform === "darwin" ? await precheckApp(home) : undefined;
  if (existing) {
    console.log(`Lanehouse is already installed at ${existing}`);
    if (app) await installApp(app, existing);
    return;
  }

  if (!localBin) {
    await mkdir(fallback, { recursive: true, mode: 0o700 });
    localBin = await ownedDirectory(fallback);
  }
  if (!localBin) throw new Error(`Check that ${fallback} is user-owned and writable.`);
  await install(localBin);
  if (app) await installApp(app, join(localBin, "lanehouse"));
  if (!directories.includes(localBin)) console.log(`Add ${fallback} to your PATH, then run lanehouse.`);
}

if (import.meta.main) await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Could not update the local Lanehouse launcher");
  process.exitCode = 1;
});
