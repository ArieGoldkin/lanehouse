import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandService } from "../src/commands.ts";
import { LaneState, REPORT_LINE_SQL } from "../src/lanes/lane-state.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { LaneService } from "../src/lanes/service.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command, settle } from "./wire-client.ts";

let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-");
});

afterEach(async () => {
  await world.tearDown();
});

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

// A lead chat with an identity (its first message started its process).
async function leadChat() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

async function laneChat(prefix: string): Promise<Chat> {
  return world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(prefix));
    if (agent?.entity !== "agent") throw new Error(`No lane ${prefix}`);
    return { agentId: agent.value.id, sessionId: agent.value.sessionId };
  });
}

// `lane start` and the lane's first prompt on the fake port, which replies `reply`.
async function startLane(lead: Chat, reply: string | undefined, ...args: string[]) {
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "research", "--here", ...args);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started \(research, claude\)/u.exec(started.out)![1]!;
  const lane = await laneChat(id);
  if (reply !== undefined) await world.reply(lane, reply, before);
  return { id, lane, before };
}

const full = "12 chats are working or waiting for you. Try again when one is done.";

async function workingChats(count: number) {
  for (let index = 0; index < count; index++) {
    const chat = await world.openChat(`Working ${index}`);
    await world.wire(async (peer, serverLaunchId) => {
      const { generation } = await world.view(peer, chat);
      const before = world.fake.queries.length;
      const sent = command("chat.send", { ...chat, generation, text: "Keep working", effort: "default", approvals: true });
      expect(await peer.command({ ...sent, serverLaunchId })).toMatchObject({ status: "accepted" });
      const delivered = settle(peer, sent.commandId);
      void world.fake.liveQuery(before).then(async (query) => {
        query.init();
        query.echo((await query.nextPrompt())!);
      });
      expect(await delivered).toMatchObject({ status: "applied" });
    });
  }
}

test("a lane started at working capacity leaves no session or worktree", async () => {
  const lead = await leadChat();
  await workingChats(12);
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const sessionIds = () => world.wire(async (_peer, _launchId, rows) =>
    rows.flatMap((row) => row.entity === "session" ? [row.value.id] : []).sort());
  const before = await sessionIds();
  expect(await lanehouse(lead, "lane", "start", "--role", "build", "--message", "Work here"))
    .toEqual({ code: EXIT.busy, out: "", err: full });
  expect(await sessionIds()).toEqual(before);
  expect((await Bun.$`git -C ${world.root} worktree list --porcelain`.text()).match(/^worktree /gmu)).toHaveLength(1);
  expect((await lanehouse(lead, "lane", "list")).out).toBe("no open lanes");
}, 15_000);

test("four simultaneous lane starts with three places left return one refusal and discard its checkout", async () => {
  const lead = await leadChat();
  await workingChats(9);
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const open = CommandService.prototype.run;
  const ready = Promise.withResolvers<void>();
  let openings = 0;
  let openNext = Promise.resolve();
  CommandService.prototype.run = async function (this: CommandService, ...args) {
    if (args[0].op !== "session.open") return open.apply(this, args);
    const opened = openNext.then(() => open.apply(this, args));
    openNext = opened.then(() => {});
    const receipt = await opened;
    if (++openings === 4) ready.resolve();
    // All four callers already opened a session when they compete for the three places.
    await ready.promise;
    return receipt;
  };
  try {
    const starts = await Promise.all(Array.from({ length: 4 }, (_, i) =>
      lanehouse(lead, "lane", "start", "--role", "build", "--worktree", "new", "--message", `Concurrent task ${i}`)));
    expect(starts.filter(({ code }) => code === EXIT.ok)).toHaveLength(3);
    expect(starts.filter(({ code }) => code !== EXIT.ok)).toEqual([{ code: EXIT.busy, out: "", err: full }]);
    expect((await lanehouse(lead, "lane", "list")).out.split("\n")).toHaveLength(3);
    expect((await Bun.$`git -C ${world.root} worktree list --porcelain`.text()).match(/^worktree /gmu)).toHaveLength(4);
    expect((await Bun.$`git -C ${world.root} for-each-ref refs/heads`.text()).trim().split("\n")).toHaveLength(4);
  } finally {
    ready.resolve();
    CommandService.prototype.run = open;
  }
}, 20_000);

