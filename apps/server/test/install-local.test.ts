import { expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));

async function withLocalPath(run: (home: string, bin: string, caller: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "lanehouse install's "));
  try {
    const bin = join(home, ".local", "bin");
    const caller = join(home, "project");
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await mkdir(caller, { mode: 0o700 });
    await symlink(process.execPath, join(bin, "bun"));
    await run(home, bin, caller);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function command(args: string[], home: string, bin: string, cwd = checkout) {
  const child = Bun.spawn(args, { cwd, env: { HOME: home, PATH: bin }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

const lifecycle = (action: "install" | "uninstall", home: string, bin: string) =>
  command([process.execPath, "--no-env-file", "./scripts/install-local.ts", action], home, bin);

test("reinstalling on the user's PATH preserves the launcher", async () => {
  await withLocalPath(async (home, bin) => {
    const launcher = join(bin, "lanehouse");
    expect((await lifecycle("install", home, bin)).code).toBe(0);
    const original = await stat(launcher);
    expect(original.uid).toBe(process.getuid!());
    expect(original.mode & 0o700).toBe(0o700);
    expect((await lifecycle("install", home, bin)).stdout).toContain("already installed");
    expect((await stat(launcher)).ino).toBe(original.ino);
  });
});

test("runs the repaired launcher from another directory and uninstalls it idempotently", async () => {
  await withLocalPath(async (home, bin, cwd) => {
    const launcher = join(bin, "lanehouse");
    expect((await lifecycle("install", home, bin)).code).toBe(0);
    await chmod(launcher, 0o600);
    expect((await lifecycle("install", home, bin)).code).toBe(0);
    expect((await stat(launcher)).mode & 0o777).toBe(0o700);
    const started = await command(["lanehouse", "invalid-command", "--state-dir", join(home, "unused")], home, bin, cwd);
    expect(started.code).toBe(1);
    expect(started.stderr).toContain("Unknown Lanehouse command");
    expect((await lifecycle("uninstall", home, bin)).code).toBe(0);
    expect(await Bun.file(launcher).exists()).toBe(false);
    expect((await lifecycle("uninstall", home, bin)).code).toBe(0);
  });
});

test("keeps an independent executable that already occupies the launcher path", async () => {
  await withLocalPath(async (home, bin) => {
    const launcher = join(bin, "lanehouse");
    const foreign = "#!/bin/sh\nexit 7\n";
    await writeFile(launcher, foreign, { mode: 0o700 });
    expect((await lifecycle("install", home, bin)).stderr).toContain("kept existing");
    await chmod(launcher, 0o600);
    expect((await lifecycle("install", home, bin)).stderr).toContain("kept existing");
    expect((await lifecycle("uninstall", home, bin)).code).toBe(0);
    expect(await Bun.file(launcher).text()).toBe(foreign);
  });
});

test("install and uninstall recover an interrupted launcher hard link", async () => {
  await withLocalPath(async (home, bin) => {
    expect((await lifecycle("install", home, bin)).code).toBe(0);
    const launcher = join(bin, "lanehouse");
    const original = await stat(launcher);
    const unrelated = await mkdtemp(join(bin, ".lanehouse-install-"));
    await writeFile(join(unrelated, "launcher"), await Bun.file(launcher).text(), { mode: 0o755 });
    for (const action of ["install", "uninstall"] as const) {
      const abandoned = await mkdtemp(join(bin, ".lanehouse-install-"));
      await link(launcher, join(abandoned, "launcher"));
      expect((await stat(launcher)).nlink).toBe(2);
      expect((await lifecycle(action, home, bin)).code).toBe(0);
      expect(await stat(abandoned).catch(() => undefined)).toBeUndefined();
      expect(await Bun.file(join(unrelated, "launcher")).exists()).toBe(true);
      if (action === "install") {
        const recovered = await stat(launcher);
        expect(recovered.nlink).toBe(1);
        expect(recovered.ino).toBe(original.ino);
      } else {
        expect(await Bun.file(launcher).exists()).toBe(false);
      }
    }
  });
});

test("uses the home fallback and prints a PATH hint when no suitable folder is on PATH", async () => {
  await withLocalPath(async (home, _bin, caller) => {
    await chmod(caller, 0o777);
    const fallback = join(home, ".local", "bin");
    const result = await lifecycle("install", home, caller);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Add ${fallback} to your PATH`);
    expect(await Bun.file(join(fallback, "lanehouse")).exists()).toBe(true);
    expect(await Bun.file(join(caller, "lanehouse")).exists()).toBe(false);
    expect((await lifecycle("uninstall", home, caller)).code).toBe(0);
    expect(await Bun.file(join(fallback, "lanehouse")).exists()).toBe(false);
  });
});

test("installs in the home bin instead of a writable project PATH entry", async () => {
  await withLocalPath(async (home, bin, caller) => {
    const projectBin = join(caller, "node_modules", ".bin");
    await rm(bin, { recursive: true });
    await mkdir(projectBin, { recursive: true, mode: 0o700 });
    const fallback = join(home, ".local", "bin");
    const result = await lifecycle("install", home, projectBin);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Add ${fallback} to your PATH`);
    expect(await Bun.file(join(fallback, "lanehouse")).exists()).toBe(true);
    expect(await Bun.file(join(projectBin, "lanehouse")).exists()).toBe(false);
  });
});

test("names the old checkout bin when it shadows the launcher on PATH", async () => {
  await withLocalPath(async (home, _bin, caller) => {
    const legacyBin = join(caller, "bin");
    const legacySource = join(caller, "apps", "server", "src");
    await mkdir(legacyBin);
    await mkdir(legacySource, { recursive: true });
    await writeFile(join(legacySource, "bin.ts"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await symlink("../apps/server/src/bin.ts", join(legacyBin, "lanehouse"));
    const result = await lifecycle("install", home, legacyBin);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Remove the old checkout bin directory ${legacyBin} from PATH`);
    expect(await Bun.file(join(home, ".local", "bin", "lanehouse")).exists()).toBe(false);
  });
});

const macTest = test.skipIf(process.platform !== "darwin");
const appPath = (home: string) => join(home, "Applications", "Lanehouse.app");
const appExecutable = (home: string) => join(appPath(home), "Contents", "MacOS", "Lanehouse");
const appResource = (home: string, name: string) => join(appPath(home), "Contents", "Resources", name);

async function stubAlert(home: string) {
  await writeFile(appResource(home, "osascript"),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/alert"\n', { mode: 0o700 });
  return join(home, "alert");
}

async function waitForFile(path: string) {
  const deadline = performance.now() + 2000;
  do {
    const contents = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (contents) return contents;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${path}`);
}

macTest("installs, replaces, and uninstalls the Lanehouse app bundle", async () => {
  await withLocalPath(async (home, bin) => {
    const app = appPath(home);
    // An existing CLI-only install still gets the app when the installer runs again.
    const checkoutLauncher = join(checkout, "bin", "lanehouse");
    const quoted = "'" + checkoutLauncher.replaceAll("'", "'\\''") + "'";
    await writeFile(join(bin, "lanehouse"), `#!/bin/sh\n# Installed by Lanehouse for this checkout.\nexec ${quoted} "$@"\n`, { mode: 0o755 });
    expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
    const plist = await readFile(join(app, "Contents", "Info.plist"), "utf8");
    expect(plist).toContain("<key>CFBundleExecutable</key>\n<string>Lanehouse</string>");
    expect(plist).toContain("<key>CFBundleIconFile</key>\n<string>Lanehouse.icns</string>");
    expect((await readFile(join(app, "Contents", "Resources", "Lanehouse.icns"))).subarray(0, 4).toString()).toBe("icns");
    expect((await stat(join(app, "Contents", "MacOS", "Lanehouse"))).mode & 0o100).toBe(0o100);

    const stale = join(app, "Contents", "Resources", "stale.txt");
    await writeFile(stale, "old app resource");
    expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
    expect(await Bun.file(stale).exists()).toBe(false);
    expect(await readFile(join(app, "Contents", "Info.plist"), "utf8")).toBe(plist);
    expect(await lifecycle("uninstall", home, bin)).toMatchObject({ code: 0 });
    await expect(stat(app)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(home, "Applications"))).resolves.toBeDefined();
  });
});

macTest("the app uses the installed launcher and runtime with Finder's environment", async () => {
  await withLocalPath(async (home, bin, caller) => {
    expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
    await stubAlert(home);
    const received = join(home, "launch-args");
    await writeFile(join(bin, "lanehouse"), `#!/bin/sh\nset -e\ncommand -v bun >/dev/null\n` +
      `printf '%s\\n' "$HOME" "$PWD" "$#" "\${PATH%%:*}" "$LANEHOUSE_APP_RESOURCES" >"$HOME/launch-args.pending"\n` +
      `mv "$HOME/launch-args.pending" "$HOME/launch-args"\n`);
    const result = await command([appExecutable(home)], home, caller, caller);
    expect(result.code).toBe(0);
    // The server treats this exact PATH entry as the app's own, so it still reads the login shell PATH.
    const resources = join(appPath(home), "Contents", "MacOS") + "/../Resources";
    expect(await waitForFile(received)).toBe([home, home, "0", resources, resources, ""].join("\n"));
  });
});

macTest.each(["missing launcher", "dangling Bun", "launcher exits non-zero"] as const)(
  "an app click reports %s once and keeps private diagnostics", async (failure) => {
    await withLocalPath(async (home, bin, caller) => {
      expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
      const launcher = join(bin, "lanehouse");
      if (failure === "missing launcher") await rm(launcher);
      else if (failure === "dangling Bun") {
        const bun = appResource(home, "bun");
        await rm(bun);
        await symlink(join(home, "removed-bun"), bun);
        await writeFile(launcher, "#!/bin/sh\nexec /usr/bin/env bun --version\n");
      } else {
        await writeFile(launcher, "#!/bin/sh\nprintf 'launcher stdout\\n'\nprintf 'launcher stderr\\n' >&2\nexit 7\n");
      }
      const alert = await stubAlert(home);
      await command([appExecutable(home)], home, caller, caller);
      const call = await waitForFile(alert);
      const state = join(home, ".lanehouse");
      const log = join(state, "app-launch.log");
      expect(call.trim().split("\n")).toHaveLength(1);
      expect(call).toContain('display alert "Lanehouse could not start or stopped unexpectedly"');
      expect(call).toContain("run lanehouse in a terminal");
      expect(call).toContain(log);
      expect((await stat(state)).mode & 0o777).toBe(0o700);
      expect((await stat(log)).mode & 0o777).toBe(0o600);
      expect((await readFile(log, "utf8")).trim()).not.toBe("");
    });
  },
);

macTest.each(["public", "symlinked"] as const)(
  "the app refuses a %s state directory and explains why", async (kind) => {
    await withLocalPath(async (home, bin, caller) => {
      expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
      const state = join(home, ".lanehouse");
      if (kind === "public") {
        await mkdir(state);
        await chmod(state, 0o755);
      } else {
        await mkdir(join(home, "real-state"), { mode: 0o700 });
        await symlink(join(home, "real-state"), state);
      }
      await writeFile(join(bin, "lanehouse"), '#!/bin/sh\ntouch "$HOME/launched"\n');
      const alert = await stubAlert(home);
      await command([appExecutable(home)], home, caller, caller);
      const call = await waitForFile(alert);
      expect(call.trim().split("\n")).toHaveLength(1);
      expect(call).toContain("~/.lanehouse must be private (mode 0700)");
      expect(call).not.toContain("app-launch.log");
      expect(await Bun.file(join(state, "app-launch.log")).exists()).toBe(false);
      expect(await Bun.file(join(home, "launched")).exists()).toBe(false);
    });
  },
);

macTest("the app follows a Bun PATH symlink after its old target is removed", async () => {
  await withLocalPath(async (home, bin) => {
    const bun = join(bin, "bun");
    const oldBun = join(home, "old-bun");
    await writeFile(oldBun, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await rm(bun);
    await symlink(oldBun, bun);
    expect(await lifecycle("install", home, bin)).toMatchObject({ code: 0 });
    const bundledBun = appResource(home, "bun");
    expect(await readlink(bundledBun)).toBe(bun);
    await rm(bun);
    await symlink(process.execPath, bun);
    await rm(oldBun);
    expect((await command([bundledBun, "--version"], home, bin)).stdout.trim()).toBe(Bun.version);
  });
});

macTest("install and uninstall preserve an unrelated app at the same path", async () => {
  await withLocalPath(async (home, bin) => {
    const app = appPath(home);
    await mkdir(app, { recursive: true });
    const foreign = join(app, "foreign.txt");
    await writeFile(foreign, "keep me");
    expect((await lifecycle("install", home, bin)).stderr).toContain(`kept existing app at ${app}`);
    expect(await Bun.file(join(bin, "lanehouse")).exists()).toBe(false);
    const uninstall = await lifecycle("uninstall", home, bin);
    expect(uninstall.code).toBe(0);
    expect(uninstall.stdout).toContain(`kept existing app at ${app}`);
    expect(await readFile(foreign, "utf8")).toBe("keep me");
  });
});

macTest("an unwritable Applications folder is refused before installing the CLI", async () => {
  await withLocalPath(async (home, bin) => {
    const applications = join(home, "Applications");
    await mkdir(applications, { mode: 0o555 });
    try {
      expect(await lifecycle("install", home, bin)).toMatchObject({
        code: 1,
        stderr: `Check that ${applications} is user-owned and writable.\n`,
      });
      expect(await Bun.file(join(bin, "lanehouse")).exists()).toBe(false);
    } finally {
      await chmod(applications, 0o755);
    }
  });
});
