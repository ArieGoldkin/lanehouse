import { canRemoveWorktree, cleanChatTitle, CONVERSATION_PLACEHOLDER_TITLE, SETUP_ROLE, statusDescription,
  type Agent, type ChatActivityFrame, type ChatTasks, type ChatProfile, type Entity, type Lane, type Project, type Session, type Status, type Terminal, type Worktree } from "@lanehouse/contracts";
import type { ChatMarks } from "../runtime.ts";
import { lanesRoute, projectRoute } from "../routes.ts";

// Remove worktree… is offered only for folders Lanehouse created that are there, or were found gone.
export { canRemoveWorktree };

export const requestReference = (request: { url: string; number: number }) =>
  (request.url.includes("/-/merge_requests/") ? "!" : "#") + request.number;

export const statusLabels: Record<Status["value"], string> = {
  working: "Working", waiting_approval: "Waiting for approval", waiting_question: "Waiting for answer",
  waiting: "Waiting", ready: "Ready", exited: "Exited", unknown: "Unknown",
};

type LeadAsk = NonNullable<ChatActivityFrame["leadAsks"]>[number];
type LaneDisplay = Lane & { askedLead?: true; codexChat?: true; cutOff?: true; reportAt?: { id?: string; time: string } };
export type Chat = Session & {
  projectLabel: string;
  branch?: string;
  // True when the chat runs in a worktree Lanehouse created for it.
  worktree?: boolean;
  // That worktree's row, for Peek (folder, base, state) and Remove worktree….
  worktreeRow?: Worktree;
  agents: Agent[];
  terminals: Terminal[];
  status: Status["value"];
  stopped: boolean;
  // The chat's open lane, as the server computed it (the web never derives a lane's state).
  // A lane on a Codex chat (agent profile codex-chat) is marked, so its kind shows as Codex.
  lane?: LaneDisplay;
  leadPasses?: LeadAsk[];
  // The lane that started this one, for a lane another lane started. `closed`: that lane is not open any more.
  // `title`: absent when the server no longer sends that lane.
  laneFrom?: { id: string; title?: string; closed: boolean };
  // How many open lanes this lane started.
  lanesStarted?: number;
  stoppedLanes?: { lanes: Pick<Lane, "sessionId" | "title">[]; more: string };
  // The last commit Lanehouse made for this lane, short, while the server that made it runs.
  commit?: string;
  dirtyAtDone?: true;
  // Messages wait in its paused queue.
  queuePaused?: true;
  restart?: "cut" | "reports";
  programInput?: true;
  tasks?: ChatTasks;
};
// A closed lane the server still sends (its worktree can be removed). It has no session in the roster, so it
// is kept apart from the chats: its row, its worktree, and whether an open chat still uses that folder.
export type ClosedLane = { lane: Lane; worktree?: Worktree; inUse: boolean };
// `lanes`: the project's open lane chats, oldest first, each followed by the lanes it started. `closedLanes`: its closed lanes, newest first.
// `worktrees`: its folders that are there, newest first.
export type ChatProject = Project & { label: string; chats: Chat[]; leadChat?: Chat; lanes: Chat[]; closedLanes: ClosedLane[]; worktrees: Worktree[] };

export type ChatGroup = "needs" | "working" | "idle";
export type ChatCounts = Record<ChatGroup, number>;
export type ListedProject = ChatProject & { counts: ChatCounts };

export function terminalStatus(terminal: Terminal, agent?: Agent): Status["value"] {
  switch (terminal.lifecycle) {
    case "running": return agent?.status.value ?? "ready";
    case "starting": case "stopping": return "working";
    case "exited": return "exited";
    case "unknown": return "unknown";
  }
}

export function stoppedConversation(agent?: Agent) {
  return agent?.mode === "protocol" && agent.status.value === "unknown" && agent.status.reason === "failed";
}

