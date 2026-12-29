import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { safeParse } from "valibot";
import { CommandSchema, type Command } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { commitLane, createWorktree, gitHooksForTests, linkInRepoForTests, rollbackWorktree, worktreeIdFor, worktreeSlug } from "../src/worktrees.ts";
import { FakeClaude } from "./fake-claude.ts";

// Every repository here is a temp repo this test creates; nothing touches a real checkout or ~/.lanehouse.
let dir: string;
let repo: string;
let worktreesRoot: string;
let store: StateStore;
let service: CommandService;
let fake: FakeClaude;
const allowed = { canControl: () => true };

// Each git spawn costs about 18 ms on an idle Mac and about 65 ms under `taskpolicy -c background`,
// and a test makes about 13 of them, mostly inside the product. Making the base repository once and
// copying it saves the three setup spawns (init alone took about 360 ms under background) in every test.
let template: string;

// The shared Mac can take more than 15 seconds on tests that run several sequential Git commands.
setDefaultTimeout(30_000);

beforeAll(async () => {
  template = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-worktrees-template-")));
  const app = join(template, "app");
  dir = template; // git() uses dir as HOME; beforeEach sets each test's own.
  await mkdir(join(app, "pkg"), { recursive: true });
  await writeFile(join(app, "README.md"), "hello\n");
  await writeFile(join(app, "pkg", "index.ts"), "export {};\n");
  git(app, "init", "-q", "-b", "main");
  git(app, "add", ".");
  git(app, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "init");
});

afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-worktrees-")));
  repo = join(dir, "app");
  worktreesRoot = join(dir, "state", "worktrees");
  await cp(join(template, "app"), repo, { recursive: true });
  await mkdir(join(dir, "state"), { mode: 0o700 });
  store = new StateStore(join(dir, "state"));
  fake = new FakeClaude();
  service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, worktreesRoot });
});

afterEach(async () => {
  delete gitHooksForTests.hooksPath;
  delete gitHooksForTests.around;
  await service.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { PATH: process.env.PATH ?? "", HOME: dir } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

// A post-checkout hook as the test seam that makes git fail or wait at a chosen step. Lanehouse's own git runs no
// hook, so the test points it back at the repository's hooks folder.
async function hook(script: string) {
  await writeFile(join(repo, ".git", "hooks", "post-checkout"), script, { mode: 0o755 });
  gitHooksForTests.hooksPath = join(repo, ".git", "hooks");
}

function open(args: Partial<Extract<Command, { op: "session.open" }>["args"]> = {}, commandId = Bun.randomUUIDv7()): Command {
  return {
    type: "command", op: "session.open", requestId: "open", commandId,
    args: { projectRoot: repo, profile: "conversation", workspace: { kind: "new_worktree" }, ...args },
  };
}

function listed() {
  return git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice(9));
}

function branches() {
  return git(repo, "branch", "--list", "lanehouse/*", "--format=%(refname:short)").split("\n").filter(Boolean);
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("a new worktree chat runs in a fresh checkout of the project's HEAD", async () => {
  const head = git(repo, "rev-parse", "HEAD");
  const receipt = await service.run(open({ title: "Fix login!" }), allowed);
  expect(receipt.status).toBe("applied");
  const { sessionId, agentId, worktreeId } = receipt.result!;
  const worktree = store.get("worktree", worktreeId!)!;
  expect(worktree).toMatchObject({ origin: "lanehouse", state: "ready", baseRef: "main", baseCommit: head });
  expect(worktree.branch).toMatch(/^lanehouse\/fix-login-[0-9a-f]{6}$/);
  expect(worktree.root).toBe(worktree.checkout!);
  expect(worktree.root).toStartWith(join(worktreesRoot, "app", "fix-login-"));
  expect(worktree.root).toEndWith(`/${worktree.branch!.slice("lanehouse/".length)}`);
  expect(listed()).toContain(worktree.root);
  expect(await readFile(join(worktree.root, "README.md"), "utf8")).toBe("hello\n");
  expect(store.get("session", sessionId!)!.worktreeId).toBe(worktreeId!);
  expect(store.get("agent", agentId!)!.worktreeId).toBe(worktreeId!);
  expect(store.get("project", worktree.projectId)!.root).toBe(repo);
  // The project folder itself is left on its branch.
  expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
});

test("retrying the same command returns the same chat and makes no second worktree", async () => {
  const command = open({ title: "retry" });
  const [first, again] = await Promise.all([service.run(command, allowed), service.run(command, allowed)]);
  const third = await service.run(command, allowed);
  expect(first.status).toBe("applied");
  expect(again).toEqual(first);
  expect(third).toEqual(first);
  expect(branches()).toHaveLength(1);
  expect(listed()).toHaveLength(2);
});

test("a conflicting command with the same ID never removes the worktree the first one opened", async () => {
  const commandId = Bun.randomUUIDv7();
  const [first, conflict] = await Promise.all([
    service.run(open({ title: "first" }, commandId), allowed),
    service.run(open({ title: "changed" }, commandId), allowed),
  ]);
  expect(first.status).toBe("applied");
  expect(conflict).toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  const worktree = store.get("worktree", first.result!.worktreeId!)!;
  expect(listed()).toContain(worktree.root);
  expect(branches()).toEqual([worktree.branch!]);
});

test("a chat with no name gets the chat slug", async () => {
  const receipt = await service.run(open(), allowed);
  expect(store.get("worktree", receipt.result!.worktreeId!)!.branch).toMatch(/^lanehouse\/chat-[0-9a-f]{6}$/);
  expect(worktreeSlug("  Ünïcode / sláshes -- and a very long name indeed ")).toBe("unicode-slashes-and-a-ve");
  expect(worktreeSlug("!!!")).toBe("chat");
});

test("a folder that is not a git repository rejects New worktree and leaves Local working", async () => {
  const plain = join(dir, "plain");
  await mkdir(plain);
  expect(await service.run(open({ projectRoot: plain }), allowed)).toEqual({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
  expect(existsSync(worktreesRoot)).toBe(false);
  const local = await service.run(open({ projectRoot: plain, workspace: { kind: "local" } }), allowed);
  expect(local.status).toBe("applied");
  expect(local.result!.worktreeId).toBeUndefined();
  const session = store.get("session", local.result!.sessionId!)!;
  expect(store.get("worktree", session.worktreeId)).toEqual({ id: session.worktreeId, projectId: session.projectId, root: plain });
});

test("a chat with no workspace argument is unchanged", async () => {
  const receipt = await service.run(open({ workspace: undefined }), allowed);
  const session = store.get("session", receipt.result!.sessionId!)!;
  expect(store.get("worktree", session.worktreeId)!.root).toBe(repo);
  expect(branches()).toEqual([]);
});

test("a tracked subfolder project runs in the same subfolder of the new worktree", async () => {
  const receipt = await service.run(open({ projectRoot: join(repo, "pkg"), title: "pkg" }), allowed);
  expect(receipt.status).toBe("applied");
  const worktree = store.get("worktree", receipt.result!.worktreeId!)!;
  expect(worktree.root).toBe(join(worktree.checkout!, "pkg"));
  expect(existsSync(join(worktree.root, "index.ts"))).toBe(true);
  expect(listed()).toContain(worktree.checkout!);
});

test("an untracked subfolder is refused before anything is created", async () => {
  await mkdir(join(repo, "scratch"));
  const receipt = await service.run(open({ projectRoot: join(repo, "scratch") }), allowed);
  expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(receipt.detail).toContain("not tracked");
  expect(branches()).toEqual([]);
});

test("a new worktree's folder is named after its branch: the same slug and suffix", async () => {
  const receipt = await service.run(open({ title: "Fix login" }), allowed);
  const worktree = store.get("worktree", receipt.result!.worktreeId!)!;
  expect(worktree.branch).toMatch(/^lanehouse\/fix-login-[0-9a-f]{6}$/);
  expect(basename(worktree.checkout!)).toBe(worktree.branch!.slice("lanehouse/".length));
});

test("a colliding folder gives the folder and the branch the same -2 suffix, and is left alone", async () => {
  const commandId = Bun.randomUUIDv7();
  const suffix = `clash-${sha("branch\0" + commandId).slice(0, 6)}`;
  const taken = join(worktreesRoot, "app", suffix);
  await mkdir(taken, { recursive: true });
  await writeFile(join(taken, "keep.txt"), "mine");
  const receipt = await service.run(open({ title: "clash" }, commandId), allowed);
  expect(receipt.status).toBe("applied");
  const worktree = store.get("worktree", receipt.result!.worktreeId!)!;
  expect(worktree.root).toBe(taken + "-2");
  expect(worktree.branch).toBe(`lanehouse/${suffix}-2`);
  expect(await readFile(join(taken, "keep.txt"), "utf8")).toBe("mine");
});

test("a colliding branch gives the branch and the folder the same -2 suffix", async () => {
  const commandId = Bun.randomUUIDv7();
  const suffix = `clash-${sha("branch\0" + commandId).slice(0, 6)}`;
  git(repo, "branch", `lanehouse/${suffix}`);
  const receipt = await service.run(open({ title: "clash" }, commandId), allowed);
  expect(receipt.status).toBe("applied");
  const worktree = store.get("worktree", receipt.result!.worktreeId!)!;
  expect(worktree.branch).toBe(`lanehouse/${suffix}-2`);
  expect(worktree.checkout).toBe(join(await realpath(worktreesRoot), "app", `${suffix}-2`));
});

test("a failed git worktree add removes only the branch and folder this command made", async () => {
  // A failing post-checkout hook makes git report failure after the folder and branch exist.
  await hook("#!/bin/sh\nexit 1\n");
  const command = open({ title: "hooked" });
  const receipt = await service.run(command, allowed);
  expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(branches()).toEqual([]);
  expect(listed()).toEqual([repo]);
  expect(store.creatingWorktrees()).toEqual([]);
  expect(await service.run(command, allowed)).toEqual(receipt);
});

for (const [scenario, edit] of [["only ignored output", ""], ["ignored output and a tracked edit", "echo mine >> README.md\n"]]) {
  test(`rollback keeps a failed hook's folder visible with ${scenario}`, async () => {
    await writeFile(join(repo, ".git", "info", "exclude"), "hook-output.log\n");
    await hook(`#!/bin/sh\necho generated > hook-output.log\n${edit}exit 1\n`);
    const commandId = Bun.randomUUIDv7();
    const checkout = join(worktreesRoot, "app", `hook-output-${sha("branch\0" + commandId).slice(0, 6)}`);
    const receipt = await service.run(open({ title: "hook output" }, commandId), allowed);
    expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
    const output = join(checkout, "hook-output.log");
    expect(existsSync(output)).toBe(true);
    expect(await readFile(output, "utf8")).toBe("generated\n");
    expect(store.ownedWorktrees()).toContainEqual(expect.objectContaining({ id: worktreeIdFor(commandId), checkout, state: "ready" }));
  });
}

test("a restart while creating adopts a finished worktree and the retry opens the chat on it", async () => {
  const commandId = Bun.randomUUIDv7();
  // Simulate a crash after git finished but before the chat's receipt was written.
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "crash" });
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  await service.close();
  service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: fake, worktreesRoot });
  await service.recover();
  expect(store.get("worktree", worktree.id)!.state).toBe("ready");
  const receipt = await service.run(open({ title: "crash" }, commandId), allowed);
  expect(receipt.status).toBe("applied");
  expect(receipt.result!.worktreeId).toBe(worktree.id);
  expect(branches()).toHaveLength(1);
});

test("startup retries a creating row after Git's worktree list was unavailable", async () => {
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId: Bun.randomUUIDv7() });
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" worktree list "*) exit 1;; esac\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  await withEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }, () => service.recover());
  expect(store.get("worktree", worktree.id)?.state).toBe("creating");
  await service.recover();
  expect(store.get("worktree", worktree.id)?.state).toBe("ready");
});