test("acceptance: the lead opens a lane, says hey, and the reply comes back to the lead", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "Hey! What should I work on?", "--message", "hey");
  const query = world.queries.get(lane.agentId)!;
  expect(query.options.cwd).toBe(world.root);

  expect(await lanehouse(lead, "lane", "wait", id)).toEqual({ code: EXIT.ok, out: `${id} ended_without_status`, err: "" });
  const read = await lanehouse(lead, "lane", "read", id);
  expect(read.code).toBe(EXIT.ok);
  expect(read.out).toContain("state: ended_without_status");
  expect(read.out).toEndWith("reply:\nHey! What should I work on?");
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tresearch\tended_without_status\t\there`);
});

test("lane close stops its plain shell before closing the chat", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "Ready", "--message", "hey");
  const terminalId = await world.wire(async (peer) => {
    const open = command("terminal.open", { sessionId: lane.sessionId, grid: { cols: 80, rows: 24 } });
    expect(await peer.command(open)).toMatchObject({ status: "accepted" });
    const started = await settle(peer, open.commandId);
    expect(started).toMatchObject({ status: "applied" });
    return started.result!.terminalId!;
  }, true);
  expect(world.holder.terms.get(terminalId)?.lifecycle).toBe("running");
  expect(await lanehouse(lead, "lane", "close", id)).toMatchObject({ code: EXIT.ok });
  expect(world.holder.terms.get(terminalId)?.lifecycle).toBe("exited");
  expect((await lanehouse(lead, "lane", "read", id)).out).toContain("state: closed");
});

test("a plain chat gets exit 3 from every lane command; a lane the lead started reaches no lane but its own", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "ok", "--message", "hey");
  const plain = await world.openChat("Plain");
  await world.say(plain, "hi");
  for (const args of [["list"], ["read", id], ["send", id, "x"], ["wait", id], ["close", id],
    ["start", "--role", "build", "--here", "--message", "x"]]) {
    expect((await lanehouse(plain, "lane", ...args)).code).toBe(EXIT.notLead);
  }
  // A lane may start lanes, so it is not refused; it just has none yet (lanes-depth.test.ts).
  expect(await lanehouse(lane, "lane", "list")).toEqual({ code: EXIT.ok, out: "no open lanes", err: "" });
  expect((await lanehouse(lane, "lane", "read", id)).code).toBe(EXIT.notFound);
  expect((await lanehouse(undefined, "lane", "list")).code).toBe(EXIT.notLead);
  expect((await lanehouse(lane, "role")).out).toBe(`lane research ${world.root.split("/").at(-1)} parent "Lead"`);
});

test("after the lead is replaced, the old lead gets exit 3 and the new lead controls the lanes", async () => {
  const lead = await leadChat();
  const { id } = await startLane(lead, "ok", "--message", "hey");
  const next = await world.openChat("Next lead");
  await world.say(next, "hi");
  await world.setLead(next, lead);
  expect((await lanehouse(lead, "lane", "list")).code).toBe(EXIT.notLead);
  expect((await lanehouse(next, "lane", "list")).out).toBe(`${id}\tresearch\tended_without_status\t\there`);

  await world.setLead(null, next);
  expect((await lanehouse(next, "lane", "list")).code).toBe(EXIT.notLead);
});

test("a lane made project lead is no longer a lane: its link goes, so no chat is a lane and the lead at once", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "ok", "--message", "hey");
  const other = await startLane(lead, "ok", "--message", "hey too");
  await world.setLead(lane, lead);
  expect((await lanehouse(lane, "role")).out).toBe(`lead ${world.root.split("/").at(-1)}`);
  expect((await lanehouse(lane, "lane", "list")).out).toBe(`${other.id}\tresearch\tended_without_status\t\there`);
  expect((await lanehouse(lane, "lane", "read", id)).code).toBe(EXIT.notFound);
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  expect(db.query("SELECT 1 FROM agent_links WHERE agent_id = ?").get(lane.agentId)).toBeNull();
});

test("a wait in flight on a lane that is made project lead ends with exit 5, not a timeout", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  const started = performance.now();
  const waiting = lanehouse(lead, "lane", "wait", id, "--timeout", "3");
  await Bun.sleep(100);
  await world.setLead(lane, lead);
  await world.reply(lane, "ok", before);
  expect(await waiting).toEqual({ code: EXIT.notFound, out: "", err: `lane ${id} is no longer a lane: it was made project lead` });
  expect(performance.now() - started).toBeLessThan(2500);
});

test("a read in flight on a lane that is made project lead ends with exit 5, not a server error", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "STATUS: DONE x", "--message", "hey");
  for (let i = 0; i < 200 && outcome(lane) !== "completed"; i++) await Bun.sleep(10);
  expect(outcome(lane)).toBe("completed");
  const original = CommandService.prototype.chatLastReply;
  let paused!: () => void;
  const reached = new Promise<void>((resolve) => { paused = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    paused();
    await gate;
    return original.call(this, target);
  };
  try {
    const reading = lanehouse(lead, "lane", "read", id);
    await reached;
    await world.setLead(lane, lead);
    release();
    expect(await reading).toEqual({ code: EXIT.notFound, out: "", err: `lane ${id} is no longer a lane: it was made project lead` });
  } finally {
    CommandService.prototype.chatLastReply = original;
  }
});

// Holds `name` on CommandService until `release`; `reached` resolves when a call gets there.
function gate<K extends "chatLastReply" | "probeFolder" | "chatBusy">(name: K) {
  const original = CommandService.prototype[name];
  let paused!: () => void;
  const reached = new Promise<void>((resolve) => { paused = resolve; });
  let open = false;
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = () => { open = true; resolve(); }; });
  if (name === "chatBusy") {
    CommandService.prototype.chatBusy = function (this: CommandService, sessionId: string) {
      paused();
      return !open || (original as (sessionId: string) => boolean).call(this, sessionId);
    };
  } else {
    (CommandService.prototype as Record<K, unknown>)[name] = async function (this: CommandService, ...args: unknown[]) {
      paused();
      await opened;
      return (original as (...args: unknown[]) => unknown).apply(this, args);
    };
  }
  return { reached, release, restore: () => { CommandService.prototype[name] = original; } };
}

function sessionOpen(chat: Chat) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ closed: string | null }, [string]>("SELECT closed_at AS closed FROM sessions WHERE id = ?")
    .get(chat.sessionId)?.closed === null;
}

test("a close that waits for the lane to stop does not close it once it was made project lead", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  const busy = gate("chatBusy");
  try {
    const closing = lanehouse(lead, "lane", "close", id);
    for (let i = 0; i < 100 && !query.interrupts; i++) await Bun.sleep(10);
    query.result(true);
    await busy.reached;
    await world.setLead(lane, lead);
    busy.release();
    expect(await closing).toEqual({ code: EXIT.notFound, out: "", err: `lane ${id} is no longer a lane: it was made project lead` });
    expect(sessionOpen(lane)).toBe(true);
  } finally {
    busy.restore();
  }
});

test("a send whose lane is made project lead while it is checked is not delivered", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  // The report read at the turn's end is held, and the send waits on that same read.
  const reading = gate("chatLastReply");
  try {
    await world.reply(lane, "ok", before);
    await reading.reached;
    for (let i = 0; i < 200 && outcome(lane) !== "completed"; i++) await Bun.sleep(10);
    const sending = lanehouse(lead, "lane", "send", id, "more");
    // The send reaches the held read over local HTTP well within this.
    await Bun.sleep(250);
    await world.setLead(lane, lead);
    reading.release();
    expect(await sending).toEqual({ code: EXIT.notFound, out: "", err: `lane ${id} is no longer a lane: it was made project lead` });
  } finally {
    reading.restore();
  }
  const query = world.queries.get(lane.agentId)!;
  expect(await Promise.race([query.nextPrompt(), Bun.sleep(300).then(() => "none")])).toBe("none");
});

test("a start whose caller stops being lead while its folder is checked opens no chat", async () => {
  const lead = await leadChat();
  const next = await world.openChat("Next lead");
  await world.say(next, "hi");
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const probing = gate("probeFolder");
  try {
    const starting = lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey");
    await probing.reached;
    await world.setLead(next, lead);
    probing.release();
    expect((await starting).code).toBe(EXIT.notLead);
  } finally {
    probing.restore();
  }
  const lanes = await world.wire(async (_peer, _launchId, rows) =>
    rows.filter((row) => row.entity === "session" && row.value.id !== lead.sessionId && row.value.id !== next.sessionId));
  expect(lanes).toEqual([]);
});

test("a lane's chat and its link are written together: a start that fails to link leaves no open chat", async () => {
  const lead = await leadChat();
  const original = LaneState.prototype.saveLink;
  LaneState.prototype.saveLink = () => { throw new Error("stopped between the two writes"); };
  try {
    expect((await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "hey")).code).toBe(EXIT.error);
  } finally {
    LaneState.prototype.saveLink = original;
  }
  const open = await world.wire(async (_peer, _launchId, rows) =>
    rows.filter((row) => row.entity === "session" && row.value.id !== lead.sessionId && !row.value.closedAt));
  expect(open).toEqual([]);
});

test("a start in a new worktree that fails to link removes the worktree and branch it made", async () => {
  const lead = await leadChat();
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const original = LaneState.prototype.saveLink;
  LaneState.prototype.saveLink = () => { throw new Error("stopped between the two writes"); };
  try {
    expect((await lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey")).code).toBe(EXIT.error);
  } finally {
    LaneState.prototype.saveLink = original;
  }
  expect((await Bun.$`git -C ${world.root} worktree list --porcelain`.text()).match(/^worktree /gmu)).toHaveLength(1);
  expect((await Bun.$`git -C ${world.root} branch ${"--format=%(refname:short)"}`.text()).trim()).toBe("main");
}, 20_000);

test("a lane hears its role notice on its first message: role, lead, worktree, chat, how to report", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  const prompt = (await query.nextPrompt())!;
  const hook = query.options.hooks?.UserPromptSubmit?.[0]?.hooks[0];
  const output = await hook!({ hook_event_name: "UserPromptSubmit", prompt: "hey", source: "sdk",
    session_id: query.options.sessionId!, transcript_path: "/t", cwd: world.root } as never, undefined,
  { signal: new AbortController().signal });
  const notice = (output as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
  expect(notice).toStartWith(`## Lanehouse role: research lane\nYou are a research lane in project "${world.root.split("/").at(-1)}", `
    + `started by its lead "Lead". Work only in ${world.root}.\nYou run as a chat inside Lanehouse`);
  query.echo(prompt);
  query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "ok" });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", lane.agentId.slice(0, 8))).code).toBe(EXIT.ok);
});

