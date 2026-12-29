import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { LaneService } from "../src/lanes/service.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command, settle } from "./wire-client.ts";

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

const restartWait = "This chat is waiting for the user after a restart.";
const laneTask = ["--role", "build", "--here", "--message", "Count plums"];
const view = (chat: Chat) => world.wire((peer) => world.view(peer, chat));

type View = Awaited<ReturnType<LaneWorld["view"]>>;

async function waitForView(chat: Chat, ready: (view: View) => boolean) {
  return world.wire(async (peer) => {
    const initial = await world.view(peer, chat);
    if (ready(initial)) return initial;
    return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
      && frame.watchId === initial.watchId && ready(frame));
  });
}

async function continueChat(chat: Chat) {
  const before = world.fake.queries.length;
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, restart } = await world.view(peer, chat);
    expect(restart?.cut).toBeTruthy();
    expect((await peer.command({ ...command("chat.restart", {
      ...chat, generation, id: restart!.cut!, action: "continue",
    }), serverLaunchId })).status).toBe("accepted");
  }, true);
  const query = await world.fake.liveQuery(before);
  query.init();
  return { query, prompt: (await query.nextPrompt())! };
}

// Play the lane event after the CLI wait has registered with the server.
async function waitDuring(lead: Chat, id: string, event: () => void) {
  const entered = Promise.withResolvers<void>();
  const wait = LaneService.prototype.wait;
  LaneService.prototype.wait = function (...args) {
    const result = wait.apply(this, args);
    entered.resolve();
    return result;
  };
  try {
    const result = lanehouse(lead, "lane", "wait", id, "--timeout", "1");
    await Promise.race([entered.promise, result]);
    event();
    return await result;
  } finally {
    LaneService.prototype.wait = wait;
  }
}

test.each(["start", "send", "answer", "pass", "close"] as const)("agent lane %s requires a confirmed turn in this launch", async (verb) => {
  const { lead, id, query } = await leadAndLane();
  query.final("msg_no_status", { type: "text", text: "There is no report yet." });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id)).out).toBe(`${id} ended_without_status`);
  await restart();
  expect((await view(lead)).restart).toBeUndefined();
  const request = crypto.randomUUID();
  const args = {
    start: laneTask, send: [id, "Count again"], answer: [id, request, "--pick", "q1=o1"],
    pass: [id, request, "A reason", "A suggestion"], close: [id],
  }[verb];
  expect(await lanehouse(lead, "lane", verb, ...args)).toMatchObject({ code: EXIT.busy, err: restartWait });
});

test.each(["read", "wait"] as const)("lane %s returns the state and leaves the held restart report intact", async (verb) => {
  const { lead, id } = await leadAndLane();
  await restart();
  const held = (await view(lead)).restart;
  expect(held?.reports).toBeTruthy();
  expect(await lanehouse(lead, "lane", verb, id)).toMatchObject({ code: EXIT.ok, out: expect.stringContaining("stopped") });
  expect((await view(lead)).restart).toEqual(held);
});

test("C4 a leftover wait returns DONE and the report still wakes the lead", async () => {
  const { lead, lane, id } = await leadAndLane();
  await restart();
  const { query, prompt } = await continueChat(lane);
  query.echo(prompt);
  await waitForView(lane, ({ turn }) => !!turn?.delivered);
  expect((await view(lead)).restart).toBeUndefined();

  const status = "STATUS: DONE Counted the plums";
  expect(await waitDuring(lead, id, () => {
    query.final("msg_done", { type: "text", text: status });
    query.result();
  })).toMatchObject({ code: EXIT.ok, out: `${id} reported\n${status}` });
  await waitForView(lead, ({ turn, entries }) => turn?.outcome === "running" && entries.some(({ text }) => text?.includes(status)));
});

test("C5 a read before Continue is delivered leaves the report held if the agent exits", async () => {
  const { lead, id } = await leadAndLane();
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    expect((await peer.command({ ...command("chat.send", {
      ...lead, generation, text: "Keep working", effort: "default",
    }), serverLaunchId })).status).toBe("accepted");
  });
  const leadQuery = world.queries.get(lead.agentId)!;
  leadQuery.echo((await leadQuery.nextPrompt())!);
  await waitForView(lead, ({ turn }) => turn?.outcome === "running" && !!turn.delivered);
  await restart();
  const held = (await view(lead)).restart;
  expect(held?.reports).toBeTruthy();
  const { query } = await continueChat(lead);
  expect(await lanehouse(lead, "lane", "read", id)).toMatchObject({ code: EXIT.ok, out: expect.stringContaining("state: stopped") });

  query.exit();
  const restored = await waitForView(lead, ({ turn }) => turn?.outcome !== "running");
  expect(restored.restart).toEqual(held);
});

