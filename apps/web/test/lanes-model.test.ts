import { expect, test } from "bun:test";
import { SETUP_ROLE, type Entity, type Lane } from "@lanehouse/contracts";
import { countChats, chatStatus, lanePhrase, laneFromText, laneNeedsYou, laneStage, projectChats } from "../src/chats/model.ts";

// A fixed roster: one project with a lead, one plain chat and a lane in each state the server sends.
const stamp = "2026-12-12T12:00:00.000Z";
const projectId = crypto.randomUUID();
const worktreeId = crypto.randomUUID();
const leadId = crypto.randomUUID();
const plainId = crypto.randomUUID();

function session(id: string, title: string, closedAt?: string): Entity {
  return { entity: "session", value: { id, title, projectId, worktreeId, createdAt: stamp, updatedAt: stamp, ...(closedAt && { closedAt }) } };
}

function lane(state: Lane["state"], extra: Partial<Lane> = {}, minute = 0): { session: Entity; lane: Entity } {
  const sessionId = crypto.randomUUID();
  const startedAt = `2026-12-12T12:${String(minute).padStart(2, "0")}:00.000Z`;
  return {
    session: session(sessionId, `Lane · build · ${state}`, state === "closed" ? stamp : undefined),
    lane: { entity: "lane", value: { id: crypto.randomUUID(), sessionId, projectId, worktreeId, title: `Lane · build · ${state}`,
      role: "build", provider: "claude", state, startedAt, ...extra } },
  };
}

const reported = (kind: "DONE" | "CHECKPOINT" | "BLOCKED", word: string) =>
  ({ report: { kind, word, line: `STATUS: ${word} need a decision on the test plan` } });

const lanes = {
  needsContext: lane("reported", reported("CHECKPOINT", "NEEDS_CONTEXT"), 1),
  blocked: lane("reported", reported("BLOCKED", "BLOCKED"), 2),
  done: lane("reported", reported("DONE", "DONE_WITH_CONCERNS"), 3),
  working: lane("working", {}, 4),
  starting: lane("starting", {}, 5),
  waiting: lane("waiting_on_you", {}, 6),
  silent: lane("ended_without_status", {}, 7),
  stopped: lane("stopped", {}, 8),
  closed: lane("closed", {}, 9),
};

const rows: Entity[] = [
  { entity: "project", value: { id: projectId, root: "/tmp/garden", lead: { sessionId: leadId, name: "Lead" } } },
  { entity: "worktree", value: { id: worktreeId, projectId, root: "/tmp/garden", branch: "main" } },
  session(leadId, "Lead"),
  session(plainId, "Plain chat"),
  ...Object.values(lanes).flatMap(({ session, lane }) => [session, lane]),
];

const model = projectChats(rows);
const chatOf = (entry: { session: Entity }) => model.chats.get(entry.session.value.id);

test("an open lane's chat carries its lane; a plain chat and the lead do not", () => {
  expect(chatOf(lanes.needsContext)?.lane?.state).toBe("reported");
  expect(model.chats.get(plainId)?.lane).toBeUndefined();
  expect(model.chats.get(leadId)?.lane).toBeUndefined();
});

test("the project lists its open lanes oldest first, never a closed one", () => {
  const project = model.projects.get(projectId)!;
  expect(project.lanes.map((chat) => chat.lane!.state)).toEqual(
    ["reported", "reported", "reported", "working", "starting", "waiting_on_you", "ended_without_status", "stopped"]);
  expect(project.lanes.map((chat) => chat.id)).not.toContain(lanes.closed.session.value.id);
});

test("the stage slot is the word the lane wrote, or the state in words", () => {
  const stage = (entry: { lane: Entity }) => laneStage(entry.lane.value as Lane);
  expect(stage(lanes.needsContext)).toBe("NEEDS_CONTEXT");
  expect(stage(lanes.done)).toBe("DONE_WITH_CONCERNS");
  expect(stage(lanes.working)).toBe("working");
  expect(stage(lanes.starting)).toBe("starting");
  expect(stage(lanes.waiting)).toBe("waiting on you");
  expect(stage(lanes.silent)).toBe("no status");
  expect(stage(lanes.stopped)).toBe("stopped");
});

test("a lane needs you when it waits, reported anything but DONE, ended without status or stopped", () => {
  const needs = (entry: { lane: Entity }) => laneNeedsYou(entry.lane.value as Lane);
  expect([lanes.needsContext, lanes.blocked, lanes.waiting, lanes.silent, lanes.stopped].map(needs)).toEqual([true, true, true, true, true]);
  expect([lanes.done, lanes.working, lanes.starting, lanes.closed].map(needs)).toEqual([false, false, false, false]);
});