test("a STATUS line in the final message is the lane's report, with its result path", async () => {
  const lead = await leadChat();
  const { id } = await startLane(lead, "Wrote it.\nResult: `/tmp/result.md`\nSTATUS: DONE all checks pass",
    "--task", "task.md");
  expect(await lanehouse(lead, "lane", "wait", id)).toEqual({ code: EXIT.ok, out: `${id} reported\nSTATUS: DONE all checks pass`, err: "" });
  const read = (await lanehouse(lead, "lane", "read", id)).out;
  expect(read).toContain(`task: ${process.cwd()}/task.md`);
  expect(read).toContain("state: reported\n");
  expect(read).toContain("status: STATUS: DONE all checks pass\nresult: /tmp/result.md\n");
});

test("a new lane is titled by its task, with no Lane and role prefix", async () => {
  const lead = await leadChat();
  const title = (lane: Chat) => world.wire(async (_peer, _launchId, rows) => {
    const row = rows.find((entry) => entry.entity === "session" && entry.value.id === lane.sessionId);
    return row?.entity === "session" ? row.value.title : undefined;
  });
  const said = await startLane(lead, undefined, "--message", "please  research the\nflaky login test today ok");
  expect(await title(said.lane)).toBe("please research the flaky login test");
  const filed = await startLane(lead, undefined, "--task", "notes/plan-2c.md");
  expect(await title(filed.lane)).toBe("plan-2c");
  // The starter's own name wins over the task's.
  const named = await startLane(lead, undefined, "--name", "  Flaky login ", "--message", "please research the flaky login test");
  expect(await title(named.lane)).toBe("Flaky login");
  for (const name of ["", "  ", "two\nlines", "x".repeat(81), "\u200b"]) {
    const io = world.io(lead);
    expect(await runAgentCli(["lane", "start", "--role", "research", "--here", "--name", name, "--message", "hey"], io)).toBe(EXIT.usage);
    expect(io.stderr.join("\n")).toBe("--name is one line of 1 to 80 characters.");
  }
});

test("a lane ending STATUS: NEEDS_CONTEXT is reported with its word, not ended without status", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "Read the plan.\nSTATUS: NEEDS_CONTEXT need a decision", "--message", "go");
  expect(await lanehouse(lead, "lane", "wait", id)).toEqual({ code: EXIT.ok, out: `${id} reported\nSTATUS: NEEDS_CONTEXT need a decision\nRequest: ${await laneTurn(lane)}`, err: "" });
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tresearch\treported\tSTATUS: NEEDS_CONTEXT need a decision\there`);
});

// The report of an ended turn, read from the database with no lane command run, within `ms`.
async function savedReport(lane: Chat, ms = 2000) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  const read = () => db.query<{ turnId: string | null; report: string | null; line: string | null }, [string]>(
    `SELECT report_turn_id AS turnId, report, (${REPORT_LINE_SQL}) AS line FROM agent_links links WHERE agent_id = ?`).get(lane.agentId);
  for (const end = Date.now() + ms; Date.now() < end && !read()?.turnId;) await Bun.sleep(20);
  return read();
}

test("a lane's report is saved when its turn ends, with no wait, read or list", async () => {
  const lead = await leadChat();
  const { lane } = await startLane(lead, "Built it.\nSTATUS: DONE_WITH_CONCERNS one flaky test", "--message", "go");
  expect(await savedReport(lane)).toMatchObject({ report: "DONE", line: "STATUS: DONE_WITH_CONCERNS one flaky test" });
  const first = (await savedReport(lane))!.turnId;
  // A later wake finds nothing to do: the saved report stays the one for that turn. (Another chat's turn: the report
  // itself is now the lead's next message.)
  await world.say(await world.openChat("Plain"), "anything");
  expect((await savedReport(lane))!.turnId).toBe(first);
});

test("a newer turn that ends while an older turn's report is being read still gets its own report", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "go");
  const original = CommandService.prototype.chatLastReply;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    const reply = await original.call(this, target);
    if (target.agentId === lane.agentId && ++reads === 1) {
      entered.resolve();
      await release.promise;
    }
    return reply;
  };
  try {
    await world.reply(lane, "STATUS: DONE first", before);
    await entered.promise;
    // Turn B ends while turn A's read is held; A's result is then stale and must not hide B's.
    await world.say(lane, "second", "STATUS: BLOCKED second");
    release.resolve();
    using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
    const latest = () => db.query<{ saved: number; report: string | null; line: string | null }, [string]>(`
      SELECT chats.turn_id IS links.report_turn_id AS saved, links.report AS report, (${REPORT_LINE_SQL}) AS line
      FROM protocol_chats chats JOIN agent_links links USING (agent_id) WHERE agent_id = ?`).get(lane.agentId);
    for (const end = Date.now() + 2000; Date.now() < end && !latest()?.saved;) await Bun.sleep(20);
    expect(latest()).toEqual({ saved: 1, report: "BLOCKED", line: "STATUS: BLOCKED second" });
  } finally {
    release.resolve();
    CommandService.prototype.chatLastReply = original;
  }
});

test("a lane whose report read fails says so in the log once, with its id, until it succeeds", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "go");
  // Its turns are the other writes: the lead's next message is the report.
  const plain = await world.openChat("Plain");
  const original = CommandService.prototype.chatLastReply;
  let failing = "the transcript is gone";
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    if (failing && target.agentId === lane.agentId) throw new Error(failing);
    return original.call(this, target);
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(" ")); };
  const ours = () => warned.filter((line) => line.includes(lane.agentId.slice(0, 8)));
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done();) await Bun.sleep(20);
  };
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  const saved = () => db.query<{ line: string | null }, [string]>(`SELECT (${REPORT_LINE_SQL}) AS line FROM agent_links links WHERE agent_id = ?`)
    .get(lane.agentId)?.line;
  try {
    await world.reply(lane, "STATUS: DONE one", before);
    await until(() => ours().length > 0);
    expect(ours()).toEqual([`Lanehouse could not read lane ${lane.agentId.slice(0, 8)}'s report: the transcript is gone`]);
    // The same failure on the next publishing write is not logged again.
    await world.say(plain, "again");
    await Bun.sleep(200);
    expect(ours()).toHaveLength(1);
    failing = "";
    await world.say(plain, "and again");
    await until(() => saved() === "STATUS: DONE one");
    expect(saved()).toBe("STATUS: DONE one");
    // After a success, a new failure is logged again.
    failing = "the transcript is gone";
    await world.say(lane, "two", "STATUS: BLOCKED two");
    await until(() => ours().length > 1);
    expect(ours()).toHaveLength(2);
  } finally {
    console.warn = warn;
    CommandService.prototype.chatLastReply = original;
  }
}, 30_000);