export function projectChats(rows: readonly Entity[], { commits = [], paused = [], dirty = [], leadAsks = [], tasks = [], restartCuts = [], restartReports = [] }: ChatMarks = {}) {
  const tasksOf = new Map(tasks.map((task) => [task.agentId, task]));
  const commitOf = new Map(commits.map(({ agentId, commit }) => [agentId, commit]));
  const projects = new Map<string, ChatProject>();
  const worktrees = new Map<string, Worktree>();
  const sessions: Session[] = [];
  const agents = new Map<string, Agent[]>();
  const terminals = new Map<string, Terminal[]>();
  const programsWaiting = new Set<string>();
  const approvalWaiting = new Set<string>();
  const questionsWaiting = new Map<string, string[]>();
  const lanes = new Map<string, Lane>();
  const closedLanes: Lane[] = [];
  for (const row of rows) {
    switch (row.entity) {
      case "project": projects.set(row.value.id, { ...row.value, label: row.value.root.split("/").filter(Boolean).at(-1) ?? "/", chats: [], lanes: [], closedLanes: [], worktrees: [] }); break;
      case "worktree": worktrees.set(row.value.id, row.value); break;
      case "session": sessions.push(row.value); break;
      case "agent": collect(agents, row.value); break;
      case "terminal": collect(terminals, row.value); break;
      case "request": if (row.value.kind === "approval") {
        approvalWaiting.add(row.value.agentId);
        if (row.value.programInput) programsWaiting.add(row.value.agentId);
      } else {
        const { agentId, id } = row.value;
        const waiting = questionsWaiting.get(agentId) ?? [];
        waiting.push(id);
        questionsWaiting.set(agentId, waiting);
      } break;
      case "lane": if (row.value.state === "closed") closedLanes.push(row.value); else lanes.set(row.value.sessionId, row.value); break;
    }
  }
  for (const worktree of [...worktrees.values()].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "") || a.id.localeCompare(b.id))) {
    if (!worktree.state || worktree.state === "ready") projects.get(worktree.projectId)?.worktrees.push(worktree);
  }
  const chats = new Map<string, Chat>();
  const terminalChats = new Map<string, Chat>();
  const setupProjects = new Set<string>();
  for (const session of sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))) {
    const project = projects.get(session.projectId);
    if (!project) continue;
    const chatAgents = agents.get(session.id) ?? [];
    if (chatAgents.some(({ role }) => role === SETUP_ROLE)) {
      setupProjects.add(project.id);
      continue;
    }
    const chatTerminals = (terminals.get(session.id) ?? []).sort((a, b) => b.spawnOrdinal - a.spawnOrdinal);
    const protocol = chatAgents.find(({ mode }) => mode === "protocol");
    const isLead = session.id === project.lead?.sessionId;
    const owner = isLead ? protocol : chatAgents.find(({ role }) => role === "lead") ?? protocol;
    const shell = preferredTerminal(chatTerminals.filter(({ agentId }) => !agentId));
    const status = owner?.status.value ?? (shell ? terminalStatus(shell) : "unknown");
    const lane = lanes.get(session.id);
    const liveTasks = protocol && tasksOf.get(protocol.id);
    const asks = lane ? leadAsks.filter(({ agentId }) => agentId === lane.id) : [];
    const leadPasses = asks.filter(({ pass }) => pass);
    const questions = lane && questionsWaiting.get(lane.id);
    const held = asks.filter(({ held }) => held).map(({ requestId }) => requestId);
    const askedLead = lane && !approvalWaiting.has(lane.id) && (lane.state === "reported" ? held.length > 0
      : !!questions?.length && questions.every((id) => held.includes(id)));
    const chat: Chat = {
      ...session, projectLabel: project.label, branch: worktrees.get(session.worktreeId)?.branch,
      ...(worktrees.get(session.worktreeId)?.origin === "lanehouse" && { worktree: true, worktreeRow: worktrees.get(session.worktreeId) }),
      title: protocol ? cleanChatTitle(session.title) || CONVERSATION_PLACEHOLDER_TITLE : session.title,
      agents: chatAgents, terminals: chatTerminals,
      status,
      ...(liveTasks && { tasks: liveTasks }),
      ...(protocol && programsWaiting.has(protocol.id) && { programInput: true as const }),
      stopped: stoppedConversation(protocol),
      restart: protocol && (restartCuts.includes(protocol.id) ? "cut" : restartReports.includes(protocol.id) ? "reports" : undefined),
      ...(protocol && commitOf.has(protocol.id) && { commit: commitOf.get(protocol.id) }),
      ...(protocol && dirty.includes(protocol.id) && { dirtyAtDone: true as const }),
      ...(protocol && paused.includes(protocol.id) && { queuePaused: true as const }),
      ...(leadPasses.length > 0 && { leadPasses }),
      ...(lane && { lane: { ...lane, ...(protocol?.profile === "codex-chat" && { codexChat: true as const }),
        reportAt: { id: session.latestReply?.turnId, time: session.updatedAt },
        ...(askedLead && { askedLead: true as const }), ...(restartCuts.includes(lane.id) && { cutOff: true as const }) } }),
    };
    if (isLead) project.leadChat = chat;
    if (chat.lane) project.lanes.push(chat);
    project.chats.push(chat);
    chats.set(session.id, chat);
    for (const terminal of chatTerminals) terminalChats.set(terminal.id, chat);
  }
  const openAgents = new Set(sessions.filter(({ closedAt }) => !closedAt).flatMap(({ id }) => agents.get(id) ?? []).map(({ id }) => id));
  for (const project of projects.values()) {
    // By instant, as the lead's thread places them.
    project.lanes.sort((a, b) => compareTimes(a.lane!.startedAt, b.lane!.startedAt) || a.lane!.id.localeCompare(b.lane!.id));
    project.lanes = underParents(project.lanes, openAgents, closedLanes);
    for (const { lane } of project.lanes) {
      if (!lane?.stoppedByUser) continue;
      const hearing = project.lanes.find((chat) => chat.lane?.id === lane.parentAgentId) ?? project.leadChat;
      if (!hearing) continue;
      hearing.stoppedLanes ??= { lanes: [], more: project.leadChat ? lanesRoute(project.leadChat.id) : projectRoute(project.id) };
      hearing.stoppedLanes.lanes.push({ sessionId: lane.sessionId, title: lane.title });
    }
  }
  // The same rule as the server's guard: an open session whose folder is the lane's folder or inside it.
  // Every open session row counts, also one the chat list leaves out, such as a setup session.
  const openRoots = sessions.flatMap(({ id, closedAt, worktreeId }) => {
    const root = worktrees.get(worktreeId)?.root;
    return !closedAt && root ? [{ id, root }] : [];
  });
  const worktreeInUse = (folder: string, except?: string) => openRoots.some(({ id, root }) => id !== except && within(folder, root));
  for (const lane of closedLanes.sort((a, b) => (b.closedAt ?? "").localeCompare(a.closedAt ?? "") || a.id.localeCompare(b.id))) {
    const worktree = worktrees.get(lane.worktreeId);
    const folder = worktree?.checkout ?? worktree?.root;
    const inUse = !!folder && worktreeInUse(folder);
    projects.get(lane.projectId)?.closedLanes.push({ lane, worktree, inUse });
  }
  for (const id of setupProjects) {
    const project = projects.get(id);
    if (project && !project.lead && !project.chats.length) projects.delete(id);
  }
  return { projects, chats, terminalChats, worktreeInUse };
}

