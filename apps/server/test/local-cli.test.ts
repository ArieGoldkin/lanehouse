import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { chmod, readdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../../../package.json";
import type { CommandOptions } from "../src/commands.ts";
import { discoverPairing, findPairing } from "../src/discovery.ts";
import * as owner from "../src/owner.ts";
import { acquireLaunchLock, acquireOwnerLock } from "../src/owner.ts";
import { startServer } from "../src/server.ts";
import { prepareStateDirectory, readLiveLaunchState, writeLaunchState } from "../src/state.ts";
import { withCli, withNoConnections, withUnrelatedLaunch, writeReapedLaunch, type Cli } from "./local-cli-fixture.ts";
import { WireClient } from "./wire-client.ts";

const noLaunch = "No active Lanehouse launch in this state directory\n";

async function withLaunch(
  run: (fixture: Cli & { launch: Awaited<ReturnType<typeof startServer>> }) => Promise<void>,
  commands?: CommandOptions,
) {
  await withCli(async (fixture) => {
    await writeFile(join(fixture.root, "index.html"), "<title>Lanehouse</title>");
    const launch = await startServer({ stateDir: fixture.stateDir, webRoot: fixture.root, ...fixture.range, commands });
    try {
      await run({ ...fixture, launch });
    } finally {
      await launch.stop();
    }
  });
}

// Main's browser job failed on this: a server busy for about a second read as no server at all.
test("a live server whose event loop is blocked for 1.5 s still pairs", async () => {
  await withCli(async ({ root, stateDir, range }) => {
    await writeFile(join(root, "index.html"), "<title>Lanehouse</title>");
    const server = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "busy-server-fixture.ts"),
      stateDir, root, String(range.portBase), String(range.portLimit)], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const output = server.stdout.getReader();
      const line = async () => new TextDecoder().decode((await output.read()).value);
      expect(await line()).toBe("ready\n");
      expect(await findPairing(stateDir, { print: true })).toBeDefined();
      // Before the write: this process may itself be late to read "blocked".
      const started = performance.now();
      server.stdin.write("1500\n");
      server.stdin.flush();
      expect(await line()).toBe("blocked\n");
      const pairing = await findPairing(stateDir, { print: true });
      expect(pairing?.address).toStartWith(`http://127.0.0.1:${range.portBase}/pair/`);
      // The answer came from the blocked server, not before it blocked.
      expect(performance.now() - started).toBeGreaterThan(1000);
    } finally {
      server.stdin.end();
      await server.exited;
    }
  });
}, 15_000);

// How long discovery takes to say there is no server; a silent one would take seconds.
async function noPairingWithin(stateDir: string, ms: number) {
  const started = performance.now();
  expect(await findPairing(stateDir)).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(ms);
}

test("a dead PID and a refused port fail fast", async () => {
  await withCli(async (fixture) => {
    const { stateDir, range } = fixture;
    await writeReapedLaunch(fixture);
    const release = acquireLaunchLock(stateDir);
    try {
      await noPairingWithin(stateDir, 2000);
      // This process is live and holds the lock, but nothing listens on the recorded port.
      await writeLaunchState(stateDir, { pid: process.pid, version, token: "e".repeat(43),
        url: `http://127.0.0.1:${range.portBase}/` });
      expect(await readLiveLaunchState(stateDir)).toBeDefined();
      await noPairingWithin(stateDir, 2000);
    } finally {
      release();
    }
  });
});

test("starting beside a stale launch record does not wait for it: discovery never contacts its port", async () => {
  await withCli(async (fixture) => {
    // Bare Lanehouse asks findPairing for a running server first, then starts its own.
    await withUnrelatedLaunch(fixture, () => noPairingWithin(fixture.stateDir, 2000));
  });
});

test("open and pair ignore a launch record with a live unrelated PID", async () => {
  await withCli(async (fixture) => {
    await withUnrelatedLaunch(fixture, async () => {
      expect(await readLiveLaunchState(fixture.stateDir)).toBeUndefined();
      expect(await fixture.invoke("pair")).toEqual({ code: 1, stdout: "", stderr: noLaunch });
      expect(await fixture.invoke("open")).toEqual({ code: 1, stdout: "", stderr: noLaunch });
    });
  });
});

