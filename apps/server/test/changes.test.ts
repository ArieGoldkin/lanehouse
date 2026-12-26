import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeParse } from "valibot";
import { CHANGED_FILES_LIMIT, WorktreeChangesSchema, type Worktree, type WorktreeChanges } from "../../../packages/contracts/src/index.ts";
import { StateStore } from "../src/store.ts";
import { reviewSecretName } from "../src/agents/secret-paths.ts";
import { commitLane, createWorktree, gitHooksForTests, laneEvidence, newFileLines, readChanges, readReview, removeWorktreeFolder, unsurePaths } from "../src/worktrees.ts";

// What a lane changed, read with Lanehouse's guarded git. Every repository is a temporary one.
let dir: string;
let repo: string;
let store: StateStore;
let worktree: Worktree;
let checkout: string;
setDefaultTimeout(30_000);

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-changes-")));
  repo = join(dir, "app");
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(join(dir, "state"), { mode: 0o700 });
  await writeFile(join(repo, "README.md"), "one\ntwo\nthree\n");
  await writeFile(join(repo, "src", "a.ts"), "a\nb\nc\nd\ne\nf\n");
  await writeFile(join(repo, "src", "gone.ts"), "x\ny\n");
  git(repo, "init", "-q", "-b", "main");
  // A fixture commit can start background maintenance that races the read-only snapshot.
  git(repo, "config", "maintenance.auto", "false");
  git(repo, "config", "gc.auto", "0");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  commit(repo, "init");
  store = new StateStore(join(dir, "state"));
  ({ worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot: join(dir, "worktrees"), commandId: Bun.randomUUIDv7(), name: "lane" }));
  checkout = worktree.checkout!;
});

