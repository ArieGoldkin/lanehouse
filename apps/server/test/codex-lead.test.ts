import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandService } from "../src/commands.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { AgentIdentities } from "../src/lanes/identity.ts";
import { StateStore } from "../src/store.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";
import type { FakeQuery } from "./fake-claude.ts";

// A Codex chat as project lead, on the fake app server.
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-codex-lead-");
});
afterEach(async () => { await world.tearDown(); });

const leadState = () => join(world.dir, "fake-lead.json");
const inputs = () => fakeRecords<{ text?: string }[]>(leadState(), "input").map((items) => items.map(({ text }) => text).join(""));
const reports = () => inputs().filter((text) => text.startsWith("Automatic report from Lanehouse"));
type Item = { role: string; content: { text: string }[] };
// The role notices Codex took in an open thread, in order.
const notices = () => fakeRecords<{ items: Item[] }>(leadState(), "inject").flatMap(({ items }) => items)
  .map(({ role, content }) => `${role}: ${content.map(({ text }) => text).join("")}`);
const LEADS = "developer: ## Lanehouse role: project lead";
const ENDED = "developer: ## Lanehouse role: none";
const heads = () => notices().map((text) => text.split("\n")[0]);
const view = (chat: Chat) => world.wire((peer) => world.view(peer, chat));

async function lanehouse(chat: Chat, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out on ${JSON.stringify(await read())}`);
}

async function codexChat(title = "Codex") {
  const chat = await world.wire(async (peer) => {
    const opened = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex-chat", title }));
    expect(opened.status).toBe("applied");
    return { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  });
  // The fixture's Codex env has no identity, so its token is written here. Its thread and log are its own.
  await world.launch.stop();
  const store = new StateStore(world.dir);
  try { new AgentIdentities(store, world.dir).ensureToken(chat.agentId); }
  finally { store.close(); }
  world.codexLeadId = chat.agentId;
  await world.start();
  return chat;
}

async function send(chat: Chat, text: string, outcome: "completed" | "failed" | "delivered" | "sent" = "completed") {
  const turnId = await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, chat);
    const sent = await peer.command({ ...command("chat.send", { ...chat, generation, text, effort: "default", approvals: true }), serverLaunchId });
    expect(sent.status).toBe("accepted");
    return sent.result!.turnId;
  }, true);
  if (outcome === "sent") return;
  await until(() => view(chat), ({ turn }) => turn?.id === turnId && (outcome === "delivered" ? !!turn?.delivered : turn?.outcome === outcome));
}

async function stop(chat: Chat) {
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, turn } = await world.view(peer, chat);
    await peer.command({ ...command("chat.interrupt", { ...chat, generation, turnId: turn!.id }), serverLaunchId });
  });
  await until(() => view(chat), ({ turn }) => turn?.outcome === "cancelled");
}

async function codexLead() {
  const lead = await codexChat("Lead");
  await send(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

async function startLane(lead: Chat, agent: "claude" | "codex", message = "Count the menus") {
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", agent, "--message", message);
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const id = /^lane ([0-9a-f]{8}) started/u.exec(started.out)![1]!;
  const lane = await world.wire(async (_peer, _launchId, rows) => {
    const row = rows.flatMap((entry) => entry.entity === "lane" ? [entry.value] : []).find((entry) => entry.id.startsWith(id))!;
    return { agentId: row.id, sessionId: row.sessionId };
  });
  if (agent === "claude") await world.reply(lane, "STATUS: DONE counted", before);
  return { id, lane };
}

test.each(["claude", "codex"] as const)("a %s lane's report is a Codex lead's next turn, exactly once", async (agent) => {
  const lead = await codexLead();
  const { id } = await startLane(lead, agent);
  await until(reports, (texts) => texts.length > 0);
  expect(reports()[0]).toContain(`Lane ${id} `);
  expect(reports()[0]).toContain("DONE");
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await send(lead, "thanks");
  await Bun.sleep(80);
  expect(reports()).toHaveLength(1);
  // Nor after a restart.
  await world.launch.stop();
  await world.start();
  await send(lead, "hello again");
  await Bun.sleep(80);
  expect(reports()).toHaveLength(1);
}, 20_000);

test.each(["failed", "cancelled"] as const)("a %s turn of a Codex lead keeps a lane's report waiting until the user writes", async (outcome) => {
  const lead = await codexLead();
  if (outcome === "failed") await send(lead, "quota denied", "failed");
  else {
    await send(lead, "hang", "delivered");
    await stop(lead);
  }
  await startLane(lead, "codex");
  await until(() => view(lead), ({ entries }) => entries.some(({ text }) => text.includes("is waiting. Open the lane's chat")));
  expect(reports()).toHaveLength(0);
  // The report follows at once, so this turn is soon not the last one.
  await send(lead, "go on", "sent");
  await until(reports, (texts) => texts.length > 0);
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await Bun.sleep(80);
  expect(reports()).toHaveLength(1);
}, 20_000);

test("a report whose turn fails before the model works waits for the user, and then arrives once more", async () => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.reports-fail`, "");
  await startLane(lead, "codex");
  await until(() => view(lead), ({ turn, entries }) => turn?.outcome === "failed" &&
    entries.some(({ text }) => text.includes("is waiting. Open the lane's chat")));
  // No retry by itself.
  await Bun.sleep(80);
  expect(reports()).toHaveLength(1);
  await rm(`${leadState()}.reports-fail`);
  await send(lead, "go on", "sent");
  await until(reports, ({ length }) => length === 2);
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await send(lead, "thanks");
  await Bun.sleep(80);
  expect(reports()).toHaveLength(2);
}, 20_000);