// Every roster change builds the chats anew from the same entities. True when a chat came out as it was, so its row
// need not render again.
export function sameChat(a: Chat, b: Chat) {
  return sameFields(a, b, (one, other) => !!one && !!other && typeof one === "object" && typeof other === "object" && sameFields(one, other));
}
export function sameFields(a: object, b: object, same: (a: unknown, b: unknown) => boolean = () => false) {
  const keys = Object.keys(b) as (keyof typeof b)[];
  return keys.length === Object.keys(a).length && keys.every((key) => a[key] === b[key] || same(a[key], b[key]));
}

// A lane another lane started goes right after it. One whose parent lane has closed stays at the top level and
// keeps where it came from. A parent that is an open chat but no lane is a lead, now or before: nothing to show.
function underParents(lanes: Chat[], openAgents: ReadonlySet<string>, closed: readonly Lane[]) {
  const byId = new Map(lanes.map((chat) => [chat.lane!.id, chat]));
  const children = new Map<string, Chat[]>();
  const top: Chat[] = [];
  for (const chat of lanes) {
    const from = chat.lane!.parentAgentId;
    const parent = from ? byId.get(from) : undefined;
    if (from && (parent || !openAgents.has(from))) {
      const title = parent?.title ?? closed.find(({ id }) => id === from)?.title;
      chat.laneFrom = { id: from, ...(title && { title }), closed: !parent };
    }
    if (!parent) top.push(chat);
    else {
      children.set(from!, [...children.get(from!) ?? [], chat]);
      parent.lanesStarted = (parent.lanesStarted ?? 0) + 1;
    }
  }
  return top.flatMap((chat) => [chat, ...children.get(chat.lane!.id) ?? []]);
}

