import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { chatIsolation, excludedCommandsRefusal, mcpServerNames, SECRET_PATHS } from "../src/agents/claude/isolation.ts";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { FakeQuery } from "./fake-claude.ts";
import { LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// Isolation of Claude chats. These tests prove what Lanehouse asks the CLI for. That the CLI enforces it was checked by
// hand with a real one.

type Shape = {
  sandbox: {
    enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; autoAllowBashIfSandboxed: boolean;
    allowAppleEvents: boolean; enableWeakerNetworkIsolation: boolean;
    filesystem: { disabled: boolean; denyRead: string[]; allowRead: string[]; denyWrite: string[]; allowWrite?: string[] };
    network: { allowLocalBinding: boolean; allowAllUnixSockets: boolean };
  };
  permissions: {
    blockWritesOutsideWorkingDirectories: boolean; blockFileToolReadsOutsideWorkingDirectories: boolean;
    workingDirectoriesExclude: string[]; blockReadsExemptPaths: string[]; deny: string[];
  };
  deniedMcpServers: ({ serverUrl: string } | { serverName: string })[];
  enableAllProjectMcpServers: boolean;
  disableClaudeAiConnectors: boolean;
};

let base: string;
let home: string;
let homeLink: string;
let state: string;
let project: string;
let managed: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "lh-isolation-")));
  home = join(base, "home");
  // HOME reached through a link: each path must be listed in both spellings (/var against /private/var).
  homeLink = join(base, "home-link");
  state = join(base, "state");
  project = join(base, "project");
  // A scratch managed folder: tests never read the system's managed files.
  managed = join(base, "managed");
  for (const folder of [
    join(home, ".lanehouse"), join(home, ".lanehouse-pilot-backups"), join(home, ".lanehouse-pilot-browser"),
    join(home, ".ssh"), join(home, ".config", "glab-cli"), join(home, ".claude", "plans"),
    join(state, "agents"), join(state, "bin"), laneDir("lane-a"), laneDir("lane-b"), join(state, "worktrees", "other-project", "lane-c"),
    join(project, ".git", "worktrees", "lane-a"), managed,
  ]) await mkdir(folder, { recursive: true });
  await symlink(home, homeLink);
  await writeFile(join(home, ".lanehouse-notes.txt"), "not a folder, still state");
  await writeFile(join(home, ".ssh", "known_hosts"), "LH-CANARY-SSH");
  for (const file of ["launch.json", "lanehouse.sqlite", "agents/a.token", "agents/b.token", "bin/lanehouse"]) {
    await writeFile(join(state, file), "LH-CANARY-STATE");
  }
  // A linked worktree: its .git file points into the main checkout, whose commondir leads to <project>/.git.
  await writeFile(join(laneDir("lane-a"), ".git"), `gitdir: ${join(project, ".git", "worktrees", "lane-a")}\n`);
  await writeFile(join(project, ".git", "worktrees", "lane-a", "commondir"), "../..\n");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

// Where Lanehouse puts a lane's worktree: <state>/worktrees/<project>/<lane> (worktrees.ts).
function laneDir(name: string) {
  return join(state, "worktrees", "project", name);
}

// `projectRoot` null: no project recorded for the chat.
function isolate(cwd: string, given = homeLink, names: string[] = [], projectRoot: string | null = project) {
  const result = chatIsolation({
    stateDir: state, home: given, claudeHome: join(given, ".claude"), cwd, tokenFile: join(state, "agents", "a.token"),
    plansDir: join(given, ".claude", "plans"), mcpServerNames: names, projectRoot: projectRoot ?? undefined,
  });
  return { ...result, settings: result.settings as Shape };
}

function holds(folder: string, path: string) {
  return path === folder || path.startsWith(folder + sep);
}

test("the sandbox is on with no unsandboxed rerun, loopback binding open and Unix sockets closed", () => {
  const { sandbox } = isolate(project).settings;
  expect({ ...sandbox, filesystem: { disabled: sandbox.filesystem.disabled } }).toEqual({
    enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false,
    allowAppleEvents: false, enableWeakerNetworkIsolation: false,
    filesystem: { disabled: false },
    network: { allowLocalBinding: true, allowAllUnixSockets: false },
  });
});

test("Bash reads and writes of every Lanehouse state folder and secret path are refused, in both spellings", () => {
  const { filesystem } = isolate(project).settings.sandbox;
  const expected = [
    state, ...[".lanehouse", ".lanehouse-pilot-backups", ".lanehouse-pilot-browser", ".lanehouse-notes.txt"]
      .flatMap((name) => [join(homeLink, name), join(home, name)]),
    ...SECRET_PATHS.flatMap((path) => [join(homeLink, path), join(home, path)]),
  ];
  for (const list of [filesystem.denyRead, filesystem.denyWrite]) expect(list).toEqual(expect.arrayContaining(expected));
  // No ssh keys and no glab login.
  for (const path of [".ssh", ".config/glab-cli"]) {
    expect(filesystem.denyRead).toContain(join(home, path));
    expect(filesystem.denyWrite).toContain(join(home, path));
  }
  expect(filesystem.allowWrite).toBeUndefined();
});

