import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateCheckout } from "../src/update.ts";
import { acquireLaunchLock, acquireOwnerLock } from "../src/owner.ts";
import { readLiveLaunchState, writeLaunchState } from "../src/state.ts";
import * as launchState from "../src/state.ts";
import { reserveTestPorts } from "./ports.ts";

async function fixture(run: (data: { checkout: string; remote: string; state: string; git: (...args: string[]) => string; update: () => Promise<void>; original: number;
  fail: (step: string) => void; events: () => string }) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lanehouse-update-test-")));
  const checkout = join(root, "checkout"), remote = join(root, "upstream"), state = join(root, "state");
  mkdirSync(checkout); mkdirSync(remote);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (version: string) => {
    writeFileSync(join(remote, "package.json"), JSON.stringify({ version }));
    git(remote, "add", ".");
    git(remote, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", version);
  };
  git(remote, "init", "-b", "main");
  mkdirSync(join(remote, "bin"));
  writeFileSync(join(remote, "bin", "lanehouse"), `import ${JSON.stringify(new URL("./update-fixture.ts", import.meta.url).href)};`);
  commit("0.1.0");
  git(root, "clone", remote, checkout);
  commit("0.2.0");
  git(remote, "tag", "v0.2.0");
  const ports = await reserveTestPorts();
  const old = Bun.spawn([process.execPath, "--no-env-file", "bin/lanehouse", "--state-dir", state, "--port-base", String(ports.range.portBase)],
    { cwd: checkout, stdout: "ignore", stderr: "inherit" });
  try {
    const deadline = performance.now() + 8000;
    while (old.exitCode === null && performance.now() < deadline && !(await readLiveLaunchState(state))) await Bun.sleep(25);
    expect((await readLiveLaunchState(state))?.pid).toBe(old.pid);
    let failure = "";
    const events = () => readFileSync(join(state, "events"), "utf8");
    const update = () => updateCheckout(checkout, state, "0.1.0", {
      remote, request: Object.assign(async () => failure === "no release" ? new Response(null, { status: 404 }) :
        Response.json({ tag_name: "v0.2.0", draft: false, prerelease: false }), { preconnect() {} }),
      ...(failure === "backup" && { backup: () => { throw new Error("fixture backup"); } }),
      execute(cwd, file, args) {
        if (file === "git") {
          const action = args[2];
          if (failure === "fetch" && action === "fetch") throw new Error("fixture fetch");
          if (failure === "checkout" && action === "switch" && args.includes("--detach")) throw new Error("fixture checkout");
          const result = git(cwd, ...args);
          if (action === "switch" && args.includes("--detach")) {
            if (failure === "half switch") writeFileSync(join(checkout, "half-written-file"), "keep this");
            if (failure === "checkout after move") throw new Error("fixture checkout moved before failing");
            if (failure === "changed branch") {
              git(cwd, "update-ref", "refs/heads/main", "HEAD");
              throw new Error("fixture main changed during switch");
            }
          }
          return result;
        }
        const location = cwd === checkout ? "checkout" : "stage";
        const step = args.includes("install") ? "install" : "build";
        if (location === "checkout" && failure === "dirty rollback") {
          const { version } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
          if (version === "0.2.0") throw new Error("fixture release install failed");
          if (step === "build") writeFileSync(join(checkout, "half-written-file"), "keep this");
        }
        if (failure === `${location} ${step}`) { failure = ""; throw new Error(`fixture ${location} ${step}`); }
        if (location === "stage") expect(events()).toBe("start 0.1.0\n");
        if (failure === "second check" && location === "stage" && step === "build") writeFileSync(join(state, "busy"), "");
        return "";
      },
    });
    await run({ checkout, remote, state, git: (...args) => git(checkout, ...args), update, original: old.pid, fail: (step) => { failure = step; }, events });
  } finally {
    const live = await readLiveLaunchState(state);
    if (live) {
      rmSync(join(state, "busy"), { force: true });
      await fetch(new URL("/api/update", live.url), { method: "POST", headers: { authorization: `Bearer ${live.token}` } });
      for (let i = 0; i < 100 && await readLiveLaunchState(state); i++) await Bun.sleep(15);
    }
    old.kill();
    await old.exited;
    ports.release();
    rmSync(root, { recursive: true, force: true });
  }
}

function checkOldState(state: string) {
  const db = new Database(join(state, "lanehouse.sqlite"), { readonly: true });
  try { expect(db.query("SELECT * FROM example").all()).toEqual([{ value: "keep me" }]); }
  finally { db.close(); }
}

test.each(["fetch", "stage install", "stage build", "second check", "drop-stop-response", "checkout", "checkout after move", "checkout install", "checkout build", "before-open", "after-open", "backup"])(
  "%s failure leaves the old server running with its original database", async (step) => {
    await fixture(async ({ state, update, original, fail, events }) => {
      if (["before-open", "after-open", "drop-stop-response"].includes(step)) writeFileSync(join(state, step), "");
      else fail(step);
      if (step === "after-open") writeFileSync(join(state, "lanehouse.sqlite.restore"), "leftover copy");
      const neverStopped = ["fetch", "stage install", "stage build", "second check"].includes(step);
      if (neverStopped) await expect(update()).rejects.toThrow();
      else await expect(update()).rejects.toThrow("Lanehouse 0.1.0 is running again");
      rmSync(join(state, "drop-stop-response"), { force: true });
      const live = await readLiveLaunchState(state);
      expect(live?.version).toBe("0.1.0");
      if (neverStopped) expect(live?.pid).toBe(original);
      else expect(events()).toBe("start 0.1.0\nstop 0.1.0\nstart 0.1.0\n");
      checkOldState(state);
    });
  }, 45_000);

test("updates to the fetched tag, prunes older backups, and removes the staging worktree", async () => {
  await fixture(async ({ checkout, state, update }) => {
    for (const [index, name] of ["OLD001", "OLD002", "OLD003"].entries()) {
      const prior = join(state, `update-backup-${name}`);
      const copy = join(prior, "lanehouse.sqlite");
      mkdirSync(prior, { mode: 0o700 });
      writeFileSync(copy, "backup fixture", { mode: 0o600 });
      utimesSync(copy, index + 1, index + 1);
    }
    await update();
    expect((await readLiveLaunchState(state))?.version).toBe("0.2.0");
    const retained = readdirSync(state).filter((name) => name.startsWith("update-backup-"));
    expect(retained).toHaveLength(2);
    expect(retained).toContain("update-backup-OLD003");
    const backup = retained.find((name) => name !== "update-backup-OLD003");
    expect(backup).toBeDefined();
    checkOldState(join(state, backup!));
    expect(existsSync(join(state, backup!, "opening"))).toBe(false);
    expect(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: checkout, encoding: "utf8" }).match(/^worktree /gm)).toHaveLength(1);
  });
}, 45_000);

