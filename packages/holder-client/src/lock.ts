import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { requirePrivate } from "./state.ts";

const LOCK_EXCLUSIVE_NONBLOCKING = 2 | 4;
const GET_FD_FLAGS = 1;
const CLOSE_ON_EXEC = 1;
const DARWIN_OPEN_CLOEXEC = 0x1000000;

function openNativeLock() {
  if (process.platform !== "darwin") throw new Error("The holder requires macOS");
  return dlopen("libSystem.B.dylib", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    fcntl: { args: ["i32", "i32"], returns: "i32" },
  });
}
let nativeLock: ReturnType<typeof openNativeLock> | undefined;

export function tryAcquireHolderLock(path: string): (() => void) | undefined {
  const native = (nativeLock ??= openNativeLock()).symbols;
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | DARWIN_OPEN_CLOEXEC, 0o600);
  let locked = false;
  try {
    requirePrivate(fstatSync(fd), "file");
    if (native.fcntl(fd, GET_FD_FLAGS) !== CLOSE_ON_EXEC) throw new Error("Cannot protect holder lock");
    locked = native.flock(fd, LOCK_EXCLUSIVE_NONBLOCKING) === 0;
    if (locked) return () => closeSync(fd);
  } finally {
    if (!locked) closeSync(fd);
  }
}

export function acquireHolderLock(path: string): () => void {
  const release = tryAcquireHolderLock(path);
  if (!release) throw new Error("Holder lock is unavailable");
  return release;
}
