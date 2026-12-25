import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Entity, Lane, ServerMessage } from "../../../packages/contracts/src/index.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { CLOSED_LANES_CAP, REPORT_LINE_SQL } from "../src/lanes/lane-state.ts";
import { StateStore } from "../src/store.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command, WireClient } from "./wire-client.ts";

// The browser feed carries each lane with its state computed on the server.
// Every frame here is parsed with the wire schema by WireClient, so a lane row that does not fit protocol 25 fails.
let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-feed-");
});

afterEach(async () => {
  await world.tearDown();
});

type Change = Extract<ServerMessage, { type: "state.change" }>;

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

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

async function startLane(lead: Chat, reply: string | undefined, ...args: string[]) {
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", ...args);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const lane = await laneChat(id);
  if (reply !== undefined) await world.reply(lane, reply, before);
  return { id, lane, before };
}

async function snapshotLanes() {
  return world.wire(async (_peer, _launchId, rows) => rows);
}

function laneIn(rows: Entity[], agentId: string): Lane | undefined {
  const row = rows.find((item) => item.entity === "lane" && item.value.id === agentId);
  return row?.entity === "lane" ? row.value : undefined;
}

// A live feed reader that keeps every state.change frame (not acknowledged automatically).
async function feed() {
  const peer = new WireClient(world.launch, false, 4000);
  await peer.open();
  const { rows } = await peer.snapshot();
  const next = (predicate: (change: Change["changes"][number]) => boolean) => peer.find((frame): frame is Change =>
    !(frame instanceof Uint8Array) && frame.type === "state.change" && frame.changes.some(predicate));
  return { peer, rows, next };
}

const laneUpsert = (agentId: string, state: Lane["state"]) => (change: Change["changes"][number]) =>
  change.kind === "upsert" && change.row.entity === "lane" && change.row.value.id === agentId && change.row.value.state === state;

async function gitProject() {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
}

test("acceptance: a lane's turn ends and the feed carries it from working to reported, with no lane command", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--here", "--message", "go");
  const reader = await feed();
  try {
    expect(laneIn(reader.rows, lane.agentId)).toMatchObject({ state: "working", role: "build", provider: "claude",
      sessionId: lane.sessionId, parentAgentId: lead.agentId });
    await world.reply(lane, "Built it.\nResult: /tmp/r.md\nSTATUS: DONE all checks pass", before);
    const change = await reader.next(laneUpsert(lane.agentId, "reported"));
    const row = change.changes.find(laneUpsert(lane.agentId, "reported"))!;
    expect(row.kind === "upsert" && row.row.value).toMatchObject({
      report: { kind: "DONE", word: "DONE", line: "STATUS: DONE all checks pass", resultPath: "/tmp/r.md" },
    });
  } finally {
    reader.peer.socket.close();
  }
});

test("NEEDS_CONTEXT is a CHECKPOINT kept as written; DONE_WITH_CONCERNS is DONE; no line has no report", async () => {
  const lead = await leadChat();
  const needs = await startLane(lead, "Read it.\nSTATUS: NEEDS_CONTEXT need a decision", "--here", "--message", "a");
  const done = await startLane(lead, "STATUS: DONE_WITH_CONCERNS one flaky test", "--here", "--message", "b");
  const silent = await startLane(lead, "Hey!", "--here", "--message", "c");
  for (const { id } of [needs, done, silent]) expect((await lanehouse(lead, "lane", "wait", id)).code).toBe(EXIT.ok);
  const rows = await snapshotLanes();
  expect(laneIn(rows, needs.lane.agentId)).toMatchObject({ state: "reported",
    report: { kind: "CHECKPOINT", word: "NEEDS_CONTEXT", line: "STATUS: NEEDS_CONTEXT need a decision" } });
  expect(laneIn(rows, done.lane.agentId)).toMatchObject({ state: "reported", report: { kind: "DONE", word: "DONE_WITH_CONCERNS" } });
  expect(laneIn(rows, silent.lane.agentId)!.state).toBe("ended_without_status");
  expect(laneIn(rows, silent.lane.agentId)!.report).toBeUndefined();
});

test("a STATUS word past 240 characters of padding still reaches the feed", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, `STATUS:${" ".repeat(240)}BLOCKED`, "--here", "--message", "a");
  expect((await lanehouse(lead, "lane", "wait", id)).code).toBe(EXIT.ok);
  expect(laneIn(await snapshotLanes(), lane.agentId)).toMatchObject({ state: "reported",
    report: { kind: "BLOCKED", word: "BLOCKED", line: "STATUS: BLOCKED" } });
});

