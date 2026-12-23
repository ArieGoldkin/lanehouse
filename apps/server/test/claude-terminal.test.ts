import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { is } from "valibot";
import { CommandSchema, type Receipt } from "@lanehouse/contracts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { CommandService, type CommandOptions } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { detachedGroupStopper } from "../src/process-group.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { FakeClock } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts } from "./ports.ts";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "lanehouse-claude-terminal-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function terminalFixture(script?: string) {
  const bin = join(dir, "terminal bin");
  const loginBin = join(dir, "login-bin");
  await Promise.all([mkdir(bin), mkdir(loginBin)]);
  const executable = join(bin, "claude");
  if (script !== undefined) await writeFile(executable, `#!/bin/sh\n[ "$1 $2" = 'auth status' ] || exit 2\n${script}\n`, { mode: 0o700 });
  await writeFile(join(loginBin, "claude"), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
  const installed = new InstalledClaude(new ClaudeProcesses(dir), {
    loginShellPath: loginBin, environment: { HOME: dir, PATH: loginBin },
  });
  const environment = { HOME: dir, PATH: `relative:${bin}:${bin}` };
  return { executable, path: `${bin}:${join(dir, ".local/bin")}`, launch: () => installed.terminalLaunch(dir, environment) };
}

async function withTerminal(options: CommandOptions,
  run: (holder: FakeHolder, open: (root?: string) => Promise<Receipt>, store: StateStore) => Promise<void>) {
  const holder = new FakeHolder();
  const store = new StateStore(dir);
  const projection = new HolderProjection(store, holder);
  const service = new CommandService(store, projection, crypto.randomUUID(), options);
  try {
    await projection.start();
    await run(holder, (root = dir) => service.run({ type: "command", op: "session.open", requestId: "one",
      commandId: Bun.randomUUIDv7(), args: { projectRoot: root, profile: "first-chat" } }, { canControl: () => true }), store);
  } finally {
    await service.close();
    projection.close();
    store.close();
  }
}

async function chatAuth(script: string) {
  const { path } = await terminalFixture(script);
  const installed = new InstalledClaude(new ClaudeProcesses(dir), {
    loginShellPath: path, environment: { HOME: dir, PATH: path },
    loadSdk: () => ({ query: () => { throw new Error("Unexpected query"); },
      getSessionInfo: async () => undefined, getSessionMessages: async () => [] }),
  });
  return installed.auth(dir);
}

test("the native CLI works in both the explicit terminal and typed chat without a PATH entry", async () => {
  const bin = join(dir, ".local/bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const executable = join(bin, "claude");
  await writeFile(executable, `#!/bin/sh\n[ "$1 $2" = 'auth status' ] || exit 2\nprintf '%s' '{"loggedIn":true}'\n`, { mode: 0o700 });
  const environment = { HOME: dir, PATH: "/usr/bin:/bin" };
  const installed = new InstalledClaude(new ClaudeProcesses(dir), {
    loginShellPath: environment.PATH, environment,
    loadSdk: () => ({ query: () => { throw new Error("Unexpected query"); }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] }),
  });
  expect(await installed.terminalLaunch(dir, environment)).toEqual({ executable, path: `/usr/bin:/bin:${bin}` });
  expect(await installed.auth(dir)).toMatchObject({ state: "signed_in" });
  const id = crypto.randomUUID();
  expect(installed.terminalResume(id)?.argv).toEqual([executable, "--resume", id]);
});

test("the explicit Claude terminal uses the probed binary and PATH in a valid project", async () => {
  const fixture = await terminalFixture(`printf '%s' '{"loggedIn":true,"subscriptionType":"pro"}'`);
  await withTerminal({ claudeTerminal: fixture.launch }, async (holder, open) => {
    expect(await open(join(dir, "absent"))).toMatchObject({ status: "rejected", code: "NOT_FOUND" });
    expect(holder.spawnSpecs).toEqual([]);
    expect(await open()).toMatchObject({ status: "accepted", result: { sessionId: expect.any(String), terminalId: expect.any(String) } });
    expect(holder.spawnSpecs[0]).toMatchObject({ cwd: await realpath(dir), role: "lead", profile: "first-chat",
      argv: [fixture.executable], path: fixture.path });
  });
});