test("open and pair reject a reaped PID even when the launch lock is held", async () => {
  await withCli(async (fixture) => {
    const { stateDir, range, invoke } = fixture;
    await writeReapedLaunch(fixture);
    await withNoConnections(range.portBase, async () => {
      // An active lock must not make a dead PID pass the independent liveness check.
      const release = acquireLaunchLock(stateDir);
      try {
        expect(await readLiveLaunchState(stateDir)).toBeUndefined();
        expect(await invoke("pair")).toEqual({ code: 1, stdout: "", stderr: noLaunch });
        expect(await invoke("open")).toEqual({ code: 1, stdout: "", stderr: noLaunch });
      } finally {
        release();
      }
    });
  });
});

test("a new owner removes a stale launch record before its slow startup work", async () => {
  await withCli(async (fixture) => {
    const { root, stateDir, range, invoke } = fixture;
    await withUnrelatedLaunch(fixture, async () => {
      let webStarted!: () => void;
      let finishWeb!: () => void;
      const started = new Promise<void>((resolve) => webStarted = resolve);
      const finished = new Promise<void>((resolve) => finishWeb = resolve);
      const starting = startServer({
        stateDir, webRoot: root, portBase: range.portLimit, portLimit: range.portLimit,
        prepareWeb: async () => {
          webStarted();
          await finished;
        },
      });
      try {
        await started;
        // The new owner holds the lock and the recorded PID is live, so only removal hides the record.
        expect(owner.launchLockHeld(stateDir)).toBe(true);
        expect(await readLiveLaunchState(stateDir)).toBeUndefined();
        expect(await invoke("pair")).toEqual({ code: 1, stdout: "", stderr: noLaunch });
      } finally {
        finishWeb();
        await (await starting).stop();
      }
    });
  }, 2);
});

test("a launch record replaced during the ownership check is not trusted", async () => {
  await withCli(async ({ stateDir, range }) => {
    await prepareStateDirectory(stateDir);
    const url = `http://127.0.0.1:${range.portBase}/`;
    await writeLaunchState(stateDir, { pid: process.pid, version, url, token: "c".repeat(43) });
    const held = spyOn(owner, "launchLockHeld").mockImplementation(() => {
      // Another writer renames a new record into place after the old one was opened.
      const next = join(stateDir, ".launch-replacement.tmp");
      writeFileSync(next, JSON.stringify({ pid: process.pid, version, url, token: "d".repeat(43) }), { mode: 0o600 });
      renameSync(next, join(stateDir, "launch.json"));
      return true;
    });
    try {
      expect(await readLiveLaunchState(stateDir)).toBeUndefined();
      expect(held).toHaveBeenCalledTimes(1);
      held.mockReturnValue(true);
      expect(await readLiveLaunchState(stateDir)).toMatchObject({ token: "d".repeat(43) });
    } finally {
      held.mockRestore();
    }
  });
});

test("a launch record whose PID belongs to another user is not trusted", async () => {
  await withCli(async ({ stateDir, range }) => {
    await prepareStateDirectory(stateDir);
    await writeLaunchState(stateDir, { pid: process.pid, version, token: "e".repeat(43),
      url: `http://127.0.0.1:${range.portBase}/` });
    const release = acquireLaunchLock(stateDir);
    const kill = spyOn(process, "kill");
    try {
      expect(await readLiveLaunchState(stateDir)).toMatchObject({ pid: process.pid });
      // Simulate EPERM: Linux CI runs as root, where signalling PID 1 succeeds.
      kill.mockImplementation(() => {
        throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      });
      expect(await readLiveLaunchState(stateDir)).toBeUndefined();
    } finally {
      kill.mockRestore();
      release();
    }
  });
});