test("a restart while creating rolls back a branch whose worktree never appeared", async () => {
  const commandId = Bun.randomUUIDv7();
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "half" });
  git(repo, "worktree", "remove", worktree.checkout!);
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  await service.recover();
  expect(store.get("worktree", worktree.id)).toBeUndefined();
  expect(branches()).toEqual([]);
});

test("startup keeps a leftover folder even when Git no longer lists it as a worktree", async () => {
  const commandId = Bun.randomUUIDv7();
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "leftover" });
  git(repo, "worktree", "remove", worktree.checkout!);
  await mkdir(worktree.checkout!);
  const output = join(worktree.checkout!, "hook-output.log");
  await writeFile(output, "generated\n");
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  await service.recover();
  expect(await readFile(output, "utf8")).toBe("generated\n");
  expect(store.get("worktree", worktree.id)?.state).toBe("creating");
  expect(branches()).toEqual([worktree.branch!]);
});

test("rollback keeps a branch that moved past its base commit", async () => {
  const commandId = Bun.randomUUIDv7();
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "moved" });
  await writeFile(join(worktree.checkout!, "work.txt"), "work");
  git(worktree.checkout!, "add", ".");
  git(worktree.checkout!, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "work");
  git(repo, "worktree", "remove", worktree.checkout!);
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  await service.recover();
  expect(branches()).toEqual([worktree.branch!]);
});

test("maintenance keeps worktree rows Lanehouse created after their chats are gone", async () => {
  const made = await service.run(open({ title: "kept" }), allowed);
  const local = await service.run(open({ workspace: undefined }), allowed);
  for (const receipt of [made, local]) {
    store.write(() => {
      const session = store.get("session", receipt.result!.sessionId!)!;
      store.put({ entity: "session", value: { ...session, closedAt: "2026-01-01T00:00:00.000Z" } });
    });
  }
  const localTree = store.get("session", local.result!.sessionId!)!.worktreeId;
  store.maintain(Date.parse("2026-12-01T00:00:00.000Z"));
  expect(store.get("worktree", made.result!.worktreeId!)?.origin).toBe("lanehouse");
  expect(store.get("worktree", localTree)).toBeUndefined();
});

test("closing a worktree chat leaves git alone", async () => {
  const receipt = await service.run(open({ title: "close" }), allowed);
  const close: Command = {
    type: "command", op: "session.close", requestId: "close", commandId: Bun.randomUUIDv7(),
    args: { sessionId: receipt.result!.sessionId! },
  };
  expect((await service.run(close, allowed)).status).toBe("applied");
  expect(branches()).toHaveLength(1);
  expect(listed()).toHaveLength(2);
});

test("the wire contract keeps New worktree and an explicit worktree root apart", () => {
  const base = { type: "command", op: "session.open", requestId: "r", commandId: Bun.randomUUIDv7() };
  expect(safeParse(CommandSchema, { ...base, args: { projectRoot: "/a", workspace: { kind: "new_worktree" } } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...base, args: { projectRoot: "/a", worktreeRoot: "/b", workspace: { kind: "new_worktree" } } }).success)
    .toBe(false);
  expect(safeParse(CommandSchema, { ...base, args: { projectRoot: "/a", workspace: { kind: "elsewhere" } } }).success).toBe(false);
});

// Leaks, a forgotten folder, a long base ref, and sharing a run in flight.

function nothingMade(commandId: string) {
  expect(branches()).toEqual([]);
  expect(listed()).toEqual([repo]);
  expect(store.get("worktree", worktreeIdFor(commandId))).toBeUndefined();
}

test("an expired command ID is refused before any worktree is made", async () => {
  for (const commandId of [Bun.randomUUIDv7("hex", Date.now() + 10 * 60_000), Bun.randomUUIDv7("hex", Date.now() - 2 * 86_400_000)]) {
    expect(await service.run(open({ title: "late" }, commandId), allowed)).toEqual({ status: "rejected", code: "COMMAND_ID_EXPIRED" });
    nothingMade(commandId);
  }
});

test("a full receipt table is refused before any worktree is made", async () => {
  const admit = store.admitReceipt.bind(store);
  store.admitReceipt = (now) => ({ ...admit(now), full: true });
  const commandId = Bun.randomUUIDv7();
  expect(await service.run(open({ title: "full" }, commandId), allowed)).toEqual({ status: "rejected", code: "CAPACITY" });
  nothingMade(commandId);
});

test("the table filling up while git runs rolls back the worktree this command made", async () => {
  const admit = store.admitReceipt.bind(store);
  store.admitReceipt = (now) => ({ ...admit(now), full: branches().length > 0 });
  const commandId = Bun.randomUUIDv7();
  expect(await service.run(open({ title: "filled" }, commandId), allowed)).toEqual({ status: "rejected", code: "CAPACITY" });
  nothingMade(commandId);
});

test("closing the service while git runs rolls back the worktree", async () => {
  await hook("#!/bin/sh\nsleep 1\n");
  const commandId = Bun.randomUUIDv7();
  const pending = service.run(open({ title: "closing" }, commandId), allowed);
  for (let i = 0; i < 200 && !branches().length; i++) await Bun.sleep(10);
  expect(branches()).toHaveLength(1);
  await service.close();
  expect(await pending).toEqual({ status: "rejected", code: "UNAVAILABLE" });
  nothingMade(commandId);
});

test("a Local command that takes the same ID first leaves no worktree behind", async () => {
  await hook("#!/bin/sh\nsleep 0.3\n");
  const commandId = Bun.randomUUIDv7();
  const made = service.run(open({ title: "slow" }, commandId), allowed);
  const local = await service.run(open({ workspace: undefined }, commandId), allowed);
  expect(local.status).toBe("applied");
  expect(await made).toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  nothingMade(commandId);
});

test("a chat whose reservation is rejected after git ran rolls back its worktree", async () => {
  let calls = 0;
  fake.available = () => ++calls === 1;
  const commandId = Bun.randomUUIDv7();
  expect(await service.run(open({ title: "gone" }, commandId), allowed)).toEqual({ status: "rejected", code: "UNAVAILABLE" });
  expect(calls).toBeGreaterThan(1);
  nothingMade(commandId);
});

test("a rejected reservation reports the path kept by rollback on retry too", async () => {
  await hook("#!/bin/sh\necho generated > hook-output.log\n");
  let calls = 0;
  fake.available = () => ++calls === 1;
  const commandId = Bun.randomUUIDv7();
  const command = open({ title: "kept after refusal" }, commandId);
  const receipt = await service.run(command, allowed);
  const worktree = store.get("worktree", worktreeIdFor(commandId))!;
  expect(receipt).toEqual({ status: "rejected", code: "UNAVAILABLE", detail: `Worktree kept at ${worktree.checkout}.` });
  expect(await service.run(command, allowed)).toEqual(receipt);
  expect(await readFile(join(worktree.checkout!, "hook-output.log"), "utf8")).toBe("generated\n");
});

test("rollback leaves the worktree alone when a Local chat opens there during a failed start", async () => {
  await hook("#!/bin/sh\nfor i in $(seq 400); do\n  test -f ../../../../release-hook && break\n  sleep 0.05\ndone\nexit 1\n");
  const commandId = Bun.randomUUIDv7();
  const checkout = join(worktreesRoot, "app", `failed-start-${sha("branch\0" + commandId).slice(0, 6)}`);
  const tracked = join(checkout, "pkg", "index.ts");
  const pending = service.run(open({ title: "failed start" }, commandId), allowed);
  try {
    const deadline = Date.now() + 20_000;
    while (!existsSync(tracked) && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(tracked)).toBe(true);
    const local = await service.run(open({ projectRoot: join(checkout, "pkg"), workspace: { kind: "local" } }), allowed);
    expect(local.status).toBe("applied");
  } finally {
    await writeFile(join(dir, "release-hook"), "");
    await pending;
  }
  expect(await pending).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(existsSync(checkout)).toBe(true);
  expect(listed()).toContain(checkout);
  expect(store.get("worktree", worktreeIdFor(commandId))?.state).toBe("ready");
}, 45_000);

test("a creating row that cannot be settled is kept and the command fails", async () => {
  const commandId = Bun.randomUUIDv7();
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "stuck" });
  // The folder now sits on another branch, so rollback refuses to touch it.
  git(worktree.checkout!, "switch", "-q", "-c", "someone-else");
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, state: "creating" } }));
  const receipt = await service.run(open({ title: "stuck" }, commandId), allowed);
  expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(receipt.detail).toContain("earlier attempt");
  expect(store.get("worktree", worktree.id)).toEqual({ ...worktree, state: "creating" });
  expect(existsSync(worktree.checkout!)).toBe(true);
  expect(listed()).toEqual([repo, worktree.checkout!]);
  expect(branches()).toEqual([worktree.branch!]);
});

test("a base branch name too long to store gives a clear error and makes nothing", async () => {
  git(repo, "switch", "-q", "-c", `feature/${"x".repeat(130)}`);
  const commandId = Bun.randomUUIDv7();
  const receipt = await service.run(open({ title: "long" }, commandId), allowed);
  expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(receipt.detail).toContain("too long");
  nothingMade(commandId);
});

test("a second command with the same ID and other args is refused at once and never shares the worktree", async () => {
  await hook("#!/bin/sh\nsleep 0.3\n");
  const commandId = Bun.randomUUIDv7();
  let firstDone = false;
  const first = service.run(open({ title: "first" }, commandId), allowed).finally(() => { firstDone = true; });
  expect(await service.run(open({ title: "other" }, commandId), allowed)).toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  expect(firstDone).toBe(false);
  const receipt = await first;
  expect(receipt.status).toBe("applied");
  expect(branches()).toEqual([store.get("worktree", receipt.result!.worktreeId!)!.branch!]);
});

test("a branch that already exists makes the new one take a -2 suffix", async () => {
  const commandId = Bun.randomUUIDv7();
  const taken = `lanehouse/clash-${sha("branch\0" + commandId).slice(0, 6)}`;
  git(repo, "branch", taken);
  const receipt = await service.run(open({ title: "clash" }, commandId), allowed);
  expect(receipt.status).toBe("applied");
  expect(store.get("worktree", receipt.result!.worktreeId!)!.branch).toBe(`${taken}-2`);
  expect(branches().sort()).toEqual([taken, `${taken}-2`]);
});

test("rollback refuses a dirty worktree and keeps the folder, branch and row", async () => {
  const commandId = Bun.randomUUIDv7();
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "dirty" });
  await writeFile(join(worktree.checkout!, "notes.txt"), "unsaved work");
  expect(await rollbackWorktree(store, worktree, repo)).toBe(false);
  expect(await readFile(join(worktree.checkout!, "notes.txt"), "utf8")).toBe("unsaved work");
  expect(branches()).toEqual([worktree.branch!]);
  expect(store.get("worktree", worktree.id)).toEqual(worktree);
});

test("rollback marks a registered checkout ready when Git refuses to remove it", async () => {
  const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId: Bun.randomUUIDv7() });
  const creating = { ...worktree, state: "creating" as const };
  store.write(() => store.put({ entity: "worktree", value: creating }));
  git(repo, "worktree", "lock", worktree.checkout!);
  expect(await rollbackWorktree(store, creating, repo)).toBe(false);
  expect(store.get("worktree", worktree.id)?.state).toBe("ready");
  expect(listed()).toContain(worktree.checkout!);
});

test("a row left without a receipt is not reused for another project or chat name", async () => {
  const left = [];
  for (const args of [{ title: "renamed" }, { title: "orphan", projectRoot: join(repo, "pkg") }]) {
    const commandId = Bun.randomUUIDv7();
    const { worktree } = await createWorktree(store, { projectRoot: repo, worktreesRoot, commandId, name: "orphan" });
    const receipt = await service.run(open(args, commandId), allowed);
    expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
    expect(receipt.detail).toContain("different chat");
    expect(store.get("worktree", worktree.id)).toEqual(worktree);
    left.push(worktree.branch!);
  }
  expect(branches().sort()).toEqual(left.sort());
});

// Remove worktree…, the git probe, Worktree missing and shutdown.

