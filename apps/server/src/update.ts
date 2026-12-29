import { Database } from "bun:sqlite";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUN_RUNTIME_ARGS } from "../../../packages/bun-runtime.ts";
import { shellWord } from "./lanes/api.ts";
import { acquireOwnerLock, privateStateFile, privateUmask, ServerAlreadyRunning } from "./owner.ts";
import { latestRelease, newer } from "./release-check.ts";
import { prepareStateDirectory, readLiveLaunchState } from "./state.ts";

type Launch = NonNullable<Awaited<ReturnType<typeof readLiveLaunchState>>>;
type Run = (cwd: string, file: string, args: string[]) => string;
const run: Run = (cwd, file, args) => execFileSync(file, args, { cwd, encoding: "utf8", timeout: 240_000 }).trim();
const bun = process.execPath;
const install = ["--no-env-file", "install", "--frozen-lockfile"];
const build = ["--no-env-file", "./apps/web/build.ts"];
const gitOptions = ["-c", "core.hooksPath=/dev/null"];
const ownerWait = { busyTimeoutMs: 5000 };
const command = (args: string[]) => args.map(shellWord).join(" ");
class UpdateRefused extends Error {}
async function local(launch: Launch, path: string, method = "GET", checkout?: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/u.test(launch.url)) throw new Error("Invalid Lanehouse launch address");
  return fetch(new URL(path, launch.url), { method, redirect: "error", signal: AbortSignal.timeout(3000), headers: {
    authorization: `Bearer ${launch.token}`, ...(checkout && { "x-lanehouse-checkout": encodeURIComponent(checkout) }),
  } });
}

function backupDatabase(directory: string, database: string) {
  privateStateFile(database, true);
  const folder = mkdtempSync(join(directory, "update-backup-"));
  const backup = join(folder, "lanehouse.sqlite");
  try {
    const db = new Database(database, { readonly: true });
    try { privateUmask(() => db.run("VACUUM INTO ?", [backup])); } finally { db.close(); }
    privateStateFile(backup, true);
  } catch (error) { rmSync(folder, { recursive: true, force: true }); throw error; }
  return backup;
}

function restoreDatabase(database: string, backup: string) {
  const copy = database + ".restore";
  rmSync(copy, { force: true });
  privateUmask(() => copyFileSync(backup, copy, constants.COPYFILE_EXCL));
  for (const suffix of ["-wal", "-shm"]) rmSync(database + suffix, { force: true });
  renameSync(copy, database);
}

function printDesktopRebuildHint(checkout: string) {
  if (process.platform !== "darwin") return;
  // A fresh Bun process uses the new release's bundle definitions and Electron pin.
  try {
    const result = execFileSync(bun, [...BUN_RUNTIME_ARGS, "./scripts/desktop-bundle.ts"], {
      cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
    });
    if (result.trim() === "stale") {
      console.log(`Lanehouse Preview needs rebuilding. Quit the app and use the PID steps under “Stop the server” in ${shellWord(join(checkout, "docs/usage.md"))}.
${command(["cd", checkout])} && bun --no-env-file scripts/install-desktop.ts
Then open Lanehouse Preview again.`);
    }
  } catch { /* The optional hint must never fail an update. */ }
}

async function waitFor<T>(check: () => T | Promise<T>, message: string, timeout = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function start(checkout: string, args: string[], state: string, version: string, marker?: string) {
  const child: ChildProcess = spawn(bun, args, { cwd: checkout, detached: true, stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, LANEHOUSE_UPDATE_DB_MARKER: marker } });
  let failed = false;
  child.on("error", () => { failed = true; });
  try {
    await waitFor(async () => {
      if (failed || child.exitCode !== null || child.signalCode !== null) throw new Error(`Lanehouse ${version} could not start`);
      const launch = await readLiveLaunchState(state);
      if (launch?.pid !== child.pid) return;
      const health = await local(launch!, "/api/health").catch(() => undefined);
      return health?.ok && (await health.json()).version === version && launch?.version === version;
    }, `Lanehouse ${version} did not become healthy`, 30_000);
  } catch (error) {
    if (!failed && child.exitCode === null && child.signalCode === null) child.kill();
    await waitFor(() => failed || child.exitCode !== null || child.signalCode !== null, "Candidate is still stopping");
    throw error;
  } finally { child.unref(); }
}

