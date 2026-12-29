import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { CommandService } from "../src/commands.ts";
import { gitHooksForTests } from "../src/worktrees.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// Lanehouse commits a Codex lane's work when its turn ends with STATUS: DONE, since the lane's sandbox
// denies .git. A Claude lane commits itself and is left alone.
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-commit-");
});
afterEach(async () => {
  delete gitHooksForTests.hooksPath;
  delete gitHooksForTests.around;
  await world.tearDown();
});

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

const git = (cwd: string, ...args: string[]) => Bun.$`git -C ${cwd} ${args}`.quiet().text().then((text) => text.trim());
const view = (chat: Chat) => world.wire((peer) => world.view(peer, chat));
const prompts = async (chat: Chat) => (await view(chat)).entries.filter(({ role }) => role === "user").map(({ text }) => text);

// Condition-based: no fixed delay decides a result.
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  for (let i = 0; i < 1000; i++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out on ${JSON.stringify(await read())}`);
}

// A git project with an identity in its own config (CI has no global one), and a pre-commit hook that leaves a mark.
async function leadInGitProject() {
  const root = world.root;
  await Bun.$`git -C ${root} init -q -b main`.quiet();
  await git(root, "config", "user.name", "Lane User");
  await git(root, "config", "user.email", "lane@example.invalid");
  await writeFile(join(root, "README.md"), "hello\n");
  await git(root, "add", "README.md");
  await git(root, "commit", "-q", "-m", "init");
  await writeFile(join(root, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho hook >> "${join(world.dir, "hook.log")}"\n`, { mode: 0o755 });
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

// The lead's n-th lane report (1 is the first), then its turn played to an end so the next report can come.
async function wake(lead: Chat, n: number) {
  const texts = await until(() => prompts(lead), (all) => all.length > n);
  await world.reply(lead, "Seen.");
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  return texts[n]!;
}

// A Codex lane in a new worktree. Its first turn ("hi") ends DONE on a clean tree.
async function codexLane(lead: Chat) {
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "hi");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const branch = await git(worktree, "symbolic-ref", "--short", "HEAD");
  return { id, worktree, branch };
}

const tip = (branch: string) => git(world.root, "rev-parse", `refs/heads/${branch}`);
const hookRan = () => existsSync(join(world.dir, "hook.log"));

test("a completed sandboxed Codex lane commits after restart even though its process is gone", async () => {
  const lead = await leadInGitProject();
  const { id, worktree, branch } = await codexLane(lead);
  await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  const base = await tip(branch);
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = async () => { throw new Error("Fixture defers the report until restart"); };
  try {
    await writeFile(join(worktree, "finished.txt"), "Finished work.\n");
    expect((await lanehouse(lead, "lane", "send", id, "finish")).code).toBe(EXIT.ok);
    await waitForUnreportedTurn(id);
    const current = world.queries.get(lead.agentId)!;
    world.fake.save(current.options.sessionId ?? current.options.resume!, world.root, []);
    await world.launch.stop();
  } finally {
    CommandService.prototype.chatLastReply = original;
  }
  const committing = Promise.withResolvers<void>();
  const releaseCommit = Promise.withResolvers<void>();
  gitHooksForTests.around = async (args, when) => {
    if (when !== "before" || !args.includes("update-ref")) return;
    committing.resolve();
    await releaseCommit.promise;
  };
  await world.start();
  try {
    await committing.promise;
    await world.wire(async (peer, serverLaunchId) => {
      const { generation, restart } = await world.view(peer, lead);
      const sent = await peer.command({ ...command("chat.restart", {
        ...lead, generation, id: restart!.reports!, action: "continue",
      }), serverLaunchId });
      expect(sent).toMatchObject({ status: "rejected", code: "SESSION_BUSY", detail: "A lane report is still being prepared." });
    });
  } finally { releaseCommit.resolve(); }
  await until(() => tip(branch), (now) => now !== base);
  await until(() => world.wire((peer) => peer.take("chat.activity")),
    ({ commits }) => !!commits?.some(({ agentId }) => agentId.startsWith(id)));
  const before = world.fake.queries.length;
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, restart } = await world.view(peer, lead);
    const sent = await peer.command({ ...command("chat.restart", {
      ...lead, generation, id: (restart?.cut ?? restart?.reports)!, action: "continue",
    }), serverLaunchId });
    expect(sent).toMatchObject({ status: "accepted" });
  });
  const query = await world.fake.liveQuery(before);
  query.init();
  const prompt = (await query.nextPrompt())!;
  expect(String(prompt.message.content)).toContain("Lanehouse committed");
  query.echo(prompt);
  query.result();
  const report = await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  expect(report.out).toContain("Lanehouse committed");
  expect(await tip(branch)).not.toBe(base);
}, 30_000);