test("a lane command that reads the report clears the logged failure, so the next failure logs again", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "go");
  const original = CommandService.prototype.chatLastReply;
  let failing = true;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    if (failing && target.agentId === lane.agentId) throw new Error("the transcript is gone");
    return original.call(this, target);
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(" ")); };
  const ours = () => warned.filter((line) => line.includes(lane.agentId.slice(0, 8)));
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done();) await Bun.sleep(20);
  };
  try {
    await world.reply(lane, "STATUS: DONE first", before);
    await until(() => ours().length > 0);
    expect(ours()).toHaveLength(1);
    failing = false;
    expect((await lanehouse(lead, "lane", "list")).out).toContain("STATUS: DONE first");
    failing = true;
    await world.say(lane, "two", "STATUS: BLOCKED two");
    await until(() => ours().length > 1);
    expect(ours()).toHaveLength(2);
  } finally {
    console.warn = warn;
    CommandService.prototype.chatLastReply = original;
  }
}, 30_000);

test("two lanes whose report reads fail the same way are each logged once", async () => {
  const lead = await leadChat();
  const x = await startLane(lead, undefined, "--here", "--message", "first");
  await world.fake.liveQuery(x.before);
  const y = await startLane(lead, undefined, "--here", "--message", "second");
  await world.fake.liveQuery(y.before);
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = async function () {
    throw new Error("the transcript is gone");
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(" ")); };
  const of = (lane: Chat) => warned.filter((line) => line.includes(lane.agentId.slice(0, 8)));
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done();) await Bun.sleep(20);
  };
  try {
    for (const { lane, before } of [x, y]) {
      const query = await world.fake.liveQuery(before);
      world.queries.set(lane.agentId, query);
      query.init();
      query.echo((await query.nextPrompt())!);
      query.final(`msg_${lane.agentId}`, { type: "text", text: "STATUS: DONE" });
      query.result();
    }
    await until(() => of(x.lane).length > 0 && of(y.lane).length > 0);
    await world.say(lead, "again");
    await Bun.sleep(200);
    expect([of(x.lane).length, of(y.lane).length]).toEqual([1, 1]);
  } finally {
    console.warn = warn;
    CommandService.prototype.chatLastReply = original;
  }
}, 30_000);

test("a lane that closes while its report read fails leaves no logged failure behind", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "go");
  type Inside = { reconcile(laneId: string): Promise<void>; reportErrors: Map<string, string> };
  const proto = LaneService.prototype as unknown as Inside;
  const reconcile = proto.reconcile;
  let service: Inside | undefined;
  proto.reconcile = function (this: Inside, laneId: string) {
    service = this;
    return reconcile.call(this, laneId);
  };
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    if (target.agentId === lane.agentId) throw new Error("the transcript is gone");
    return original.call(this, target);
  };
  const warn = console.warn;
  console.warn = () => {};
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 3000; Date.now() < end && !done();) await Bun.sleep(20);
  };
  try {
    await world.reply(lane, "STATUS: DONE one", before);
    await until(() => !!service?.reportErrors.has(lane.agentId));
    expect(service!.reportErrors.has(lane.agentId)).toBe(true);
    expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
    expect(sessionOpen(lane)).toBe(false);
    await world.say(lead, "after the close");
    await until(() => !service!.reportErrors.has(lane.agentId));
    expect(service!.reportErrors.has(lane.agentId)).toBe(false);
  } finally {
    console.warn = warn;
    CommandService.prototype.chatLastReply = original;
    proto.reconcile = reconcile;
  }
}, 30_000);

test("a report read that fails after its lane closed neither logs nor keeps a failure", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "go");
  type Inside = { reconcile(laneId: string): Promise<void>; reportErrors: Map<string, string> };
  const proto = LaneService.prototype as unknown as Inside;
  const reconcile = proto.reconcile;
  let service: Inside | undefined;
  proto.reconcile = function (this: Inside, laneId: string) {
    service = this;
    return reconcile.call(this, laneId);
  };
  const original = CommandService.prototype.chatLastReply;
  const entered = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    if (target.agentId !== lane.agentId) return original.call(this, target);
    entered.resolve();
    await fail.promise;
    throw new Error("the transcript is gone");
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(" ")); };
  try {
    await world.reply(lane, "STATUS: DONE one", before);
    await entered.promise;
    // The lane closes while its read is held; close's own wait is not on the held read.
    expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
    expect(sessionOpen(lane)).toBe(false);
    fail.resolve();
    await Bun.sleep(100);
    expect(warned.filter((line) => line.includes(lane.agentId.slice(0, 8)))).toEqual([]);
    expect(service!.reportErrors.has(lane.agentId)).toBe(false);
  } finally {
    fail.resolve();
    console.warn = warn;
    CommandService.prototype.chatLastReply = original;
    proto.reconcile = reconcile;
  }
}, 30_000);