test("a lane chat's Inbox group comes from its lane; a plain chat's is unchanged", () => {
  const group = (entry: { session: Entity }) => chatStatus(chatOf(entry)!).group;
  expect(group(lanes.needsContext)).toBe("needs");
  expect(group(lanes.blocked)).toBe("needs");
  expect(group(lanes.silent)).toBe("needs");
  expect(group(lanes.stopped)).toBe("needs");
  expect(group(lanes.waiting)).toBe("needs");
  expect(group(lanes.done)).toBe("idle");
  expect(group(lanes.working)).toBe("working");
  expect(group(lanes.starting)).toBe("working");
  expect(chatStatus(model.chats.get(plainId)!).group).toBe("idle");
  // The counts follow the same groups: five lanes need you, two work, the DONE lane and the two plain chats idle.
  expect(countChats(model.projects.get(projectId)!.chats.filter((chat) => !chat.closedAt))).toEqual({ needs: 5, working: 2, idle: 3 });
});

// A closed lane has no session in the roster, only its own row; the model keeps it, with its worktree.
test("the project keeps its closed lanes newest first, with their worktree and whether an open chat uses it", () => {
  const ownWorktree = crypto.randomUUID();
  const sharedWorktree = crypto.randomUUID();
  const closedAt = (minute: number) => `2026-12-12T13:${String(minute).padStart(2, "0")}:00.000Z`;
  const closed = (id: string, worktree: string, minute: number): Entity => ({ entity: "lane", value: { id, sessionId: crypto.randomUUID(),
    projectId, worktreeId: worktree, title: `Lane · ${id.slice(0, 4)}`, role: "build", provider: "claude", state: "closed",
    startedAt: stamp, closedAt: closedAt(minute) } });
  const older = crypto.randomUUID();
  const newer = crypto.randomUUID();
  const withClosed = projectChats([
    ...rows,
    { entity: "worktree", value: { id: ownWorktree, projectId, root: "/tmp/garden-a", branch: "lanehouse/a-1a2b3c",
      checkout: "/tmp/garden-a", origin: "lanehouse", state: "ready" } },
    { entity: "worktree", value: { id: sharedWorktree, projectId, root: "/tmp/garden-b", branch: "lanehouse/b-4d5e6f",
      checkout: "/tmp/garden-b", origin: "lanehouse", state: "ready" } },
    { entity: "session", value: { id: crypto.randomUUID(), title: "Still here", projectId, worktreeId: sharedWorktree, createdAt: stamp, updatedAt: stamp } },
    closed(older, ownWorktree, 1),
    closed(newer, sharedWorktree, 2),
  ] as Entity[]);
  const project = withClosed.projects.get(projectId)!;
  expect(project.closedLanes.map(({ lane, worktree, inUse }) => [lane.id, worktree?.branch, inUse])).toEqual([
    [newer, "lanehouse/b-4d5e6f", true],
    [older, "lanehouse/a-1a2b3c", false],
    [lanes.closed.lane.value.id, "main", true],
  ]);
  // The open-lane list, the tree and the Inbox never see them.
  expect(project.lanes.some(({ lane }) => lane!.state === "closed")).toBe(false);
});

// "in use" is folder containment, as the server checks it, not a worktree row compare.
test("a closed lane's folder is in use when an open chat is rooted in it through another row, not by a sibling", () => {
  const laneTree = crypto.randomUUID();
  const inside = crypto.randomUUID();
  const sibling = crypto.randomUUID();
  const checkout = "/tmp/lanehouse/worktrees/garden/fix-a-1a2b3c";
  const closed = (id: string): Entity => ({ entity: "lane", value: { id, sessionId: crypto.randomUUID(), projectId,
    worktreeId: laneTree, title: "fix a", role: "build", provider: "claude", state: "closed", startedAt: stamp, closedAt: stamp } });
  const chatOn = (worktree: string): Entity => ({ entity: "session", value: { id: crypto.randomUUID(), title: "Local",
    projectId, worktreeId: worktree, createdAt: stamp, updatedAt: stamp } });
  const base: Entity[] = [
    { entity: "project", value: { id: projectId, root: "/tmp/garden" } },
    { entity: "worktree", value: { id: laneTree, projectId, root: checkout, checkout, branch: "lanehouse/fix-a-1a2b3c", origin: "lanehouse", state: "ready" } },
    { entity: "worktree", value: { id: inside, projectId, root: `${checkout}/pkg` } },
    { entity: "worktree", value: { id: sibling, projectId, root: `${checkout}-other` } },
    closed(crypto.randomUUID()),
  ] as Entity[];
  const inUse = (extra: Entity[]) => projectChats([...base, ...extra]).projects.get(projectId)!.closedLanes[0]!.inUse;
  expect(inUse([])).toBe(false);
  expect(inUse([chatOn(inside)])).toBe(true);
  expect(inUse([chatOn(sibling)])).toBe(false);
  // A setup session is no chat in the list, but it is an open session in the folder.
  const setup = chatOn(inside);
  const setupAgent = { entity: "agent", value: { id: crypto.randomUUID(), sessionId: setup.value.id, role: SETUP_ROLE,
    profile: "conversation", mode: "protocol", status: { value: "ready", source: "lifecycle", observedAt: stamp } } } as unknown as Entity;
  // A chat in a sibling folder keeps the project listed: a project with only a setup session is not shown at all.
  expect(inUse([setup, setupAgent, chatOn(sibling)])).toBe(true);
});

