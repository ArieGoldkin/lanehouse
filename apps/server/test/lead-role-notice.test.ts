import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookCallback, HookInput } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { startServer } from "../src/server.ts";
import { LANEHOUSE_CONTRACT } from "../src/roles/texts.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

type View = Extract<ServerMessage, { type: "chat.view" }>;
type Chat = { agentId: string; sessionId: string };
let dir: string;
let root: string;
let ports: PortLease;
let launch: Awaited<ReturnType<typeof startServer>>;
let fake: FakeClaude;
let clock: FakeClock;
const peers = new Set<WireClient>();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-role-")));
  root = await mkdtemp(join(dir, "demo-app-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
  clock = new FakeClock();
  await start();
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  ports?.release();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function start() {
  launch = await startServer({
    stateDir: dir, webRoot: dir, holder: new FakeHolder(), ...ports.range,
    commands: { claude: fake, chatClock: clock, workspaceAllowed: () => true },
  });
}

async function connect() {
  const peer = new WireClient(launch, true, 4000);
  peers.add(peer);
  const welcome = await peer.open();
  const { rows } = await peer.snapshot();
  return { peer, welcome, rows };
}

function view(peer: WireClient, predicate: (view: View) => boolean) {
  return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view" && predicate(frame));
}

async function watch(peer: WireClient, chat: Chat) {
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...chat, watchId });
  return view(peer, (frame) => frame.watchId === watchId && frame.state !== "loading");
}

async function openChat(title: string): Promise<Chat> {
  const { peer } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title }));
  expect(ack.status).toBe("applied");
  peer.socket.close();
  return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
}

async function projectId() {
  const { peer, rows } = await connect();
  peer.socket.close();
  const project = rows.find((row) => row.entity === "project" && row.value.root === root);
  if (project?.entity !== "project") throw new Error("Missing project");
  return project.value.id;
}

async function setLead(chat: Chat | null, expected: Chat | null) {
  const { peer } = await connect();
  const receipt = await peer.command(command("project.set_lead", {
    projectId: await projectId(), sessionId: chat?.sessionId ?? null, expectedSessionId: expected?.sessionId ?? null,
  }));
  peer.socket.close();
  expect(receipt.status).toBe("applied");
}

const queries = new Map<string, FakeQuery>();

function promptHook(query: FakeQuery): HookCallback {
  const hook = query.options.hooks?.UserPromptSubmit?.[0]?.hooks[0];
  if (!hook) throw new Error("No UserPromptSubmit hook");
  return hook;
}

function compactHook(query: FakeQuery): HookCallback {
  const matcher = query.options.hooks?.SessionStart?.[0];
  expect(matcher?.matcher).toBe("compact");
  if (!matcher?.hooks[0]) throw new Error("No SessionStart hook");
  return matcher.hooks[0];
}

