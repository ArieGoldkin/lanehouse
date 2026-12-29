import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launcher, writeApp } from "../../../scripts/install-local.ts";
import { writeShim } from "../src/lanes/shim.ts";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
const invalidConfig = "[invalid\n";
const compilerConfig = JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "fixtureJsx" } });
const noHolder = "No Lanehouse holder is running for this state directory.";
const bunRecorder = '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/bun-args"\nexec "$FIXTURE_BUN" "$@"\n';

async function expectCompilerOverride(home: string) {
  const args = (await readFile(join(home, "bun-args"), "utf8")).trim().split("\n");
  expect(args).toContain("--tsconfig-override=/dev/null");
}

async function withConfig(run: (fixture: {
  home: string; project: string; bin: string; state: string; env: Record<string, string>;
}) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "lanehouse-bun-"));
  try {
    const project = join(home, "project");
    const bin = join(home, "bin");
    await mkdir(project, { mode: 0o700 });
    await mkdir(bin, { mode: 0o700 });
    await writeFile(join(bin, "bun"), bunRecorder, { mode: 0o700 });
    await writeFile(join(project, "bunfig.toml"), invalidConfig);
    await writeFile(join(project, "tsconfig.json"), compilerConfig);
    await writeFile(join(home, ".bunfig.toml"), invalidConfig);
    await run({ home, project, bin, state: join(home, "state"), env: { HOME: home, PATH: bin, FIXTURE_BUN: process.execPath } });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function launch(args: string[], cwd: string, env: Record<string, string>) {
  const result = Bun.spawnSync(args, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  return { code: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
}

test("the checkout command ignores Bun configuration and retains its arguments", () =>
  withConfig(async ({ home, project, state, env }) => {
    const args = [join(checkout, "bin/lanehouse"), "holder-stop", "--state-dir", state];
    const expected = { code: 0, stdout: noHolder, stderr: "" };
    expect(launch(args, home, env)).toEqual(expected);
    expect(launch(args, project, env)).toEqual(expected);
    await expectCompilerOverride(home);
  }), 25_000);

test("the checkout command overrides compiler configuration in a parent folder", () =>
  withConfig(async ({ home, project, state, env }) => {
    const nested = join(project, "nested");
    await mkdir(nested);
    expect(launch([join(checkout, "bin/lanehouse"), "holder-stop", "--state-dir", state], nested, env))
      .toEqual({ code: 0, stdout: noHolder, stderr: "" });
    await expectCompilerOverride(home);
  }), 15_000);

test("the checkout command applies the compiler override when jsconfig.json is present", () =>
  withConfig(async ({ home, project, state, env }) => {
    await unlink(join(project, "tsconfig.json"));
    await writeFile(join(project, "jsconfig.json"), compilerConfig);
    expect(launch([join(checkout, "bin/lanehouse"), "holder-stop", "--state-dir", state], project, env))
      .toEqual({ code: 0, stdout: noHolder, stderr: "" });
    await expectCompilerOverride(home);
  }), 15_000);

test.each(["tsconfig.json", "jsconfig.json"])("path mappings in the caller's %s never replace the command", (name) =>
  withConfig(async ({ home, project, state, env }) => {
    const nested = join(project, "nested");
    await mkdir(nested);
    await unlink(join(project, "tsconfig.json"));
    await writeFile(join(project, "other.ts"), 'console.log("another file ran");\n');
    await writeFile(join(project, name), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./other.ts"] } } }));
    for (const cwd of [project, nested]) {
      expect(launch([join(checkout, "bin/lanehouse"), "holder-stop", "--state-dir", state], cwd, env))
        .toEqual({ code: 0, stdout: noHolder, stderr: "" });
    }
    const command = writeShim(join(home, "agent"), join(home, "bin/bun"));
    expect(launch([command, "lane", "--help"], project, env))
      .toMatchObject({ code: 0, stdout: expect.stringContaining("Usage: lanehouse lane"), stderr: "" });
  }), 35_000);

test("the installed command ignores Bun configuration in the caller's project", () =>
  withConfig(async ({ home, project, bin, state, env }) => {
    const command = join(bin, "lanehouse");
    await writeFile(command, launcher, { mode: 0o700 });
    expect(launch([command, "holder-stop", "--state-dir", state], project, env))
      .toEqual({ code: 0, stdout: noHolder, stderr: "" });
    await expectCompilerOverride(home);
  }), 15_000);

if (process.platform === "darwin") test("the app launcher ignores Bun configuration in its home directory", () =>
  withConfig(async ({ home, project, bin, env }) => {
    await writeFile(join(home, "bunfig.toml"), invalidConfig);
    await writeFile(join(home, "tsconfig.json"), compilerConfig);
    await writeFile(join(bin, "lanehouse"), launcher, { mode: 0o700 });
    // Keep the real app-to-CLI dispatch but use a command that needs no server or browser.
    const dispatch = join(bin, "dispatch");
    await writeFile(dispatch, '#!/bin/sh\nexec "$HOME/bin/lanehouse" holder-stop --state-dir "$HOME/state"\n', { mode: 0o700 });
    const app = join(home, "fixture.app");
    await writeApp(app, dispatch);
    const appBun = join(app, "Contents/Resources/bun");
    await unlink(appBun);
    await writeFile(appBun, bunRecorder, { mode: 0o700 });
    await writeFile(join(app, "Contents/Resources/osascript"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const executable = join(app, "Contents/MacOS/Lanehouse");
    // Keep the test process attached until the production worker has written its log.
    await appendFile(executable, "wait\n");
    expect(launch([executable], project, env).code).toBe(0);
    expect((await readFile(join(home, ".lanehouse/app-launch.log"), "utf8")).trim()).toBe(noHolder);
    await expectCompilerOverride(home);
  }), 15_000);

test("the documented installer reaches its usage check despite Bun configuration", () =>
  withConfig(async ({ home, project, env }) => {
    const readme = await readFile(join(checkout, "README.md"), "utf8");
    const invocation = readme.split("\n").find((line) => line.endsWith("./scripts/install-local.ts install"))!;
    const args = invocation.split(" ").slice(0, -1).map((part) => part.startsWith("./") ? join(checkout, part) : part);
    const result = launch(args, project, env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("install|uninstall");
    await expectCompilerOverride(home);
  }), 15_000);

test("the agent shim ignores Bun configuration in the agent's project", () =>
  withConfig(async ({ home, project, bin, env }) => {
    const command = writeShim(bin, join(bin, "bun"));
    const result = launch([command, "lane", "--help"], project, env);
    expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("Usage: lanehouse lane"), stderr: "" });
    await expectCompilerOverride(home);
  }), 15_000);

test("the login PATH probe ignores Bun configuration in the starting directory", () =>
  withConfig(async ({ home, project, bin, env }) => {
    const shell = join(bin, "login-shell");
    await writeFile(shell, '#!/bin/sh\nprintf "%s\\n" "$2" > "$HOME/bun-command"\nPATH=/fixture/bin:/bin exec /bin/sh -c "$2"\n', { mode: 0o700 });
    const module = join(checkout, "apps/server/src/terminal-environment.ts");
    const script = `import { terminalEnvironment } from ${JSON.stringify(module)};
      const [home, shell] = Bun.argv.slice(1);
      const result = await terminalEnvironment({ PATH: "/bin" }, console.error, { homedir: home, shell, username: "fixture" });
      console.log(result.environment.PATH);`;
    expect(launch([process.execPath, "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", "-e", script, home, shell], project, env))
      .toEqual({ code: 0, stdout: "/fixture/bin:/bin", stderr: "" });
    expect(await readFile(join(home, "bun-command"), "utf8")).toContain("'--tsconfig-override=/dev/null'");
  }), 15_000);