// Open lanes sort by instant. As text "12:00:01.500Z" sorts before "12:00:01Z", but it is later.
test("open lanes sort by when they started, not by the text of the time", () => {
  const open = (id: string, startedAt: string): Entity[] => {
    const sessionId = crypto.randomUUID();
    return [session(sessionId, id), { entity: "lane", value: { id, sessionId, projectId, worktreeId, title: id, role: "build",
      provider: "claude", state: "working", startedAt } } as Entity];
  };
  const sorted = projectChats([rows[0]!, rows[1]!, ...open("later", "2026-12-12T12:00:01.500Z"), ...open("first", "2026-12-12T12:00:01Z")]);
  expect(sorted.projects.get(projectId)!.lanes.map((chat) => chat.lane!.id)).toEqual(["first", "later"]);
});

// Lanes other lanes started.
test("a lane's children follow it, oldest first; a closed lane's child stays at the top level and says so", () => {
  const leadAgent = crypto.randomUUID();
  const first = lane("working", { parentAgentId: leadAgent }, 1);
  const second = lane("working", { parentAgentId: leadAgent }, 2);
  const id = (entry: { lane: Entity }) => entry.lane.value.id;
  const orphan = lane("reported", { ...reported("DONE", "DONE"), parentAgentId: crypto.randomUUID() }, 3);
  const late = lane("working", { parentAgentId: id(first) }, 5);
  const early = lane("waiting_on_you", { parentAgentId: id(first) }, 4);
  const agent = { entity: "agent", value: { id: leadAgent, sessionId: leadId } } as unknown as Entity;
  const titled = (entry: { lane: Entity }) => (entry.lane.value as Lane).title;
  const build = (extra: Entity[]) => projectChats([...rows.slice(0, 3), ...extra,
    ...[first, second, orphan, late, early].flatMap(({ session, lane }) => [session, lane])]).projects.get(projectId)!;

  const { lanes: open } = build([agent]);
  expect(open.map((chat) => chat.lane!.id)).toEqual([id(first), id(early), id(late), id(second), id(orphan)]);
  expect(open.map((chat) => laneFromText(chat))).toEqual([undefined, `from ${titled(first)}`, `from ${titled(first)}`,
    undefined, `from ${(orphan.lane.value as Lane).parentAgentId!.slice(0, 8)} (closed)`]);
  expect(open.map((chat) => chat.lanesStarted)).toEqual([2, undefined, undefined, undefined, undefined]);
  // A closed parent the server still sends keeps its name.
  const parent = { entity: "lane", value: { ...orphan.lane.value, id: (orphan.lane.value as Lane).parentAgentId!, sessionId: crypto.randomUUID(),
    title: "Door test", state: "closed", parentAgentId: undefined } } as unknown as Entity;
  expect(laneFromText(build([agent, parent]).lanes.at(-1)!)).toBe("from Door test (closed)");
});

test("a lane with no parent on the wire, as in a project whose lead closed, shows no origin", () => {
  expect(model.projects.get(projectId)!.lanes.every((chat) => !chat.laneFrom && !chat.lanesStarted)).toBe(true);
});

test("a lead hold quiets a question or report until the lead passes or a permission takes priority", () => {
  const held = [lanes.waiting, lanes.blocked].map(({ lane: row }) => ({
    agentId: row.value.id, requestId: crypto.randomUUID(), held: true as const,
  }));
  const question: Entity = { entity: "request", value: { id: held[0]!.requestId, agentId: held[0]!.agentId,
    generation: crypto.randomUUID(), revision: 0, kind: "question", surface: "typed" } };
  const marked = projectChats([...rows, question], { leadAsks: held });
  for (const entry of [lanes.waiting, lanes.blocked]) {
    const chat = marked.chats.get(entry.session.value.id)!;
    expect(lanePhrase(chat)).toBe("Asked the lead");
    expect(chatStatus(chat).group).toBe("idle");
  }
  const permission: Entity = { entity: "request", value: {
    id: crypto.randomUUID(), agentId: lanes.waiting.lane.value.id, generation: crypto.randomUUID(),
    revision: 0, kind: "approval", surface: "typed",
  } };
  const withApproval = projectChats([...rows, question, permission], { leadAsks: held });
  expect(chatStatus(withApproval.chats.get(lanes.waiting.session.value.id)!).group).toBe("needs");
  expect(chatStatus(chatOf(lanes.blocked)!).group).toBe("needs");
});

test("a hold on one question cannot hide a second question from the user", () => {
  const agentId = lanes.waiting.lane.value.id;
  const pending = (id: string): Entity => ({ entity: "request", value: {
    id, agentId, generation: crypto.randomUUID(), revision: 0, kind: "question", surface: "typed",
  } });
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  const leadAsks = [{ agentId, requestId: second, held: true as const }];
  const chat = projectChats([...rows, pending(first), pending(second)], { leadAsks }).chats.get(lanes.waiting.session.value.id)!;
  expect(chatStatus(chat).group).toBe("needs");
});