async function waitForUnreportedTurn(id: string) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  const row = await until(async () => db.query<{ outcome: string; reported: number }, [string]>(`
    SELECT chats.outcome, chats.turn_id IS links.report_turn_id AS reported FROM protocol_chats chats
    JOIN agent_links links ON chats.agent_id = links.agent_id WHERE chats.agent_id LIKE ?`).get(id + "%"),
  (value) => value?.outcome === "completed" && value.reported === 0);
  expect(row?.outcome).toBe("completed");
}

test("a Full access Codex lane's own commit leaves no second commit or false failure on DONE", async () => {
  const lead = await leadInGitProject();
  const query = world.queries.get(lead.agentId)!;
  world.fake.save(query.options.sessionId!, world.root, []);
  world.queries.clear();
  await world.launch.stop();
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings', json(?)) WHERE id = ?",
      [JSON.stringify({ mode: "bypass" }), lead.sessionId]);
  }
  await world.start();
  await world.say(lead, "Start the lane.");
  const { id, worktree, branch } = await codexLane(lead);
  await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  await writeFile(join(worktree, "changed.txt"), "A commit the lane made.\n");
  await git(worktree, "add", "changed.txt");
  await git(worktree, "commit", "-m", "Commit the lane's work");
  const fullTip = await tip(branch);
  await writeFile(join(worktree, "another-chat.txt"), "Do not stage this work.\n");
  expect(await lanehouse(lead, "lane", "send", id, "Report DONE")).toMatchObject({ code: EXIT.ok });
  const report = await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  expect(report.out).toContain("STATUS: DONE");
  expect(report.out).not.toMatch(/Lanehouse (committed|made no commit)/u);
  expect(report.out).toContain("Files left uncommitted.");
  expect(await git(worktree, "status", "--porcelain")).toContain("?? another-chat.txt");
  expect(await tip(branch)).toBe(fullTip);
  const dirty = await world.wire(async (peer) => (await peer.take("chat.activity")).dirty);
  expect(dirty?.some((agentId) => agentId.startsWith(id))).toBe(true);
  const threads = fakeRecords<{ developerInstructions?: string; sandbox?: string }>(join(world.dir, "fake-codex-state.json"), "thread");
  const instruction = threads.at(-1);
  expect(instruction?.sandbox).toBe("danger-full-access");
  expect(instruction?.developerInstructions ?? "").toContain("In Full access, commit your own work.");
  expect(instruction?.developerInstructions ?? "").toContain("Push or merge only if the user asks.");
}, 30_000);

test("a Full access lane that goes from Plan to DONE reports uncommitted files", async () => {
  const lead = await leadInGitProject();
  const leadQuery = world.queries.get(lead.agentId)!;
  world.fake.save(leadQuery.options.sessionId!, world.root, []);
  const pick = (chat: Chat, mode: "bypass" | "plan") => world.wire(async (peer, serverLaunchId) => {
    const ready = await world.view(peer, chat);
    expect(await peer.command({ ...command("chat.configure", { ...chat, generation: ready.generation, mode }), serverLaunchId }))
      .toMatchObject({ status: "applied" });
  }, true);
  await pick(lead, "bypass");
  const before = world.fake.queries.length;
  const opened = await world.wire((peer, serverLaunchId) => peer.command({ ...command("lane.start", {
    leadSessionId: lead.sessionId, role: "build", agent: "claude", worktree: "here", task: "Plan the work", mode: "bypass",
  }), serverLaunchId }), true);
  expect(opened.status).toBe("applied");
  const lane = await world.wire(async (_peer, _id, rows) => {
    const row = rows.find((row) => row.entity === "lane" && row.value.sessionId === opened.result?.sessionId);
    if (row?.entity !== "lane") throw new Error("Lane did not open");
    return { agentId: row.value.id, sessionId: row.value.sessionId };
  });
  const query = await world.reply(lane, "Ready to plan", before);
  await until(() => view(lane), ({ turn }) => turn?.outcome === "completed");
  await pick(lane, "plan");
  await world.wire(async (peer, serverLaunchId) => {
    const ready = await world.view(peer, lane);
    expect((await peer.command({ ...command("chat.send", { ...lane, generation: ready.generation, text: "Plan and finish", effort: "default",
      approvals: true }), serverLaunchId })).status).toBe("accepted");
    query.echo((await query.nextPrompt())!);
    const approval = query.options.canUseTool!("ExitPlanMode", { plan: "# Plan" }, {
      signal: new AbortController().signal, toolUseID: "toolu_done_plan", requestId: crypto.randomUUID(),
    });
    const pending = await world.view(peer, lane);
    const request = pending.approvals![0]!;
    expect((await peer.command({ ...command("approval.decide", { ...lane, generation: pending.generation, requestId: request.id,
      revision: request.revision, decision: "allow_once" }), serverLaunchId })).status).toBe("applied");
    expect(await approval).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: "bypassPermissions" }] });
    await writeFile(join(world.root, "dirty.txt"), "Work to report.\n");
    query.final("plan-done", { type: "text", text: "STATUS: DONE" });
    query.result();
  }, true);
  const report = await lanehouse(lead, "lane", "wait", lane.agentId, "--timeout", "20");
  expect(report.out).toContain("STATUS: DONE");
  expect(report.out).toContain("Files left uncommitted.");
}, 30_000);

