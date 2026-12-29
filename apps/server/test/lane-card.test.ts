import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { safeParse } from "valibot";
import { FULL_ACCESS_REVIEW_DESCRIPTION, type LaneDraft, type ServerMessage, ServerMessageSchema } from "../../../packages/contracts/src/index.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { gitHooksForTests } from "../src/worktrees.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

// The "Start a lane" card. The lead drafts it with `lane draft`; the browser starts or cancels it.
type View = Extract<ServerMessage, { type: "chat.view" }>;
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-lane-card-");
});
afterEach(async () => {
  delete gitHooksForTests.hooksPath;
  await world.tearDown();
});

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

const view = (chat: Chat): Promise<View> => world.wire((peer) => world.view(peer, chat));
const drafts = async (chat: Chat): Promise<LaneDraft[]> => (await view(chat)).laneDrafts ?? [];
const chats = () => world.wire(async (_peer, _launchId, rows) => rows.filter((row) => row.entity === "session").length);

test("lane draft puts a card in the lead's chat and opens nothing", async () => {
  const lead = await leadChat();
  const before = await chats();
  const drafted = await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--message", "Fix the bell");
  expect(drafted).toMatchObject({ code: EXIT.ok, err: "" });
  const [draft] = await drafts(lead);
  expect(draft).toEqual({ id: expect.any(String), role: "build", agent: "codex", worktree: "new", task: "Fix the bell", mode: "default" });
  expect(drafted.out).toContain(draft!.id.slice(0, 8));
  expect(await chats()).toBe(before);
});

test("a --task draft shows the message the lane will get, and --here is the lead's folder", async () => {
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "fix", "--here", "--task", "/tmp/bell.task.md");
  expect(await drafts(lead)).toEqual([{ id: expect.any(String), role: "fix", agent: "claude", worktree: "here",
    task: "Start the task in /tmp/bell.task.md.", mode: "default" }]);
});

test("a draft shows its --name, and its lane is titled by it; without one the task still names the lane", async () => {
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "fix", "--here", "--name", "Quiet bell", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  expect(draft).toMatchObject({ name: "Quiet bell", task: "Fix the bell" });
  const titles = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "session" ? [row.value.title] : []));
  // The card sends the name it shows.
  const start = (draftId: string | undefined, name?: string) => run("lane.start", { leadSessionId: lead.sessionId, ...(draftId && { draftId }), name,
    role: "fix", agent: "claude", worktree: "here", task: "Fix the bell, gently" });
  expect((await start(draft!.id, draft!.name)).status).toBe("applied");
  expect(await titles()).toContain("Quiet bell");
  expect((await start(undefined)).status).toBe("applied");
  expect(await titles()).toContain("Fix the bell, gently");
});

test("only the project's lead may draft, and a draft takes start's options", async () => {
  const lead = await leadChat();
  const other = await world.openChat("Other");
  await world.say(other, "hi");
  expect((await lanehouse(other, "lane", "draft", "--role", "build", "--message", "x")).code).toBe(EXIT.notLead);
  for (const args of [["--role", "build"], ["--message", "x"], ["--role", "build", "--message", "x", "--effort", "ultra"],
    ["--role", "build", "--message", "x", "--task", "/tmp/x"], ["--role", "build", "--message", "x", "--here", "--worktree", "new"]]) {
    expect((await lanehouse(lead, "lane", "draft", ...args)).code).toBe(EXIT.usage);
  }
  expect(await drafts(lead)).toEqual([]);
});

test("a lead keeps at most 8 drafts, and at most 16 KiB of them, so its chat still fits its view", async () => {
  const lead = await leadChat();
  const draft = (text: string) => lanehouse(lead, "lane", "draft", "--role", "build", "--message", text);
  expect((await draft("é".repeat(7000))).code).toBe(EXIT.ok);
  const long = await draft("é".repeat(2000));
  expect(long.code).toBe(EXIT.error);
  expect(long.err).toContain("16 KiB");
  for (let count = 1; count < 8; count++) expect((await draft(`task ${count}`)).code).toBe(EXIT.ok);
  const ninth = await draft("one more");
  expect(ninth.code).toBe(EXIT.error);
  expect(ninth.err).toContain("start or cancel one");
  const shown = await view(lead);
  expect(shown.laneDrafts).toHaveLength(8);
  expect(shown.entries.length).toBeGreaterThan(0);
});