// A removal names the chat it is made from, as Peek and Close do: by default the row's one open chat, if it has one.
// `null` names no chat, as a closed lane's Remove does.
function remove(worktreeId: string, force?: true, commandId = Bun.randomUUIDv7(), sessionId?: string | null): Command {
  const named = sessionId === null ? undefined : sessionId ?? ownChat(worktreeId);
  return { type: "command", op: "worktree.remove", requestId: "remove", commandId,
    args: { worktreeId, ...(force && { force }), ...(named && { sessionId: named }) } };
}

function ownChat(worktreeId: string) {
  const open = store.worktreeSessions(worktreeId).filter((session) => !session.closedAt);
  return open.length === 1 ? open[0]!.id : undefined;
}

async function worktreeChat(title = "remove me") {
  const receipt = await service.run(open({ title }), allowed);
  expect(receipt.status).toBe("applied");
  return { receipt, worktree: store.get("worktree", receipt.result!.worktreeId!)! };
}

test("a removal that names no chat is refused while any chat is open in the folder; folder and chat stay", async () => {
  // A closed lane's Remove dialog is open; meanwhile an idle chat opens on the same worktree row.
  const { receipt, worktree } = await worktreeChat("opened while the dialog waits");
  await writeFile(join(worktree.checkout!, "notes.txt"), "unsaved");
  expect(await service.run(remove(worktree.id, true, undefined, null), allowed)).toEqual({ status: "rejected", code: "SESSION_BUSY" });
  expect(await readFile(join(worktree.checkout!, "notes.txt"), "utf8")).toBe("unsaved");
  expect(store.get("worktree", worktree.id)!.state).toBe("ready");
  expect(store.get("session", receipt.result!.sessionId!)!.closedAt).toBeUndefined();
  // Naming the chat is still the way to remove a folder from under one's own idle chat.
  expect((await service.run(remove(worktree.id, true, undefined, receipt.result!.sessionId!), allowed)).status).toBe("applied");
  expect(existsSync(worktree.checkout!)).toBe(false);
});

test("Remove worktree removes a clean folder, keeps the branch and closes the chat", async () => {
  const { receipt, worktree } = await worktreeChat();
  const command = remove(worktree.id);
  const removed = await service.run(command, allowed);
  expect(removed).toEqual({ status: "applied", result: { sessionId: receipt.result!.sessionId!, worktreeId: worktree.id } });
  expect(existsSync(worktree.checkout!)).toBe(false);
  expect(listed()).toEqual([repo]);
  expect(branches()).toEqual([worktree.branch!]);
  expect(store.get("worktree", worktree.id)).toEqual({ ...worktree, state: "removed" });
  expect(store.get("session", receipt.result!.sessionId!)!.closedAt).toBeString();
  // A retry with the same ID reads the receipt; the same ID with other args is a conflict.
  expect(await service.run(command, allowed)).toEqual(removed);
  expect(await service.run(remove(worktree.id, true, command.commandId), allowed))
    .toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  // A removed row is not offered again.
  expect(await service.run(remove(worktree.id), allowed)).toEqual({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
});

test("explicit removal of a worktree with only ignored output needs no second confirmation", async () => {
  await writeFile(join(repo, ".git", "info", "exclude"), "/generated/\n");
  const { receipt, worktree } = await worktreeChat("ignored output");
  const output = join(worktree.checkout!, "generated");
  await mkdir(output);
  await writeFile(join(output, "hook-output.log"), "generated\n");
  expect(git(worktree.checkout!, "status", "--porcelain", "--ignored")).toBe("!! generated/");
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
  expect(existsSync(worktree.checkout!)).toBe(false);
  expect(store.get("session", receipt.result!.sessionId!)?.closedAt).toBeString();
  expect(branches()).toEqual([worktree.branch!]);
});

test("Remove worktree refuses a dirty folder until the second confirm, and never deletes the branch", async () => {
  const { receipt, worktree } = await worktreeChat("dirty remove");
  await writeFile(join(worktree.checkout!, "notes.txt"), "unsaved");
  await writeFile(join(worktree.checkout!, "README.md"), "changed\n");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "2 changed or untracked files (README.md, notes.txt)" });
  expect(await readFile(join(worktree.checkout!, "notes.txt"), "utf8")).toBe("unsaved");
  expect(store.get("worktree", worktree.id)!.state).toBe("ready");
  expect(store.get("session", receipt.result!.sessionId!)!.closedAt).toBeUndefined();
  expect((await service.run(remove(worktree.id, true), allowed)).status).toBe("applied");
  expect(existsSync(worktree.checkout!)).toBe(false);
  expect(branches()).toEqual([worktree.branch!]);
});

test("Remove worktree keeps a branch with new commits", async () => {
  const { worktree } = await worktreeChat("committed");
  await writeFile(join(worktree.checkout!, "work.txt"), "work");
  git(worktree.checkout!, "add", ".");
  git(worktree.checkout!, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "work");
  const tip = git(worktree.checkout!, "rev-parse", "HEAD");
  expect((await service.run(remove(worktree.id), allowed)).status).toBe("applied");
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(tip);
});

test("Remove worktree is refused while the chat is busy, and for Local or unknown rows", async () => {
  const { worktree } = await worktreeChat("busy");
  const conversations = (service as unknown as { conversations: { busy(id: string): boolean } }).conversations;
  const busy = conversations.busy.bind(conversations);
  conversations.busy = () => true;
  expect(await service.run(remove(worktree.id), allowed)).toEqual({ status: "rejected", code: "SESSION_BUSY" });
  expect(existsSync(worktree.checkout!)).toBe(true);
  conversations.busy = busy;
  const local = await service.run(open({ workspace: undefined }), allowed);
  const localTree = store.get("session", local.result!.sessionId!)!.worktreeId;
  expect(await service.run(remove(localTree), allowed)).toEqual({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
  expect(existsSync(repo)).toBe(true);
  expect(await service.run(remove(crypto.randomUUID()), allowed)).toEqual({ status: "rejected", code: "NOT_FOUND" });
});

test("Remove worktree leaves a folder alone when git lists it on another branch", async () => {
  const { worktree } = await worktreeChat("switched");
  git(worktree.checkout!, "switch", "-q", "-c", "other");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(refused.detail).toContain("another branch");
  expect(existsSync(worktree.checkout!)).toBe(true);
});

test("a folder deleted outside the app shows as missing, and Remove clears only its own git entry", async () => {
  const { receipt, worktree } = await worktreeChat("gone");
  // A second, unrelated stale entry must survive: Lanehouse never runs git worktree prune.
  const other = join(dir, "elsewhere");
  git(repo, "worktree", "add", "-q", "-b", "elsewhere", other);
  await rm(other, { recursive: true, force: true });
  await rm(worktree.checkout!, { recursive: true, force: true });
  service.checkWorktreeFolderOf(receipt.result!.sessionId!);
  expect(store.get("worktree", worktree.id)!.state).toBe("missing");
  expect((await service.run(remove(worktree.id), allowed)).status).toBe("applied");
  expect(store.get("worktree", worktree.id)!.state).toBe("removed");
  expect(listed()).toEqual([repo, other]);
  expect(branches()).toEqual([worktree.branch!]);
});

test("startup marks missing folders and a folder that comes back is ready again", async () => {
  const { worktree } = await worktreeChat("startup");
  await rm(worktree.checkout!, { recursive: true, force: true });
  await service.recover();
  expect(store.get("worktree", worktree.id)!.state).toBe("missing");
  await mkdir(worktree.checkout!, { recursive: true });
  await service.recover();
  expect(store.get("worktree", worktree.id)!.state).toBe("ready");
});

test("maintenance forgets removed rows once their chats are gone", async () => {
  const { receipt, worktree } = await worktreeChat("prune");
  expect((await service.run(remove(worktree.id), allowed)).status).toBe("applied");
  store.write(() => {
    const session = store.get("session", receipt.result!.sessionId!)!;
    store.put({ entity: "session", value: { ...session, closedAt: "2026-01-01T00:00:00.000Z" } });
  });
  store.maintain(Date.parse("2026-12-01T00:00:00.000Z"));
  expect(store.get("worktree", worktree.id)).toBeUndefined();
});

test("the git probe reports the base, a detached HEAD and a folder that is not a repository", async () => {
  const head = git(repo, "rev-parse", "HEAD");
  expect(await service.probeFolder(repo)).toEqual({ state: "repo", root: repo, ref: "main", commit: head.slice(0, 7) });
  git(repo, "switch", "-q", "--detach");
  expect(await service.probeFolder(repo)).toEqual({ state: "repo", root: repo, ref: "HEAD", commit: head.slice(0, 7) });
  const plain = join(dir, "plain");
  await mkdir(plain);
  expect(await service.probeFolder(plain)).toEqual({ state: "not_repo", root: plain });
  expect(await service.probeFolder(join(dir, "nowhere"))).toEqual({ state: "unavailable" });
  expect(await service.probeFolder("relative/path")).toEqual({ state: "unavailable" });
  expect(git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
});

test("the git probe respects the folder allow-list", async () => {
  await service.close();
  service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(),
    { claude: fake, worktreesRoot, workspaceAllowed: () => false });
  expect(await service.probeFolder(repo)).toEqual({ state: "unavailable" });
});

test("the git probe withholds a copy from an empty repository or an untracked subfolder", async () => {
  const empty = join(dir, "empty");
  const untracked = join(repo, "local");
  await mkdir(empty);
  await mkdir(untracked);
  git(empty, "init", "-q");
  expect(await service.probeFolder(empty)).toEqual({ state: "not_repo", reason: "no_commit", root: empty });
  expect(await service.probeFolder(untracked)).toEqual({ state: "not_repo", reason: "untracked", root: untracked });
  expect(await service.probeFolder(join(repo, "pkg"))).toMatchObject({ state: "repo", root: join(repo, "pkg") });
});

test("shutdown waits for a running git worktree add and lets it finish", async () => {
  await hook("#!/bin/sh\nsleep 0.5\n");
  const commandId = Bun.randomUUIDv7();
  const pending = service.run(open({ title: "graceful" }, commandId), allowed);
  for (let i = 0; i < 200 && !branches().length; i++) await Bun.sleep(10);
  await service.close();
  // close() returned only after the run settled: no row is left creating, and nothing is left on disk.
  expect(store.creatingWorktrees()).toEqual([]);
  expect(await pending).toEqual({ status: "rejected", code: "UNAVAILABLE" });
  nothingMade(commandId);
});

test("shutdown aborts git after the grace period and rolls back the half-made worktree", async () => {
  await service.close();
  service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(),
    { claude: fake, worktreesRoot, worktreeGraceMs: 50 });
  await hook("#!/bin/sh\nrm README.md\nexec sleep 30\n");
  const commandId = Bun.randomUUIDv7();
  const pending = service.run(open({ title: "aborted" }, commandId), allowed);
  const checkout = join(worktreesRoot, "app", `aborted-${sha("branch\0" + commandId).slice(0, 6)}`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (!existsSync(join(checkout, "pkg", "index.ts")) || existsSync(join(checkout, "README.md")))) {
    await Bun.sleep(20);
  }
  expect(existsSync(join(checkout, "pkg", "index.ts"))).toBe(true);
  expect(existsSync(join(checkout, "README.md"))).toBe(false);
  const started = Date.now();
  await service.close();
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(store.creatingWorktrees()).toEqual([]);
  expect((await pending).status).toBe("rejected");
  nothingMade(commandId);
});

test("shutdown rollback preserves an ignored file even when it aborts its own checkout", async () => {
  await service.close();
  service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(),
    { claude: fake, worktreesRoot, worktreeGraceMs: 50 });
  await writeFile(join(repo, ".git", "info", "exclude"), "hook-output.log\n");
  await hook("#!/bin/sh\nrm README.md\necho generated > hook-output.log\nexec sleep 30\n");
  const commandId = Bun.randomUUIDv7();
  const checkout = join(worktreesRoot, "app", `aborted-${sha("branch\0" + commandId).slice(0, 6)}`);
  const output = join(checkout, "hook-output.log");
  const pending = service.run(open({ title: "aborted" }, commandId), allowed);
  const deadline = Date.now() + 10_000;
  while (!existsSync(output) && Date.now() < deadline) await Bun.sleep(20);
  expect(existsSync(output)).toBe(true);
  await service.close();
  expect((await pending).status).toBe("rejected");
  expect(existsSync(output)).toBe(true);
  expect(await readFile(output, "utf8")).toBe("generated\n");
  expect(store.get("worktree", worktreeIdFor(commandId))?.state).toBe("ready");
});