test.each([["started", 1], ["interacted", 1], ["completed", 2]] as const)(
  "a report's turn that fails after a helper %s: the report is sent %d times in all", async (kind, times) => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.reports-fail`, kind);
  await startLane(lead, "codex");
  await until(() => view(lead), ({ turn }) => turn?.outcome === "failed");
  await rm(`${leadState()}.reports-fail`);
  await send(lead, "go on", "sent");
  await until(inputs, (texts) => texts.includes("go on"));
  await Bun.sleep(150);
  expect(reports()).toHaveLength(times);
}, 20_000);

test("after a restart a report that had to be sent twice is one card", async () => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.reports-fail`, "");
  await startLane(lead, "codex");
  await until(() => view(lead), ({ turn }) => turn?.outcome === "failed");
  await rm(`${leadState()}.reports-fail`);
  await send(lead, "go on", "sent");
  await until(reports, ({ length }) => length === 2);
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  const users = async () => (await view(lead)).entries.filter(({ role }) => role === "user").map(({ text, report }) => report ? "card" : text);
  const before = await users();
  expect(before).toEqual(["hi", "go on", "card"]);
  await world.launch.stop();
  await world.start();
  expect(await users()).toEqual(before);
}, 20_000);

test("a Codex lane hears its role after a compaction also where Codex cannot lead", async () => {
  world.codexCanLead = false;
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  await startLane(lead, "codex", "compact context");
  const taken = () => fakeRecords<{ items: Item[] }>(join(world.dir, "fake-codex-state.json"), "inject").map(({ items }) => items[0]!.content[0]!.text);
  await until(taken, ({ length }) => length > 0);
  expect(taken()).toEqual([expect.stringContaining("## Lanehouse role: build lane")]);
});

test("a report the user continues after a restart waits again when that turn fails before the model works", async () => {
  const lead = await codexLead();
  await send(lead, "quota denied", "failed");
  await startLane(lead, "codex");
  await until(() => view(lead), ({ entries }) => entries.some(({ text }) => text.includes("is waiting. Open the lane's chat")));
  await world.launch.stop();
  await world.start();
  await writeFile(`${leadState()}.reports-fail`, "");
  const waiting = async () => (await until(() => view(lead), ({ restart }) => !!restart?.reports)).restart!.reports!;
  const id = await waiting();
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.restart", { ...lead, generation, id, action: "continue" }), serverLaunchId }))
      .toMatchObject({ status: "accepted" });
  });
  await until(() => view(lead), ({ turn }) => turn?.outcome === "failed");
  expect(await waiting()).toBe(id);
}, 20_000);