test("a Codex lane ending DONE on a dirty tree gets exactly one commit, its STATUS line as message; the lead hears the sha", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  // The first turn ended DONE on a clean tree: no commit, and its report says nothing of one.
  const first = await wake(lead, 1);
  // Its role notice told it so.
  const threads = fakeRecords<{ developerInstructions?: string }>(join(world.dir, "fake-codex-state.json"), "thread");
  expect(threads.at(-1)?.developerInstructions).toContain("In other modes, Lanehouse commits your worktree when you end a turn with STATUS: DONE.");
  expect(first).toContain("ended its turn with: STATUS: DONE ok");
  expect(first).not.toContain("Lanehouse committed");
  expect(first).not.toContain("Lanehouse made no commit");
  expect(await tip(branch)).toBe(base);

  await writeFile(join(worktree, "README.md"), "changed\n");
  await writeFile(join(worktree, "new.txt"), "new\n");
  expect(await lanehouse(lead, "lane", "send", id, "again")).toMatchObject({ code: EXIT.ok });
  const second = await wake(lead, 2);
  const head = await tip(branch);
  expect(await git(world.root, "rev-list", "--count", `${base}..${head}`)).toBe("1");
  expect(await git(world.root, "log", "-1", "--format=%s|%an", head)).toBe("STATUS: DONE ok|Lane User");
  const sha = /Lanehouse committed ([0-9a-f]+) on /u.exec(second)?.[1];
  expect(sha && head.startsWith(sha)).toBe(true);
  // The note counts the files and names the new ones.
  expect(second).toContain(`on ${branch}: 2 files, 1 new (new.txt).`);
  // The report card still reads as one: the note is a line of its own after the report.
  expect(second.split("\n")[1]).toBe(`Lane ${id} "hi" ended its turn with: STATUS: DONE ok`);
  expect(await git(worktree, "status", "--porcelain")).toBe("");
  // A repository hook never runs for Lanehouse's commit.
  expect(hookRan()).toBe(false);

  // The commit made the worktree clean, so close --remove-worktree removes it and keeps the branch.
  const commits = () => world.wire(async (peer) => (await peer.take("chat.activity")).commits);
  expect(await commits()).toHaveLength(1);
  const closed = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
  expect(closed).toMatchObject({ code: EXIT.ok, err: "" });
  expect(existsSync(worktree)).toBe(false);
  expect(await tip(branch)).toBe(head);
  // Nothing is kept for a closed lane.
  expect(await until(commits, (kept) => !kept)).toBeUndefined();
}, 30_000);

test("the lane's own chat says what Lanehouse committed, and the browser gets the short commit until a restart", async () => {
  const lead = await leadInGitProject();
  const { id, worktree } = await codexLane(lead);
  await wake(lead, 1);
  const agentId = (await world.wire(async (_peer, _launch, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : [])))
    .find((lane) => lane.id.startsWith(id))!;
  const lane = { agentId: agentId.id, sessionId: agentId.sessionId };
  const commits = () => world.wire(async (peer) => (await peer.take("chat.activity")).commits);
  expect((await view(lane)).entries.some(({ role }) => role === "notice")).toBe(false);
  expect(await commits()).toBeUndefined();

  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  const told = await wake(lead, 2);
  const line = told.split("\n").find((text) => text.startsWith("Lanehouse committed"))!;
  const { entries } = await until(() => view(lane), (shown) => shown.entries.some(({ role }) => role === "notice"));
  expect(entries.at(-1)).toMatchObject({ role: "notice", text: line });
  expect(await commits()).toEqual([{ agentId: lane.agentId, commit: /committed ([0-9a-f]+) on/u.exec(line)![1]! }]);

  // Kept in memory only: after a restart the commit is on the branch, and nothing here names it.
  await world.launch.stop();
  await world.start();
  expect(await commits()).toBeUndefined();
}, 30_000);

test("lane wait and lane read show Lanehouse's commit too, since a waited report is not sent again", async () => {
  const lead = await leadInGitProject();
  const { id, worktree } = await codexLane(lead);
  await wake(lead, 1);
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  const waited = await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  expect(waited.out).toMatch(/STATUS: DONE ok\nLanehouse committed [0-9a-f]+ on /u);
  expect((await lanehouse(lead, "lane", "read", id)).out).toMatch(/\ncommit: Lanehouse committed [0-9a-f]+ on /u);
}, 30_000);

test("a Codex lane ending BLOCKED makes no commit", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "blocked");
  const report = await wake(lead, 2);
  expect(report).toContain("STATUS: BLOCKED");
  expect(report).not.toMatch(/Lanehouse (committed|made no commit)/u);
  expect(await tip(branch)).toBe(base);
  expect(await git(worktree, "status", "--porcelain")).toBe("?? new.txt");
}, 30_000);

