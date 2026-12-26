import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { terminalEnvironment } from "../src/terminal-environment.ts";

test("a timed-out login PATH probe stops the shell and its background child", async () => {
  const directory = await mkdtemp("/tmp/lh-path-probe-");
  const shell = join(directory, "shell");
  const record = join(directory, "pids");
  try {
    await writeFile(shell, [
      "#!/bin/sh",
      '[ ! -e "$HOME/pids" ] || exit 0',
      "/bin/sleep 30 &",
      'printf "%s %s\\n" "$$" "$!" > "$HOME/pids"',
      'wait "$!"',
    ].join("\n"), { mode: 0o700 });

    const warnings: string[] = [];
    const { pathFallback } = await terminalEnvironment({ PATH: "/bin" }, (message) => warnings.push(message),
      { homedir: directory, username: "fixture", shell }, undefined, undefined, { timeout: 2_500 });
    const pids = await probePids(record);
    expect(pids).toHaveLength(2);
    for (const pid of pids) {
      const deadline = performance.now() + 1000;
      while (await isRunning(pid) && performance.now() < deadline) await Bun.sleep(10);
      expect(await isRunning(pid)).toBe(false);
    }
    expect(pathFallback).toBe(true);
    expect(warnings).toEqual(["Could not read the login shell PATH (time limit of 2500 ms). Using the available system PATH."]);
  } finally {
    for (const pid of (await probePids(record)).reverse()) {
      if (await isRunning(pid)) process.kill(pid, "SIGKILL");
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 8_000);

test("a successful login PATH probe stops a background child that holds stdout open", async () => {
  const directory = await mkdtemp("/tmp/lh-path-probe-");
  const shell = join(directory, "shell");
  const record = join(directory, "pids");
  try {
    await writeFile(shell, [
      "#!/bin/sh",
      "/bin/sleep 1",
      'PATH=/fixture/bin:/bin /bin/sh -c "$2"',
      "/bin/sleep 40 &",
      'printf "%s\\n" "$!" >> "$HOME/pids"',
      "exit 0",
    ].join("\n"), { mode: 0o700 });

    const warnings: string[] = [];
    const start = performance.now();
    const { environment, pathFallback } = await terminalEnvironment(
      { PATH: "/bin" }, (message) => warnings.push(message), { homedir: directory, username: "fixture", shell },
      undefined, undefined, { timeout: 3_000 },
    );
    const elapsed = performance.now() - start;
    expect(environment.PATH).toBe("/fixture/bin:/bin");
    expect(pathFallback).toBe(false);
    expect(warnings).toEqual([]);
    expect(elapsed).toBeLessThan(5_000);

    const pids = await probePids(record);
    expect(pids).toHaveLength(1);
    const [pid] = pids as [number];
    const deadline = performance.now() + 1000;
    while (await isRunning(pid) && performance.now() < deadline) await Bun.sleep(10);
    expect(await isRunning(pid)).toBe(false);
  } finally {
    for (const pid of await probePids(record)) {
      if (await isRunning(pid)) process.kill(pid, "SIGKILL");
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 35_000);

test.each([
  ["success", ['PATH=/fixture/bin:/bin /bin/sh -c "$2"', "exit 0"], undefined],
  ["no answer", ["exit 0"], "no answer"],
  ["non-zero exit", ['PATH=/fixture/bin:/bin /bin/sh -c "$2"', "exit 7"], "exit code 7"],
  ["signal", ["kill -TERM $$"], "signal SIGTERM"],
] as const)("a login shell with a separate-session helper settles on %s", async (_label, ending, reason) => {
  const directory = await mkdtemp("/tmp/lh-path-session-");
  const shell = join(directory, "shell");
  const record = join(directory, "pids");
  const stateDir = join(directory, "state");
  try {
    await writeFile(join(directory, "helper.ts"), `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const child = spawn("/bin/sleep", ["30"], { detached: true, stdio: "inherit" });
      writeFileSync(new URL("pids", import.meta.url), String(child.pid));
      child.unref();
    `);
    await writeFile(shell, ["#!/bin/sh", '"$FIXTURE_BUN" --no-env-file "$HOME/helper.ts" || exit 1', ...ending].join("\n"),
      { mode: 0o700 });
    const warnings: string[] = [];
    const start = performance.now();
    const { environment, pathFallback } = await terminalEnvironment({ PATH: "/bin", LANEHOUSE_APP_RESOURCES: "/app/resources",
      FIXTURE_BUN: process.execPath }, (message) => warnings.push(message), { homedir: directory, username: "fixture", shell },
      undefined, undefined, { stateDir, timeout: 3_500 });
    if (reason) {
      expect(warnings).toEqual([`Could not read the login shell PATH (${reason}). Using the available system PATH.`]);
      expect(environment.PATH).toBe("/bin");
      expect(pathFallback).toBe(true);
    } else {
      expect(environment.PATH).toBe("/fixture/bin:/bin");
      expect(pathFallback).toBe(false);
      expect(warnings).toEqual([]);
      expect(JSON.parse(await readFile(join(stateDir, "login-path.json"), "utf8"))).toBe("/fixture/bin:/bin");
    }
    expect(performance.now() - start).toBeLessThan(2_750);
    const pids = await probePids(record);
    expect(pids).toHaveLength(1);
    expect(await isRunning(pids[0]!)).toBe(true);
  } finally {
    for (const pid of await probePids(record)) {
      if (await isRunning(pid)) process.kill(pid, "SIGKILL");
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 8_000);

test.each([
  ["exits non-zero after printing PATH", "exit 7", "exit code 7"],
  ["receives a signal after printing PATH", "kill -TERM $$", "signal SIGTERM"],
  ["exceeds the stdout limit after printing PATH", "/bin/dd if=/dev/zero bs=1024 count=129 2>/dev/null", "too much output"],
  ["exceeds the stderr limit after printing PATH", "/bin/dd if=/dev/zero bs=1024 count=129 3>&2 2>/dev/null 1>&3", "too much output"],
])("a login PATH probe falls back when the shell %s", async (_label, ending, reason) => {
  const directory = await mkdtemp("/tmp/lh-path-probe-");
  const shell = join(directory, "shell");
  try {
    await writeFile(shell, ["#!/bin/sh", 'PATH=/fixture/bin:/bin /bin/sh -c "$2"',
      "printf 'fixture stderr\n' >&2", ending].join("\n"), { mode: 0o700 });
    const warnings: string[] = [];
    const { environment, pathFallback } = await terminalEnvironment(
      { PATH: "/bin" }, (message) => warnings.push(message), { homedir: directory, username: "fixture", shell },
    );
    expect(environment.PATH).toBe("/bin");
    expect(pathFallback).toBe(true);
    expect(warnings).toEqual([`Could not read the login shell PATH (${reason}). Using the available system PATH.`]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an executable shell with a missing interpreter reports that it could not start", async () => {
  const directory = await mkdtemp("/tmp/lh-path-start-");
  const shell = join(directory, "shell");
  try {
    await writeFile(shell, "#!/fixture/missing-interpreter\n", { mode: 0o700 });
    const warnings: string[] = [];
    const { pathFallback } = await terminalEnvironment({ PATH: "/bin" }, (message) => warnings.push(message),
      { homedir: directory, username: "fixture", shell });
    expect(pathFallback).toBe(true);
    expect(warnings).toEqual(["Could not read the login shell PATH (could not start). Using the available system PATH."]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function probePids(record: string): Promise<number[]> {
  try {
    return (await readFile(record, "utf8")).trim().split(/\s+/).map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
}

async function isRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return true;
    // A container's PID 1 may leave a terminated orphan unreaped.
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch (error) {
    if (!["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return false;
  }
}
