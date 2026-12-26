import { expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { stopHolder } from "../src/holder-stop.ts";
import { loginShell, terminalEnvironment } from "../src/terminal-environment.ts";
import { UnixHolder } from "../src/unix-holder.ts";

test("the login shell uses the first regular executable candidate", async () => {
  const dir = await mkdtemp("/tmp/lh-shell-choice-");
  const missing = join(dir, "missing");
  const notExecutable = join(dir, "not-executable");
  const warn = () => {};
  try {
    await writeFile(notExecutable, "#!/bin/sh\n", { mode: 0o600 });
    expect(loginShell("/bin/sh", "/bin/bash", warn)).toBe("/bin/sh");
    expect(loginShell(missing, "/bin/bash", warn)).toBe("/bin/bash");
    expect(loginShell(dir, "/bin/bash", warn)).toBe("/bin/bash");
    expect(loginShell(notExecutable, dir, warn)).toBe("/bin/zsh");
    expect(loginShell(null, missing, warn)).toBe("/bin/zsh");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a relative account shell is skipped even if it exists and is executable", async () => {
  const directory = await mkdtemp(join(process.cwd(), "lh-relative-shell-"));
  try {
    const shell = join(directory, "shell");
    await writeFile(shell, "#!/bin/sh\n", { mode: 0o700 });
    expect(loginShell("./" + relative(process.cwd(), shell), "/bin/bash", () => {})).toBe("/bin/bash");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("hydrates a bare PATH in the account login shell and filters credentials at both boundaries", async () => {
  const dir = await mkdtemp("/tmp/lh-shell-");
  try {
    const shell = join(dir, "shell");
    await writeFile(shell, [
      "#!/bin/sh",
      '[ "$1" = -ilc ] || exit 1',
      '[ -z "$LANEHOUSE_PRIVATE$holder_token$VITE_MARKER$SESSION_SECRET$CUSTOM_PRIVATE" ] || exit 2',
      "export PATH=/fixture/bin:relative:/usr/bin:/fixture/bin __MISE_DIFF=fixture FNM_MULTISHELL_PATH=/fixture/multi",
      "export LANG=fixture_LANG LC_MESSAGES=fixture_messages SSH_AUTH_SOCK=/fixture/socket EDITOR=fixture-editor VISUAL=fixture-visual",
      "export HOLDER_NEW=fixture SESSION_COOKIE=fixture CUSTOM_PRIVATE=new",
      'exec /bin/sh -c "$2"',
    ].join("\n"), { mode: 0o700 });
    const { environment: env } = await terminalEnvironment({
      PATH: "/usr/bin:/bin:.", LC_CTYPE: "inherited", EDITOR: "preferred", TOOL_SETTING: "keep",
      LANEHOUSE_PRIVATE: "hidden", holder_token: "hidden", VITE_MARKER: "hidden",
      SESSION_SECRET: "hidden", CUSTOM_PRIVATE: "hidden",
    }, () => { throw new Error("Unexpected fallback"); }, {
      homedir: dir, username: "fixture", shell, privateNames: ["custom_private"],
    });
    expect(env).toMatchObject({
      PATH: "/fixture/bin:/usr/bin:/bin", HOME: dir, USER: "fixture", LOGNAME: "fixture", SHELL: shell,
      __MISE_DIFF: "fixture", FNM_MULTISHELL_PATH: "/fixture/multi", LC_CTYPE: "inherited",
      SSH_AUTH_SOCK: "/fixture/socket", EDITOR: "preferred", VISUAL: "fixture-visual", TOOL_SETTING: "keep",
    });
    for (const key of ["LANG", "LC_MESSAGES", "LANEHOUSE_PRIVATE", "holder_token", "VITE_MARKER", "SESSION_SECRET",
      "CUSTOM_PRIVATE", "HOLDER_NEW", "SESSION_COOKIE"]) expect(Object.hasOwn(env, key)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unusable account shell warns once and SHELL names the executable fallback", async () => {
  const messages: string[] = [];
  const { environment: env } = await terminalEnvironment({ PATH: "/fixture/bin", SHELL: "/missing-inherited-shell",
    LAUNCH_URL: "fixture-private" }, (message) => messages.push(message),
    { homedir: "/fixture", username: "fixture", shell: "/missing-shell" });
  expect(env.PATH).toBe("/fixture/bin");
  expect(env.SHELL).toBe("/bin/zsh");
  expect(env.LC_CTYPE).toBe("en_US.UTF-8");
  expect(env.LAUNCH_URL).toBeUndefined();
  expect(messages).toEqual(["The account shell \"/missing-shell\" is unavailable. Using \"/bin/zsh\"."]);
});

function timedLoginProbe(...responses: Array<{ delay: number; path?: string }>) {
  let elapsed = 0;
  const timeouts: number[] = [];
  const messages: string[] = [];
  const account = { homedir: "/fixture", username: "fixture", shell: "/bin/sh" };
  const probe = async (_shell: string, _env: Record<string, string>, timeout: number,
    failed?: (reason: string) => void): Promise<Record<string, string>> => {
    const response = responses[timeouts.length]!;
    timeouts.push(timeout);
    elapsed += Math.min(response.delay, timeout);
    if (response.delay > timeout) failed?.(`time limit of ${timeout} ms`);
    return response.delay <= timeout && response.path ? { PATH: response.path } : {};
  };
  return {
    run: () => terminalEnvironment({ PATH: "/bin" }, (message) => messages.push(message), account, undefined, probe),
    elapsed: () => elapsed,
    timeouts,
    messages,
  };
}

test("a login shell that answers after three seconds supplies the PATH on the first attempt", async () => {
  const fixture = timedLoginProbe({ delay: 3000, path: "/login/bin" });
  expect((await fixture.run()).environment.PATH).toBe("/login/bin:/bin");
  expect(fixture.timeouts).toEqual([20_000]);
  expect(fixture.elapsed()).toBe(3000);
  expect(fixture.messages).toEqual([]);
});

test("a ten-second login shell supplies PATH on its single attempt", async () => {
  const answer = { delay: 10_000, path: "/login/bin" };
  const fixture = timedLoginProbe(answer, answer);
  expect((await fixture.run()).environment.PATH).toBe("/login/bin:/bin");
  expect(fixture.timeouts).toEqual([20_000]);
  expect(fixture.elapsed()).toBe(10_000);
  expect(fixture.messages).toEqual([]);
});

test("an app icon launch reads the login shell PATH despite the app's own Resources entry", async () => {
  const account = { homedir: "/fixture", username: "fixture", shell: "/bin/sh" };
  const resources = "/Apps/Lanehouse.app/Contents/MacOS/../Resources";
  const probes: string[] = [];
  const probe = async (_shell: string, env: Record<string, string>) => {
    probes.push(env.PATH!);
    return { PATH: "/login/bin" };
  };
  const fromApp = await terminalEnvironment({ PATH: `${resources}:/bin`, LANEHOUSE_APP_RESOURCES: resources },
    () => {}, account, undefined, probe);
  expect(fromApp.environment.PATH).toBe(`/login/bin:${resources}:/bin`);
  expect(fromApp.environment).not.toHaveProperty("LANEHOUSE_APP_RESOURCES");
  expect(probes).toHaveLength(1);
  // Without the marker the same folder is a user PATH entry, and the user's PATH is kept as is.
  const fromTerminal = await terminalEnvironment({ PATH: `${resources}:/bin` }, () => {}, account, undefined, probe);
  expect(fromTerminal.environment.PATH).toBe(`${resources}:/bin`);
  expect(probes).toHaveLength(1);
});

test("a silent login shell falls back after one deadline and warns once", async () => {
  const fixture = timedLoginProbe({ delay: Infinity }, { delay: Infinity });
  expect((await fixture.run()).environment.PATH).toBe("/bin");
  expect(fixture.timeouts).toEqual([20_000]);
  expect(fixture.elapsed()).toBe(20_000);
  expect(fixture.messages).toEqual(["Could not read the login shell PATH (time limit of 20000 ms). Using the available system PATH."]);
});

test.each([["exit 7", "exit code 7"], ["printf 'fixture shell output\\n'", "no answer"]])(
  "an unsuccessful login PATH probe uses the system PATH and warns (%s)", async (script, reason) => {
    const dir = await mkdtemp("/tmp/lh-path-fallback-");
    try {
      const shell = join(dir, "shell");
      await writeFile(shell, "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
      const messages: string[] = [];
      const { environment: env } = await terminalEnvironment({ PATH: "." }, (message) => messages.push(message),
        { homedir: dir, username: "fixture", shell });
      expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(messages).toEqual([`Could not read the login shell PATH (${reason}). Using the available system PATH.`]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

async function withPathCache(run: (fixture: {
  directory: string; stateDir: string; cache: string; messages: string[];
  launch: (loginPath?: string, inheritedPath?: string, stateDir?: string, appLaunch?: boolean) => ReturnType<typeof terminalEnvironment>;
}) => Promise<void>) {
  const directory = await mkdtemp("/tmp/lh-path-cache-");
  const stateDir = join(directory, "state");
  const messages: string[] = [];
  const account = { homedir: directory, username: "fixture", shell: "/bin/sh" };
  const launch = (loginPath?: string, inheritedPath = "/bin", activeState = stateDir, appLaunch = true) =>
    terminalEnvironment({ PATH: inheritedPath, LANEHOUSE_APP_RESOURCES: appLaunch ? "/app/resources" : undefined },
      (message) => messages.push(message), account, undefined,
      async (): Promise<Record<string, string>> => loginPath === undefined ? {} : { PATH: loginPath, EDITOR: "fixture-editor" },
      { stateDir: activeState });
  try {
    await run({ directory, stateDir, cache: join(stateDir, "login-path.json"), messages, launch });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test("a private saved PATH is normalized like the fresh PATH and never restores preferences", () =>
  withPathCache(async ({ stateDir, cache, messages, launch }) => {
    const loginPath = "relative:/login/bin:/bin:/login/bin";
    const fresh = await launch(loginPath, "/bin:/usr/bin");
    const saved = await launch(undefined, "/bin:/usr/bin");
    expect(fresh.environment.PATH).toBe("/login/bin:/bin:/usr/bin");
    expect(saved.environment.PATH).toBe(fresh.environment.PATH);
    expect(saved.pathFallback).toBe(false);
    expect(fresh.environment.EDITOR).toBe("fixture-editor");
    expect(saved.environment.EDITOR).toBeUndefined();
    expect(JSON.parse(await readFile(cache, "utf8"))).toBe(loginPath);
    expect((await stat(cache)).mode & 0o7777).toBe(0o600);
    expect((await stat(stateDir)).mode & 0o7777).toBe(0o700);
    expect(messages).toEqual(["Could not read the login shell PATH (no answer). Using the saved PATH."]);
  }));

test("a saved PATH changes only after a successful probe with different text", () =>
  withPathCache(async ({ cache, launch }) => {
    await launch("/login/bin");
    await utimes(cache, 1, 1);
    const original = await stat(cache);
    await launch("/login/bin");
    expect((await stat(cache)).mtimeMs).toBe(original.mtimeMs);
    await launch();
    expect((await stat(cache)).mtimeMs).toBe(original.mtimeMs);
    await launch("relative:/login/bin");
    expect((await stat(cache)).ino).not.toBe(original.ino);
    expect(JSON.parse(await readFile(cache, "utf8"))).toBe("relative:/login/bin");
  }));

test.each(["damaged", "invalid encoding", "oversized", "relative-only", "symlink", "hard link"] as const)(
  "saved PATH rejection for %s", (kind) => withPathCache(async ({ directory, stateDir, cache, messages, launch }) => {
    await mkdir(stateDir, { mode: 0o700 });
    const valid = JSON.stringify("/login/bin");
    await writeFile(cache, valid, { mode: 0o600 });
    expect((await launch()).environment.PATH).toBe("/login/bin:/bin");
    messages.length = 0;
    if (kind === "symlink" || kind === "hard link") {
      const target = join(directory, "target");
      await writeFile(target, valid, { mode: 0o600 });
      await rm(cache);
      await (kind === "symlink" ? symlink : link)(target, cache);
    } else {
      const invalid = {
        damaged: '"/login/bin', "invalid encoding": Buffer.from([34, 47, 255, 34]),
        oversized: JSON.stringify("/" + "a".repeat(128 * 1024)), "relative-only": JSON.stringify("relative:other"),
      };
      await writeFile(cache, invalid[kind]);
    }
    const fallback = await launch();
    expect(fallback.environment.PATH).toBe("/bin");
    expect(fallback.pathFallback).toBe(true);
    expect(messages).toEqual(["Could not read the login shell PATH (no answer). Using the available system PATH."]);
  }),
);

test("state directories keep separate PATHs and a terminal launch leaves the cache alone", () =>
  withPathCache(async ({ directory, cache, launch }) => {
    const other = join(directory, "other");
    await launch("/first/bin");
    expect((await launch(undefined, "/bin", other)).pathFallback).toBe(true);
    await launch("/second/bin", "/bin", other);
    expect((await launch(undefined, "/bin", other)).environment.PATH).toBe("/second/bin:/bin");
    expect((await launch()).environment.PATH).toBe("/first/bin:/bin");
    await utimes(cache, 1, 1);
    const original = await stat(cache);
    const terminal = await launch("/unused/bin", "/terminal/bin:/bin", undefined, false);
    expect(terminal.environment.PATH).toBe("/terminal/bin:/bin");
    expect(terminal.pathFallback).toBe(false);
    expect((await stat(cache)).atimeMs).toBe(original.atimeMs);
    expect((await stat(cache)).mtimeMs).toBe(original.mtimeMs);
  }));

test("a terminal with a system-only PATH still probes and never uses or updates the app cache", () =>
  withPathCache(async ({ cache, launch }) => {
    await launch("/app/bin");
    const terminal = await launch("/terminal/bin", "/bin", undefined, false);
    expect(terminal.environment.PATH).toBe("/terminal/bin:/bin");
    expect(JSON.parse(await readFile(cache, "utf8"))).toBe("/app/bin");
    const fallback = await launch(undefined, "/bin", undefined, false);
    expect(fallback.environment.PATH).toBe("/bin");
    expect(fallback.pathFallback).toBe(true);
    expect((await launch("/terminal/bin", ".", undefined, false)).environment.PATH).toBe("/terminal/bin");
  }));

test("a bare Bun launch passes the login PATH and filtered preferences to a real PTY", async () => {
  const dir = await mkdtemp("/tmp/lh-bare-");
  let holder: UnixHolder | undefined;
  try {
    const shell = join(dir, "login-shell");
    await writeFile(shell, [
      "#!/bin/sh",
      'if [ "$1" != "-ilc" ]; then exec /bin/sh "$@"; fi',
      'test -z "$LANEHOUSE_PRIVATE$LAUNCH_TOKEN$tmux_pane$npm_lifecycle_event$NODE" || exit 1',
      "export PATH=/login/tools:/bin EDITOR=fixture-editor LC_CTYPE=fixture_locale",
      "export HOLDER_TOKEN=fixture",
      'exec /bin/sh -c "$2"',
    ].join("\n"), { mode: 0o700 });
    const { environment: values } = await terminalEnvironment({
      PATH: "/tmp/bun-node-a1:" + join(dir, "node_modules/.bin") + ":/tmp/node_modules/.bin:/node_modules/.bin:/bin",
      npm_package_json: join(dir, "package.json"),
      LANEHOUSE_PRIVATE: "fixture", LAUNCH_TOKEN: "fixture",
      PORT: "fixture", TMUX: "fixture", tmux_pane: "fixture", STY: "fixture", WINDOW: "fixture",
      ZELLIJ_SESSION_NAME: "fixture", TERM_PROGRAM: "outer-terminal", TERM_PROGRAM_VERSION: "outer-version",
      npm_lifecycle_event: "start", npm_config_user_agent: "bun/fixture", NODE: "/tmp/bun-node-a1/node",
      TOOL_SETTING: "keep", SHELL: "/bin/bash",
    }, () => { throw new Error("Unexpected PATH fallback"); }, { homedir: dir, username: "fixture", shell }, dir);
    holder = new UnixHolder(dir, values);
    const { epoch } = await holder.inventory();
    const target = { terminalId: crypto.randomUUID(), holderEpoch: epoch };
    await holder.spawn({
      ...target, cwd: dir, spawnOrdinal: 1, name: "Shell fixture", grid: { cols: 80, rows: 24 },
      argv: [shell, "-c", "exec /usr/bin/env"],
    });
    const view = await holder.attach(target, undefined, () => {});
    const chunks: Uint8Array[] = [];
    let cursor = view.afterSeq;
    const deadline = performance.now() + 3000;
    let exited = false;
    while (!exited && performance.now() < deadline) {
      const records = await view.read(cursor, 16);
      for (const record of records) {
        cursor = record.seq;
        if (record.kind === "output") chunks.push(record.bytes);
        if (record.kind === "exit") exited = true;
      }
      view.ack(cursor);
      if (!records.length) await Bun.sleep(10);
    }
    expect(exited).toBe(true);
    const listing = Buffer.concat(chunks).toString().trim().split(/\r?\n/);
    expect(listing).toEqual(expect.arrayContaining([
      "PATH=/login/tools:/bin", "EDITOR=fixture-editor", "LC_CTYPE=fixture_locale", "TERM=xterm-256color",
      "TERM_PROGRAM=lanehouse", "TOOL_SETTING=keep", `SHELL=${shell}`,
    ]));
    const names = listing.map((line) => line.split("=", 1)[0]!.toUpperCase());
    for (const privateName of ["LANEHOUSE_PRIVATE", "HOLDER_TOKEN", "PORT", "TMUX", "TMUX_PANE", "STY", "WINDOW",
      "ZELLIJ_SESSION_NAME", "TERM_PROGRAM_VERSION", "NPM_PACKAGE_JSON", "NPM_LIFECYCLE_EVENT", "NPM_CONFIG_USER_AGENT", "NODE"]) {
      expect(names).not.toContain(privateName);
    }
    view.detach();
  } finally {
    holder?.close();
    try { await stopHolder(dir); } finally { await rm(dir, { recursive: true, force: true }); }
  }
});
