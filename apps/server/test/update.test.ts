import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateCheckout } from "../src/update.ts";
import { readLiveLaunchState } from "../src/state.ts";
import { reserveTestPorts } from "./ports.ts";

async function fixture(run: (data: { checkout: string; state: string; update: () => Promise<void>; original: number;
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
    for (let i = 0; i < 100 && !(await readLiveLaunchState(state)); i++) await Bun.sleep(15);
    expect((await readLiveLaunchState(state))?.pid).toBe(old.pid);
    let failure = "";
    const events = () => readFileSync(join(state, "events"), "utf8");
    const update = () => updateCheckout(checkout, state, "0.1.0", {
      remote, request: Object.assign(async () => failure === "no release" ? new Response(null, { status: 404 }) :
        Response.json({ tag_name: "v0.2.0", draft: false, prerelease: false }), { preconnect() {} }),
      ...(failure === "backup" && { backup: () => { throw new Error("fixture backup"); } }),
      execute(cwd, file, args) {
        if (file === "git") {
          if (failure === "fetch" && args[0] === "fetch") throw new Error("fixture fetch");
          if (failure === "checkout" && args[0] === "switch" && args.includes("--detach")) throw new Error("fixture checkout");
          return git(cwd, ...args);
        }
        const location = cwd === checkout ? "checkout" : "stage";
        const step = args.includes("install") ? "install" : "build";
        if (failure === `${location} ${step}`) { failure = ""; throw new Error(`fixture ${location} ${step}`); }
        if (location === "stage") expect(events()).toBe("start 0.1.0\n");
        if (failure === "second check" && location === "stage" && step === "build") writeFileSync(join(state, "busy"), "");
        return "";
      },
    });
    await run({ checkout, state, update, original: old.pid, fail: (step) => { failure = step; }, events });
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

test.each(["fetch", "stage install", "stage build", "second check", "drop-stop-response", "checkout", "checkout install", "checkout build", "before-open", "after-open", "backup"])(
  "%s failure leaves the old server running with its original database", async (step) => {
    await fixture(async ({ state, update, original, fail, events }) => {
      if (["before-open", "after-open", "drop-stop-response"].includes(step)) writeFileSync(join(state, step), "");
      else fail(step);
      await expect(update()).rejects.toThrow();
      rmSync(join(state, "drop-stop-response"), { force: true });
      const live = await readLiveLaunchState(state);
      expect(live?.version).toBe("0.1.0");
      if (["fetch", "stage install", "stage build", "second check"].includes(step)) expect(live?.pid).toBe(original);
      else expect(events()).toBe("start 0.1.0\nstop 0.1.0\nstart 0.1.0\n");
      checkOldState(state);
    });
  }, 25_000);

test("updates to the fetched tag, keeps a private SQLite backup, and removes the staging worktree", async () => {
  await fixture(async ({ checkout, state, update }) => {
    await update();
    expect((await readLiveLaunchState(state))?.version).toBe("0.2.0");
    const backup = readdirSync(state).find((name) => name.startsWith("update-backup-"));
    expect(backup).toBeDefined();
    checkOldState(join(state, backup!));
    expect(existsSync(join(state, backup!, "opening"))).toBe(false);
    expect(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: checkout, encoding: "utf8" }).match(/^worktree /gm)).toHaveLength(1);
  });
}, 25_000);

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
}, 25_000);