// Two timestamps by instant at full precision: Date.parse first (it keeps milliseconds), then, on a tie, the
// fractional-second digits padded to the same length, so 12:00:00.500001Z is after 12:00:00.500Z.
export function compareTimes(a: string, b: string) {
  const byMs = Date.parse(a) - Date.parse(b);
  if (byMs) return byMs;
  const fa = fraction(a);
  const fb = fraction(b);
  const width = Math.max(fa.length, fb.length);
  return fa.padEnd(width, "0").localeCompare(fb.padEnd(width, "0"));
}

function fraction(stamp: string) {
  return /\.(\d+)/u.exec(stamp)?.[1] ?? "";
}

// `path` is `folder` or inside it. Both are canonical absolute paths from the server.
function within(folder: string, path: string) {
  const base = folder.endsWith("/") ? folder : `${folder}/`;
  return path === folder || path.startsWith(base);
}

function collect<T extends { sessionId: string }>(index: Map<string, T[]>, record: T) {
  const bucket = index.get(record.sessionId);
  if (bucket) bucket.push(record);
  else index.set(record.sessionId, [record]);
}

// The stage slot: the word the lane wrote once it reported, otherwise its state in words. No stage names here.
const LANE_STATE_WORDS: Record<Lane["state"], string> = {
  starting: "starting", working: "working", waiting_on_you: "waiting on you", reported: "reported",
  ended_without_status: "no status", stopped: "stopped", closed: "closed",
};
export function laneStage(lane: LaneDisplay) {
  if (lane.state === "stopped" && lane.cutOff) return "cut off";
  if (lane.askedLead) return "Asked the lead";
  return lane.state === "reported" && lane.report ? lane.report.word : LANE_STATE_WORDS[lane.state];
}

// A lane's agent kind. A terminal lane and a lane on a Codex chat are Codex
// lanes.
export function laneKind(lane: Lane & { codexChat?: true }): "Claude" | "Codex" {
  return lane.provider === "terminal" || lane.codexChat ? "Codex" : "Claude";
}

// The agent a chat runs on, by name. A terminal chat's is the profile its agent started with; a plain shell has none.
export function chatAgent({ lane, agents }: Pick<Chat, "lane" | "agents">): string | undefined {
  if (lane) return laneKind(lane);
  const agent = agents.find(({ mode }) => mode === "protocol") ?? agents.find(({ role }) => role === "lead");
  if (!agent) return;
  if (agent.mode === "protocol") return agent.profile === "codex-chat" ? "Codex" : "Claude";
  return agent.profile === "claude" ? "Claude" : agent.profile === "codex" ? "Codex" : agent.profile;
}

// A Codex lane waits on an approval or the folder trust dialog, which the user answers in its terminal.
export function codexAsks(lane: (Lane & { codexChat?: true }) | undefined) {
  return !!lane && lane.provider === "terminal" && lane.state === "waiting_on_you";
}
export const CODEX_ASKS_LABEL = "Codex asks · answer in the terminal";

// Where a lane another lane started came from, in words: that lane's name, or its id once the name is gone.
export const laneFromName = ({ id, title }: NonNullable<Chat["laneFrom"]>) => `from ${title ?? id.slice(0, 8)}`;
export function laneFromText({ laneFrom }: Pick<Chat, "laneFrom">) {
  return laneFrom && `${laneFromName(laneFrom)}${laneFrom.closed ? " (closed)" : ""}`;
}

// What a lane button's label hides: its stage, role and kind, then its STATUS line and result.
export function laneDescription(lane: Lane) {
  const report = lane.state === "reported" && lane.report;
  const stage = codexAsks(lane) ? CODEX_ASKS_LABEL : laneStage(lane);
  return [stage, lane.role, laneKind(lane), report && report.line, report && report.resultPath && `result ${report.resultPath}`]
    .filter(Boolean).join(", ");
}

// The lane states that put a lane in front of a person. Reported DONE is finished; working and starting work.
export function laneNeedsYou(lane: LaneDisplay) {
  if (lane.askedLead) return false;
  switch (lane.state) {
    case "waiting_on_you": case "ended_without_status": case "stopped": return true;
    case "reported": return lane.report?.kind !== "DONE";
    default: return false;
  }
}

const reportAsks = (lane: Lane | undefined) => lane?.state === "reported" && laneNeedsYou(lane);

export function laneDone(lane: Lane) {
  return lane.state === "reported" && lane.report?.kind === "DONE";
}