test("the updater skips a real failing post-checkout hook and restores the original branch when needed", async () => {
  await fixture(async ({ checkout, state, git, update, fail }) => {
    const hooks = join(checkout, ".git", "update-test-hooks");
    const ran = join(hooks, "ran");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "post-checkout"), '#!/bin/sh\n: > "${0%/*}/ran"\nexit 1\n', { mode: 0o700 });
    git("config", "core.hooksPath", hooks);
    expect(() => git("switch", "--detach", "HEAD")).toThrow();
    expect(() => git("switch", "main")).toThrow();
    expect(existsSync(ran)).toBe(true);
    rmSync(ran);
    const head = git("rev-parse", "HEAD");
    git("tag", "main");
    fail("checkout install");
    await expect(update()).rejects.toThrow("Lanehouse 0.1.0 is running again");
    expect(existsSync(ran)).toBe(false);
    expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git("rev-parse", "HEAD")).toBe(head);
    checkOldState(state);
  });
}, 45_000);

test("recovery starts nothing if the original branch no longer points to the original commit", async () => {
  await fixture(async ({ state, update, fail, events }) => {
    fail("changed branch");
    await expect(update()).rejects.toThrow("The checkout did not return to its original commit");
    expect(await readLiveLaunchState(state)).toBeUndefined();
    expect(events()).toBe("start 0.1.0\nstop 0.1.0\n");
    checkOldState(state);
  });
}, 45_000);

