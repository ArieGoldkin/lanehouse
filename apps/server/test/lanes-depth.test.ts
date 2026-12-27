import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { LaneService } from "../src/lanes/service.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// A lane the lead started starts lanes of its own, one level deep.
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lanes-depth-");
});
afterEach(async () => { await world.tearDown(); });

async function lanehouse(chat: Chat, ...args: string[]) {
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

const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));

// `lane start --here` by `caller`, with the lane's first turn played to a reply with no STATUS line, so nobody is
// woken (lanes-wake.test.ts).
async function startLane(caller: Chat, message = "hey") {
  const before = world.fake.queries.length;
  const started = await lanehouse(caller, "lane", "start", "--role", "build", "--here", "--message", message);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const row = (await lanes()).find((lane) => lane.id.startsWith(id))!;
  const lane = { agentId: row.id, sessionId: row.sessionId };
  await world.reply(lane, "ok", before);
  expect((await lanehouse(caller, "lane", "wait", id)).code).toBe(EXIT.ok);
  return { id, lane };
}

const START = ["lane", "start", "--role", "build", "--here", "--message", "x"];
const DEPTH = "depth limit: a lane started by a lane cannot start lanes";

// The role notice a lane's next prompt carries, after a compaction so that it is due again.
async function notice(chat: Chat) {
  const { options } = world.queries.get(chat.agentId)!;
  const hook = options.hooks?.SessionStart?.[0]?.hooks[0];
  const output = await hook!({ hook_event_name: "SessionStart", source: "compact", session_id: options.sessionId!,
    transcript_path: "/t", cwd: world.root } as never, undefined, { signal: new AbortController().signal });
  return (output as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
}

test("acceptance: a lane starts a lane; the feed names its parent; that child gets the depth message", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  const child = await startLane(parent.lane);
  expect((await lanes()).find(({ id }) => id === child.lane.agentId)?.parentAgentId).toBe(parent.lane.agentId);
  for (const args of [START, ["lane", "draft", "--role", "build", "--message", "x"], ["lane", "list"]]) {
    expect(await lanehouse(child.lane, ...args)).toEqual({ code: EXIT.notLead, out: "", err: DEPTH });
  }
  expect(await lanes()).toHaveLength(2);
});

test("a lane passes its managed Full access to a child lane", async () => {
  const settings = { permissions: { disableBypassPermissionsMode: "disable" } };
  world.fake.onQuery = (query) => {
    query.getSettings = async () => ({ effective: settings, sources: [{ source: "policySettings", settings }] });
  };
  const lead = await leadChat();
  const before = world.fake.queries.length;
  // Select Full access in the page so this test exercises the child's inheritance on its own.
  const opened = await world.wire((peer, serverLaunchId) => peer.command({ ...command("lane.start", {
    leadSessionId: lead.sessionId, role: "build", agent: "claude", worktree: "here", task: "Parent work", mode: "bypass",
  }), serverLaunchId }), true);
  expect(opened).toMatchObject({ status: "applied" });
  const row = (await lanes()).find(({ sessionId }) => sessionId === opened.result?.sessionId)!;
  const parent = { agentId: row.id, sessionId: row.sessionId };
  expect((await world.reply(parent, "Ready", before)).modeChanges).toEqual(["auto"]);
  expect((await lanehouse(lead, "lane", "wait", parent.agentId)).code).toBe(EXIT.ok);
  const child = await startLane(parent, "Child work");
  expect((await lanes()).find(({ id }) => id === child.lane.agentId)?.parentAgentId).toBe(parent.agentId);
  await world.wire(async (peer) => {
    expect(await world.view(peer, child.lane)).toMatchObject({ settings: { mode: "bypass" }, accessReview: "policy" });
  });
});