afterEach(async () => {
  delete gitHooksForTests.around;
  process.env.PATH = path;
  // A failed test leaves no hanging git behind.
  for (const pid of await pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
  store.close();
  await rm(dir, { recursive: true, force: true });
});
const path = process.env.PATH;

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: path ?? "", HOME: process.env.HOME ?? "" } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
function commit(cwd: string, message: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

type Read = Extract<WorktreeChanges, { state: "read" }>;
async function read(row = worktree, options: Parameters<typeof readChanges>[2] = {}): Promise<Read> {
  const result = await readChanges(row, repo, options);
  if (result.state !== "read") throw new Error(`not read: ${JSON.stringify(result)}`);
  return result;
}
const files = ({ list }: Read) => Object.fromEntries(list.map(({ path, ...rest }) => [path, rest]));

test("no changes, then new, changed, renamed, deleted and binary files, committed or not", async () => {
  const base = git(repo, "rev-parse", "HEAD").slice(0, 7);
  expect(await read()).toEqual({ state: "read", base: { ref: "main", commit: base }, files: 0, uncommitted: 0, added: 0, deleted: 0, list: [] });

  await writeFile(join(checkout, "README.md"), "one\n2\nthree\nfour\n");
  await rename(join(checkout, "src", "a.ts"), join(checkout, "src", "b.ts"));
  await writeFile(join(checkout, "logo.png"), new Uint8Array([137, 80, 0, 1]));
  commit(checkout, "work");
  await rm(join(checkout, "src", "gone.ts"));
  await writeFile(join(checkout, "new.txt"), "1\n2\n3");
  await writeFile(join(checkout, "README.md"), "one\n2\nthree\nfour\nfive\n");
  const changes = await read();
  expect(files(changes)).toEqual({
    "README.md": { change: "changed", added: 3, deleted: 1, uncommitted: true },
    "new.txt": { change: "new", added: 3, deleted: 0, uncommitted: true },
    "src/gone.ts": { change: "deleted", added: 0, deleted: 2, uncommitted: true },
    "logo.png": { change: "new", binary: true },
    "src/b.ts": { change: "renamed", added: 0, deleted: 0 },
  });
  expect(changes).toMatchObject({ files: 5, uncommitted: 3, added: 6, deleted: 3 });
  // What can be lost comes first.
  expect(changes.list.map(({ uncommitted }) => !!uncommitted)).toEqual([true, true, true, false, false]);
  expect(changes.uncounted).toBeUndefined();
});

test("a staged file counts as not committed, and a mode change shows with no lines", async () => {
  await writeFile(join(checkout, "staged.txt"), "s\n");
  git(checkout, "add", "staged.txt");
  await chmod(join(checkout, "README.md"), 0o755);
  expect(files(await read())).toEqual({
    "staged.txt": { change: "new", added: 1, deleted: 0, uncommitted: true },
    "README.md": { change: "changed", added: 0, deleted: 0, uncommitted: true },
  });
});

test("a conflict says so", async () => {
  await writeFile(join(checkout, "README.md"), "lane\n");
  commit(checkout, "lane");
  await writeFile(join(repo, "README.md"), "main\n");
  commit(repo, "main");
  expect(() => git(checkout, "merge", "main")).toThrow();
  const changes = await read();
  expect(files(changes)["README.md"]).toMatchObject({ change: "conflict", uncommitted: true });
  expect(changes.files).toBe(1);
});

test("main merged into the lane, or moved on, is not the lane's change", async () => {
  await writeFile(join(checkout, "lane.txt"), "lane\n");
  commit(checkout, "lane");
  await writeFile(join(repo, "main.txt"), "main\n");
  commit(repo, "main moved");
  expect(Object.keys(files(await read()))).toEqual(["lane.txt"]);
  git(checkout, "merge", "-q", "--no-edit", "main");
  const merged = await read();
  expect(Object.keys(files(merged))).toEqual(["lane.txt"]);
  expect(merged.base).toEqual({ ref: "main", commit: git(repo, "rev-parse", "main").slice(0, 7) });
  // The base branch is gone: the commit the worktree was made from stands in.
  git(repo, "checkout", "-q", "-b", "other");
  git(repo, "branch", "-q", "-D", "main");
  expect((await read()).base!.commit).toBe(worktree.baseCommit!.slice(0, 7));
});

test("the untracked session files a plugin writes in a lane's folder are no change; tracked ones are", async () => {
  await mkdir(join(checkout, ".claude", "context"), { recursive: true });
  await mkdir(join(checkout, ".claude", "continuity", "ledgers"), { recursive: true });
  await writeFile(join(checkout, ".claude", "context", "shared.json"), "{}\n");
  await writeFile(join(checkout, ".claude", "continuity", "ledgers", "lane.md"), "1\n2\n");
  await writeFile(join(checkout, ".claude", "settings.json"), "{}\n");
  await writeFile(join(checkout, "herbs.txt"), "mint\n");
  expect(files(await read())).toEqual({
    ".claude/settings.json": { change: "new", added: 1, deleted: 0, uncommitted: true },
    "herbs.txt": { change: "new", added: 1, deleted: 0, uncommitted: true },
  });
  const tree = async () => (await laneEvidence(worktree, repo)).find((line) => line.startsWith("tree:"));
  expect(await tree()).toContain("2 changed or untracked files");
  commit(checkout, "with the session files");
  await writeFile(join(checkout, ".claude", "context", "shared.json"), "{ }\n");
  expect(files(await read())[".claude/context/shared.json"]).toMatchObject({ uncommitted: true });
  expect(await tree()).toContain("1 changed or untracked file");
});

test("a file touched but not changed is no change", async () => {
  await utimes(join(checkout, "README.md"), new Date(1e12), new Date(1e12));
  expect(await read()).toMatchObject({ files: 0, list: [] });
});

test("a folder that is gone, one that is no repository, and one git refuses", async () => {
  await rename(checkout, join(dir, "moved"));
  expect(await readChanges(worktree, repo)).toEqual({ state: "gone" });
  await mkdir(join(dir, "plain"));
  const plain: Worktree = { id: worktree.id, projectId: worktree.projectId, root: join(dir, "plain") };
  expect(await readChanges(plain, join(dir, "plain"))).toEqual({ state: "unavailable", detail: "This folder is not in a git repository." });
  await rename(join(dir, "moved"), checkout);
  await symlink(dir, join(repo, ".git", "refs", "linked"));
  const refused = await readChanges(worktree, repo);
  expect(refused).toMatchObject({ state: "unavailable" });
  expect((refused as { detail?: string }).detail).toContain("symbolic link");
});

test("a folder Lanehouse did not make (--here) shows only what is not committed, and only inside it", async () => {
  await writeFile(join(repo, "more.txt"), "more\n");
  commit(repo, "a commit of the user's own");
  await writeFile(join(repo, "README.md"), "one\n");
  await writeFile(join(repo, "src", "new.ts"), "n\n");
  const here = await read({ id: worktree.id, projectId: worktree.projectId, root: repo });
  expect(here.base).toBeUndefined();
  expect(files(here)).toEqual({
    "README.md": { change: "changed", added: 0, deleted: 2, uncommitted: true },
    "src/new.ts": { change: "new", added: 1, deleted: 0, uncommitted: true },
  });
  const sub = await read({ id: worktree.id, projectId: worktree.projectId, root: join(repo, "src") });
  expect(files(sub)).toEqual({ "src/new.ts": { change: "new", added: 1, deleted: 0, uncommitted: true } });
  expect((await read(worktree, { shared: true })).shared).toBe(true);
});

test("odd names are visible text, whatever they hold", async () => {
  const names = ["tab\there", "line\nbreak", "\u202Egpj.exe", "<b>bold<b>", "back\\slash", "-> arrow", ":colon"];
  for (const name of names) await writeFile(join(checkout, name), "x\n");
  const shown = ["tab\\u{9}here", "line\\u{A}break", "\\u{202E}gpj.exe", "<b>bold<b>", "back\\\\slash", "-> arrow", ":colon"];
  expect((await read()).list.map((file) => file.path).sort()).toEqual([...shown].sort());
  commit(checkout, "odd names");
  const committed = await read();
  expect(committed.list.map((file) => file.path).sort()).toEqual([...shown].sort());
  expect(committed).toMatchObject({ files: 7, uncommitted: 0, added: 7 });
});

test("a thousand files with very long names stay far under the frame limit, and the totals count them all", async () => {
  // The longest path that still fits every system's limit, in the characters that grow the most on the wire.
  const deep = Array(3).fill("\u200B".repeat(80)).join("/");
  await mkdir(join(checkout, deep), { recursive: true });
  await Promise.all(Array.from({ length: 1000 }, (_, i) => writeFile(join(checkout, deep, `${String(i).padStart(4, "0")}.txt`), "x\n")));
  for (const committed of [false, true]) {
    if (committed) commit(checkout, "many");
    const changes = await read();
    const frame = { type: "worktree.changes.result", readId: crypto.randomUUID(), ...changes };
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(50 * 1024);
    expect(safeParse(WorktreeChangesSchema, frame).success).toBe(true);
    expect(changes).toMatchObject({ files: 1000, uncommitted: committed ? 0 : 1000 });
    expect(changes.list.length).toBeGreaterThan(10);
    // A cut name keeps its end, where the file's own name is.
    expect(changes.list[0]!.path).toEndWith("/0000.txt");
    // Git counts committed files; Lanehouse counts the first new ones and says how many it left out.
    expect(changes.added + (changes.uncounted ?? 0)).toBe(1000);
    expect(changes.uncounted).toBe(committed ? undefined : 1000 - CHANGED_FILES_LIMIT);
  }
});

// What the repository's config and attributes can make git run.
async function plant() {
  const marker = join(dir, "ran.log");
  const script = async (name: string, body = "cat") => {
    await writeFile(join(dir, `${name}.sh`), `#!/bin/sh\necho ${name} >> "${marker}"\n${body}\n`, { mode: 0o755 });
    return join(dir, `${name}.sh`);
  };
  git(repo, "config", "filter.x.clean", await script("clean"));
  git(repo, "config", "filter.x.smudge", await script("smudge"));
  git(repo, "config", "filter.x.required", "true");
  git(repo, "config", "filter.big.process", await script("process", "exit 1"));
  git(repo, "config", "filter.big.required", "true");
  git(repo, "config", "core.fsmonitor", await script("fsmonitor"));
  git(repo, "config", "diff.external", await script("external"));
  git(repo, "config", "diff.d.command", await script("driver"));
  git(repo, "config", "diff.t.textconv", await script("textconv", 'cat "$1"'));
  git(repo, "config", "hook.planted.command", await script("confighook"));
  git(repo, "config", "hook.planted.event", "post-index-change");
  for (const hook of ["post-index-change", "reference-transaction"]) {
    await writeFile(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> "${marker}"\n`, { mode: 0o755 });
  }
  return { marker, ran: async () => existsSync(marker) ? await readFile(marker, "utf8") : "" };
}
const ATTRIBUTES = "*.md filter=x diff=d\n*.ts diff=t\n*.big filter=big\n";

// Every file under a folder with its bytes and its times. A read may change none of them.
async function snapshot(...roots: string[]) {
  const seen: Record<string, string> = {};
  for (const root of roots) for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const { mtimeMs, ctimeMs, size, ino } = statSync(file, { throwIfNoEntry: false }) ?? {};
    seen[file] = `${ino} ${mtimeMs} ${ctimeMs} ${size} ${entry.isFile() ? Bun.hash(await readFile(file)) : ""}`;
  }
  return seen;
}

test("a read runs no filter, fsmonitor, external diff, textconv or hook of the repository, and writes nothing", async () => {
  await writeFile(join(checkout, ".gitattributes"), ATTRIBUTES);
  await writeFile(join(checkout, "a.big"), "big\n");
  commit(checkout, "attributes");
  const { marker, ran } = await plant();
  // Same content with new times makes git look into a file; new content makes it diff one.
  const later = new Date(Date.now() + 60_000);
  for (const name of ["README.md", "a.big"]) await utimes(join(checkout, name), later, later);
  await writeFile(join(checkout, "src", "a.ts"), "changed\n");
  await rm(marker, { force: true });
  const before = await snapshot(repo, checkout);
  const changes = await read();
  expect(await reviewPage("src/a.ts")).toMatchObject({ state: "patch", lines: expect.arrayContaining(["+changed"]) });
  const evidence = await laneEvidence(worktree, repo);
  expect(await ran()).toBe("");
  expect(await snapshot(repo, checkout)).toEqual(before);
  expect(files(changes)["src/a.ts"]).toMatchObject({ change: "changed", added: 1, deleted: 6 });
  expect(files(changes)["README.md"]).toBeUndefined();
  expect(evidence.at(-1)).toBe("tree: dirty, 1 changed or untracked file (src/)");
  // The trap is live: the user's own git runs them.
  Bun.spawnSync(["git", "status"], { cwd: checkout });
  expect(await ran()).toContain("clean");
  await rm(marker);
  Bun.spawnSync(["git", "diff", "--", "a.big"], { cwd: checkout });
  expect(await ran()).toContain("process");
});

test("a read fetches nothing in a partial clone: a file git does not have ends it with git's reason", async () => {
  const marker = join(dir, "fetched.log");
  await writeFile(join(dir, "upload.sh"), `#!/bin/sh\necho fetch >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  const blob = git(repo, "rev-parse", "HEAD:README.md");
  git(repo, "config", "remote.o.url", `file://${repo}`);
  git(repo, "config", "remote.o.promisor", "true");
  git(repo, "config", "remote.o.uploadpack", join(dir, "upload.sh"));
  await rm(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  await writeFile(join(checkout, "README.md"), "changed\n");
  expect((await readChanges(worktree, repo)).state).toBe("unavailable");
  await laneEvidence(worktree, repo);
  expect(existsSync(marker)).toBe(false);
  // The trap is live: plain git asks the remote.
  Bun.spawnSync(["git", "diff", "HEAD"], { cwd: checkout });
  expect(await readFile(marker, "utf8")).toContain("fetch");
});

test("a filter whose name cannot be switched off stops the read, and nothing else", async () => {
  git(repo, "config", "filter.a=b.clean", "cat");
  const refused = await readChanges(worktree, repo);
  expect(refused).toMatchObject({ state: "unavailable" });
  expect((refused as { detail?: string }).detail).toContain("filter name");
  await removeWorktreeFolder(worktree, repo, false);
  expect(existsSync(checkout)).toBe(false);
});

// The lead's detail 2: only reads turn filters off. Both tests also passed before reads did.
test("the commit Lanehouse makes for a Codex lane still goes through the repository's filter", async () => {
  await writeFile(join(checkout, ".gitattributes"), "*.txt filter=upper\n");
  commit(checkout, "attributes");
  git(repo, "config", "filter.upper.clean", "tr a-z A-Z");
  await writeFile(join(checkout, "note.txt"), "hello\n");
  const made = await commitLane(worktree, repo, "STATUS: DONE ok");
  expect(made).toMatchObject({ state: "committed", files: 1, added: 1, names: ["note.txt"] });
  expect(git(checkout, "show", "HEAD:note.txt")).toBe("HELLO");
  expect(git(checkout, "status", "--porcelain")).toBe("");
});

test("the check before removing a folder still goes through the filter: clean by it is clean, unsaved work is refused", async () => {
  await writeFile(join(checkout, ".gitattributes"), "*.txt filter=upper\n");
  git(repo, "config", "filter.upper.clean", "tr a-z A-Z");
  await writeFile(join(checkout, "note.txt"), "hello\n");
  commit(checkout, "filtered");
  // Touched only: through the filter it is what was committed.
  await utimes(join(checkout, "note.txt"), new Date(1e12), new Date(1e12));
  await writeFile(join(checkout, "unsaved.txt"), "mine\n");
  await expect(removeWorktreeFolder(worktree, repo, false)).rejects.toMatchObject({ code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (unsaved.txt)" });
  await rm(join(checkout, "unsaved.txt"));
  await removeWorktreeFolder(worktree, repo, false);
  expect(existsSync(checkout)).toBe(false);
});

// The lead's detail 3.
test("counting a new file's lines never follows a link out of the folder", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "1\n2\n3\n");
  await symlink(join(outside, "secret.txt"), join(checkout, "file-link"));
  await symlink(outside, join(checkout, "folder-link"));
  await mkdir(join(checkout, "real"));
  await symlink(outside, join(checkout, "real", "inner"));
  for (const name of ["file-link", "folder-link/secret.txt", "real/inner/secret.txt", "../outside/secret.txt"]) {
    expect([name, await newFileLines(checkout, name)]).toEqual([name, undefined]);
  }
  // Git lists the links themselves as new files; their lines are not counted.
  expect(await read()).toMatchObject({ files: 3, added: 0, uncounted: 3 });
  // A real folder that becomes a link after git listed it.
  await writeFile(join(checkout, "real", "secret.txt"), "own\n");
  gitHooksForTests.around = async (args, when) => {
    if (when !== "after" || !args.includes("--numstat")) return;
    await rename(join(checkout, "real"), join(dir, "real"));
    await symlink(outside, join(checkout, "real"));
  };
  const swapped = await read();
  expect(files(swapped)["real/secret.txt"]).toEqual({ change: "new", uncommitted: true });
  expect(swapped.added).toBe(0);
});

test("a pipe, a folder, a large file and an env file are never read; the read does not wait", async () => {
  Bun.spawnSync(["mkfifo", join(checkout, "pipe")]);
  await mkdir(join(checkout, "folder"));
  await writeFile(join(checkout, "large.txt"), "x\n".repeat(600_000));
  await writeFile(join(checkout, ".env.local"), "A=1\n");
  await mkdir(join(checkout, ".env.d"));
  for (const name of [".env.d/prod", "prod.env"]) await writeFile(join(checkout, name), "A=1\n");
  for (const name of ["pipe", "folder", "large.txt", ".env.local", ".env.d/prod", "prod.env", "missing"]) expect([name, await newFileLines(checkout, name)]).toEqual([name, undefined]);
  await writeFile(join(checkout, "swapped.txt"), "x\n");
  // A file that becomes a pipe after git listed it.
  gitHooksForTests.around = async (args, when) => {
    if (when !== "after" || !args.includes("--numstat")) return;
    await rm(join(checkout, "swapped.txt"));
    Bun.spawnSync(["mkfifo", join(checkout, "swapped.txt")]);
  };
  const changes = await read();
  expect(files(changes)["swapped.txt"]).toEqual({ change: "new", uncommitted: true });
  expect(files(changes)[".env.local"]).toEqual({ change: "new", uncommitted: true });
  expect(changes.uncounted).toBe(5);
});

// Folders, filters and moves that could make the panel say too little or too much.
test("a folder on another branch or on none says so, and never looks empty", async () => {
  await writeFile(join(checkout, "work.txt"), "x\n");
  commit(checkout, "work");
  expect((await read()).elsewhere).toBeUndefined();
  git(checkout, "checkout", "-q", "--detach", "main");
  expect(await read()).toMatchObject({ files: 0, elsewhere: {} });
  git(checkout, "checkout", "-q", "-b", "side\u200B");
  expect(await read()).toMatchObject({ files: 0, elsewhere: { branch: "side\\u{200B}" } });
});

// A repository whose filter stores text in capitals, with a lane made from it.
async function filteredLane() {
  await writeFile(join(repo, ".gitattributes"), "*.up filter=up\n");
  git(repo, "config", "filter.up.clean", "tr a-z A-Z");
  git(repo, "config", "filter.up.smudge", "tr A-Z a-z");
  for (let i = 0; i < 12; i++) await writeFile(join(repo, `f${i}.up`), `file ${i}\n`);
  commit(repo, "filtered");
  const { worktree: row } = await createWorktree(store, { projectRoot: repo, worktreesRoot: join(dir, "worktrees"), commandId: Bun.randomUUIDv7(), name: "filtered" });
  const index = join(git(row.checkout!, "rev-parse", "--absolute-git-dir"), "index");
  // As when git wrote files and index in the same moment: git then compares every file again.
  const doubt = () => utimes(index, new Date(1e12), new Date(1e12));
  await doubt();
  return { row, at: row.checkout!, doubt };
}

test("a new lane nobody touched is clean, also where a filter changes files", async () => {
  const { row } = await filteredLane();
  expect(await read(row)).toMatchObject({ files: 0, uncommitted: 0, list: [] });
  expect((await read(row)).unchecked).toBeUndefined();
  expect((await laneEvidence(row, repo)).at(-1)).toBe("tree: clean");
});

test("a file with a filter that was touched is not checked, never called changed; what is known stays known", async () => {
  const { row, at, doubt } = await filteredLane();
  await writeFile(join(at, "f1.up"), "file one\n");
  commit(at, "one");
  await utimes(join(at, "f1.up"), new Date(1.1e12), new Date(1.1e12));
  await writeFile(join(at, "f2.up"), "other\n");
  await writeFile(join(at, "README.md"), "one\ntwo\n");
  await rm(join(at, "f3.up"));
  await doubt();
  const changes = await read(row);
  expect(files(changes)).toEqual({
    "README.md": { change: "changed", added: 0, deleted: 1, uncommitted: true },
    "f3.up": { change: "deleted", added: 0, deleted: 1, uncommitted: true },
    "f1.up": { change: "changed", added: 1, deleted: 1, unchecked: true },
    "f2.up": { change: "unchecked" },
  });
  expect(changes).toMatchObject({ files: 3, uncommitted: 2, unchecked: 1, added: 1, deleted: 3 });
  expect((await laneEvidence(row, repo)).at(-1)).toBe("tree: dirty, 2 changed or untracked files (README.md, f3.up); 2 files not checked (filter)");
  git(at, "checkout", "-q", "--", "README.md", "f3.up");
  await doubt();
  expect((await laneEvidence(row, repo)).at(-1)).toBe("tree: 2 files not checked (filter)");
});

test("a moved file that is not committed leaves its old path not committed either", async () => {
  await writeFile(join(checkout, "src", "a.ts"), Array.from({ length: 30 }, (_, i) => `new ${i}\n`).join(""));
  commit(checkout, "rewrite");
  git(checkout, "mv", "src/a.ts", "src/z.ts");
  const changes = await read();
  expect(files(changes)).toEqual({
    "src/a.ts": { change: "deleted", added: 0, deleted: 6, uncommitted: true },
    "src/z.ts": { change: "new", added: 30, deleted: 0, uncommitted: true },
  });
  expect(changes.uncommitted).toBe(2);
});

test("thousands of touched pictures beside thousands of new files never hold up the server", async () => {
  await mkdir(join(checkout, "p"));
  await mkdir(join(checkout, "n"));
  await Promise.all(Array.from({ length: 4000 }, (_, i) => writeFile(join(checkout, "p", `${i}.png`), new Uint8Array([0, i & 255, i >> 8]))));
  commit(checkout, "pictures");
  // Not in git's index, so the read asks about each of them: the slow part was pictures times new files.
  const listed = Array.from({ length: 40_000 }, (_, i) => ({ code: "??", path: `n/${i}` }));
  const entries = new Map(Array.from({ length: 10_000 }, (_, i) => [`p/${i}`, { change: "changed" as const, binary: true as const, unread: true }]));
  const start = performance.now();
  expect(unsurePaths(entries, listed)).toHaveLength(10_000);
  expect(performance.now() - start).toBeLessThan(500);
  await Promise.all(Array.from({ length: 4000 }, (_, i) => utimes(join(checkout, "p", `${i}.png`), new Date(1e12), new Date(1e12))));
  expect(await read()).toMatchObject({ files: 4000, uncommitted: 0 });
});

test("the lines of new files are counted up to 20 MB in all; the rest is said not to be", async () => {
  await Promise.all(Array.from({ length: 25 }, (_, i) => writeFile(join(checkout, `${String(i).padStart(2, "0")}.txt`), `${"x".repeat(1023)}\n`.repeat(1024))));
  expect(await read()).toMatchObject({ files: 25, added: 20 * 1024, uncounted: 5 });
});

// Limits on what one answer holds, and names that look like git's own words.
test("every text of an answer fits the page's schema, whatever a lane names its branch", async () => {
  const own = git(checkout, "rev-parse", "--absolute-git-dir");
  const fits = (answer: WorktreeChanges) => safeParse(WorktreeChangesSchema, { type: "worktree.changes.result", readId: crypto.randomUUID(), ...answer }).success;
  // The branch HEAD names, in the characters that grow the most.
  await writeFile(join(own, "HEAD"), `ref: refs/heads/${Array(4).fill("\u0085".repeat(100)).join("/")}\n`);
  const away = await readChanges(worktree, repo);
  expect((away as Read).elsewhere?.branch).toStartWith("\\u{85}");
  expect(fits(away)).toBe(true);
  // The base's name, as long as a stored one can be.
  await writeFile(join(own, "HEAD"), `ref: refs/heads/${worktree.branch}\n`);
  expect(fits(await readChanges({ ...worktree, baseRef: "\u{E0001}".repeat(64) }, repo))).toBe(true);
  // Git's or Lanehouse's own reason, with a name in it.
  await writeFile(join(own, "HEAD"), "\u202E".repeat(400));
  const failed = await readChanges(worktree, repo);
  expect(failed.state).toBe("unavailable");
  expect(fits(failed)).toBe(true);
  await mkdir(join(repo, ".git", "refs", "\u200B".repeat(80)), { recursive: true });
  await symlink(dir, join(repo, ".git", "refs", "\u200B".repeat(80), "\u200B".repeat(80)));
  expect(fits(await readChanges(worktree, repo))).toBe(true);
});

test("a committed move keeps its old file in the list while a filtered file is settled", async () => {
  const text = (word: string) => Array.from({ length: 40 }, (_, i) => `${word} ${i}\n`).join("");
  for (const [touched, second] of [[true, "rewrite"], [false, "rewrite"], [true, "delete"], [false, "delete"], [true, "similar"]] as const) {
    await rm(join(repo, "src"), { recursive: true, force: true });
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "a.ts"), text("line"));
    const { row, at, doubt } = await filteredLane();
    git(at, "mv", "src/a.ts", "src/b.ts");
    if (second === "similar") await writeFile(join(at, "src", "b.ts"), text("other"));
    commit(at, "move");
    if (second === "delete") await rm(join(at, "src", "b.ts"));
    else await writeFile(join(at, "src", "b.ts"), second === "similar" ? text("line") : text("new"));
    if (touched) await utimes(join(at, "f1.up"), new Date(1.1e12), new Date(1.1e12));
    await doubt();
    const changes = await read(row);
    const shown = Object.fromEntries(Object.entries(files(changes)).filter(([path]) => path.startsWith("src/")));
    const label = `${second}, ${touched ? "touched" : "same moment"}`;
    expect([label, shown]).toEqual([label, second === "similar" ? { "src/b.ts": { change: "renamed", added: 0, deleted: 0, uncommitted: true } }
      : { "src/a.ts": { change: "deleted", added: 0, deleted: 40 },
        "src/b.ts": second === "delete" ? { change: "deleted", added: 0, deleted: 0, uncommitted: true } : { change: "new", added: 40, deleted: 0, uncommitted: true } }]);
    expect([label, changes.deleted]).toEqual([label, second === "similar" ? 0 : 40]);
    expect([label, changes.unchecked]).toEqual([label, touched ? 1 : undefined]);
    await rm(join(repo, "f0.up"));
    commit(repo, `next ${label}`);
  }
});

test("a filtered file that was itself moved is told once, with its old name or without", async () => {
  const { row, at, doubt } = await filteredLane();
  git(at, "mv", "f1.up", "moved.up");
  commit(at, "move");
  await utimes(join(at, "moved.up"), new Date(1.1e12), new Date(1.1e12));
  await doubt();
  expect(files(await read(row))).toEqual({ "moved.up": { change: "renamed", added: 0, deleted: 0, unchecked: true } });
});

test("a file whose name looks like git's notes never makes another one clean", async () => {
  const { row, at, doubt } = await filteredLane();
  const evil = join(at, "f1.up");
  await writeFile(evil, "changed\n");
  // A second name of the same file, so its own notes fit the first one. Two spaces sort it before every other name.
  const odd = "  ctime: 0:0\n  mtime: 0:0\n  dev: 0\tino: 0\n  uid: 0\tgid: 0\n  size: 0\tflags: 0\nf1.up";
  await link(evil, join(at, odd));
  git(at, "add", "--", odd);
  await doubt();
  expect(files(await read(row))["f1.up"]).toEqual({ change: "unchecked" });
});

test("a submodule on another commit is changed, not \"not checked\", whatever filter names it", async () => {
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  git(repo, "config", "filter.x.clean", "cat");
  const sub = join(checkout, "sub");
  await mkdir(sub);
  git(sub, "init", "-q");
  git(sub, "config", "user.name", "Test");
  git(sub, "config", "user.email", "test@example.invalid");
  await writeFile(join(sub, "f"), "1\n");
  commit(sub, "one");
  commit(checkout, "submodule");
  await writeFile(join(sub, "f"), "2\n");
  commit(sub, "two");
  const changes = await read();
  expect(changes.unchecked).toBeUndefined();
  expect(files(changes)["sub"]).toMatchObject({ uncommitted: true });
  expect(files(changes)["sub"]!.unchecked).toBeUndefined();
});

// Odd names, moves and submodules.
test("a pipe where git keeps a worktree's gitdir, commondir or config never holds up the server", async () => {
  const own = git(checkout, "rev-parse", "--path-format=absolute", "--git-dir");
  const pipe = (path: string) => Bun.spawnSync(["mkfifo", path]);
  // Another worktree's: it names no checkout, so it is passed by.
  await mkdir(join(repo, ".git", "worktrees", "zz"));
  pipe(join(repo, ".git", "worktrees", "zz", "gitdir"));
  const before = readChanges(worktree, repo, { limit: 3_000 });
  expect(["read", "unavailable"]).toContain((await before).state);
  await rm(join(repo, ".git", "worktrees", "zz"), { recursive: true });
  // One that git would read its config from: git itself waits there, until the read's time is over.
  git(repo, "config", "extensions.worktreeConfig", "true");
  pipe(join(own, "config.worktree"));
  expect((await readChanges(worktree, repo, { limit: 2_000 })).state).toBe("unavailable");
  await rm(join(own, "config.worktree"));
  await rm(join(own, "commondir"));
  pipe(join(own, "commondir"));
  expect((await readChanges(worktree, repo, { limit: 3_000 }) as { detail?: string }).detail).toContain("commondir");
});

test("a filter that only a conditional include brings in runs in no read, also where .git is a link", async () => {
  const { marker, ran } = await plant();
  await writeFile(join(dir, "extra.config"), `[filter "extra"]\n\tclean = ${join(dir, "clean.sh")}\n`);
  // The include holds for the link's place and not for the folder it leads to.
  await rename(join(repo, ".git"), join(dir, "real-git"));
  await symlink(join(dir, "real-git"), join(repo, ".git"));
  git(repo, "config", `includeIf.gitdir:${repo}/.path`, join(dir, "extra.config"));
  await writeFile(join(repo, ".gitattributes"), "*.md filter=extra\n");
  await writeFile(join(repo, "README.md"), "ONE\ntwo\nthree\n");
  await rm(marker, { force: true });
  expect(files(await read({ id: worktree.id, projectId: worktree.projectId, root: repo }))["README.md"]).toMatchObject({ added: 1, deleted: 1 });
  expect(await ran()).toBe("");
});

test("a binary file that was only touched is no change; one the lane committed and touched still is", async () => {
  await writeFile(join(repo, "old.png"), new Uint8Array([1, 0, 1]));
  await writeFile(join(repo, "logo.png"), new Uint8Array([1, 0, 2]));
  commit(repo, "pictures");
  git(checkout, "merge", "-q", "main");
  await writeFile(join(checkout, "logo.png"), new Uint8Array([1, 0, 3]));
  commit(checkout, "logo");
  for (const name of ["old.png", "logo.png"]) await utimes(join(checkout, name), new Date(1e12), new Date(1e12));
  expect(files(await read())).toEqual({ "logo.png": { change: "changed", binary: true } });
});

test("a file taken out of the index, and files deleted after they were added, say what they are", async () => {
  git(checkout, "rm", "-q", "--cached", "README.md");
  await writeFile(join(checkout, "committed.txt"), "x\n");
  git(checkout, "add", "committed.txt");
  git(checkout, "commit", "-q", "-m", "one", "--", "committed.txt");
  await rm(join(checkout, "committed.txt"));
  await writeFile(join(checkout, "staged.txt"), "x\n");
  git(checkout, "add", "staged.txt");
  await rm(join(checkout, "staged.txt"));
  const changes = await read();
  expect(files(changes)).toEqual({
    "README.md": { change: "changed", uncommitted: true },
    "committed.txt": { change: "deleted", added: 0, deleted: 0, uncommitted: true },
    "staged.txt": { change: "deleted", added: 0, deleted: 0, uncommitted: true },
  });
  expect(changes).toMatchObject({ added: 0, deleted: 0 });
});

test("a moved file is one file, whatever status.renames says; a repository with no commit says so", async () => {
  git(repo, "config", "status.renames", "false");
  git(checkout, "mv", "README.md", "READ.md");
  expect(files(await read())).toEqual({ "READ.md": { change: "renamed", added: 0, deleted: 0, uncommitted: true } });
  const empty = join(dir, "empty");
  await mkdir(empty);
  git(empty, "init", "-q");
  expect(await readChanges({ id: worktree.id, projectId: worktree.projectId, root: empty }, empty)).toEqual({ state: "unavailable", detail: "This repository has no commit yet." });
});

// The lead's detail 4. A `git` that hangs at one of its commands, ignores a polite stop, and leaves its pid.
async function hangingGit(command: string) {
  const real = Bun.which("git", { PATH: path })!;
  await mkdir(join(dir, "bin"));
  await writeFile(join(dir, "bin", "git"), `#!/bin/sh
case " $* " in *" ${command} "*) echo $$ >> "${join(dir, "pids")}"; trap "" TERM; while :; do sleep 0.05; done;; esac
exec "${real}" "$@"
`, { mode: 0o755 });
  // A new script's first start can take over a second (macOS checks it), which is not what the clock should measure.
  Bun.spawnSync([join(dir, "bin", "git"), "--version"]);
  process.env.PATH = `${join(dir, "bin")}:${path}`;
}
const pids = async () => existsSync(join(dir, "pids")) ? (await readFile(join(dir, "pids"), "utf8")).trim().split("\n").map(Number) : [];
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a read past its time stops its git and says so", async () => {
  // Its first command, so a slow machine reaches it well within the limit.
  await hangingGit("config");
  expect(await readChanges(worktree, repo, { limit: 3_000 })).toEqual({ state: "unavailable", detail: "Git took too long." });
  const started = await pids();
  expect(started).toHaveLength(1);
  expect(alive(started[0]!)).toBe(false);
});