test("the wire contract carries worktree.remove and the git probe", () => {
  const base = { type: "command", op: "worktree.remove", requestId: "r", commandId: Bun.randomUUIDv7() };
  const worktreeId = crypto.randomUUID();
  expect(safeParse(CommandSchema, { ...base, args: { worktreeId } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...base, args: { worktreeId, force: true } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...base, args: { worktreeId, force: false } }).success).toBe(false);
  expect(safeParse(CommandSchema, { ...base, args: { worktreeId, sessionId: crypto.randomUUID(), force: true } }).success).toBe(true);
  expect(safeParse(CommandSchema, { ...base, args: { worktreeId, sessionId: "not an id" } }).success).toBe(false);
});

test("nothing new starts in the chat while Remove worktree is deleting its folder", async () => {
  const { receipt, worktree } = await worktreeChat("racing");
  const removing = service.run(remove(worktree.id), allowed);
  const started = await service.run({ type: "command", op: "terminal.open", requestId: "t", commandId: Bun.randomUUIDv7(),
    args: { sessionId: receipt.result!.sessionId!, grid: { cols: 80, rows: 24 } } }, { ...allowed, signedInPage: true });
  expect(started).toEqual({ status: "rejected", code: "SESSION_BUSY" });
  expect((await removing).status).toBe("applied");
  // A second Remove while the first runs is refused too.
  const { worktree: other } = await worktreeChat("twice");
  const [first, second] = await Promise.all([service.run(remove(other.id), allowed), service.run(remove(other.id), allowed)]);
  expect([first.status, second.status].sort()).toEqual(["applied", "rejected"]);
});

// Removal and dirty checks.

async function withEnv<T>(changes: Record<string, string>, run: () => Promise<T>) {
  const saved = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changes);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Hold `git status` until the competing command has answered. */
async function holdStatusGit() {
  const bin = join(dir, "bin");
  await mkdir(bin);
  const gitPath = join(bin, "git");
  await writeFile(gitPath, `#!/bin/sh\n# Lanehouse's own git puts its -c options first.\ncase " $* " in *" status "*)\n  while test -f "$0" && ! test -f "$0.release"; do sleep 0.02; done;;\nesac\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
  return { path: `${bin}:${process.env.PATH ?? ""}`, release: () => writeFile(`${gitPath}.release`, "") };
}

test("the second confirm names where the changes are: a tool's own folder is still a change", async () => {
  const { worktree } = await worktreeChat("named changes");
  await mkdir(join(worktree.checkout!, ".claude", "notes"), { recursive: true });
  for (const name of ["a.md", "b.md", "c.md", "d.md"]) await writeFile(join(worktree.checkout!, ".claude", "notes", name), "kept");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "4 changed or untracked files (.claude/)" });
  // Many places: the first three by name, then a count, inside the detail's length limit.
  for (const name of ["one", "two", "three", "four"]) await writeFile(join(worktree.checkout!, `${name}-${"x".repeat(90)}.txt`), "x");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_DIRTY" });
  const detail = (refused as { detail: string }).detail;
  expect(detail.startsWith("8 changed or untracked files (.claude/, ")).toBe(true);
  expect(detail.endsWith(" and 2 more)")).toBe(true);
  expect(detail.length).toBeLessThanOrEqual(240);
});

test("a path with a literal arrow is named as it is, and a real rename by its new path", async () => {
  const { worktree } = await worktreeChat("arrow path");
  await mkdir(join(worktree.checkout!, "notes -> archive"), { recursive: true });
  await writeFile(join(worktree.checkout!, "notes -> archive", "keep.txt"), "kept");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (notes -> archive/)" });
  await rm(join(worktree.checkout!, "notes -> archive"), { recursive: true });
  await writeFile(join(worktree.checkout!, "old.txt"), "x");
  git(worktree.checkout!, "add", "old.txt");
  git(worktree.checkout!, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "old");
  git(worktree.checkout!, "mv", "old.txt", "new.txt");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (new.txt)" });
});

test("a rename in the worktree column also takes the next field as its source", async () => {
  const { worktree } = await worktreeChat("worktree rename");
  await writeFile(join(worktree.checkout!, "original-notes.txt"), "same words\n".repeat(20));
  git(worktree.checkout!, "add", "original-notes.txt");
  git(worktree.checkout!, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "notes");
  await rename(join(worktree.checkout!, "original-notes.txt"), join(worktree.checkout!, "renamed.txt"));
  git(worktree.checkout!, "add", "-N", "renamed.txt");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (renamed.txt)" });
});

test("a file name with bidi or other format characters shows them as visible escapes", async () => {
  const { worktree } = await worktreeChat("format characters");
  // A right-to-left override and a zero-width space would reorder or hide text in the confirm.
  await writeFile(join(worktree.checkout!, "inv\u202Eoice\u200B.txt"), "x");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (inv\\u{202E}oice\\u{200B}.txt)" });
});

test("a file name with a line or paragraph separator shows it as a visible escape", async () => {
  const { worktree } = await worktreeChat("separator characters");
  // A line or paragraph separator could break the name across lines, or make it look blank, in the confirm.
  await writeFile(join(worktree.checkout!, "notes\u2028draft\u2029.txt"), "x");
  expect(await service.run(remove(worktree.id), allowed))
    .toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (notes\\u{2028}draft\\u{2029}.txt)" });
});

test("two folders that differ only by an invisible character are shown as two names", async () => {
  const { worktree } = await worktreeChat("invisible difference");
  for (const folder of ["review-notes", "review-\u200Bnotes"]) {
    await mkdir(join(worktree.checkout!, folder), { recursive: true });
    await writeFile(join(worktree.checkout!, folder, "a.txt"), "x");
  }
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_DIRTY" });
  const detail = (refused as { detail: string }).detail;
  const names = /\((.*)\)$/u.exec(detail)![1]!.split(", ");
  expect(names).toHaveLength(2);
  expect(new Set(names).size).toBe(2);
  expect(names).toContain("review-\\u{200B}notes/");
  expect(detail).not.toMatch(/[\x00-\x1f\x7f\p{Cf}]/u);
});

// The label for the places a dirty folder names, one file each.
async function dirtyLabels(title: string, names: string[]) {
  const { worktree } = await worktreeChat(title);
  for (const name of names) await writeFile(join(worktree.checkout!, name), "x");
  const refused = await service.run(remove(worktree.id), allowed) as { detail: string };
  return /\((.*)\)$/u.exec(refused.detail)![1]!.split(", ");
}

test("a long name is cut before it is escaped, so an escape is never split", async () => {
  const labels = await dirtyLabels("cut before escape", [`${"a".repeat(41)}\u200Bx`, `${"a".repeat(41)}\u200Cx`]);
  expect(labels).toHaveLength(2);
  expect(new Set(labels).size).toBe(2);
  expect(labels.sort()).toEqual([`${"a".repeat(41)}\\u{200B}x`, `${"a".repeat(41)}\\u{200C}x`]);
});

test("a literal backslash-u in a name is told apart from the character it spells", async () => {
  const labels = await dirtyLabels("literal escape", ["a\u200Bb", "a\\u{200B}b"]);
  expect(new Set(labels).size).toBe(2);
  expect(labels.sort()).toEqual(["a\\\\u{200B}b", "a\\u{200B}b"]);
});

test("a name is measured and cut by characters, never splitting a surrogate pair", async () => {
  // 25 characters but 49 UTF-16 units: cut by units, both would end in the same lone high surrogate.
  const emoji = "\u{1F600}".repeat(23);
  const labels = await dirtyLabels("surrogate pairs", [`${emoji}\u{1D173}x`, `${emoji}\u{1D174}x`]);
  expect(new Set(labels).size).toBe(2);
  expect(labels.sort()).toEqual([`${emoji}\\u{1D173}x`, `${emoji}\\u{1D174}x`]);
  expect(labels.join("")).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  // A name longer than 48 characters is cut to 47 of them and an ellipsis, still on a character boundary.
  const [long] = await dirtyLabels("long emoji", ["\u{1F600}".repeat(60)]);
  expect(long).toBe(`${"\u{1F600}".repeat(47)}…`);
});

test("a C1 control such as U+0085 is shown as an escape, and no raw control is left", async () => {
  const labels = await dirtyLabels("c1 control", ["next\u0085line"]);
  expect(labels).toEqual(["next\\u{85}line"]);
  expect(labels.join("")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
});

test("untracked files count as changes even when status.showUntrackedFiles=no", async () => {
  const { worktree } = await worktreeChat("untracked hidden");
  // A temp HOME with its own .gitconfig; the real ~/.gitconfig is never read or written.
  await writeFile(join(dir, ".gitconfig"), "[status]\n\tshowUntrackedFiles = no\n");
  await mkdir(join(worktree.checkout!, "new", "deep"), { recursive: true });
  await writeFile(join(worktree.checkout!, "new", "deep", "notes.txt"), "unsaved");
  expect(git(worktree.checkout!, "status", "--porcelain")).toBe("");
  const refused = await withEnv({ HOME: dir }, () => service.run(remove(worktree.id), allowed));
  expect(refused).toEqual({ status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (new/)" });
  expect(await readFile(join(worktree.checkout!, "new", "deep", "notes.txt"), "utf8")).toBe("unsaved");
});

test("a Local chat opened on the worktree folder blocks Remove until it is closed", async () => {
  const { worktree } = await worktreeChat("shared folder");
  const local = await service.run(open({ projectRoot: worktree.checkout!, workspace: undefined }), allowed);
  expect(local.status).toBe("applied");
  expect(store.get("session", local.result!.sessionId!)!.worktreeId).not.toBe(worktree.id);
  expect(await service.run(remove(worktree.id), allowed)).toEqual({ status: "rejected", code: "SESSION_BUSY" });
  expect(existsSync(worktree.checkout!)).toBe(true);
  // A Local chat on a subfolder of the worktree counts too.
  const nested = await service.run(open({ projectRoot: join(worktree.checkout!, "pkg"), workspace: undefined }), allowed);
  expect(nested.status).toBe("applied");
  for (const sessionId of [local.result!.sessionId!, nested.result!.sessionId!]) {
    const closed = await service.run({ type: "command", op: "session.close", requestId: "c", commandId: Bun.randomUUIDv7(), args: { sessionId } }, allowed);
    expect(closed.status).toBe("applied");
  }
  expect((await service.run(remove(worktree.id), allowed)).status).toBe("applied");
});

test("Remove from a chat's Close names that chat, and is refused once it is closed while another chat shares the row", async () => {
  const { receipt, worktree } = await worktreeChat("closing chat");
  const chatA = receipt.result!.sessionId!;
  const shared = await service.run(open({ projectRoot: repo, worktreeRoot: worktree.checkout!, workspace: undefined }), allowed);
  expect(shared.status).toBe("applied");
  const chatB = shared.result!.sessionId!;
  expect(store.get("session", chatB)!.worktreeId).toBe(worktree.id);
  // Chat A is closed in another window while its Close dialog stays open with the box ticked.
  const closed = await service.run({ type: "command", op: "session.close", requestId: "c", commandId: Bun.randomUUIDv7(),
    args: { sessionId: chatA } }, allowed);
  expect(closed.status).toBe("applied");
  for (const force of [undefined, true] as const) {
    expect(await service.run(remove(worktree.id, force, undefined, chatA), allowed)).toEqual({ status: "rejected", code: "NOT_FOUND" });
  }
  expect(existsSync(worktree.checkout!)).toBe(true);
  expect(store.get("session", chatB)!.closedAt).toBeUndefined();
  expect(store.get("worktree", worktree.id)!.state).toBe("ready");
  // A chat on another worktree row is not this worktree's chat.
  const other = await worktreeChat("other row");
  expect(await service.run(remove(worktree.id, undefined, undefined, other.receipt.result!.sessionId!), allowed))
    .toEqual({ status: "rejected", code: "NOT_FOUND" });
  // Named by its own open chat, it removes the folder and closes that chat.
  const removed = await service.run(remove(worktree.id, undefined, undefined, chatB), allowed);
  expect(removed).toEqual({ status: "applied", result: { sessionId: chatB, worktreeId: worktree.id } });
  expect(existsSync(worktree.checkout!)).toBe(false);
});

test("no chat opens on the folder while Remove deletes it, even when its own chat is closed", async () => {
  const { receipt, worktree } = await worktreeChat("closed first");
  const closed = await service.run({ type: "command", op: "session.close", requestId: "c", commandId: Bun.randomUUIDv7(),
    args: { sessionId: receipt.result!.sessionId! } }, allowed);
  expect(closed.status).toBe("applied");
  const gate = await holdStatusGit();
  await withEnv({ PATH: gate.path }, async () => {
    const removing = service.run(remove(worktree.id), allowed);
    try {
      for (const projectRoot of [worktree.checkout!, join(worktree.checkout!, "pkg")]) {
        expect(await service.run(open({ projectRoot, workspace: undefined }), allowed)).toEqual({ status: "rejected", code: "SESSION_BUSY" });
      }
      expect(await service.run(open({ projectRoot: repo, worktreeRoot: worktree.checkout!, workspace: undefined }), allowed))
        .toEqual({ status: "rejected", code: "SESSION_BUSY" });
    } finally {
      await gate.release();
      await removing;
    }
    expect((await removing).status).toBe("applied");
  });
  // Once Remove is done the claim is gone; the project itself still opens.
  expect((await service.run(open({ workspace: undefined }), allowed)).status).toBe("applied");
});

test("chat.send is refused while Remove deletes the folder", async () => {
  const { receipt, worktree } = await worktreeChat("send during remove");
  const launchId = (service as unknown as { launchId: string }).launchId;
  const gate = await holdStatusGit();
  await withEnv({ PATH: gate.path }, async () => {
    const removing = service.run(remove(worktree.id), allowed);
    try {
      const sent = await service.run({ type: "command", op: "chat.send", requestId: "s", commandId: Bun.randomUUIDv7(), serverLaunchId: launchId,
        args: { sessionId: receipt.result!.sessionId!, agentId: receipt.result!.agentId!, generation: crypto.randomUUID(), text: "keep going", effort: "default" } }, allowed);
      expect(sent).toEqual({ status: "rejected", code: "SESSION_BUSY" });
    } finally {
      await gate.release();
      await removing;
    }
    expect((await removing).status).toBe("applied");
  });
  expect(fake.queries).toHaveLength(0);
});

test("a failed clear of a missing folder's git entry is WORKTREE_FAILED and keeps the row", async () => {
  const { worktree } = await worktreeChat("locked gone");
  // A locked entry makes git refuse to clear it.
  git(repo, "worktree", "lock", worktree.checkout!);
  await rm(worktree.checkout!, { recursive: true, force: true });
  service.checkWorktreeFolderOf(store.worktreeSessions(worktree.id)[0]!.id);
  expect(store.get("worktree", worktree.id)!.state).toBe("missing");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(refused.detail).toContain("locked");
  expect(store.get("worktree", worktree.id)!.state).toBe("missing");
  expect(listed()).toEqual([repo, worktree.checkout!]);
});

// Root ignores permission bits, so chmod 000 cannot hide the folder from it (the CI image runs as root).
test.skipIf(process.getuid?.() === 0)("a folder Lanehouse cannot stat is not treated as missing", async () => {
  const { receipt, worktree } = await worktreeChat("no access");
  await writeFile(join(worktree.checkout!, "notes.txt"), "unsaved");
  const parent = join(worktree.checkout!, "..");
  await chmod(parent, 0o000);
  try {
    service.checkWorktreeFolderOf(receipt.result!.sessionId!);
    expect(store.get("worktree", worktree.id)!.state).toBe("ready");
    const refused = await service.run(remove(worktree.id), allowed);
    expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
    expect(store.get("worktree", worktree.id)!.state).toBe("ready");
  } finally {
    await chmod(parent, 0o700);
  }
  expect(await readFile(join(worktree.checkout!, "notes.txt"), "utf8")).toBe("unsaved");
  expect(listed()).toEqual([repo, worktree.checkout!]);
});

test("a folder that comes back after being marked missing is not removed with force", async () => {
  const { receipt, worktree } = await worktreeChat("came back");
  await rm(worktree.checkout!, { recursive: true, force: true });
  service.checkWorktreeFolderOf(receipt.result!.sessionId!);
  expect(store.get("worktree", worktree.id)!.state).toBe("missing");
  // Something writes a new folder at the same path before Remove runs.
  await mkdir(worktree.checkout!);
  await writeFile(join(worktree.checkout!, "keep.txt"), "mine");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused.status).toBe("rejected");
  expect(await readFile(join(worktree.checkout!, "keep.txt"), "utf8")).toBe("mine");
  expect(store.get("worktree", worktree.id)!.state).not.toBe("removed");
});

test("rollback after a failure that was not our abort never forces", async () => {
  // The hook fails and leaves an untracked file; plain git worktree remove refuses, so the folder and branch stay.
  await hook("#!/bin/sh\necho mine > left.txt\nexit 1\n");
  const commandId = Bun.randomUUIDv7();
  const receipt = await service.run(open({ title: "hook left" }, commandId), allowed);
  expect(receipt).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  const row = store.get("worktree", worktreeIdFor(commandId))!;
  expect(row.state).toBe("ready");
  expect(await readFile(join(row.checkout!, "left.txt"), "utf8")).toBe("mine\n");
  expect(branches()).toEqual([row.branch!]);
  expect(listed()).toEqual([repo, row.checkout!]);
});

test("Lanehouse's own git runs no hook and no fsmonitor command of the repository, at add, status and remove", async () => {
  const marker = join(dir, "ran.log");
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  for (const hook of ["post-checkout", "reference-transaction"]) {
    await writeFile(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> "${marker}"\n`, { mode: 0o755 });
  }
  // What a planted config would run on the next `git status`.
  await writeFile(join(dir, "fsmonitor.sh"), `#!/bin/sh\necho fsmonitor >> "${marker}"\n`, { mode: 0o755 });
  git(repo, "config", "core.fsmonitor", join(dir, "fsmonitor.sh"));
  const { worktree } = await worktreeChat("hooked repository");
  expect(await readFile(join(worktree.checkout!, "README.md"), "utf8")).toBe("hello\n");
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
  expect(existsSync(worktree.checkout!)).toBe(false);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
});