test("a nested repository in a Codex lane's worktree makes no commit, and the reason reaches the lead's report", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  await writeFile(join(worktree, "new.txt"), "new\n");
  await mkdir(join(worktree, "vendor", "lib"), { recursive: true });
  await Bun.$`git -C ${join(worktree, "vendor", "lib")} init -q -b main`.quiet();
  await lanehouse(lead, "lane", "send", id, "again");
  const report = await wake(lead, 2);
  expect(report).toContain("Lanehouse made no commit: the worktree holds a submodule or nested repository (vendor/lib/)");
  expect(await tip(branch)).toBe(base);
}, 30_000);

test("a Claude lane ending DONE on a dirty tree is left to commit itself", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "Count the menus");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const branch = await git(worktree, "symbolic-ref", "--short", "HEAD");
  await writeFile(join(worktree, "new.txt"), "new\n");
  const lanes = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
  const row = lanes.find((lane) => lane.id.startsWith(/^lane ([0-9a-f]{8})/u.exec(started.out)![1]!))!;
  await world.reply({ agentId: row.id, sessionId: row.sessionId }, "Counted.\nSTATUS: DONE 12 menus", before);
  const report = await wake(lead, 1);
  expect(report).toContain("STATUS: DONE 12 menus");
  expect(report).not.toMatch(/Lanehouse (committed|made no commit)/u);
  expect(await tip(branch)).toBe(base);
  expect(await git(worktree, "status", "--porcelain")).toBe("?? new.txt");
}, 30_000);

test("a slow commit holds the report and lane wait, never lane read", async () => {
  const lead = await leadInGitProject();
  const { id, worktree } = await codexLane(lead);
  await wake(lead, 1);
  // The test seam points Lanehouse's git at a hook folder whose reference-transaction hook (run inside git commit,
  // which --no-verify does not skip) waits for a release file, bounded so a broken test cannot hang git for good.
  const hooks = join(world.dir, "hooks");
  const release = join(world.dir, "release");
  const entered = join(world.dir, "entered");
  await mkdir(hooks);
  await writeFile(join(hooks, "reference-transaction"),
    `#!/bin/sh\ntouch "${entered}"\ni=0\nwhile [ ! -e "${release}" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\ncat >/dev/null\n`, { mode: 0o755 });
  gitHooksForTests.hooksPath = hooks;
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await until(async () => existsSync(entered), (yes) => yes);
  // lane read answers while the commit runs, without its note.
  const read = await lanehouse(lead, "lane", "read", id);
  expect(read.code).toBe(EXIT.ok);
  expect(read.out).toContain("status: STATUS: DONE ok");
  expect(read.out).not.toContain("commit:");
  // lane wait waits for the commit, up to its own deadline.
  const waited = await lanehouse(lead, "lane", "wait", id, "--timeout", "1");
  expect(waited.out + waited.err).toContain("Lanehouse is still committing its work");
  // The report is held for the commit's note.
  expect(await prompts(lead)).toHaveLength(2);
  await writeFile(release, "");
  const report = await wake(lead, 2);
  expect(report).toMatch(/\nLanehouse committed [0-9a-f]+ on /u);
}, 30_000);

test("when git is refused after the commit ran, the lead hears Lanehouse may have committed, never 'no commit'", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  await writeFile(join(worktree, "new.txt"), "new\n");
  const planted = join(world.root, ".git", "refs", "heads", "planted");
  gitHooksForTests.around = async (args, when) => {
    if (when === "after" && args.includes("update-ref")) await symlink(tmpdir(), planted);
  };
  await lanehouse(lead, "lane", "send", id, "again");
  const report = await wake(lead, 2);
  await rm(planted, { force: true });
  expect(report).toContain(`Lanehouse may have committed on ${branch}; check that branch: `);
  expect(report).not.toMatch(/Lanehouse (committed|made no commit)/u);
  expect(await tip(branch)).not.toBe(base);
}, 30_000);

// Lanehouse commits only in the worktree it made for this very lane.
test("a Codex lane started in another lane's worktree never commits that lane's work; the lead is told", async () => {
  const lead = await leadInGitProject();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "Work slowly");
  const claudeTree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const branch = await git(claudeTree, "symbolic-ref", "--short", "HEAD");
  const base = await tip(branch);
  await writeFile(join(claudeTree, "half-done.ts"), "export {};\n");
  const reviewer = await lanehouse(lead, "lane", "start", "--role", "review", "--agent", "codex", "--worktree", claudeTree, "--message", "hi");
  expect(reviewer).toMatchObject({ code: EXIT.ok, err: "" });
  const report = await wake(lead, 1);
  expect(report).toContain("Lanehouse made no commit: the lane did not start in a worktree Lanehouse made for it");
  expect(await tip(branch)).toBe(base);
  expect(await git(claudeTree, "status", "--porcelain")).toBe("?? half-done.ts");
}, 30_000);