test("startup waits out a brief reader of the owner lock", async () => {
  await withCli(async ({ root, stateDir, range }) => {
    await prepareStateDirectory(stateDir);
    acquireOwnerLock(stateDir)();
    const reader = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      import { Database } from "bun:sqlite";
      const db = new Database(Bun.argv.at(-1), { readonly: true });
      db.exec("BEGIN; SELECT 1 FROM sqlite_schema");
      console.log("ready");
      await Bun.sleep(150);
      db.close();
    `, join(stateDir, "server-owner.sqlite")], {
      env: {}, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(3000),
    });
    try {
      await expectProcessReady(reader.stdout);
      const launch = await startServer({ stateDir, webRoot: root, ...range });
      await launch.stop();
    } finally {
      reader.kill();
      await reader.exited;
    }
  });
});

async function expectProcessReady(stdout: ReadableStream<Uint8Array>) {
  const stream = stdout.getReader();
  try {
    const ready = await stream.read();
    expect(new TextDecoder().decode(ready.value)).toBe("ready\n");
  } finally {
    stream.releaseLock();
  }
}

test("a startup blocked by a reader cannot make an unrelated launch discoverable", async () => {
  await withCli(async (fixture) => {
    const { root, stateDir, range } = fixture;
    await withUnrelatedLaunch(fixture, async () => {
      // Use a separate process so the probe cannot reuse this connection's SQLite read lock.
      const reader = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
        import { Database } from "bun:sqlite";
        const db = new Database(Bun.argv.at(-1), { readonly: true });
        db.exec("BEGIN; SELECT 1 FROM sqlite_schema");
        console.log("ready");
        await new Response(Bun.stdin.stream()).text();
        db.close();
      `, join(stateDir, "server-owner.sqlite")], {
        env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(3000),
      });
      let starter: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
      try {
        await expectProcessReady(reader.stdout);
        const entry = new URL("../src/server.ts", import.meta.url).href;
        starter = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
          import { startServer } from ${JSON.stringify(entry)};
          const [stateDir, webRoot, port] = Bun.argv.slice(-3);
          console.log("ready");
          const launch = await startServer({ stateDir, webRoot, portBase: Number(port), portLimit: Number(port) });
          await launch.stop();
          if (launch.port !== Number(port)) throw new Error("Server used an unexpected port");
        `, stateDir, root, String(range.portLimit)], {
          cwd: root, env: { PATH: root, HOME: root },
          stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(3000),
        });
        const stderr = new Response(starter.stderr).text();
        await expectProcessReady(starter.stdout);

        // Probe while the starter waits, then release the reader well inside its 250 ms wait.
        let probes = 0;
        let falseOwners = 0;
        for (const end = performance.now() + 100; performance.now() < end; probes++) {
          if (await readLiveLaunchState(stateDir)) falseOwners++;
          await Bun.sleep(2);
        }
        expect(await findPairing(stateDir, { print: true })).toBeUndefined();

        reader.stdin.end();
        expect(await reader.exited).toBe(0);
        const [code, errors] = await Promise.all([starter.exited, stderr]);
        expect({ code, stderr: errors }).toEqual({ code: 0, stderr: "" });
        expect({ probes, falseOwners }).toEqual({ probes, falseOwners: 0 });
      } finally {
        if (reader.exitCode === null && reader.signalCode === null) reader.kill();
        if (starter?.exitCode === null && starter.signalCode === null) starter.kill();
        await reader.exited;
        await starter?.exited;
      }
    });
  }, 2);
});

// Holds SQLite PENDING on a lock file the way a blocked BEGIN EXCLUSIVE does, until stdin closes.
function holdPending(lockFile: string) {
  const script = `
    import { Database } from "bun:sqlite";
    const file = Bun.argv.at(-1);
    const reader = new Database(file, { readonly: true });
    reader.exec("BEGIN; SELECT 1 FROM sqlite_schema");
    const waiter = Bun.spawn([process.execPath, "--no-env-file", "--eval", \`
      import { Database } from "bun:sqlite";
      const db = new Database(Bun.argv.at(-1));
      db.exec("PRAGMA busy_timeout=10000; BEGIN EXCLUSIVE");
    \`, file], { env: {}, stdout: "ignore", stderr: "ignore" });
    console.log("ready");
    await new Response(Bun.stdin.stream()).text();
    waiter.kill();
    await waiter.exited;
    reader.close();
  `;
  return Bun.spawn([process.execPath, "--no-env-file", "--eval", script, lockFile], {
    env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(5000),
  });
}

// Waits until another process holds PENDING or EXCLUSIVE, which makes a fresh read busy.
async function untilPending(lockFile: string) {
  for (;;) {
    const db = new Database(lockFile, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout=0; SELECT 1 FROM sqlite_schema");
    } catch {
      return;
    } finally {
      db.close();
    }
    await Bun.sleep(1);
  }
}

test("a starter waiting for the owner lock cannot make an unrelated launch discoverable", async () => {
  await withCli(async (fixture) => {
    const { stateDir } = fixture;
    await withUnrelatedLaunch(fixture, async () => {
      // A starter mid-attempt holds PENDING on the owner lock while the stale record is still in place.
      const pending = holdPending(join(stateDir, "server-owner.sqlite"));
      try {
        await expectProcessReady(pending.stdout);
        await untilPending(join(stateDir, "server-owner.sqlite"));
        expect(await readLiveLaunchState(stateDir)).toBeUndefined();
        await expect(discoverPairing(stateDir, { print: true })).rejects.toThrow(noLaunch.trim());
      } finally {
        pending.stdin.end();
        await pending.exited;
      }
    });
  });
});

test("a new owner takes the launch lock only after the stale launch record is gone", async () => {
  await withCli(async (fixture) => {
    const { root, stateDir, range } = fixture;
    await withUnrelatedLaunch(fixture, async () => {
      // Any attempt on the launch lock is visible to discovery, so it must never vouch for the old record.
      const take = owner.acquireLaunchLock;
      const records: boolean[] = [];
      const acquire = spyOn(owner, "acquireLaunchLock").mockImplementation((...args) => {
        records.push(existsSync(join(stateDir, "launch.json")));
        return take(...args);
      });
      try {
        const launch = await startServer({ stateDir, webRoot: root, portBase: range.portLimit, portLimit: range.portLimit });
        await launch.stop();
      } finally {
        acquire.mockRestore();
      }
      expect(records).toEqual([false]);
    });
  }, 2);
});

// Holds a SQLite read lock on a lock file from another process until stdin closes.
function holdReader(lockFile: string) {
  return Bun.spawn([process.execPath, "--no-env-file", "--eval", `
    import { Database } from "bun:sqlite";
    const db = new Database(Bun.argv.at(-1), { readonly: true });
    db.exec("BEGIN; SELECT 1 FROM sqlite_schema");
    console.log("ready");
    await new Response(Bun.stdin.stream()).text();
    db.close();
  `, lockFile], {
    env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(5000),
  });
}

const launchLockBusy = "Could not take the launch lock for this state directory\n";

test("a busy launch lock fails startup at once with its own message", async () => {
  await withCli(async (fixture) => {
    const { root, stateDir, range, invoke } = fixture;
    await prepareStateDirectory(stateDir);
    acquireLaunchLock(stateDir)();
    const reader = holdReader(join(stateDir, "server-launch.sqlite"));
    try {
      await expectProcessReady(reader.stdout);
      await expect(startServer({ stateDir, webRoot: root, ...range })).rejects.toThrow(launchLockBusy.trim());
      // This process already owned the state directory, so it must not wait for or report another server.
      const started = performance.now();
      expect(await invoke()).toEqual({ code: 1, stdout: "", stderr: launchLockBusy });
      expect(performance.now() - started).toBeLessThan(2500);
      // The failed start released the owner lock.
      acquireOwnerLock(stateDir)();
    } finally {
      reader.stdin.end();
      await reader.exited;
    }
  });
});

test("bare Lanehouse waits for a current server that is still starting and opens it", async () => {
  await withCli(async (fixture) => {
    const { root, stateDir, range, cli, handoff } = fixture;
    await writeFile(join(root, "index.html"), "<title>Lanehouse</title>");
    // Slow startup work runs after both locks are taken and before the record is written.
    let finishStartup!: () => void;
    const startupWork = new Promise<void>((resolve) => { finishStartup = resolve; });
    const starting = startServer({ stateDir, webRoot: root, ...range, prepareWeb: () => startupWork });
    try {
      while (!owner.launchLockHeld(stateDir)) await Bun.sleep(5);
      const child = cli([], AbortSignal.timeout(10_000));
      const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      // Let the CLI fail its own start and begin waiting before this server writes its record.
      await Bun.sleep(1500);
      expect(child.exitCode).toBeNull();
      finishStartup();
      const [code, [stdout, stderr]] = await Promise.all([child.exited, output]);
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).toContain("Lanehouse is running at");
      expect(await Bun.file(handoff).exists()).toBe(true);
    } finally {
      finishStartup();
      await (await starting).stop();
    }
  });
});

async function redirect(handoff: string) {
  const file = new URL((await Bun.file(handoff).text()).trim());
  const html = await Bun.file(file).text();
  const address = /<a href="([^"]+)"/.exec(html)?.[1];
  if (!address) throw new Error("No browser address found in the private handoff");
  return new URL(address);
}

function redeem(pair: URL) {
  return fetch(new URL("/lanehouse/session", pair), {
    method: "POST",
    headers: { origin: pair.origin, authorization: `Bearer ${pair.pathname.split("/")[2]}` },
  });
}

test("bare Lanehouse reopens a live owner and passes its validated invoking directory", async () => {
  await withLaunch(async ({ invoke, launch, handoff, project, stateDir }) => {
    const prior = await readLiveLaunchState(stateDir);
    const result = await invoke();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(new URL("/lanehouse/", launch.url).href);
    expect(result.stderr).toBe("");
    const pair = await redirect(handoff);
    expect(pair.origin).toBe(new URL(launch.url).origin);
    expect(pair.hash).toBe("");
    const projectHeader = "x-lanehouse-project";
    const first = await redeem(pair);
    expect(first.status).toBe(204);
    expect(decodeURIComponent(first.headers.get(projectHeader)!)).toBe(await realpath(project));
    expect((await invoke()).code).toBe(0);
    const second = await redeem(await redirect(handoff));
    expect(second.headers.get(projectHeader)).toBe(first.headers.get(projectHeader));
    expect(await readLiveLaunchState(stateDir)).toEqual(prior);
    const client = new WireClient(launch);
    try {
      await client.open();
      const { rows } = await client.snapshot();
      expect(rows).toEqual([]);
    } finally {
      client.socket.close();
    }
  });
});

test("bare Lanehouse reopens a live owner from home without a starting project", async () => {
  await withLaunch(async ({ cli, handoff, root }) => {
    const child = cli([], AbortSignal.timeout(3000), root);
    expect(await child.exited).toBe(0);
    const response = await redeem(await redirect(handoff));
    expect(response.status).toBe(204);
    expect(response.headers.has("x-lanehouse-project")).toBe(false);
  });
});

test("a workspace policy rejection opens the app without registering a starting project", async () => {
  await withLaunch(async ({ invoke, launch, handoff }) => {
    expect((await invoke()).code).toBe(0);
    const response = await redeem(await redirect(handoff));
    expect(response.status).toBe(204);
    expect(response.headers.has("x-lanehouse-project")).toBe(false);
    const client = new WireClient(launch);
    try {
      await client.open();
      expect((await client.snapshot()).rows.some((row) => row.entity === "project")).toBe(false);
    } finally {
      client.socket.close();
    }
  }, { workspaceAllowed: () => false });
});

test("browser open refuses a launch record with an incompatible version or owner mode", async () => {
  await withLaunch(async ({ invoke, handoff, stateDir }) => {
    const record = (await readLiveLaunchState(stateDir))!;
    const path = await writeLaunchState(stateDir, { ...record, version: "9.9.9" });
    expect((await invoke("open")).code).toBe(1);
    expect(await Bun.file(handoff).exists()).toBe(false);

    await writeLaunchState(stateDir, record);
    await chmod(path, 0o644);
    expect((await invoke("open")).code).toBe(1);
    expect(await Bun.file(handoff).exists()).toBe(false);
    await chmod(path, 0o600);
  });
});

test("bare Lanehouse reports the running version without waiting or replacing the owner", async () => {
  await withLaunch(async ({ invoke, handoff, stateDir }) => {
    const running = { ...(await readLiveLaunchState(stateDir))!, version: "9.9.9" };
    await writeLaunchState(stateDir, running);
    const mismatch = `A Lanehouse ${running.version} server is running; this checkout is ${version}.`;
    expect(await invoke()).toEqual({ code: 1, stdout: "", stderr: `${mismatch} Stop it to start this version.\n` });
    // pair and open start nothing, so they must not tell the user to stop a server to start one.
    const other = "use that version's launcher, or stop it and run lanehouse.";
    expect(await invoke("pair")).toEqual({ code: 1, stdout: "", stderr: `${mismatch} To pair, ${other}\n` });
    expect(await invoke("open")).toEqual({ code: 1, stdout: "", stderr: `${mismatch} To open it, ${other}\n` });
    expect(await readLiveLaunchState(stateDir)).toEqual(running);
    expect(await Bun.file(handoff).exists()).toBe(false);
  });
});

function credentials(response: Response) {
  expect(response.status).toBe(204);
  const cookie = response.headers.get("set-cookie");
  const proof = response.headers.get("x-lanehouse-page-proof");
  expect(cookie?.includes("HttpOnly")).toBe(true);
  expect(cookie?.includes("SameSite=Lax")).toBe(true);
  expect(cookie?.includes("Max-Age=2592000")).toBe(true);
  expect(typeof proof === "string" && /^[\w-]{43}$/.test(proof)).toBe(true);
  return { cookie: cookie!.split(";")[0]!, "x-lanehouse-page-proof": proof! };
}

test("pair signs in a second profile at the clean address without reopening the browser", async () => {
  await withLaunch(async ({ invoke, launch, handoff, stateDir }) => {
    const origin = new URL(launch.url).origin;
    const clean = new URL("/lanehouse/", origin);
    const printed = async (...args: string[]) => {
      const result = await invoke(...args);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.includes(launch.token)).toBe(false);
      return new URL(result.stdout.split("\n")[0]!);
    };
    const profileOne = credentials(await redeem(await printed("open", "--print")));
    expect((await fetch(clean, { headers: profileOne })).status).toBe(200);
    expect((await fetch(clean)).status).toBe(401);

    const link = await printed("pair");
    expect(link.origin).toBe(origin);
    expect(link.pathname.startsWith("/pair/")).toBe(true);
    expect(await Bun.file(handoff).exists()).toBe(false);
    expect((await readdir(stateDir)).some((name) => name.startsWith("pairing-"))).toBe(false);

    const profileTwo = credentials(await redeem(link));
    expect(profileTwo.cookie === profileOne.cookie).toBe(false);
    expect((await fetch(clean, { headers: profileTwo })).status).toBe(200);
    const exchange = await fetch(new URL("session", clean), { method: "POST", headers: { ...profileTwo, origin } });
    expect(exchange.status).toBe(200);
    expect((await exchange.json()).token === launch.token).toBe(false);
    expect((await redeem(link)).status).toBe(401);
    await expectCleanRecovery(link, "/pair/?used");
    expect((await fetch(clean, { headers: profileOne })).status).toBe(200);
  });
});

