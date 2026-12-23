import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { name, scripts, version } from "../../../package.json";
import { readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { startServer } from "../src/server.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { readLiveLaunchState, type LaunchEndpoint } from "../src/state.ts";

import { reserveTestPorts, reserveWebBuild } from "./ports.ts";
import { attach, echo, eventually, input, openSession, openTerminal } from "./real-terminal-fixture.ts";
import { WireClient } from "./wire-client.ts";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const entry = join(repository, "apps/server/src/bin.ts");
const browserHint = (origin: string) => `Lanehouse is running at ${origin}/lanehouse/. If your browser did not open, run \`lanehouse open\`.`;

test("the development watcher leaves the browser closed", () => {
  expect(scripts["dev:server"].split(/\s+/)).toContain("--no-open");
});

test("the CLI fails startup without a usable holder", async () => {
  const directory = await mkdtemp("/tmp/lh-start-invalid-");
  const ports = await reserveTestPorts();
  const releaseBuild = await reserveWebBuild(repository);
  let child: Bun.Subprocess | undefined;
  try {
    await writeFile(join(directory, "pty.sock"), "", { mode: 0o600 });
    await writeFile(join(directory, "holder.json"), "{}", { mode: 0o600 });
    child = Bun.spawn([process.execPath, "--no-env-file", entry, "--no-open", "--state-dir", directory,
      "--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit)],
      { stdout: "ignore", stderr: "pipe" });
    const stderr = new Response(child.stderr as ReadableStream).text();
    const stopped = await Promise.race([child.exited, Bun.sleep(15_000).then(() => "still running")]);
    expect(stopped).toBe(1);
    expect(await stderr).toContain("Invalid holder launch record");
    expect(await readLiveLaunchState(directory)).toBeUndefined();
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    await child?.exited;
    releaseBuild();
    ports.release();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

test("bun run start --no-open serves the page, built assets, and live health", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "lanehouse-smoke-"));
  const releaseBuild = await reserveWebBuild(repository);
  try {
    await withLaunch(["run", "start"], repository, stateDir, async (endpoint) => {
      await expectPairedWebApp(endpoint);
      await expectHealthy(endpoint);
    });
  } finally {
    releaseBuild();
    await rm(stateDir, { recursive: true, force: true });
  }
}, 45_000);

test("a state directory over 200 characters uses a private short socket and opens a real shell", async () => {
  const root = await mkdtemp("/tmp/lh-long-");
  const state = join(root, "a".repeat(100), "b".repeat(100));
  const releaseBuild = await reserveWebBuild(repository);
  let socketDir: string | undefined;
  try {
    expect(Buffer.byteLength(state)).toBeGreaterThan(200);
    await withLaunch(["run", "./apps/server/test/fixture-server.ts"], repository, state, async (endpoint) => {
      const { socketPath, epoch } = readHolderLaunch(state);
      socketDir = dirname(socketPath);
      expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(103);
      expect(socketDir).not.toBe(state);
      const record = join(state, "holder.json");
      const published = await readFile(record, "utf8");
      const canonicalSocketPath = join(await realpath(socketDir), basename(socketPath));
      expect(JSON.parse(published)).toHaveProperty("socketPath", canonicalSocketPath);
      expect((await lstat(record)).mode & 0o777).toBe(0o600);
      expect((await lstat(join(state, "holder.lock"))).mode & 0o777).toBe(0o600);
      expect((await lstat(state)).mode & 0o777).toBe(0o700);
      expect((await lstat(socketDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(socketPath)).mode & 0o777).toBe(0o600);
      await chmod(socketDir, 0o755);
      try { expect(() => readHolderLaunch(state)).toThrow("private terminal socket directory"); }
      finally { await chmod(socketDir, 0o700); }
      try {
        await writeFile(record, JSON.stringify({ ...JSON.parse(published), socketPath: join(root, "unrelated.sock") }));
        expect(() => readHolderLaunch(state)).toThrow("Invalid holder launch record");
      } finally { await writeFile(record, published); }
      const peer = new WireClient(endpoint, true);
      try {
        const { serverLaunchId } = await peer.open();
        await peer.snapshot();
        const session = await openSession(peer, root);
        const terminal = await openTerminal(peer, session, epoch);
        const { view } = await attach(peer, terminal);
        await echo(view, terminal, serverLaunchId, "long-state-path");
      } finally { peer.socket.close(); }
    });
    await eventually(async () => {
      try { await lstat(socketDir!); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; else throw error; }
    });
  } finally {
    releaseBuild();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a terminal runs the checked shell and reports it in SHELL", async () => {
  const directory = await mkdtemp("/tmp/lh-checked-shell-");
  const checked = join(directory, "checked-shell");
  const unchecked = "./unchecked-shell";
  const fixture = join(directory, "server.ts");
  const releaseBuild = await reserveWebBuild(repository);
  try {
    for (const [path, marker] of [[checked, "checked"], [join(directory, unchecked), "unchecked"]] as const) {
      await writeFile(path, `#!/bin/sh\nexport SHELL_FIXTURE=${marker}\nexec /bin/sh "$@"\n`, { mode: 0o700 });
    }
    const server = new URL("../src/bin.ts", import.meta.url).href;
    await writeFile(fixture, `import { main } from ${JSON.stringify(server)};
await main({ shell: ${JSON.stringify(unchecked)} });
`);
    await withLaunch([fixture], repository, directory, async (endpoint) => {
      const peer = new WireClient(endpoint, true, 10_000);
      try {
        const { serverLaunchId } = await peer.open();
        await peer.snapshot();
        const session = await openSession(peer, directory);
        const target = await openTerminal(peer, session, readHolderLaunch(directory).epoch);
        const { view } = await attach(peer, target);
        expect((await input(view, target, serverLaunchId,
          "printf '%s:%s:%s:%s\\n' fixture \"$SHELL_FIXTURE\" \"$SHELL\" END\n")).status).toBe("applied");
        const { output } = await view.outputUntil(":END");
        expect(output).toContain(`fixture:checked:${checked}`);
      } finally { peer.socket.close(); }
    }, { SHELL: checked, PATH: "/fixture/bin:/bin" });
  } finally {
    releaseBuild();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test("the packed CLI serves Lanehouse and opens a WebSocket shell after installation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-package-"));
  const releaseBuild = await reserveWebBuild(repository);
  try {
    const consumer = join(directory, "consumer");
    await mkdir(consumer);
    await Bun.write(join(consumer, "package.json"), '{"name":"lanehouse-test","private":true}');
    const archive = join(directory, `${name}-${version}.tgz`);
    await runBun(["pm", "pack", "--destination", directory], repository);
    await runBun(["add", "--no-env-file", archive], consumer);
    const state = join(directory, "state");
    await withLaunch(["x", "--no-install", "lanehouse"], consumer, state, async (endpoint) => {
      await expectPairedWebApp(endpoint);
      await expectHealthy(endpoint);

      const peer = new WireClient(endpoint, true);
      try {
        const { serverLaunchId } = await peer.open();
        await peer.snapshot();
        const sessionId = await openSession(peer, consumer);
        const terminal = await openTerminal(peer, sessionId, readHolderLaunch(state).epoch);
        const { view, control } = await attach(peer, terminal);
        expect(control).toBe(true);
        await echo(view, terminal, serverLaunchId, "packed-shell");
      } finally { peer.socket.close(); }
    });
  } finally {
    releaseBuild();
    await rm(directory, { recursive: true, force: true });
  }
}, 90_000);

async function runBun(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn([process.execPath, ...args], { cwd, stderr: "inherit", stdout: "ignore" });
  const exit = await child.exited;
  if (exit !== 0) throw new Error(`bun ${args[0]} exited with code ${exit}`);
}

async function withLaunch(
  args: string[],
  cwd: string,
  stateDir: string,
  verify: (endpoint: LaunchEndpoint) => Promise<void>,
  environment?: NodeJS.ProcessEnv,
): Promise<void> {
  await mkdir(stateDir, { mode: 0o700, recursive: true });
  const ports = await reserveTestPorts();
  let child: Bun.Subprocess | undefined;
  const waiting = new AbortController();
  try {
    child = Bun.spawn(
      [process.execPath, "--no-env-file", ...args, "--no-open", "--state-dir", stateDir,
        "--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit)],
      { cwd, env: { ...process.env, ...environment, HOME: stateDir, ZDOTDIR: stateDir }, stderr: "inherit", stdout: "ignore" },
    );
    const launch = await Promise.race([
      waitForLaunch(stateDir, AbortSignal.any([waiting.signal, AbortSignal.timeout(30_000)])),
      child.exited.then((exit) => { throw new Error(`Start exited with code ${exit}`); }),
    ]);
    await verify(launch);
  } finally {
    waiting.abort();
    child?.kill();
    await child?.exited;
    try { await stopHolder(stateDir); } finally { ports.release(); }
  }
}

async function expectHealthy({ url, token }: LaunchEndpoint): Promise<void> {
  const response = await fetch(new URL("/api/health", url), {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  expect((await response.json()).version).toMatch(/^\d+\.\d+\.\d+$/);
}

async function expectPairedWebApp(endpoint: LaunchEndpoint) {
  const { url } = endpoint;
  const pair = await issuePairingUrl(endpoint);
  const page = await fetch(pair);
  expect(page.status).toBe(200);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await page.text();
  expect(html).toContain("<title>Lanehouse</title>");
  const assets = Array.from(html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g));
  // The script and the stylesheet: each is served below. The tab icons are in the page itself.
  expect(assets).toHaveLength(2);
  expect(assets.map(([, path]) => /\.(\w+)$/u.exec(path!)?.[1]).sort()).toEqual(["css", "js"]);
  for (const [, path] of assets) {
    const asset = new URL(path!, pair);
    const response = await fetch(asset);
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const bareAsset = asset.pathname.replace(pair.pathname, "/");
    expect((await fetch(new URL(bareAsset, url))).status).toBe(401);
  }
}

async function issuePairingUrl({ url, token }: LaunchEndpoint): Promise<URL> {
  const response = await fetch(new URL("/api/launch/code", url), {
    method: "POST", headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return new URL(`/pair/${(await response.json()).code}/`, url);
}

async function waitForLaunch(directory: string, signal: AbortSignal, previous?: string) {
  while (!signal.aborted) {
    const launch = await readLiveLaunchState(directory);
    if (launch && launch.token !== previous) return launch;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for start to write launch state");
}

test("lanehouse open verifies discovery and opens a private redirect after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-open-"));
  const opener = join(directory, process.platform === "darwin" ? "open" : "xdg-open");
  const handoff = join(directory, "opened");
  const ports = await reserveTestPorts();
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await writeFile(opener, [
      "#!/bin/sh",
      "umask 077",
      'case "$*" in',
      '  file://*) printf "%s\\n" "$@" ;;',
      '  *) printf "unexpected opener argument\\n" ;;',
      'esac > "$LANEHOUSE_TEST_HANDOFF"',
    ].join("\n"), { mode: 0o700 });
    const args = [process.execPath, "--no-env-file", entry, "open", "--state-dir", directory];
    const options = { stateDir: directory, webRoot: directory, ...ports.range };
    const open = async () => {
      const child = Bun.spawn(args, {
        env: { PATH: directory, LANEHOUSE_TEST_HANDOFF: handoff },
        stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(20_000),
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    launch = await startServer(options);
    const previous = launch;
    const opened = await open();
    expect(opened.code).toBe(0);
    expect(opened.stdout.trim()).toBe(browserHint(new URL(previous.url).origin));
    const first = await capturedRedirect(handoff, previous);
    await redeemOnce(first.pair, previous.token);
    expect(await Bun.file(first.path).exists()).toBe(false);
    await launch.stop();
    const inactive = await open();
    expect(inactive.code).toBe(1);
    expect(inactive.stderr).toContain("No active Lanehouse launch");
    launch = await startServer(options);
    expect((await open()).code).toBe(0);
    const second = await capturedRedirect(handoff, launch);
    await redeemOnce(second.pair, launch.token);
    expect(await Bun.file(second.path).exists()).toBe(false);
    expect(launch.url).toBe(previous.url);
    expect(launch.token).not.toBe(previous.token);
    expect((await fetch(new URL("/api/health", launch.url), {
      headers: { authorization: `Bearer ${previous.token}` },
    })).status).toBe(401);
  } finally {
    await launch?.stop();
    ports.release();
    await rm(directory, { recursive: true, force: true });
  }
}, 80_000);

async function capturedRedirect(handoff: string, launch: LaunchEndpoint) {
  const args = (await Bun.file(handoff).text()).trimEnd().split("\n");
  expect(args).toHaveLength(1);
  expect(args[0]!.startsWith("file://")).toBe(true);
  return readRedirect(args[0]!, launch);
}

async function readRedirect(fileUrl: string, { url, token }: LaunchEndpoint) {
  const file = new URL(fileUrl);
  const path = fileURLToPath(file);
  const html = await Bun.file(path).text();
  const target = /url=(http:\/\/127\.0\.0\.1:\d+\/pair\/[A-Za-z0-9_-]{43}\/)/.exec(html)?.[1];
  if (!target) throw new Error("The redirect contains no pairing destination");
  expect(html).toContain(`<a href="${target}">Open Lanehouse in your browser</a>`);
  const pair = new URL(target);
  expect(pair.origin).toBe(new URL(url).origin);
  expect(file.href.includes(pair.pathname.split("/")[2]!)).toBe(false);
  expect(file.href.includes(token)).toBe(false);
  return { file, path, pair };
}

test("open --print issues a one-time address without a redirect file or opener", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-print-"));
  const ports = await reserveTestPorts();
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const unexpectedOpener = join(directory, "unexpected-opener");
    for (const command of ["open", "osascript", "xdg-open", "xdg-settings", "gtk-launch"]) {
      await writeFile(join(directory, command), '#!/bin/sh\n: > "$UNEXPECTED_OPENER"\n', { mode: 0o700 });
    }
    launch = await startServer({ stateDir: directory, webRoot: directory, ...ports.range });
    await writeFile(join(directory, "index.html"), "<title>Printed pairing</title>");
    const url = new URL(launch.url);
    const child = Bun.spawn([process.execPath, "--no-env-file", entry, "open", "--print", "--state-dir", directory], {
      env: { PATH: directory, UNEXPECTED_OPENER: unexpectedOpener }, stdout: "pipe", stderr: "pipe",
    });
    const ps = Bun.spawnSync(["ps", "-p", String(child.pid), "-o", "args="]);
    expect(ps.exitCode).toBe(0);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const [address, note] = stdout.trim().split("\n");
    expect(note).toContain("works once");
    expect(note).toContain("five minutes");
    const pair = new URL(address!);
    expect(pair.origin).toBe(url.origin);
    expect(pair.pathname).toMatch(/^\/pair\/[A-Za-z0-9_-]{43}\/$/);
    const pairingCode = pair.pathname.split("/")[2]!;
    const cliBearer = launch.token;
    expect(ps.stdout.toString().includes(pairingCode)).toBe(false);
    expect(ps.stdout.toString().includes(cliBearer)).toBe(false);
    expect(ps.stdout.toString()).toContain(" open --print ");
    expect(stdout.includes(cliBearer)).toBe(false);
    expect(await Bun.file(unexpectedOpener).exists()).toBe(false);
    expect((await readdir(directory)).some((name) => name.startsWith("pairing-"))).toBe(false);
    expect((await fetch(pair)).status).toBe(200);
    await redeemOnce(pair, cliBearer);
  } finally {
    await launch?.stop();
    ports.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Linux selects the configured desktop application and falls back when it cannot launch it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-linux-opener-"));
  const browser = new URL("../src/browser.ts", import.meta.url).href;
  const file = "file:///pairing-private.html";
  const desktopId = "test.default.browser.desktop";
  const commands = join(directory, "calls");
  try {
    for (const [name, ending] of [
      ["xdg-settings", `printf '%s\\n' '${desktopId}'`],
      ["gtk-launch", "exit \"$LAUNCH_EXIT\""],
      ["xdg-open", "exit 0"],
    ] as const) {
      await writeFile(join(directory, name), [
        "#!/bin/sh", 'printf "%s\\n" "${0##*/}" "$@" >> "$LANEHOUSE_TEST_COMMANDS"', ending,
      ].join("\n"), { mode: 0o700 });
    }
    const check = async (launchExit: number, expected: string[]) => {
      await writeFile(commands, "");
      const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
        import { openBrowser } from ${JSON.stringify(browser)};
        process.exitCode = await openBrowser(${JSON.stringify(file)}, "linux") ? 0 : 1;
      `], {
        env: { PATH: directory, LANEHOUSE_TEST_COMMANDS: commands, LAUNCH_EXIT: String(launchExit) },
        stdout: "ignore", stderr: "inherit", signal: AbortSignal.timeout(20_000),
      });
      expect(await child.exited).toBe(0);
      expect((await Bun.file(commands).text()).trimEnd().split("\n")).toEqual(expected);
    };
    const explicit = ["xdg-settings", "get", "default-web-browser", "gtk-launch", desktopId, file];
    await check(0, explicit);
    await check(1, [...explicit, "xdg-open", file]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

async function redeemOnce(pair: URL, cliToken: string) {
  const code = pair.pathname.split("/")[2]!;
  const redeem = () => fetch(new URL("/lanehouse/session", pair), {
    method: "POST",
    headers: { origin: pair.origin, authorization: `Bearer ${code}` },
  });
  const first = await redeem();
  expect(first.status).toBe(204);
  expect(JSON.stringify([...first.headers]).includes(cliToken)).toBe(false);
  const cookie = first.headers.get("set-cookie")!.split(";")[0]!;
  const exchanged = await fetch(new URL("/lanehouse/session", pair), {
    method: "POST", headers: { cookie, origin: pair.origin, "x-lanehouse-page-proof": first.headers.get("x-lanehouse-page-proof")! },
  });
  expect(exchanged.status).toBe(200);
  const body = await exchanged.text();
  expect((body + JSON.stringify([...exchanged.headers])).includes(cliToken)).toBe(false);
  const { token } = JSON.parse(body);
  expect(token === cliToken).toBe(false);
  expect(typeof token).toBe("string");
  const health = (credential: string) => fetch(new URL("/api/health", pair), {
    headers: { authorization: `Bearer ${credential}` },
  });
  const before = await health(token);
  expect(before.status).toBe(200);
  expect(((await before.text()) + JSON.stringify([...before.headers])).includes(cliToken)).toBe(false);
  const reused = await redeem();
  expect(reused.status).toBe(401);
  const recovery = await reused.text();
  expect(recovery).toContain("already used");
  expect(recovery).toContain("This Lanehouse was started for testing.");
  expect((recovery + JSON.stringify([...reused.headers])).includes(cliToken)).toBe(false);
  expect((await health(token)).status).toBe(401);
  expect((await health(cliToken)).status).toBe(200);
  return first.headers;
}

test.each(["project", "home"] as const)("starting from %s pairs through an owner-only handoff without credentials in opener argv", async (location) => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-live-open-"));
  const state = join(directory, "state");
  const handoff = join(directory, "opened");
  const lookup = join(directory, "lookup");
  const pidFile = join(directory, "opener-pid");
  const releaseOpener = join(directory, "release-opener");
  const mac = process.platform === "darwin";
  const app = mac ? "test.default.browser" : "test.default.browser.desktop";
  const opener = join(directory, mac ? "open" : "gtk-launch");
  const ports = await reserveTestPorts();
  const releaseBuild = await reserveWebBuild(repository);
  const waiting = new AbortController();
  let child: Bun.Subprocess | undefined;
  try {
    await writeFile(join(directory, mac ? "osascript" : "xdg-settings"), [
      "#!/bin/sh",
      "umask 077",
      'printf "%s\\n" "$@" > "$LANEHOUSE_TEST_LOOKUP"',
      `printf '%s\\n' '${app}'`,
    ].join("\n"), { mode: 0o700 });
    await writeFile(opener, [
      "#!/bin/sh",
      "umask 077",
      'printf "%s\\n" "$@" > "$LANEHOUSE_TEST_HANDOFF"',
      'printf "%s\\n" "$$" > "$LANEHOUSE_TEST_OPENER_PID"',
      'while [ ! -f "$LANEHOUSE_TEST_RELEASE_OPENER" ] && kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done',
    ].join("\n"), { mode: 0o700 });
    if (!mac) await writeFile(join(directory, "xdg-open"), "#!/bin/sh\nexit 1", { mode: 0o700 });
    const started = child = Bun.spawn([
      process.execPath, "--no-env-file", join(repository, "bin/lanehouse"), "--state-dir", state,
      "--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit),
    ], {
      cwd: directory,
      env: { ...process.env, HOME: location === "home" ? `${await realpath(directory)}/` : process.env.HOME,
        PATH: directory + ":" + process.env.PATH,
        LANEHOUSE_TEST_HANDOFF: handoff, LANEHOUSE_TEST_LOOKUP: lookup, LANEHOUSE_TEST_OPENER_PID: pidFile,
        LANEHOUSE_TEST_RELEASE_OPENER: releaseOpener },
      stdout: "pipe", stderr: "pipe",
    });
    const stderr = new Response(started.stderr).text();
    const launch = await Promise.race([
      waitForLaunch(state, AbortSignal.any([waiting.signal, AbortSignal.timeout(90_000)])),
      started.exited.then(async (code) => { throw new Error(`CLI exited during launch with status ${code}: ${await stderr}`); }),
    ]);
    const pid = await eventually(async () => {
      const record = Bun.file(pidFile);
      if (!await record.exists()) return;
      const value = (await record.text()).trim();
      if (/^\d+$/.test(value)) return value;
    }, 20_000);
    const ps = Bun.spawnSync(["ps", "-p", pid, "-o", "args="]);
    expect(ps.exitCode).toBe(0);
    const argv = ps.stdout.toString();
    const args = (await Bun.file(handoff).text()).trimEnd().split("\n");
    expect(args.slice(0, -1)).toEqual(mac ? ["-b", app] : [app]);
    const { file, path, pair } = await readRedirect(args.at(-1)!, launch);
    expect(argv.trim().endsWith(` ${file.href}`)).toBe(true);
    const pairingCode = pair.pathname.split("/")[2]!;
    expect(argv.includes(pairingCode)).toBe(false);
    const { token } = launch;
    expect(argv.includes(token)).toBe(false);
    const lookupArgs = await Bun.file(lookup).text();
    expect(lookupArgs).toContain(mac ? "http://127.0.0.1/" : "default-web-browser");
    expect(lookupArgs.includes(pairingCode)).toBe(false);
    expect(lookupArgs.includes(token)).toBe(false);
    await writeFile(releaseOpener, "", { mode: 0o600 });
    const [liveOutput, fullOutput] = started.stdout.tee();
    const stdout = new Response(fullOutput).text();
    const reader = liveOutput.getReader();
    const hint = browserHint(new URL(launch.url).origin);
    const timeout = AbortSignal.timeout(20_000);
    const timedOut = new Promise<never>((_, reject) => {
      timeout.addEventListener("abort", () => reject(new Error("Timed out waiting for the browser hint")), { once: true });
    });
    try {
      const decoder = new TextDecoder();
      let output = "";
      let lines: string[] = [];
      while (!lines.includes(hint)) {
        const chunk = await Promise.race([reader.read(), timedOut]);
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
        lines = output.split("\n").slice(0, -1);
      }
      const hintIndex = lines.indexOf(hint);
      expect(hintIndex).toBeGreaterThanOrEqual(0);
      const buildLines = [
        /^vite v\d+\.\d+\.\d+ building client environment for production\.\.\.$/,
        /^(transforming|rendering chunks|computing gzip size)\.\.\.$/,
        /^✓ \d+ modules transformed\.$/,
        /^dist\/[\w./-]+ +[\d,.]+ kB │ gzip: +[\d,.]+ kB$/,
        /^✓ built in [\d.]+m?s$/,
      ];
      expect(lines.slice(0, hintIndex).every((line) => buildLines.some((pattern) => pattern.test(line)))).toBe(true);
    } finally {
      reader.releaseLock();
    }
    expect(path.startsWith(`${state}/`)).toBe(true);
    expect((await stat(state)).mode & 0o7777).toBe(0o700);
    expect((await stat(path)).mode & 0o7777).toBe(0o600);
    const page = await fetch(pair);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<title>Lanehouse</title>");
    expect((html + JSON.stringify([...page.headers])).includes(token)).toBe(false);
    const headers = await redeemOnce(pair, token);
    const project = headers.get("x-lanehouse-project");
    expect(project && decodeURIComponent(project)).toBe(location === "home" ? null : await realpath(directory));
    expect(await Bun.file(path).exists()).toBe(false);
    child.kill();
    await child.exited;
    const logs = (await stdout) + (await stderr);
    expect(logs.includes(token)).toBe(false);
    expect(logs.includes(pairingCode)).toBe(false);
  } finally {
    waiting.abort();
    child?.kill();
    await child?.exited;
    await stopHolder(state);
    releaseBuild();
    ports.release();
    await rm(directory, { recursive: true, force: true });
  }
}, 150_000);

test("the Bun watcher replaces its launch and ownership lock on source reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lanehouse-watch-"));
  const entry = join(directory, "watch.ts");
  const web = join(directory, "index.html");
  const state = join(directory, "state");
  const ports = await reserveTestPorts();
  const module = new URL("../src/server.ts", import.meta.url).href;
  const code = `import { startServer } from ${JSON.stringify(module)};
    await startServer(${JSON.stringify({ stateDir: state, webRoot: directory, ...ports.range })});
  `;
  let child: Bun.Subprocess | undefined;
  try {
    await writeFile(web, "<title>Fixture</title>");
    await writeFile(entry, code);
    child = Bun.spawn([process.execPath, "--no-env-file", "--watch", entry], {
      stdout: "ignore", stderr: "inherit",
    });
    const before = await waitForLaunch(state, AbortSignal.timeout(5000));
    await expectHealthy(before);
    await writeFile(entry, code + "\nvoid 1;\n");
    const after = await waitForLaunch(state, AbortSignal.timeout(5000), before.token);
    expect(after.url).toBe(before.url);
    expect((await fetch(new URL("/api/health", after.url), {
      headers: { authorization: `Bearer ${before.token}` },
    })).status).toBe(401);
    await expectHealthy(after);
  } finally {
    child?.kill();
    await child?.exited;
    ports.release();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("SIGINT shuts down the watched CLI and exits its process", async () => {
  const directory = await mkdtemp("/tmp/lh-watch-exit-");
  const ports = await reserveTestPorts();
  const releaseBuild = await reserveWebBuild(repository);
  let child: Bun.Subprocess | undefined;
  try {
    child = Bun.spawn([process.execPath, "--no-env-file", "--watch", entry, "--no-open",
      "--state-dir", directory, "--port-base", String(ports.range.portBase), "--port-limit", String(ports.range.portLimit)],
    {
      env: { HOME: directory, ZDOTDIR: directory, PATH: "/fixture/bin:/bin" },
      stdout: "ignore", stderr: "inherit",
    });
    const launch = await waitForLaunch(directory, AbortSignal.timeout(15_000));
    await expectHealthy(launch);
    child.kill("SIGINT");
    const exit = await Promise.race([child.exited, Bun.sleep(5_000).then(() => "still running")]);
    expect(exit).toBe(0);
    expect(await Bun.file(join(directory, "launch.json")).exists()).toBe(false);
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child?.exited;
    try { await stopHolder(directory); }
    finally {
      releaseBuild();
      ports.release();
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 25_000);