test("a rollback that opens the database and then fails prints the backup restore commands", async () => {
  await fixture(async ({ checkout, state, git, update, fail, original, events }) => {
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(state, "fail-restored-start"), "");
    fail("checkout install");
    const error = await update().catch((failure: Error) => failure.message);
    expect(error).toContain("Recovery also failed:");
    expect(error).toContain(`original PID ${original}`);
    expect(error).toContain(`cd ${checkout}`);
    expect(error).toContain(`git -c 'core.hooksPath=/dev/null' switch --no-overwrite-ignore --detach ${head}`);
    const prior = readdirSync(state).find((name) => name.startsWith("update-backup-"))!;
    const backup = join(state, prior, "lanehouse.sqlite");
    expect(error).toContain(`Backup: ${backup}`);
    expect(error).toContain(`cp -p ${backup} ${join(state, "lanehouse.sqlite")}`);
    expect(error).toContain("--no-env-file ./bin/lanehouse --no-open");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(await readLiveLaunchState(state)).toBeUndefined();
    expect(events()).toBe("start 0.1.0\nstop 0.1.0\n");
    checkOldState(join(state, prior));
  });
}, 45_000);

test("waits for the old owner lock when the launch is gone but shutdown is still finishing", async () => {
  await fixture(async ({ state, update }) => {
    writeFileSync(join(state, "hold-owner"), "");
    await update();
    expect((await readLiveLaunchState(state))?.version).toBe("0.2.0");
  });
}, 45_000);

test("refuses untracked work, a missing release, and a busy chat before stopping anything", async () => {
  await fixture(async ({ checkout, state, update, original, fail }) => {
    writeFileSync(join(checkout, "my-work.txt"), "keep");
    await expect(update()).rejects.toThrow("changes of its own");
    rmSync(join(checkout, "my-work.txt"));
    fail("no release");
    await expect(update()).rejects.toThrow("No newer");
    fail("");
    writeFileSync(join(state, "busy"), "");
    await expect(update()).rejects.toThrow("chat is busy");
    expect((await readLiveLaunchState(state))?.pid).toBe(original);
  });
}, 45_000);

test.each(["half switch", "dirty rollback"])("leaves a %s untouched and starts nothing", async (failure) => {
  await fixture(async ({ checkout, state, update, fail, events }) => {
    fail(failure);
    await expect(update()).rejects.toThrow(/Recovery also failed:.*changes of its own/u);
    expect(readFileSync(join(checkout, "half-written-file"), "utf8")).toBe("keep this");
    expect(await readLiveLaunchState(state)).toBeUndefined();
    expect(events()).toBe("start 0.1.0\nstop 0.1.0\n");
    checkOldState(state);
  });
}, 45_000);

test("reports a lost start race and leaves the new owner running", async () => {
  await fixture(async ({ state, git, update, events }) => {
    const original = (await readLiveLaunchState(state))!;
    const head = git("rev-parse", "HEAD");
    const read = readLiveLaunchState;
    let releaseWinner: (() => void) | undefined;
    const launch = spyOn(launchState, "readLiveLaunchState").mockImplementation(async (directory) => {
      const current = await read(directory);
      if (current || directory !== state || releaseWinner) return current;
      const releaseOwner = acquireOwnerLock(state, { busyTimeoutMs: 5000 });
      const release = acquireLaunchLock(state);
      releaseWinner = () => { release(); releaseOwner(); };
      await writeLaunchState(state, { ...original, pid: process.pid });
      return read(state);
    });
    try {
      await expect(update()).rejects.toThrow("Another Lanehouse start won the race");
      expect((await read(state))?.pid).toBe(process.pid);
      expect(git("rev-parse", "HEAD")).toBe(head);
      expect(events()).toBe("start 0.1.0\nstop 0.1.0\n");
    } finally {
      launch.mockRestore();
      releaseWinner?.();
    }
  });
}, 45_000);

test("refuses a clean but diverged checkout without stopping it", async () => {
  await fixture(async ({ state, git, update, original }) => {
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Local change");
    await expect(update()).rejects.toThrow("has diverged from the release");
    expect((await readLiveLaunchState(state))?.pid).toBe(original);
  });
}, 45_000);

test("refuses a release tag that disagrees with package.json without stopping the server", async () => {
  await fixture(async ({ remote, state, update, original }) => {
    execFileSync("git", ["-C", remote, "tag", "-f", "v0.2.0", "HEAD^"], { stdio: "pipe" });
    await expect(update()).rejects.toThrow("Release tag and package version disagree");
    expect((await readLiveLaunchState(state))?.pid).toBe(original);
  });
}, 45_000);
