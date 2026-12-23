import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

// Whether an explicit Claude Code setting already chooses the auto-compact window for this model, so
// Lanehouse must not send its own. Any explicit setting wins: top-level autoCompactWindow, or
// modelSettings.<model>.autoCompactWindow as /autocompact saves it, in any of the files the CLI reads
// for a chat in cwd:
// - user: $CLAUDE_CONFIG_DIR/settings.json, else $HOME/.claude/settings.json (the CLI's own environment);
// - project: <cwd>/.claude/settings.json;
// - local: <cwd>/.claude/settings.local.json, and the repository root's one, where Claude Code keeps it.
// Only those keys are read. A missing, unreadable or malformed file sets nothing.
export function settingsSetCompactWindow(environment: NodeJS.ProcessEnv, cwd: string, model: string | undefined) {
  return settingsFiles(environment, cwd).some((file) => setsCompactWindow(file, model));
}

function settingsFiles(environment: NodeJS.ProcessEnv, cwd: string) {
  const home = claudeHome(environment);
  const project = resolve(cwd);
  const local = localSettingsDirectory(project, environment.HOME);
  return [...new Set([
    ...(home ? [join(home, "settings.json")] : []),
    join(project, ".claude", "settings.json"),
    join(project, ".claude", "settings.local.json"),
    join(local, ".claude", "settings.local.json"),
  ])];
}

function setsCompactWindow(file: string, model: string | undefined) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readSmallFile(file) ?? "");
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (present(parsed.autoCompactWindow)) return true;
  if (!model || !isRecord(parsed.modelSettings)) return false;
  const name = canonicalModel(model);
  return Object.entries(parsed.modelSettings).some(([key, value]) =>
    canonicalModel(key) === name && isRecord(value) && present(value.autoCompactWindow));
}

export function claudeHome(environment: NodeJS.ProcessEnv) {
  const config = environment.CLAUDE_CONFIG_DIR?.trim();
  if (config) return resolve(config);
  const home = environment.HOME?.trim();
  return home ? join(home, ".claude") : undefined;
}

// Claude Code keeps settings.local.json at the repository root, the main checkout for a git worktree,
// or in cwd outside a repository or when that root is the home directory. This walk mirrors that rule
// so the app reads the same file the CLI does.
export function localSettingsDirectory(cwd: string, home: string | undefined) {
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (exists(join(directory, ".git"))) {
      const root = mainCheckoutRoot(directory);
      return home && root === resolve(home) ? cwd : root;
    }
    if (dirname(directory) === directory) return cwd;
  }
}

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads to <main>/.git.
function mainCheckoutRoot(checkout: string) {
  try {
    const pointer = /^gitdir:\s*(.+)$/mu.exec(readSmallFile(join(checkout, ".git")) ?? "")?.[1]?.trim();
    if (!pointer) return checkout;
    const gitDir = resolve(checkout, pointer);
    const common = resolve(gitDir, (readSmallFile(join(gitDir, "commondir")) ?? "").trim());
    return basename(common) === ".git" ? dirname(common) : checkout;
  } catch {
    // A .git directory (a main checkout) or an unreadable pointer.
    return checkout;
  }
}

// A repository controls its .claude files and .git pointer, so a read follows a symlink only to a regular
// file, never opens a device or FIFO, and stops at maxBytes (MAX_SETTINGS_BYTES); anything else reads as nothing.
const MAX_SETTINGS_BYTES = 1024 * 1024;

export function readSmallFile(path: string, maxBytes = MAX_SETTINGS_BYTES) {
  let fd: number | undefined;
  try {
    const link = lstatSync(path);
    const target = link.isSymbolicLink() ? statSync(path) : link;
    if (!target.isFile() || target.size > maxBytes) return undefined;
    // O_NONBLOCK keeps a file swapped for a FIFO after the check from blocking the open; fstat rechecks
    // what was actually opened.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) return undefined;
    // One byte past the checked size tells a file that grew since from one that did not.
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    for (let read; length < buffer.length && (read = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) {
      length += read;
    }
    return length > opened.size ? undefined : buffer.toString("utf8", 0, length);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// modelSettings keys are canonical names; the CLI also matches the dated, [1m], Bedrock and Vertex spellings.
export function canonicalModel(model: string) {
  return model.trim().toLowerCase()
    .replace(/\[[^\]]*\]$/u, "")
    .replace(/^(?:[a-z]+(?:-[a-z]+)*\.)?anthropic\./u, "")
    .replace(/-v\d+(?::\d+)?$/u, "")
    .replace(/@.*$/u, "")
    .replace(/-\d{8}$/u, "");
}

export function exists(path: string) {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function present(value: unknown) { return value !== undefined && value !== null; }

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The key a model's own context window is kept under: the canonical name, with a bracket suffix such as
// [1m] kept, since a 1M variant and the standard one of the same model have different windows.
export function windowKey(model: string) {
  const suffix = /\[[^\]]*\]$/u.exec(model.trim())?.[0] ?? "";
  return canonicalModel(model) + suffix.toLowerCase();
}