async function gitRepo() {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
}

const run = (op: "lane.start" | "lane.draft_discard", args: Record<string, unknown>) => world.wire((peer, serverLaunchId) =>
  peer.command({ ...command(op, args as never), serverLaunchId }));
const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
const card = (lead: Chat, { id, ...fields }: LaneDraft) => ({ leadSessionId: lead.sessionId, draftId: id, ...fields, mode: undefined });

test.each([
  ["claude", "command"], ["codex", "command"],
  ["claude", "draft"], ["codex", "draft"],
  ["claude", "New lane"], ["codex", "New lane"],
] as const)("managed Full access starts a %s lane from %s", async (agent, entry) => {
  const settings = { permissions: { disableBypassPermissionsMode: "disable" } };
  world.fake.onQuery = (query) => {
    query.getSettings = async () => ({ effective: settings, sources: [{ source: "policySettings", settings }] });
  };
  const lead = await world.openChat("Lead");
  await world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.configure", { ...lead, generation, mode: "bypass" }), serverLaunchId }))
      .toMatchObject({ status: "applied" });
  }, true);
  const leadQuery = await world.say(lead, "Ready");
  expect(leadQuery.modeChanges).toEqual(["auto"]);
  await world.setLead(lead, null);
  const leadView = await view(lead);
  expect(leadView).toMatchObject({ settings: { mode: "bypass" }, accessReview: "policy" });

  const args = ["--role", "build", "--agent", agent, "--here", "--message", "Do the work"];
  const before = world.fake.queries.length;
  if (entry === "command") {
    expect(await lanehouse(lead, "lane", "start", ...args)).toMatchObject({ code: EXIT.ok });
  } else {
    if (entry === "draft") {
      expect(await lanehouse(lead, "lane", "draft", ...args)).toMatchObject({ code: EXIT.ok });
    }
    const [draft] = await drafts(lead);
    if (entry === "draft") expect(draft?.mode).toBe("bypass");
    const fields = { leadSessionId: lead.sessionId, role: "build", agent, worktree: "here", task: "Do the work" } as const;
    expect(await world.wire((peer, serverLaunchId) => peer.command({
      ...command("lane.start", draft ? { ...fields, draftId: draft.id } : { ...fields, mode: "bypass" }), serverLaunchId,
    }), true)).toMatchObject({ status: "applied" });
  }

  const [lane] = await lanes();
  expect(lane).toMatchObject({ parentAgentId: lead.agentId });
  await world.wire(async (_peer, _launchId, rows) => {
    expect(rows.find((row) => row.entity === "session" && row.value.id === lane!.sessionId))
      .toMatchObject({ value: { chatSettings: { mode: "bypass" } } });
  });
  if (agent === "claude") {
    const chat = { agentId: lane!.id, sessionId: lane!.sessionId };
    const query = await world.reply(chat, "Done", before);
    expect(query.modeChanges).toEqual(["auto"]);
    const shown = await view(chat);
    const notice = FULL_ACCESS_REVIEW_DESCRIPTION.policy;
    expect(shown).toMatchObject({ settings: { mode: "bypass" }, accessReview: leadView.accessReview });
    expect(leadView.entries).toContainEqual(expect.objectContaining({ role: "notice", text: notice }));
    expect(shown.entries).toContainEqual(expect.objectContaining({ role: "notice", text: notice }));
  } else {
    expect(await lanehouse(lead, "lane", "wait", lane!.id, "--timeout", "10")).toMatchObject({ code: EXIT.ok });
    const starts = () => fakeRecords(join(world.dir, "fake-codex-state.json"), "start");
    for (let i = 0; i < 300 && !starts().length; i++) await Bun.sleep(10);
    expect(starts()).toEqual([{ approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } }]);
  }
});