async function context(hook: HookCallback, input: Partial<HookInput>) {
  const output = await hook({ session_id: "s", transcript_path: "/t", cwd: root, ...input } as HookInput,
    undefined, { signal: new AbortController().signal });
  const specific = (output as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput;
  return specific?.additionalContext;
}

// The prompt hook as the CLI runs it for a prompt Lanehouse sent through the SDK.
function userPrompt(query: FakeQuery, text: string, input: Partial<HookInput> = {}) {
  return context(promptHook(query), { hook_event_name: "UserPromptSubmit", prompt: text, source: "sdk",
    session_id: sessionOf(query), ...input } as Partial<HookInput>);
}

function sessionOf(query: FakeQuery) { return query.options.sessionId ?? query.options.resume!; }

// One user message in `chat`, as the CLI runs it: read the prompt, run the prompt hook, echo, reply.
// Returns the context the prompt hook added. `deliver: false` ends the turn before the prompt reaches the model.
// `fresh: true` sends it as the first message of a fresh context (the chat's new Claude conversation).
// `beforeHook` runs once the prompt is read, before its hook; `during` runs after the echo, before the reply frames.
async function message(chat: Chat, text: string, { deliver = true, fresh = false, beforeHook, afterHook, during, end }: {
  deliver?: boolean; fresh?: boolean; beforeHook?: (query: FakeQuery) => Promise<void>;
  afterHook?: () => Promise<void>;
  during?: (query: FakeQuery) => Promise<void>;
  // Ends the turn in place of a plain reply; the helper then waits for any outcome.
  end?: (query: FakeQuery) => void;
} = {}) {
  const { peer, welcome } = await connect();
  const ready = await watch(peer, chat);
  const before = fake.queries.length;
  let freshIntentId: string | undefined;
  if (fresh) {
    const arm = command("chat.fresh_context", { ...chat, generation: ready.generation, action: "arm" });
    expect((await peer.command({ ...arm, serverLaunchId: welcome.serverLaunchId })).status).toBe("applied");
    freshIntentId = (await view(peer, (frame) => !!frame.freshIntentId)).freshIntentId;
  }
  const request = command("chat.send", { effort: "default", ...chat, generation: ready.generation, text, ...(freshIntentId && { freshIntentId }) });
  const send = { ...request, serverLaunchId: welcome.serverLaunchId };
  const accepted = await peer.command(send);
  expect(accepted.status).toBe("accepted");
  let query = queries.get(chat.agentId);
  if (fresh) query = undefined;
  const prompt = query && !query.closed ? await query.nextPrompt() : undefined;
  if (!prompt) {
    query = await fake.liveQuery(before);
    queries.set(chat.agentId, query);
    query.init();
  }
  const sent = prompt ?? (await query!.nextPrompt())!;
  await beforeHook?.(query!);
  if (deliver) {
    const added = await userPrompt(query!, text);
    await afterHook?.();
    query!.echo(sent);
    await during?.(query!);
    if (end) end(query!);
    else {
      query!.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "ok" });
      query!.result();
    }
    await view(peer, (frame) => frame.turn?.id === accepted.result?.turnId
      && (end ? !!frame.turn?.outcome : frame.turn?.outcome === "completed"));
    peer.socket.close();
    return added;
  }
  query!.emit({ type: "command_lifecycle", command_uuid: send.commandId, state: "started" });
  const added = await userPrompt(query!, text);
  query!.result();
  await settle(peer, send.commandId);
  peer.socket.close();
  return added;
}

async function restart() {
  for (const [agentId, query] of queries) fake.save(query.options.sessionId ?? query.options.resume!, root, []), queries.delete(agentId);
  await launch.stop();
  await start();
}

const LEAD = /^## Lanehouse role: project lead\nYou lead project "demo-app-\w+" \(.+\), revision (\d+)\./u;

test("every chat opens with the Lanehouse contract and the role hooks, on open and on resume", async () => {
  const chat = await openChat("Plain");
  await message(chat, "First");
  const first = queries.get(chat.agentId)!;
  expect(first.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: LANEHOUSE_CONTRACT });
  expect(first.options.settings).not.toHaveProperty("outputStyle");
  expect(first.options.sessionId).toBeTruthy();

  clock.advance(300_001);
  await Bun.sleep(0);
  expect(first.closed).toBe(true);
  fake.save(first.options.sessionId!, root, []);
  await message(chat, "Second");
  const resumed = queries.get(chat.agentId)!;
  expect(resumed).not.toBe(first);
  expect(resumed.options.resume).toBe(first.options.sessionId!);
  expect(resumed.options.systemPrompt).toEqual(first.options.systemPrompt);
  expect(resumed.options.settings).not.toHaveProperty("outputStyle");
  promptHook(resumed);
  compactHook(resumed);
});

test("a plain chat gets no role notice, on a message or after a compaction", async () => {
  const chat = await openChat("Plain");
  expect(await message(chat, "One")).toBeUndefined();
  expect(await message(chat, "Two")).toBeUndefined();
  const query = queries.get(chat.agentId)!;
  expect(await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) })).toBeUndefined();
});

test.each([false, true])("an old Claude chat shows the native-mode notice once, previously Full access: %s", async (wasFull) => {
  const chat = await openChat("Plain");
  const text = "This chat now runs on your Mac like a terminal: your logins, tools and network.";
  await message(chat, "Before");
  await restart();
  {
    using db = new Database(join(dir, "lanehouse.sqlite"));
    db.run("UPDATE protocol_chat_role_told SET revision = ? WHERE agent_id = ?", [wasFull ? 2 ** 52 : 0, chat.agentId]);
  }
  await message(chat, "Next");
  const { peer } = await connect();
  const entries = (await watch(peer, chat)).entries;
  const notices = entries.filter((entry) => entry.role === "notice" && entry.text === text);
  expect(notices).toHaveLength(wasFull ? 0 : 1);
  if (!wasFull) expect(entries[entries.indexOf(notices[0]!) + 1]?.text).toBe("Next");
  peer.socket.close();

  await restart();
  await message(chat, "Again");
  const later = await connect();
  expect((await watch(later.peer, chat)).entries.some((entry) => entry.text === text)).toBe(false);
  later.peer.socket.close();
});

