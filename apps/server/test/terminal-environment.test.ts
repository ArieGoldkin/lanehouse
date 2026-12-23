import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const probe = async (_shell: string, _env: Record<string, string>, timeout: number): Promise<Record<string, string>> => {
    const response = responses[timeouts.length]!;
    timeouts.push(timeout);
    elapsed += Math.min(response.delay, timeout);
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
  expect(fixture.timeouts).toEqual([5000]);
  expect(fixture.elapsed()).toBe(3000);
  expect(fixture.messages).toEqual([]);
});

test("an unsuccessful first login probe retries with a twenty-second timeout", async () => {
  const fixture = timedLoginProbe({ delay: 100 }, { delay: 19_000, path: "/login/bin" });
  expect((await fixture.run()).environment.PATH).toBe("/login/bin:/bin");
  expect(fixture.timeouts).toEqual([5000, 20_000]);
  expect(fixture.elapsed()).toBe(19_100);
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

test("a silent login shell falls back after both deadlines and warns once", async () => {
  const fixture = timedLoginProbe({ delay: Infinity }, { delay: Infinity });
  expect((await fixture.run()).environment.PATH).toBe("/bin");
  expect(fixture.timeouts).toEqual([5000, 20_000]);
  expect(fixture.elapsed()).toBe(25_000);
  expect(fixture.messages).toEqual(["Could not read the login shell PATH. Using the available system PATH."]);
});

test.each(["exit 7", "printf 'no login PATH\\n'"])(
  "an unsuccessful login PATH probe uses the system PATH and warns (%s)", async (script) => {
    const dir = await mkdtemp("/tmp/lh-path-fallback-");
    try {
      const shell = join(dir, "shell");
      await writeFile(shell, "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
      const messages: string[] = [];
      const { environment: env } = await terminalEnvironment({ PATH: "." }, (message) => messages.push(message),
        { homedir: dir, username: "fixture", shell });
      expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(messages).toEqual(["Could not read the login shell PATH. Using the available system PATH."]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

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
