import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settingsSetCompactWindow } from "../src/agents/claude/compact-settings.ts";

let home: string;
let project: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lanehouse-claude-home-"));
  project = join(home, "projects", "app");
  await mkdir(project, { recursive: true });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const settings = async (value: unknown, dir = join(home, ".claude")) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "settings.json"), typeof value === "string" ? value : JSON.stringify(value));
};

test("no user settings file, or one without the key, leaves the window to Lanehouse", async () => {
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
  await settings({ model: "opus", modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } });
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("a top-level autoCompactWindow is the user's for every model", async () => {
  await settings({ autoCompactWindow: 500_000 });
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
  expect(settingsSetCompactWindow({ HOME: home }, project, undefined)).toBe(true);
});

test("a per-model setting, as /autocompact saves it, matches that model's other spellings only", async () => {
  await settings({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: "auto" } } });
  for (const model of ["claude-opus-5-5", "claude-opus-5-5[1m]", "claude-opus-5-5-20261101",
    "us.anthropic.claude-opus-5-5-v1:0", "global.anthropic.claude-opus-5-5-20261101-v1:0",
    "us-gov.anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5@20261101"]) {
    expect(settingsSetCompactWindow({ HOME: home }, project, model)).toBe(true);
  }
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-sonnet-5-5")).toBe(false);
  expect(settingsSetCompactWindow({ HOME: home }, project, undefined)).toBe(false);
});

test("CLAUDE_CONFIG_DIR is the user settings home when set", async () => {
  const config = join(home, "config");
  await settings({ autoCompactWindow: 300_000 }, config);
  expect(settingsSetCompactWindow({ HOME: home, CLAUDE_CONFIG_DIR: config }, project, "claude-opus-5-5")).toBe(true);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("an unreadable or malformed file leaves the window to Lanehouse", async () => {
  await settings("{ not json");
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
  // root reads a mode-000 file (CI runs as uid 0), so the unreadable case only exists for other users.
  if (process.getuid?.() === 0) return;
  await settings({ autoCompactWindow: 300_000 });
  await chmod(join(home, ".claude", "settings.json"), 0o000);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("no HOME and no CLAUDE_CONFIG_DIR reads nothing", () => {
  expect(settingsSetCompactWindow({}, project, "claude-opus-5-5")).toBe(false);
});

const projectFile = async (name: string, value: unknown, dir = project) => {
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(join(dir, ".claude", name), JSON.stringify(value));
};

test("the project's .claude/settings.json is an explicit setting too", async () => {
  await projectFile("settings.json", { modelSettings: { "claude-opus-5-5": { autoCompactWindow: 600_000 } } });
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-sonnet-5-5")).toBe(false);
});

test("the project's .claude/settings.local.json is an explicit setting too", async () => {
  await projectFile("settings.local.json", { autoCompactWindow: 600_000 });
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
});

test("another project's settings do not count", async () => {
  const other = join(home, "projects", "other");
  await projectFile("settings.json", { autoCompactWindow: 600_000 }, other);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("in a git worktree, the main checkout's settings.local.json counts, as Claude Code keeps it there", async () => {
  // <main>/.git/worktrees/lane is the worktree's git dir; the worktree's .git file points at it.
  const main = join(home, "projects", "main");
  const gitDir = join(main, ".git", "worktrees", "lane");
  await mkdir(gitDir, { recursive: true });
  await writeFile(join(gitDir, "commondir"), "../..\n");
  await writeFile(join(project, ".git"), `gitdir: ${gitDir}\n`);
  const nested = join(project, "apps", "server");
  await mkdir(nested, { recursive: true });
  expect(settingsSetCompactWindow({ HOME: home }, nested, "claude-opus-5-5")).toBe(false);
  await projectFile("settings.local.json", { autoCompactWindow: 600_000 }, main);
  expect(settingsSetCompactWindow({ HOME: home }, nested, "claude-opus-5-5")).toBe(true);
  // Its settings.json is the main checkout's project file, not this worktree's: it does not count.
  await rm(join(main, ".claude"), { recursive: true });
  await projectFile("settings.json", { autoCompactWindow: 600_000 }, main);
  expect(settingsSetCompactWindow({ HOME: home }, nested, "claude-opus-5-5")).toBe(false);
});

// A repository controls its .claude files, so a read must never block or run unbounded.
const fifo = async (path: string) => {
  const made = Bun.spawnSync(["mkfifo", path]);
  if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
};

test("a settings file that is a FIFO, or a symlink to one, sets nothing and does not block", async () => {
  await mkdir(join(project, ".claude"), { recursive: true });
  await fifo(join(project, ".claude", "settings.json"));
  const pipe = join(home, "pipe");
  await fifo(pipe);
  await symlink(pipe, join(project, ".claude", "settings.local.json"));
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("a settings file linked to a device or a directory sets nothing", async () => {
  await mkdir(join(project, ".claude"), { recursive: true });
  await symlink("/dev/zero", join(project, ".claude", "settings.json"));
  await symlink(home, join(project, ".claude", "settings.local.json"));
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
});

test("a settings file over 1 MB counts as no setting", async () => {
  const padded = `{"autoCompactWindow": 600000${" ".repeat(1024 * 1024)}}`;
  await settings(padded);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
  await settings(`{"autoCompactWindow": 600000${" ".repeat(1024 * 1024 - 40)}}`);
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
});

test("a symlink to a regular settings file is followed; a dangling one sets nothing", async () => {
  const real = join(home, "real-settings.json");
  await writeFile(real, JSON.stringify({ autoCompactWindow: 600_000 }));
  await mkdir(join(project, ".claude"), { recursive: true });
  await symlink(join(home, "missing.json"), join(project, ".claude", "settings.json"));
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(false);
  await symlink(real, join(project, ".claude", "settings.local.json"));
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
});

test("a .git that is a FIFO does not block the local settings lookup", async () => {
  await fifo(join(project, ".git"));
  await projectFile("settings.local.json", { autoCompactWindow: 600_000 });
  expect(settingsSetCompactWindow({ HOME: home }, project, "claude-opus-5-5")).toBe(true);
});