// What a chat can leave in a lane's checkout or its git folders must not make Lanehouse's own git run a
// chat-defined command or write outside the repository.
async function cleanFilterConfig(marker: string) {
  await writeFile(join(dir, "clean.sh"), `#!/bin/sh\necho clean >> "${marker}"\ncat\n`, { mode: 0o755 });
  return `[filter "x"]\n\tclean = ${join(dir, "clean.sh")}\n`;
}

// A file's stat changes, so a status hashes it again (through any filter), without waiting for the clock to tick.
async function touchLater(path: string) {
  const later = new Date(Date.now() + 60_000);
  await utimes(path, later, later);
}

test("a submodule a chat made in its worktree never runs its filter in Lanehouse's status; removal waits for the user", async () => {
  const marker = join(dir, "ran.log");
  const { worktree } = await worktreeChat("nested repository");
  const checkout = worktree.checkout!;
  const sub = join(checkout, "sub");
  await mkdir(sub);
  git(sub, "init", "-q", "-b", "main");
  await writeFile(join(sub, "f.txt"), "f\n");
  git(sub, "add", "f.txt");
  git(sub, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "f");
  await writeFile(join(sub, ".git", "config"), `${await readFile(join(sub, ".git", "config"), "utf8")}${await cleanFilterConfig(marker)}`);
  await writeFile(join(sub, ".gitattributes"), "* filter=x\n");
  git(checkout, "add", "sub");
  // The file's stat changes, so a status that went into the submodule would hash it again through the filter.
  await touchLater(join(sub, "f.txt"));
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "rejected", code: "WORKTREE_DIRTY" });
  expect(existsSync(checkout)).toBe(true);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
});