export function chatStatus(chat: Chat): { group: ChatGroup; status: Chat["status"] } {
  if (chat.restart && activityStatus(chat).group === "idle" && !chat.tasks?.helpers) return { group: "needs", status: "waiting" };
  // A lane chat's group comes from its lane, not from its chat status alone.
  if (chat.lane) {
    const { lane } = chat;
    const { status } = activityStatus(chat);
    const helping = chat.tasks?.helpers && lane.state !== "waiting_on_you" && lane.report?.kind !== "BLOCKED";
    if (laneNeedsYou(lane) && !helping) return { group: "needs", status };
    if (helping || lane.state === "working" || lane.state === "starting") return { group: "working", status: "working" };
    if (chat.queuePaused) return { group: "needs", status };
    return { group: "idle", status: chat.status };
  }
  const activity = activityStatus(chat);
  if (chat.tasks?.helpers && activity.group !== "needs") return { group: "working", status: "working" };
  // A conversation that failed, or a paused queue, waits for you: nothing goes on there by itself.
  return activity.group === "idle" && (chat.stopped || chat.queuePaused) ? { ...activity, group: "needs" } : activity;
}

// What the chat itself is doing: a pending request, a running turn, or nothing. Close and the other guards read this,
// never the lane's group.
export function activityStatus(chat: Chat): { group: ChatGroup; status: Chat["status"] } {
  const statuses = [chat.status, ...chat.agents.map((agent) => agent.status.value)];
  const needs = statuses.find((status) => status === "waiting_approval" || status === "waiting_question");
  if (needs) return { group: "needs", status: needs };
  if (statuses.includes("working")) return { group: "working", status: "working" };
  if (statuses.includes("waiting")) return { group: "working", status: "waiting" };
  return { group: "idle", status: chat.status };
}

// Finished holds DONE lanes, and any other idle chat only until its last reply is read. It never counts as needing you.
export type ArrangedGroup = ChatGroup | "finished";
export type ArrangedChats = { rows: Chat[]; groups: Record<ArrangedGroup, Chat[]> };

// 0 blocked, 1 asks you, 2 stopped, 3 finished, 4 working, 5 idle.
function urgency(chat: Chat) {
  const { lane } = chat;
  switch (chatStatus(chat).group) {
    case "needs":
      if (lane?.state === "reported" && lane.report?.kind === "BLOCKED") return 0;
      return (chat.queuePaused && !pendingRequest(chat) && !reportAsks(lane)) || (lane ? lane.state === "stopped" || lane.state === "ended_without_status" : activityStatus(chat).group === "idle") ? 2 : 1;
    case "working": return 4;
    case "idle": return (lane ? laneDone(lane) : chat.latestReply?.seen === false) ? 3 : 5;
  }
}
const URGENCY_GROUPS: ArrangedGroup[] = ["needs", "needs", "needs", "finished", "working", "idle"];