test.each([
  ["missing", undefined],
  ["signed out", `printf '%s' '{"loggedIn":false}'; exit 1`],
] as const)("the explicit terminal requires sign-in when the CLI is %s", async (_state, script) => {
  const fixture = await terminalFixture(script);
  await withTerminal({ claudeTerminal: fixture.launch }, async (holder, open) => {
    expect(await open()).toMatchObject({ status: "rejected", code: "SIGN_IN_REQUIRED" });
    expect(holder.spawnSpecs).toEqual([]);
  });
});

test("concurrent explicit terminal requests share only their in-flight sign-in check", async () => {
  let checks = 0;
  await withTerminal({ claudeTerminal: async () => {
    checks++;
    await Bun.sleep(100);
    return { executable: "/test/claude" };
  } }, async (_holder, open) => {
    const receipts = await Promise.all([open(), open()]);
    expect(receipts.map(({ status }) => status)).toEqual(["accepted", "accepted"]);
    expect(checks).toBe(1);
    expect((await open()).status).toBe("accepted");
    expect(checks).toBe(2);
  });
});

test("a hung terminal auth probe returns without a launch", async () => {
  const fixture = await terminalFixture("exec /bin/sleep 10");
  const started = performance.now();
  expect(await fixture.launch()).toBeUndefined();
  expect(performance.now() - started).toBeGreaterThanOrEqual(2000);
}, 5000);

test("a Claude status probe discards signed-out JSON when the CLI stalls", async () => {
  expect(await chatAuth(`printf '%s' '{"loggedIn":false}'; exec /bin/sleep 6`)).toMatchObject({ state: "unavailable" });
}, 10_000);

test.each([0, 1])("Claude accepts signed-out JSON from a CLI that exits %d", async (code) => {
  expect(await chatAuth(`printf '%s' '{"loggedIn":false}'; exit ${code}`)).toMatchObject({ state: "signed_out" });
});

test("only an armed stopper for a valid group ID signals, and it signals once", () => {
  const kill = spyOn(process, "kill").mockReturnValue(true);
  const onError = (error: unknown) => { throw error; };
  try {
    for (const pid of [undefined, -2, 0, 1, 2.5, NaN, Infinity, 2 ** 32]) {
      detachedGroupStopper(pid, onError)();
    }
    expect(kill).not.toHaveBeenCalled();
    const stop = detachedGroupStopper(42, onError);
    stop();
    stop();
    const disarmed = detachedGroupStopper(43, onError);
    disarmed.disarm();
    disarmed();
    expect(kill.mock.calls).toEqual([[-42, "SIGKILL"]]);
  } finally {
    kill.mockRestore();
  }
});

