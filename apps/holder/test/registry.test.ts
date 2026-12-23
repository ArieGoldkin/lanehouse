import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpawnSpec } from "../../../packages/contracts/src/holder.ts";
import * as loginShell from "../src/login-shell.ts";
import { Registry } from "../src/registry.ts";

function shellSpec(registry: Registry, cwd: string, shell: string): SpawnSpec {
  return {
    epoch: registry.epoch, terminalId: randomUUID(), ordinal: 1, name: "Shell", role: "shell", profile: "default",
    cwd, argv: [shell, "-l"], env: { HOME: cwd, ZDOTDIR: cwd, SHELL: shell, PATH: "/bin" },
    grid: { cols: 80, rows: 24 },
  };
}

test.each(["ENOENT", "EACCES"])("reselects a login shell after %s without another admission", async (code) => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const cwd = await mkdtemp("/tmp/lh-spawn-retry-");
  const shell = join(cwd, "unavailable");
  const spec = shellSpec(registry, cwd, shell);
  if (code === "EACCES") await writeFile(shell, "#!/bin/sh\n", { mode: 0o600 });
  const spawn = spyOn(Bun, "spawn");
  try {
    const terminal = await registry.spawn(spec);
    expect(terminal).toMatchObject({ terminalId: spec.terminalId, ordinal: spec.ordinal, lifecycle: "running" });
    expect(registry.baseline().admittedOrdinal).toBe(spec.ordinal);
    expect(await registry.spawn(spec)).toEqual(terminal);
    expect(spawn).toHaveBeenCalledTimes(2);
    const fallback = (spawn.mock.calls[1]?.[0] as string[] | undefined)?.[0];
    expect(fallback).toBeString();
    expect(fallback).not.toBe(shell);
    expect(spawn).toHaveBeenLastCalledWith([fallback, "-l"], expect.objectContaining({
      env: expect.objectContaining({ SHELL: fallback }),
    }));
  } finally {
    spawn.mockRestore();
    const session = registry.sessions.get(spec.terminalId);
    if (session) await registry.stop(session, true);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("skips the failed account shell and reports failure after exactly one reselection", async () => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const cwd = await mkdtemp("/tmp/lh-spawn-failed-");
  const shell = "/bin/sh";
  const spec = shellSpec(registry, cwd, shell);
  spec.env.SHELL = "/bin/bash";
  const account = spyOn(loginShell, "accountLoginShell").mockReturnValue(shell);
  const spawn = spyOn(Bun, "spawn")
    .mockImplementation(() => { throw Object.assign(new Error("fixture"), { code: "ENOENT", path: shell }); });
  try {
    await expect(registry.spawn(spec)).rejects.toMatchObject({ code: "SPAWN_FAILED" });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith(["/bin/bash", "-l"], expect.any(Object));
    expect(registry.all()).toEqual([]);
    expect(registry.active).toBe(0);
  } finally {
    spawn.mockRestore();
    account.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("does not retry a non-default shell profile as a login shell", async () => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const cwd = await mkdtemp("/tmp/lh-spawn-profile-");
  const shell = join(cwd, "unavailable");
  const spec = { ...shellSpec(registry, cwd, shell), profile: "custom" };
  const account = spyOn(loginShell, "accountLoginShell").mockReturnValue("/bin/sh");
  const spawn = spyOn(Bun, "spawn")
    .mockImplementation(() => { throw Object.assign(new Error("fixture"), { code: "ENOENT", path: shell }); });
  try {
    await expect(registry.spawn(spec)).rejects.toMatchObject({ code: "SPAWN_FAILED" });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    spawn.mockRestore();
    account.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("refuses to cancel a drain after accepting a shutdown request", () => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  registry.beginDrain();
  registry.requestShutdown();
  expect(() => registry.cancelDrain()).toThrow(expect.objectContaining({ code: "BUSY" }));
  expect(registry.baseline().draining).toBe(true);
});

test("removes a closed terminal that exits after the stop wait", async () => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const key = { terminalId: randomUUID(), epoch: registry.epoch };
  await registry.spawn({
    ...key, ordinal: 1, name: "Shell", role: "fixture", profile: "shell",
    cwd: "/tmp", argv: ["/bin/sh", "-c", "read line"], env: {}, grid: { cols: 80, rows: 24 },
  });
  const session = registry.get(key);
  const pty = session.pty!;
  const cleanup = spyOn(pty, "stop").mockResolvedValue(false);
  try {
    const stopped = await registry.stop(session, true);
    expect(stopped.lifecycle).toBe("stopping");
    expect(registry.get(key)).toBe(session);
    pty.input(Buffer.from("exit\n"));
    await pty.finished;
    expect(registry.all()).toEqual([]);
  } finally {
    cleanup.mockRestore();
    if (pty.proc.exitCode === null && pty.proc.signalCode === null) pty.proc.kill("SIGKILL");
    await pty.finished;
  }
});

test("stop reports a cleanup failure in the exit descriptor and still closes the terminal", async () => {
  const registry = new Registry(randomUUID(), () => {}, () => {}, () => {});
  const key = { terminalId: randomUUID(), epoch: registry.epoch };
  await registry.spawn({
    ...key, ordinal: 1, name: "Shell", role: "fixture", profile: "shell",
    cwd: "/tmp", argv: ["/bin/sh", "-c", "read line"], env: {}, grid: { cols: 80, rows: 24 },
  });
  const session = registry.get(key);
  const pty = session.pty!;
  const cleanup = spyOn(pty, "stop")
    .mockImplementationOnce(async () => {
      pty.input(Buffer.from("exit\n"));
      await pty.finished;
      return false;
    })
    .mockResolvedValue(false);
  try {
    const stopped = await registry.stop(session, false);
    expect(stopped).toMatchObject({ lifecycle: "exited", exit: { cleanupFailed: true } });
    expect(registry.get(key).descriptor).toEqual(stopped);
    expect(await registry.stop(session, true)).toEqual(stopped);
    expect(registry.all()).toEqual([]);
  } finally {
    if (pty.proc.exitCode === null && pty.proc.signalCode === null) pty.proc.kill("SIGKILL");
    await pty.finished;
    cleanup.mockRestore();
  }
});

test("refuses another redraw during cooldown after the first redraw finishes", async () => {
  const restored = Promise.withResolvers<void>();
  let resized = false;
  const registry = new Registry(randomUUID(), (frame) => {
    if (frame.type !== "inventory-change" || !frame.descriptor) return;
    if (frame.descriptor.grid.cols === 81) resized = true;
    if (resized && frame.descriptor.grid.cols === 80) restored.resolve();
  }, () => {}, () => {});
  const key = { terminalId: randomUUID(), epoch: registry.epoch };
  await registry.spawn({
    ...key, ordinal: 1, name: "Shell", role: "fixture", profile: "shell",
    cwd: "/tmp", argv: ["/bin/sh", "-c", "read line"], env: {}, grid: { cols: 80, rows: 24 },
  });
  const session = registry.get(key);
  try {
    const failed = () => restored.reject(new Error("Redraw did not restore the original grid"));
    expect(registry.redraw(session, failed)).toBe(true);
    await restored.promise;
    expect(session.nudging).toBe(false);
    expect(registry.redraw(session, failed)).toBe(false);
  } finally { await registry.stop(session, true); }
});
