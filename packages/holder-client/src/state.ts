import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { isInteger, isObject, isToken, isUuid, type Version } from "../../contracts/src/holder.ts";

export type HolderLaunch = { epoch: string; token: string; pid: number; version: Version; socketPath: string };

const SOCKET_NAME = "pty.sock";
const MAX_SOCKET_PATH_BYTES = 103;
let cachedPrivateSocketParent: { directory: string; canonical: string } | undefined;

export class HolderLaunchError extends Error {
  constructor(readonly kind: "socket_directory" | "state_permissions" | "timeout", message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export const isMissing = (error: unknown): boolean =>
  isObject(error) && error.code === "ENOENT";

export function requirePrivate(stat: Stats, kind: "directory" | "file" | "socket", allowStartupSocket = false): void {
  const correctKind = kind === "directory" ? stat.isDirectory() : kind === "file" ? stat.isFile() : stat.isSocket();
  const mode = kind === "directory" ? 0o700 : 0o600;
  const actualMode = stat.mode & 0o7777;
  const startupMode = kind === "socket" && allowStartupSocket && actualMode === 0o700;
  if (!correctKind || stat.uid !== process.getuid?.() || (actualMode !== mode && !startupMode)) {
    throw new HolderLaunchError("state_permissions", "Unsafe holder state permissions");
  }
}

export function holderPaths(directory: string) {
  const root = resolve(directory);
  return { root, lockPath: join(root, "holder.lock"), launchPath: join(root, "holder.json") };
}

export function holderSocketLocation(root: string) {
  return socketLocation(realpathSync(root));
}

function socketLocation(canonical: string) {
  const separate = Buffer.byteLength(join(canonical, SOCKET_NAME)) > MAX_SOCKET_PATH_BYTES;
  const directory = separate
    ? join(privateSocketParent().directory, holderSocketDirectoryName(canonical))
    : canonical;
  const path = join(directory, SOCKET_NAME);
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) {
    throw new HolderLaunchError("socket_directory",
      `The terminal socket directory "${directory}" is too long for a Unix socket. Choose a shorter --state-dir.`);
  }
  return { directory, path, separate };
}

function privateSocketParent() {
  try {
    const parent = cachedPrivateSocketParent?.directory ?? resolvePrivateSocketParent();
    if (!isAbsolute(parent)) throw new Error("Missing per-user runtime directory");
    const directory = resolve(parent);
    requirePrivate(lstatSync(directory), "directory");
    const canonical = realpathSync(directory);
    if (cachedPrivateSocketParent && canonical !== cachedPrivateSocketParent.canonical) {
      throw new Error("The private socket directory changed");
    }
    return cachedPrivateSocketParent ??= { directory, canonical };
  } catch (error) {
    const detail = isObject(error) && error.code === "ETIMEDOUT"
      ? "getconf timed out"
      : error instanceof Error ? error.message : "unknown error";
    throw new HolderLaunchError("socket_directory",
      `Could not use the per-user temporary folder for the terminal socket (${detail}). Choose a shorter --state-dir.`,
      { cause: error });
  }
}

function resolvePrivateSocketParent(): string {
  if (process.platform === "darwin") {
    return execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      env: {}, encoding: "utf8", timeout: 5_000, maxBuffer: 8192, stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  }
  if (process.platform === "linux") return `/run/user/${process.getuid!()}`;
  return "";
}

function holderSocketDirectoryName(canonical: string) {
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return `lh-${process.getuid?.()}-${hash}`;
}

export function requireHolderSocketDirectory(directory: string, create = false) {
  try {
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory()) throw new Error("Expected a directory");
    const uid = process.getuid?.();
    if (stat.uid !== uid) throw new Error(`owner UID ${stat.uid}, expected ${uid}`);
    const mode = stat.mode & 0o7777;
    if (mode !== 0o700) throw new Error(`mode 0${mode.toString(8)}, expected 0700`);
  } catch (error) {
    if (!create && isMissing(error)) throw error;
    const detail = error instanceof Error ? error.message : "Unknown directory error";
    throw new HolderLaunchError("socket_directory",
      `Lanehouse cannot use its private terminal socket directory "${directory}": ${detail}.`, { cause: error });
  }
}

export function prepareHolderState(directory: string): ReturnType<typeof holderPaths> {
  const paths = holderPaths(directory);
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  requirePrivate(lstatSync(paths.root), "directory");
  return paths;
}

export function readHolderLaunch(directory: string): HolderLaunch {
  const paths = holderPaths(directory);
  requirePrivate(lstatSync(paths.root), "directory");
  const fd = openSync(paths.launchPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requirePrivate(stat, "file");
    if (stat.size === 0 || stat.size > 1_024) throw new Error("Invalid holder launch record");
    const bytes = Buffer.alloc(1_025);
    const count = readSync(fd, bytes);
    if (count !== stat.size) throw new Error("Invalid holder launch record");
    let value: unknown;
    try { value = JSON.parse(bytes.subarray(0, count).toString("utf8")); }
    catch { throw new Error("Invalid holder launch record"); }
    if (!isObject(value) || !isUuid(value.epoch) ||
        !isToken(value.token) || !isInteger(value.pid, 1) || !isObject(value.version) ||
        Object.keys(value.version).length !== 2 || !isInteger(value.version.major, 1) ||
        !isInteger(value.version.minor)) throw new Error("Invalid holder launch record");
    const socketPath = validatedSocketPath(paths.root, value);
    requirePrivate(lstatSync(socketPath), "socket");
    return {
      epoch: value.epoch, token: value.token, pid: value.pid,
      version: { major: value.version.major, minor: value.version.minor }, socketPath,
    };
  } finally {
    closeSync(fd);
  }
}

function validatedSocketPath(root: string, value: Record<string, unknown>): string {
  // Older holders published their socket implicitly inside the state directory.
  const legacy = join(root, SOCKET_NAME);
  if (Object.keys(value).length === 4 && Buffer.byteLength(legacy) <= MAX_SOCKET_PATH_BYTES) return legacy;
  const path = value.socketPath;
  if (Object.keys(value).length !== 5 || typeof path !== "string" || !isAbsolute(path) ||
      resolve(path) !== path || basename(path) !== SOCKET_NAME) {
    throw new Error("Invalid holder launch record");
  }
  const directory = dirname(path);
  let socketPath = path;
  if (directory !== realpathSync(root)) {
    const parent = dirname(directory);
    const name = basename(directory);
    if (!new RegExp(`^lh-${process.getuid?.()}-[0-9a-f]{32}$`).test(name) || realpathSync(parent) !== parent) {
      throw new Error("Invalid holder launch record");
    }
    const privateParent = privateSocketParent();
    if (parent !== privateParent.canonical) throw new Error("Invalid holder launch record");
    // macOS can return a shorter spelling than realpath permits in a Unix socket address.
    socketPath = join(privateParent.directory, name, basename(path));
  }
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) throw new Error("Invalid holder launch record");
  requireHolderSocketDirectory(directory);
  return socketPath;
}

export function publishHolderLaunch(
  launchPath: string, launch: Omit<HolderLaunch, "socketPath"> & { socketPath?: string },
): void {
  const temp = launchPath + "." + randomBytes(8).toString("hex");
  try {
    writeFileSync(temp, JSON.stringify(launch), { flag: "wx", mode: 0o600 });
    renameSync(temp, launchPath);
  } finally {
    removePrivate(temp, "file");
  }
}

export function removePrivate(path: string, kind: "file" | "socket", allowStartupSocket = false): void {
  try {
    requirePrivate(lstatSync(path), kind, allowStartupSocket);
    unlinkSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