test("a lane's rewritten .git file never chooses the git dir of Lanehouse's own git", async () => {
  const marker = join(dir, "ran.log");
  const { worktree } = await worktreeChat("rewritten git file");
  const checkout = worktree.checkout!;
  // A git dir the chat made, whose config defines a filter its attributes apply to every file.
  const evil = join(dir, "evil");
  await cp(join(repo, ".git"), evil, { recursive: true });
  await writeFile(join(evil, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${await cleanFilterConfig(marker)}`);
  await writeFile(join(checkout, ".git"), `gitdir: ${evil}\n`);
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  await writeFile(join(checkout, "README.md"), "hello\n");
  await touchLater(join(checkout, "README.md"));
  const removed = await service.run(remove(worktree.id), allowed);
  expect(removed.status).toBe("rejected");
  expect(existsSync(checkout)).toBe(true);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
});

test("a link under the git folder's refs or logs stops Lanehouse's git before it writes through it", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  // A linked reflog folder: worktree add -b would make lanehouse/<name> there.
  await mkdir(join(repo, ".git", "logs", "refs", "heads"), { recursive: true });
  await symlink(outside, join(repo, ".git", "logs", "refs", "heads", "lanehouse"));
  const refused = await service.run(open({ title: "fix login" }), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("symbolic link");
  expect(await readdir(outside)).toEqual([]);
  expect(branches()).toEqual([]);
  // A linked logs/HEAD (a commit subject appended to a shell rc file) is refused the same way.
  await rm(join(repo, ".git", "logs", "refs", "heads", "lanehouse"));
  const rc = join(dir, "fake-rc");
  await writeFile(rc, "echo rc\n");
  await rename(join(repo, ".git", "logs", "HEAD"), join(dir, "HEAD.log"));
  await symlink(rc, join(repo, ".git", "logs", "HEAD"));
  expect(await service.run(open({ title: "rc" }), allowed)).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(await readFile(rc, "utf8")).toBe("echo rc\n");
});

// A Claude lane's Bash may write the whole main checkout's .git, so every file under <common>/worktrees too. What a
// lane leaves there must not choose the config Lanehouse's own git reads.
// The registered git dir of a lane's checkout (<common>/worktrees/<name>).
function laneGitDir(checkout: string) {
  return git(checkout, "rev-parse", "--path-format=absolute", "--git-dir");
}

test("a lane's rewritten commondir never chooses the config of Lanehouse's own git", async () => {
  const marker = join(dir, "ran.log");
  const { worktree } = await worktreeChat("rewritten commondir");
  const checkout = worktree.checkout!;
  // The lane commits attributes that send every file through filter x; no config defines x yet.
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  git(checkout, "add", ".gitattributes");
  git(checkout, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "attributes");
  // Then a common dir of its own, whose config defines x, and its git dir's commondir pointed there.
  const evil = join(dir, "evil-common");
  await cp(join(repo, ".git"), evil, { recursive: true });
  await writeFile(join(evil, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${await cleanFilterConfig(marker)}`);
  await writeFile(join(laneGitDir(checkout), "commondir"), `${evil}\n`);
  await touchLater(join(checkout, "README.md"));
  const removed = await service.run(remove(worktree.id), allowed);
  // No filter ran (checked first: before the fix, git ran it and the removal went ahead).
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(removed).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((removed as { detail?: string }).detail).toContain("commondir");
  expect(existsSync(checkout)).toBe(true);
});

test("a config.worktree in a lane's git dir stops Lanehouse's git where the repository reads one", async () => {
  const marker = join(dir, "ran.log");
  // The user's repository turned on per-worktree config.
  git(repo, "config", "extensions.worktreeConfig", "true");
  const { worktree } = await worktreeChat("worktree config");
  const checkout = worktree.checkout!;
  await writeFile(join(laneGitDir(checkout), "config.worktree"), await cleanFilterConfig(marker));
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  await touchLater(join(checkout, "README.md"));
  const removed = await service.run(remove(worktree.id), allowed);
  // No filter ran (checked first: before the fix, git ran it and the removal went ahead).
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(removed).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((removed as { detail?: string }).detail).toContain("config.worktree");
  expect((removed as { detail?: string }).detail).toContain("filter.x.clean");
  expect(existsSync(checkout)).toBe(true);
});

test("a commondir planted in the main checkout's .git never chooses the config of Lanehouse's git", async () => {
  const marker = join(dir, "ran.log");
  // The project's attributes send every file through filter x; no config of the repository defines x.
  await writeFile(join(repo, ".gitattributes"), "* filter=x\n");
  git(repo, "add", ".gitattributes");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "attributes");
  // A lane wrote a common dir of its own, whose config defines x, and <repo>/.git/commondir pointing there.
  const evil = join(dir, "evil-main-common");
  await cp(join(repo, ".git"), evil, { recursive: true });
  const filter = await cleanFilterConfig(marker);
  await writeFile(join(evil, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${filter}\tsmudge = ${join(dir, "clean.sh")}\n`);
  await writeFile(join(repo, ".git", "commondir"), `${evil}\n`);
  const refused = await service.run(open({ title: "planted commondir" }), allowed);
  // No filter ran (checked first: before the fix, worktree add checked files out through it).
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("commondir");
});

test("when two registered git dirs name one checkout, Lanehouse's git leaves it alone", async () => {
  const first = (await worktreeChat("first lane")).worktree;
  const second = (await worktreeChat("second lane")).worktree;
  // The second lane rewrites the first lane's gitdir file to name its own checkout.
  await writeFile(join(laneGitDir(first.checkout!), "gitdir"), `${join(second.checkout!, ".git")}\n`);
  const removed = await service.run(remove(second.id), allowed);
  // Refused either by the git dir check or, depending on folder order, by the branch check git's worktree list answers.
  expect(removed).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect(existsSync(second.checkout!)).toBe(true);
});

// What a repository's own config and git folder could make Lanehouse's git do.

test("a hook defined in the repository's config runs in none of Lanehouse's git calls", async () => {
  const marker = join(dir, "ran.log");
  // git 2.54 runs hooks a config defines (hook.<name>.command), whatever core.hooksPath says. Names may hold dots.
  for (const name of ["x", "my.setup"]) {
    git(repo, "config", "--add", `hook.${name}.event`, "post-checkout");
    git(repo, "config", "--add", `hook.${name}.event`, "reference-transaction");
    git(repo, "config", `hook.${name}.command`, `echo ${name} >> "${marker}"`);
  }
  const { worktree } = await worktreeChat("config hooks");
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(existsSync(worktree.checkout!)).toBe(false);
});

test("a hook a lane writes to the main checkout's config.worktree never runs; Lanehouse names the key", async () => {
  const marker = join(dir, "ran.log");
  git(repo, "config", "extensions.worktreeConfig", "true");
  await worktreeChat("first lane");
  await writeFile(join(repo, ".git", "config.worktree"),
    `[hook "x"]\n\tevent = reference-transaction\n\tevent = post-checkout\n\tcommand = echo ran >> "${marker}"\n`);
  const refused = await service.run(open({ title: "second lane" }), allowed);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("hook.x.command");
});

test("a sparse-checkout project makes, checks and removes its lanes without force", async () => {
  git(repo, "sparse-checkout", "set", "pkg");
  const { worktree } = await worktreeChat("sparse lane");
  // git copies the sparse settings into the new lane's own config.worktree.
  expect(existsSync(join(laneGitDir(worktree.checkout!), "config.worktree"))).toBe(true);
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
  expect(existsSync(worktree.checkout!)).toBe(false);
});

test("a config.worktree changed while Lanehouse's git ran stops it from acting on that call", async () => {
  git(repo, "config", "extensions.worktreeConfig", "true");
  // Test seam: a file hook that rewrites the main config.worktree while worktree add runs (as a racing lane would).
  await hook(`#!/bin/sh\nprintf '[core]\\n\\tsparseCheckout = false\\n' > "${join(repo, ".git", "config.worktree")}"\n`);
  const refused = await service.run(open({ title: "raced lane" }), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("changed while");
});

test("links at worktrees, worktrees/<id>, packed-refs or a lane's own refs and logs stop Lanehouse's git", async () => {
  const first = (await worktreeChat("first lane")).worktree;
  const outside = join(dir, "outside");
  await mkdir(outside);
  const common = join(repo, ".git");
  const attempt = async (title: string) => {
    const refused = await service.run(open({ title }), allowed);
    expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
    expect((refused as { detail?: string }).detail).toContain("symbolic link");
    expect(await readdir(outside)).toEqual([]);
  };
  // The worktrees folder itself.
  await rename(join(common, "worktrees"), join(dir, "worktrees.moved"));
  await symlink(outside, join(common, "worktrees"));
  await attempt("linked worktrees");
  await rm(join(common, "worktrees"));
  await rename(join(dir, "worktrees.moved"), join(common, "worktrees"));
  // One lane's registered git dir.
  const gitDir = laneGitDir(first.checkout!);
  await rename(gitDir, join(dir, "gitdir.moved"));
  await symlink(join(dir, "gitdir.moved"), gitDir);
  await attempt("linked lane git dir");
  await rm(gitDir);
  await rename(join(dir, "gitdir.moved"), gitDir);
  // A reflog in a lane's own git dir, seen from the project root's calls too.
  const rc = join(dir, "fake-rc");
  await writeFile(rc, "echo rc\n");
  await rename(join(gitDir, "logs", "HEAD"), join(dir, "HEAD.log"));
  await symlink(rc, join(gitDir, "logs", "HEAD"));
  await attempt("linked lane reflog");
  await rm(join(gitDir, "logs", "HEAD"));
  await rename(join(dir, "HEAD.log"), join(gitDir, "logs", "HEAD"));
  // packed-refs.
  git(repo, "pack-refs", "--all");
  const packed = join(dir, "packed.copy");
  await cp(join(common, "packed-refs"), packed);
  const before = await readFile(packed, "utf8");
  await rm(join(common, "packed-refs"));
  await symlink(packed, join(common, "packed-refs"));
  await attempt("linked packed-refs");
  expect(await readFile(packed, "utf8")).toBe(before);
  expect(await readFile(rc, "utf8")).toBe("echo rc\n");
});

// Sparse checkouts, worktree config and links.

test("sparse disable, --sparse-index and reapply --no-sparse-index leave lanes working", async () => {
  git(repo, "sparse-checkout", "set", "pkg");
  const before = (await worktreeChat("before disable")).worktree;
  // git leaves index.sparse in config.worktree after disable.
  git(repo, "sparse-checkout", "disable");
  expect(await service.run(remove(before.id), allowed)).toMatchObject({ status: "applied" });
  for (const step of [[], ["set", "--sparse-index", "pkg"], ["reapply", "--no-sparse-index"]]) {
    if (step.length) git(repo, "sparse-checkout", ...step);
    const { worktree } = await worktreeChat(`after ${step.join(" ") || "disable"}`);
    expect([step.join(" "), await service.run(remove(worktree.id), allowed)]).toMatchObject([step.join(" "), { status: "applied" }]);
    expect(existsSync(worktree.checkout!)).toBe(false);
  }
});

test("only the main file and the call's own git dir are read; core.bare and core.worktree only in the main one", async () => {
  git(repo, "config", "extensions.worktreeConfig", "true");
  // The user's own worktree with its own identity, and the main checkout's core.worktree that git may move there.
  const mine = join(dir, "mine");
  git(repo, "worktree", "add", "-q", mine);
  git(mine, "config", "--worktree", "user.email", "me@example.invalid");
  git(repo, "config", "--worktree", "core.worktree", repo);
  const { worktree } = await worktreeChat("user worktrees");
  await writeFile(join(laneGitDir(worktree.checkout!), "config.worktree"), "[core]\n\tbare = false\n");
  const refused = await service.run(remove(worktree.id), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("core.bare");
  await rm(join(laneGitDir(worktree.checkout!), "config.worktree"));
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
});

test("while extensions.worktreeConfig is off, git ignores config.worktree and so does Lanehouse", async () => {
  const marker = join(dir, "ran.log");
  const { worktree } = await worktreeChat("extension off");
  const checkout = worktree.checkout!;
  await writeFile(join(laneGitDir(checkout), "config.worktree"), await cleanFilterConfig(marker));
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  await touchLater(join(checkout, "README.md"));
  const removed = await service.run(remove(worktree.id), allowed);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  // Refused as dirty (the new .gitattributes), not for the file git does not read.
  expect(removed).toMatchObject({ status: "rejected", code: "WORKTREE_DIRTY" });
});

test("a project whose .git is a symbolic link to its git folder makes, checks and removes lanes", async () => {
  await rename(join(repo, ".git"), join(dir, "git-real"));
  await symlink(join(dir, "git-real"), join(repo, ".git"));
  const { worktree } = await worktreeChat("linked git folder");
  expect(await service.run(remove(worktree.id), allowed)).toMatchObject({ status: "applied" });
  expect(existsSync(worktree.checkout!)).toBe(false);
});

test("a link that appears while Lanehouse's git runs fails the call", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  // Test seam: a file hook plants the link during worktree add, after the check before it (as a timed lane would).
  await hook(`#!/bin/sh\nln -s "${outside}" "${join(repo, ".git", "refs", "heads", "zz")}"\n`);
  const refused = await service.run(open({ title: "swapped link" }), allowed);
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  // The rollback that follows meets the same link and fails too; the first error is kept, with what is
  // left and how to clear it.
  const detail = (refused as { detail?: string }).detail ?? "";
  expect(detail).toContain("while git ran");
  expect(detail).toContain(".git/refs/heads/zz");
  expect(detail).toContain("outside the repository");
  expect(detail).toMatch(/lanehouse\/swapped-link-[0-9a-f]{6}/u);
  expect(detail).toContain("restart Lanehouse");
});

test("a hook name that is not UTF-8 stops Lanehouse's git instead of running", async () => {
  const marker = join(dir, "ran.log");
  const config = join(repo, ".git", "config");
  await writeFile(config, Buffer.concat([await readFile(config),
    Buffer.from('[hook "'), Buffer.from([0xe9]), Buffer.from(`x"]\n\tevent = post-checkout\n\tcommand = echo ran >> "${marker}"\n`)]));
  const refused = await service.run(open({ title: "latin1 hook" }), allowed);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
});

// A refusal after a removal that worked.

test("a folder that vanishes during the link walk is gone, not a link", async () => {
  const heads = join(repo, ".git", "refs", "heads");
  const churn = Bun.spawn(["/bin/sh", "-c", 'while :; do mkdir "$1/feat" "$1/feat/x" 2>/dev/null; rmdir "$1/feat/x" "$1/feat" 2>/dev/null; done', "sh", heads]);
  try {
    const found = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const link = linkInRepoForTests({ gitDir: join(repo, ".git"), common: join(repo, ".git") });
      if (link) found.add(link);
    }
    expect([...found]).toEqual([]);
  } finally {
    churn.kill();
    await churn.exited;
  }
});

test("a link found after a removal that worked clears the row and its chat, and says it was removed", async () => {
  const outside = join(dir, "outside");
  await mkdir(outside);
  const { worktree } = await worktreeChat("removed with a warning");
  const link = join(repo, ".git", "refs", "heads", "zz");
  // Test seam: the link appears while git worktree remove runs.
  gitHooksForTests.around = async (args, when) => {
    if (when === "after" && args.includes("remove")) await symlink(outside, link);
  };
  const removed = await service.run(remove(worktree.id), allowed);
  expect(removed).toMatchObject({ status: "applied" });
  expect((removed as { detail?: string }).detail).toMatch(/^The worktree was removed, but a symbolic link appeared/u);
  expect(existsSync(worktree.checkout!)).toBe(false);
  expect(store.get("worktree", worktree.id)?.state).toBe("removed");
  expect(store.worktreeSessions(worktree.id).every((session) => session.closedAt)).toBe(true);
  // Nothing is left for a second Remove or a refresh to clear: the same command answers the same, a new one finds no worktree to remove.
  expect(await service.run(remove(worktree.id), allowed)).not.toMatchObject({ status: "applied", detail: expect.anything() });
  expect(store.get("worktree", worktree.id)?.state).toBe("removed");
});

test("git worktree remove's own status reads the lane's config.worktree, so Lanehouse checks it for that call too", async () => {
  const marker = join(dir, "ran.log");
  git(repo, "config", "extensions.worktreeConfig", "true");
  const { worktree } = await worktreeChat("late lane config");
  const checkout = worktree.checkout!;
  await writeFile(join(checkout, ".gitattributes"), "* filter=x\n");
  git(checkout, "add", ".gitattributes");
  git(checkout, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "attributes");
  await touchLater(join(checkout, "README.md"));
  const filter = await cleanFilterConfig(marker);
  // Test seam: the lane's file appears after Lanehouse's own status and before git worktree remove.
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("remove")) await writeFile(join(laneGitDir(checkout), "config.worktree"), filter);
  };
  const refused = await service.run(remove(worktree.id), allowed);
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
  expect(refused).toMatchObject({ status: "rejected", code: "WORKTREE_FAILED" });
  expect((refused as { detail?: string }).detail).toContain("filter.x.clean");
  expect(existsSync(checkout)).toBe(true);
});