test("C6 a leftover wait leaves a continued lane's question to wake the lead", async () => {
  const { lead, lane, id } = await leadAndLane();
  await restart();
  const { query, prompt } = await continueChat(lane);
  query.echo(prompt);
  await waitForView(lane, ({ turn }) => !!turn?.delivered);
  expect((await view(lead)).restart).toBeUndefined();

  const question = "Which shelf?";
  expect(await waitDuring(lead, id, () => {
    void query.ask([{ question, header: "Shelf", multiSelect: false,
      options: [{ label: "Upper", description: "Above" }, { label: "Lower", description: "Below" }] }]);
  })).toMatchObject({ code: EXIT.ok, out: `${id} waiting_on_you` });
  await waitForView(lead, ({ turn, entries }) => turn?.outcome === "running" && entries.some(({ text }) => text?.includes(question)));
});

test("read-only lane verbs and a user's page action are available before a confirmed turn", async () => {
  const { lead, lane, id } = await leadAndLane();
  await restart();
  expect((await lanehouse(lead, "lane", "list")).out).toContain(id);
  expect((await lanehouse(lead, "lane", "draft", ...laneTask)).code).toBe(EXIT.ok);
  expect((await lanehouse(lead, "role")).code).toBe(EXIT.ok);
  expect((await view(lead)).restart?.reports).toBeTruthy();
  await world.wire(async (peer, serverLaunchId) => {
    expect((await peer.command({ ...command("session.close", { sessionId: lane.sessionId }), serverLaunchId })).status).toBe("applied");
  }, true);
  expect((await lanehouse(lead, "lane", "list")).out).toBe("no open lanes");
});

test("recovering a saved prompt and dismissing the cut does not give the agent a turn in this launch", async () => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Hello");
  await world.setLead(lead, null);
  const sent = await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    const request = { ...command("chat.send", { ...lead, generation, text: "Count plums", effort: "default" }), serverLaunchId };
    expect((await peer.command(request)).status).toBe("accepted");
    return request.commandId;
  });
  const prompt = (await query.nextPrompt())!;
  const nativeId = query.options.sessionId!;
  await restart(new Map([[lead.agentId, [{
    type: "user", uuid: prompt.uuid!, message: prompt.message, session_id: nativeId, parent_tool_use_id: null, parent_agent_id: null,
  }]]]));
  expect((await world.wire((peer) => settle(peer, sent))).status).toBe("applied");
  await world.wire(async (peer, serverLaunchId) => {
    const { restart, generation } = await world.view(peer, lead);
    expect((await peer.command({ ...command("chat.restart", {
      ...lead, generation, id: restart!.cut!, action: "dismiss",
    }), serverLaunchId })).status).toBe("applied");
  }, true);
  expect((await view(lead)).restart).toBeUndefined();
  expect(await lanehouse(lead, "lane", "start", ...laneTask)).toMatchObject({ code: EXIT.busy, err: restartWait });
});

test.each(["send", "close"] as const)("an idle lead cannot %s to a cut grandchild lane", async (verb) => {
  const { lead, lane, query } = await leadAndLane();
  const before = world.fake.queries.length;
  const started = await lanehouse(lane, "lane", "start", ...laneTask);
  expect(started.code).toBe(EXIT.ok);
  const id = /^lane ([0-9a-f]{8})/u.exec(started.out)![1]!;
  const child = await world.fake.liveQuery(before);
  child.init();
  child.echo((await child.nextPrompt())!);
  query.final("msg_idle", { type: "text", text: "I handed off the work." });
  query.result();
  expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "1")).code).toBe(EXIT.timeout);
  await restart();
  await world.say(lead, "Check the work.");
  expect((await view(lead)).restart).toBeUndefined();
  expect(await lanehouse(lead, "lane", verb, id, ...(verb === "send" ? ["Count again"] : [])))
    .toMatchObject({ code: EXIT.busy, err: restartWait });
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
  // The held status can start its own turn before a watcher sees the user's turn complete.
  if (hasStatus) {
    expect((await view(lead)).restart?.reports).toBeTruthy();
    const before = world.fake.queries.length;
    await world.wire(async (peer, serverLaunchId) => {
      const { generation } = await world.view(peer, lead);
      expect((await peer.command({ ...command("chat.send", {
        ...lead, generation, text: "Continue with the lane.", effort: "default",
      }), serverLaunchId })).status).toBe("accepted");
    });
    await world.reply(lead, "Okay.", before);
    await world.finishLaneWake(lead, "STATUS: BLOCKED second");
  } else await world.say(lead, "Continue with the lane.");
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
  await world.say(lead, "Resume the lane.");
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