test("Make lead tells the running chat once, on its next message, with no restart", async () => {
  const chat = await openChat("Lead chat");
  expect(await message(chat, "Before")).toBeUndefined();
  const query = queries.get(chat.agentId)!;
  await setLead(chat, null);
  const notice = await message(chat, "After");
  expect(notice).toMatch(LEAD);
  expect(notice).not.toContain("{");
  expect(queries.get(chat.agentId)).toBe(query);
  expect(fake.queries).toHaveLength(1);
  expect(await message(chat, "Again")).toBeUndefined();
});

test("replacing the lead tells the new lead it leads and the old one that it no longer does, once each", async () => {
  const first = await openChat("First lead");
  const second = await openChat("Second lead");
  await setLead(first, null);
  expect(await message(first, "Hi")).toMatch(LEAD);
  await setLead(second, first);
  const lead = await message(second, "Hi");
  expect(lead).toMatch(LEAD);
  expect(LEAD.exec(lead!)![1]).toBe("2");
  const ended = await message(first, "Still there?");
  expect(ended).toStartWith("## Lanehouse role: none\nYou no longer lead project \"demo-app-");
  expect(ended).toContain("(revision 2; \"Second lead\" leads it now)");
  expect(await message(first, "Again")).toBeUndefined();
  expect(await message(second, "Again")).toBeUndefined();
});

test("Stop being lead sends the not-lead notice once; make then stop or replace before any message still sends it once", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  await setLead(null, chat);
  const ended = await message(chat, "Hi");
  expect(ended).toContain("(revision 2; it was stopped in the app)");
  expect(await message(chat, "Again")).toBeUndefined();

  const other = await openChat("Brief lead");
  await setLead(other, null);
  await setLead(null, other);
  expect(await message(other, "Hi")).toContain("it was stopped in the app");
  expect(await message(other, "Again")).toBeUndefined();

  const replaced = await openChat("Replaced early");
  const next = await openChat("Next lead");
  await setLead(replaced, null);
  await setLead(next, replaced);
  expect(await message(replaced, "Hi")).toContain("\"Next lead\" leads it now");
  expect(await message(replaced, "Again")).toBeUndefined();
  expect(await message(next, "Hi")).toMatch(LEAD);
});

test("a server restart tells a delivered notice once more, and an undelivered one once", async () => {
  const told = await openChat("Told");
  await setLead(told, null);
  expect(await message(told, "Hi")).toMatch(LEAD);
  await restart();
  expect(await message(told, "After restart")).toMatch(LEAD);
  expect(await message(told, "Again")).toBeUndefined();

  const untold = await openChat("Untold");
  await setLead(untold, told);
  await restart();
  expect(await message(untold, "After restart")).toMatch(LEAD);
  expect(await message(untold, "Again")).toBeUndefined();
  expect(await message(told, "Old lead")).toContain("\"Untold\" leads it now");
});

test("a compaction resends the current notice to a chat that was told its role", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  const compacted = (expected: RegExp | string) => async (query: FakeQuery) => {
    const added = await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) });
    if (typeof expected === "string") expect(added).toContain(expected);
    else expect(added).toMatch(expected);
  };
  expect(await message(chat, "Long turn", { during: compacted(LEAD) })).toBeUndefined();
  expect(await message(chat, "After compaction")).toBeUndefined();
  await setLead(null, chat);
  expect(await message(chat, "Long turn", { during: compacted("it was stopped in the app") })).toContain("it was stopped in the app");
  expect(await message(chat, "Next")).toBeUndefined();
});

test("a notice whose prompt never reached the model comes again with the next message", async () => {
  const chat = await openChat("Lead chat");
  expect(await message(chat, "Warm")).toBeUndefined();
  await setLead(chat, null);
  expect(await message(chat, "Blocked", { deliver: false })).toMatch(LEAD);
  expect(await message(chat, "Retry")).toMatch(LEAD);
  expect(await message(chat, "Again")).toBeUndefined();
});

