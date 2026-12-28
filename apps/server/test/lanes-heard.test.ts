import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// A report the chat that hears its lane has not heard is kept across a restart, said to be waiting while that
// chat cannot take it, and never sent again once heard.
setDefaultTimeout(30_000);
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-heard-");
});
afterEach(async () => { await world.tearDown(); });

async function lanehouse(chat: Chat, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function leadChat(title = "Lead") {
  const lead = await world.openChat(title);
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
const view = (chat: Chat) => world.wire((peer) => world.view(peer, chat));
const prompts = async (chat: Chat) => (await view(chat)).entries.filter(({ role }) => role === "user").map(({ text }) => text);
const notices = async (chat: Chat) => (await view(chat)).entries.filter(({ role }) => role === "notice").map(({ text }) => text);
const reportsAbout = async (chat: Chat, id: string) => (await prompts(chat)).filter((text) => text.includes(`about lane ${id}`));

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out on ${JSON.stringify(await read())}`);
}
async function settled(lane: Chat, state = "reported") {
  await until(lanes, (rows) => rows.some((row) => row.id === lane.agentId && row.state === state));
  await Bun.sleep(60);
}

async function startLane(caller: Chat, reply?: string, message = "Count the menus") {
  const before = world.fake.queries.length;
  const started = await lanehouse(caller, "lane", "start", "--role", "build", "--here", "--message", message);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const row = (await lanes()).find((lane) => lane.id.startsWith(id))!;
  const lane = { agentId: row.id, sessionId: row.sessionId };
  await world.fake.liveQuery(before);
  if (reply !== undefined) await world.reply(lane, reply, before);
  return { id, lane, before };
}

async function send(chat: Chat, text: string) {
  await world.wire(async (peer, launchId) => {
    const { generation } = await world.view(peer, chat);
    const ack = await peer.command({ ...command("chat.send", { ...chat, generation, text, effort: "default" }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
}
async function working(chat: Chat, text = "work on it") {
  await send(chat, text);
  const query = world.queries.get(chat.agentId)!;
  query.echo((await query.nextPrompt())!);
  await until(() => view(chat), ({ turn }) => turn?.outcome === "running" && !!turn.delivered);
  return (reply = "ok") => {
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: reply });
    query.result();
  };
}
const completed = (chat: Chat) => until(() => view(chat), ({ turn }) => turn?.outcome === "completed");
// The user writes in the chat and its turn completes; a report may start the next turn right after it.
async function talk(chat: Chat, text: string) {
  const opened = world.fake.queries.length;
  await send(chat, text);
  await world.reply(chat, "ok", opened);
  await until(() => prompts(chat), (all) => all.includes(text));
}

// Each chat keeps its saved conversation, as the CLI would have written it; then the server stops and starts again.
async function restart() {
  for (const query of world.queries.values()) world.fake.save(query.options.sessionId ?? query.options.resume!, world.root, []);
  world.queries.clear();
  await world.launch.stop();
  await world.start();
}

function link(laneId: string) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ report: string | null; heard: string | null }, [string]>(
    "SELECT report_turn_id AS report, heard_turn_id AS heard FROM agent_links WHERE agent_id = ?").get(laneId)!;
}

function outcome(agentId: string) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ outcome: string | null }, [string]>("SELECT outcome FROM protocol_chats WHERE agent_id = ?").get(agentId)?.outcome;
}

type Run = CommandService["run"];
async function patched(patch: (run: () => ReturnType<Run>, command: Parameters<Run>[0]) => ReturnType<Run>, work: () => Promise<void>) {
  const original = CommandService.prototype.run;
  CommandService.prototype.run = function (...args) { return patch(() => original.apply(this, args), args[0]); };
  try { await work(); } finally { CommandService.prototype.run = original; }
}

// A report held for a working lead, then a restart: it is the report the lead has not heard.
async function heldOverRestart(line = "STATUS: DONE held over restart") {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead);
  await working(lead);
  await world.reply(lane, line, before);
  await settled(lane);
  await restart();
  return { lead, id, lane };
}

test("a report held for a working lead across a clean restart reaches it once, after its next turn", async () => {
  const { lead, id } = await heldOverRestart();
  await talk(lead, "hello after restart");
  const [report, ...more] = await until(() => reportsAbout(lead, id), (all) => all.length > 0);
  expect(more).toEqual([]);
  expect(report).toContain("STATUS: DONE held over restart");
  await world.reply(lead, "Seen.");
  await completed(lead);
  await Bun.sleep(100);
  expect(await reportsAbout(lead, id)).toHaveLength(1);
  // Heard now: a second restart does not send it again.
  await restart();
  await talk(lead, "and again");
  await Bun.sleep(200);
  expect(await reportsAbout(lead, id)).toEqual([]);
});

test("a turn that ended just before a clean stop, whose report is first read at startup, waits for the idle lead", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead);
  // The server stops before the lane's report is written: its read at the turn's end never returns.
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = () => new Promise(() => {});
  let nativeId: string;
  let prompt: string;
  try {
    const query = await world.fake.liveQuery(before);
    world.queries.set(lane.agentId, query);
    query.init();
    const sent = (await query.nextPrompt())!;
    prompt = String(sent.uuid);
    query.echo(sent);
    query.final("msg_1", { type: "text", text: "Counted.\nSTATUS: DONE first read at startup" });
    query.result();
    nativeId = query.options.sessionId!;
    await until(async () => outcome(lane.agentId), (value) => value === "completed");
    world.queries.delete(lane.agentId);
  } finally {
    CommandService.prototype.chatLastReply = original;
  }
  expect(link(lane.agentId).report).toBeNull();
  for (const query of world.queries.values()) world.fake.save(query.options.sessionId ?? query.options.resume!, world.root, []);
  world.queries.clear();
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()) =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null });
  world.fake.save(nativeId, world.root, [saved("user", { role: "user", content: "Count the menus" }, prompt),
    saved("assistant", { id: "msg_1", role: "assistant", content: [{ type: "text", text: "Counted.\nSTATUS: DONE first read at startup" }] })] as never);
  await world.launch.stop();
  const opened = world.fake.queries.length;
  await world.start();
  expect(world.fake.queries).toHaveLength(opened);
  const waiting = await world.wire((peer) => world.view(peer, lead));
  expect(waiting.restart?.reports).toBeTruthy();
  await talk(lead, "hello after restart");
  const heard = await until(() => reportsAbout(lead, id), (all) => all.length > 0);
  expect(heard).toEqual([expect.stringContaining("STATUS: DONE first read at startup")]);
  await world.reply(lead, "Seen.");
  await completed(lead);
  expect(await reportsAbout(lead, id)).toHaveLength(1);
});

for (const verb of ["read", "wait", "send", "close"] as const) {
  test(`a report the lead heard through lane ${verb} is not sent after a restart`, async () => {
    const lead = await leadChat();
    const { id, lane, before } = await startLane(lead);
    const finish = await working(lead);
    await world.reply(lane, "STATUS: CHECKPOINT which color?", before);
    await settled(lane);
    const args = verb === "send" ? ["send", id, "blue"] : [verb, id];
    expect((await lanehouse(lead, "lane", ...args)).code).toBe(EXIT.ok);
    // The turn lane send started ends before the restart, so the restart cuts no lane turn (a cut one wakes the lead).
    if (verb === "send") {
      await world.reply(lane, "ok");
      await settled(lane, "ended_without_status");
    }
    finish();
    await completed(lead);
    await restart();
    await talk(lead, "hello after restart");
    await Bun.sleep(250);
    expect(await reportsAbout(lead, id)).toEqual([]);
  });
}

// The turn lane send starts is cut by the restart. The lead hears that once, never the report it already heard.
test("after lane send, a restart that cuts the new turn tells the lead once, not the heard report", async () => {
  const lead = await leadChat();
  const { id, lane, before } = await startLane(lead);
  const finish = await working(lead);
  await world.reply(lane, "STATUS: CHECKPOINT which color?", before);
  await settled(lane);
  expect((await lanehouse(lead, "lane", "send", id, "blue")).code).toBe(EXIT.ok);
  await until(() => view(lane), ({ turn }) => turn?.outcome === "running");
  finish();
  await completed(lead);
  for (const query of world.queries.values()) world.fake.save(query.options.sessionId ?? query.options.resume!, world.root, []);
  world.queries.clear();
  // Counted from before the restart: the wake can start the lead's process while the server is still starting.
  const after = world.fake.queries.length;
  await world.launch.stop();
  await world.start();
  expect(world.fake.queries).toHaveLength(after);
  const waiting = await world.wire((peer) => world.view(peer, lead));
  expect(waiting.restart?.reports).toBeTruthy();
  await talk(lead, "hello after restart");
  const heard = await until(() => reportsAbout(lead, id), (all) => all.length > 0);
  expect(heard).toEqual([expect.stringContaining("a Lanehouse restart stopped it")]);
  await world.reply(lead, "Seen.");
  await completed(lead);
  expect(await reportsAbout(lead, id)).toHaveLength(1);
  expect(heard[0]).not.toContain("CHECKPOINT");
});

test("a report whose wake reached the lead is not sent again after a restart", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "STATUS: DONE 12 menus");
  await until(() => reportsAbout(lead, id), (all) => all.length === 1);
  await world.reply(lead, "Seen.");
  await completed(lead);
  await until(async () => link(lane.agentId), ({ report, heard }) => !!report && heard === report);
  await restart();
  await talk(lead, "hello after restart");
  await Bun.sleep(250);
  expect(await reportsAbout(lead, id)).toEqual([]);
});

test("a closed lane's unheard report is never sent after a restart", async () => {
  const { lead, id, lane } = await heldOverRestart();
  await world.closeChat(lane);
  await restart();
  await talk(lead, "hello after restart");
  await Bun.sleep(250);
  expect(await reportsAbout(lead, id)).toEqual([]);
});

// Two reports with the same words are two reports; "heard" is the report's turn, never its text.
test("the same words from the same lane in a later turn are sent once after a restart; the heard one is not replayed", async () => {
  const lead = await leadChat();
  const { id, lane } = await startLane(lead, "STATUS: DONE same words");
  await until(() => reportsAbout(lead, id), (all) => all.length === 1);
  await world.reply(lead, "Seen.");
  await completed(lead);
  const first = await until(async () => link(lane.agentId), ({ report, heard }) => !!report && heard === report);
  await working(lead);
  await world.say(lane, "go on", "STATUS: DONE same words");
  await settled(lane);
  const second = link(lane.agentId);
  expect(second.report).not.toBe(first.report);
  expect(second.heard).toBe(first.report);
  await restart();
  await talk(lead, "hello after restart");
  const texts = await until(() => reportsAbout(lead, id), (all) => all.length > 0);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("STATUS: DONE same words");
  await world.reply(lead, "Seen.");
  await completed(lead);
  await Bun.sleep(150);
  expect(await reportsAbout(lead, id)).toHaveLength(1);
  expect(link(lane.agentId)).toEqual({ report: second.report, heard: second.report });
});

test("the same words from two lanes: only the unheard lane's report is sent after a restart", async () => {
  const lead = await leadChat();
  const a = await startLane(lead, "STATUS: DONE same words", "Lane A");
  await until(() => reportsAbout(lead, a.id), (all) => all.length === 1);
  await world.reply(lead, "Seen.");
  await completed(lead);
  const b = await startLane(lead, undefined, "Lane B");
  await working(lead);
  await world.reply(b.lane, "STATUS: DONE same words", b.before);
  await settled(b.lane);
  await restart();
  await talk(lead, "hello after restart");
  const texts = await until(() => reportsAbout(lead, b.id), (all) => all.length > 0);
  expect(texts).toHaveLength(1);
  await world.reply(lead, "Seen.");
  await completed(lead);
  await Bun.sleep(150);
  expect(await reportsAbout(lead, a.id)).toEqual([]);
  expect(await reportsAbout(lead, b.id)).toHaveLength(1);
});

test("an upgrade counts every saved report as heard, so no old report is sent", async () => {
  const { lead, id, lane } = await heldOverRestart();
  await world.launch.stop();
  // Recreate the database before migration 27, undoing later migrations and restart-only metadata first.
  const db = new Database(join(world.dir, "lanehouse.sqlite"));
  try {
    db.exec(`ALTER TABLE protocol_chats DROP COLUMN restart_cut;
      UPDATE agent_links SET report_line = json_remove(report_line, '$.restartReports') WHERE json_valid(report_line);
      DELETE FROM schema_migrations WHERE name = 'protocol_chat_restart_cut';`);
    db.exec("DROP TABLE protocol_chat_queue");
    db.run("DELETE FROM schema_migrations WHERE name = 'protocol_chat_queue'");
    db.exec(`CREATE TABLE protocol_chat_model_window (
        agent_id TEXT PRIMARY KEY REFERENCES protocol_chats(agent_id) ON DELETE CASCADE,
        model TEXT NOT NULL, window INTEGER NOT NULL CHECK (window > 0), measured_model TEXT) STRICT;
      DROP TABLE protocol_chat_model_windows;
      ALTER TABLE protocol_chat_context DROP COLUMN model;`);
    db.run("DELETE FROM schema_migrations WHERE name = 'protocol_chat_model_windows'");
    db.exec("ALTER TABLE agent_links DROP COLUMN heard_turn_id");
    db.run("DELETE FROM schema_migrations WHERE name = 'agent_links_heard'");
  } finally {
    db.close();
  }
  await world.start();
  expect(link(lane.agentId).heard).toBe(link(lane.agentId).report);
  await talk(lead, "hello after the upgrade");
  await Bun.sleep(250);
  expect(await reportsAbout(lead, id)).toEqual([]);
  // A report outstanding at the upgrade is not sent, but stays where the lead can find it.
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tbuild\treported\tSTATUS: DONE held over restart\there`);
});