// Equal urgency: lanes first, in the order they started, then chats, newest first.
function compareChats(a: Chat, b: Chat) {
  if (a.lane && b.lane) return compareTimes(a.lane.startedAt, b.lane.startedAt) || a.id.localeCompare(b.id);
  if (a.lane || b.lane) return a.lane ? -1 : 1;
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

// The one place that decides the order and the groups. Home shows `groups`, the sidebar shows `rows`,
// where a lane stays under the lane that started it and the pair goes by the more urgent of the two.
export function arrangeChats(chats: Iterable<Chat>): ArrangedChats {
  const ranked = [...chats].map((chat) => ({ chat, rank: urgency(chat) }))
    .sort((a, b) => a.rank - b.rank || compareChats(a.chat, b.chat));
  const groups: ArrangedChats["groups"] = { needs: [], working: [], finished: [], idle: [] };
  for (const { chat, rank } of ranked) groups[URGENCY_GROUPS[rank]!].push(chat);

  const listed = new Set(ranked.flatMap(({ chat }) => chat.lane ? [chat.lane.id] : []));
  const families = new Map<string, Chat[]>();
  // `ranked` is in order of urgency, so a family's place is that of its first member.
  for (const { chat } of ranked) {
    const parent = chat.laneFrom && listed.has(chat.laneFrom.id) ? chat.laneFrom.id : undefined;
    const key = parent ?? chat.lane?.id ?? chat.id;
    const family = families.get(key) ?? [];
    if (parent) family.push(chat);
    else family.unshift(chat);
    families.set(key, family);
  }
  return { rows: [...families.values()].flat(), groups };
}

// The question or approval a chat waits on. `agentId` is absent when it is answered in the chat's terminal.
export function pendingRequest(chat: Chat): { kind: "question" | "approval"; agentId?: string } | undefined {
  if (chat.lane && chat.lane.state !== "waiting_on_you") return;
  const { status } = activityStatus(chat);
  if (status !== "waiting_question" && status !== "waiting_approval") return codexAsks(chat.lane) ? { kind: "approval" } : undefined;
  const agentId = chat.agents.find((agent) => agent.mode === "protocol" && agent.status.value === status)?.id;
  return { kind: status === "waiting_question" ? "question" : "approval", agentId };
}

// The one button of a lane's row: what the app can do about the lane now. Close… comes only once the lane's last reply is
// read, so nobody closes a result they have not seen. `canClose`: its menu offers Close….
export function laneRowAction(chat: Chat, canClose: boolean): "answer" | "close" | "open" {
  if (pendingRequest(chat)) return "answer";
  return canClose && !!chat.lane && laneDone(chat.lane) && chat.latestReply?.seen === true ? "close" : "open";
}

// One phrase for why a chat, lane or not, is where it is. `working`: the live text of a running turn.
export function lanePhrase(chat: Chat, working = "Working"): string {
  if (chat.restart && activityStatus(chat).group === "idle" && !chat.tasks?.helpers) return chat.restart === "cut" ? "Cut off by a restart" : "Lane report waiting since restart";
  const { helpers = 0, commands = 0 } = chat.tasks ?? {};
  if (helpers && chatStatus(chat).group === "working") return `${working.split(" · ", 1)[0]} · ${helpers} helper${helpers === 1 ? "" : "s"}`;
  const phrase = chatPhrase(chat, working);
  return commands ? `${phrase} · ${commands} command${commands === 1 ? "" : "s"} running` : phrase;
}

function chatPhrase(chat: Chat, working: string): string {
  const { lane } = chat;
  if (codexAsks(lane)) return CODEX_ASKS_LABEL;
  if (lane?.askedLead) return "Asked the lead";
  const request = pendingRequest(chat);
  if (request) return request.kind === "question" ? "Asks you a question"
    : chat.programInput ? "Program input needs approval" : "Asks for your approval";
  // What a lane reported, other than DONE, says more than its queue.
  if (chat.queuePaused && activityStatus(chat).group === "idle" && !chat.stopped && !reportAsks(lane)) return "Queue paused";
  switch (lane?.state) {
    case "waiting_on_you": return "Waiting on you";
    case "reported": return lane.report ? [lane.report.word, statusDescription(lane.report.line)].filter(Boolean).join(" ") : "Reported";
    case "ended_without_status": return "Ended without a STATUS line";
    case "stopped": return "Stopped";
    case "starting": return "Starting";
    case "working": return working;
  }
  const { group, status } = activityStatus(chat);
  if (status === "working") return working;
  if (group === "idle" && chat.stopped) return "Stopped";
  return group === "idle" && chat.latestReply?.seen === false ? "New reply" : statusLabels[status];
}

/** A chat agent's name in the + menu and the palette. */
export const profileLabel = (profile: ChatProfile) => profile.id === "conversation" ? "Claude Code" : profile.label;

export function countChats(chats: Iterable<Chat>): ChatCounts {
  const counts = { needs: 0, working: 0, idle: 0 };
  for (const chat of chats) counts[chatStatus(chat).group]++;
  return counts;
}

export function describeChatCounts(counts: ChatCounts) {
  return `${counts.needs} need attention, ${counts.working} working, ${counts.idle} idle`;
}

export function chatAge(value: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export function chatTerms(chat: Chat) {
  return [chat.projectLabel, chat.title, chat.branch ?? ""];
}

export function matchesChat(chat: Chat, query: string) {
  const terms = chatTerms(chat).join(" ").toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every((word) => terms.includes(word));
}

export function terminalForChat(chat: Chat, preferred?: string, agentId?: string) {
  const matching = agentId ? chat.terminals.filter((term) => term.agentId === agentId) : chat.terminals;
  return matching.find(({ id }) => id === preferred) ?? preferredTerminal(matching);
}

function preferredTerminal(terminals: Terminal[]) {
  return terminals.find(({ lifecycle }) => lifecycle === "running" || lifecycle === "starting") ?? terminals[0];
}

/** The quiet word after the branch in the chat header: "worktree", "worktree missing" or "worktree removed". */
export function worktreeWord(row: Worktree | undefined) {
  return row?.state === "missing" ? "worktree missing" : row?.state === "removed" ? "worktree removed" : "worktree";
}
