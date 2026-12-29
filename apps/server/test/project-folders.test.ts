import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, Command, ServerMessage } from "@lanehouse/contracts";
import { CommandService, type CommandOptions } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude } from "./fake-claude.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { WireClient, command } from "./wire-client.ts";

let scratch: string;
let parent: string;
let launch: Awaited<ReturnType<typeof startServer>> | undefined;
let ports: PortLease;
const peers = new Set<WireClient>();

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-projects-")));
  parent = join(scratch, "Projects");
  await mkdir(parent);
  ports = await reserveTestPorts();
  await boot();
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  launch = undefined;
  ports?.release();
  await rm(scratch, { recursive: true, force: true });
});

async function boot(options?: CommandOptions) {
  await launch?.stop();
  launch = await startServer({ stateDir: join(scratch, "state"), webRoot: scratch, ...ports.range,
    commands: { claude: new FakeClaude(), ...options } });
}

async function connect(signedIn = true) {
  const peer = signedIn ? await WireClient.page(launch!) : new WireClient(launch!);
  peers.add(peer);
  const welcome = await peer.open();
  await peer.snapshot();
  return { peer, welcome };
}

function create(root: string, launchId: string, confirmedRoot = root, id?: string) {
  return { ...command("session.open", { projectRoot: root, profile: "conversation", title: "Garden Notes" }, id),
    serverLaunchId: launchId, args: { projectRoot: root, profile: "conversation", title: "Garden Notes",
      workspace: { kind: "new_project", confirmedRoot } } } as Command;
}

async function probe(peer: WireClient, projectRoot: string) {
  peer.send({ type: "git.probe", projectRoot, probeId: crypto.randomUUID() } satisfies ClientMessage);
  return peer.take("git.probe.result");
}

test("signed-in page previews a missing folder without creating it, then starts a chat with a first commit", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden Notes");
  expect(welcome).toMatchObject({ projectHome: await realpath(homedir()) });
  expect(await probe(peer, root)).toMatchObject({ state: "missing", root });
  expect(existsSync(root)).toBe(false);
  const first = create(root, welcome.serverLaunchId);
  const opened = await peer.command(first);
  expect(opened).toMatchObject({ status: "applied", result: { projectRoot: root } });
  expect(opened.result?.sessionId).toBeDefined();
  expect(opened.result?.agentId).toBeDefined();
  const git = Bun.spawnSync(["git", "-C", root, "log", "-1", "--format=%s"]);
  expect(git.stdout.toString().trim()).toBe("Start project");
  expect(await probe(peer, root)).toMatchObject({ state: "repo", root });
  expect((await peer.command({ ...first, requestId: crypto.randomUUID() })).result).toEqual(opened.result);
  expect(await peer.command(create(root, welcome.serverLaunchId, root, first.commandId))).toMatchObject({ status: "applied" });
});