test.each(["acceptEdits", "default", "plan"] as const)("a lane restores Plan up to its lead's current %s mode", async (leadMode) => {
  const lead = await leadChat();
  const pick = (chat: Chat, mode: "acceptEdits" | "default" | "plan") => world.wire(async (peer, serverLaunchId) => {
    const ready = await world.view(peer, chat);
    expect(await peer.command({ ...command("chat.configure", { ...chat, generation: ready.generation, mode }), serverLaunchId }))
      .toMatchObject({ status: "applied" });
  }, true);
  await pick(lead, "acceptEdits");
  const { lane } = await startLane(lead);
  const query = world.queries.get(lane.agentId)!;
  await pick(lane, "plan");
  await world.wire(async (peer, serverLaunchId) => {
    const ready = await world.view(peer, lane);
    expect(await peer.command({ ...command("chat.send", { ...lane, generation: ready.generation, text: "Plan", effort: "default", approvals: true }),
      serverLaunchId })).toMatchObject({ status: "accepted" });
    query.echo((await query.nextPrompt())!);
    const approval = query.options.canUseTool!("ExitPlanMode", { plan: "# Plan" }, {
      signal: new AbortController().signal, toolUseID: "toolu_lane_plan", requestId: crypto.randomUUID(),
    });
    const pending = await world.view(peer, lane);
    const request = pending.approvals![0]!;
    await pick(lead, leadMode);
    const restored = leadMode === "plan" ? "default" : leadMode;
    const preview = leadMode === "acceptEdits" ? pending : await peer.find((item): item is typeof pending =>
      !(item instanceof Uint8Array) && item.type === "chat.view" && item.watchId === pending.watchId &&
      item.revision > pending.revision && item.settings?.mode === restored);
    expect(await peer.command({ ...command("approval.decide", { ...lane, generation: pending.generation, requestId: request.id,
      revision: request.revision, decision: "allow_once" }), serverLaunchId })).toMatchObject({ status: "applied" });
    expect(await approval).toMatchObject({ behavior: "allow", updatedPermissions: [{ mode: restored }] });
    expect(preview.settings?.mode).toBe(restored);
    expect((await world.view(peer, lane)).settings?.mode).toBe(restored);
    query.result();
  }, true);
});

