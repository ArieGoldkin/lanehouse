import { Database } from "bun:sqlite";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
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
  privateUmask(() => copyFileSync(backup, copy, constants.COPYFILE_EXCL));
  for (const suffix of ["-wal", "-shm"]) rmSync(database + suffix, { force: true });
  renameSync(copy, database);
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
  const git = (...args: string[]) => execute(checkout, "git", args);
  const clean = () => { if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("The checkout has changes of its own"); };
  const prepare = (cwd: string) => { execute(cwd, bun, install); execute(cwd, bun, build); };
  const head = git("rev-parse", "HEAD"), restoreRef = git("rev-parse", "--abbrev-ref", "HEAD");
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
  const tag = `v${release.version}`;
  try {
    git("fetch", "--no-tags", "--no-write-fetch-head", options.remote ?? "https://github.com/ArieGoldkin/lanehouse.git", `refs/tags/${tag}:${ref}`);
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
    const original = restoreRef === "HEAD" ? ["--detach", head] : [restoreRef];
    const restart = command([bun, ...args]);
    const reset = [["cd", checkout], ["git", "switch", "--no-overwrite-ignore", ...original], [bun, ...install], [bun, ...build]].map(command).join("\n");
    let backup: string | undefined, marker: string | undefined;
    let switched = false, restore = "";
    const stopped = () => waitFor(async () => (await readLiveLaunchState(state))?.pid !== live.pid, "The old server did not stop");
    try {
      console.log(`If interrupted before switching versions, restart from the checkout:\n${command(["cd", checkout])}\n${restart}`);
      try { await ask("POST"); } catch (error) {
        if (!(error instanceof UpdateRefused)) await stopped().catch(() => {});
        throw error;
      }
      await stopped();
      const unlock = acquireOwnerLock(state, { busyTimeoutMs: 250 });
      try {
        clean();
        if (git("rev-parse", "HEAD") !== head) throw new Error("The checkout changed during shutdown");
        backup = (options.backup ?? backupDatabase)(state, database);
        marker = join(dirname(backup), "opening");
        restore = [["rm", "-f", database + "-wal", database + "-shm"], ["cp", "-p", backup, database]].map(command).join("\n");
        console.log(`Backup: ${backup}\nIf interrupted after switching, stop Lanehouse and run:\n${reset}\nIf ${marker} exists, also run:\n${restore}\nThen restart:\n${restart}`);
        git("switch", "--no-overwrite-ignore", "--detach", target);
        switched = true;
        prepare(checkout);
      } finally { unlock(); }
      await start(checkout, args, state, release.version, marker);
    } catch (error) {
      if (error instanceof UpdateRefused || (await readLiveLaunchState(state))?.pid === live.pid) throw error;
      if (error instanceof ServerAlreadyRunning) throw new Error("Another Lanehouse start won the race. The updater did not stop it.");
      const opened = marker && existsSync(marker);
      try {
        const unlock = acquireOwnerLock(state);
        try {
          if (switched) {
            git("switch", "--no-overwrite-ignore", ...original);
            prepare(checkout);
          }
          if (opened && backup) restoreDatabase(database, backup);
        } finally { unlock(); }
        await start(checkout, args, state, version);
      } catch (rollback) {
        throw new Error(`${error}\nRecovery also failed: ${rollback}\nBackup: ${backup ?? "not created"}\nWith Lanehouse stopped, run:\n${reset}\n${opened ? restore + "\n" : ""}${restart}`);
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
}
function pruneBackups(state: string, current: string) {
  const folders = readdirSync(state, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^update-backup-[\w]{6}$/u.test(entry.name));
  const prior = folders.map(({ name }) => join(state, name, "lanehouse.sqlite")).filter((path) => path !== current)
    .map((path) => ({ path, time: privateStateFile(path)?.mtimeMs ?? 0 })).sort((a, b) => b.time - a.time);
  for (const { path } of prior.slice(1)) rmSync(dirname(path), { recursive: true, force: true });
}