test("a full-width line whose description ends in the status word keeps the word", async () => {
  const lead = await leadChat();
  const lane = await startLane(lead, "STATUS: DONE x", "--here", "--message", "a");
  expect((await lanehouse(lead, "lane", "wait", lane.id)).code).toBe(EXIT.ok);
  const head = "STATUS: NEEDS_CONTEXT ";
  const tail = " NEEDS_CONTEXT";
  const line = head + "x".repeat(240 - head.length - tail.length) + tail;
  expect(line).toHaveLength(240);
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.run("UPDATE agent_links SET report = 'CHECKPOINT', report_line = ? WHERE agent_id = ?", [line, lane.lane.agentId]);
  expect(laneIn(await snapshotLanes(), lane.lane.agentId))
    .toMatchObject({ report: { kind: "CHECKPOINT", word: "NEEDS_CONTEXT", line } });
});

test("a full-width line ending in a word the old parser never wrote keeps the word, as the CLI does", async () => {
  const lead = await leadChat();
  const line = `STATUS:${" ".repeat(220)}NEEDS_CONTEXT`;
  expect(line).toHaveLength(240);
  const lane = await startLane(lead, line, "--here", "--message", "a");
  const waited = await lanehouse(lead, "lane", "wait", lane.id);
  expect(waited.code).toBe(EXIT.ok);
  expect(waited.out).toContain("NEEDS_CONTEXT");
  expect(laneIn(await snapshotLanes(), lane.lane.agentId))
    .toMatchObject({ state: "reported", report: { kind: "CHECKPOINT", word: "NEEDS_CONTEXT" } });
});

test("a fresh padded CHECK and an old clipped CHECKPOINT each show their own word, also after reopening", async () => {
  const lead = await leadChat();
  const fresh = await startLane(lead, `STATUS:${" ".repeat(228)}CHECK`, "--here", "--message", "fresh");
  const legacy = await startLane(lead, "STATUS: DONE x", "--here", "--message", "legacy");
  const waited = await lanehouse(lead, "lane", "wait", fresh.id);
  expect(waited.code).toBe(EXIT.ok);
  expect(waited.out).toContain("CHECK");
  expect((await lanehouse(lead, "lane", "wait", legacy.id)).code).toBe(EXIT.ok);
  // What the 31a5b47 parser saved for a 240-wide CHECKPOINT line: the whole line trimmed and clipped.
  const clipped = `STATUS:${" ".repeat(228)}CHECKPOINT`.trim().slice(0, 240);
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    db.run("UPDATE agent_links SET report = 'CHECKPOINT', report_line = ? WHERE agent_id = ?", [clipped, legacy.lane.agentId]);
    const saved = db.query<{ line: string }, [string]>(`SELECT (${REPORT_LINE_SQL}) AS line FROM agent_links links WHERE agent_id = ?`)
      .get(fresh.lane.agentId)!;
    // A fresh line is saved normalized, so it can never end at the width limit with its token.
    expect(saved.line).toBe("STATUS: CHECK");
  }
  const expected = (rows: Awaited<ReturnType<typeof snapshotLanes>>) => {
    expect(laneIn(rows, fresh.lane.agentId)).toMatchObject({ report: { kind: "CHECKPOINT", word: "CHECK" } });
    expect(laneIn(rows, legacy.lane.agentId)).toMatchObject({ report: { kind: "CHECKPOINT", word: "CHECKPOINT" } });
  };
  expected(await snapshotLanes());
  await world.launch.stop();
  const store = new StateStore(world.dir);
  try {
    expected(store.snapshot().rows);
  } finally {
    store.close();
  }
});

test("a report saved by the 31a5b47 parser shows its saved kind, never a clipped word", async () => {
  const lead = await leadChat();
  const short = await startLane(lead, "STATUS: DONE x", "--here", "--message", "a");
  const cut = await startLane(lead, "STATUS: DONE y", "--here", "--message", "b");
  for (const { id } of [short, cut]) expect((await lanehouse(lead, "lane", "wait", id)).code).toBe(EXIT.ok);
  // The 31a5b47 parser trimmed the whole line and clipped it to 240 characters, word or not.
  const legacy = (spaces: number) => `STATUS:${" ".repeat(spaces)}BLOCKED`.trim().slice(0, 240);
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.run("UPDATE agent_links SET report = 'BLOCKED', report_line = ? WHERE agent_id = ?", [legacy(230), short.lane.agentId]);
  db.run("UPDATE agent_links SET report = 'BLOCKED', report_line = ? WHERE agent_id = ?", [legacy(240), cut.lane.agentId]);
  const rows = await snapshotLanes();
  expect(laneIn(rows, short.lane.agentId)).toMatchObject({ state: "reported", report: { kind: "BLOCKED", word: "BLOCKED" } });
  expect(laneIn(rows, cut.lane.agentId)).toMatchObject({ state: "reported", report: { kind: "BLOCKED", word: "BLOCKED" } });
});