test("when the store cannot say whether a lane is open, its failed read is still logged once", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "go");
  const read = CommandService.prototype.chatLastReply;
  const facts = LaneState.prototype.facts;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    if (target.agentId === lane.agentId) throw new Error("the transcript is gone");
    return read.call(this, target);
  };
  LaneState.prototype.facts = function (this: LaneState, agentId: string) {
    if (agentId === lane.agentId) throw new Error("the database is busy");
    return facts.call(this, agentId);
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => { warned.push(parts.join(" ")); };
  const ours = () => warned.filter((line) => line.includes(lane.agentId.slice(0, 8)));
  try {
    await world.reply(lane, "STATUS: DONE one", before);
    for (const end = Date.now() + 3000; Date.now() < end && !ours().length;) await Bun.sleep(20);
    await world.say(lead, "again");
    await Bun.sleep(200);
    expect(ours()).toEqual([`Lanehouse could not read lane ${lane.agentId.slice(0, 8)}'s report: the transcript is gone`]);
  } finally {
    console.warn = warn;
    CommandService.prototype.chatLastReply = read;
    LaneState.prototype.facts = facts;
  }
}, 30_000);

test("a lane that completes while another lane's report read ends still gets its report, with no command", async () => {
  const lead = await leadChat();
  const x = await startLane(lead, undefined, "--here", "--message", "first");
  await world.fake.liveQuery(x.before);
  const y = await startLane(lead, undefined, "--here", "--message", "second");
  await world.fake.liveQuery(y.before);
  const prep = async ({ lane, before }: { lane: Chat; before: number }) => {
    const query = await world.fake.liveQuery(before);
    world.queries.set(lane.agentId, query);
    query.init();
    query.echo((await query.nextPrompt())!);
    query.final(`msg_${lane.agentId}`, { type: "text", text: `STATUS: DONE ${lane.agentId.slice(0, 8)}` });
    return query;
  };
  const first = await prep(x);
  const second = await prep(y);
  await Bun.sleep(70);
  const read = CommandService.prototype.chatLastReply;
  const list = LaneService.prototype.list;
  const gate = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    const result = await read.call(this, target);
    if (target.agentId === x.lane.agentId) {
      reading.resolve();
      await gate.promise;
    }
    return result;
  };
  LaneService.prototype.list = function (this: LaneService, ...args: Parameters<LaneService["list"]>) {
    const result = list.apply(this, args);
    listing.resolve();
    return result;
  };
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  const saved = () => db.query<{ outcome: string | null; saved: number }, [string]>(`SELECT chats.outcome AS outcome,
    chats.turn_id IS links.report_turn_id AS saved FROM protocol_chats chats JOIN agent_links links USING (agent_id)
    WHERE agent_id = ?`).get(y.lane.agentId);
  try {
    first.result();
    await reading.promise;
    const pending = lanehouse(lead, "lane", "list");
    await listing.promise;
    gate.resolve();
    second.result();
    await pending;
    for (const end = Date.now() + 1500; Date.now() < end && !saved()?.saved;) await Bun.sleep(20);
    expect(saved()).toEqual({ outcome: "completed", saved: 1 });
  } finally {
    gate.resolve();
    CommandService.prototype.chatLastReply = read;
    LaneService.prototype.list = list;
  }
}, 30_000);

test("a reconcile leaves the in-flight map in the step its work ends, also when it has nothing to do", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "STATUS: DONE first", "--message", "go");
  expect(await savedReport(lane)).toMatchObject({ report: "DONE" });
  type Inside = { reconcile(laneId: string): Promise<void>; reconciling: Map<string, Promise<void>> };
  const proto = LaneService.prototype as unknown as Inside;
  const reconcile = proto.reconcile;
  const seen: { left: boolean; fresh: boolean }[] = [];
  proto.reconcile = function (this: Inside, laneId: string) {
    const work = reconcile.call(this, laneId);
    if (laneId === lane.agentId) {
      // The report is already saved, so the work returns at once: nothing may be left in flight for it, and the
      // next call starts its own check instead of joining this finished one.
      const again = reconcile.call(this, laneId);
      seen.push({ left: !this.reconciling.has(laneId), fresh: again !== work });
    }
    return work;
  };
  try {
    expect((await lanehouse(lead, "lane", "read", id)).code).toBe(EXIT.ok);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual(seen.map(() => ({ left: true, fresh: true })));
  } finally {
    proto.reconcile = reconcile;
  }
});

test("a check that comes right after a report read ends starts its own read, not the finished one", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "go");
  type Inside = { reconcile(laneId: string): Promise<void>; reportErrors: Map<string, string> };
  const read = CommandService.prototype.chatLastReply;
  const held = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<Inside>();
  const reconcile = (LaneService.prototype as unknown as Inside).reconcile;
  let service: Inside | undefined;
  (LaneService.prototype as unknown as Inside).reconcile = function (this: Inside, laneId: string) {
    service = this;
    return reconcile.call(this, laneId);
  };
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    const reply = await read.call(this, target);
    if (target.agentId === lane.agentId) {
      reading.resolve(service!);
      await held.promise;
    }
    return reply;
  };
  try {
    await world.reply(lane, "STATUS: DONE one", before);
    const inside = await reading.promise;
    const work = inside.reconcile(lane.agentId);
    // The window comes from the read itself, not from a count of promise steps: the work's last step clears the
    // lane's logged failure, and a check queued in that step runs before any promise step after the work.
    const next = Promise.withResolvers<{ check: Promise<void> }>();
    const errors = inside.reportErrors;
    const deleteError = errors.delete.bind(errors);
    errors.delete = (laneId: string) => {
      if (laneId === lane.agentId) queueMicrotask(() => next.resolve({ check: inside.reconcile(lane.agentId) }));
      return deleteError(laneId);
    };
    held.resolve();
    await work;
    expect((await next.promise).check).not.toBe(work);
    errors.delete = deleteError;
  } finally {
    held.resolve();
    CommandService.prototype.chatLastReply = read;
    (LaneService.prototype as unknown as Inside).reconcile = reconcile;
  }
});