test("the launch client inherits Full access from a Full access lead, but an older draft cannot after narrowing", async () => {
  const lead = await world.openChat("Lead");
  const set = (mode: "bypass" | "default") => world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode }), serverLaunchId });
  }, true);
  expect(await set("bypass")).toMatchObject({ status: "applied" });
  const query = await world.say(lead, "Ready");
  world.fake.save(query.options.sessionId!, world.root, []);
  await world.setLead(lead, null);
  expect((await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--here", "--message", "On draft")).code).toBe(EXIT.ok);
  const [draft] = await drafts(lead);
  expect(draft?.mode).toBe("bypass");
  // The fake app server holds a "hang" turn open, so a lane report cannot wake the lead during the draft check.
  const { result } = await run("lane.start", { leadSessionId: lead.sessionId, role: "build", agent: "codex", worktree: "here", task: "Native hang" });
  expect(result?.sessionId).toBeDefined();
  await world.wire(async (_peer, _launchId, rows) => {
    expect(rows.find((row) => row.entity === "session" && row.value.id === result!.sessionId)).toMatchObject({
      value: { chatSettings: { mode: "bypass" } },
    });
  });
  expect(await set("default")).toMatchObject({ status: "applied" });
  expect(await run("lane.start", card(lead, draft!))).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(await drafts(lead)).toEqual([draft!]);
});

test("a start already preparing a worktree cannot inherit newly revoked Full access", async () => {
  await gitRepo();
  const lead = await world.openChat("Lead");
  const set = (mode: "bypass" | "default") => world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode }), serverLaunchId });
  }, true);
  expect(await set("bypass")).toMatchObject({ status: "applied" });
  await world.say(lead, "Ready");
  await world.setLead(lead, null);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  gitHooksForTests.around = async (args, when) => {
    if (when === "before" && args.includes("worktree") && args.includes("add")) {
      held.resolve();
      await release.promise;
    }
  };
  const starting = lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "Start");
  try {
    await held.promise;
    expect(await set("default")).toMatchObject({ status: "applied" });
  } finally {
    release.resolve();
    delete gitHooksForTests.around;
  }
  expect((await starting).code).toBe(EXIT.error);
  expect(await lanes()).toEqual([]);
});

test("Start lane starts a Codex lane from the lead's draft with the edited task, and the draft goes", async () => {
  await gitRepo();
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  expect(await run("lane.start", { ...card(lead, draft!), mode: "bypass" }))
    .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await run("lane.start", { ...card(lead, draft!), task: "Fix the bell, with a test" })).toMatchObject({ status: "applied" });
  const [lane] = await lanes();
  expect(lane).toMatchObject({ parentAgentId: lead.agentId, role: "build", title: "Fix the bell, with a test" });
  expect((await lanehouse(lead, "lane", "wait", lane!.id, "--timeout", "20")).code).toBe(EXIT.ok);
  const read = await lanehouse(lead, "lane", "read", lane!.id);
  expect(read.out).toContain("(build, codex)");
  expect(read.out).toMatch(/worktree: .*worktrees/u);
  expect(read.out).toContain("Reply to Fix the bell, with a test");
  expect(await drafts(lead)).toEqual([]);
});

test("a card opened by hand starts a Claude lane in the lead's folder, with no draft", async () => {
  const lead = await leadChat();
  const before = world.fake.queries.length;
  expect(await run("lane.start", { leadSessionId: lead.sessionId, role: "build", agent: "claude", worktree: "here", task: "Say hello" }))
    .toMatchObject({ status: "applied" });
  const query = await world.fake.liveQuery(before);
  query.init();
  expect(JSON.stringify((await query.nextPrompt())!.message)).toContain("Say hello");
  expect(await lanes()).toMatchObject([{ parentAgentId: lead.agentId, role: "build", title: "Say hello" }]);
});

test("an unedited --task draft keeps the lane's file; an edited one is the text", async () => {
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "fix", "--agent", "codex", "--here", "--task", "/tmp/bell.md");
  await lanehouse(lead, "lane", "draft", "--role", "fix", "--agent", "codex", "--here", "--task", "/tmp/other.md");
  const [same, edited] = await drafts(lead);
  await run("lane.start", card(lead, same!));
  await run("lane.start", { ...card(lead, edited!), task: "Only the bell" });
  const started = await lanes();
  expect(started.map(({ title }) => title).sort()).toEqual(["Only the bell", "bell"]);
  const file = started.find(({ title }) => title === "bell")!;
  expect((await lanehouse(lead, "lane", "read", file.id)).out).toContain("task: /tmp/bell.md");
});