// Races during the commit: a reference-transaction hook holds the branch update open.
async function holdCommit() {
  const hooks = join(world.dir, "hooks");
  const release = join(world.dir, "release");
  const entered = join(world.dir, "entered");
  await mkdir(hooks);
  await writeFile(join(hooks, "reference-transaction"),
    `#!/bin/sh\n[ "$1" = prepared ] || { cat >/dev/null; exit 0; }\ntouch "${entered}"\ni=0\nwhile [ ! -e "${release}" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\ncat >/dev/null\n`, { mode: 0o755 });
  gitHooksForTests.hooksPath = hooks;
  return { held: () => until(async () => existsSync(entered), (yes) => yes), release: () => writeFile(release, "") };
}

test("a new turn sent while the commit runs; the commit still lands once and its note reaches the lead", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const hold = await holdCommit();
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await hold.held();
  expect(await lanehouse(lead, "lane", "send", id, "and again")).toMatchObject({ code: EXIT.ok });
  await hold.release();
  const reports = await until(() => prompts(lead), (all) => all.some((text) => text.includes("Lanehouse committed")));
  expect(reports.join("\n")).not.toContain("Lanehouse made no commit");
  expect(await git(world.root, "rev-list", "--count", `${base}..${await tip(branch)}`)).toBe("1");
}, 30_000);

test("lane close while the commit runs answers at once; the commit still lands", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const hold = await holdCommit();
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await hold.held();
  expect(await lanehouse(lead, "lane", "close", id)).toMatchObject({ code: EXIT.ok });
  await hold.release();
  await until(() => tip(branch), (now) => now !== base);
  expect(await git(world.root, "rev-list", "--count", `${base}..${await tip(branch)}`)).toBe("1");
  expect(existsSync(worktree)).toBe(true);
}, 30_000);

test("close --remove-worktree while the commit runs waits for it, then removes the clean worktree", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const hold = await holdCommit();
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await hold.held();
  const closing = lanehouse(lead, "lane", "close", id, "--remove-worktree");
  await hold.release();
  expect(await closing).toMatchObject({ code: EXIT.ok, err: "" });
  expect(existsSync(worktree)).toBe(false);
  expect(await git(world.root, "rev-list", "--count", `${base}..${await tip(branch)}`)).toBe("1");
}, 30_000);

test("a restart while the commit runs; the branch gets the commit at most once and the server starts again", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const hold = await holdCommit();
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await hold.held();
  const stopping = world.launch.stop();
  await hold.release();
  await stopping;
  await world.start();
  const count = Number(await git(world.root, "rev-list", "--count", `${base}..${await tip(branch)}`));
  expect(count).toBeLessThanOrEqual(1);
  // The lane answers after the restart, and its git evidence is readable.
  expect((await lanehouse(lead, "lane", "read", id)).code).toBe(EXIT.ok);
}, 30_000);

test("a newer turn that ends BLOCKED while the commit runs still carries the commit's note to the lead", async () => {
  const lead = await leadInGitProject();
  const { id, worktree } = await codexLane(lead);
  await wake(lead, 1);
  const hold = await holdCommit();
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await hold.held();
  await lanehouse(lead, "lane", "send", id, "blocked now");
  await hold.release();
  const reports = await until(() => prompts(lead), (all) => all.some((text) => text.includes("STATUS: BLOCKED")));
  expect(reports.join("\n")).toContain("Lanehouse committed");
}, 30_000);

// Not while another chat has a turn running in the lane's folder; an idle open chat does not block.
async function claudeIn(lead: Chat, folder: string) {
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "fix", "--worktree", folder, "--message", "Work slowly");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const lanes = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
  const row = lanes.find((lane) => lane.id.startsWith(id))!;
  return { id, chat: { agentId: row.id, sessionId: row.sessionId }, before };
}

test("a Codex lane's commit waits for no one but refuses while another chat in its folder has a turn running, and names it", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const claude = await claudeIn(lead, worktree);
  await writeFile(join(worktree, "claude-half.ts"), "export {};\n");
  await lanehouse(lead, "lane", "send", id, "again");
  const refused = await wake(lead, 2);
  expect(refused).toContain(`Lanehouse made no commit: chat "Work slowly" (${claude.id}) has a turn running in that folder`);
  expect(await tip(branch)).toBe(base);
  // Once that chat is idle (still open), the next DONE commits.
  await world.reply(claude.chat, "Done.\nSTATUS: DONE fixed", claude.before);
  await wake(lead, 3);
  await lanehouse(lead, "lane", "send", id, "once more");
  const committed = await until(() => prompts(lead), (all) => all.some((text) => text.includes("Lanehouse committed")));
  expect(committed.join("\n")).toContain("1 new (claude-half.ts)");
  expect(await git(world.root, "rev-list", "--count", `${base}..${await tip(branch)}`)).toBe("1");
}, 45_000);