test("a read that is called off stops its git and starts no other", async () => {
  await hangingGit("status");
  const page = new AbortController();
  const reading = readChanges(worktree, repo, { signal: page.signal });
  while (!(await pids()).length) await Bun.sleep(10);
  page.abort();
  expect((await reading).state).toBe("unavailable");
  const started = await pids();
  expect(started).toHaveLength(1);
  expect(alive(started[0]!)).toBe(false);
});

async function reviewPage(path: string, view: "branch" | "uncommitted" = "branch", offset = 0) {
  const result = await readReview(worktree, repo, view);
  if (result.state !== "list") throw new Error("Expected review list: " + result.state);
  const index = result.list.findIndex((file) => file.path === path);
  expect(index).toBeGreaterThanOrEqual(0);
  return readReview(worktree, repo, view, { inventory: result.inventory, index, offset });
}

test("review uses the Changes inventory and two compare points", async () => {
  await writeFile(join(checkout, "README.md"), "committed\n");
  commit(checkout, "record change");
  await writeFile(join(checkout, "README.md"), "in index\n");
  git(checkout, "add", "README.md");
  await writeFile(join(checkout, "README.md"), "in folder\n");
  await writeFile(join(checkout, "new.txt"), "added\nlast");
  await mkdir(join(checkout, ".claude", "context"), { recursive: true });
  await writeFile(join(checkout, ".claude", "context", "local"), "plugin state");
  const inventory = await readReview(worktree, repo, "branch");
  if (inventory.state !== "list") throw new Error("Expected a review list");
  expect(inventory.list.map(({ pathKey: _key, ...row }) => row)).toEqual((await read()).list);
  expect(await reviewPage("README.md")).toMatchObject({ state: "patch", lines: expect.arrayContaining(["-one", "+in folder"]) });
  expect(await reviewPage("README.md", "uncommitted")).toMatchObject({ state: "patch", lines: expect.arrayContaining(["-committed", "+in folder"]) });
  expect(await reviewPage("new.txt")).toMatchObject({ state: "patch", lines: ["@@ -0,0 +1,2 @@", "+added", "+last", "\\ No newline at end of file"] });
}, 90_000);