test("a failed start keeps the draft and says why, and the same card starts once that is fixed", async () => {
  await gitRepo();
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  world.codexReason = "Codex not found";
  expect(await run("lane.start", card(lead, draft!))).toMatchObject({ status: "rejected", code: "UNAVAILABLE", detail: "Codex not found" });
  expect(await run("lane.start", { ...card(lead, draft!), agent: "claude", worktree: "/nowhere/at/all" }))
    .toMatchObject({ status: "rejected", detail: "that worktree is not available" });
  expect(await run("lane.start", { ...card(lead, draft!), task: "  " })).toMatchObject({ status: "rejected", detail: "the task is empty" });
  expect(await drafts(lead)).toEqual([draft!]);
  expect(await lanes()).toEqual([]);
  world.codexReason = undefined;
  expect(await run("lane.start", card(lead, draft!))).toMatchObject({ status: "applied" });
  expect(await lanes()).toHaveLength(1);
});

test("two browsers starting one draft make one lane", async () => {
  await gitRepo();
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  const both = await Promise.all([run("lane.start", card(lead, draft!)), run("lane.start", card(lead, draft!))]);
  expect(both.map(({ status }) => status).sort()).toEqual(["applied", "rejected"]);
  expect(await lanes()).toHaveLength(1);
});

test("Cancel removes the draft; only the lead's chat takes card commands", async () => {
  const lead = await leadChat();
  const other = await world.openChat("Other");
  await lanehouse(lead, "lane", "draft", "--role", "build", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  expect(await run("lane.draft_discard", { leadSessionId: other.sessionId, draftId: draft!.id })).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await run("lane.start", card(other, draft!))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await run("lane.draft_discard", { leadSessionId: lead.sessionId, draftId: draft!.id })).toMatchObject({ status: "applied" });
  expect(await drafts(lead)).toEqual([]);
  expect(await run("lane.start", card(lead, draft!))).toMatchObject({ status: "rejected", code: "NOT_FOUND" });
  expect(await lanes()).toEqual([]);
});

test("Cancel is refused while the draft's lane is starting, and the draft stays", async () => {
  await gitRepo();
  // Holds the start in its git worktree step until the test lets it go on.
  const [held, release] = [join(world.dir, "held"), join(world.dir, "release")];
  await Bun.write(join(world.root, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch '${held}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\n`);
  await Bun.$`chmod +x ${join(world.root, ".git/hooks/post-checkout")}`;
  // Lanehouse's own git runs no hook: the test points it back at this repository's hooks folder.
  gitHooksForTests.hooksPath = join(world.root, ".git/hooks");
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "build", "--agent", "codex", "--message", "Fix the bell");
  const [draft] = await drafts(lead);
  const starting = run("lane.start", card(lead, draft!));
  try {
    for (let tries = 0; tries < 60 && !await Bun.file(held).exists(); tries++) await Bun.sleep(50);
    expect(await run("lane.draft_discard", { leadSessionId: lead.sessionId, draftId: draft!.id })).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    expect(await drafts(lead)).toEqual([draft!]);
  } finally {
    await Bun.write(release, "");
  }
  expect(await starting).toMatchObject({ status: "applied" });
  expect(await drafts(lead)).toEqual([]);
});

test("drafts wait while questions fill the view, so the room still gets one, and show again after", async () => {
  const lead = await leadChat();
  await lanehouse(lead, "lane", "draft", "--role", "build", "--message", "x".repeat(15_500));
  const before = world.fake.queries.length;
  const ready = await view(lead);
  expect(ready.laneDrafts).toHaveLength(1);
  const target = { sessionId: lead.sessionId, agentId: lead.agentId };
  await world.wire((peer, serverLaunchId) => peer.command({ ...command("chat.send", { ...target,
    generation: ready.generation, text: "ask", effort: "default" }), serverLaunchId }));
  const query = world.queries.get(lead.agentId) ?? await world.fake.liveQuery(before);
  query.echo((await query.nextPrompt())!);
  // Two requests of about 19 KiB: near the 40 KiB that pending requests may take.
  const asks = ["a", "b"].map((id) => query.ask([1, 2, 3, 4].map((n) => ({ question: `${id}${n} ${"q".repeat(500)}?`, header: `${n}`, multiSelect: false,
    options: ["One", "Two", "Three", "Four"].map((label) => ({ label, description: "d".repeat(1000) })) }))));
  await world.wire(async (peer) => {
    peer.send({ type: "chat.watch", ...target, watchId: crypto.randomUUID() });
    const asked = await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.requests?.length === 2);
    expect(asked.laneDrafts).toBeUndefined();
  });
  query.result();
  await Promise.allSettled(asks);
  expect(await drafts(lead)).toHaveLength(1);
});

