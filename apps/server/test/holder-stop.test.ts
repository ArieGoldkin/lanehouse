import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { processIdentity } from "../../holder/src/platform.ts";
import { HolderClient } from "../../../packages/holder-client/src/index.ts";
import { reserveWebBuild } from "./ports.ts";
import { attach, echo, eventually, grid, openSession, openTerminal, RealLaunch } from "./real-terminal-fixture.ts";

const cli = new URL("../src/bin.ts", import.meta.url).pathname;
const entry = new URL("../../holder/src/bin.ts", import.meta.url).pathname;

async function stopCommand(directory: string, env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, "holder-stop", "--state-dir", directory], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", env,
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await child.exited;
  }
}

test("the holder starts even when its inherited directory has Bun configuration", async () => {
  const directory = await mkdtemp("/tmp/lh-holder-config-");
  const state = join(directory, "state");
  try {
    await writeFile(join(directory, "bunfig.toml"), "[invalid\n");
    await writeFile(join(directory, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "react" } }));
    const client = new URL("../../../packages/holder-client/src/index.ts", import.meta.url).pathname;
    const script = `import { ensureHolder } from ${JSON.stringify(client)};
      const spawn = Bun.spawn;
      let holderArgs;
      Bun.spawn = (args, options) => {
        holderArgs = args;
        return spawn(args, options);
      };
      const holder = await ensureHolder(Bun.argv[1], { timeoutMs: 5_000 });
      try { console.log(JSON.stringify({ holderArgs, terminals: (await holder.inventory()).terminals.length })); }
      finally { holder.close(); }`;
    const child = Bun.spawnSync([process.execPath, "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", "-e", script, state], {
      cwd: directory, stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    expect({ code: child.exitCode, stderr: child.stderr.toString().trim() }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(child.stdout.toString())).toMatchObject({
      holderArgs: expect.arrayContaining(["--tsconfig-override=/dev/null"]), terminals: 0,
    });
  } finally {
    try {
      const stopped = await stopCommand(state);
      expect(stopped.code).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 20_000);

test.each(["different", "unset", "unset at launch"] as const)(
  "a long-path holder uses a private location and stops with TMPDIR %s", async (scenario) => {
    const root = await mkdtemp("/tmp/lh-stop-env-");
    const directory = join(root, "s".repeat(100));
    const startupTemp = join(root, "startup");
    const changedTemp = join(root, "changed");
    let holder: Bun.Subprocess | undefined;
    try {
      await mkdir(directory, { mode: 0o700 });
      await mkdir(startupTemp, { mode: 0o700 });
      await mkdir(changedTemp, { mode: 0o700 });
      holder = Bun.spawn([process.execPath, "--no-env-file", entry, "--state-dir", directory], {
        stdin: "ignore", stdout: "ignore", stderr: "inherit",
        env: scenario === "unset at launch" ? {} : { TMPDIR: startupTemp },
      });
      const socketPath = await eventually(async () => {
        const record = Bun.file(join(directory, "holder.json"));
        if (await record.exists()) return (await record.json())?.socketPath as string | undefined;
      });
      const socketDir = dirname(socketPath);
      const parent = await realpath(dirname(socketDir));
      if (scenario === "unset at launch") expect(parent).not.toBe(await realpath("/tmp"));
      const stopEnv = scenario === "different" ? { TMPDIR: changedTemp } : {};
      expect(await stopCommand(directory, stopEnv))
        .toEqual({ code: 0, stdout: "Lanehouse holder stopped.", stderr: "" });
      expect(await holder.exited).toBe(0);
      expect(parent).not.toBe(await realpath(startupTemp));
      await expect(lstat(socketDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      if (holder?.exitCode === null && holder.signalCode === null) holder.kill("SIGTERM");
      await holder?.exited;
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000,
);

test.each(["missing directory", "stale socket", "missing record with a live holder", "listening holder"] as const)(
  "holder-stop reports the outcome for a %s", async (scenario) => {
    const directory = await mkdtemp("/tmp/lh-stop-");
    let holder: Bun.Subprocess | undefined;
    try {
      if (scenario === "missing directory") {
        await rm(directory, { recursive: true });
      } else {
        holder = Bun.spawn([process.execPath, "--no-env-file", entry, "--state-dir", directory], {
          stdin: "ignore", stdout: "ignore", stderr: "inherit",
        });
        const ready = await eventually(() => HolderClient.connect(directory).catch(() => undefined));
        ready.close();
      }

      if (scenario === "stale socket") {
        holder!.kill("SIGKILL");
        await holder!.exited;
      }
      if (scenario === "missing record with a live holder") await unlink(`${directory}/holder.json`);

      const result = await stopCommand(directory);
      if (scenario === "listening holder") {
        expect(result).toEqual({ code: 0, stdout: "Lanehouse holder stopped.", stderr: "" });
        expect(await holder!.exited).toBe(0);
      } else if (scenario === "missing record with a live holder") {
        expect(result).toEqual({ code: 1, stdout: "", stderr: "A Lanehouse holder is running but could not be reached." });
        expect(holder!.exitCode).toBeNull();
      } else {
        expect(result).toEqual({ code: 0, stdout: "No Lanehouse holder is running for this state directory.", stderr: "" });
      }
    } finally {
      if (holder?.exitCode === null && holder.signalCode === null) holder.kill();
      await holder?.exited;
      await rm(directory, { recursive: true, force: true });
    }
  }, 10_000,
);

test("holder-stop never opens a lock through a symlinked state directory", async () => {
  const directory = await mkdtemp("/tmp/lh-stop-symlink-");
  try {
    const target = `${directory}/target`;
    const alias = `${directory}/alias`;
    await mkdir(target, { mode: 0o700 });
    await symlink(target, alias);
    await expect(lstat(`${target}/holder.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    const result = await stopCommand(alias);
    await expect(lstat(`${target}/holder.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result).toEqual({ code: 1, stdout: "", stderr: "Unsafe holder state permissions" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a server started during holder shutdown waits and opens a shell on a fresh holder", async () => {
  // Prepare the assets before timing holder replacement, including on a cold checkout.
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const releaseBuild = await reserveWebBuild(repository);
  try {
    const build = Bun.spawn([process.execPath, "--no-env-file", "./apps/web/build.ts"], {
      cwd: repository, stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    try {
      expect(await build.exited).toBe(0);
    } finally {
      if (build.exitCode === null && build.signalCode === null) build.kill();
      await build.exited;
    }
  } finally {
    releaseBuild();
  }
  const launch = await RealLaunch.create();
  let peer: HolderClient | undefined;
  let holder: Bun.Subprocess | undefined;
  try {
    holder = Bun.spawn([process.execPath, "--no-env-file", entry, "--state-dir", launch.directory], {
      stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    peer = await eventually(() => HolderClient.connect(launch.directory).catch(() => undefined));
    const oldEpoch = peer.epoch;
    const shell = await peer.rpc("spawn", {
      epoch: oldEpoch, terminalId: crypto.randomUUID(), ordinal: 1, profile: "default", role: "shell",
      cwd: launch.directory, name: "Shell fixture", grid, env: {},
      argv: ["/bin/sh", "-c", "umask 077; trap '' HUP; trap ': > stopping' TERM; : > ready; while :; do :; done"],
    });
    await eventually(async () => await Bun.file(`${launch.directory}/ready`).exists() || undefined);
    holder.kill("SIGTERM");
    await eventually(async () => await Bun.file(`${launch.directory}/stopping`).exists() || undefined);
    expect(holder.exitCode).toBeNull();
    const started = performance.now();
    const server = await launch.start();
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(await holder.exited).toBe(0);
    expect(processIdentity(shell.pid!)).toBeNull();
    expect(launch.epoch).not.toBe(oldEpoch);
    const control = await launch.connect(server);
    const session = await openSession(control.peer, launch.directory);
    const target = await openTerminal(control.peer, session, launch.epoch);
    const { view } = await attach(control.peer, target);
    await echo(view, target, control.serverLaunchId, "after-holder-shutdown");
  } finally {
    peer?.close();
    if (holder?.exitCode === null && holder.signalCode === null) holder.kill();
    await holder?.exited;
    await launch.close();
  }
}, 30_000);