test("a lane with a pending question is waiting_on_you in the feed", async () => {
  const lead = await leadChat();
  const { lane, before } = await startLane(lead, undefined, "--here", "--message", "hey");
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  query.echo((await query.nextPrompt())!);
  const reader = await feed();
  try {
    void query.ask([{ question: "Which?", header: "Pick", multiSelect: false,
      options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
    await reader.next(laneUpsert(lane.agentId, "waiting_on_you"));
  } finally {
    reader.peer.socket.close();
  }
});

async function pageStop(lane: Chat, query: Awaited<ReturnType<LaneWorld["reply"]>>, force = false) {
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, turn } = await world.view(peer, lane);
    const result = peer.command({ ...command("chat.interrupt", { ...lane, generation, turnId: turn!.id, ...(force && { force: true }) }), serverLaunchId });
    if (!force) {
      for (let attempt = 0; attempt < 50 && !query.interrupts; attempt++) await Bun.sleep(10);
      expect(query.interrupts).toBe(1);
      query.result(true);
    }
    expect((await result).status).toBe("applied");
  }, true);
}

test.each([false, true])("the feed marks a page Stop until heard and never sends a prompt (force: %s)", async (force) => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--here", "--message", "go");
  const query = await world.fake.liveQuery(before);
  query.init();
  query.echo((await query.nextPrompt())!);
  const reader = await feed();
  try {
    await pageStop(lane, query, force);
    await reader.next(laneUpsert(lane.agentId, "stopped"));
    expect(laneIn(await snapshotLanes(), lane.agentId)).toMatchObject({ state: "stopped", stoppedByUser: true });
    expect(world.fake.queries).toHaveLength(before + 1);
    expect((await lanehouse(lead, "lane", "read", id)).code).toBe(EXIT.ok);
    expect(laneIn(await snapshotLanes(), lane.agentId)).not.toHaveProperty("stoppedByUser");
  } finally {
    reader.peer.socket.close();
  }
});

test("a late acknowledgement of an older report leaves a newer user Stop visible", async () => {
  const lead = await leadChat();
  const { lane } = await startLane(lead, "STATUS: CHECKPOINT first report", "--here", "--message", "go");
  const leadQuery = world.queries.get(lead.agentId)!;
  const pendingReport = (await leadQuery.nextPrompt())!;
  expect(pendingReport.message.content).toContain("STATUS: CHECKPOINT first report");
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  const saved = () => db.query<{ report_turn_id: string; heard_turn_id: string | null }, [string]>(
    "SELECT report_turn_id, heard_turn_id FROM agent_links WHERE agent_id = ?").get(lane.agentId)!;
  const original = saved().report_turn_id;
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lane);
    expect((await peer.command({ ...command("chat.send", { ...lane, generation, text: "Next turn", effort: "default", approvals: true }),
      serverLaunchId })).status).toBe("accepted");
  }, true);
  const query = world.queries.get(lane.agentId)!;
  query.echo((await query.nextPrompt())!);
  await pageStop(lane, query);
  expect(laneIn(await snapshotLanes(), lane.agentId)).toHaveProperty("stoppedByUser", true);
  leadQuery.echo(pendingReport);
  leadQuery.result();
  for (let attempt = 0; attempt < 100 && saved().heard_turn_id !== original; attempt++) await Bun.sleep(10);
  expect(saved().heard_turn_id).toBe(original);
  expect(saved().report_turn_id).not.toBe(original);
  expect(laneIn(await snapshotLanes(), lane.agentId)).toHaveProperty("stoppedByUser", true);
});

test("a timed-out lane close does not make its eventual interruption look like a page Stop", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead, undefined, "--here", "--message", "go");
  const query = await world.fake.liveQuery(before);
  query.init();
  query.echo((await query.nextPrompt())!);
  const reader = await feed();
  try {
    const closing = lanehouse(lead, "lane", "close", id);
    for (let attempt = 0; attempt < 100 && !query.interrupts; attempt++) await Bun.sleep(10);
    expect(query.interrupts).toBe(1);
    world.clock.advance(6_000);
    expect(await closing).toMatchObject({ code: EXIT.busy, err: expect.stringContaining("did not stop in time") });
    query.result(true);
    await reader.next(laneUpsert(lane.agentId, "stopped"));
    expect(laneIn(await snapshotLanes(), lane.agentId)).not.toHaveProperty("stoppedByUser");
  } finally {
    reader.peer.socket.close();
  }
}, 20_000);

