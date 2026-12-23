import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";

let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-restart-");
});

afterEach(async () => {
  await world.tearDown();
});

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function leadAndLane() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "hey");
  expect(started.code).toBe(EXIT.ok);
  const id = /^lane ([0-9a-f]{8})/u.exec(started.out)![1]!;
  const lane = await world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
    if (agent?.entity !== "agent") throw new Error("No lane");
    return { agentId: agent.value.id, sessionId: agent.value.sessionId };
  });
  const query = await world.fake.liveQuery(before);
  world.queries.set(lane.agentId, query);
  query.init();
  const prompt = (await query.nextPrompt())!;
  query.echo(prompt);
  return { lead, lane, id, query, prompt };
}

// Saves each chat's transcript as the CLI would have, then restarts the server.
async function restart(transcripts: Map<string, SessionMessage[]> = new Map()) {
  for (const [agentId, query] of world.queries) {
    const nativeId = query.options.sessionId ?? query.options.resume!;
    world.fake.save(nativeId, world.root, transcripts.get(agentId) ?? []);
    world.queries.delete(agentId);
  }
  await world.launch.stop();
  await world.start();
}

test("a restart in the middle of a lane's turn leaves the lane stopped, and it can be sent to again", async () => {
  const { lead, id } = await leadAndLane();
  await restart();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} stopped`);
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tbuild\tstopped\t\there`);
});

test("a turn that ended just before a restart gets its report from the saved transcript", async () => {
  const { lead, lane, id, query, prompt } = await leadAndLane();
  const reply = "Done.\nSTATUS: DONE shipped";
  query.final("msg_1", { type: "text", text: reply });
  query.result();
  for (let i = 0; i < 200 && outcome(lane) !== "completed"; i++) await Bun.sleep(10);
  expect(outcome(lane)).toBe("completed");
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null }) as SessionMessage;
  await restart(new Map([[lane.agentId, [
    saved("user", { role: "user", content: "hey" }, String(prompt.uuid)),
    saved("assistant", { id: "msg_1", role: "assistant", content: [{ type: "text", text: reply }] }),
  ]]]));
  expect((await lanehouse(lead, "lane", "list")).out).toBe(`${id}\tbuild\treported\tSTATUS: DONE shipped\there`);
});

test.each([false, true])("a restart with an older transcript never uses its report for the last turn (saved status: %s)", async (hasStatus) => {
  const { lead, lane, id, query, prompt } = await leadAndLane();
  query.final("msg_1", { type: "text", text: "STATUS: DONE first" });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: DONE first`);
  const firstTurn = binding(lane)!.turnId;
  expect((await lanehouse(lead, "lane", "send", id, "second")).code).toBe(EXIT.ok);
  const second = (await query.nextPrompt())!;
  // The server stops before the second turn's report is written: its read at the turn's end never returns.
  const original = CommandService.prototype.chatLastReply;
  CommandService.prototype.chatLastReply = () => new Promise(() => {});
  try {
    query.echo(second);
    query.final("msg_2", { type: "text", text: hasStatus ? "STATUS: BLOCKED second" : "I stopped to check the work." });
    query.result();
    for (let i = 0; i < 200 && (binding(lane)?.turnId === firstTurn || binding(lane)?.outcome !== "completed"); i++) {
      await Bun.sleep(10);
    }
    expect(binding(lane)?.outcome).toBe("completed");
  } finally {
    CommandService.prototype.chatLastReply = original;
  }
  const nativeId = query.options.sessionId!;
  const saved = (type: "user" | "assistant", message: unknown, uuid: string = crypto.randomUUID()): SessionMessage =>
    ({ type, uuid, session_id: nativeId, message, parent_tool_use_id: null, parent_agent_id: null }) as SessionMessage;
  const first = [
    saved("user", { role: "user", content: "hey" }, String(prompt.uuid)),
    saved("assistant", { id: "msg_1", role: "assistant", content: [{ type: "text", text: "STATUS: DONE first" }] }),
  ];
  await restart(new Map([[lane.agentId, first]]));
  const read = (await lanehouse(lead, "lane", "read", id)).out;
  expect(read).toContain(hasStatus ? "state: reported\n" : "state: ended_without_status\n");
  expect(read).not.toContain("status: STATUS: DONE first");
  expect(read).toEndWith("\nlast saved reply (turn unconfirmed):\nSTATUS: DONE first");
  if (hasStatus) expect(read).toContain("status: STATUS: BLOCKED second");
  else expect(read).not.toContain("\nstatus:");
  // Not stuck: the lead can wait and send again.
  expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "1")).out)
    .toBe(hasStatus ? `${id} reported\nSTATUS: BLOCKED second` : `${id} ended_without_status`);
  expect((await lanehouse(lead, "lane", "send", id, "third")).code).toBe(EXIT.ok);
});

test("a lane whose refused first message could not be closed (receipts full) is not busy: wait returns, send starts it", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  fillReceipts(8190);
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "/clear");
  expect(started.code).toBe(EXIT.error);
  expect(started.err).toContain("closing the lane failed too (CAPACITY)");
  const id = /lane ([0-9a-f]{8})/u.exec(started.err)![1]!;
  await restart();
  freeReceipts();

  const waited = performance.now();
  expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "5")).out).toBe(`${id} starting`);
  expect(performance.now() - waited).toBeLessThan(1000);
  const before = world.fake.queries.length;
  expect((await lanehouse(lead, "lane", "send", id, "hey")).code).toBe(EXIT.ok);
  const lane = await world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
    if (agent?.entity !== "agent") throw new Error("No lane");
    return { agentId: agent.value.id, sessionId: agent.value.sessionId };
  });
  await world.reply(lane, "STATUS: DONE started late", before);
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} reported\nSTATUS: DONE started late`);
  expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
});

test("a wait in flight when the server stops exits 7", async () => {
  const { lead, id } = await leadAndLane();
  const waiting = lanehouse(lead, "lane", "wait", id);
  await Bun.sleep(50);
  await restart();
  const result = await waiting;
  expect(result.code).toBe(EXIT.unreachable);
});

// The lane's turn outcome as the store has it, read without going through the lane verbs (which would report it).
function outcome(lane: Chat) {
  return binding(lane)?.outcome;
}

// Fills the command receipt table up to `total` rows with fixture receipts that do not expire during the test.
function fillReceipts(total: number) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.exec("PRAGMA busy_timeout=2000");
  const count = db.query<{ count: number }, []>("SELECT count(*) AS count FROM command_receipts").get()!.count;
  const insert = db.prepare("INSERT INTO command_receipts (id, fingerprint, expires_at, status, body) VALUES (?, 'x', ?, 'applied', '{}')");
  db.transaction(() => {
    for (let i = count; i < total; i++) insert.run(`fixture-${i}`, Date.now() + 86_400_000);
  })();
}

function freeReceipts() {
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.exec("PRAGMA busy_timeout=2000");
  db.run("DELETE FROM command_receipts WHERE id LIKE 'fixture-%'");
}

function binding(lane: Chat) {
  using db = new Database(join(world.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ turnId: string | null; outcome: string | null }, [string]>(
    "SELECT turn_id AS turnId, outcome FROM protocol_chats WHERE agent_id = ?").get(lane.agentId) ?? undefined;
}