test("a reaped Claude auth probe does not signal its former process group", async () => {
  const kill = spyOn(process, "kill").mockReturnValue(true);
  try {
    expect(await chatAuth(`printf '%s' '{"loggedIn":true}'`)).toMatchObject({ state: "signed_in" });
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

test("the explicit terminal rejects on time with stdout still open and checks again on retry", async () => {
  const fixture = await terminalFixture(`
    if [ ! -e "$HOME/auth-checked" ]; then
      : > "$HOME/auth-checked"
      (/bin/sleep 6) & exit 1
    fi
    printf '%s' '{"loggedIn":true}'
  `);
  await withTerminal({ claudeTerminal: fixture.launch }, async (holder, open) => {
    const started = performance.now();
    expect(await open()).toEqual({ status: "rejected", code: "SIGN_IN_REQUIRED" });
    expect(Math.round(performance.now() - started)).toBeLessThan(3750);
    expect(holder.spawnSpecs).toEqual([]);
    expect((await open()).status).toBe("accepted");
    expect(holder.spawnSpecs[0]?.argv).toEqual([fixture.executable]);
  });
}, 12_000);

test("timed-out terminal auth probes stop workers after their wrappers exit", async () => {
  const worker = join(dir, "auth-worker.js");
  const record = join(dir, "auth-worker-pids");
  // Bound the fixture's lifetime even if cleanup fails and the recorded PID becomes stale.
  await writeFile(worker, "setTimeout(() => {}, 14000);\n");
  const bun = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  const fixture = await terminalFixture(`
    ${bun} --no-env-file "$HOME/auth-worker.js" &
    printf '%s\\n' "$!" >> "$HOME/auth-worker-pids"
    exit 1
  `);
  const pids = async () => {
    const data = await Bun.file(record).exists() ? await readFile(record, "utf8") : "";
    return data.trim().split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  };
  const live = (pid: number) => {
    try {
      process.kill(pid, 0);
      if (process.platform !== "linux") return true;
      // A container's PID 1 may leave a terminated orphan unreaped.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat[stat.lastIndexOf(")") + 2] !== "Z";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH" || code === "ENOENT") return false;
      throw error;
    }
  };
  await withTerminal({ claudeTerminal: fixture.launch }, async (holder, open) => {
    const liveAfterRequests: number[][] = [];
    for (const request of [1, 2]) {
      const start = performance.now();
      expect(await open()).toEqual({ status: "rejected", code: "SIGN_IN_REQUIRED" });
      const elapsed = Math.round(performance.now() - start);
      const workers = await pids();
      const deadline = performance.now() + 1000;
      let running = workers.filter(live);
      while (running.length && performance.now() < deadline) {
        await Bun.sleep(10);
        running = workers.filter(live);
      }
      console.info(`Request ${request}: ${elapsed} ms, ${running.length} live of ${workers.length} recorded workers`, running);
      expect(elapsed).toBeLessThan(3750);
      expect(workers).toHaveLength(request);
      liveAfterRequests.push(running);
    }
    expect(liveAfterRequests).toEqual([[], []]);
    expect(holder.spawnSpecs).toEqual([]);
  });
}, 12_000);

test("the shared terminal deadline releases requests even if the check still awaits cleanup", async () => {
  const clock = new FakeClock();
  const started = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<undefined>();
  let checks = 0;
  await withTerminal({ chatClock: clock, claudeTerminal: async () => {
    if (++checks !== 1) return { executable: "/test/claude" };
    started.resolve();
    return cleanup.promise;
  } }, async (_holder, open) => {
    const first = open();
    await started.promise;
    clock.advance(3000);
    try {
      expect(await Promise.race([first, Bun.sleep(100).then(() => "still pending")]))
        .toEqual({ status: "rejected", code: "SIGN_IN_REQUIRED" });
      expect((await open()).status).toBe("accepted");
      expect(checks).toBe(2);
    } finally {
      cleanup.resolve(undefined);
      await first;
    }
  });
});

test.each([0, 1])("a legacy setup terminal exiting %d closes the session and frees capacity", async (code) => {
  await withTerminal({ claudeTerminal: async () => ({ executable: "/test/claude" }) }, async (holder, open, store) => {
    const receipt = await open();
    expect(receipt.status).toBe("accepted");
    const { sessionId, terminalId } = receipt.result!;
    const terminal = store.get("terminal", terminalId!)!;
    const agent = store.get("agent", terminal.agentId!)!;
    store.write(() => store.put({ entity: "agent", value: { ...agent, role: "welcome-setup" } }));
    expect(store.sessionCount()).toBe(1);
    expect(store.activeTerminals()).toHaveLength(1);
    holder.exit(holder.spawnSpecs[0]!, code);
    const exit = store.get("terminal", terminal.id)?.exit;
    expect(exit?.code).toBe(code);
    expect(typeof exit?.observedAt).toBe("string");
    expect(store.get("session", sessionId!)?.closedAt).toBe(exit?.observedAt);
    expect(store.sessionCount()).toBe(0);
    expect(store.activeTerminals()).toHaveLength(0);
  });
});

test("setup.start no longer validates as a command", () => {
  expect(is(CommandSchema, { type: "command", op: "setup.start", requestId: "one", commandId: Bun.randomUUIDv7(),
    args: { action: "sign_in", preview: "claude auth login" } })).toBe(false);
});

test("the removed readiness endpoint returns 404 to an authorized request", async () => {
  const ports = await reserveTestPorts();
  try {
    const launch = await startServer({ stateDir: join(dir, "state"), webRoot: dir, ...ports.range });
    try {
      const response = await fetch(new URL("/api/welcome", launch.url), {
        method: "HEAD", headers: { authorization: `Bearer ${launch.token}` },
      });
      expect(response.status).toBe(404);
    } finally {
      await launch.stop();
    }
  } finally {
    ports.release();
  }
});
