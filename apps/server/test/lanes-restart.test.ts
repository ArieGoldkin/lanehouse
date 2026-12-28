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

test.each(["live", "evicted history", "restarted", "missing history", "legacy restored wake"] as const)("lane read keeps the reporting reply with its status (%s)", async (history) => {
  const { lead, lane, id, query, prompt } = await leadAndLane();
  const report = `Work report. ${"x".repeat(16_010)}\nResult: result.md\nSTATUS: CHECKPOINT first`;
  const later = "Later background update.";
  const nativeId = query.options.sessionId!;
  query.final("msg_report", { type: "text", text: report });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toContain("STATUS: CHECKPOINT first");
  const reported = binding(lane)!.turnId;
  query.emit({ type: "system", subtype: "session_state_changed", state: "running" });
  query.init();
  query.final("wake-step", { type: "tool_use", id: "toolu_wake", name: "Read", input: {} });
  for (let i = 0; i < 100 && outcome(lane) !== "running"; i++) await Bun.sleep(10);
  expect(outcome(lane)).toBe("running");
  if (history === "evicted history") for (let i = 0; i < 105; i++) {
    query.final(`tool-message-${i}`, { type: "tool_use", id: `toolu_${i}`, name: "Read", input: {} });
  }
  query.final("msg_later", { type: "text", text: later });
  query.result();
  query.emit({ type: "system", subtype: "session_state_changed", state: "idle" });
  for (let i = 0; i < 100 && binding(lane)!.turnId !== reported; i++) await Bun.sleep(10);
  expect(binding(lane)?.turnId).toBe(reported);
  if (history !== "live" && history !== "evicted history") {
    if (history === "legacy restored wake") {
      using db = new Database(join(world.dir, "lanehouse.sqlite"));
      db.run("UPDATE agent_links SET report_line = json_remove(report_line, '$.reply') WHERE agent_id = ?", [lane.agentId]);
      // Startup can restore the report's turn without its originating command after a standalone wake.
      db.run("UPDATE protocol_chats SET command_id = NULL WHERE agent_id = ?", [lane.agentId]);
    }
    const base = { session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null };
    const saved = (msg: string, text: string): SessionMessage => ({ ...base, uuid: crypto.randomUUID(), type: "assistant",
      message: { id: msg, content: [{ type: "text", text }] } });
    const wake = { ...base, uuid: crypto.randomUUID(), type: "user" as const,
      origin: { kind: "task-notification", runId: "example" }, message: { content: "<task-notification>Done</task-notification>" } };
    await restart(new Map([[lane.agentId, history !== "missing history" ? [
      { ...base, uuid: prompt.uuid!, type: "user", message: prompt.message }, saved("msg_report", report), wake, saved("msg_later", later),
    ] : []]]));
  }
  const read = await lanehouse(lead, "lane", "read", id);
  expect(read.code).toBe(EXIT.ok);
  expect(read.out).toContain("status: STATUS: CHECKPOINT first\nresult: result.md\n");
  const excerpt = report.slice(0, 16_000);
  if (history === "legacy restored wake") expect(read.out).toEndWith(`\nlast saved reply (turn unconfirmed):\n${later}`);
  else if (history === "evicted history") expect(read.out).toEndWith(`\nreply (saved excerpt):\n${excerpt}\nlast saved reply (turn unconfirmed):\n${later}`);
  else if (history === "missing history") expect(read.out).toEndWith(`\nreply (saved excerpt):\n${excerpt}`);
  else expect(read.out).toEndWith(`\nreply:\n${excerpt}\nlater reply:\n${later}`);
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
  if (hasStatus) {
    expect(read).toContain("status: STATUS: BLOCKED second");
    expect(read).toEndWith("\nreply (saved excerpt):\nSTATUS: BLOCKED second\nlast saved reply (turn unconfirmed):\nSTATUS: DONE first");
  } else {
    expect(read).not.toContain("\nstatus:");
    expect(read).toEndWith("\nlast saved reply (turn unconfirmed):\nSTATUS: DONE first");
  }
  // Reading and waiting still work. The lead can send again after a user message.
  const waiting = (await lanehouse(lead, "lane", "wait", id, "--timeout", "1")).out;
  if (hasStatus) expect(waiting).toMatch(new RegExp(`^${id} reported\\nSTATUS: BLOCKED second\\nRequest: [a-f0-9-]{36}$`, "u"));
  else expect(waiting).toBe(`${id} ended_without_status`);
  expect((await lanehouse(lead, "lane", "send", id, "third")).err).toContain("waiting for the user after a restart");
  await world.say(lead, "Continue with the lane.");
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
