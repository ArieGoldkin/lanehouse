import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PushResponse, Worktree } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { cleanupPushDirectories, readPushPreview, runPush } from "../src/push.ts";
import { StateStore } from "../src/store.ts";

const realGit = Bun.which("git")!;
const github = "ssh://git@github.com/example/repo.git";
const githubHttp = "https://github.com/example/repo.git";
const gitlab = "ssh://git@gitlab.com/example/group/repo.git";
const form = { title: "-n A title", description: "First paragraph.\n\nSecond paragraph.", draft: true };

let dir: string;
let root: string;
let remote: string;
let stateDirectory: string;
let environment: Record<string, string>;
let worktree: Worktree;
let commit: string;
let calls: string;

function git(cwd: string, ...args: string[]) {
  const { stdout, stderr, exitCode } = Bun.spawnSync([realGit, ...args], { cwd, env: { HOME: dir, PATH: process.env.PATH! } });
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
}

const preview = () => readPushPreview(worktree, root, stateDirectory, undefined, undefined, environment);
const push = async (expected?: Awaited<ReturnType<typeof preview>>, signal = AbortSignal.timeout(15_000)) =>
  runPush({ worktree, projectRoot: root, stateDirectory, environment, form, expected: expected ?? await preview(), signal });

beforeEach(async () => {
  const fixtures = join(import.meta.dir, "../../../.develop");
  await mkdir(fixtures, { recursive: true });
  dir = await realpath(await mkdtemp(join(fixtures, "push-test-")));
  root = join(dir, "repo");
  remote = join(dir, "remote");
  const checkout = join(dir, "lane");
  stateDirectory = join(dir, "state");
  calls = join(dir, "calls");
  await mkdir(stateDirectory, { mode: 0o700 });
  await mkdir(join(dir, "bin"));
  await writeFile(calls, "");
  git(dir, "init", "-q", "-b", "main", root);
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  git(dir, "clone", "-q", "--bare", "--", root, remote);
  git(root, "remote", "add", "origin", github);
  git(root, "worktree", "add", "-qb", "lane/notes", checkout);
  await writeFile(join(checkout, "notes.md"), "one\n");
  git(checkout, "add", "notes.md");
  git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Notes");
  commit = git(checkout, "rev-parse", "HEAD");
  worktree = { root: checkout, checkout, branch: "lane/notes", baseRef: "main", id: "lane", projectId: "project",
    origin: "lanehouse", state: "ready" };
  environment = { HOME: dir, PATH: join(dir, "bin") + ":" + process.env.PATH };
  const fixture = join(dir, "transport.ts");
  await writeFile(join(dir, "bin", "git"),
    "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " --no-env-file " + JSON.stringify(fixture) + ' "$@"\n', { mode: 0o700 });
  await writeFile(join(dir, "bin", "gh"), '#!/bin/sh\nprintf "gh\\n" >> ' + JSON.stringify(calls) + "\nexit 98\n", { mode: 0o700 });
  await writeFile(fixture,
    "import { appendFileSync, existsSync, statSync } from 'node:fs';\n" +
    "import { spawn } from 'node:child_process';\n" +
    "const [git, path, output, fixture, addresses] = " + JSON.stringify([realGit, remote, calls, dir, [github, githubHttp, gitlab]]) + ";\n" +
    "const args = Bun.argv.slice(2);\n" +
    "if (existsSync(fixture + '/check-graph') && args.some((arg) => ['merge-base', 'rev-list', 'cat-file'].includes(arg)) && !args.includes('core.commitGraph=false')) process.exit(96);\n" +
    "const index = args.findIndex((arg, i) => i > 0 && args[i-1] !== '-c' && (arg === 'push' || arg === 'ls-remote'));\n" +
    "const operation = args[index];\n" +
    "if (args.includes('--name-only') && args.includes('log') && existsSync(fixture + '/cut-names')) {\n" +
    "  await new Promise((done) => process.stdout.write('first.key\\0' + 'ordinary.md\\0'.repeat(400_000), done));\n" +
    "  process.exit(0);\n" +
    "}\n" +
    "if (operation && !args.includes('--get-url')) {\n" +
    "  const address = args.findIndex((value, i) => i > index && addresses.includes(value));\n" +
    "  if (address < 0) process.exit(97);\n" +
    "  appendFileSync(output, JSON.stringify(args.slice(index)) + '\\n');\n" +
    "  if (existsSync(fixture + '/check-http')) {\n" +
    "    const checked = Bun.spawnSync([git, ...args.slice(0, index), 'config', '--local', '--bool', 'http.sslVerify'], { env: process.env });\n" +
    "    if (checked.exitCode !== 0 || checked.stdout.toString() !== 'true\\n') process.exit(92);\n" +
    "  }\n" +
    "  if (args[address].startsWith('https:') && existsSync(fixture + '/use-helper')) {\n" +
    "    if ((statSync('config').mode & 511) !== 384 || args.some(arg => arg.includes('fixture-helper'))) process.exit(95);\n" +
    "    const checked = Bun.spawnSync([git, ...args.slice(0, index), 'config', '--local', '--null', '--get-all', 'credential.https://github.com.helper'], { env: process.env });\n" +
    "    if (checked.stdout.toString() !== '\\0!fixture-helper selected\\0') process.exit(95);\n" +
    "    const login = Bun.spawnSync([git, ...args.slice(0, index), 'credential', 'reject'], { stdin: new TextEncoder().encode('url=' + args[address] + '\\n\\n'), env: process.env });\n" +
    "    if (login.exitCode !== 0) process.exit(94);\n" +
    "  }\n" +
    "  if (operation === 'ls-remote' && existsSync(fixture + '/edit-config'))\n" +
    "    appendFileSync(fixture + '/repo/.git/config', '\\n[push]\\n\\tfollowTags = true\\n');\n" +
    "  if (operation === 'push' && existsSync(fixture + '/branch-reappears'))\n" +
    "    if (Bun.spawnSync([git, '-C', path, 'branch', 'lane/notes', 'main']).exitCode !== 0) process.exit(93);\n" +
    "  if (operation === 'push' && existsSync(fixture + '/wait')) {\n" +
    "    const child = spawn('/bin/sh', ['-c', 'i=0; while [ $i -lt 400 ]; do echo x >> \"$0\"; i=$((i+1)); /bin/sleep 0.05; done', fixture + '/beat'], { detached: false });\n" +
    "    appendFileSync(fixture + '/child', String(child.pid));\n" +
    "    child.once('exit', (code) => process.exit(code ?? 1));\n" +
    "    await new Promise(() => {});\n" +
    "  }\n" +
    "  args[address] = path;\n" +
    "  if (operation === 'ls-remote' && existsSync(fixture + '/cut')) {\n" +
    "    const tip = Bun.spawnSync([git, '-C', path, 'rev-parse', 'HEAD']).stdout.toString().trim();\n" +
    "    console.log('ref: refs/heads/main\\tHEAD\\n' + tip + '\\tHEAD\\n' + tip + '\\trefs/heads/main');\n" +
    "    console.log((tip + '\\trefs/pull/123/head\\n').repeat(100_000));\n" +
    "    process.exit(0);\n" +
    "  }\n" +
    "}\n" +
    "const child = Bun.spawn([git, ...args], { env: { ...process.env, ...(operation ? { GIT_ALLOW_PROTOCOL: 'file' } : {}) }, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });\n" +
    "process.exit(await child.exited);\n");
}, 25_000);

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type ShownPush = Extract<PushResponse, { state: "preview" }>;

function pushService() {
  const store = new StateStore(stateDirectory);
  const holder = new HolderProjection(store);
  const service = new CommandService(store, holder, crypto.randomUUID(), { pushEnvironment: environment });
  const [projectId, worktreeId, sessionId, laneId, turnId] = Array.from({ length: 5 }, () => crypto.randomUUID()) as
    [string, string, string, string, string];
  const observedAt = new Date().toISOString();
  store.write(() => {
    store.put({ entity: "project", value: { id: projectId, root } });
    store.put({ entity: "worktree", value: { ...worktree, id: worktreeId, projectId } });
    store.put({ entity: "session", value: { id: sessionId, projectId, worktreeId, title: "Fixture lane", createdAt: observedAt, updatedAt: observedAt } });
    store.put({ entity: "agent", value: { id: laneId, sessionId, worktreeId, role: "build", profile: "conversation",
      mode: "protocol", capabilities: [], status: { value: "ready", source: "protocol", observedAt } } });
  });
  const facts = spyOn(store.lanes, "facts").mockReturnValue({ closed: false, stopped: false, pending: false,
    turnId, outcome: "completed", report: { turnId, kind: "DONE" } });
  const frame = { type: "worktree.push", projectId, worktreeId, laneId } as const;
  const signal = new AbortController().signal;
  return {
    service,
    async preview(): Promise<ShownPush> {
      const answer = await service.worktreePush({ ...frame, action: "preview", requestId: crypto.randomUUID() }, "page", signal, () => {});
      if (answer.state !== "preview") throw new Error("Expected a push preview");
      return answer;
    },
    send(action: "confirm" | "check", { previewId, commit, target }: ShownPush, fields = form) {
      return service.worktreePush({ ...frame, action, requestId: crypto.randomUUID(), previewId, commit, target, form: fields }, "page", signal, () => {});
    },
    async close() {
      facts.mockRestore();
      await service.close();
      holder.close();
      store.close();
    },
  };
}

for (const [host, address, requestPath] of [
  ["GitHub", github, "/compare/main...lane%2Fnotes"],
  ["GitLab", gitlab, "/-/merge_requests/new"],
] as const) {
  test(`G1: ${host} branch update keeps the link to open a request`, async () => {
    git(root, "remote", "set-url", "origin", address);
    git(remote, "config", "receive.advertisePushOptions", "true");
    const lane = pushService();
    try {
      expect(await lane.send("confirm", await lane.preview())).toMatchObject({ state: "pushed", url: expect.stringContaining(requestPath) });
      git(worktree.root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Follow up", "--allow-empty");
      const shown = await lane.preview();
      expect(shown.update).toBe(1);
      await writeFile(calls, "");
      expect(await lane.send("confirm", shown)).toMatchObject({ state: "pushed", url: expect.stringContaining(requestPath) });
      const updateCalls = await readFile(calls, "utf8");
      expect(updateCalls).not.toContain("merge_request.create");
      expect(git(remote, "rev-parse", "refs/heads/lane/notes")).toBe(shown.commit);
    } finally { await lane.close(); }
  }, 45_000);
}

test("G2: a long confirmation and a long check each renew the same push preview", async () => {
  const lane = pushService();
  let now = performance.now();
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    const shown = await lane.preview();
    const fields = { ...form, title: "Kept title", description: "Kept description" };
    const expected = { state: "pushed", url: expect.stringContaining("title=Kept+title&body=Kept+description") };
    now += 299_999;
    const confirmation = lane.send("confirm", shown, fields);
    now += 1_000;
    expect(await confirmation).toMatchObject(expected);
    now += 299_999;
    const check = lane.send("check", shown, fields);
    now += 1_000;
    expect(await check).toMatchObject(expected);
    expect(await lane.send("check", shown, fields)).toMatchObject(expected);
  } finally {
    clock.mockRestore();
    await lane.close();
  }
}, 45_000);

test("G3a: worktreePush never creates a GitLab request when the preview hid its form", async () => {
  git(root, "remote", "set-url", "origin", gitlab);
  git(remote, "config", "receive.advertisePushOptions", "true");
  const lane = pushService();
  const lookup = spyOn(lane.service.requests, "existing").mockReturnValueOnce({
    number: 42, url: "https://gitlab.com/example/group/repo/-/merge_requests/42",
  });
  try {
    const shown = await lane.preview();
    expect(shown.existingRequest?.number).toBe(42);
    const answer = await lane.send("confirm", shown);
    expect(await readFile(calls, "utf8")).not.toContain("merge_request.create");
    expect(answer).toEqual({ state: "pushed" });
  } finally {
    lookup.mockRestore();
    await lane.close();
  }
}, 25_000);

test("preview is offline and the exact approved commit goes once to the bare repository", async () => {
  const expected = await preview();
  expect(expected).toMatchObject({ address: github, branch: "lane/notes", target: "main", commit, title: "Notes",
    commits: 1, files: 1, added: 1, deleted: 0, fileList: [{ path: "notes.md", added: 1, deleted: 0 }] });
  expect(await readFile(calls, "utf8")).toBe("");
  expect(await push(expected)).toMatchObject({ state: "pushed", url: expect.stringContaining("compare/main...lane%2Fnotes") });
  expect(await push(expected)).toMatchObject({ state: "pushed" });
  expect(git(remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/lane/notes")).toBe("refs/heads/lane/notes " + commit);
  const actions = (await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  expect(actions.map((args) => args[0])).toEqual(["ls-remote", "push", "ls-remote"]);
  expect(actions[1].at(-1)).toBe(commit + ":refs/heads/lane/notes");
}, 25_000);

test("a conditional personal rewrite is resolved offline and an address change invalidates confirmation", async () => {
  git(root, "remote", "set-url", "origin", "review:example/repo.git");
  await writeFile(join(dir, ".gitconfig"), '[includeIf "gitdir:' + root + '/.git/"]\n\tpath = rewrite.inc\n');
  const config = join(dir, "rewrite.inc");
  await writeFile(config, '[url "ssh://git@github.com/"]\n\tinsteadOf = review:\n');
  const expected = await preview();
  expect(expected.address).toBe(github);
  expect(await readFile(calls, "utf8")).toBe("");
  expect(await push(expected)).toMatchObject({ state: "pushed" });
  await writeFile(calls, "");
  await writeFile(config, '[url "ssh://git@gitlab.com/"]\n\tinsteadOf = review:\n');
  expect(await push(expected)).toMatchObject({ state: "refused" });
  git(root, "config", "url.ssh://git@github.com/.insteadOf", "review:");
  await expect(preview()).rejects.toThrow(/url\.\*\.insteadof/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("included repository credentials are refused by key and source without printing values", async () => {
  await writeFile(join(root, ".git", "included"), "[credential]\n\thelper = never-shown\n");
  await appendFile(join(root, ".git", "config"), "[include]\n\tpath = included\n");
  await expect(preview()).rejects.toThrow(/credential\.helper.*included/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("the private repository can read another alternate reached from the source object directory", async () => {
  const base = join(dir, "objects");
  await mkdir(base);
  const parent = git(worktree.root, "rev-parse", "HEAD^");
  const [bucket, suffix] = [parent.slice(0, 2), parent.slice(2)];
  await mkdir(join(base, bucket));
  await rename(join(root, ".git", "objects", bucket, suffix), join(base, bucket, suffix));
  await writeFile(join(root, ".git", "objects", "info", "alternates"), base + "\n");
  expect(await push()).toMatchObject({ state: "pushed" });
}, 25_000);

test("HTTPS addresses with a login are refused without repeating the login", async () => {
  git(root, "remote", "set-url", "origin", "https://private-looking-text@github.com/example/repo.git");
  await expect(preview()).rejects.toThrow(/^The Git origin must use SSH or HTTPS without an embedded HTTPS login\.$/u);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("the reviewed project helper resets the personal list and reaches Git through private config", async () => {
  git(root, "remote", "set-url", "origin", githubHttp);
  await writeFile(join(dir, ".gitconfig"), '[credential]\n\thelper = !fixture-helper obsolete\n');
  git(root, "config", "--add", "credential.https://github.com.helper", "");
  git(root, "config", "--add", "credential.https://github.com.helper", "!fixture-helper selected");
  await writeFile(join(dir, "use-helper"), "");
  environment.GH_CONFIG_DIR = join(dir, "fixture account");
  environment.FIXTURE_EXTRA = "not forwarded";
  await writeFile(join(dir, "bin", "fixture-helper"),
    "#!/bin/sh\nprintf '%s\\n' \"$1 $2|$GH_CONFIG_DIR|${FIXTURE_EXTRA-unset}\" >> " + JSON.stringify(join(dir, "helper-calls")) + "\n", { mode: 0o700 });
  const expected = await preview();
  expect(expected.login?.[expected.loginPrimary ?? -1]?.value).toBe("!fixture-helper selected");
  expect(expected.loginMore).toBe(1);
  expect(expected).toMatchObject({ login: expect.arrayContaining([
    expect.objectContaining({ key: "credential.https://github.com.helper", value: "!fixture-helper selected" }),
    expect.objectContaining({ key: "credential.https://github.com.helper", value: "" }),
  ]) });
  expect(await Bun.file(join(dir, "helper-calls")).exists()).toBe(false);
  expect(await push(expected)).toMatchObject({ state: "pushed" });
  expect(await readFile(join(dir, "helper-calls"), "utf8")).toBe(("selected erase|" + environment.GH_CONFIG_DIR + "|unset\n").repeat(2));
}, 25_000);

test("a project askpass setting is shown and a change invalidates confirmation", async () => {
  git(root, "remote", "set-url", "origin", githubHttp);
  git(root, "config", "core.askPass", "/usr/bin/true");
  const expected = await preview();
  expect(expected.login).toContainEqual(expect.objectContaining({ key: "core.askpass", value: "/usr/bin/true" }));
  git(root, "config", "core.askPass", "/usr/bin/false");
  expect(await push(expected)).toMatchObject({ state: "refused", detail: expect.stringMatching(/login.*changed/iu) });
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("worktree login settings and personal includes in a lane folder are refused", async () => {
  git(root, "config", "extensions.worktreeConfig", "true");
  git(worktree.root, "config", "--worktree", "core.askPass", "/usr/bin/true");
  await expect(preview()).rejects.toThrow(/core\.askpass.*config\.worktree/u);
  git(worktree.root, "config", "--worktree", "--unset", "core.askPass");
  await writeFile(join(dir, ".gitconfig"), "[include]\n\tpath = " + join(worktree.root, "login.inc") + "\n");
  await writeFile(join(worktree.root, "login.inc"), "[core]\n\taskPass = /usr/bin/true\n");
  await expect(preview()).rejects.toThrow(/core\.askpass.*login\.inc/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("an SSH setting that depends on the checkout's working directory is refused", async () => {
  git(root, "config", "core.sshCommand", "ssh -F connection.conf");
  await expect(preview()).rejects.toThrow(/core\.sshcommand.*relative/iu);
  git(root, "config", "core.sshCommand", "ssh -o IdentityAgent=relative.sock");
  await expect(preview()).rejects.toThrow(/core\.sshcommand.*relative/iu);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("a login executable cannot be planted in the shared temp directory after review", async () => {
  git(root, "config", "core.sshCommand", join("/tmp", "lanehouse-fixture-" + crypto.randomUUID(), "ssh"));
  await expect(preview()).rejects.toThrow(/core\.sshcommand.*lane-writable/iu);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("a secret-looking login is refused by key without disclosing its value", async () => {
  git(root, "remote", "set-url", "origin", githubHttp);
  const marker = crypto.randomUUID();
  git(root, "config", "credential.helper", ["fixture-helper --token", marker].join("="));
  let refusal = "";
  try { await preview(); } catch (error) { refusal = String(error); }
  expect(refusal).toContain("credential.helper");
  expect(refusal).toContain("appears to contain a secret");
  expect(refusal).not.toContain(marker);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("a trusted conditional HTTP setting is copied into the private Git config", async () => {
  git(root, "remote", "set-url", "origin", githubHttp);
  await writeFile(join(dir, ".gitconfig"), '[includeIf "gitdir:' + root + '/.git/"]\n\tpath = personal.inc\n');
  await writeFile(join(dir, "personal.inc"), "[http]\n\tsslVerify\n");
  await writeFile(join(dir, "check-http"), "");
  expect(await push()).toMatchObject({ state: "pushed" });
}, 25_000);

test("an HTTP setting in the project root of a linked worktree is refused", async () => {
  const project = join(dir, "linked-project");
  git(root, "worktree", "add", "-qb", "fixture-project", project);
  root = project;
  await writeFile(join(dir, ".gitconfig"), "[include]\n\tpath = " + join(root, "transport.inc") + "\n");
  for (const [key, value] of [["proxy", "http://proxy.example.invalid"], ["sslVerify", "true"]]) {
    await writeFile(join(root, "transport.inc"), "[http]\n\t" + key + " = " + value + "\n");
    await expect(preview()).rejects.toThrow(new RegExp("http\\." + key + ".*transport\\.inc.*outside trusted config", "iu"));
  }
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("the Login row shows only the effective SSH command", async () => {
  await writeFile(join(dir, ".gitconfig"), "[core]\n\tsshCommand = fixture-personal-ssh\n");
  git(root, "config", "--add", "core.sshCommand", "fixture-old-ssh");
  git(root, "config", "--add", "core.sshCommand", "fixture-project-ssh");
  expect((await preview()).login?.map(({ value }) => value)).toEqual(["fixture-project-ssh"]);
}, 25_000);

test("a displayed comparison based on a local-only target tip is refreshed before consent can send", async () => {
  const hostBase = git(remote, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", commit);
  await writeFile(join(dir, "check-graph"), "");
  const local = await preview();
  expect(local.commits).toBe(0);
  const result = await push(local);
  expect(result).toMatchObject({ state: "refused", detail: expect.stringMatching(/target.*moved/iu),
    review: { baseCommit: hostBase, commits: 1, files: 1, fileList: [{ path: "notes.md", added: 1, deleted: 0 }] } });
  expect((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)[0])).toEqual(["ls-remote"]);
  expect(await push(Reflect.get(result, "review"))).toMatchObject({ state: "pushed" });
}, 25_000);

test("a remote target object that has not been fetched refuses the send", async () => {
  const original = git(remote, "rev-parse", "HEAD");
  const next = git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", original + "^{tree}", "-p", original, "-m", "remote target moved");
  git(remote, "update-ref", "refs/heads/main", next);
  expect(await push()).toMatchObject({ state: "refused", detail: expect.stringMatching(/fetch/iu) });
  expect((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)[0])).toEqual(["ls-remote"]);
}, 25_000);

test("a fetched target with unrelated history can still show a new comparison before consent", async () => {
  const expected = await preview();
  const unrelated = git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", expected.baseCommit + "^{tree}", "-m", "new target history");
  git(remote, "fetch", "--quiet", "--", root, unrelated);
  git(remote, "update-ref", "refs/heads/main", unrelated);
  expect(await push(expected)).toMatchObject({ state: "refused", detail: expect.stringMatching(/target.*moved/iu),
    review: { baseCommit: unrelated, commits: 2, files: 1, fileList: [{ path: "notes.md", added: 1, deleted: 0 }] } });
  expect((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)[0])).toEqual(["ls-remote"]);
}, 25_000);

test("an address with a Unicode hostname is refused before URL normalisation", async () => {
  git(root, "remote", "set-url", "origin", "https://gitlab.ｅxample.invalid/example/repo.git");
  await expect(preview()).rejects.toThrow(/ASCII/u);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("the changed target recount uses the merge base when one exists", async () => {
  const expected = await preview();
  git(root, "switch", "-qc", "host-topic");
  await writeFile(join(root, "colleague.md"), "one\ntwo\nthree\n");
  git(root, "add", "colleague.md");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "colleague");
  const moved = git(root, "rev-parse", "HEAD");
  git(remote, "fetch", "--quiet", "--", root, moved);
  git(remote, "update-ref", "refs/heads/main", moved);
  git(root, "update-ref", "refs/remotes/origin/main", commit);
  const stale = await preview();
  expect(stale.baseCommit).not.toBe(expected.baseCommit);
  expect(await push(stale)).toMatchObject({ review: { files: 1, fileList: [{ path: "notes.md", added: 1, deleted: 0 }] } });
}, 25_000);

test("a secret-looking personal transport setting is refused without its value", async () => {
  await writeFile(join(dir, ".gitconfig"), '[includeIf "gitdir:' + root + '/.git/"]\n\tpath = transport.inc\n');
  const expected = await preview();
  const marker = crypto.randomUUID();
  git(root, "config", "--file", join(dir, "transport.inc"), "http.extraHeader", "Authorization: " + marker);
  const { state, detail } = await push(expected);
  expect(state).toBe("refused");
  expect(detail).toMatch(/http\.extraheader.*transport\.inc.*secret/u);
  expect(detail).not.toContain(marker);
  expect(await readFile(calls, "utf8")).toBe("");
});

test("a cut credential listing keeps its completed filename records", async () => {
  await writeFile(join(dir, "cut-names"), "");
  expect(await preview()).toMatchObject({ credentials: ["first.key"], incomplete: true });
}, 25_000);

test("a partial or shallow object store refuses before contacting the host", async () => {
  git(root, "config", "extensions.partialClone", "origin");
  await expect(preview()).rejects.toThrow(/partial Git repository/u);
  git(root, "config", "--unset", "extensions.partialClone");
  await writeFile(join(root, ".git", "shallow"), git(root, "rev-parse", "HEAD") + "\n");
  await expect(preview()).rejects.toThrow(/Shallow/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("a SHA-256 repository is refused plainly at the local preview", async () => {
  const shaRepo = join(dir, "sha256");
  const shaCheckout = join(dir, "sha256-lane");
  git(dir, "init", "-q", "--object-format=sha256", "-b", "main", shaRepo);
  git(shaRepo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
  git(shaRepo, "remote", "add", "origin", github);
  git(shaRepo, "worktree", "add", "-qb", "lane/notes", shaCheckout);
  await expect(readPushPreview({ ...worktree, root: shaCheckout, checkout: shaCheckout }, shaRepo, stateDirectory,
    undefined, undefined, environment)).rejects.toThrow(/SHA-256/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("committed LFS attributes refuse even when the only filter is personal", async () => {
  const path = join(worktree.root, ".gitattributes");
  await writeFile(join(dir, ".gitconfig"), '[filter "lfs"]\n\tclean = /usr/bin/false\n');
  await writeFile(path, "*.bin filter=lfs diff=lfs\n");
  git(worktree.root, "add", ".gitattributes");
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "LFS settings");
  await expect(preview()).rejects.toThrow(/Git LFS/u);
  git(worktree.root, "rm", "--", ".gitattributes");
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Removed LFS settings");
  await expect(preview()).rejects.toThrow(/Git LFS/u);
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("the credential-name warning includes an environment filename removed in a later commit", async () => {
  await writeFile(join(worktree.root, ".env.fixture"), "synthetic fixture\n");
  git(worktree.root, "add", ".env.fixture");
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "temporary name");
  git(worktree.root, "rm", "--", ".env.fixture");
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "delete name");
  expect(await preview()).toMatchObject({ commits: 3, files: 1, credentials: [".env.fixture"] });
  expect(await readFile(calls, "utf8")).toBe("");
}, 25_000);

test("the actual remote default branch and a divergent remote tip cannot be pushed", async () => {
  const expected = await preview();
  await expect(readPushPreview(worktree, root, stateDirectory, worktree.branch, undefined, environment)).rejects.toThrow(/target branch/u);
  const original = git(remote, "rev-parse", "HEAD");
  git(remote, "update-ref", "refs/heads/lane/notes", original);
  git(remote, "symbolic-ref", "HEAD", "refs/heads/lane/notes");
  expect(await push(expected)).toMatchObject({ state: "refused", detail: expect.stringContaining("default branch") });
  git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  const divergent = git(remote, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit-tree", original + "^{tree}", "-p", original, "-m", "ahead from somewhere else");
  git(remote, "update-ref", "refs/heads/lane/notes", divergent);
  expect(await push(expected)).toMatchObject({ state: "moved" });
  expect(git(remote, "rev-parse", "refs/heads/lane/notes")).toEqual(divergent);
}, 25_000);

test("an already pushed tip identifies one request, and gives the creation page for an ambiguous match", async () => {
  const expected = await preview();
  expect(await push(expected)).toMatchObject({ state: "pushed" });
  git(remote, "update-ref", "refs/pull/12/head", commit);
  expect(await push(expected)).toEqual({ state: "pushed", request: 12, url: "https://github.com/example/repo/pull/12" });
  git(remote, "update-ref", "refs/pull/13/head", commit);
  expect(await push(expected)).toMatchObject({ state: "pushed", url: expect.stringContaining("/compare/") });
  expect((await readFile(calls, "utf8")).match(/"push"/gu)).toHaveLength(1);
  git(remote, "update-ref", "-d", "refs/pull/13/head");
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "Follow-up notes");
  const advanced = await push();
  expect(advanced.state).toBe("pushed");
  expect(advanced.request).toBe(12);
  expect(advanced.url).toBe("https://github.com/example/repo/pull/12");
}, 25_000);

test("the GitLab draft options stay in their argv entries and the returned request stays on the project", async () => {
  git(root, "remote", "set-url", "origin", gitlab);
  git(remote, "config", "receive.advertisePushOptions", "true");
  const hook = join(remote, "hooks", "post-receive");
  await writeFile(hook, "#!/bin/sh\nprintf '%s\\n' 'https://example.invalid/a/-/merge_requests/88' 'https://gitlab.com/example/group/repo/-/merge_requests/21'\n", { mode: 0o700 });
  expect(await push()).toEqual({ state: "pushed", url: "https://gitlab.com/example/group/repo/-/merge_requests/21", request: 21, opened: true });
  const last = JSON.parse((await readFile(calls, "utf8")).trim().split("\n").at(-1)!);
  expect(last).toContain("--push-option=merge_request.title=-n A title");
  expect(last).toContain("--push-option=merge_request.description=First paragraph. Second paragraph.");
  expect(last).toContain("--push-option=merge_request.draft");
}, 25_000);

test("GitLab push options send slash-prefixed title and description as plain text", async () => {
  git(root, "remote", "set-url", "origin", gitlab);
  git(remote, "config", "receive.advertisePushOptions", "true");
  const expected = await preview();
  const text = { title: " /fixture title", description: " /fixture body\\n/fixture next" };
  expect(await runPush({ worktree, projectRoot: root, stateDirectory, expected, environment, form: text,
    signal: AbortSignal.timeout(15_000) })).toMatchObject({ state: "pushed" });
  const last = JSON.parse((await readFile(calls, "utf8")).trim().split("\n").at(-1)!);
  expect(last).toContain("--push-option=merge_request.title=Text: /fixture title");
  expect(last).toContain("--push-option=merge_request.description=Text: /fixture body /fixture next");
}, 25_000);

for (const [reason, allowCreate, existing] of [["the preview hid creation", false, undefined], ["a fresh read found an open request", true, 42]] as const) {
  test(`GitLab pushes without creating or saving a request number when ${reason}`, async () => {
    git(root, "remote", "set-url", "origin", gitlab);
    const expected = await preview();
    expect(await runPush({ worktree, projectRoot: root, stateDirectory, expected, environment, form,
      allowCreate, existingRequest: () => existing, signal: AbortSignal.timeout(15_000) })).toEqual({ state: "pushed" });
    expect(await readFile(calls, "utf8")).not.toContain("merge_request.create");
  }, 25_000);
}

test("cancellation ends the spawned process group and the remote can be checked", async () => {
  const expected = await preview();
  await writeFile(join(dir, "wait"), "");
  const controller = new AbortController();
  const pending = push(expected, controller.signal);
  const limit = performance.now() + 10_000;
  const childFile = Bun.file(join(dir, "child"));
  try {
    while (!(await childFile.exists()) && performance.now() < limit) await Bun.sleep(25);
    // Its output, not its process entry: a killed grandchild can stay listed where nothing collects it.
    const beat = join(dir, "beat");
    while (!(await Bun.file(beat).exists()) && performance.now() < limit) await Bun.sleep(25);
    expect(await Bun.file(beat).exists()).toBe(true);
    controller.abort();
    expect(await pending).toMatchObject({ state: "unknown" });
    const size = async () => (await readFile(beat)).length;
    let before = await size();
    const closed = performance.now() + 3_000;
    for (;;) {
      await Bun.sleep(500);
      const now = await size();
      if (now === before || performance.now() > closed) { expect(now).toBe(before); break; }
      before = now;
    }
    expect(await runPush({ worktree, projectRoot: root, stateDirectory, expected, environment, form,
      signal: AbortSignal.timeout(10_000), checkOnly: true })).toMatchObject({ state: "not_pushed" });
  } finally {
    controller.abort();
    await pending;
  }
}, 25_000);

test("a cut ref list with no known lane tip cannot authorize a new branch", async () => {
  await writeFile(join(dir, "cut"), "");
  expect(await push()).toMatchObject({ state: "refused" });
  expect((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)[0])).toEqual(["ls-remote"]);
}, 25_000);

test("a previously sent branch missing from a complete listing is reported as stale", async () => {
  const expected = await preview();
  const options = { worktree, projectRoot: root, stateDirectory, expected, environment, form, updateOnly: true };
  const declined = await runPush({ ...options, signal: AbortSignal.timeout(10_000) });
  expect(declined).toMatchObject({
    state: "refused", stale: true, detail: expect.stringMatching(/create.*again/iu), review: { recreate: true },
  });
  expect(await runPush({ ...options, signal: AbortSignal.timeout(10_000), checkOnly: true })).toMatchObject({ state: "not_pushed", stale: true });
  expect((await readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line)[0])).toEqual(["ls-remote", "ls-remote"]);
  await writeFile(join(dir, "branch-reappears"), "");
  expect((await push(declined.review)).state).not.toBe("pushed");
  expect(git(remote, "rev-parse", "refs/heads/lane/notes")).toBe(expected.baseCommit);
  git(remote, "update-ref", "-d", "refs/heads/lane/notes");
  await rm(join(dir, "branch-reappears"));
  expect(await push(declined.review)).toMatchObject({ state: "pushed" });
  expect(git(remote, "rev-parse", "refs/heads/lane/notes")).toBe(commit);
}, 25_000);

test("startup cleanup removes only reserved scratch directories", async () => {
  const parent = join(stateDirectory, "push-git");
  await mkdir(join(parent, "push-orphan"), { recursive: true, mode: 0o700 });
  await writeFile(join(parent, "push-orphan", "HEAD"), "stale setup");
  await writeFile(join(parent, "keep"), "keep");
  await cleanupPushDirectories(stateDirectory);
  expect(await readFile(join(parent, "keep"), "utf8")).toBe("keep");
  expect(await Bun.file(join(parent, "push-orphan", "HEAD")).exists()).toBe(false);
});

test("a config edit at the transport handoff cannot add another ref to the push", async () => {
  const expected = await preview();
  git(worktree.root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-am", "extra", "outside-confirmation");
  await writeFile(join(dir, "edit-config"), "");
  expect(await push(expected)).toMatchObject({ state: "pushed" });
  expect(git(remote, "tag", "--list")).toBe("");
  await expect(preview()).rejects.toThrow(/push\.followtags/iu);
}, 25_000);
