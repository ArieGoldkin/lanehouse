import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, Command } from "@lanehouse/contracts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { startServer } from "../src/server.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude } from "./fake-claude.ts";
import { reserveTestPorts } from "./ports.ts";
import { WireClient, command } from "./wire-client.ts";

let scratch: string;
let parent: string;
let launch: Awaited<ReturnType<typeof startServer>> | undefined;
let releasePorts: (() => void) | undefined;
const peers = new Set<WireClient>();

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-projects-")));
  parent = join(scratch, "Projects");
  await mkdir(parent);
  const ports = await reserveTestPorts();
  releasePorts = ports.release;
  launch = await startServer({ stateDir: join(scratch, "state"), webRoot: scratch, ...ports.range,
    commands: { claude: new FakeClaude(), workspaceAllowed: ({ projectRoot }) => projectRoot.startsWith(parent + "/") } });
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  launch = undefined;
  releasePorts?.();
  await rm(scratch, { recursive: true, force: true });
});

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