test("only the signed-in page on this launch can create within the workspace", async () => {
  await boot({ workspaceAllowed: ({ projectRoot }) => projectRoot.startsWith(parent + "/") });
  const { peer: launcher, welcome: launcherWelcome } = await connect(false);
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden Notes");
  expect(launcherWelcome).not.toHaveProperty("projectHome");
  expect(await launcher.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await peer.command(create(root, crypto.randomUUID()))).toMatchObject({ status: "rejected", code: "WRONG_LAUNCH" });
  const outside = join(scratch, "Outside");
  const link = join(parent, "Alias");
  await symlink(scratch, link);
  expect(await probe(peer, join(link, "Outside"))).toMatchObject({ state: "unavailable", reason: "forbidden" });
  expect(await peer.command(create(join(link, "Outside"), welcome.serverLaunchId, outside))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(existsSync(root)).toBe(false);
  expect(existsSync(outside)).toBe(false);
});

test("a launch-token socket gets no creation preview, and a dangling symlink is occupied", async () => {
  const { peer: launcher } = await connect(false);
  const { peer } = await connect();
  const root = join(parent, "Garden");
  expect(await probe(launcher, root)).toMatchObject({ state: "unavailable" });
  expect(await probe(peer, root)).toMatchObject({ state: "missing", root });
  const link = join(parent, "Alias");
  await symlink(root, link);
  expect(await probe(peer, link)).toMatchObject({ state: "unavailable", reason: "occupied" });
  expect(existsSync(root)).toBe(false);
});

test("a named-project preview refuses the existing state folder without changing ordinary folder probes", async () => {
  const { peer } = await connect();
  const state = join(scratch, "state");
  expect(await probe(peer, state)).toMatchObject({ state: "not_repo", root: state });
  peer.send({ type: "git.probe", projectRoot: state, probeId: crypto.randomUUID(), projectFolder: true });
  const preview = await peer.find((frame): frame is Extract<ServerMessage, { type: "git.probe.result" | "error" }> =>
    !(frame instanceof Uint8Array) && (frame.type === "git.probe.result" || frame.type === "error"));
  expect(preview).toMatchObject({ type: "git.probe.result", state: "unavailable", reason: "forbidden" });
});

function git(root: string, ...args: string[]) {
  const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: root, env });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString();
}

test("normal launch refuses project creation in its state, managed worktrees and Git metadata", async () => {
  const { peer, welcome } = await connect();
  const repo = join(parent, "Repo");
  await mkdir(repo);
  git(repo, "init", "-q", "--template=", "-b", "main");
  git(repo, "commit", "-qm", "Start", "--allow-empty", "--no-gpg-sign");
  const opened = await peer.command(command("session.open", { projectRoot: repo, profile: "conversation",
    workspace: { kind: "new_worktree" } }));
  expect(opened.status).toBe("applied");
  const checkout = git(repo, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))[1]!.slice(9);
  const state = join(scratch, "state");
  const metadata = join(repo, ".git");
  const alias = join(parent, "Alias");
  await symlink(metadata, alias);
  for (const [requested, actual] of [
    [state, state], [join(state, "worktrees"), join(state, "worktrees")],
    [checkout, checkout], [metadata, metadata], [alias, metadata],
  ] as const) {
    const path = join(requested, "Garden");
    const canonical = join(actual, "Garden");
    expect(await probe(peer, path)).toMatchObject({ state: "unavailable", reason: "forbidden" });
    expect(await peer.command(create(path, welcome.serverLaunchId, canonical))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    expect(existsSync(canonical)).toBe(false);
  }
});

test("a registered managed worktree stays protected even outside the state directory", async () => {
  await boot({ worktreesRoot: join(scratch, "checkouts") });
  const { peer, welcome } = await connect();
  git(parent, "init", "-q", "--template=", "-b", "main");
  git(parent, "commit", "-qm", "Start", "--allow-empty", "--no-gpg-sign");
  const opened = await peer.command(command("session.open", { projectRoot: parent, profile: "conversation",
    workspace: { kind: "new_worktree" } }));
  expect(opened.status).toBe("applied");
  const checkout = git(parent, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))[1]!.slice(9);
  const root = join(checkout, "Garden");
  expect(await probe(peer, root)).toMatchObject({ state: "unavailable", reason: "forbidden" });
  expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(existsSync(root)).toBe(false);
});

test("a new project inside an ordinary repository is allowed and carries a preview notice", async () => {
  const { peer, welcome } = await connect();
  git(parent, "init", "-q", "--template=", "-b", "main");
  const subfolder = join(parent, "Notes");
  await mkdir(subfolder);
  const root = join(subfolder, "Garden");
  expect(await probe(peer, root)).toMatchObject({ state: "missing", root, insideProject: true });
  expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "applied", result: { projectRoot: root } });
});

test("an unavailable conversation agent refuses before making the project folder", async () => {
  const fake = new FakeClaude();
  fake.sdkAvailable = false;
  await boot({ claude: fake });
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden");
  expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect(existsSync(root)).toBe(false);
});

