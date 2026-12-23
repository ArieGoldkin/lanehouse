import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import * as childProcess from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";

type SocketState = typeof import("../../../packages/holder-client/src/state.ts");
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let fixture = 0;
let root: string;
let state: string;
let getconf: Mock<typeof childProcess.execFileSync>;
let socketState: SocketState;

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/lh-state-"));
  state = join(root, "s".repeat(100));
  await mkdir(state, { mode: 0o700 });
  // Each test models a fresh process without resetting production state.
  socketState = await import(`../../../packages/holder-client/src/state.ts?fixture=${++fixture}`);
  Object.defineProperty(process, "platform", { value: "darwin" });
  getconf = spyOn(childProcess, "execFileSync").mockReturnValue(root + "\n");
});

afterEach(async () => {
  getconf?.mockRestore();
  Object.defineProperty(process, "platform", platform);
  await rm(root, { recursive: true, force: true });
});

test("looks up the private socket parent once for multiple long state paths", async () => {
  const other = join(root, "t".repeat(100));
  await mkdir(other, { mode: 0o700 });
  expect(dirname(socketState.holderSocketLocation(state).directory)).toBe(root);
  expect(dirname(socketState.holderSocketLocation(other).directory)).toBe(root);
  expect(getconf).toHaveBeenCalledTimes(1);
});

test("gives getconf five seconds and explains a timeout before a later successful lookup", () => {
  getconf.mockImplementationOnce(() => {
    throw Object.assign(new Error("lookup exceeded its deadline"), { code: "ETIMEDOUT" });
  });
  expect(() => socketState.holderSocketLocation(state)).toThrow(expect.objectContaining({
    kind: "socket_directory",
    message: expect.stringMatching(/per-user temporary folder.*getconf timed out.*Choose a shorter --state-dir/),
  }));
  expect(getconf.mock.calls[0]?.[2]).toMatchObject({ timeout: 5_000 });
  expect(dirname(socketState.holderSocketLocation(state).directory)).toBe(root);
  expect(getconf).toHaveBeenCalledTimes(2);
});

test("rejects a private socket path that still exceeds the Unix socket length limit", async () => {
  const privateTemp = join(root, "t".repeat(100));
  await mkdir(privateTemp, { mode: 0o700 });
  getconf.mockReturnValue(privateTemp + "\n");
  expect(() => socketState.holderSocketLocation(state)).toThrow(expect.objectContaining({
    kind: "socket_directory", message: expect.stringContaining("too long for a Unix socket"),
  }));
});

test("fails closed when getconf cannot read the private socket parent", () => {
  getconf.mockImplementation(() => { throw new Error("getconf exited with status 1"); });
  expect(() => socketState.holderSocketLocation(state)).toThrow(expect.objectContaining({
    kind: "socket_directory",
    message: expect.stringContaining("getconf exited with status 1"),
  }));
});

test("rejects a getconf directory without private permissions", async () => {
  const publicDir = join(root, "public");
  await mkdir(publicDir);
  await chmod(publicDir, 0o755);
  getconf.mockReturnValue(publicDir + "\n");
  expect(() => socketState.holderSocketLocation(state)).toThrow(expect.objectContaining({
    kind: "socket_directory",
    message: expect.stringContaining("Unsafe holder state permissions"),
  }));
});

async function withRecordedSocket(socketPath: string, recordedPath: string, check: () => void | Promise<void>) {
  await mkdir(dirname(socketPath), { mode: 0o700 });
  const listener = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(socketPath, resolve);
    });
    await chmod(socketPath, 0o600);
    socketState.publishHolderLaunch(join(state, "holder.json"), {
      epoch: crypto.randomUUID(), token: "0".repeat(64), pid: process.pid,
      version: { major: 1, minor: 1 }, socketPath: recordedPath,
    });
    await check();
  } finally {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

test("rejects a recorded socket directory with a foreign name", async () => {
  const { directory } = socketState.holderSocketLocation(state);
  const path = join(root, basename(directory).replace(/^lh-/, "xx-"), "pty.sock");
  await withRecordedSocket(path, path, () => {
    expect(() => socketState.readHolderLaunch(state)).toThrow("Invalid holder launch record");
  });
});

test("rejects a non-normalised recorded socket path", async () => {
  const { directory, path } = socketState.holderSocketLocation(state);
  await withRecordedSocket(path, `${directory}//pty.sock`, () => {
    expect(() => socketState.readHolderLaunch(state)).toThrow("Invalid holder launch record");
  });
});

test("rejects a recorded socket with a foreign filename", async () => {
  const { directory } = socketState.holderSocketLocation(state);
  const path = join(directory, "other.sock");
  await withRecordedSocket(path, path, () => {
    expect(() => socketState.readHolderLaunch(state)).toThrow("Invalid holder launch record");
  });
});

test("reads the recorded separate socket under the cached private parent and checks its mode", async () => {
  const { path } = socketState.holderSocketLocation(state);
  await withRecordedSocket(path, path, async () => {
    expect(socketState.readHolderLaunch(state).socketPath).toBe(path);
    expect(getconf).toHaveBeenCalledTimes(1);
    await chmod(path, 0o660);
    expect(() => socketState.readHolderLaunch(state)).toThrow("Unsafe holder state permissions");
  });
});

test("rejects a recorded separate socket reached through a symlinked parent", async () => {
  const { directory, path } = socketState.holderSocketLocation(state);
  const alias = join(root, "alias");
  await symlink(root, alias);
  await withRecordedSocket(path, join(alias, basename(directory), "pty.sock"), () => {
    expect(() => socketState.readHolderLaunch(state)).toThrow("Invalid holder launch record");
  });
});

test("rejects a recorded separate socket outside the cached private parent", async () => {
  const { directory } = socketState.holderSocketLocation(state);
  const other = join(root, "other");
  await mkdir(other, { mode: 0o700 });
  const path = join(other, basename(directory), "pty.sock");
  await withRecordedSocket(path, path, () => {
    expect(() => socketState.readHolderLaunch(state)).toThrow("Invalid holder launch record");
  });
});

test("uses a shorter trusted socket path for a canonical record beyond the Unix socket limit", async () => {
  const longDirectory = join(root, "t".repeat(50));
  const alias = join(root, "alias");
  const parent = join(longDirectory, "private");
  await mkdir(longDirectory, { mode: 0o700 });
  await mkdir(parent, { mode: 0o700 });
  await symlink(longDirectory, alias);
  getconf.mockReturnValue(join(alias, "private") + "\n");

  const { directory, path } = socketState.holderSocketLocation(state);
  const canonicalPath = join(parent, basename(directory), "pty.sock");
  expect(Buffer.byteLength(path)).toBeLessThanOrEqual(103);
  expect(Buffer.byteLength(canonicalPath)).toBeGreaterThan(103);
  await withRecordedSocket(path, canonicalPath, () => {
    expect(socketState.readHolderLaunch(state).socketPath).toBe(path);
    expect(getconf).toHaveBeenCalledTimes(1);
  });
});