test("eight stale report reads in a row still end with the latest turn's report", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "go");
  const original = CommandService.prototype.chatLastReply;
  const held = Array.from({ length: 8 }, () => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }));
  let reads = 0;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    const reply = await original.call(this, target);
    const gate = target.agentId === lane.agentId ? held[reads++] : undefined;
    if (gate) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    return reply;
  };
  try {
    await world.reply(lane, "STATUS: DONE turn 1", before);
    // Each held read goes stale: the next turn ends before it is released.
    for (let turn = 2; turn <= 9; turn++) {
      const gate = held[turn - 2]!;
      await gate.entered.promise;
      await world.say(lane, `turn ${turn}`, `STATUS: BLOCKED turn ${turn}`);
      gate.release.resolve();
    }
    using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
    const latest = () => db.query<{ saved: number; line: string | null }, [string]>(`
      SELECT chats.turn_id IS links.report_turn_id AS saved, (${REPORT_LINE_SQL}) AS line
      FROM protocol_chats chats JOIN agent_links links USING (agent_id) WHERE agent_id = ?`).get(lane.agentId);
    for (const end = Date.now() + 3000; Date.now() < end && !latest()?.saved;) await Bun.sleep(20);
    expect(latest()).toEqual({ saved: 1, line: "STATUS: BLOCKED turn 9" });
  } finally {
    for (const gate of held) gate.release.resolve();
    CommandService.prototype.chatLastReply = original;
  }
}, 30_000);

test("a failed lane turn is saved as STOPPED when it ends, with no lane command", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  query.result(true);
  expect(await savedReport(lane)).toMatchObject({ report: "STOPPED", line: null });
});

test("a first message the chat refuses closes the half-made lane and returns the refusal", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "research", "--here", "--message", "/clear");
  expect(started.code).toBe(EXIT.error);
  expect(started.err).toContain("its first message was not sent");
  expect(started.err).toContain("the lane was closed");
  expect((await lanehouse(lead, "lane", "list")).out).toBe("no open lanes");
  const sessions = await world.wire(async (_peer, _launchId, rows) =>
    rows.filter((row) => row.entity === "session" && row.value.id !== lead.sessionId && !row.value.closedAt));
  expect(sessions).toEqual([]);
});

test("the report comes from the whole final message, also past the 16k characters read shows", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  query.final("msg_long", { type: "text", text: "a".repeat(9000) },
    { type: "text", text: `${"b".repeat(8000)}\nResult: report.md\nSTATUS: DONE long` });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: DONE long`);
  expect((await lanehouse(lead, "lane", "read", id)).out).toContain("status: STATUS: DONE long\nresult: report.md\n");

  expect((await lanehouse(lead, "lane", "send", id, "again")).code).toBe(EXIT.ok);
  query.echo((await query.nextPrompt())!);
  query.final("msg_one", { type: "text", text: `${"c".repeat(17_000)}\nSTATUS: BLOCKED one block` });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: BLOCKED one block\nRequest: ${await laneTurn(lane)}`);
});

test("send to a working lane exits 4, wait times out with 6, and a send after the turn ends starts the next turn", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  expect((await lanehouse(lead, "lane", "send", id, "more")).code).toBe(EXIT.busy);
  expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "1")).code).toBe(EXIT.timeout);
  await world.reply(lane, "STATUS: CHECKPOINT which option?", before);
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: CHECKPOINT which option?\nRequest: ${await laneTurn(lane)}`);

  expect(await lanehouse(lead, "lane", "send", id, "option", "A")).toEqual({ code: EXIT.ok, out: `sent to lane ${id}`, err: "" });
  const query = world.queries.get(lane.agentId)!;
  const next = (await query.nextPrompt())!;
  expect(JSON.stringify(next.message.content)).toContain("option A");
  query.echo(next);
  query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "Took A.\nSTATUS: DONE" });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: DONE`);
});

test("wait keeps its deadline while the lane's reply is still being read", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  // The report is read when the turn ends: that read is the slow one, and wait joins it.
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = async function (this: CommandService, target) {
    await Bun.sleep(1600);
    return original.call(this, target);
  };
  try {
    await world.reply(lane, "STATUS: DONE slow", before);
    for (let i = 0; i < 200 && outcome(lane) !== "completed"; i++) await Bun.sleep(10);
    expect(outcome(lane)).toBe("completed");
    const started = performance.now();
    expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "1")).code).toBe(EXIT.timeout);
    expect(performance.now() - started).toBeLessThan(1400);
  } finally {
    CommandService.prototype.chatLastReply = original;
  }
});

test("a lane asking its lead still waits for an answer, and wait returns the question", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  void query.ask([{ question: "Which?", header: "Pick", multiSelect: false,
    options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
  expect((await lanehouse(lead, "lane", "wait", id)).out).toMatch(new RegExp(`^Lane ${id} asks.*Request: [a-f0-9-]{36}.*\\nLane question text begins\\nq1 Which[?]`, "mu"));
  expect((await lanehouse(lead, "lane", "send", id, "x")).code).toBe(EXIT.busy);
});

test("wait and list show a report only for the lane's last ended turn, never an earlier turn's", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "STATUS: DONE previous", "--message", "hey");
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: DONE previous`);
  expect((await lanehouse(lead, "lane", "send", id, "next")).code).toBe(EXIT.ok);
  const query = world.queries.get(lane.agentId)!;
  query.echo((await query.nextPrompt())!);
  void query.ask([{ question: "Which?", header: "Pick", multiSelect: false,
    options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
  const waiting = await lanehouse(lead, "lane", "wait", id);
  expect(waiting).toEqual({ code: EXIT.ok, out: expect.stringContaining(`Lane ${id} asks.`), err: "" });
  expect(waiting.out).not.toContain("STATUS: DONE previous");
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tresearch\twaiting_on_you\t\there\tquestion`);
});