test("a closed lane stays while its worktree can be removed, with that worktree, and leaves once it is removed", async () => {
  await gitProject();
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "ok", "--message", "hey");
  expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
  const rows = await snapshotLanes();
  const closed = laneIn(rows, lane.agentId)!;
  expect(closed).toMatchObject({ state: "closed" });
  expect(closed.closedAt).toBeString();
  const worktree = rows.find((row) => row.entity === "worktree" && row.value.id === closed.worktreeId);
  expect(worktree?.entity === "worktree" && worktree.value).toMatchObject({ origin: "lanehouse", state: "ready" });

  const reader = await feed();
  try {
    const receipt = await reader.peer.command(command("worktree.remove", { worktreeId: closed.worktreeId }));
    expect(receipt.status).toBe("applied");
    await reader.next((change) => change.kind === "remove" && change.entity === "lane" && change.id === lane.agentId);
  } finally {
    reader.peer.socket.close();
  }
  expect(laneIn(await snapshotLanes(), lane.agentId)).toBeUndefined();
});

test("a closed lane whose worktree can still be removed survives the 30-day session prune", async () => {
  await gitProject();
  const lead = await leadChat();
  const kept = await startLane(lead, "ok", "--message", "kept");
  const gone = await startLane(lead, "ok", "--message", "gone");
  for (const { id } of [kept, gone]) expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
  const goneLane = laneIn(await snapshotLanes(), gone.lane.agentId)!;
  await world.wire(async (peer) => {
    expect((await peer.command(command("worktree.remove", { worktreeId: goneLane.worktreeId, force: true }))).status).toBe("applied");
  });
  await world.launch.stop();
  const store = new StateStore(world.dir);
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  try {
    const old = new Date(Date.now() - 31 * 86_400_000).toISOString();
    for (const lane of [kept.lane, gone.lane]) {
      db.run("UPDATE sessions SET closed_at = ?, body = json_set(body, '$.closedAt', ?) WHERE id = ?", [old, old, lane.sessionId]);
    }
    const before = store.snapshot();
    store.maintain();
    const after = store.snapshot();
    expect(laneIn(after.rows, kept.lane.agentId)).toMatchObject({ state: "closed", closedAt: old });
    // The lane whose worktree is gone is pruned with its session, as any closed chat is.
    expect(db.query("SELECT 1 FROM sessions WHERE id = ?").get(gone.lane.sessionId)).toBeNull();
    // Pruning changed no row the browser holds, so nothing was published and the feed head is unchanged.
    expect(after.rows).toEqual(before.rows);
    expect(after.cursor).toEqual(before.cursor);
  } finally {
    store.close();
  }
});

test("the kept-lane rule: a missing worktree keeps its closed lane, one Lanehouse did not make does not", async () => {
  await gitProject();
  const lead = await leadChat();
  const lanes = { ready: "", missing: "", foreign: "" };
  for (const name of Object.keys(lanes) as (keyof typeof lanes)[]) {
    const started = await startLane(lead, "ok", "--message", name);
    expect((await lanehouse(lead, "lane", "close", started.id)).code).toBe(EXIT.ok);
    lanes[name] = started.lane.agentId;
  }
  const rows = await snapshotLanes();
  const worktreeOf = (agentId: string) => laneIn(rows, agentId)!.worktreeId;
  await world.launch.stop();
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    db.run("UPDATE worktrees SET body = json_set(body, '$.state', 'missing') WHERE id = ?", [worktreeOf(lanes.missing)]);
    db.run("UPDATE worktrees SET body = json_remove(body, '$.origin') WHERE id = ?", [worktreeOf(lanes.foreign)]);
  }
  const store = new StateStore(world.dir);
  try {
    const after = store.snapshot().rows;
    expect(laneIn(after, lanes.ready)).toMatchObject({ state: "closed" });
    expect(laneIn(after, lanes.missing)).toMatchObject({ state: "closed" });
    expect(laneIn(after, lanes.foreign)).toBeUndefined();
  } finally {
    store.close();
  }
});

test("a BLOCKED report is a reported row, and a cancelled turn shows stopped", async () => {
  const lead = await leadChat();
  const blocked = await startLane(lead, "STATUS: BLOCKED need the keys", "--here", "--message", "a");
  const cancelled = await startLane(lead, "STATUS: DONE ok", "--here", "--message", "b");
  for (const { id } of [blocked, cancelled]) expect((await lanehouse(lead, "lane", "wait", id)).code).toBe(EXIT.ok);
  expect(laneIn(await snapshotLanes(), blocked.lane.agentId)).toMatchObject({ state: "reported",
    report: { kind: "BLOCKED", word: "BLOCKED", line: "STATUS: BLOCKED need the keys" } });
  await world.launch.stop();
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    db.run("UPDATE protocol_chats SET outcome = 'cancelled' WHERE agent_id = ?", [cancelled.lane.agentId]);
  }
  const store = new StateStore(world.dir);
  try {
    expect(laneIn(store.snapshot().rows, cancelled.lane.agentId)).toMatchObject({ state: "stopped" });
    expect(laneIn(store.snapshot().rows, cancelled.lane.agentId)).not.toHaveProperty("stoppedByUser");
  } finally {
    store.close();
  }
});