test("a chat that starts a turn in the folder while the commit is made stops it just before the branch moves", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const claude = await claudeIn(lead, worktree);
  await world.reply(claude.chat, "Ready.\nSTATUS: DONE ready", claude.before);
  await wake(lead, 2);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let held = false;
  gitHooksForTests.around = async (args, when) => {
    if (when === "after" && args.includes("commit-tree")) { held = true; await gate; }
  };
  await writeFile(join(worktree, "new.txt"), "new\n");
  await lanehouse(lead, "lane", "send", id, "again");
  await until(async () => held, (yes) => yes);
  expect(await lanehouse(lead, "lane", "send", claude.id, "start again")).toMatchObject({ code: EXIT.ok });
  open();
  const reports = await until(() => prompts(lead), (all) => all.some((text) => text.includes("Lanehouse made no commit")));
  expect(reports.join("\n")).toContain(`chat "Work slowly" (${claude.id}) has a turn running in that folder`);
  expect(await tip(branch)).toBe(base);
}, 45_000);

test("a Codex reviewer started in another lane's clean folder ends DONE with no commit line", async () => {
  const lead = await leadInGitProject();
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "Build");
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const lanes = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
  const row = lanes.find((lane) => lane.id.startsWith(/^lane ([0-9a-f]{8})/u.exec(started.out)![1]!))!;
  await world.reply({ agentId: row.id, sessionId: row.sessionId }, "Built.\nSTATUS: DONE built", before);
  await wake(lead, 1);
  const reviewer = await lanehouse(lead, "lane", "start", "--role", "review", "--agent", "codex", "--worktree", worktree, "--message", "hi");
  expect(reviewer).toMatchObject({ code: EXIT.ok, err: "" });
  const report = await wake(lead, 2);
  expect(report).toContain("STATUS: DONE ok");
  expect(report).not.toMatch(/Lanehouse (committed|made no commit|may have)/u);
}, 30_000);

// Lane read shows what the lane left behind, read with Lanehouse's own git, the same for both kinds.
const evidence = (out: string) => out.split("\n").filter((line) => /^(head|diff|tree|git): /u.test(line));

test("lane read shows a Codex lane's head commit, its diff against the base, and clean or dirty", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "--short", "HEAD");
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  expect(evidence((await lanehouse(lead, "lane", "read", id)).out)).toEqual([
    `head: ${base} init`, `diff: none since main (${base})`, "tree: clean"]);
  await writeFile(join(worktree, "new.txt"), "new\n");
  await writeFile(join(worktree, "README.md"), "hello\nmore\n");
  expect(evidence((await lanehouse(lead, "lane", "read", id)).out)).toEqual([
    `head: ${base} init`, `diff: none since main (${base})`, "tree: dirty, 2 changed or untracked files (README.md, new.txt)"]);
  await lanehouse(lead, "lane", "send", id, "again");
  await wake(lead, 2);
  const head = (await tip(branch)).slice(0, base.length);
  expect(evidence((await lanehouse(lead, "lane", "read", id)).out)).toEqual([
    `head: ${head} STATUS: DONE ok`, `diff: 2 files changed, 2 insertions(+) since main (${base})`, "tree: clean"]);
}, 30_000);

test("scratch on its own makes no automatic commit and lane read says what was excluded", async () => {
  const lead = await leadInGitProject();
  const { id, worktree, branch } = await codexLane(lead);
  await wake(lead, 1);
  const before = await tip(branch);
  for (const path of [".claude/context", ".claude/continuity"]) {
    await mkdir(join(worktree, path), { recursive: true });
    await writeFile(join(worktree, path, "scratch.md"), "scratch\n");
  }
  expect((await lanehouse(lead, "lane", "send", id, "again")).code).toBe(EXIT.ok);
  expect(await wake(lead, 2)).not.toContain("Lanehouse committed");
  expect(await tip(branch)).toBe(before);
  const read = await lanehouse(lead, "lane", "read", id);
  expect(read.out).toContain("\ntree: clean\n");
  expect(read.out).toContain("\nscratch: untracked files under .claude/context/ or .claude/continuity/ left out.\n");
  expect(await readFile(join(worktree, ".claude/context/scratch.md"), "utf8")).toBe("scratch\n");
}, 30_000);

test("lane read shows a Claude lane's evidence in the same words", async () => {
  const lead = await leadInGitProject();
  const base = await git(world.root, "rev-parse", "--short", "HEAD");
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "Count the menus");
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  await writeFile(join(worktree, "new.txt"), "new\n");
  expect(evidence((await lanehouse(lead, "lane", "read", id)).out)).toEqual([
    `head: ${base} init`, `diff: none since main (${base})`, "tree: dirty, 1 changed or untracked file (new.txt)"]);
}, 30_000);

test("lane read says so when the lane's worktree folder is gone", async () => {
  const lead = await leadInGitProject();
  const { id, worktree } = await codexLane(lead);
  await wake(lead, 1);
  await rm(worktree, { recursive: true, force: true });
  const read = await lanehouse(lead, "lane", "read", id);
  expect(read.code).toBe(EXIT.ok);
  expect(evidence(read.out)).toEqual([`git: the worktree folder is gone (${worktree}).`]);
}, 30_000);