test("a print-mode pairing grant ignores the starting project header", async () => {
  await withLaunch(async ({ launch, project }) => {
    const projectHeader = "x-lanehouse-project";
    const grant = await fetch(new URL("/api/launch/code?print=1", launch.url), {
      method: "POST",
      headers: { authorization: `Bearer ${launch.token}`, [projectHeader]: encodeURIComponent(project) },
    });
    expect(grant.status).toBe(200);
    const { code } = await grant.json() as { code: string };
    const exchange = await redeem(new URL(`/pair/${code}/`, launch.url));
    expect(exchange.status).toBe(204);
    expect(exchange.headers.has(projectHeader)).toBe(false);
  });
});

test("pair grants expire at the five-minute boundary", async () => {
  await withLaunch(async ({ invoke }) => {
    const clock = spyOn(performance, "now").mockReturnValue(1000);
    try {
      const result = await invoke("pair");
      expect(result.code).toBe(0);
      const pair = new URL(result.stdout.split("\n")[0]!);
      clock.mockReturnValue(300_999);
      expect((await fetch(pair)).status).toBe(200);
      clock.mockReturnValue(301_000);
      expect((await redeem(pair)).status).toBe(401);
      await expectCleanRecovery(pair);
    } finally {
      clock.mockRestore();
    }
  });
});

async function expectCleanRecovery(link: URL, location = "/pair/") {
  const response = await fetch(link, { headers: { "sec-fetch-mode": "navigate" }, redirect: "manual" });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(location);
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const recovery = await fetch(new URL(location, link));
  expect(recovery.status).toBe(401);
  expect(await recovery.text()).toContain("This Lanehouse was started for testing.");
}