test("a closed --here lane leaves the feed at once, and so does a lane made project lead", async () => {
  const lead = await leadChat();
  const here = await startLane(lead, "ok", "--here", "--message", "a");
  const promoted = await startLane(lead, "ok", "--here", "--message", "b");
  expect(laneIn(await snapshotLanes(), here.lane.agentId)).toBeDefined();
  expect((await lanehouse(lead, "lane", "close", here.id)).code).toBe(EXIT.ok);
  await world.setLead(promoted.lane, lead);
  const rows = await snapshotLanes();
  expect(laneIn(rows, here.lane.agentId)).toBeUndefined();
  expect(laneIn(rows, promoted.lane.agentId)).toBeUndefined();
});

// The page reads a parent it does not know as a closed lane, so a former lead that closed must not be sent.
test("a lane names its parent while that is a lane or an open chat, and not once a former lead has closed", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead, "ok", "--here", "--message", "a");
  const child = await startLane(parent.lane, "ok", "--here", "--message", "b");
  expect((await lanehouse(lead, "lane", "close", parent.id)).code).toBe(EXIT.ok);
  expect(laneIn(await snapshotLanes(), child.lane.agentId)?.parentAgentId).toBe(parent.lane.agentId);
  const other = await startLane(lead, "ok", "--here", "--message", "c");
  expect(laneIn(await snapshotLanes(), other.lane.agentId)?.parentAgentId).toBe(lead.agentId);
  await world.setLead(null, lead);
  await world.closeChat(lead);
  expect(laneIn(await snapshotLanes(), other.lane.agentId)).toBeDefined();
  expect(laneIn(await snapshotLanes(), other.lane.agentId)?.parentAgentId).toBeUndefined();
});

test(`at most ${CLOSED_LANES_CAP} closed lanes are kept, newest first`, async () => {
  await gitProject();
  const lead = await leadChat();
  const closed: string[] = [];
  for (let i = 0; i <= CLOSED_LANES_CAP; i++) {
    const { id, lane } = await startLane(lead, "ok", "--message", `lane ${i}`);
    expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
    closed.push(lane.agentId);
  }
  const rows = await snapshotLanes();
  const kept = rows.filter((row) => row.entity === "lane").map((row) => row.value.id);
  expect(kept).toHaveLength(CLOSED_LANES_CAP);
  expect(kept).not.toContain(closed[0]);
  expect(kept).toContain(closed.at(-1)!);
}, 60_000);

test("a kept closed lane past the newest 16 comes into the feed once a newer one's worktree is removed", async () => {
  await gitProject();
  const lead = await leadChat();
  const closed: string[] = [];
  for (let i = 0; i <= CLOSED_LANES_CAP; i++) {
    const { id, lane } = await startLane(lead, "ok", "--message", `lane ${i}`);
    expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
    closed.push(lane.agentId);
  }
  const before = await snapshotLanes();
  expect(laneIn(before, closed[0]!)).toBeUndefined();
  const newest = laneIn(before, closed.at(-1)!)!;
  const reader = await feed();
  try {
    const receipt = await reader.peer.command(command("worktree.remove", { worktreeId: newest.worktreeId }));
    expect(receipt.status).toBe("applied");
    // The 17th is still protected from the prune, so it waits behind the 16 and is never lost.
    await reader.next((change) => change.kind === "upsert" && change.row.entity === "lane" && change.row.value.id === closed[0]);
  } finally {
    reader.peer.socket.close();
  }
  const after = await snapshotLanes();
  expect(laneIn(after, closed.at(-1)!)).toBeUndefined();
  expect(laneIn(after, closed[0]!)).toMatchObject({ state: "closed" });
  expect(after.filter((row) => row.entity === "lane")).toHaveLength(CLOSED_LANES_CAP);
}, 60_000);

// Every SQL statement run while `work` runs, from any connection in this process.
function capture<T>(work: () => T) {
  const original = Database.prototype.query;
  const seen: string[] = [];
  // Rows each statement's all() returned, by its SQL.
  const fetched: { sql: string; rows: number }[] = [];
  const wrapped = new WeakSet<object>();
  Database.prototype.query = function (this: Database, sql: string) {
    seen.push(sql);
    const statement = original.call(this, sql);
    if (!wrapped.has(statement)) {
      wrapped.add(statement);
      const all = statement.all.bind(statement);
      statement.all = ((...params: never[]) => {
        const rows = all(...params);
        fetched.push({ sql, rows: rows.length });
        return rows;
      }) as typeof statement.all;
    }
    return statement;
  } as typeof original;
  try {
    return { result: work(), seen, fetched };
  } finally {
    Database.prototype.query = original;
  }
}