const models = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "", supportedEffortLevels: ["low", "high"] as ("low" | "high")[] },
  { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportedEffortLevels: ["low", "medium"] as ("low" | "medium")[] },
];
const start = (args: Record<string, unknown>) => world.wire((peer, serverLaunchId) =>
  peer.command({ ...command("lane.start", { role: "build", agent: "claude", worktree: "here", task: "Say hello", ...args } as never), serverLaunchId }));
const settings = (title: string) => world.wire(async (_peer, _launchId, rows) =>
  rows.flatMap((row) => row.entity === "session" && row.value.title === title ? [row.value.chatSettings] : []));

test("a draft carries --model and --effort, checked as lane start checks them, and Start lane uses the card's", async () => {
  const listed = (query: object) => { Object.assign(query, { supportedModels: async () => models }); };
  world.fake.onProbe = listed;
  world.fake.onQuery = listed;
  const lead = await leadChat();
  await world.wire(async (peer) => {
    peer.send({ type: "chat.watch", ...lead, watchId: crypto.randomUUID() });
    await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && !!frame.availableModels?.length);
  });
  const refused = await lanehouse(lead, "lane", "draft", "--role", "build", "--message", "x", "--model", "unlisted");
  expect(refused.code).toBe(EXIT.usage);
  expect(refused.err).toStartWith("--model unlisted is not in Claude's model list");
  expect(await drafts(lead)).toEqual([]);

  expect((await lanehouse(lead, "lane", "draft", "--role", "build", "--here", "--message", "x", "--model", "claude-sonnet-5-5", "--effort", "medium")).err).toBe("");
  const [draft] = await drafts(lead);
  expect(draft).toMatchObject({ model: "claude-sonnet-5-5", effort: "medium" });
  // The card's words, not the command's flags.
  expect(await start({ leadSessionId: lead.sessionId, draftId: draft!.id, model: "claude-sonnet-5-5", effort: "max" })).toMatchObject({
    status: "rejected", detail: "Sonnet 5.5 does not take effort max (it takes low, medium)" });
  // The user's edit wins over the draft.
  expect(await start({ leadSessionId: lead.sessionId, draftId: draft!.id, model: "claude-sonnet-5-5", effort: "low" })).toMatchObject({ status: "applied" });
  expect(await settings("Say hello")).toEqual([{ model: "claude-sonnet-5-5", effort: "low", mode: "default" }]);
  expect(await start({ leadSessionId: lead.sessionId, task: "Both default" })).toMatchObject({ status: "applied" });
  expect(await settings("Both default")).toEqual([undefined]);
});

test("Codex's models reach the browser before any Codex chat has started, so the card lists them", async () => {
  await world.wire(async (peer) => {
    const frame = await peer.find((found): found is Extract<ServerMessage, { type: "chat.profiles" }> => !(found instanceof Uint8Array) &&
      found.type === "chat.profiles" && found.chatProfiles.some(({ id, models }) => id === "codex-chat" && models));
    expect(frame.chatProfiles.find(({ id }) => id === "codex-chat")!.models!.map(({ id }) => id)).toEqual(["default", "gpt-a"]);
  });
});

test("the card names the lane: a typed name is its title, and the user's edit wins over the draft's", async () => {
  const lead = await leadChat();
  expect(await start({ leadSessionId: lead.sessionId, name: "Bell count", task: "Count the bells in the tower and write them down" }))
    .toMatchObject({ status: "applied" });
  expect((await lanehouse(lead, "lane", "draft", "--role", "build", "--here", "--name", "Old name", "--message", "x")).err).toBe("");
  const [draft] = await drafts(lead);
  expect(draft!.name).toBe("Old name");
  expect(await start({ leadSessionId: lead.sessionId, draftId: draft!.id, name: "New name", task: "x" })).toMatchObject({ status: "applied" });
  // A pasted tab goes, for Codex as for Claude.
  expect(await start({ leadSessionId: lead.sessionId, agent: "codex", name: "Tab\tbell", task: "x" })).toMatchObject({ status: "applied" });
  const titles = await world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "session" ? [row.value.title] : []));
  expect(titles).toContain("Bell count");
  expect(titles).toContain("Tabbell");
  expect(titles).toContain("New name");
  expect(titles).not.toContain("Old name");
});