test("an expired creation command is rejected before making a folder", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden");
  const expired = Bun.randomUUIDv7("hex", Date.now() - 25 * 60 * 60 * 1_000);
  expect(await peer.command(create(root, welcome.serverLaunchId, root, expired)))
    .toMatchObject({ status: "rejected", code: "COMMAND_ID_EXPIRED" });
  expect(existsSync(root)).toBe(false);
});

test("a full chat roster cannot leave a folder behind", async () => {
  const { peer, welcome } = await connect();
  for (let i = 0; i < 32; i++) {
    expect((await peer.command(command("session.open", { projectRoot: parent }))).status).toBe("applied");
  }
  const root = join(parent, "Garden");
  expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "rejected", code: "CAPACITY" });
  expect(existsSync(root)).toBe(false);
});

test("a full receipt table refuses before creating a project folder", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden");
  const receiptLimit = spyOn(StateStore.prototype, "admitReceipt").mockReturnValue({ time: Date.now(), full: true });
  try {
    expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "rejected", code: "CAPACITY" });
    expect(existsSync(root)).toBe(false);
  } finally {
    receiptLimit.mockRestore();
  }
});

test("an in-flight folder removal prevents creating a project within its claim", async () => {
  const directory = join(scratch, "claim-state");
  await mkdir(directory, { mode: 0o700 });
  const store = new StateStore(directory);
  const projection = new HolderProjection(store);
  const launchId = crypto.randomUUID();
  const service = new CommandService(store, projection, launchId, { claude: new FakeClaude() });
  // Hold the same claim as Remove worktree. An ordinary path isolates this guard from managed-folder protection.
  const release = service["claimFolder"](parent);
  const root = join(parent, "Garden");
  try {
    expect(release).toBeDefined();
    expect(await service.run(create(root, launchId), { canControl: () => false, signedInPage: true, isActive: () => true }))
      .toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    expect(existsSync(root)).toBe(false);
  } finally {
    release?.();
    projection.close();
    await service.close();
    store.close();
  }
});

test("creation follows a permitted parent link and refuses a changed preview", async () => {
  const { peer, welcome } = await connect();
  const link = join(scratch, "Alias");
  await symlink(parent, link);
  const alias = join(link, "Garden Notes");
  const root = join(parent, "Garden Notes");
  expect(await probe(peer, alias)).toMatchObject({ state: "missing", root });
  expect(await peer.command(create(alias, welcome.serverLaunchId, join(parent, "Elsewhere"))))
    .toMatchObject({ status: "rejected", code: "PROJECT_PATH_CHANGED" });
  expect(existsSync(root)).toBe(false);
  expect(await peer.command(create(alias, welcome.serverLaunchId, root))).toMatchObject({ status: "applied", result: { projectRoot: root } });
});

test("a file, folder or dangling link that appeared after preview is left alone", async () => {
  const { peer, welcome } = await connect();
  const file = join(parent, "Notes.md");
  const folder = join(parent, "Garden");
  const link = join(parent, "Alias");
  for (const target of [file, folder, link]) expect(await probe(peer, target)).toMatchObject({ state: "missing", root: target });
  await writeFile(file, "existing content");
  await mkdir(folder);
  await symlink(join(scratch, "Gone"), link);
  for (const target of [file, folder, link]) {
    expect(await peer.command(create(target, welcome.serverLaunchId)))
      .toMatchObject({ status: "rejected", code: "PROJECT_PATH_EXISTS" });
  }
  expect(await readFile(file, "utf8")).toBe("existing content");
  expect(existsSync(join(folder, ".git"))).toBe(false);
  expect(existsSync(join(scratch, "Gone"))).toBe(false);
});

test("two independent requests for one project yield one chat and an occupied path", async () => {
  const first = await connect();
  const second = await connect();
  const root = join(parent, "Garden");
  const results = await Promise.all([first.peer.command(create(root, first.welcome.serverLaunchId)),
    second.peer.command(create(root, second.welcome.serverLaunchId))]);
  expect(results.map(({ status }) => status).toSorted()).toEqual(["applied", "rejected"]);
  expect(results.find(({ status }) => status === "rejected")?.code).toBe("PROJECT_PATH_EXISTS");
});

