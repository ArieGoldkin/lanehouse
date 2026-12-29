import { closeSync, constants, fchmodSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AppVersion } from "@lanehouse/contracts";
import { launchLockHeld } from "./owner.ts";

const LAUNCH_RECORD = "launch.json";
export const PAIRING_REDIRECT_NAME = /^pairing-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.html$/;

export interface LaunchEndpoint {
  url: string;
  token: string;
}

interface LaunchState extends LaunchEndpoint {
  pid: number;
  version: AppVersion;
  checkout?: string;
  // The agent API's PROTOCOL_VERSION; absent in a record from before it.
  protocol?: number;
}

export async function prepareStateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await validateStateDirectory(directory);
}

export async function validateStateDirectory(directory: string): Promise<void> {
  const state = await lstat(directory);
  if (!state.isDirectory() || (state.mode & 0o7777) !== 0o700 || state.uid !== process.getuid?.()) {
    throw new Error(`State directory must be owned by the current user and have mode 0700: ${directory}`);
  }
}

export function writePairingRedirect(directory: string, url: string): string {
  const name = `pairing-${crypto.randomUUID()}.html`;
  const path = join(directory, name);
  const file = openSync(path, "wx", 0o600);
  try {
    try {
      fchmodSync(file, 0o600);
      writeFileSync(file, '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="referrer" content="no-referrer"><title>Open Lanehouse</title>' +
        `<meta http-equiv="refresh" content="0; url=${url}"></head>` +
        `<body><p><a href="${url}">Open Lanehouse in your browser</a></p></body></html>`);
    } finally {
      closeSync(file);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
  return name;
}

export function removeStalePairingRedirects(directory: string) {
  // Only called by the owner of the launch lock.
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && PAIRING_REDIRECT_NAME.test(entry.name)) {
      rmSync(join(directory, entry.name), { force: true });
    }
  }
}

export function removeStaleLaunchState(directory: string) {
  // The caller has the owner lock and has yet to publish its own launch.
  rmSync(join(directory, LAUNCH_RECORD), { force: true });
}

export async function writeLaunchState(
  directory: string,
  launch: LaunchState,
): Promise<string> {
  await writePrivateStateFile(directory, LAUNCH_RECORD, JSON.stringify(launch) + "\n");
  return join(directory, LAUNCH_RECORD);
}

export async function writePrivateStateFile(directory: string, name: string, contents: string) {
  const temporaryFile = join(directory, `.${name}-${crypto.randomUUID()}.tmp`);
  const file = await open(temporaryFile, "wx", 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(contents);
    } finally {
      await file.close();
    }
    await rename(temporaryFile, join(directory, name));
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

export async function readLiveLaunchState(directory: string, { recordOnly = false } = {}): Promise<LaunchState | undefined> {
  const path = join(directory, LAUNCH_RECORD);
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096 ||
        (info.mode & 0o7777) !== 0o600 || info.uid !== process.getuid?.()) return;

    const launch: Partial<LaunchState> | null = JSON.parse(await file.readFile("utf8"));
    if (typeof launch?.url !== "string" || typeof launch.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(launch.token) || typeof launch.version !== "string" ||
      typeof launch.pid !== "number" || !Number.isInteger(launch.pid) ||
      launch.pid <= 0 || launch.pid > 0x7fff_ffff) return;

    try {
      process.kill(launch.pid, 0);
    } catch {
      return;
    }
    if (!recordOnly && !launchLockHeld(directory)) return;
    const current = await lstat(path);
    if (current.dev !== info.dev || current.ino !== info.ino) return;
    return { url: launch.url, token: launch.token, pid: launch.pid, version: launch.version,
      ...(typeof launch.checkout === "string" && { checkout: launch.checkout }),
      ...(typeof launch.protocol === "number" && { protocol: launch.protocol }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ELOOP" && !(error instanceof SyntaxError)) throw error;
  } finally {
    await file?.close();
  }
}