test("a lead's fresh context is told it leads on its first message", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  const old = queries.get(chat.agentId)!;
  const notice = await message(chat, "New conversation", { fresh: true });
  expect(queries.get(chat.agentId)).not.toBe(old);
  expect(notice).toMatch(LEAD);
  expect(await message(chat, "Again")).toBeUndefined();
});

test("a replaced lead hears who replaced it even after that chat closed", async () => {
  const first = await openChat("First lead");
  const second = await openChat("Second lead");
  await setLead(first, null);
  expect(await message(first, "Hi")).toMatch(LEAD);
  await setLead(second, first);
  const { peer } = await connect();
  expect((await peer.command(command("session.close", { sessionId: second.sessionId }))).status).toBe("applied");
  peer.socket.close();
  expect(await message(first, "Hi")).toContain("(revision 2; \"Second lead\" leads it now)");
});

// Every delivery frame of a turn (echo, stream, reply) confirms it. Its notice must be saved once, so a
// later frame cannot overwrite a newer notice that a compaction saved in the same turn.
test("a turn's notice is saved once, so later frames do not overwrite a compaction's newer notice", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  const notice = await message(chat, "Hi", {
    during: async (query) => {
      await setLead(null, chat);
      expect(await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) }))
        .toContain("(revision 2; it was stopped in the app)");
      for (let index = 0; index < 100; index++) {
        query.partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "." } });
      }
    },
  });
  expect(notice).toMatch(LEAD);
  expect(await message(chat, "Next")).toBeUndefined();
});

// Only the user's prompt in this chat's session takes the notice; a prompt the CLI made, or a hook call
// for another session, leaves it for the user's message.
test("a machine-made prompt or another session's prompt does not take the notice meant for the user's message", async () => {
  const chat = await openChat("Lead chat");
  expect(await message(chat, "Warm")).toBeUndefined();
  await setLead(chat, null);
  const notice = await message(chat, "Hi", {
    beforeHook: async (query) => {
      for (const source of ["system", "loop_wakeup", "schedule_wakeup", "poll_event"] as const) {
        expect(await userPrompt(query, "wake up", { source })).toBeUndefined();
      }
      expect(await userPrompt(query, "Hi", { session_id: crypto.randomUUID() })).toBeUndefined();
    },
  });
  expect(notice).toMatch(LEAD);
  expect(await message(chat, "Again")).toBeUndefined();
});

// A fresh context clears what the old conversation heard, but not a not-lead notice still owed.
test("a lead stopped before a fresh context still hears the not-lead notice in the new conversation", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  await setLead(null, chat);
  expect(await message(chat, "New conversation", { fresh: true })).toContain("it was stopped in the app");
  expect(await message(chat, "Again")).toBeUndefined();
  const plain = await openChat("Told it ended");
  await setLead(plain, null);
  expect(await message(plain, "Hi")).toMatch(LEAD);
  await setLead(null, plain);
  expect(await message(plain, "Hi")).toContain("it was stopped in the app");
  expect(await message(plain, "Fresh", { fresh: true })).toBeUndefined();
});

// A lead change made while a prompt with a notice waits for delivery must not be lost when that
// delivery is finally saved.
test("a lead change made before a pending notice is delivered is still told afterwards", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  await setLead(null, chat);
  const pending = await message(chat, "Slow", {
    afterHook: async () => {
      await setLead(chat, null);
      await setLead(null, chat);
    },
  });
  expect(pending).toContain("(revision 2; it was stopped in the app)");
  expect(await message(chat, "Next")).toContain("(revision 4; it was stopped in the app)");
  expect(await message(chat, "Again")).toBeUndefined();
});