test("a tool's tokens in ~/.config are refused to Bash and the file tools, in both spellings and at a link's target", async () => {
  // "any-tool" stands for every name: the rule goes by `tokens` alone.
  await mkdir(join(home, ".config", "any-tool", "tokens"), { recursive: true });
  await mkdir(join(home, ".config", "file-tool"));
  await writeFile(join(home, ".config", "file-tool", "tokens"), "LH-CANARY-TOKEN");
  await mkdir(join(home, ".config", "linked-tool"));
  await mkdir(join(base, "elsewhere"));
  await symlink(join(base, "elsewhere"), join(home, ".config", "linked-tool", "tokens"));
  await mkdir(join(home, ".config", "plain-tool"));
  await writeFile(join(home, ".config", "a-file"), "");
  const read = spyOn(fs, "readdirSync");
  let settings: Shape;
  try {
    ({ settings } = isolate(project));
    expect(read.mock.calls.filter(([path]) => String(path) === join(homeLink, ".config"))).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
  const { filesystem } = settings.sandbox;
  const denied = [...["any-tool", "file-tool", "linked-tool"].map((tool) => join(homeLink, ".config", tool, "tokens")),
    ...["any-tool", "file-tool"].map((tool) => join(home, ".config", tool, "tokens")), join(base, "elsewhere")];
  for (const list of [filesystem.denyRead, filesystem.denyWrite, settings.permissions.workingDirectoriesExclude]) {
    expect(list).toEqual(expect.arrayContaining(denied));
    expect(list.filter((path) => path.includes("plain-tool") || path.includes("a-file"))).toEqual([]);
  }
  for (const path of denied) {
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(/${path}/**)`, `Edit(/${path}/**)`]));
  }
});

test("a ~/.config that cannot be read does not stop the chat, and the fixed list still holds", async () => {
  await chmod(join(home, ".config"), 0o000);
  try {
    const { filesystem } = isolate(project).settings.sandbox;
    expect(filesystem.denyRead).toEqual(expect.arrayContaining([join(homeLink, ".ssh"), join(home, ".ssh"), join(homeLink, ".config/gh")]));
  } finally {
    await chmod(join(home, ".config"), 0o700);
  }
});

test("the file tools stay in the working folders, and every excluded path has Read deny rules in both spellings", () => {
  const { permissions } = isolate(project).settings;
  expect(permissions.blockWritesOutsideWorkingDirectories).toBe(true);
  expect(permissions.blockFileToolReadsOutsideWorkingDirectories).toBe(true);
  expect(permissions.workingDirectoriesExclude).toEqual(expect.arrayContaining([
    state, join(homeLink, ".lanehouse"), join(home, ".lanehouse"), join(homeLink, ".ssh"), join(home, ".ssh"),
  ]));
  expect(permissions.workingDirectoriesExclude.length).toBeGreaterThan(10);
  // A path with a space (the shared list's "Library/Application Support/glab-cli") gets no rule but stays excluded,
  // which fails closed (the next test).
  const ruled = permissions.workingDirectoriesExclude.filter((path: string) => !path.includes(" "));
  expect(permissions.workingDirectoriesExclude.filter((path: string) => path.includes(" ")))
    .toEqual([join(homeLink, "Library/Application Support/glab-cli"), join(home, "Library/Application Support/glab-cli")]);
  for (const path of ruled) {
    expect(permissions.deny).toContain(`Read(/${path}/**)`);
    expect(permissions.deny).toContain(`Read(/${path})`);
    expect(permissions.deny).toContain(`Edit(/${path}/**)`);
  }
  // Skills, plan files and plugin files stay readable; nothing else outside the working folders.
  expect(permissions.blockReadsExemptPaths).toEqual(expect.arrayContaining([
    join(homeLink, ".claude", "plans"), join(home, ".claude", "plans"),
    join(homeLink, ".claude", "plugins", "cache"), join(homeLink, ".claude", "plugins", "marketplaces"),
    join(homeLink, ".claude", "skills"),
  ]));
});

test("a path a deny rule could misread gets no rule but stays excluded, which fails closed", () => {
  const odd = join(home, ".lanehouse odd [copy]");
  return mkdir(odd).then(() => {
    const { permissions, sandbox } = isolate(project, home).settings;
    expect(permissions.workingDirectoriesExclude).toContain(odd);
    expect(sandbox.filesystem.denyRead).toContain(odd);
    expect(permissions.deny.some((rule) => rule.includes("odd"))).toBe(false);
  });
});

test("the chat's own token is readable from Bash only; another chat's token is not", () => {
  const { sandbox, permissions } = isolate(project).settings;
  expect(sandbox.filesystem.allowRead).toEqual([join(state, "agents", "a.token"), join(state, "bin")]);
  expect(sandbox.filesystem.denyRead).toContain(state);
  // The Read tool is refused the whole state folder, its own token too.
  expect(permissions.deny).toContain(`Read(/${state}/**)`);
  // A token file outside the state folder is never re-opened.
  const foreign = chatIsolation({
    stateDir: state, home, claudeHome: join(home, ".claude"), cwd: project, tokenFile: join(home, ".ssh", "known_hosts"),
    mcpServerNames: [],
  }).settings as Shape;
  expect(foreign.sandbox.filesystem.allowRead).toEqual([join(state, "bin")]);
});

test("a lane in <state>/worktrees/<project>/<lane> keeps its own worktree; everything around it is fenced and nothing that holds it", () => {
  const cwd = laneDir("lane-a");
  const { sandbox, permissions } = isolate(cwd).settings;
  const fenced = [join(state, "launch.json"), join(state, "lanehouse.sqlite"), join(state, "agents"), join(state, "bin"),
    laneDir("lane-b"), join(state, "worktrees", "other-project")];
  expect(sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(fenced));
  expect(permissions.workingDirectoriesExclude).toEqual(expect.arrayContaining(fenced));
  for (const list of [sandbox.filesystem.denyWrite, permissions.workingDirectoriesExclude]) {
    expect(list.filter((path) => holds(path, cwd))).toEqual([]);
  }
  for (const rule of permissions.deny) {
    const path = /^(?:Read|Edit|Write)\(\/(.+?)(?:\/\*\*)?\)$/u.exec(rule)![1]!;
    expect(holds(path, cwd)).toBe(false);
  }
  // Bash: the whole state folder stays denied (a file written later is covered); the lane's worktree is re-opened.
  expect(sandbox.filesystem.denyRead).toContain(state);
  expect(sandbox.filesystem.allowRead).toContain(cwd);
  // Bash re-opens the lane's own folder only, never its project's folder of sibling lanes.
  expect(sandbox.filesystem.allowRead.filter((path) => holds(join(state, "worktrees"), path))).toEqual([cwd]);
  // Commits go into the main checkout's .git.
  expect(sandbox.filesystem.allowWrite).toEqual([join(project, ".git")]);
  expect(permissions.blockReadsExemptPaths).toContain(join(project, ".git"));
});

test("a lane's git write grant comes only from the project Lanehouse recorded, never from a .git file it can edit", async () => {
  const lane = laneDir("lane-a");
  const grant = (cwd: string, projectRoot: string | null) => {
    const { sandbox, permissions } = isolate(cwd, homeLink, [], projectRoot).settings;
    return { write: sandbox.filesystem.allowWrite, exempt: permissions.blockReadsExemptPaths.filter((path) => path.endsWith(".git") || path.includes("LaunchAgents")) };
  };
  // The real lane worktree of the recorded project, also when the project is a subfolder of the repository.
  expect(grant(lane, project)).toEqual({ write: [join(project, ".git")], exempt: [join(project, ".git")] });
  await mkdir(join(project, "sub"));
  expect(grant(lane, join(project, "sub")).write).toEqual([join(project, ".git")]);
  // No recorded project, or another one: nothing.
  const other = join(base, "other");
  await mkdir(join(other, ".git"), { recursive: true });
  expect(grant(lane, null)).toEqual({ write: undefined, exempt: [] });
  expect(grant(lane, other)).toEqual({ write: undefined, exempt: [] });

  // A chat rewrote its folder's .git file to point at a folder it wants to write (a LaunchAgents folder).
  const target = join(home, "Library", "LaunchAgents");
  await mkdir(join(target, "worktrees", "x"), { recursive: true });
  await writeFile(join(target, "commondir"), ".\n");
  await writeFile(join(target, "worktrees", "x", "commondir"), "../..\n");
  const chat = join(base, "chat");
  await mkdir(chat);
  for (const pointer of [target, join(target, "worktrees", "x")]) {
    await writeFile(join(chat, ".git"), `gitdir: ${pointer}\n`);
    expect(grant(chat, project)).toEqual({ write: undefined, exempt: [] });
  }
  // A pointer into the recorded project whose commondir leads elsewhere.
  await writeFile(join(chat, ".git"), `gitdir: ${join(project, ".git", "worktrees", "lane-a")}\n`);
  expect(grant(chat, project).write).toEqual([join(project, ".git")]);
  await writeFile(join(project, ".git", "worktrees", "lane-a", "commondir"), `${target}\n`);
  expect(grant(chat, project)).toEqual({ write: undefined, exempt: [] });
  expect(grant(lane, project)).toEqual({ write: undefined, exempt: [] });
});

test("a lane's .git file is denied to Bash, Edit and Write in both spellings, also from a subfolder", async () => {
  await mkdir(join(laneDir("lane-a"), "pkg"));
  const linked = join(base, "state-link");
  await symlink(state, linked);
  const spelled = join(linked, "worktrees", "project", "lane-a");
  for (const given of [laneDir("lane-a"), spelled, join(spelled, "pkg")]) {
    const { sandbox, permissions } = isolate(given).settings;
    for (const path of [join(laneDir("lane-a"), ".git"), ...(given === laneDir("lane-a") ? [] : [join(spelled, ".git")])]) {
      expect(sandbox.filesystem.denyWrite).toContain(path);
      for (const tool of ["Edit", "Write"]) expect(permissions.deny).toContain(`${tool}(/${path})`);
    }
    // The grant is main's, unchanged: the whole main checkout's .git, which holds the lane's own git dir.
    expect(sandbox.filesystem.allowWrite).toEqual([join(project, ".git")]);
  }
  // A .git file whose pointer Lanehouse does not accept still may not be rewritten; the grant stays off.
  const chat = join(base, "chat");
  await mkdir(chat);
  await writeFile(join(chat, ".git"), `gitdir: ${join(base, "elsewhere")}\n`);
  const { sandbox } = isolate(chat).settings;
  expect(sandbox.filesystem.denyWrite).toContain(join(chat, ".git"));
  expect(sandbox.filesystem.allowWrite).toBeUndefined();
  // A chat whose folder holds a .git folder: nothing new is denied there.
  expect(isolate(project).settings.sandbox.filesystem.denyWrite.some((path) => path.startsWith(join(project, ".git")))).toBe(false);
});

// Inside the main checkout's .git, which a lane may write for its commits, the paths a lane never
// needs are denied explicitly, so they hold whatever a Claude Code version refuses on its own (measured on 2.1.354).
test("a lane may not write the shared config, hooks, info, HEAD, index or another lane's git dir", async () => {
  await mkdir(join(project, ".git", "worktrees", "lane-b"), { recursive: true });
  const common = join(project, ".git");
  const own = join(common, "worktrees", "lane-a");
  const { denyWrite, allowWrite } = isolate(laneDir("lane-a")).settings.sandbox.filesystem;
  expect(allowWrite).toEqual([common]);
  for (const path of [...["config", "config.worktree", "commondir", "hooks", "info", "modules", "HEAD", "index", "worktrees/lane-b"]
    .map((name) => join(common, name)), ...["commondir", "gitdir", "config.worktree"].map((name) => join(own, name))]) {
    expect(denyWrite).toContain(path);
  }
  // What its commits need stays open: objects, refs, logs, packed-refs and its own git dir.
  for (const path of ["objects", "refs", "logs", "packed-refs", "worktrees", "worktrees/lane-a", "worktrees/lane-a/index"]) {
    expect(denyWrite.some((denied) => holds(denied, join(common, path)))).toBe(false);
  }
  // A chat in a subfolder of the main checkout commits with the shared HEAD and index, so only those stay open.
  await mkdir(join(project, "sub"));
  const main = isolate(join(project, "sub")).settings.sandbox.filesystem;
  expect(main.allowWrite).toEqual([common]);
  for (const name of ["config", "config.worktree", "commondir", "hooks", "info", "worktrees/lane-a", "worktrees/lane-b"]) {
    expect(main.denyWrite).toContain(join(common, name));
  }
  for (const name of ["HEAD", "index"]) expect(main.denyWrite).not.toContain(join(common, name));
});

// The everyday git a Claude lane runs itself, in a real worktree, against the paths its profile denies. No command
// may need to write a denied path (the .git file above all); every command it runs writes only the worktree and the
// main checkout's .git, which the profile grants whole. The sandbox itself is Claude Code's; the lead's live run checks it.
test("commit, commit <path>, stash, rebase (--continue, --abort), cherry-pick, revert and bisect work in a lane and write no path its profile denies", async () => {
  const real = join(base, "real");
  await mkdir(real);
  const env = { PATH: process.env.PATH ?? "", HOME: base, GIT_CONFIG_NOSYSTEM: "1", GIT_EDITOR: "true",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
  const run = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, env }).exitCode;
  const ok = (cwd: string, ...args: string[]) => expect([args.join(" "), run(cwd, ...args)]).toEqual([args.join(" "), 0]);
  ok(real, "init", "-q", "-b", "main");
  await writeFile(join(real, "a.txt"), "a\n");
  ok(real, "add", "a.txt");
  ok(real, "commit", "-q", "-m", "c1");
  const lane = join(state, "worktrees", "real", "lane-x");
  ok(real, "worktree", "add", "-q", "-b", "lanehouse/lane-x", lane);
  // A sibling lane, whose git dir this lane may not write.
  ok(real, "worktree", "add", "-q", "-b", "lanehouse/lane-y", join(state, "worktrees", "real", "lane-y"));
  const { sandbox, permissions } = chatIsolation({
    stateDir: state, home, claudeHome: join(home, ".claude"), cwd: lane, mcpServerNames: [], projectRoot: real,
  }).settings as Shape;
  const dotGit = join(lane, ".git");
  expect(sandbox.filesystem.denyWrite).toContain(dotGit);
  expect(sandbox.filesystem.allowWrite).toEqual([join(real, ".git")]);
  expect(permissions.deny).toContain(`Write(/${dotGit})`);
  const before = { text: await Bun.file(dotGit).text(), stat: statSync(dotGit) };
  // Each denied path inside the main checkout's .git, with everything under it: kind, inode, size and mtime. A lane
  // command must leave all of them as they were (the main checkout's own commands below may change its HEAD and index).
  const denied = sandbox.filesystem.denyWrite.filter((path) => path.startsWith(join(real, ".git") + sep));
  expect(denied.length).toBeGreaterThan(10);
  const shape = (path: string): string[] => {
    let info;
    try {
      info = lstatSync(path);
    } catch {
      return [`${path} none`];
    }
    const line = `${path} ${info.isDirectory() ? "dir" : "file"} ${info.ino} ${info.size} ${info.mtimeMs}`;
    return info.isDirectory() ? [line, ...readdirSync(path).sort().flatMap((name) => shape(join(path, name)))] : [line];
  };
  const laneRun = (...args: string[]) => {
    const was = denied.flatMap(shape);
    const code = run(lane, ...args);
    expect([args.join(" "), denied.flatMap(shape)]).toEqual([args.join(" "), was]);
    return code;
  };
  const laneOk = (...args: string[]) => expect([args.join(" "), laneRun(...args)]).toEqual([args.join(" "), 0]);

  // commit and commit <path>
  await writeFile(join(lane, "p1.txt"), "1\n");
  await writeFile(join(lane, "p2.txt"), "2\n");
  laneOk("add", "p1.txt", "p2.txt");
  laneOk("commit", "-q", "-m", "both");
  await writeFile(join(lane, "p1.txt"), "1b\n");
  await writeFile(join(lane, "p2.txt"), "2b\n");
  laneOk("commit", "-q", "-m", "one path", "p1.txt");
  // stash push and pop
  laneOk("stash", "push", "-q");
  laneOk("stash", "pop", "-q");
  laneOk("checkout", "-q", "--", "p2.txt");
  // cherry-pick and revert
  ok(real, "checkout", "-q", "-b", "side");
  await writeFile(join(real, "side.txt"), "s\n");
  ok(real, "add", "side.txt");
  ok(real, "commit", "-q", "-m", "side");
  laneOk("cherry-pick", "side");
  laneOk("revert", "--no-edit", "HEAD");
  // rebase with a conflict: --continue, then again with --abort
  for (const end of ["continue", "abort"]) {
    ok(real, "checkout", "-q", "main");
    await writeFile(join(real, "a.txt"), `main ${end}\n`);
    ok(real, "commit", "-q", "-am", `main ${end}`);
    await writeFile(join(lane, "a.txt"), `lane ${end}\n`);
    laneOk("commit", "-q", "-am", `lane ${end}`);
    expect(laneRun("rebase", "-q", "main")).toBe(1);
    if (end === "continue") {
      await writeFile(join(lane, "a.txt"), "resolved\n");
      laneOk("add", "a.txt");
      laneOk("-c", "core.editor=true", "rebase", "--continue");
    } else laneOk("rebase", "--abort");
  }
  // bisect
  laneOk("bisect", "start");
  laneOk("bisect", "bad", "HEAD");
  laneOk("bisect", "good", "HEAD~2");
  laneOk("bisect", "reset");

  const after = statSync(dotGit);
  expect(await Bun.file(dotGit).text()).toBe(before.text);
  expect([after.ino, after.mtimeMs]).toEqual([before.stat.ino, before.stat.mtimeMs]);
});

test("the chat's own .mcp.json is refused to Edit, Write and Bash, in both spellings, also in Auto mode", async () => {
  await mkdir(join(home, "work"));
  for (const [given, cwd] of [[join(homeLink, "work"), join(home, "work")], [laneDir("lane-a"), laneDir("lane-a")]] as const) {
    const { sandbox, permissions } = isolate(given).settings;
    for (const path of new Set([join(given, ".mcp.json"), join(cwd, ".mcp.json")])) {
      expect(sandbox.filesystem.denyWrite).toContain(path);
      for (const tool of ["Edit", "Write"]) expect(permissions.deny).toContain(`${tool}(/${path})`);
      // Still readable: Lanehouse reads its server names to deny them (mcpServerNames).
      expect(sandbox.filesystem.denyRead).not.toContain(path);
      expect(permissions.deny).not.toContain(`Read(/${path})`);
    }
  }
});

test("a chat in HOME has each state folder and secret path in it excluded whole, with deny rules for searches above them", () => {
  const { sandbox, permissions } = isolate(home, home).settings;
  for (const path of [join(home, ".lanehouse"), join(home, ".ssh"), join(home, ".config", "glab-cli")]) {
    expect(permissions.workingDirectoriesExclude).toContain(path);
    expect(sandbox.filesystem.denyWrite).toContain(path);
    expect(permissions.deny).toContain(`Read(/${path}/**)`);
  }
  expect(sandbox.filesystem.allowRead).not.toContain(home);
});

test("a chat in a subfolder of its lane's worktree keeps the whole worktree open, and only it", async () => {
  const cwd = join(laneDir("lane-a"), "src");
  await mkdir(cwd);
  const { sandbox, permissions } = isolate(cwd).settings;
  expect(sandbox.filesystem.allowRead.filter((path) => holds(join(state, "worktrees"), path))).toEqual([laneDir("lane-a")]);
  expect(sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([laneDir("lane-b"), join(state, "worktrees", "other-project")]));
  // Nothing that holds the worktree is fenced, and nothing in it is excluded (its .mcp.json is only write-denied).
  for (const list of [sandbox.filesystem.denyWrite, permissions.workingDirectoriesExclude]) {
    expect(list.filter((path) => holds(path, laneDir("lane-a")))).toEqual([]);
  }
  expect(permissions.workingDirectoriesExclude.filter((path) => holds(laneDir("lane-a"), path))).toEqual([]);
});

test("a chat in <state>/worktrees or a project folder of lanes, not a lane's own, opens no worktree (fails closed)", () => {
  for (const cwd of [join(state, "worktrees"), join(state, "worktrees", "project")]) {
    const { sandbox, permissions } = isolate(cwd).settings;
    expect(sandbox.filesystem.allowRead.filter((path) => holds(join(state, "worktrees"), path))).toEqual([]);
    expect(permissions.workingDirectoriesExclude).toContain(join(state, "worktrees"));
    expect(sandbox.filesystem.denyWrite).toContain(join(state, "worktrees"));
  }
});

test("a chat working in a state folder outside a lane worktree is fenced from all of it (fails closed)", () => {
  const { sandbox, permissions } = isolate(state).settings;
  for (const name of ["launch.json", "agents", "bin", "worktrees"]) {
    expect(permissions.workingDirectoriesExclude).toContain(join(state, name));
    expect(sandbox.filesystem.denyWrite).toContain(join(state, name));
  }
  expect(sandbox.filesystem.allowRead).not.toContain(state);
});

test("MCP is off: every server denied by URL and by name, project servers and claude.ai connectors off", () => {
  const { settings, disallowedTools } = isolate(project, homeLink, ["stitch", "MCP_DOCKER"]);
  expect(settings.deniedMcpServers).toEqual([{ serverUrl: "*" }, { serverName: "stitch" }, { serverName: "MCP_DOCKER" }]);
  expect(settings.enableAllProjectMcpServers).toBe(false);
  expect(settings.disableClaudeAiConnectors).toBe(true);
  expect(disallowedTools).toEqual(["mcp__*"]);
});

test("MCP server names come from managed, user, plugin and project config, as names only", async () => {
  const managedMcp = join(managed, "managed-mcp.json");
  const marker = "LH-CANARY-MCP-VALUE";
  const server = (program: string) => ({ type: "stdio", command: program, args: [marker], env: { SOME_VAR: marker } });
  await writeFile(managedMcp, JSON.stringify({ mcpServers: { stitch: server("stitch"), Figma: { type: "http", url: marker } } }));
  await writeFile(join(home, ".claude.json"), JSON.stringify({
    account: { marker }, mcpServers: { MCP_DOCKER: server("docker") },
    projects: { [project]: { mcpServers: { "per-project": server("x") } } },
  }));
  const plugin = join(base, "plugin-a");
  await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
  await writeFile(join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { "brain-read": server("brain") } }));
  await writeFile(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "brain-cc", mcpServers: { inline: server("i") } }));
  await mkdir(join(home, ".claude", "plugins"), { recursive: true });
  await writeFile(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2, plugins: { "brain-cc@market": [{ scope: "user", installPath: plugin }] },
  }));
  await writeFile(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "repo-server": server("r") } }));

  const names = mcpServerNames({ HOME: home }, project, managed);
  expect(names).toEqual([
    "Figma", "MCP_DOCKER", "brain-read", "inline", "per-project", "plugin:brain-cc:brain-read", "plugin:brain-cc:inline",
    "repo-server", "stitch",
  ]);
  expect(JSON.stringify(names)).not.toContain("LH-CANARY");
  // Missing or malformed files give no names and no error.
  await writeFile(managedMcp, "{");
  expect(mcpServerNames({ HOME: join(base, "nowhere") }, join(base, "nowhere"), managed)).toEqual([]);
});

test("a user, project or local settings file with sandbox.excludedCommands refuses the chat, naming file and key only", async () => {
  const value = ["LH-CANARY-EXCLUDED"];
  const user = join(home, ".claude", "settings.json");
  const environment = { HOME: home };
  expect(excludedCommandsRefusal(environment, project, managed)).toBeUndefined();
  for (const file of [
    // Managed (company) settings too, and their drop-ins.
    join(managed, "managed-settings.json"), join(managed, "managed-settings.d", "10-policy.json"),
    user, join(home, ".claude", "settings.local.json"),
    join(project, ".claude", "settings.json"), join(project, ".claude", "settings.local.json"),
  ]) {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ sandbox: { enabled: true, excludedCommands: value } }));
    const refusal = excludedCommandsRefusal(environment, project, managed)!;
    expect(refusal).toContain(file);
    expect(refusal).toContain("sandbox.excludedCommands");
    expect(refusal).not.toContain("LH-CANARY");
    await rm(file);
  }
  // A lane worktree: the local settings of the main checkout count too.
  const lane = laneDir("lane-a");
  await mkdir(join(project, ".claude"), { recursive: true });
  await writeFile(join(project, ".claude", "settings.local.json"), JSON.stringify({ sandbox: { excludedCommands: "git" } }));
  expect(excludedCommandsRefusal(environment, lane, managed)).toContain(join(project, ".claude", "settings.local.json"));
  await rm(join(project, ".claude", "settings.local.json"));
  // An empty list, other sandbox keys and a malformed file do not refuse.
  await writeFile(user, JSON.stringify({ sandbox: { excludedCommands: [], denyRead: ["x"] } }));
  expect(excludedCommandsRefusal(environment, project, managed)).toBeUndefined();
  await writeFile(user, "{ not json");
  expect(excludedCommandsRefusal(environment, project, managed)).toBeUndefined();
  // CLAUDE_CONFIG_DIR moves the user settings file, as for the CLI.
  const config = join(base, "config");
  await mkdir(config);
  await writeFile(join(config, "settings.json"), JSON.stringify({ sandbox: { excludedCommands: value } }));
  expect(excludedCommandsRefusal({ ...environment, CLAUDE_CONFIG_DIR: config }, project, managed)).toContain(join(config, "settings.json"));
});

// The installed port with the real SDK: the argv it builds for the CLI, captured where the process would start.
async function installedArgv(options: Options, environment: NodeJS.ProcessEnv = {}, fullAccess?: true) {
  await writeFile(join(base, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const processes = new ClaudeProcesses(state);
  let args: string[] | undefined;
  const spawn = spyOn(processes, "spawn").mockImplementation((config) => {
    args = config.args;
    throw new Error("captured");
  });
  try {
    const port = new InstalledClaude(processes, {
      environment: { HOME: home, PATH: base, ...environment }, managedDir: managed,
    });
    expect(() => port.query({
      prompt: (async function* () {})(), options, fullAccess,
      owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited() {},
    })).toThrow("captured");
  } finally {
    spawn.mockRestore();
  }
  const argv = args!;
  const settings = argv[argv.indexOf("--settings") + 1]!;
  return { argv, settings: JSON.parse(settings) as Shape & Record<string, unknown> };
}

test("a Full access SDK launch preserves setting sources and leaves off Lanehouse isolation", async () => {
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["git"] } }));
  const { argv, settings } = await installedArgv({
    cwd: project, permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true,
    settingSources: ["user", "project", "local"], settings: { maxEffortLevel: "medium" },
  }, {}, true);
  expect(argv).toContain("--permission-mode=bypassPermissions");
  expect(argv).toContain("--allow-dangerously-skip-permissions");
  expect(argv).toContain("--setting-sources=user,project,local");
  expect(argv.some((arg) => /^--(?:disallowedTools|strict-mcp-config|mcp-config)/u.test(arg))).toBe(false);
  expect(Object.entries(settings)).toEqual([["maxEffortLevel", "medium"]]);
});

test("the installed port hands the CLI the isolation in --settings, with --disallowedTools mcp__* and no MCP config flags", async () => {
  await writeFile(join(managed, "managed-mcp.json"), JSON.stringify({ mcpServers: { stitch: { type: "stdio", command: "x" } } }));
  // As the runtime opens a chat, with keys of its own; the caller's permissions or sandbox never win.
  const chat = await installedArgv({
    cwd: project, permissionMode: "default", settingSources: ["user", "project", "local"],
    settings: { outputStyle: "default", permissions: { deny: [] }, sandbox: { enabled: false } } as Options["settings"],
    disallowedTools: ["WebSearch"],
    env: { LANEHOUSE_AGENT_TOKEN_FILE: join(state, "agents", "a.token") },
  });
  // And as a catalog probe asks for models and commands: no tools, an empty server map.
  const probe = await installedArgv({ cwd: project, tools: [], allowedTools: [], mcpServers: {}, permissionMode: "default",
    settings: { disableAllHooks: true } });
  for (const { argv, settings } of [chat, probe]) {
    expect(argv.some((arg) => arg.startsWith("--strict-mcp-config"))).toBe(false);
    expect(argv.some((arg) => arg.startsWith("--mcp-config"))).toBe(false);
    expect(argv.find((arg) => arg.startsWith("--disallowedTools"))).toContain("mcp__*");
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(settings.sandbox.network.allowLocalBinding).toBe(true);
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([state, join(home, ".ssh"), join(home, ".config", "glab-cli")]));
    expect(settings.sandbox.filesystem.denyWrite).toContain(state);
    expect(settings.permissions.blockFileToolReadsOutsideWorkingDirectories).toBe(true);
    expect(settings.permissions.deny).toContain(`Read(/${state}/**)`);
    expect(settings.deniedMcpServers).toEqual([{ serverUrl: "*" }, { serverName: "stitch" }]);
    expect(settings.enableAllProjectMcpServers).toBe(false);
    expect(settings.disableClaudeAiConnectors).toBe(true);
  }
  expect(chat.argv.find((arg) => arg.startsWith("--disallowedTools"))).toBe("--disallowedTools=WebSearch,mcp__*");
  expect(chat.settings.outputStyle).toBe("default");
  expect(chat.settings.sandbox.filesystem.allowRead).toContain(join(state, "agents", "a.token"));
  expect(probe.settings.disableAllHooks).toBe(true);
  expect(probe.settings.sandbox.filesystem.allowRead).not.toContain(join(state, "agents", "a.token"));
});

function capturingPort(environment: NodeJS.ProcessEnv = {}, serverUrl?: () => string | undefined) {
  const seen: Options[] = [];
  const port = new InstalledClaude(new ClaudeProcesses(state), {
    environment: { HOME: home, PATH: base, ...environment }, serverUrl, managedDir: managed,
    loadSdk: () => ({
      query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
        seen.push(options);
        return new FakeQuery(prompt, options, () => {});
      },
      getSessionInfo: async () => undefined,
      getSessionMessages: async () => [],
    }),
  });
  const query = (options: Options) => port.query({
    prompt: (async function* () {})(), options,
    owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited: () => {},
  });
  return { port, seen, query };
}

test("the installed port refuses a chat that would run outside isolation, before the SDK starts anything", async () => {
  await writeFile(join(base, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const { seen, query } = capturingPort();
  const refused: [Options, string][] = [
    [{ cwd: project, mcpServers: { x: { command: "x" } } }, "no MCP servers"],
    [{ cwd: project, strictMcpConfig: true }, "no MCP servers"],
    [{ cwd: project, permissionMode: "bypassPermissions" }, "outside its isolation"],
    [{ cwd: project, allowDangerouslySkipPermissions: true }, "outside its isolation"],
    [{ cwd: "relative/folder" }, "absolute folder"],
    [{ cwd: project, settings: "/tmp/settings.json" }, "as an object"],
  ];
  for (const [options, reason] of refused) expect(() => query(options)).toThrow(reason);
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ sandbox: { excludedCommands: ["git"] } }));
  expect(() => query({ cwd: project })).toThrow("sandbox.excludedCommands");
  expect(seen).toEqual([]);
  // A probe runs no tools, so it still lists models and commands.
  await query({ cwd: project, tools: [], mcpServers: {} }).close();
  expect(seen).toHaveLength(1);
});

test("a live settings change cannot carry an isolation key", async () => {
  await writeFile(join(base, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const { seen, query } = capturingPort();
  const handle = query({ cwd: project });
  type Flags = Parameters<typeof handle.applyFlagSettings>[0];
  for (const key of ["sandbox", "permissions", "deniedMcpServers", "enableAllProjectMcpServers", "disableClaudeAiConnectors"]) {
    await expect(handle.applyFlagSettings({ [key]: {} } as Flags)).rejects.toThrow("fixed");
  }
  await handle.applyFlagSettings({ effortLevel: "high", maxEffortLevel: "high" } as Flags);
  await handle.close();
  expect(seen).toHaveLength(1);
});

test("a chat with an identity gets LANEHOUSE_URL, a loopback address only", async () => {
  await writeFile(join(base, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  let url: string | undefined = "http://127.0.0.1:47281/";
  const { seen, query } = capturingPort({}, () => url);
  const identity = { LANEHOUSE_AGENT_TOKEN_FILE: join(state, "agents", "a.token") };
  await query({ cwd: project, env: identity }).close();
  expect(seen.at(-1)!.env).toMatchObject({ ...identity, LANEHOUSE_URL: "http://127.0.0.1:47281/" });
  // No identity, no address; an address off this machine's loopback is never passed.
  await query({ cwd: project }).close();
  expect(seen.at(-1)!.env).not.toHaveProperty("LANEHOUSE_URL");
  url = "http://example.invalid:47281/";
  await query({ cwd: project, env: identity }).close();
  expect(seen.at(-1)!.env).not.toHaveProperty("LANEHOUSE_URL");
});

type View = Extract<ServerMessage, { type: "chat.view" }>;

test("in a running server a chat refuses to start, and a warm chat refuses its next message, while excludedCommands is set", async () => {
  const world = new LaneWorld();
  await world.setUp("lanehouse-isolation-");
  try {
    world.fake.claudeEnvironment = { HOME: home };
    const settings = join(home, ".claude", "settings.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(settings, JSON.stringify({ sandbox: { excludedCommands: ["LH-CANARY-GIT"] } }));
    const chat = await world.openChat();
    const refusedSend = async (text: string) => world.wire(async (peer, launchId) => {
      const ready = await world.view(peer, chat);
      const before = world.fake.queries.length;
      const ack = await peer.command({ ...command("chat.send", { ...chat, generation: ready.generation, text, effort: "default" }), serverLaunchId: launchId });
      expect(ack.status).toBe("accepted");
      const failed = await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
        && frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "failed");
      expect(world.fake.queries.length).toBe(before);
      return failed.entries.filter(({ role }) => role === "notice").map(({ text }) => text).at(-1)!;
    });
    const cold = await refusedSend("Hello");
    expect(cold).toContain(settings);
    expect(cold).toContain("sandbox.excludedCommands");
    expect(cold).not.toContain("LH-CANARY");

    // Without the key the chat starts; a local settings file that adds it stops the next message to the warm CLI.
    await writeFile(settings, JSON.stringify({ sandbox: { enabled: true } }));
    await world.say(chat, "Hello again");
    // The query carries the project root from the store, the only source of a lane's git write grant.
    expect(world.fake.projectRoots.at(-1)).toBe(world.root);
    const query = world.queries.get(chat.agentId)!;
    const local = join(world.root, ".claude", "settings.local.json");
    await mkdir(join(world.root, ".claude"), { recursive: true });
    await writeFile(local, JSON.stringify({ sandbox: { excludedCommands: ["git"] } }));
    expect(await refusedSend("Third")).toContain(local);
    expect(query.closed).toBe(false);
  } finally {
    await world.tearDown();
  }
});

test("lanehouse finds its server through LANEHOUSE_URL when the launch record cannot be read", async () => {
  const world = new LaneWorld();
  await world.setUp("lanehouse-isolation-cli-");
  const record = join(world.dir, "launch.json");
  try {
    const chat = await world.openChat();
    await world.say(chat, "hi");
    const run = async (env: NodeJS.ProcessEnv) => {
      const io = world.io(chat);
      io.env = { ...io.env, ...env };
      return { code: await runAgentCli(["role"], io), out: io.stdout.join("\n"), err: io.stderr.join("\n") };
    };
    // A readable record still wins (terminal agents need it): a wrong LANEHOUSE_URL is not used.
    expect(await run({ LANEHOUSE_URL: "http://127.0.0.1:1/" })).toEqual({ code: EXIT.ok, out: "chat", err: "" });
    // Unreadable by absence, not chmod: CI runs as root.
    await rename(record, `${record}.away`);
    expect(await run({})).toMatchObject({ code: EXIT.unreachable });
    expect(await run({ LANEHOUSE_URL: world.launch.url })).toEqual({ code: EXIT.ok, out: "chat", err: "" });
    // Only loopback http: the token is never sent off this machine.
    for (const url of ["http://example.invalid/", "https://127.0.0.1:1/", "not a url"]) {
      expect(await run({ LANEHOUSE_URL: url })).toMatchObject({ code: EXIT.unreachable, err: expect.stringContaining("no live launch record") });
    }
  } finally {
    await rename(`${record}.away`, record).catch(() => {});
    await world.tearDown();
  }
});

test("a sandboxed lead starts an isolated Claude lane, and native credentials cannot widen it", async () => {
  const world = new LaneWorld();
  await world.setUp("lanehouse-isolation-d7-");
  try {
    const lead = await world.openChat("Lead");
    await world.say(lead, "hi");
    await world.setLead(lead, null);
    const before = world.fake.queries.length;
    const io = world.io(lead);
    expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--message", "hey"], io)).toBe(EXIT.ok);
    const id = /^lane ([0-9a-f]{8}) started/u.exec(io.stdout.join("\n"))![1]!;
    const lane = await world.wire(async (_peer, _launchId, rows) => {
      const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
      if (agent?.entity !== "agent") throw new Error(`No lane ${id}`);
      return { agentId: agent.value.id, sessionId: agent.value.sessionId };
    });
    const query = await world.reply(lane, "ok", before);
    const configured = await world.wire(async (peer, launchId) => {
      const ready = await world.view(peer, lane);
      const ack = await peer.command({ ...command("chat.configure", { ...lane, generation: ready.generation, mode: "bypass" }),
        serverLaunchId: launchId });
      return { ack, mode: (await world.view(peer, lane)).settings?.mode };
    });
    expect(configured.ack).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    expect(configured.mode).not.toBe("bypass");
    expect(query.options.permissionMode).not.toBe("bypassPermissions");
    expect(query.options.allowDangerouslySkipPermissions).toBeUndefined();
  } finally {
    await world.tearDown();
  }
});
