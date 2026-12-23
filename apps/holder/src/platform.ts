import { dlopen } from "bun:ffi";
import type { TerminalSignal } from "../../../packages/contracts/src/holder.ts";

// The first release targets macOS. Keep native calls and their ABI in one adapter.
function darwin() {
  if (process.platform !== "darwin") throw new Error("The holder requires macOS");
  return dlopen("libSystem.B.dylib", {
    getsid: { args: ["i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
  });
}
let library: ReturnType<typeof darwin> | undefined;
const native = () => (library ??= darwin()).symbols;

export type OwnedProcess = {
  pid: number; uid: number; session: number; group: number; foreground: number; identity: string; zombie: boolean;
};

const BSD_INFO = 3;
const LIST_FDS = 1;
const FD_INFO_BYTES = 8;
const UID_ONLY = 4;
const ZOMBIE = 5;
// Darwin's proc_bsdinfo ABI from <sys/proc_info.h>.
const bsd = Buffer.alloc(136);
const pids = new Int32Array(4096);
const fdBuffer = new Uint8Array(FD_INFO_BYTES * 4096);

export function openFileCount(pid: number): number {
  const size = native().proc_pidinfo(pid, LIST_FDS, 0, fdBuffer, fdBuffer.byteLength);
  if (size <= 0 || size >= fdBuffer.byteLength || size % FD_INFO_BYTES !== 0) throw new Error("Cannot count open file descriptors");
  return size / FD_INFO_BYTES;
}

export function processIdentity(pid: number): OwnedProcess | null {
  const lib = native();
  const session = lib.getsid(pid);
  if (session < 1 || lib.proc_pidinfo(pid, BSD_INFO, 0, bsd, bsd.length) !== bsd.length ||
      bsd.readUInt32LE(12) !== pid || lib.getsid(pid) !== session) return null;
  return {
    pid, session, uid: bsd.readUInt32LE(20), group: bsd.readUInt32LE(100), foreground: bsd.readUInt32LE(112),
    identity: `${bsd.readBigUInt64LE(120)}.${bsd.readBigUInt64LE(128)}`,
    zombie: bsd.readUInt32LE(4) === ZOMBIE,
  };
}
const sameProcess = (a: OwnedProcess, b: OwnedProcess) =>
  a.pid === b.pid && a.session === b.session && a.uid === b.uid && a.identity === b.identity;

function ownedSession(root: OwnedProcess): OwnedProcess[] | null {
  const currentRoot = processIdentity(root.pid);
  if ((currentRoot && !sameProcess(root, currentRoot)) || root.uid !== process.getuid?.() || root.session !== root.pid) {
    return null;
  }
  const bytes = native().proc_listpids(UID_ONLY, root.uid, pids, pids.byteLength);
  if (bytes <= 0 || bytes >= pids.byteLength) return null;
  const matches: OwnedProcess[] = [];
  for (const pid of pids.subarray(0, bytes / Int32Array.BYTES_PER_ELEMENT)) {
    if (pid > 1 && native().getsid(pid) === root.session) {
      const member = processIdentity(pid);
      if (member && !member.zombie && member.session === root.session && member.uid === root.uid) matches.push(member);
    }
  }
  const foreground = currentRoot?.foreground ?? root.foreground;
  return matches.sort((a, b) => Number(b.group === foreground) - Number(a.group === foreground));
}

export function signalOwned(processes: OwnedProcess[], signal: TerminalSignal): boolean {
  let clean = true;
  for (const candidate of processes) {
    const current = processIdentity(candidate.pid);
    if (!current || current.zombie || !sameProcess(candidate, current)) continue;
    try { process.kill(candidate.pid, signal); } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) clean = false;
    }
  }
  return clean;
}

export function signalRoot(root: OwnedProcess, signal: TerminalSignal): boolean {
  const current = processIdentity(root.pid);
  return current !== null && sameProcess(root, current) && !current.zombie && signalOwned([current], signal);
}

export async function stopOwned(root: OwnedProcess): Promise<boolean> {
  const initial = ownedSession(root);
  if (!initial) return false;
  const hungUp = signalOwned(initial, "SIGHUP");
  const terminated = signalOwned(initial, "SIGTERM");
  const deadline = performance.now() + 1_000;
  let remaining = ownedSession(root);
  while (remaining?.length && performance.now() < deadline) {
    await Bun.sleep(25);
    remaining = ownedSession(root);
  }
  if (!remaining) return false;
  if (remaining.length) {
    if (!signalOwned(remaining, "SIGKILL")) return false;
    const reapDeadline = performance.now() + 250;
    do {
      await Bun.sleep(25);
      remaining = ownedSession(root);
    } while (remaining?.length && performance.now() < reapDeadline);
  }
  return hungUp && terminated && remaining?.length === 0;
}