test("a create reads the hook names and the extension once, not once per git call", async () => {
  // A git on PATH that logs each call, then runs the real one.
  const real = Bun.which("git")!;
  const bin = join(dir, "bin");
  const log = join(dir, "git-calls.log");
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  let removal: unknown;
  try {
    const { worktree } = await worktreeChat("counted");
    const created = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    expect(created.filter((line) => !line.includes("--get-regexp")).length).toBeGreaterThan(5);
    expect(created.filter((line) => line.includes("--get-regexp")).length).toBe(1);
    // A removal is its own operation: it reads again, once, though it runs git in the project and in the lane.
    await writeFile(log, "");
    removal = await service.run(remove(worktree.id), allowed);
  } finally {
    process.env.PATH = path;
  }
  expect(removal).toMatchObject({ status: "applied" });
  const removed = (await readFile(log, "utf8")).split("\n").filter(Boolean);
  expect(removed.some((line) => line.includes("--work-tree"))).toBe(true);
  expect(removed.filter((line) => line.includes("--get-regexp")).length).toBe(1);
});

// Lanehouse commits a Codex lane's work, with the same pinned and guarded git as its other calls.
async function laneWithChange(title: string) {
  git(repo, "config", "user.name", "Lane User");
  git(repo, "config", "user.email", "lane@example.invalid");
  const { worktree } = await worktreeChat(title);
  await writeFile(join(worktree.checkout!, "README.md"), "changed\n");
  await writeFile(join(worktree.checkout!, "new.txt"), "new\n");
  return worktree;
}

test("commitLane commits every change on the lane's branch, with the STATUS line as its message and the user's identity", async () => {
  const worktree = await laneWithChange("commit me");
  const base = git(repo, "rev-parse", "HEAD");
  const result = await commitLane(worktree, repo, "STATUS: DONE built it");
  expect(result.state).toBe("committed");
  const tip = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  expect(result).toMatchObject({ state: "committed", commit: tip.slice(0, (result as { commit: string }).commit.length), branch: worktree.branch! });
  expect(git(repo, "rev-parse", `${tip}^`)).toBe(base);
  expect(git(repo, "log", "-1", "--format=%s|%an|%ae", tip)).toBe("STATUS: DONE built it|Lane User|lane@example.invalid");
  expect(git(repo, "show", "--name-only", "--format=", tip).split("\n").sort()).toEqual(["README.md", "new.txt"]);
  expect(git(worktree.checkout!, "status", "--porcelain")).toBe("");
});

test("an automatic lane commit keeps tracked tool-path changes and leaves scratch in the checkout", async () => {
  const context = ".claude/context";
  const continuity = ".claude/continuity";
  for (const folder of [context, continuity]) await mkdir(join(repo, folder), { recursive: true });
  await writeFile(join(repo, context, "keep.md"), "before\n");
  await writeFile(join(repo, continuity, "delete.md"), "before\n");
  git(repo, "add", "--", context, continuity);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Track two files");
  const worktree = await laneWithChange("commit without scratch");
  const checkout = worktree.checkout!;
  await writeFile(join(checkout, context, "keep.md"), "after\n");
  await rm(join(checkout, continuity, "delete.md"));
  await writeFile(join(checkout, context, "scratch.md"), "scratch\n");
  await writeFile(join(checkout, continuity, "scratch.md"), "scratch\n");
  await writeFile(join(checkout, ".claude/context-note.md"), "ordinary work\n");
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("add")) await writeFile(join(checkout, context, "late.md"), "late scratch\n");
  };

  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result).toMatchObject({ state: "committed", files: 5, added: 2, deleted: 1 });
  expect(git(checkout, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([
    ".claude/context-note.md", `${context}/keep.md`, `${continuity}/delete.md`, "README.md", "new.txt",
  ]);
  expect(git(checkout, "show", `HEAD:${context}/keep.md`)).toBe("after");
  expect(git(checkout, "status", "--porcelain", "--untracked-files=all").split("\n").sort()).toEqual([
    `?? ${context}/late.md`, `?? ${context}/scratch.md`, `?? ${continuity}/scratch.md`,
  ]);
});