test("two deliveries of the same create command get the same chat", async () => {
  const first = await connect();
  const second = await connect();
  const root = join(parent, "Garden");
  const frame = create(root, first.welcome.serverLaunchId);
  const [opened, retried] = await Promise.all([first.peer.command(frame),
    second.peer.command({ ...frame, requestId: crypto.randomUUID() })]);
  expect(opened.status).toBe("applied");
  expect(retried.result).toEqual(opened.result);
  expect(await second.peer.command(create(join(parent, "Elsewhere"), first.welcome.serverLaunchId, undefined, frame.commandId)))
    .toMatchObject({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
});

test("a page that disconnects after creating its folder can recover the refusal receipt", async () => {
  const stateDir = join(scratch, "receipt-state");
  await mkdir(stateDir, { mode: 0o700 });
  const store = new StateStore(stateDir);
  const launchId = crypto.randomUUID();
  const projection = new HolderProjection(store);
  const service = new CommandService(store, projection, launchId, { claude: new FakeClaude() });
  const root = join(parent, "Garden");
  const frame = create(root, launchId);
  const page = { canControl: () => false, signedInPage: true, isActive: () => !existsSync(root) };
  try {
    const first = await service.run(frame, page);
    expect(first).toEqual({ status: "rejected", code: "FORBIDDEN", result: { projectRoot: root } });
    expect(await service.run(frame, { ...page, isActive: () => true })).toEqual(first);
    expect(store.sessionCount()).toBe(0);
  } finally {
    projection.close();
    await service.close();
    store.close();
  }
});

test("name validation preserves Unicode spelling and uses the volume's collision rules", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Café Notes");
  const differingCase = join(parent, "CAFÉ NOTES");
  expect(await peer.command(create(join(parent, "-invalid"), welcome.serverLaunchId)))
    .toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "applied" });
  if (existsSync(differingCase)) {
    expect(await peer.command(create(differingCase, welcome.serverLaunchId)))
      .toMatchObject({ status: "rejected", code: "PROJECT_PATH_EXISTS" });
  } else {
    expect(await peer.command(create(differingCase, welcome.serverLaunchId))).toMatchObject({ status: "applied" });
  }
});

test("a Git setup failure leaves the newly created folder available for an explicit retry in New chat", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden");
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = scratch;
    expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({
      status: "rejected", code: "PROJECT_SETUP_FAILED", result: { projectRoot: root },
    });
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  expect(existsSync(root)).toBe(true);
  expect(await peer.command(command("session.open", { projectRoot: root, profile: "conversation" })))
    .toMatchObject({ status: "applied", result: { projectRoot: root } });
});

test("the initial commit uses the user's configured Git identity without running their hooks", async () => {
  const { peer, welcome } = await connect();
  const root = join(parent, "Garden");
  const gitHome = join(scratch, "git-home");
  const hooks = join(gitHome, "hooks");
  const marker = join(gitHome, "hook-ran");
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, "post-commit"), "#!/bin/sh\ntouch \"$HOME/hook-ran\"\n", { mode: 0o700 });
  await writeFile(join(gitHome, ".gitconfig"), `[user]\nname = Test User\nemail = test@example.invalid\n[core]\nhooksPath = ${hooks}\n[commit]\ngpgSign = true\n`);
  const savedHome = process.env.HOME;
  try {
    process.env.HOME = gitHome;
    expect(await peer.command(create(root, welcome.serverLaunchId))).toMatchObject({ status: "applied" });
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
  expect(existsSync(marker)).toBe(false);
  const result = Bun.spawnSync(["git", "-C", root, "log", "-1", "--format=%an <%ae>"]);
  expect(result.stdout.toString().trim()).toBe("Test User <test@example.invalid>");
});