// Further lane read cases.
async function claudeLane(lead: Chat, message = "Work") {
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", message);
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const lanes = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
  const row = lanes.find((lane) => lane.id.startsWith(id))!;
  return { id, worktree, chat: { agentId: row.id, sessionId: row.sessionId }, before,
    branch: await git(worktree, "symbolic-ref", "--short", "HEAD") };
}
const readEvidence = async (lead: Chat, id: string) => evidence((await lanehouse(lead, "lane", "read", id)).out);

test("lane read omits a permission decided while git evidence is being read", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  const query = await world.fake.liveQuery(lane.before);
  query.init();
  query.echo((await query.nextPrompt())!);
  await world.wire((peer) => world.view(peer, lane.chat));
  const answer = query.options.canUseTool!("Bash", { command: "permission settled mid-read" }, {
    signal: new AbortController().signal, toolUseID: "toolu_midread", requestId: crypto.randomUUID(),
  });
  expect((await lanehouse(lead, "lane", "read", lane.id)).out).toContain("permission settled mid-read");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("--shortstat")) { entered.resolve(); await release.promise; }
  };
  const reading = lanehouse(lead, "lane", "read", lane.id);
  try {
    await entered.promise;
    await world.wire(async (peer, serverLaunchId) => {
      const frame = await world.view(peer, lane.chat);
      const card = frame.approvals![0]!;
      const receipt = await peer.command({ ...command("approval.decide", { ...lane.chat, generation: frame.generation,
        requestId: card.id, revision: card.revision, decision: "deny" }), serverLaunchId });
      expect(receipt.status).toBe("applied");
    });
    await answer;
  } finally {
    release.resolve();
    delete gitHooksForTests.around;
  }
  const read = await reading;
  expect(read.code).toBe(EXIT.ok);
  expect(read.out).not.toContain("permission settled mid-read");
  expect(read.out).not.toContain("Lane permission request begins");
}, 20_000);