// A state folder with one kept closed lane, one lead, and `count` closed plain chats, served by no server.
async function manyClosedChats(count: number) {
  await gitProject();
  const lead = await leadChat();
  const kept = await startLane(lead, "ok", "--message", "kept");
  expect((await lanehouse(lead, "lane", "close", kept.id)).code).toBe(EXIT.ok);
  await world.launch.stop();
  const store = new StateStore(world.dir);
  const session = store.get("session", lead.sessionId)!;
  const agent = store.get("agent", lead.agentId)!;
  const closedAt = new Date().toISOString();
  store.write(() => {
    for (let i = 0; i < count; i++) {
      const sessionId = crypto.randomUUID();
      store.put({ entity: "session", value: { ...session, id: sessionId, title: `old ${i}`, closedAt, latestReply: undefined } });
      store.put({ entity: "agent", value: { ...agent, id: crypto.randomUUID(), sessionId } });
    }
  });
  return { store, kept };
}

test("the lane rows cost no scan of agents, sessions or worktrees, however many closed chats there are", async () => {
  const { store, kept } = await manyClosedChats(400);
  try {
    const { result: rows, seen } = capture(() => {
      store.write(() => {});
      store.lanes.unreported();
      return store.snapshot().rows;
    });
    expect(laneIn(rows, kept.lane.agentId)).toMatchObject({ state: "closed" });
    using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
    const laneSql = [...new Set(seen.filter((sql) => sql.includes("agent_links")))];
    expect(laneSql.length).toBeGreaterThan(0);
    for (const sql of laneSql) {
      const params = Array.from(sql.matchAll(/\?/gu), () => null);
      const plan = db.query<{ detail: string }, null[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
      // A walk of an index ("SCAN sessions USING INDEX …") is bounded; a bare SCAN of a table or a sort is not.
      // The open-lane reads walk agent_links, the lanes, by design; the closed read must not.
      const lanePass = sql.includes("LIMIT") ? "|links" : "";
      expect({ sql, scans: plan.filter((step) => new RegExp(`^SCAN (agents|sessions|worktrees|chats|protocol_chats${lanePass})$`, "u").test(step)
        || step.includes("TEMP B-TREE")) }).toEqual({ sql, scans: [] });
    }
  } finally {
    store.close();
  }
}, 30_000);

test("kept lanes in 16 projects cost one worktree read and one project read per roster, not one each", async () => {
  const { store, kept } = await manyClosedChats(0);
  try {
    const first = laneIn(store.snapshot().rows, kept.lane.agentId)!;
    const worktree = store.get("worktree", first.worktreeId)!;
    const session = store.get("session", kept.lane.sessionId)!;
    const agent = store.get("agent", kept.lane.agentId)!;
    const link = store.lanes.link(kept.lane.agentId)!;
    store.write(() => {
      for (let i = 1; i < CLOSED_LANES_CAP; i++) {
        const project = store.ensureProject(join(world.dir, `other-project-${i}`));
        const ids = { agent: crypto.randomUUID(), worktree: crypto.randomUUID(), session: crypto.randomUUID() };
        const root = join(world.dir, `other-worktree-${i}`);
        store.put({ entity: "worktree", value: { ...worktree, id: ids.worktree, projectId: project.id, root, checkout: root } });
        store.put({ entity: "session", value: { ...session, id: ids.session, projectId: project.id, worktreeId: ids.worktree } });
        store.put({ entity: "agent", value: { ...agent, id: ids.agent, sessionId: ids.session, worktreeId: ids.worktree } });
        store.lanes.saveLink({ ...link, agentId: ids.agent, parentAgentId: null, projectId: project.id });
      }
    });
    const { result: rows, seen } = capture(() => {
      store.write(() => {});
      return store.snapshot().rows;
    });
    expect(rows.filter((row) => row.entity === "lane")).toHaveLength(CLOSED_LANES_CAP);
    expect(rows.filter((row) => row.entity === "project").length).toBeGreaterThanOrEqual(CLOSED_LANES_CAP);
    // A no-op write builds the roster twice, and the snapshot once more: three of each at most.
    expect(seen.filter((sql) => /\bFROM worktrees\b/u.test(sql)).length).toBeLessThanOrEqual(3);
    expect(seen.filter((sql) => /\bFROM projects\b/u.test(sql)).length).toBeLessThanOrEqual(3);
  } finally {
    store.close();
  }
}, 30_000);

test("with 256 kept closed lanes a no-op write fetches at most 16 closed lane rows per roster", async () => {
  const { store, kept } = await manyClosedChats(0);
  try {
    const first = laneIn(store.snapshot().rows, kept.lane.agentId)!;
    const worktree = store.get("worktree", first.worktreeId)!;
    const session = store.get("session", kept.lane.sessionId)!;
    const agent = store.get("agent", kept.lane.agentId)!;
    const link = store.lanes.link(kept.lane.agentId)!;
    store.write(() => {
      for (let i = 1; i < 256; i++) {
        const ids = { agent: crypto.randomUUID(), worktree: crypto.randomUUID(), session: crypto.randomUUID() };
        const root = join(world.dir, `kept-worktree-${i}`);
        const closedAt = new Date(Date.parse(session.closedAt!) - i * 1000).toISOString();
        store.put({ entity: "worktree", value: { ...worktree, id: ids.worktree, root, checkout: root } });
        store.put({ entity: "session", value: { ...session, id: ids.session, worktreeId: ids.worktree, closedAt } });
        store.put({ entity: "agent", value: { ...agent, id: ids.agent, sessionId: ids.session, worktreeId: ids.worktree } });
        store.lanes.saveLink({ ...link, agentId: ids.agent, parentAgentId: null });
      }
    });
    const { result: rows, fetched } = capture(() => {
      store.write(() => {});
      return store.snapshot().rows;
    });
    const lanes = rows.filter((row) => row.entity === "lane");
    expect(lanes).toHaveLength(CLOSED_LANES_CAP);
    expect(laneIn(rows, kept.lane.agentId)).toBeDefined();
    const laneReads = fetched.filter(({ sql }) => sql.includes("agent_links"));
    // Two rosters for the write and one for the snapshot: an open-lane read and a closed-lane read each.
    expect(laneReads.length).toBe(6);
    for (const read of laneReads) expect(read.rows).toBeLessThanOrEqual(CLOSED_LANES_CAP);
  } finally {
    store.close();
  }
}, 60_000);

test("ended agents in an open chat are never walked by the open-lane reads", async () => {
  await gitProject();
  const lead = await leadChat();
  const lane = await startLane(lead, "STATUS: DONE ok", "--message", "open");
  // The report is saved after the reply arrives; the server stops only once it is in.
  await lanehouse(lead, "lane", "wait", lane.id, "--timeout", "20");
  await world.launch.stop();
  const store = new StateStore(world.dir);
  try {
    const agent = store.get("agent", lead.agentId)!;
    const status = { value: "exited", source: "lifecycle", observedAt: new Date().toISOString() } as typeof agent.status;
    store.write(() => {
      for (let i = 0; i < 1024; i++) store.put({ entity: "agent", value: { ...agent, id: crypto.randomUUID(), status } });
    });
    const { result: rows, seen } = capture(() => {
      const unreported = store.lanes.unreported();
      return { unreported, rows: store.snapshot().rows };
    });
    expect(laneIn(rows.rows, lane.lane.agentId)).toBeDefined();
    expect(rows.unreported).toEqual([]);
    using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
    const openReads = [...new Set(seen.filter((sql) => sql.includes("agent_links") && !sql.includes("LIMIT")
      && /closed_at IS NULL/u.test(sql)))];
    expect(openReads).toHaveLength(2);
    for (const sql of openReads) {
      const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail);
      // Driven by the lanes, then key lookups: the chat's ended agents (agents_by_session) are never visited.
      expect({ sql, first: plan[0] }).toEqual({ sql, first: "SCAN links" });
      expect({ sql, bySession: plan.filter((step) => step.includes("agents_by_session")) }).toEqual({ sql, bySession: [] });
    }
  } finally {
    store.close();
  }
}, 60_000);