test("a failed turn leaves the lane stopped; close interrupts a running turn, then closes the chat", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  query.result(true);
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} stopped`);

  expect((await lanehouse(lead, "lane", "send", id, "again")).code).toBe(EXIT.ok);
  query.echo((await query.nextPrompt())!);
  const closing = lanehouse(lead, "lane", "close", id);
  for (let i = 0; i < 100 && !query.interrupts; i++) await Bun.sleep(10);
  expect(query.interrupts).toBe(1);
  query.result(true);
  expect((await closing)).toMatchObject({ code: EXIT.ok, out: `lane ${id} closed.` });
  expect((await lanehouse(lead, "lane", "list")).out).toBe("no open lanes");
  expect((await lanehouse(lead, "lane", "read", id)).out).toContain("state: closed");
  expect((await lanehouse(lane, "role")).out).toBe("none");
});

test("a project that is not a git repository needs --here; a git project gets the lane its own worktree, and close names it", async () => {
  const lead = await leadChat();
  const plain = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey");
  expect(plain.code).toBe(EXIT.usage);
  expect(plain.err).toContain("not a git repository");

  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey");
  expect(started.code).toBe(EXIT.ok);
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  expect(worktree).not.toBe(world.root);
  const id = /^lane ([0-9a-f]{8})/u.exec(started.out)![1]!;
  const lane = await laneChat(id);
  await world.reply(lane, "ok", before);
  expect(world.queries.get(lane.agentId)!.options.cwd).toBe(worktree);
  const branch = (await Bun.$`git -C ${worktree} branch --show-current`.text()).trim();
  expect(branch).not.toBe("");
  expect(await lanehouse(lead, "lane", "close", id)).toEqual(
    { code: EXIT.ok, out: `lane ${id} closed. Its worktree is kept at ${worktree} (branch ${branch}).`, err: "" });
});

// A git project with one commit, and a lane started in a new worktree; returns the lane and its folder.
async function worktreeLane(lead: Chat) {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey");
  expect(started.code).toBe(EXIT.ok);
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const id = /^lane ([0-9a-f]{8})/u.exec(started.out)![1]!;
  const lane = await laneChat(id);
  await world.reply(lane, "ok", before);
  const branch = (await Bun.$`git -C ${worktree} branch --show-current`.text()).trim();
  return { id, lane, worktree, branch };
}

test("lane close --remove-worktree refuses a dirty checkout and removes it once clean, keeping the branch", async () => {
  const lead = await leadChat();
  const { id, worktree, branch } = await worktreeLane(lead);
  const notes = join(worktree, "notes.txt");
  await writeFile(notes, "unfinished work\n");
  const dirty = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
  expect(dirty.code).toBe(EXIT.error);
  expect(dirty.err).toContain("notes.txt");
  expect(await readFile(notes, "utf8")).toBe("unfinished work\n");
  expect((await lanehouse(lead, "lane", "list")).out).toContain(id);

  await rm(notes);
  expect(await lanehouse(lead, "lane", "close", id, "--remove-worktree")).toEqual({
    code: EXIT.ok, out: `lane ${id} closed. Its worktree was removed (branch ${branch} kept).`, err: "",
  });
  expect(await Bun.file(join(worktree, ".git")).exists()).toBe(false);
  expect((await Bun.$`git -C ${world.root} branch --list ${branch}`.text()).trim()).toBe(branch);
  expect((await lanehouse(lead, "lane", "read", id)).out).toContain("state: closed");
});

test("lane list ends each line with the lane's worktree folder, or here for a project-folder lane", async () => {
  const lead = await leadChat();
  const { id, worktree } = await worktreeLane(lead);
  const here = await lanehouse(lead, "lane", "start", "--role", "research", "--here", "--message", "hey");
  const hereId = /^lane ([0-9a-f]{8})/u.exec(here.out)![1]!;
  const rows = (await lanehouse(lead, "lane", "list")).out.split("\n").map((line) => line.split("\t"));
  expect(rows.find((row) => row[0] === id)!.at(-1)).toBe(worktree);
  expect(rows.find((row) => row[0] === hereId)!.at(-1)).toBe("here");
  expect(rows.every((row) => row.length === 5)).toBe(true);
});

test("a lane started in an existing worktree path lists that path, not here", async () => {
  const lead = await leadChat();
  const first = await worktreeLane(lead);
  const opened = await lanehouse(lead, "lane", "start", "--role", "review", "--worktree", first.worktree, "--message", "hey");
  const id = /^lane ([0-9a-f]{8})/u.exec(opened.out)![1]!;
  const row = (await lanehouse(lead, "lane", "list")).out.split("\n").map((line) => line.split("\t")).find((r) => r[0] === id)!;
  expect(row.at(-1)).toBe(first.worktree);
});

async function writeToolFile(worktree: string, relative: string) {
  await mkdir(join(worktree, relative, ".."), { recursive: true });
  await writeFile(join(worktree, relative), "tool scratch\n");
}

test("lane close --remove-worktree removes a worktree whose only untracked files are tool-owned", async () => {
  const lead = await leadChat();
  const { id, worktree, branch } = await worktreeLane(lead);
  await writeToolFile(worktree, ".claude/context/a.md");
  await writeToolFile(worktree, ".claude/continuity/ledger/b.md");
  expect(await lanehouse(lead, "lane", "close", id, "--remove-worktree")).toEqual({
    code: EXIT.ok, out: `lane ${id} closed. Its worktree was removed (branch ${branch} kept).`, err: "",
  });
  expect(await Bun.file(join(worktree, ".git")).exists()).toBe(false);
});

test("a tool-owned file beside another changed file still fails WORKTREE_DIRTY, naming only the other file", async () => {
  const lead = await leadChat();
  const { id, worktree } = await worktreeLane(lead);
  await writeToolFile(worktree, ".claude/context/a.md");
  await writeFile(join(worktree, "notes.txt"), "work\n");
  const refused = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
  expect(refused.code).toBe(EXIT.error);
  expect(refused.err).toContain("1 changed or untracked file (notes.txt)");
  expect(refused.err).not.toContain(".claude");
  expect(await readFile(join(worktree, "notes.txt"), "utf8")).toBe("work\n");
});

test("a modified tracked file under .claude/ still counts as dirty", async () => {
  const lead = await leadChat();
  await Bun.$`git -C ${world.root} init -q -b main`;
  await mkdir(join(world.root, ".claude/context"), { recursive: true });
  await writeFile(join(world.root, ".claude/context/kept.md"), "one\n");
  await Bun.$`git -C ${world.root} add . && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q -m init`;
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--message", "hey");
  expect(started.code).toBe(EXIT.ok);
  const worktree = /worktree: (\S+)/u.exec(started.out)![1]!;
  const id = /^lane ([0-9a-f]{8})/u.exec(started.out)![1]!;
  await world.reply(await laneChat(id), "ok", before);
  await writeFile(join(worktree, ".claude/context/kept.md"), "two\n");
  const refused = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
  expect(refused.code).toBe(EXIT.error);
  expect(refused.err).toContain(".claude/");
  expect(await readFile(join(worktree, ".claude/context/kept.md"), "utf8")).toBe("two\n");
});

for (const condition of ["dirty", "shared"] as const) {
  test(`lane close --remove-worktree refuses a ${condition} checkout before interrupting a working lane`, async () => {
    const lead = await leadChat();
    const { id, lane, worktree } = await worktreeLane(lead);
    if (condition === "dirty") {
      await writeFile(join(worktree, "notes.txt"), "unfinished work\n");
    } else {
      const opened = await lanehouse(lead, "lane", "start", "--role", "review", "--worktree", worktree, "--message", "review");
      expect(opened.code).toBe(EXIT.ok);
    }
    expect((await lanehouse(lead, "lane", "send", id, "keep working")).code).toBe(EXIT.ok);
    const query = world.queries.get(lane.agentId)!;
    query.echo((await query.nextPrompt())!);
    const interrupt = query.interrupt.bind(query);
    query.interrupt = () => {
      const result = interrupt();
      query.result(true);
      return result;
    };
    const refused = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
    expect(refused.code).toBe(condition === "dirty" ? EXIT.error : EXIT.busy);
    expect(query.interrupts).toBe(0);
    expect(outcome(lane)).toBe("running");
    expect(await Bun.file(join(worktree, ".git")).exists()).toBe(true);
  });
}

test("lane close --remove-worktree refuses an already closed lane and names its kept checkout", async () => {
  const lead = await leadChat();
  const { id, worktree } = await worktreeLane(lead);
  expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
  const refused = await lanehouse(lead, "lane", "close", id, "--remove-worktree");
  expect(refused.code).toBe(EXIT.error);
  expect(refused.err).toContain("already closed");
  expect(refused.err).toContain(worktree);
  expect(await Bun.file(join(worktree, ".git")).exists()).toBe(true);
});

test("close does not name a worktree another open lane still uses; the last lane in it does", async () => {
  const lead = await leadChat();
  const first = await worktreeLane(lead);
  const before = world.fake.queries.length;
  const opened = await lanehouse(lead, "lane", "start", "--role", "review", "--worktree", first.worktree, "--message", "hey");
  expect(opened).toMatchObject({ code: EXIT.ok, err: "" });
  expect(opened.out).toContain(`worktree: ${first.worktree}`);
  const second = /^lane ([0-9a-f]{8})/u.exec(opened.out)![1]!;
  await world.reply(await laneChat(second), "ok", before);

  const shared = await lanehouse(lead, "lane", "close", first.id, "--remove-worktree");
  expect(shared.code).toBe(EXIT.busy);
  expect(await Bun.file(join(first.worktree, ".git")).exists()).toBe(true);
  expect(await lanehouse(lead, "lane", "close", first.id)).toEqual({ code: EXIT.ok, out: `lane ${first.id} closed.`, err: "" });
  expect(await lanehouse(lead, "lane", "close", second)).toEqual(
    { code: EXIT.ok, out: `lane ${second} closed. Its worktree is kept at ${first.worktree} (branch ${first.branch}).`, err: "" });
});

test("close does not name the worktree of a lead that was once a lane, for a --here lane it started", async () => {
  const lead = await leadChat();
  const promoted = await worktreeLane(lead);
  await world.setLead(promoted.lane, lead);
  const before = world.fake.queries.length;
  const opened = await lanehouse(promoted.lane, "lane", "start", "--role", "research", "--here", "--message", "hey");
  expect(opened).toMatchObject({ code: EXIT.ok, err: "" });
  expect(opened.out).toContain(`worktree: ${promoted.worktree}`);
  const id = /^lane ([0-9a-f]{8})/u.exec(opened.out)![1]!;
  await world.reply(await laneChat(id), "ok", before);
  expect(await lanehouse(promoted.lane, "lane", "close", id)).toEqual({ code: EXIT.ok, out: `lane ${id} closed.`, err: "" });
});

test("close of the last lane in a worktree whose folder is gone does not say the folder is kept", async () => {
  const lead = await leadChat();
  const { id, worktree } = await worktreeLane(lead);
  await rm(worktree, { recursive: true, force: true });
  world.fake.save(world.queries.get(lead.agentId)!.options.sessionId!, world.root, []);
  world.queries.clear();
  await world.launch.stop();
  await world.start();
  await world.say(lead, "Close the lane with the missing folder.");
  expect(await lanehouse(lead, "lane", "close", id)).toEqual({ code: EXIT.ok, out: `lane ${id} closed.`, err: "" });
});

test("close of the last lane in a worktree whose folder went away during this launch does not say the folder is kept", async () => {
  const lead = await leadChat();
  const { id, worktree } = await worktreeLane(lead);
  await rename(worktree, `${worktree}-moved`);
  expect(await lanehouse(lead, "lane", "close", id)).toEqual({ code: EXIT.ok, out: `lane ${id} closed.`, err: "" });
});

test("an unknown verb named like an Object property is a usage error with exit 2", async () => {
  const lead = await leadChat();
  for (const verb of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    expect((await lanehouse(lead, "lane", verb, "--timeout", "1")).code).toBe(EXIT.usage);
  }
});

test("usage errors exit 2 and help exits 0", async () => {
  const lead = await leadChat();
  expect((await lanehouse(lead, "lane", "start", "--role", "build")).code).toBe(EXIT.usage);
  expect((await lanehouse(lead, "lane", "start", "--role", "build", "--task", "a", "--message", "b")).code).toBe(EXIT.usage);
  expect((await lanehouse(lead, "lane", "start", "--role", "build", "--message", "b", "--agent", "other")).code).toBe(EXIT.usage);
  expect((await lanehouse(lead, "lane", "wait", "abcdef12", "--timeout", "600")).code).toBe(EXIT.usage);
  expect((await lanehouse(lead, "lane", "read", "abcdef12")).code).toBe(EXIT.notFound);
  const help = await lanehouse(lead, "lane", "start", "--help");
  expect(help.code).toBe(EXIT.ok);
  expect(help.out).toContain("A lane is a chat that Lanehouse runs: Claude, or Codex with --agent codex. Lanehouse does not check");
  expect((await lanehouse(lead, "lane", "--help")).out).toContain("A lane is a chat that Lanehouse runs: a Claude chat, or a Codex chat (--agent codex). <lane> is its id");
  expect(help.out).toContain("(for example because of the data in its repository), do not start a lane there.");
  expect((await lanehouse(lead, "lane", "--help")).out).toContain("Exit codes: 0 ok, 1 refused or failed (the message says why), 2 usage,");
});

test("an option of another verb is a usage error with exit 2, and nothing is done", async () => {
  const lead = await leadChat();
  const { id } = await startLane(lead, "ok", "--message", "hey");
  for (const args of [["close", id, "--here"], ["close", id, "--timeout", "5"], ["read", id, "--role", "x"],
    ["send", id, "x", "--worktree", "new"], ["wait", id, "--message", "x"], ["list", "--task", "t.md"]]) {
    const result = await lanehouse(lead, "lane", ...args);
    expect(result.code).toBe(EXIT.usage);
    expect(result.err).toStartWith(`--${args.find((arg) => arg.startsWith("--"))!.slice(2)} is not an option of lane ${args[0]}`);
  }
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tresearch\tended_without_status\t\there`);
});

// The lane's turn outcome as the store has it, read without going through the lane verbs (which would report it).
function outcome(lane: Chat) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ outcome: string | null }, [string]>("SELECT outcome FROM protocol_chats WHERE agent_id = ?")
    .get(lane.agentId)?.outcome;
}

const laneTurn = (lane: Chat) => world.wire(async (peer) => (await world.view(peer, lane)).turn?.id);