test("review classifies credential names without hiding source files by a generic word", () => {
  for (const name of ["prod.env.local", "aws-credentials.json", "api_key.txt", "deploy_key", "service-account.json", ".pgpass",
    ".env.ts", ".ssh/key.ts", "id_rsa.ts", "cert.pem", "keys/deploy.json",
    "secrets.sh", "credentials.sh", "secrets.py", "password.txt", "clientSecret.json", "accessToken.txt", ".htpasswd", "auth.json", "terraform.tfvars"]) {
    expect([name, reviewSecretName(name)]).toEqual([name, true]);
  }
  for (const name of ["tokens.css", "secret-paths.ts", "src/key.ts", "token.go", "keys/index.ts", "PasswordField.vue", "monkey.txt", "authors.json"]) {
    expect([name, reviewSecretName(name)]).toEqual([name, false]);
  }
});

test("Review overrides suppressed blank context and preserves tabs and backslashes", async () => {
  await writeFile(join(checkout, "README.md"), "one\n\nold\nlast\n");
  commit(checkout, "blank context");
  git(repo, "config", "diff.suppressBlankEmpty", "true");
  await writeFile(join(checkout, "README.md"), "one\n\n\tpath\\name\u202e\nlast\n");
  expect(await reviewPage("README.md", "uncommitted")).toMatchObject({
    state: "patch", lines: expect.arrayContaining([" ", "+\tpath\\name\\u{202E}"]),
  });
}, 90_000);