// Sixteen kept closed lanes, then `chats` ordinary chats closed after them, all within the 30-day prune.
async function keptLanesBehindChats(chats: number) {
  const { store, kept } = await manyClosedChats(0);
  const first = laneIn(store.snapshot().rows, kept.lane.agentId)!;
  const worktree = store.get("worktree", first.worktreeId)!;
  const session = store.get("session", kept.lane.sessionId)!;
  const agent = store.get("agent", kept.lane.agentId)!;
  const link = store.lanes.link(kept.lane.agentId)!;
  const lead = store.get("session", link.parentAgentId ? store.get("agent", link.parentAgentId)!.sessionId : session.id)!;
  const leadAgent = store.get("agent", link.parentAgentId ?? agent.id)!;
  const base = Date.parse(session.closedAt!);
  store.write(() => {
    for (let i = 1; i < CLOSED_LANES_CAP; i++) {
      const ids = { agent: crypto.randomUUID(), worktree: crypto.randomUUID(), session: crypto.randomUUID() };
      const root = join(world.dir, `kept-worktree-${i}`);
      const closedAt = new Date(base - i * 1000).toISOString();
      store.put({ entity: "worktree", value: { ...worktree, id: ids.worktree, root, checkout: root } });
      store.put({ entity: "session", value: { ...session, id: ids.session, worktreeId: ids.worktree, closedAt } });
      store.put({ entity: "agent", value: { ...agent, id: ids.agent, sessionId: ids.session, worktreeId: ids.worktree } });
      store.lanes.saveLink({ ...link, agentId: ids.agent, parentAgentId: null });
    }
    for (let i = 1; i <= chats; i++) {
      const sessionId = crypto.randomUUID();
      const closedAt = new Date(base + i * 1000).toISOString();
      store.put({ entity: "session", value: { ...lead, id: sessionId, title: `chat ${i}`, closedAt, latestReply: undefined } });
      store.put({ entity: "agent", value: { ...leadAgent, id: crypto.randomUUID(), sessionId } });
    }
  });
  return store;
}