test("a report saved while lane read runs its git still reaches the lead", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let entered = false;
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("--shortstat")) { entered = true; await gate; }
  };
  // The lead is in a turn, as it is whenever it runs lane read, so a report waits for that turn to end.
  await world.wire(async (peer, launchId) => {
    const ready = await world.view(peer, lead);
    const ack = await peer.command({ ...command("chat.send", { ...lead, generation: ready.generation, text: "check the lane", effort: "default" }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
  const reading = lanehouse(lead, "lane", "read", lane.id);
  await until(async () => entered, (yes) => yes);
  await world.reply(lane.chat, "Done.\nSTATUS: DONE finished", lane.before);
  await until(async () => (await lanehouse(lead, "lane", "list")).out, (out) => out.includes("STATUS: DONE finished"));
  open();
  const read = await reading;
  expect(read.code).toBe(EXIT.ok);
  delete gitHooksForTests.around;
  await world.reply(lead, "Checked.");
  // Never lost: the read returned the report (so the lead heard it), or the report comes as the lead's next message.
  if (!read.out.includes("status: STATUS: DONE finished")) expect(await wake(lead, 2)).toContain("STATUS: DONE finished");
}, 30_000);

test("a lane that commits and ends DONE while lane read runs its git is shown with its new head, not the old one", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let entered = false;
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("--shortstat") && !entered) { entered = true; await gate; }
  };
  await world.wire(async (peer, launchId) => {
    const ready = await world.view(peer, lead);
    const ack = await peer.command({ ...command("chat.send", { ...lead, generation: ready.generation, text: "check the lane", effort: "default" }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
  const reading = lanehouse(lead, "lane", "read", lane.id);
  await until(async () => entered, (yes) => yes);
  await writeFile(join(lane.worktree, "work.txt"), "done\n");
  await git(lane.worktree, "add", "work.txt");
  await git(lane.worktree, "commit", "-q", "-m", "the lane's work");
  await world.reply(lane.chat, "Done.\nSTATUS: DONE built it", lane.before);
  await until(async () => (await lanehouse(lead, "lane", "list")).out, (out) => out.includes("STATUS: DONE built it"));
  open();
  const read = await reading;
  expect(read.out).toContain("status: STATUS: DONE built it");
  const head = await git(lane.worktree, "rev-parse", "--short", "HEAD");
  expect(evidence(read.out)[0]).toBe(`head: ${head} the lane's work`);
}, 30_000);

test("when the report keeps changing, lane read says its evidence may be older than the report", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  let reports = 0;
  gitHooksForTests.around = async (args, when) => {
    // Each evidence read sees a new report land while its diff runs.
    if (when === "before" && args.includes("--shortstat") && reports < 3) {
      reports++;
      await world.reply(lane.chat, `Turn ${reports}.\nSTATUS: DONE turn ${reports}`, reports === 1 ? lane.before : undefined);
      await until(async () => (await lanehouse(lead, "lane", "list")).out, (out) => out.includes(`STATUS: DONE turn ${reports}`));
      if (reports < 3) await lanehouse(lead, "lane", "send", lane.id, `go ${reports}`);
    }
  };
  const read = await lanehouse(lead, "lane", "read", lane.id);
  expect(read.out).toContain("git: this evidence may be older than the report below; read the lane again.");
}, 45_000);

test("lane read sees untracked files whatever status.showUntrackedFiles says, and counts files, not folders", async () => {
  const lead = await leadInGitProject();
  await git(world.root, "config", "status.showUntrackedFiles", "no");
  const lane = await claudeLane(lead);
  await mkdir(join(lane.worktree, "src"));
  for (const name of ["a.ts", "b.ts", "c.ts"]) await writeFile(join(lane.worktree, "src", name), "x\n");
  expect((await readEvidence(lead, lane.id)).at(-1)).toBe("tree: dirty, 3 changed or untracked files (src/)");
}, 30_000);

test("lane read says when HEAD is not on the lane's branch, and when a merge is in progress", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  await git(lane.worktree, "switch", "-q", "-c", "elsewhere");
  expect((await readEvidence(lead, lane.id))[0]).toMatch(new RegExp(`^head: [0-9a-f]+ init \\(HEAD is on elsewhere, not ${lane.branch}\\)$`, "u"));
  await git(lane.worktree, "switch", "-q", "--detach");
  expect((await readEvidence(lead, lane.id))[0]).toMatch(new RegExp(`\\(HEAD is detached, not on ${lane.branch}\\)$`, "u"));
  await git(lane.worktree, "switch", "-q", lane.branch);
  await writeFile(join(lane.worktree, "README.md"), "lane\n");
  await git(lane.worktree, "commit", "-q", "-am", "lane");
  await git(lane.worktree, "switch", "-q", "elsewhere");
  await writeFile(join(lane.worktree, "README.md"), "side\n");
  await git(lane.worktree, "commit", "-q", "-am", "side");
  await git(lane.worktree, "switch", "-q", lane.branch);
  await Bun.$`git -C ${lane.worktree} merge elsewhere`.quiet().nothrow();
  expect((await readEvidence(lead, lane.id)).at(-1)).toBe("tree: dirty, 1 changed or untracked file (README.md); a merge is in progress");
}, 30_000);

test("a base commit and base branch that are gone hide only the diff line", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  const worktrees = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "worktree" ? [row.value] : []));
  const row = worktrees.find((worktree) => worktree.checkout === lane.worktree || worktree.root === lane.worktree)!;
  // Rewrite the base the row points to into one the repository does not have.
  await world.launch.stop();
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(world.dir, "lanehouse.sqlite"));
  const body = JSON.parse((db.query("SELECT body FROM worktrees WHERE id = ?").get(row.id) as { body: string }).body);
  db.run("UPDATE worktrees SET body = ? WHERE id = ?", [JSON.stringify({ ...body, baseRef: "gone-branch", baseCommit: "1".repeat(40) }), row.id]);
  db.close();
  await world.start();
  const lines = await readEvidence(lead, lane.id);
  expect(lines[0]).toMatch(/^head: [0-9a-f]+ init$/u);
  expect(lines[1]).toMatch(/^diff: Lanehouse could not compare with the base commit 111111111111: .*bad/u);
  expect(lines[2]).toBe("tree: clean");
}, 30_000);

test("with a merged base, diff counts only the lane's own change after it merges a newer main", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  for (const name of ["m1", "m2", "m3"]) await writeFile(join(world.root, name), "main\n");
  await git(world.root, "add", "-A");
  await git(world.root, "commit", "-q", "-m", "main moved");
  await writeFile(join(lane.worktree, "mine.txt"), "lane\n");
  await git(lane.worktree, "add", "mine.txt");
  await git(lane.worktree, "commit", "-q", "-m", "lane work");
  await git(lane.worktree, "merge", "-q", "--no-edit", "main");
  const main = await git(world.root, "rev-parse", "--short", "main");
  expect((await readEvidence(lead, lane.id))[1]).toBe(`diff: 1 file changed, 1 insertion(+) since main (${main})`);
}, 30_000);

test("a force-moved lane branch reads as its new head, with no diff", async () => {
  const lead = await leadInGitProject();
  const lane = await claudeLane(lead);
  const base = await git(world.root, "rev-parse", "--short", "HEAD");
  await writeFile(join(lane.worktree, "mine.txt"), "lane\n");
  await git(lane.worktree, "add", "mine.txt");
  await git(lane.worktree, "commit", "-q", "-m", "lane work");
  await git(lane.worktree, "reset", "-q", "--hard", base);
  expect(await readEvidence(lead, lane.id)).toEqual([`head: ${base} init`, `diff: none since main (${base})`, "tree: clean"]);
}, 30_000);