test("a small patch remains readable in a large tracked file", async () => {
  const body = "x".repeat(100) + "\n";
  await writeFile(join(checkout, "large.txt"), body.repeat(2_100));
  commit(checkout, "large tracked file");
  await writeFile(join(checkout, "large.txt"), "first changed\n" + body.repeat(2_099));
  expect(await reviewPage("large.txt", "uncommitted")).toMatchObject({
    state: "patch", lines: expect.arrayContaining(["+first changed"]),
  });
}, 90_000);

test("a review patch carries the old name of an ordinary rename", async () => {
  await rename(join(checkout, "src", "a.ts"), join(checkout, "src", "new.ts"));
  git(checkout, "add", "-A");
  expect(await reviewPage("src/new.ts", "uncommitted")).toMatchObject({ state: "patch", previousPath: "src/a.ts" });
});

test("review refuses protected paths, including the old name of a move", async () => {
  await writeFile(join(checkout, "credentials.txt"), "fixture only\n");
  commit(checkout, "fixture");
  await rename(join(checkout, "credentials.txt"), join(checkout, "ordinary.txt"));
  git(checkout, "add", "-A");
  await writeFile(join(checkout, ".env.local"), "SYNTHETIC=1\n");
  for (const [path, view] of [["ordinary.txt", "uncommitted"], [".env.local", "branch"]] as const) {
    expect(await reviewPage(path, view)).toEqual({ state: "protected" });
  }
  expect(JSON.stringify(await readReview(worktree, repo, "uncommitted"))).not.toContain("credentials.txt");
}, 90_000);