// Wall-clock of one roster build, median of 20 after 5 warm-up builds.
function medianRosterMs(store: StateStore) {
  const build = () => (store as unknown as { roster(): Map<string, unknown> }).roster();
  for (let i = 0; i < 5; i++) build();
  const times = Array.from({ length: 20 }, () => {
    const start = Bun.nanoseconds();
    build();
    return (Bun.nanoseconds() - start) / 1e6;
  }).sort((a, b) => a - b);
  return (times[9]! + times[10]!) / 2;
}

test("a roster build with 16 kept lanes behind 1,024 newer closed chats stays cheap (timed)", async () => {
  const store = await keptLanesBehindChats(1024);
  try {
    expect(store.snapshot().rows.filter((row) => row.entity === "lane")).toHaveLength(CLOSED_LANES_CAP);
    const median = medianRosterMs(store);
    console.log(`roster build, 16 kept lanes + 1024 newer closed chats: median ${median.toFixed(3)} ms of 20`);
    expect(median).toBeLessThan(50);
  } finally {
    store.close();
  }
}, 60_000);

test("a roster build with 16 kept lanes and no other closed chats, the baseline (timed)", async () => {
  const store = await keptLanesBehindChats(0);
  try {
    expect(store.snapshot().rows.filter((row) => row.entity === "lane")).toHaveLength(CLOSED_LANES_CAP);
    const median = medianRosterMs(store);
    console.log(`roster build, 16 kept lanes + 0 closed chats: median ${median.toFixed(3)} ms of 20`);
    expect(median).toBeLessThan(50);
  } finally {
    store.close();
  }
}, 60_000);

test("a roster build with 1,024 retained closed lanes and no open lane stays cheap (timed)", async () => {
  const { store, kept } = await manyClosedChats(0);
  try {
    const first = laneIn(store.snapshot().rows, kept.lane.agentId)!;
    const worktree = store.get("worktree", first.worktreeId)!;
    const session = store.get("session", kept.lane.sessionId)!;
    const agent = store.get("agent", kept.lane.agentId)!;
    const link = store.lanes.link(kept.lane.agentId)!;
    store.write(() => {
      for (let i = 1; i < 1024; i++) {
        const ids = { agent: crypto.randomUUID(), worktree: crypto.randomUUID(), session: crypto.randomUUID() };
        const root = join(world.dir, `retained-worktree-${i}`);
        const closedAt = new Date(Date.parse(session.closedAt!) - i * 1000).toISOString();
        store.put({ entity: "worktree", value: { ...worktree, id: ids.worktree, root, checkout: root } });
        store.put({ entity: "session", value: { ...session, id: ids.session, worktreeId: ids.worktree, closedAt } });
        store.put({ entity: "agent", value: { ...agent, id: ids.agent, sessionId: ids.session, worktreeId: ids.worktree } });
        store.lanes.saveLink({ ...link, agentId: ids.agent, parentAgentId: null });
      }
    });
    const lanes = store.snapshot().rows.filter((row) => row.entity === "lane");
    expect(lanes).toHaveLength(CLOSED_LANES_CAP);
    expect(lanes.every((row) => row.value.state === "closed")).toBe(true);
    expect(store.lanes.unreported()).toEqual([]);
    const median = medianRosterMs(store);
    console.log(`roster build, 1024 retained closed lanes + 0 open lanes: median ${median.toFixed(3)} ms of 20`);
    expect(median).toBeLessThan(50);
  } finally {
    store.close();
  }
}, 60_000);