test("a Codex model row the browser would refuse never reaches it: an empty name shows the id, a bad row is left out", async () => {
  await Bun.write(join(world.dir, "codex-models.json"), JSON.stringify([
    { id: "gpt-a", displayName: "", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
    { id: "gpt-long", displayName: "x".repeat(200) }, { id: "", displayName: "No id" }, { id: "gpt-b", displayName: "GPT B" },
  ]));
  await world.wire(async (peer) => {
    const frame = await peer.find((found): found is Extract<ServerMessage, { type: "chat.profiles" }> => !(found instanceof Uint8Array) &&
      found.type === "chat.profiles" && found.chatProfiles.some(({ id, models }) => id === "codex-chat" && models));
    expect(frame.chatProfiles.find(({ id }) => id === "codex-chat")!.models!.map(({ id, label }) => [id, label])).toEqual(
      [["default", "Default"], ["gpt-a", "gpt-a"], ["gpt-b", "GPT B"]]);
    expect(safeParse(ServerMessageSchema, frame).success).toBe(true);
  });
});

test("an effort with no model is checked against Codex's default model once its list is known", async () => {
  const lead = await leadChat();
  const first = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(first.out)![1]!, "--timeout", "20");
  const why = "Default does not take --effort medium (it takes low, ultra, max)";
  for (const verb of ["start", "draft"]) {
    const refused = await lanehouse(lead, "lane", verb, "--role", "build", "--here", "--agent", "codex", "--effort", "medium", "--message", "x");
    expect([verb, refused.code, refused.err]).toEqual([verb, EXIT.usage, why]);
  }
  expect(await start({ leadSessionId: lead.sessionId, agent: "codex", effort: "medium" })).toMatchObject({
    status: "rejected", detail: "Default does not take effort medium (it takes low, ultra, max)" });
  expect(await start({ leadSessionId: lead.sessionId, agent: "codex", effort: "low", task: "Low" })).toMatchObject({ status: "applied" });
  // The lead's chat mode comes along; the model stays Codex's own default.
  const [saved] = await settings("Low");
  expect([saved?.effort, saved?.model]).toEqual(["low", undefined]);
});

test("when Codex's list marks no default, an effort with no model is left to Codex; a named model is still checked", async () => {
  await Bun.write(join(world.dir, "codex-models.json"), JSON.stringify([
    { id: "gpt-a", displayName: "GPT A", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }]));
  const lead = await leadChat();
  const first = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(first.out)![1]!, "--timeout", "20");
  const named = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--model", "gpt-a", "--effort", "high", "--message", "x");
  expect(named.err).toBe("GPT A does not take --effort high (it takes low)");
  expect(await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--effort", "high", "--message", "High"))
    .toMatchObject({ code: EXIT.ok, err: "" });
  expect((await settings("High"))[0]?.effort).toBe("high");
});

// A lead's --model default is Claude Code's own model; the draft keeps it so the card does not show Opus.
test("a draft keeps --model default and --effort default", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  const drafted = await lanehouse(lead, "lane", "draft", "--role", "build", "--message", "Own model", "--model", "default", "--effort", "default");
  expect(drafted.code).toBe(EXIT.ok);
  const [draft] = await drafts(lead);
  expect(draft).toMatchObject({ agent: "claude", model: "default", effort: "default" });
});

test("Start lane's receipt names the new lane's chat, also when it is asked about later; a refused start names none", async () => {
  await gitRepo();
  const lead = await leadChat();
  for (const agent of ["claude", "codex"] as const) {
    const [receipt, asked] = await world.wire(async (peer, serverLaunchId) => {
      const start = { ...command("lane.start", { leadSessionId: lead.sessionId, role: "build", agent, worktree: "new", task: `Hello ${agent}` }), serverLaunchId };
      const receipt = await peer.command(start);
      return [receipt, await peer.command({ type: "command.status", requestId: crypto.randomUUID(), commandId: start.commandId } as never)];
    });
    const lane = (await lanes()).find(({ title }) => title === `Hello ${agent}`)!;
    expect(receipt).toMatchObject({ status: "applied", result: { sessionId: lane.sessionId } });
    expect(asked).toMatchObject({ status: "applied", result: { sessionId: lane.sessionId } });
  }
  const refused = await run("lane.start", { leadSessionId: lead.sessionId, role: "build", agent: "claude", worktree: "/nowhere", task: "x" });
  expect(refused.status).toBe("rejected");
  expect(refused.result).toBeUndefined();
});