test("a lane question that expired while Codex took a role notice does not reach the lead", async () => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.inject-wait`, "");
  await startLane(lead, "codex", "ask me");
  await until(heads, ({ length }) => length === 1);
  world.clock.advance(180_000);
  await writeFile(`${leadState()}.inject-release`, "");
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await Bun.sleep(80);
  expect(inputs()).toEqual(["hi"]);
}, 20_000);

test("a Codex chat made lead while open hears it once, and once that it no longer leads", async () => {
  const lead = await codexLead();
  expect(heads()).toEqual([]);
  await send(lead, "first");
  expect(heads()).toEqual([LEADS]);
  expect(notices()[0]).toContain("These commands need Full access in this chat.");
  await send(lead, "second");
  expect(heads()).toEqual([LEADS]);
  await world.setLead(null, lead);
  await send(lead, "third");
  await send(lead, "fourth");
  expect(heads()).toEqual([LEADS, ENDED]);
}, 20_000);

test("a Codex lead hears its role once more after a resume, in the thread and not in the resume call", async () => {
  const lead = await codexLead();
  await send(lead, "first");
  await world.launch.stop();
  await world.start();
  await send(lead, "second");
  await send(lead, "third");
  expect(heads()).toEqual([LEADS, LEADS]);
  const resumed = fakeRecords<{ method: string; developerInstructions?: string }>(leadState(), "thread").at(-1)!;
  expect(resumed.method).toBe("thread/resume");
  expect(resumed.developerInstructions).toBeUndefined();
}, 20_000);

test("a Codex lead hears its role again after a compaction, while the same turn still runs", async () => {
  const lead = await codexLead();
  await send(lead, "compact context hang", "delivered");
  await until(heads, ({ length }) => length === 2);
  expect((await view(lead)).turn?.outcome).toBe("running");
  await stop(lead);
  await send(lead, "next");
  expect(heads()).toEqual([LEADS, LEADS]);
}, 20_000);

test("a role that changes while Codex takes the notice is told before the turn starts", async () => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.inject-wait`, "");
  await send(lead, "first", "sent");
  await until(heads, ({ length }) => length === 1);
  await world.setLead(null, lead);
  await writeFile(`${leadState()}.inject-release`, "");
  await until(inputs, (texts) => texts.includes("first"));
  expect(heads()).toEqual([LEADS, ENDED]);
}, 20_000);

test("a notice Codex does not answer holds a turn for a few seconds only, and stays due", async () => {
  const lead = await codexLead();
  await writeFile(`${leadState()}.inject-wait`, "");
  await send(lead, "first", "sent");
  await Bun.sleep(3_500);
  await until(inputs, (texts) => texts.includes("first"));
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await writeFile(`${leadState()}.inject-release`, "");
  await send(lead, "second");
  expect(heads()).toEqual([LEADS, LEADS]);
}, 20_000);

test("a notice Codex did not take is not counted as told, and the turn still runs", async () => {
  const lead = await codexLead();
  const refuse = `${leadState()}.inject-fail`;
  await writeFile(refuse, "");
  await send(lead, "first");
  await rm(refuse);
  await send(lead, "second");
  expect(heads()).toEqual([LEADS]);
  // The same for the one after a compaction.
  await writeFile(refuse, "");
  await send(lead, "compact context");
  await Bun.sleep(40);
  await rm(refuse);
  await send(lead, "third");
  await send(lead, "fourth");
  expect(heads()).toEqual([LEADS, LEADS]);
}, 20_000);

test("a Codex chat made lead before its first message starts its thread with the role", async () => {
  const lead = await codexChat("Lead");
  await world.setLead(lead, null);
  await send(lead, "first");
  const started = fakeRecords<{ method: string; developerInstructions?: string }>(leadState(), "thread");
  expect(started).toMatchObject([{ method: "thread/start", developerInstructions: expect.stringContaining("Lanehouse role: project lead") }]);
  expect(heads()).toEqual([]);
});

test("a plain Codex chat hears no role, also after a compaction and a resume", async () => {
  const chat = await codexChat();
  await send(chat, "compact context");
  await world.launch.stop();
  await world.start();
  await send(chat, "hello");
  expect(heads()).toEqual([]);
}, 20_000);