test("a child in Ask can wake its Full access parent with a report", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  const child = await startLane(parent.lane);
  const set = (chat: Chat, mode: "bypass" | "default") => world.wire(async (peer, serverLaunchId) => {
    const view = await world.view(peer, chat);
    expect(await peer.command({ ...command("chat.configure", { ...chat, generation: view.generation, mode }),
      serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  for (const { lane } of [parent, child]) world.fake.save(world.queries.get(lane.agentId)!.options.sessionId!, world.root, []);
  await set(parent.lane, "bypass");
  const since = world.fake.queries.length;
  await world.say(child.lane, "Report", "STATUS: DONE");
  const query = await world.fake.liveQuery(since);
  expect((await query.nextPrompt())?.message.content).toContain("STATUS: DONE");
  expect(query.options.allowDangerouslySkipPermissions).toBe(true);
  expect((await lanehouse(lead, "lane", "read", child.id)).out).toContain("STATUS: DONE");
});

test("a lane controls only the lanes it started; the lead controls them all", async () => {
  const lead = await leadChat();
  const one = await startLane(lead);
  const two = await startLane(lead);
  const child = await startLane(one.lane);
  expect((await lanehouse(one.lane, "lane", "list")).out).toBe(`${child.id}\tbuild\tended_without_status\t\there`);
  expect((await lanehouse(two.lane, "lane", "list")).out).toBe("no open lanes");
  for (const [caller, target] of [[two.lane, child.id], [one.lane, two.id], [one.lane, one.id]] as const) {
    for (const args of [["read", target], ["send", target, "x"], ["wait", target], ["close", target]]) {
      expect((await lanehouse(caller, "lane", ...args)).code).toBe(EXIT.notFound);
    }
  }
  expect((await lanehouse(lead, "lane", "list")).out.split("\n").map((line) => line.slice(0, 8))).toEqual([one.id, two.id, child.id]);
  expect((await lanehouse(lead, "lane", "read", child.id)).code).toBe(EXIT.ok);
  expect((await lanehouse(one.lane, "lane", "close", child.id)).code).toBe(EXIT.ok);
});

test("closing a parent leaves its child open, still at depth 2, and the lead can close it", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  const child = await startLane(parent.lane);
  expect((await lanehouse(lead, "lane", "close", parent.id)).code).toBe(EXIT.ok);
  expect((await lanes()).map(({ id, state }) => [id, state])).toEqual([[child.lane.agentId, "ended_without_status"]]);
  expect((await lanehouse(child.lane, ...START)).err).toBe(DEPTH);
  expect((await lanehouse(lead, "lane", "close", child.id)).code).toBe(EXIT.ok);
});

test("a lane whose parent's record is gone cannot start lanes", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  const child = await startLane(parent.lane);
  {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    db.run("UPDATE agent_links SET parent_agent_id = NULL WHERE agent_id = ?", [child.lane.agentId]);
  }
  expect((await lanehouse(child.lane, ...START)).err).toBe(DEPTH);
});

test("a lane closed while its start is checked opens no lane", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const original = CommandService.prototype.probeFolder;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  CommandService.prototype.probeFolder = async function (...args) {
    reached.resolve();
    await release.promise;
    return original.apply(this, args);
  };
  try {
    const starting = lanehouse(parent.lane, "lane", "start", "--role", "build", "--message", "x");
    await reached.promise;
    await world.closeChat(parent.lane);
    release.resolve();
    expect((await starting).code).toBe(EXIT.notLead);
  } finally {
    CommandService.prototype.probeFolder = original;
  }
  expect(await lanes()).toEqual([]);
});

test("a lane cannot draft a card, and a Codex lane cannot start lanes", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  expect(await lanehouse(parent.lane, "lane", "draft", "--role", "build", "--message", "x")).toEqual({ code: EXIT.notLead, out: "",
    err: "not lead: only the project lead's chat shows lane cards: use lanehouse lane start" });

  // The fake Codex has no identity, so its lane's call is made on the running service itself.
  const original = LaneService.prototype.list;
  let service: LaneService | undefined;
  LaneService.prototype.list = function (...args) { service = this; return original.apply(this, args); };
  try {
    await lanehouse(lead, "lane", "list");
  } finally {
    LaneService.prototype.list = original;
  }
  expect((await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go")).code).toBe(EXIT.ok);
  const codex = (await lanes()).find(({ id }) => id !== parent.lane.agentId)!;
  expect(await service!.start(codex.id, { role: "build", worktree: "here", message: "x" }))
    .toEqual({ ok: false, code: "NOT_LEAD", text: "not lead: a Codex lane cannot start lanes" });
});

test("a child's question reaches its parent's wait without starting a second turn", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead);
  const child = await startLane(parent.lane);
  const parentTurn = () => world.wire(async (peer) => (await world.view(peer, parent.lane)).turn?.id);
  const before = await parentTurn();
  expect((await lanehouse(parent.lane, "lane", "send", child.id, "go on")).code).toBe(EXIT.ok);
  const query = world.queries.get(child.lane.agentId)!;
  query.echo((await query.nextPrompt())!);
  const wait = lanehouse(parent.lane, "lane", "wait", child.id);
  await Bun.sleep(25);
  void query.ask([{ question: "Which?", header: "Pick", multiSelect: false,
    options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }]);
  const reply = await wait;
  expect(reply.out).toContain(`Lane ${child.id} asks.`);
  expect(reply.out).toContain("q1 Which?");
  await world.wire(async (peer, _launchId, rows) => {
    const asks = rows.flatMap((row) => row.entity === "agent" && row.value.status.value === "waiting_question" ? [row.value.id] : []);
    expect(asks).toEqual([child.lane.agentId]);
    expect((await world.view(peer, parent.lane)).entries.some(({ question }) => question)).toBe(false);
  });
  expect(await parentTurn()).toBe(before);
});

test("a lane the lead started hears that it may start lanes; one a lane started hears that it cannot, and by which lane", async () => {
  const lead = await leadChat();
  const parent = await startLane(lead, "Plan the menus");
  const child = await startLane(parent.lane);
  const told = await notice(parent.lane);
  expect(told).toContain('started by its lead "Lead"');
  expect(told).toContain("You may start lanes of your own");
  expect(told).toContain(`${join(world.dir, "bin", "lanehouse")} lane start`);
  expect(told).not.toContain("You cannot start lanes.");
  const childTold = await notice(child.lane);
  expect(childTold).toContain('started by the lane "Plan the menus"');
  expect(childTold).toContain("You cannot start lanes.");
  expect(childTold).not.toContain("You may start lanes");
});