export async function updateCheckout(checkout: string, state: string, version: string, options: {
  request?: typeof fetch; remote?: string; execute?: Run; backup?: typeof backupDatabase;
} = {}) {
  const execute = options.execute ?? run;
  const git = (...args: string[]) => execute(checkout, "git", [...gitOptions, ...args]);
  const clean = () => { if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("The checkout has changes of its own"); };
  const prepare = (cwd: string) => { execute(cwd, bun, install); execute(cwd, bun, build); };
  const head = git("rev-parse", "HEAD");
  let branch: string | undefined;
  try { branch = git("symbolic-ref", "--quiet", "HEAD").replace(/^refs\/heads\//u, ""); } catch { /* Detached checkout. */ }
  clean();
  const release = await latestRelease(options.request);
  if (!release || !newer(release.version, version)) throw new Error("No newer Lanehouse release is available");
  await prepareStateDirectory(state);
  const live = await readLiveLaunchState(state);
  if (!live || live.version !== version) throw new Error("Open this checkout’s Lanehouse server before updating");
  const ask = async (method: string) => {
    const answer = await local(live, "/api/update", method, checkout);
    if (!answer.ok) throw new UpdateRefused((await answer.text()).trim() || "The running server refused the update");
  };
  await ask("GET");
  const ref = `refs/lanehouse/update/${crypto.randomUUID()}`;
  const stage = mkdtempSync(join(dirname(state), ".lanehouse-update-"));
  console.log(`Staging folder: ${stage}\nIf interrupted during staging, the old server stays running.`);
  try {
    git("fetch", "--no-tags", "--no-write-fetch-head", options.remote ?? "https://github.com/ArieGoldkin/lanehouse.git", `refs/tags/v${release.version}:${ref}`);
    const target = git("rev-parse", `${ref}^{commit}`);
    try { git("merge-base", "--is-ancestor", head, target); }
    catch { throw new Error("The checkout is ahead of or has diverged from the release"); }
    if (JSON.parse(git("show", `${target}:package.json`)).version !== release.version) throw new Error("Release tag and package version disagree");
    git("worktree", "add", "--detach", stage, target);
    prepare(stage);
    git("worktree", "remove", "--force", stage);
    clean();
    if (git("rev-parse", "HEAD") !== head) throw new Error("The checkout changed during preparation");
    const port = new URL(live.url).port;
    const args = ["--no-env-file", "./bin/lanehouse", "--no-open", "--state-dir", state, "--port-base", port, "--port-limit", port];
    const database = join(state, "lanehouse.sqlite");
    const original = branch ? [branch] : ["--detach", head];
    const restart = command([bun, ...args]);
    const reset = [["cd", checkout], ["git", ...gitOptions, "switch", "--no-overwrite-ignore", "--detach", head], [bun, ...install], [bun, ...build]].map(command).join("\n");
    let backup: string | undefined, marker: string | undefined;
    let switched = false, restore = "";
    const stopped = () => waitFor(async () => (await readLiveLaunchState(state))?.pid !== live.pid,
      `Lanehouse PID ${live.pid} did not stop. Once it stops, run:\n${command(["cd", checkout])}\n${restart}`, 45_000);
    const otherStart = async () => {
      const running = await readLiveLaunchState(state);
      return running && running.pid !== live.pid;
    };
    const race = "Another Lanehouse start won the race. The updater did not stop it.";
    try {
      console.log(`Staging folder: ${stage}\nIf interrupted before switching versions, wait for Lanehouse PID ${live.pid} to stop, then run:\n${command(["cd", checkout])}\n${restart}`);
      try { await ask("POST"); } catch (error) {
        if (!(error instanceof UpdateRefused)) await stopped();
        throw error;
      }
      await stopped();
      const unlock = acquireOwnerLock(state, ownerWait);
      try {
        clean();
        if (git("rev-parse", "HEAD") !== head) throw new Error("The checkout changed during shutdown");
        backup = (options.backup ?? backupDatabase)(state, database);
        marker = join(dirname(backup), "opening");
        restore = [["rm", "-f", database + "-wal", database + "-shm"], ["cp", "-p", backup, database]].map(command).join("\n");
        console.log(`Backup: ${backup}\nStaging folder: ${stage}\nIf interrupted after switching, make sure Lanehouse is stopped (original PID ${live.pid}) and run:\n${reset}\nIf ${marker} exists, also run:\n${restore}\nThen restart:\n${restart}`);
        switched = true;
        git("switch", "--no-overwrite-ignore", "--detach", target);
        clean();
        prepare(checkout);
      } finally { unlock(); }
      await start(checkout, args, state, release.version, marker);
    } catch (error) {
      if (error instanceof UpdateRefused || (await readLiveLaunchState(state))?.pid === live.pid) throw error;
      if (error instanceof ServerAlreadyRunning && await otherStart()) throw new Error(race);
      const opened = !!marker && existsSync(marker);
      try {
        const unlock = acquireOwnerLock(state, ownerWait);
        try {
          if (switched) {
            git("switch", "--no-overwrite-ignore", ...original);
            clean();
            prepare(checkout);
          }
          clean();
          if (git("rev-parse", "HEAD") !== head) throw new Error("The checkout did not return to its original commit");
          if (opened && backup && marker) {
            restoreDatabase(database, backup);
            rmSync(marker, { force: true });
          }
        } finally { unlock(); }
        await start(checkout, args, state, version, marker);
      } catch (rollback) {
        if (rollback instanceof ServerAlreadyRunning && await otherStart()) throw new Error(race);
        const openedDuringRecovery = marker && existsSync(marker);
        throw new Error(`${error}\nRecovery also failed: ${rollback}\nBackup: ${backup ?? "not created"}\nWith Lanehouse stopped (original PID ${live.pid}), run:\n${reset}\n${opened || openedDuringRecovery ? restore + "\n" : ""}${restart}`);
      }
      throw new Error(`${error}\nLanehouse ${version} is running again.`);
    } finally {
      if (marker) rmSync(marker, { force: true });
      if (backup) try { pruneBackups(state, backup); } catch (error) { console.warn(`Could not remove older update backups: ${error}`); }
    }
    console.log(`Lanehouse ${release.version} is running. Backup: ${backup}\nReopen with lanehouse open.`);
  } finally {
    if (existsSync(join(stage, ".git"))) git("worktree", "remove", "--force", stage);
    rmSync(stage, { recursive: true, force: true });
    git("update-ref", "-d", ref);
  }
  printDesktopRebuildHint(checkout);
}
function pruneBackups(state: string, current: string) {
  const folders = readdirSync(state, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^update-backup-[\w]{6}$/u.test(entry.name));
  const prior = folders.map(({ name }) => join(state, name, "lanehouse.sqlite")).filter((path) => path !== current)
    .map((path) => ({ path, time: privateStateFile(path)?.mtimeMs ?? 0 })).sort((a, b) => b.time - a.time);
  for (const { path } of prior.slice(1)) rmSync(dirname(path), { recursive: true, force: true });
}