// The compact hook acts only for this chat's live CLI and session, and a compaction notice counts as told
// only once that CLI goes on after it; a CLI that exits first leaves the notice for the next message.
test("a compaction notice is told only once its CLI goes on, and a retired CLI's hook does nothing", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  const first = queries.get(chat.agentId)!;
  const compact = { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(first) } as const;
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await compactHook(first)({ transcript_path: "/t", cwd: root, ...compact } as HookInput,
    undefined, { signal: aborted.signal });
  expect(cancelled).toEqual({});
  expect(await context(compactHook(first), { ...compact, session_id: crypto.randomUUID() })).toBeUndefined();
  expect(await context(compactHook(first), compact)).toMatch(LEAD);
  first.exit();
  await Bun.sleep(0);
  fake.save(sessionOf(first), root, []);
  expect(await message(chat, "After the CLI exited")).toMatch(LEAD);
  const second = queries.get(chat.agentId)!;
  expect(second).not.toBe(first);
  expect(await context(compactHook(first), compact)).toBeUndefined();
  expect(await message(chat, "Again")).toBeUndefined();
  expect(await message(chat, "Long turn", { during: async (query) => {
    expect(await context(compactHook(query), { ...compact, session_id: sessionOf(query) })).toMatch(LEAD);
  } })).toBeUndefined();
  expect(await message(chat, "After a compaction the CLI went on from")).toBeUndefined();
});

// Setting the lead it already has, or stopping a project with no lead, changes nothing.
test("making the current lead lead again, or stopping with no lead, does not move the revision or resend", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(LEAD.exec((await message(chat, "Hi"))!)![1]).toBe("1");
  await setLead(chat, chat);
  expect(await message(chat, "Same lead")).toBeUndefined();
  await setLead(null, chat);
  await setLead(null, null);
  await setLead(chat, null);
  expect(LEAD.exec((await message(chat, "Back"))!)![1]).toBe("3");
});

// Only the root context's reply shows a compaction notice was heard, not a subagent's.
test("a subagent's reply after a compaction does not count as the notice heard", async () => {
  const chat = await openChat("Lead chat");
  await setLead(chat, null);
  expect(await message(chat, "Hi")).toMatch(LEAD);
  const query = queries.get(chat.agentId)!;
  await setLead(null, chat);
  expect(await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) }))
    .toContain("it was stopped in the app");
  query.emit({ type: "assistant", parent_tool_use_id: "toolu_child", message: { id: "msg_child", content: [] } });
  await Bun.sleep(0);
  query.exit();
  await Bun.sleep(0);
  fake.save(sessionOf(query), root, []);
  expect(await message(chat, "Next")).toContain("it was stopped in the app");
});

// When delivery is in doubt, the notice stays due. A compaction resend pending at a
// server restart is not kept, so the first message after a server start tells a chat that was ever told a role again.
test("the first message after a server start tells a chat that was told a role again, once", async () => {
  const lead = await openChat("Lead chat");
  await setLead(lead, null);
  expect(await message(lead, "Hi")).toMatch(LEAD);
  const query = queries.get(lead.agentId)!;
  expect(await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) }))
    .toMatch(LEAD);
  const plain = await openChat("Plain");
  expect(await message(plain, "Hi")).toBeUndefined();
  await restart();
  expect(await message(lead, "After restart")).toMatch(LEAD);
  expect(await message(lead, "Again")).toBeUndefined();
  expect(await message(plain, "After restart")).toBeUndefined();
});

// A root frame that is not the model's own reply (the synthetic "No response requested." after a
// cancelled hook, or an API-error assistant frame) does not count as a compaction notice heard.
const notReplies: [string, Record<string, unknown>][] = [
  ["the synthetic placeholder", { message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }],
  ["an authentication_failed error", {
    error: "authentication_failed", message: { model: "<synthetic>", content: [{ type: "text", text: "Invalid API key" }] },
  }],
];
for (const [name, frame] of notReplies) {
  test(`a demotion prepared by a compaction stays due after ${name}`, async () => {
    const chat = await openChat("Lead chat");
    await setLead(chat, null);
    expect(await message(chat, "Hi")).toMatch(LEAD);
    expect(await message(chat, "Long turn", {
      during: async (query) => {
        await setLead(null, chat);
        expect(await context(compactHook(query), { hook_event_name: "SessionStart", source: "compact", session_id: sessionOf(query) }))
          .toContain("it was stopped in the app");
      },
      end: (query) => {
        const body = frame.message as Record<string, unknown>;
        query.emit({ type: "assistant", parent_tool_use_id: null, ...frame,
          message: { id: `msg_${crypto.randomUUID()}`, role: "assistant", ...body } });
        query.result(true);
      },
    })).toBeUndefined();
    expect(await message(chat, "Next")).toContain("it was stopped in the app");
    expect(await message(chat, "Again")).toBeUndefined();
  });
}
