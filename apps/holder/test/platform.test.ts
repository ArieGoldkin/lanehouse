import { expect, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

// Darwin's <sys/proc_info.h> lists an 8-byte { fd, type } row per descriptor.
const PROC_PIDLISTFDS = 1;
const PROC_FP_CLEXEC = 0x2;
const SOCKET = { type: 2, info: 3 }; // PROC_FDTYPE_SOCKET, PROC_PIDFDSOCKETINFO
const PIPE = { type: 6, info: 6 }; // PROC_FDTYPE_PIPE, PROC_PIDFDPIPEINFO

// Close-on-exec keeps the parent ends out of later children so EOF still detects parent death.
test.skipIf(process.platform !== "darwin")("the parent ends of extra stdio pipes are close-on-exec", async () => {
  const { symbols, close } = dlopen("libSystem.B.dylib", {
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
  });
  function descriptors() {
    const buffer = new Uint8Array(8 * 4096);
    const size = symbols.proc_pidinfo(process.pid, PROC_PIDLISTFDS, 0n, buffer, buffer.byteLength);
    if (size <= 0 || size >= buffer.byteLength || size % 8 !== 0) throw new Error("Cannot list process descriptors");
    const rows = new DataView(buffer.buffer);
    const files = new Map<number, number>();
    for (let offset = 0; offset < size; offset += 8) {
      files.set(rows.getInt32(offset, true), rows.getUint32(offset + 4, true));
    }
    return files;
  }
  const before = descriptors();
  const child = spawn("/bin/sh", ["-c", "IFS= read -r line <&3"], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const finished = once(child, "close");
  try {
    const flags: boolean[] = [];
    const buffer = new Uint8Array(4096);
    const info = new DataView(buffer.buffer);
    for (const [fd, type] of descriptors()) {
      if (before.has(fd)) continue;
      const descriptor = [SOCKET, PIPE].find((descriptor) => descriptor.type === type);
      if (!descriptor) continue;
      const size = symbols.proc_pidfdinfo(process.pid, fd, descriptor.info, buffer, buffer.byteLength);
      if (size < 8) throw new Error(`Cannot read flags for extra stdio descriptor ${fd}`);
      // proc_fileinfo starts with fi_openflags followed by fi_status.
      flags.push((info.getUint32(4, true) & PROC_FP_CLEXEC) !== 0);
    }
    expect(flags).toEqual([true, true]);
  } finally {
    child.kill();
    await finished;
    close();
  }
});

test.skipIf(process.platform !== "darwin")("the Claude provider reports descriptor exhaustion without an unhandled event", async () => {
  const fixture = fileURLToPath(new URL("./platform-pipe-limit-fixture.ts", import.meta.url));
  const child = Bun.spawn(["/bin/sh", "-c", 'ulimit -n 64 && exec "$0" --no-env-file "$1"', process.execPath, fixture], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect({ code, stdout: stdout.trim(), stderr: stderr.trim() }).toEqual({
    code: 0, stdout: "Could not open protocol child pipes. Check the open file descriptor limit (EMFILE).", stderr: "",
  });
});