test("a Codex without the call for role notices cannot lead, and the refusal says why", async () => {
  world.codexCanLead = false;
  const chat = await codexChat();
  const projectId = await world.projectId();
  const lead = () => world.wire((peer) => peer.command(command("project.set_lead", { projectId, sessionId: chat.sessionId, expectedSessionId: null })));
  expect(await lead()).toMatchObject({ status: "rejected", code: "UNSUPPORTED_OPERATION", detail: expect.stringContaining("Update Codex") });
  world.codexReason = "Codex not found";
  expect(await lead()).toMatchObject({ status: "rejected", detail: "Codex not found" });
});

test("only the Codex chat that leads may run lane commands, also after its access changed", async () => {
  const lead = await codexChat("Lead");
  await send(lead, "hi");
  expect((await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "x")).code).toBe(EXIT.notLead);
  await world.setLead(lead, null);
  for (const mode of ["bypass", "default"] as const) await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.configure", { ...lead, generation, mode }), serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  const { id } = await startLane(lead, "codex", "ask me");
  expect((await lanehouse(lead, "lane", "list")).out).toContain(id);
  const asked = await lanehouse(lead, "lane", "wait", id, "--timeout", "5");
  const request = /Request: ([^.\s]+)/u.exec(asked.out)![1]!;
  expect(await lanehouse(lead, "lane", "answer", id, request, "--pick", "q1=o2")).toMatchObject({ code: EXIT.ok, err: "" });
  await until(async () => (await lanehouse(lead, "lane", "read", id)).out, (out) => out.includes("chosen "));
  expect((await lanehouse(lead, "lane", "close", id)).code).toBe(EXIT.ok);
  await world.setLead(null, lead);
  expect((await lanehouse(lead, "lane", "list")).code).toBe(EXIT.notLead);
}, 20_000);

test("a lane question reaches an idle Codex lead while every Claude process is taken", async () => {
  const lead = await codexLead();
  const capacity = spyOn(CommandService.prototype, "claudeLaneCapacity").mockReturnValue({ status: "rejected", code: "CAPACITY" });
  try {
    await startLane(lead, "codex", "ask me");
    await until(inputs, (texts) => texts.some((text) => text.startsWith("Automatic question from Lanehouse")));
  } finally { capacity.mockRestore(); }
});

const models = (query: FakeQuery) => { Object.assign(query, { supportedModels: async () => [
  { value: "default", displayName: "Default", description: "" },
  { value: "claude-small", displayName: "Small", description: "", supportsEffort: true, supportedEffortLevels: ["low"] }] }); };
const claudeLane = (lead: Chat, verb: "start" | "draft", ...flags: string[]) =>
  lanehouse(lead, "lane", verb, "--role", "build", "--here", "--message", "hey", ...flags);