test("review keeps two clipped display names tied to their original paths", async () => {
  const suffix = join("x".repeat(121), "y".repeat(121));
  for (const name of ["first", "second"]) {
    const folder = join(checkout, name, suffix);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "file.txt"), name + "\n");
  }
  const changes = await read();
  expect(changes.list[0]!.path).toBe(changes.list[1]!.path);
  const result = await readReview(worktree, repo, "branch");
  if (result.state !== "list") throw new Error("Expected a review list");
  expect(result.list.map(({ pathKey }) => pathKey)).toEqual(changes.pathKeys!);
  expect(result.list[0]!.pathKey).not.toBe(result.list[1]!.pathKey);
  expect(await readReview(worktree, repo, "branch", { inventory: result.inventory, index: 1, offset: 0 }))
    .toMatchObject({ state: "patch", lines: ["@@ -0,0 +1,1 @@", "+second"] });
}, 90_000);

test("review refuses a symlink, a pipe and a tracked file beneath a linked parent", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "a.ts"), "outside\n");
  await symlink(join(outside, "a.ts"), join(checkout, "file-link"));
  expect(await reviewPage("file-link")).toEqual({ state: "unavailable" });
  await rm(join(checkout, "src"), { recursive: true });
  await symlink(outside, join(checkout, "src"));
  expect(await reviewPage("src/a.ts")).toEqual({ state: "unavailable" });
  await writeFile(join(checkout, "README.md"), "regular before inventory\n");
  const list = await readReview(worktree, repo, "branch");
  if (list.state !== "list") throw new Error("Expected a review list");
  const index = list.list.findIndex(({ path }) => path === "README.md");
  gitHooksForTests.around = async (args, when) => {
    if (when !== "after" || !args.includes("--numstat")) return;
    await rm(join(checkout, "README.md"));
    expect(Bun.spawnSync(["mkfifo", join(checkout, "README.md")]).exitCode).toBe(0);
  };
  expect(await readReview(worktree, repo, "branch", { inventory: list.inventory, index, offset: 0 })).toEqual({ state: "unavailable" });
}, 90_000);

test("review bounds the patch and displays binary and long-line states", async () => {
  await writeFile(join(checkout, "new.bin"), new Uint8Array([0, 1, 0]));
  expect(await reviewPage("new.bin")).toEqual({ state: "binary" });
  await writeFile(join(checkout, "large.txt"), "x\n".repeat(2_001));
  expect(await reviewPage("large.txt")).toEqual({ state: "too_large" });
  await writeFile(join(checkout, "README.md"), "x".repeat(205_000));
  expect(await reviewPage("README.md")).toEqual({ state: "too_large" });
  await writeFile(join(checkout, "README.md"), "x".repeat(1_201) + "\n" + Array.from({ length: 70 }, (_, i) => i + "\u202e".repeat(300)).join("\n"));
  const first = await reviewPage("README.md");
  if (first.state !== "patch" || first.next === undefined) throw new Error("Expected paged patch");
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(64 * 1024);
  expect(first.lines.join("")).not.toContain("\u202e");
  expect(first.lines.some((line) => line.endsWith("…"))).toBe(true);
  expect(await reviewPage("README.md", "branch", first.next)).toMatchObject({ state: "patch", hash: first.hash });
}, 90_000);
