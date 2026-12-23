import { Database } from "bun:sqlite";
import { closeSync, lstatSync, openSync, type Stats } from "node:fs";
import { join } from "node:path";

// Starters exclude each other with the owner lock. Discovery checks the launch lock, which
// the owner takes after removing any stale launch record.
const OWNER_LOCK = "server-owner.sqlite";
const LAUNCH_LOCK = "server-launch.sqlite";

export function privateStateFile(path: string, required = false): Stats | undefined {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if ((file || required) && !isPrivate(file)) {
    throw new Error("State files must be private regular files with mode 0600");
  }
  return file;
}

function isPrivate(file: Stats | undefined): file is Stats {
  return !!file?.isFile() && file.nlink === 1 && file.uid === process.getuid?.() &&
    (file.mode & 0o7777) === 0o600;
}

export function privateUmask<T>(action: () => T): T {
  const previous = process.umask(0o077);
  try {
    return action();
  } finally {
    process.umask(previous);
  }
}

export function acquireOwnerLock(stateDir: string, { busyTimeoutMs = 0 } = {}): () => void {
  // Let the waiting writer keep PENDING so new readers cannot keep both starters out.
  // Discovery checks the separate launch lock, so this does not vouch for a launch record.
  return privateUmask(() => holdPrivateLock(join(stateDir, OWNER_LOCK), (db) => {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; BEGIN EXCLUSIVE`);
  }));
}

/** Only the holder of the owner lock may call this, after removing any stale launch record. */
export function acquireLaunchLock(stateDir: string, { busyTimeoutMs = 0 } = {}): () => void {
  return privateUmask(() => holdPrivateLock(join(stateDir, LAUNCH_LOCK), (db) => {
    retryLaunchLock(db, busyTimeoutMs);
  }));
}

export class ServerAlreadyRunning extends Error {
  constructor() {
    super("A server is already running for this state directory");
  }
}

// The owner lock is already ours, so another process holding the launch lock is not another server.
export class LaunchLockBusy extends Error {
  constructor() {
    super("Could not take the launch lock for this state directory");
  }
}

function holdPrivateLock(path: string, begin: (db: Database) => void): () => void {
  const sidecars = ["-journal", "-wal", "-shm"].map((suffix) => path + suffix);
  for (const file of sidecars) privateStateFile(file);
  if (!privateStateFile(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  // Keep this file in place across shutdowns. SQLite relinquishes its OS lock on process exit.
  const expected = privateStateFile(path, true)!;
  const db = new Database(path, { strict: true });
  try {
    begin(db);
    const actual = privateStateFile(path, true)!;
    if (expected.dev !== actual.dev || expected.ino !== actual.ino) {
      throw new Error("Owner lock changed during startup");
    }
    for (const file of sidecars) privateStateFile(file);
    return () => db.close();
  } catch (error) {
    db.close();
    if (sqliteBusy(error)) {
      throw new ServerAlreadyRunning();
    }
    throw error;
  }
}

export function launchLockHeld(stateDir: string): boolean {
  const path = join(stateDir, LAUNCH_LOCK);
  if (!privateStateFile(path)) return false;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.exec("PRAGMA busy_timeout=0; SELECT 1 FROM sqlite_schema");
    return false;
  } catch (error) {
    return sqliteBusy(error);
  } finally {
    db?.close();
  }
}

function sqliteBusy(error: unknown): boolean {
  return Boolean((error as { code?: string }).code?.startsWith("SQLITE_BUSY"));
}

function retryLaunchLock(db: Database, waitMs: number) {
  // Retry at zero timeout instead of SQLite's busy wait. A waiting BEGIN EXCLUSIVE holds
  // PENDING, which makes every ownership probe report an owner that does not exist yet.
  db.exec("PRAGMA busy_timeout=0");
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      db.exec("BEGIN EXCLUSIVE");
      return;
    } catch (error) {
      if (!sqliteBusy(error) || performance.now() >= deadline) throw error;
      Bun.sleepSync(10);
    }
  }
}