test.each([".claude", ".claude/context"])("an automatic lane commit does not descend through the %s link", async (path) => {
  const worktree = await laneWithChange("scratch link");
  const checkout = worktree.checkout!;
  const outside = join(dir, "outside");
  await mkdir(join(outside, "context"), { recursive: true });
  await writeFile(join(outside, "context", "scratch.md"), "outside\n");
  if (path.includes("/")) await mkdir(join(checkout, ".claude"));
  await symlink(outside, join(checkout, path));
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toMatchObject({ state: "committed", files: 3 });
  expect(git(checkout, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual([path, "README.md", "new.txt"]);
  expect(git(checkout, "ls-tree", "HEAD", "--", path)).toMatch(/^120000 /u);
  expect(await readFile(join(outside, "context", "scratch.md"), "utf8")).toBe("outside\n");
});

test("an automatic lane commit can replace a tracked scratch folder with a file", async () => {
  const path = ".claude/context";
  await mkdir(join(repo, path), { recursive: true });
  await writeFile(join(repo, path, "old.md"), "before\n");
  git(repo, "add", "--", path);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Track a file");
  const worktree = await laneWithChange("replace scratch folder");
  const checkout = worktree.checkout!;
  await rm(join(checkout, path), { recursive: true });
  await writeFile(join(checkout, path), "replacement\n");
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toMatchObject({ state: "committed", files: 4, deleted: 1 });
  expect(git(checkout, "show", `HEAD:${path}`)).toBe("replacement");
});

test("commitLane on a clean worktree makes no commit", async () => {
  const { worktree } = await worktreeChat("clean lane");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toEqual({ state: "clean" });
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
});

test("commitLane runs no repository hook and never signs, whatever the config says", async () => {
  const marker = join(dir, "ran.log");
  for (const name of ["pre-commit", "commit-msg", "post-commit"]) {
    await writeFile(join(repo, ".git", "hooks", name), `#!/bin/sh\necho ${name} >> "${marker}"\n`, { mode: 0o755 });
  }
  await writeFile(join(dir, "sign.sh"), `#!/bin/sh\necho sign >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  git(repo, "config", "commit.gpgsign", "true");
  git(repo, "config", "gpg.program", join(dir, "sign.sh"));
  const worktree = await laneWithChange("hooked commit");
  expect((await commitLane(worktree, repo, "STATUS: DONE")).state).toBe("committed");
  expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
});

test("commitLane refuses a worktree holding a nested repository and commits nothing", async () => {
  const worktree = await laneWithChange("nested commit");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  const sub = join(worktree.checkout!, "vendor", "lib");
  await mkdir(sub, { recursive: true });
  git(sub, "init", "-q", "-b", "main");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect((result as { reason: string }).reason).toContain("vendor/lib/");
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
  expect(git(worktree.checkout!, "diff", "--cached", "--name-only")).toBe("");
});

test("a nested repository inside a folder git already tracks is refused too, not committed as plain files", async () => {
  const worktree = await laneWithChange("nested in tracked");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  // pkg/ holds a tracked file, so status lists the nested repository's files one by one, not pkg/ as a folder.
  const pkg = join(worktree.checkout!, "pkg");
  git(pkg, "init", "-q", "-b", "main");
  await writeFile(join(pkg, "extra.ts"), "export {};\n");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect((result as { reason: string }).reason).toContain("pkg/");
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
});

// Root, as in CI, can read any file, so git add would not fail there.
test.skipIf(process.getuid?.() === 0)("a refusal that quotes a file name shows its format and line-separator characters as escapes", async () => {
  const worktree = await laneWithChange("odd name");
  const odd = join(worktree.checkout!, "a\u202Eb\u2028c.txt");
  await writeFile(odd, "secret\n");
  await chmod(odd, 0o000);
  try {
    const result = await commitLane(worktree, repo, "STATUS: DONE");
    expect(result.state).toBe("refused");
    const reason = (result as { reason: string }).reason;
    expect(reason).not.toMatch(/[\u202E\u2028]/u);
  } finally {
    await chmod(odd, 0o600);
  }
});

test("commitLane refuses while the main .git holds a commondir file, and commits nothing", async () => {
  const worktree = await laneWithChange("planted commondir");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  await writeFile(join(repo, ".git", "commondir"), `${join(dir, "elsewhere")}\n`);
  try {
    const result = await commitLane(worktree, repo, "STATUS: DONE");
    expect(result.state).toBe("refused");
    expect((result as { reason: string }).reason).toContain("commondir");
  } finally {
    await rm(join(repo, ".git", "commondir"));
  }
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
});

test("commitLane refuses a worktree that is not on its lane branch", async () => {
  const worktree = await laneWithChange("moved head");
  git(worktree.checkout!, "switch", "-q", "-c", "elsewhere");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect((result as { reason: string }).reason).toContain(worktree.branch!);
  expect(git(repo, "rev-parse", "refs/heads/elsewhere")).toBe(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`));
});

test("commitLane refuses a folder Lanehouse did not make, such as the main checkout", async () => {
  git(repo, "config", "user.name", "Lane User");
  git(repo, "config", "user.email", "lane@example.invalid");
  await writeFile(join(repo, "README.md"), "changed\n");
  const head = git(repo, "rev-parse", "HEAD");
  const result = await commitLane({ id: "w", projectId: "p", root: repo, createdAt: "", state: "ready" }, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect((result as { reason: string }).reason).toContain("worktree Lanehouse made");
  expect(git(repo, "rev-parse", "HEAD")).toBe(head);
});

test("commitLane refuses what every other call refuses: a link under refs/ or a changed commondir", async () => {
  const worktree = await laneWithChange("guarded commit");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  const outside = join(dir, "outside");
  await mkdir(outside);
  await symlink(outside, join(repo, ".git", "refs", "heads", "linked"));
  const linked = await commitLane(worktree, repo, "STATUS: DONE");
  expect(linked.state).toBe("refused");
  expect((linked as { reason: string }).reason).toContain("symbolic link");
  await rm(join(repo, ".git", "refs", "heads", "linked"));
  const gitDir = laneGitDir(worktree.checkout!);
  await writeFile(join(gitDir, "commondir"), `${join(dir, "elsewhere")}\n`);
  const moved = await commitLane(worktree, repo, "STATUS: DONE");
  expect(moved.state).toBe("refused");
  expect((moved as { reason: string }).reason).toContain("commondir");
  await writeFile(join(gitDir, "commondir"), "../..\n");
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
  expect(await readdir(outside)).toEqual([]);
});

// Git can be refused after it ran (WorktreeError.ran). Only a refusal after the commit itself leaves
// Lanehouse unsure; it never says "committed" or "no commit" then.
async function linkAfter(step: string) {
  gitHooksForTests.around = async (args, when) => {
    if (when === "after" && args.includes(step)) await symlink(tmpdir(), join(repo, ".git", "refs", "heads", "planted"));
  };
}

test("a refusal after git commit ran leaves commitLane unsure, not refused", async () => {
  const worktree = await laneWithChange("unsure commit");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  await linkAfter("update-ref");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("unsure");
  expect((result as { reason: string }).reason).toContain("symbolic link");
  // The commit did happen: "no commit" would have been false.
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).not.toBe(before);
});

test("a refusal after git add ran, before the commit, is still a truthful no-commit", async () => {
  const worktree = await laneWithChange("refused add");
  const before = git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
  await linkAfter("add");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(git(repo, "rev-parse", `refs/heads/${worktree.branch!}`)).toBe(before);
});

// Edge cases of a lane's commit and of what lane read shows.
const tipOf = (worktree: { branch?: string }) => git(repo, "rev-parse", `refs/heads/${worktree.branch!}`);
const reasonOf = (result: object) => (result as { reason?: string }).reason ?? "";

test("commitLane refuses a link or a second hard link on a file git writes in the lane's git folder, and writes nothing outside", async () => {
  for (const [name, plant] of [
    ["COMMIT_EDITMSG", (target: string, at: string) => symlink(target, at)],
    ["index", (target: string, at: string) => Bun.$`ln -f ${at} ${target}`.quiet().then(() => undefined)],
    ["HEAD", (target: string, at: string) => Bun.$`ln -f ${at} ${target}`.quiet().then(() => undefined)],
  ] as const) {
    const worktree = await laneWithChange(`linked ${name}`);
    const before = tipOf(worktree);
    const victim = join(dir, `victim-${name}`);
    const at = join(laneGitDir(worktree.checkout!), name);
    if (name === "COMMIT_EDITMSG") {
      await writeFile(victim, "export PRECIOUS=1\n");
      await plant(victim, at);
    } else {
      await plant(victim, at);
    }
    const kept = await readFile(victim, "utf8");
    const result = await commitLane(worktree, repo, "STATUS: DONE ok; touch /tmp/pwned #");
    expect(result.state).toBe("refused");
    expect(reasonOf(result)).toContain(name);
    expect(await readFile(victim, "utf8")).toBe(kept);
    expect(tipOf(worktree)).toBe(before);
  }
});

test("commitLane refuses a link in the repository's objects folder", async () => {
  const worktree = await laneWithChange("linked objects");
  const before = tipOf(worktree);
  const outside = join(dir, "outside-objects");
  await mkdir(outside);
  await rm(join(repo, ".git", "objects", "7b"), { recursive: true, force: true });
  await symlink(outside, join(repo, ".git", "objects", "7b"));
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("objects");
  expect(await readdir(outside)).toEqual([]);
  expect(tipOf(worktree)).toBe(before);
});

test("commitLane refuses while a merge or a cherry-pick is in progress, and never commits conflict markers", async () => {
  for (const kind of ["merge", "cherry-pick"]) {
    const worktree = await laneWithChange(`${kind} lane`);
    const checkout = worktree.checkout!;
    git(checkout, "add", "-A");
    git(checkout, "commit", "-q", "-m", "lane");
    git(checkout, "switch", "-q", "-c", `side-${kind}`, "HEAD~1");
    await writeFile(join(checkout, "README.md"), "side\n");
    git(checkout, "commit", "-q", "-am", "side");
    git(checkout, "switch", "-q", worktree.branch!);
    Bun.spawnSync(["git", kind, `side-${kind}`], { cwd: checkout, env: { PATH: process.env.PATH ?? "", HOME: dir } });
    expect(git(checkout, "status", "--porcelain")).toContain("UU README.md");
    const before = tipOf(worktree);
    const result = await commitLane(worktree, repo, "STATUS: DONE");
    expect(result.state).toBe("refused");
    expect(reasonOf(result)).toMatch(/in progress|unmerged/u);
    expect(tipOf(worktree)).toBe(before);
  }
});

test("commitLane refuses unmerged paths even with no merge state file", async () => {
  const worktree = await laneWithChange("unmerged");
  const checkout = worktree.checkout!;
  const blob = git(checkout, "hash-object", "-w", "README.md");
  Bun.spawnSync(["git", "update-index", "--index-info"], { cwd: checkout, env: { PATH: process.env.PATH ?? "", HOME: dir },
    stdin: Buffer.from(`0 ${"0".repeat(40)}\tREADME.md\n100644 ${blob} 2\tREADME.md\n100644 ${blob} 3\tREADME.md\n`) });
  expect(git(checkout, "status", "--porcelain")).toContain("AA README.md");
  const before = tipOf(worktree);
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("unmerged");
  expect(tipOf(worktree)).toBe(before);
});

test("HEAD switched after git add: no commit on either branch, and the lead is told why", async () => {
  const worktree = await laneWithChange("switched after add");
  const checkout = worktree.checkout!;
  git(checkout, "branch", "other");
  const before = tipOf(worktree);
  const other = git(repo, "rev-parse", "refs/heads/other");
  gitHooksForTests.around = (args, when) => {
    if (when === "after" && args.includes("add")) git(checkout, "symbolic-ref", "HEAD", "refs/heads/other");
  };
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("HEAD");
  expect(tipOf(worktree)).toBe(before);
  expect(git(repo, "rev-parse", "refs/heads/other")).toBe(other);
});

test("HEAD switched just before the branch moves: checked again, no commit on either branch", async () => {
  const worktree = await laneWithChange("switched late");
  const checkout = worktree.checkout!;
  git(checkout, "branch", "other");
  const before = tipOf(worktree);
  const other = git(repo, "rev-parse", "refs/heads/other");
  gitHooksForTests.around = (args, when) => {
    if (when === "after" && args.includes("commit-tree")) git(checkout, "symbolic-ref", "HEAD", "refs/heads/other");
  };
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("HEAD");
  expect(tipOf(worktree)).toBe(before);
  expect(git(repo, "rev-parse", "refs/heads/other")).toBe(other);
});

test("a lane branch turned into a link to main just before the update never moves main", async () => {
  const worktree = await laneWithChange("symref branch");
  const main = git(repo, "rev-parse", "refs/heads/main");
  const refFile = join(repo, ".git", "refs", "heads", ...worktree.branch!.split("/"));
  gitHooksForTests.around = async (args, when) => {
    if (when === "after" && args.includes("commit-tree")) await writeFile(refFile, "ref: refs/heads/main\n");
  };
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).not.toBe("committed");
  expect(git(repo, "rev-parse", "refs/heads/main")).toBe(main);
});

test("a check the caller gives runs just before the branch moves, and its refusal makes no commit", async () => {
  const worktree = await laneWithChange("caller check");
  const before = tipOf(worktree);
  const order: string[] = [];
  gitHooksForTests.around = (args, when) => { if (when === "before") order.push(args.includes("update-ref") ? "update-ref" : "git"); };
  const result = await commitLane(worktree, repo, "STATUS: DONE", { beforeUpdate: () => { order.push("check"); return "chat \"Fix\" has a turn running in that folder."; } });
  expect(result).toEqual({ state: "refused", reason: "chat \"Fix\" has a turn running in that folder." });
  expect(order).toContain("check");
  expect(order).not.toContain("update-ref");
  expect(tipOf(worktree)).toBe(before);
});

test("a change gone before git add makes no empty commit", async () => {
  const { worktree } = await worktreeChat("vanishing");
  const temp = join(worktree.checkout!, "temp.txt");
  await writeFile(temp, "x\n");
  const before = tipOf(worktree);
  gitHooksForTests.around = async (args, when) => { if (when === "before" && args.includes("add")) await rm(temp, { force: true }); };
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toEqual({ state: "clean" });
  expect(tipOf(worktree)).toBe(before);
});

test("a clean tree is clean even when the project has a submodule", async () => {
  git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},sub`);
  git(repo, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-q", "-m", "add a submodule");
  const { worktree } = await worktreeChat("submodule project");
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toEqual({ state: "clean" });
});

test("a lane that does not own the worktree hears nothing on a clean tree and the reason on a dirty one", async () => {
  const { worktree } = await worktreeChat("not mine");
  expect(await commitLane(worktree, repo, "STATUS: DONE", { owned: false })).toEqual({ state: "clean" });
  await writeFile(join(worktree.checkout!, "theirs.txt"), "x\n");
  const before = tipOf(worktree);
  const result = await commitLane(worktree, repo, "STATUS: DONE", { owned: false });
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("did not start in a worktree Lanehouse made for it");
  expect(tipOf(worktree)).toBe(before);
});

test("the result counts deleted files too", async () => {
  const worktree = await laneWithChange("deletes");
  await rm(join(worktree.checkout!, "README.md"));
  expect(await commitLane(worktree, repo, "STATUS: DONE")).toMatchObject({ state: "committed", files: 2, added: 1, deleted: 1 });
});

test("a branch update git refuses is a checked no-commit, with git's reason", async () => {
  const worktree = await laneWithChange("ref refused");
  const before = tipOf(worktree);
  const hooks = join(dir, "hooks-refuse");
  await mkdir(hooks);
  await writeFile(join(hooks, "reference-transaction"), "#!/bin/sh\n[ \"$1\" = prepared ] && { echo nope >&2; exit 1; }\nexit 0\n", { mode: 0o755 });
  gitHooksForTests.hooksPath = hooks;
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).not.toBe("");
  expect(tipOf(worktree)).toBe(before);
});

test("every git call of the commit turns off automatic maintenance", async () => {
  const worktree = await laneWithChange("no maintenance");
  const calls: string[][] = [];
  gitHooksForTests.around = (args, when) => { if (when === "before") calls.push([...args]); };
  expect((await commitLane(worktree, repo, "STATUS: DONE")).state).toBe("committed");
  const writing = calls.filter((args) => ["add", "write-tree", "commit-tree", "update-ref"].some((name) => args.includes(name)));
  expect(writing.length).toBeGreaterThanOrEqual(3);
  for (const args of writing) expect(args.join(" ")).toContain("gc.auto=0 -c maintenance.auto=false");
});

test("the result counts the files and names the first new ones, escaped", async () => {
  const worktree = await laneWithChange("named files");
  for (const name of ["b.txt", "c.txt", "d\u202e.txt"]) await writeFile(join(worktree.checkout!, name), "x\n");
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result).toMatchObject({ state: "committed", files: 5, added: 4, names: ["b.txt", "c.txt", "d\\u{202E}.txt"] });
});

test("a NUL or line break in the STATUS line still commits, with the character escaped in the message", async () => {
  const worktree = await laneWithChange("nul message");
  const result = await commitLane(worktree, repo, "STATUS: DONE a\0b");
  expect(result.state).toBe("committed");
  expect(git(repo, "log", "-1", "--format=%s", tipOf(worktree))).toBe("STATUS: DONE a\\u{0}b");
});

test("ignored files are not committed", async () => {
  const worktree = await laneWithChange("ignored");
  await writeFile(join(worktree.checkout!, ".gitignore"), "secret.env\n");
  await writeFile(join(worktree.checkout!, "secret.env"), "TOKEN=x\n");
  expect((await commitLane(worktree, repo, "STATUS: DONE")).state).toBe("committed");
  const files = git(repo, "show", "--name-only", "--format=", tipOf(worktree)).split("\n").sort();
  expect(files).toEqual([".gitignore", "README.md", "new.txt"]);
});

test("a submodule in the lane's index is refused", async () => {
  const worktree = await laneWithChange("submodule");
  const checkout = worktree.checkout!;
  git(checkout, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},sub`);
  const before = tipOf(worktree);
  const result = await commitLane(worktree, repo, "STATUS: DONE");
  expect(result.state).toBe("refused");
  expect(reasonOf(result)).toContain("sub");
  expect(tipOf(worktree)).toBe(before);
});