test("a Codex lead names a Claude lane's model from the newest list Claude reported", async () => {
  const lead = await codexLead();
  world.fake.onProbe = models;
  world.fake.onQuery = models;
  const claude = await world.wire(async (peer) => {
    const opened = await peer.command(command("session.open", { projectRoot: await mkdtemp(join(world.dir, "other-")), profile: "conversation" }));
    return { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  });
  await world.say(claude, "hi");
  await until(() => view(claude), ({ availableModels }) => !!availableModels?.length);
  const probes = world.fake.probes.length;
  expect((await claudeLane(lead, "start", "--model", "claude-none")).err).toContain("is not in Claude's model list (claude-small)");
  expect(await claudeLane(lead, "start", "--model", "claude-small")).toMatchObject({ code: EXIT.ok, err: "" });
  expect(world.fake.probes).toHaveLength(probes);
}, 20_000);

test.each(["start", "draft"] as const)("lane %s with a model and effort works before any Claude chat ran", async (verb) => {
  const lead = await codexLead();
  world.fake.onProbe = models;
  // Two at once share one read.
  const both = await Promise.all([claudeLane(lead, verb, "--model", "claude-small", "--effort", "low"), claudeLane(lead, verb, "--effort", "low", "--model", "claude-small")]);
  for (const reply of both) expect(reply).toMatchObject({ code: EXIT.ok, err: "" });
  expect(world.fake.probes).toHaveLength(1);
  expect((await claudeLane(lead, verb, "--model", "claude-none")).err).toContain("is not in Claude's model list (claude-small)");
});

test("when Claude names no models, the lane is refused, and a later try reads the list again", async () => {
  const lead = await codexLead();
  world.fake.onProbe = (query) => { query.emit({ type: "system", subtype: "init", cwd: world.root, slash_commands: [] }); };
  expect(await claudeLane(lead, "start", "--effort", "low", "--model", "claude-small"))
    .toMatchObject({ code: EXIT.usage, err: expect.stringContaining("try again in a moment") });
  expect(world.fake.queries).toHaveLength(0);
  world.fake.onProbe = models;
  expect(await claudeLane(lead, "start", "--effort", "low", "--model", "claude-small")).toMatchObject({ code: EXIT.ok, err: "" });
});

// The workspace check of the lead's folder, which a test can hold open.
function heldCheck() {
  const held = Promise.withResolvers<boolean>();
  let holding = false, waiting = false;
  world.chatWorkspaceGate = () => holding ? (waiting = true, held.promise) : true;
  return { hold: () => { holding = true; }, waiting: () => waiting, release: () => { holding = false; held.resolve(true); } };
}
const refusedForNow = { code: EXIT.usage, err: expect.stringContaining("try again in a moment") };

test("no model read starts in a folder whose check did not finish in time", async () => {
  const check = heldCheck();
  const lead = await codexLead();
  check.hold();
  const draft = claudeLane(lead, "draft", "--model", "claude-small");
  await until(check.waiting, (waiting) => waiting);
  world.clock.advance(25_000);
  const reply = await Promise.race([draft, Bun.sleep(1_000)]);
  check.release();
  await Bun.sleep(40);
  expect(world.fake.probes).toHaveLength(0);
  expect(reply).toMatchObject(refusedForNow);
});

test("a lane command waits for the model read no longer than its deadline", async () => {
  const check = heldCheck();
  const lead = await codexLead();
  // Claude names its models and then hangs, so the read ends at its deadline and checks the folder once more.
  world.fake.onProbe = (query) => { models(query); Object.assign(query, { getContextUsage: () => new Promise(() => {}) }); };
  const draft = claudeLane(lead, "draft", "--model", "claude-small");
  await world.fake.probe(0);
  await Bun.sleep(60);
  check.hold();
  world.clock.advance(25_000);
  await until(check.waiting, (waiting) => waiting);
  try { expect(await Promise.race([draft, Bun.sleep(2_000)])).toMatchObject({ code: EXIT.ok, err: "" }); }
  finally { check.release(); }
});

test("a draft is not saved when the chat's access changed while the models were read", async () => {
  const lead = await codexLead();
  const list = Promise.withResolvers<void>();
  world.fake.onProbe = (query) => {
    models(query);
    const { supportedModels } = query as unknown as { supportedModels(): Promise<unknown> };
    Object.assign(query, { supportedModels: () => list.promise.then(supportedModels) });
  };
  const draft = claudeLane(lead, "draft", "--model", "claude-small");
  await world.fake.probe(0);
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.configure", { ...lead, generation, mode: "bypass" }), serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  list.resolve();
  expect((await draft).code).not.toBe(EXIT.ok);
  expect((await view(lead)).laneDrafts).toBeUndefined();
});

test("lane draft from a Codex lead puts its card in the chat", async () => {
  const lead = await codexLead();
  expect((await lanehouse(lead, "lane", "draft", "--role", "build", "--here", "--message", "Count the menus")).code).toBe(EXIT.ok);
  expect((await view(lead)).laneDrafts).toMatchObject([{ role: "build", task: "Count the menus" }]);
});

test("a lane's report stays a card in a Codex lead's chat after a restart; the user's own message stays text", async () => {
  const lead = await codexLead();
  const { id } = await startLane(lead, "codex");
  const report = async () => (await view(lead)).entries.find((entry) => entry.report)?.report;
  await until(report, (card) => !!card);
  await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  await world.launch.stop();
  await world.start();
  expect(await report()).toMatchObject({ lane: id, word: "DONE" });
  const users = (await view(lead)).entries.filter(({ role }) => role === "user");
  expect(users.map(({ text, report: card }) => [text.split(" ")[0], !!card])).toEqual([["hi", false], ["Automatic", true]]);
}, 20_000);