// Reports held for a chat whose last turn failed or was stopped wait there visibly, until the user writes.
test("restart-held reports use the restart mark while ordinary reports still get one transcript notice", async () => {
  const lead = await leadChat();
  await working(lead);
  const { id, lane } = await startLane(lead, "STATUS: DONE held over restart");
  const other = await startLane(lead, "STATUS: DONE another");
  await settled(lane);
  await settled(other.lane);
  const noticeFor = (laneId: string) => `A report from Count the menus is waiting. Open the lane's chat or run lanehouse lane read ${laneId}`;
  const reminders = async () => (await notices(lead)).filter((text) => text.startsWith("A report from "));
  const first = noticeFor(id);
  const waiting = await until(reminders, (all) => all.includes(first) && all.includes(noticeFor(other.id)));
  expect(waiting.filter((text) => text === first)).toHaveLength(1);
  expect(waiting.filter((text) => text === noticeFor(other.id))).toHaveLength(1);
  await restart();
  await until(() => view(lead), ({ restart }) => !!restart?.reports);
  expect(await reminders()).toEqual([]);
  expect(await reportsAbout(lead, id)).toEqual([]);
  await restart();
  await until(() => view(lead), ({ restart }) => !!restart?.reports);
  expect(await reminders()).toEqual([]);
  // A new report still gets a transcript notice while the lead has a restart hold.
  await world.say(other.lane, "Count the menus again", "STATUS: DONE new count");
  await until(reminders, (all) => all.includes(noticeFor(other.id)));
  await world.openChat("Any change");
  expect(await reminders()).toEqual([noticeFor(other.id)]);
  await talk(lead, "hello");
  await until(() => reportsAbout(lead, id), (all) => all.length === 1);
});

