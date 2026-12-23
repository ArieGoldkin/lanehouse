import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";

test.skipIf(process.platform !== "darwin")("releases the provider gate on the first spawn before any await", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-gate-"));
  const id = crypto.randomUUID();
  const marker = join(directory, `protocol-child-${id}.json`);
  const owner = new ClaudeProcesses(directory);
  // Reproduce a late start through the provider. Extra stdio can
  // cause Bun to deliver "spawn" inside spawn() on the first turn of bun test.
  const launched = owner.spawn({
    command: "/bin/sh", args: ["-c", 'test -f "$1" && printf "started\\n"', "gate", marker],
    cwd: directory, env: {}, signal: new AbortController().signal,
  }, id, () => {});
  const ready = Promise.withResolvers<string>();
  launched.child.stdout.once("data", (data: Buffer) => ready.resolve(data.toString()));
  launched.child.once("error", ready.reject);
  const timeout = setTimeout(() => ready.reject(new Error("The provider launch gate did not open")), 2000);
  try {
    expect(await ready.promise).toBe("started\n");
  } finally {
    clearTimeout(timeout);
    try {
      await launched.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

async function failRunningProvider(trigger: (child: ChildProcess) => void) {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-pipe-error-"));
  const id = crypto.randomUUID();
  const marker = join(directory, `protocol-child-${id}.json`);
  const reported = Promise.withResolvers<void>();
  const owner = new ClaudeProcesses(directory);
  const launched = owner.spawn({
    command: "/bin/sleep", args: ["30"], cwd: directory, env: {}, signal: new AbortController().signal,
  }, id, reported.resolve);
  const child = launched.child as ChildProcess;
  const timeout = setTimeout(() => reported.reject(new Error("The provider did not report the error")), 2000);
  try {
    expect(existsSync(marker)).toBe(true);
    trigger(child);
    await reported.promise;
    expect(existsSync(marker)).toBe(false);
    return child.signalCode;
  } finally {
    clearTimeout(timeout);
    try {
      await launched.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

test.skipIf(process.platform !== "darwin").each([3, 4])(
  "an error on Claude pipe fd %i kills the provider and reports exit",
  async (fd) => {
    const signal = await failRunningProvider((child) => {
      child.stdio[fd]!.emit("error", new Error("test pipe error"));
    });
    expect(signal).toBe("SIGKILL");
  },
);

test.skipIf(process.platform !== "darwin")("an asynchronous child spawn error reports exit and clears ownership", async () => {
  // Inject the event while the child is live, so its natural exit cannot satisfy the assertion.
  await failRunningProvider((child) => child.emit("error", new Error("test spawn error")));
});

test.skipIf(process.platform !== "darwin")("reports Claude exit while inherited stderr is still open", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lanehouse-stderr-hold-"));
  const id = crypto.randomUUID();
  const marker = join(directory, `protocol-child-${id}.json`);
  const release = join(directory, "release-stderr");
  const fixture = fileURLToPath(new URL("./claude-process-stderr-fixture.ts", import.meta.url));
  const reported = Promise.withResolvers<boolean>();
  const closed = Promise.withResolvers<void>();
  let stderrClosed = false;
  const owner = new ClaudeProcesses(directory);
  const launched = owner.spawn({
    command: process.execPath, args: ["--no-env-file", fixture, marker, release],
    cwd: directory, env: { PATH: "/bin:/usr/bin" }, signal: new AbortController().signal,
  }, id, () => reported.resolve(stderrClosed), () => {});
  (launched.child as ChildProcess).stderr!.once("close", () => {
    stderrClosed = true;
    closed.resolve();
  });
  try {
    expect(await reported.promise).toBe(false);
  } finally {
    writeFileSync(release, "");
    try {
      await launched.close();
      await closed.promise;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