// The wake's own turn answers or closes the lane before the chat's receipt for that wake comes back, and the turn
// then fails. The report was heard: it is not sent again.
for (const verb of ["send", "close"] as const) {
  test(`a lane ${verb} inside the wake's own turn, before its receipt returns, is not undone by that turn failing`, async () => {
    const lead = await leadChat();
    const { id, lane, before } = await startLane(lead);
    const gate = Promise.withResolvers<void>();
    let held = false;
    await patched(async (run, sent) => {
      const receipt = await run();
      if (sent.op === "chat.send" && sent.args.agentId === lead.agentId && !held) {
        held = true;
        await gate.promise;
      }
      return receipt;
    }, async () => {
      const opened = world.fake.queries.length;
      await world.reply(lane, "STATUS: CHECKPOINT which color?", before);
      const query = world.queries.get(lead.agentId) ?? await world.fake.liveQuery(opened);
      const wake = (await query.nextPrompt())!;
      expect(JSON.stringify(wake.message.content)).toContain(`about lane ${id}`);
      const args = verb === "send" ? ["send", id, "blue"] : ["close", id];
      expect((await lanehouse(lead, "lane", ...args)).code).toBe(EXIT.ok);
      // The CLI is lost before it confirms the wake: the chat cannot tell whether it reached Claude.
      world.fake.save(query.options.sessionId ?? query.options.resume!, world.root, []);
      query.error();
      world.queries.delete(lead.agentId);
      await until(() => view(lead), ({ turn }) => turn?.outcome === "failed");
      gate.resolve();
      await Bun.sleep(100);
    });
    if (verb === "send") {
      const query = world.queries.get(lane.agentId)!;
      query.echo((await query.nextPrompt())!);
    }
    await talk(lead, "hello");
    await Bun.sleep(250);
    const all = await prompts(lead);
    expect(all.slice(all.indexOf("hello") + 1)).toEqual([]);
  });
}
