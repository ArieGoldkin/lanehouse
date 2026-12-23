import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectChats } from "../../web/src/chats/model.ts";
import { CODEX_SHELL_ENV, type CodexIsolation } from "../src/agents/codex/isolation.ts";
import { CodexChats } from "../src/agents/codex/runtime.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { command } from "./wire-client.ts";

const FAKE = `${import.meta.dir}/fake-app-server.ts`;
let dir: string;
let root: string;
let store: StateStore;
const open: CodexChats[] = [];
// The agent each app server's env was asked for (undefined: no identity).
const envFor: (string | undefined)[] = [];
// The folder each app server's isolation was read for, and what the test gives it; a throw stands for a
// folder whose isolation cannot be read.
const isolationFor: string[] = [];
let isolation: () => CodexIsolation;
const ISOLATION: CodexIsolation = { denied: ["/home/u/.lanehouse-pilot", "/home/u/.ssh"],
  mcpServers: [{ name: "node_repl", transport: "stdio" }] };

beforeEach(async () => {
  envFor.length = 0;
  isolationFor.length = 0;
  isolation = () => ISOLATION;
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-chat-")));
  root = await mkdtemp(join(dir, "workspace-"));
  store = new StateStore(await mkdtemp(join(dir, "state-")));
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((chats) => chats.close()));
  await rm(dir, { recursive: true, force: true });
});

// A chat row made the usual way; the Codex driver runs it.
async function chat(verify: () => Promise<boolean> = async () => true, title?: string) {
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: new FakeClaude(), claudeChatDefaults: {} });
  const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation", title }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  const driver = (clock = new FakeClock()) => {
    const chats = new CodexChats(store, clock, () => ({ agent, cwd: root }), verify, {
      command: process.execPath, args: [FAKE], supported: () => true,
      isolation: (cwd) => (isolationFor.push(cwd), isolation()),
      env: (agentId) => (envFor.push(agentId), { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE: join(dir, "fake-state.json"),
        FAKE_INIT_FAIL: join(dir, "init-fail"), FAKE_MODELS: join(dir, "models.json"), FAKE_CONFIG: join(dir, "config.json"), FAKE_WHO: agentId ?? "reader" }),
    });
    open.push(chats);
    return chats;
  };
  return { target, driver };
}

async function until<T>(read: () => T, ok: (value: T) => boolean) {
  for (let i = 0; i < 300; i++) {
    const value = read();
    if (ok(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`timed out; last ${JSON.stringify(read())}`);
}

test("a message runs a Codex turn: the reply shows, the turn completes, and the last reply has its STATUS line", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  const attempt = store.write(() => chats.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID()));
  expect(attempt.receipt.status).toBe("accepted");
  attempt.dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(store.conversations.get(target.agentId)).toMatchObject({ nativeId: "thread-1", delivered: 1 });
  expect(view().entries.map(({ role, text }) => [role, text])).toEqual([
    ["user", "hello"], ["assistant", "Reply to hello\nSTATUS: DONE ok"],
  ]);
  expect((await chats.lastReply(target))?.text).toBe("Reply to hello\nSTATUS: DONE ok");
});

test("a Codex chat moves to the top of the inbox when its turn ends, with the turn's time", async () => {
  // A first message names an untitled chat, which also writes updatedAt.
  const { target, driver } = await chat(undefined, "Older");
  await Bun.sleep(2);
  const newer = await chat();
  const inbox = () => [...projectChats(store.snapshot().rows).chats.keys()];
  expect(inbox()).toEqual([newer.target.sessionId, target.sessionId]);
  const clock = new FakeClock(Date.now() + 60_000);
  const chats = driver(clock);
  const { generation } = await until(() => chats.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(store.get("session", target.sessionId)?.updatedAt).toBe(new Date(clock.now()).toISOString());
  expect(inbox()).toEqual([target.sessionId, newer.target.sessionId]);
});

test("Stop interrupts the running Codex turn, which ends cancelled", async () => {
  const { target, driver } = await chat(undefined, "Titled");
  const clock = new FakeClock(Date.now() + 60_000);
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  const attempt = store.write(() => chats.reserve({ ...target, generation, text: "hang on", effort: "default" }, crypto.randomUUID()));
  attempt.dispatch?.();
  const turnId = (attempt.receipt as { result: { turnId: string } }).result.turnId;
  await until(() => store.conversations.get(target.agentId)?.delivered, (delivered) => delivered === 1);
  const stopped = await chats.interrupt({ ...target, generation: view().generation, turnId });
  expect(stopped.status).toBe("applied");
  expect(store.conversations.get(target.agentId)?.outcome).toBe("cancelled");
  expect(store.get("session", target.sessionId)?.updatedAt).toBe(new Date(clock.now()).toISOString());
});

test("after a restart the chat's history is replayed from its thread", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "remember", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();

  const second = driver();
  const shown = await until(() => second.view({ ...target, watchId: "w2" }), (view) => view.state === "ready");
  expect(shown.entries.map(({ role, text }) => [role, text])).toEqual([
    ["user", "remember"], ["assistant", "Reply to remember\nSTATUS: DONE ok"],
  ]);
});

// The meter's reading, from thread/tokenUsage/updated.
test("a Codex chat shows its context use against the model's window, and keeps the reading over a restart", async () => {
  const { target, driver } = await chat();
  const send = async (chats: CodexChats, text: string) => {
    const { generation } = await until(() => chats.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
    store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID())).dispatch?.();
    await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
    return chats.view({ ...target, watchId: "w" });
  };
  const reading = { used: 57_856, limit: 258_400, window: 258_400, model: "default" };
  const first = driver();
  expect((await send(first, "hello")).context).toBeUndefined();
  expect((await send(first, "usage")).context).toEqual(reading);
  // With no window there is nothing to measure against, so the last reading stays.
  expect((await send(first, "usage unknown")).context).toEqual(reading);
  // A model chosen since: the reading still names the one it was taken on, so the meter can say so.
  const { generation } = first.view({ ...target, watchId: "w" });
  const changed = store.write(() => first.configure({ ...target, generation, model: "gpt-a" }));
  expect(changed.receipt.status).toBe("applied");
  changed.dispatch?.();
  expect(first.view({ ...target, watchId: "w" }).context).toEqual(reading);
  // Another thread's event is not this chat's reading.
  expect((await send(first, "usage foreign")).context).toEqual(reading);
  // An earlier turn's event was not measured on the model this turn runs, so the reading keeps its model.
  expect((await send(first, "usage late")).context).toEqual({ ...reading, used: 60_000 });
  expect((await send(first, "usage")).context).toEqual({ ...reading, model: "gpt-a" });
  await first.close();

  const second = driver();
  const shown = await until(() => second.view({ ...target, watchId: "w2" }), (view) => view.state === "ready");
  expect(shown.context).toEqual({ ...reading, model: "gpt-a" });
});

// Codex keeps a turn's model and effort for the turns after it, so a chat back on Default names
// Codex's own defaults. Two models: sol is Codex's default.
const listed = (isDefault: boolean) => [
  { id: "sol", displayName: "Sol", hidden: false, isDefault, defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
  { id: "astra", displayName: "Astra", hidden: false, isDefault: false, defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
];
async function stickyChat(models: object[] = listed(true), config: object = {}) {
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  await writeFile(join(dir, "models.json"), JSON.stringify(models));
  const { target, driver } = await chat();
  let chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const ready = () => until(view, (shown) => shown.state === "ready" && !!shown.availableModels);
  return {
    target, view, ready,
    set: async (change: { model: string } | { effort: "high" | "default" }) => {
      const { generation } = await ready();
      const { receipt, dispatch } = store.write(() => chats.configure({ ...target, generation, ...change }));
      expect(receipt.status).toBe("applied");
      dispatch?.();
    },
    // Sends a message and says which model and effort its turn named.
    turn: async (text = "usage") => {
      const { generation } = await ready();
      const effort = store.get("session", target.sessionId)?.chatSettings?.effort ?? "default";
      store.write(() => chats.reserve({ ...target, generation, text, effort }, crypto.randomUUID())).dispatch?.();
      await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
      return fakeRecords<{ model?: string; effort?: string }>(join(dir, "fake-state.json"), "model").at(-1);
    },
    restart: async () => { await chats.close(); chats = driver(); },
    terminal: async () => {
      const { generation } = await until(view, (shown) => shown.state === "ready" && !!shown.owner?.canResume && !!shown.availableModels);
      return (chats.handoffPlan({ ...target, generation, grid: { cols: 80, rows: 24 } }) as { argv: readonly string[] }).argv;
    },
  };
}

test("back on Default after a named model, a turn names Codex's default model, once", async () => {
  const { set, turn, view, restart } = await stickyChat();
  expect(await turn()).toEqual({});
  expect(await turn()).toEqual({});
  await set({ model: "astra" });
  expect(await turn()).toMatchObject({ model: "astra" });
  await set({ model: "default" });
  expect(await turn()).toMatchObject({ model: "sol" });
  expect(await turn()).toEqual({});
  // After a restart Codex says what the thread runs as it resumes.
  await set({ model: "astra" });
  await turn();
  await restart();
  await set({ model: "default" });
  expect(await turn()).toMatchObject({ model: "sol" });
  expect(view()).toMatchObject({ context: { model: "default" } });
  expect(view().stillRuns).toBeUndefined();
  expect(await turn()).toEqual({});
});

test("effort sticks the same way: back on Default it names the running model's own default effort, once", async () => {
  const { set, turn } = await stickyChat();
  await set({ effort: "high" });
  expect(await turn()).toEqual({ effort: "high" });
  await set({ effort: "default" });
  expect(await turn()).toEqual({ effort: "medium" });
  expect(await turn()).toEqual({});
  // A model change with Default effort does not carry the old model's effort over.
  await set({ model: "astra" });
  expect(await turn()).toEqual({ model: "astra", effort: "low" });
});

test("with no default in Codex's list nothing is sent, and the view says what still applies", async () => {
  const { set, turn, view, terminal } = await stickyChat(listed(false));
  await set({ model: "astra" });
  expect(view().stillRuns).toBeUndefined();
  await turn();
  await set({ model: "default" });
  expect(view().stillRuns).toEqual({ model: "Astra" });
  expect(await turn()).toEqual({});
  expect(view()).toMatchObject({ stillRuns: { model: "Astra" }, context: { model: "astra" } });
  expect(await terminal()).not.toContain("-m");
});

test("an effort whose model's default is not listed is said to still apply", async () => {
  const { set, turn, view } = await stickyChat(listed(true).map(({ defaultReasoningEffort: _, ...model }) => model));
  await set({ effort: "high" });
  await turn();
  await set({ effort: "default" });
  expect(await turn()).toEqual({});
  expect(view().stillRuns).toEqual({ effort: "high" });
});

test.each([["no config of its own", {}], ["the user's own Codex config", { model: "astra", model_reasoning_effort: "high" }]] as const)(
  "a chat that never left Default names nothing, also after a restart: %s", async (_, config) => {
    const { turn, restart, view } = await stickyChat(listed(true), config);
    expect(await turn()).toEqual({});
    await restart();
    expect(await turn()).toEqual({});
    expect(view().stillRuns).toBeUndefined();
  });

test("Default goes back to the model and effort the user's own Codex config sets", async () => {
  const { set, turn } = await stickyChat(listed(true), { model: "astra", model_reasoning_effort: "high" });
  await set({ model: "sol" });
  expect(await turn()).toEqual({ model: "sol" });
  await set({ model: "default" });
  expect(await turn()).toEqual({ model: "astra" });
});

test("Open terminal follows the same rule, and a model the terminal left is undone by the next Default turn", async () => {
  const { set, turn, terminal, restart, view } = await stickyChat();
  await turn();
  expect(await terminal()).not.toContain("-m");
  await set({ model: "astra" });
  await turn();
  await set({ model: "default" });
  const argv = await terminal();
  expect(argv[argv.indexOf("-m") + 1]).toBe("sol");
  expect(argv).toContain('model_reasoning_effort="medium"');
  await turn();
  expect(await terminal()).not.toContain("-m");
  // The terminal's user picks another model there; the chat resumes the thread afterwards.
  await restart();
  const state = join(dir, "fake-state.json");
  await writeFile(state, JSON.stringify({ ...await Bun.file(state).json(), model: "astra", effort: "high" }));
  await until(view, (shown) => shown.state === "ready");
  expect(await turn()).toEqual({ model: "sol", effort: "medium" });
});

async function running(text: string, mode?: "bypass") {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  if (mode) expect(store.write(() => chats.configure({ ...target, generation, mode })).receipt.status).toBe("applied");
  store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID())).dispatch?.();
  return { target, chats, view };
}

test("narrowing a Full access Codex chat ends its process group before the new mode is saved", async () => {
  const { target, chats, view } = await running("start group child", "bypass");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const { server, child } = fakeRecords<{ server: number; child: number }>(join(dir, "fake-state.json"), "group")[0]!;
  const change = { ...target, generation: view().generation, mode: "default" } as const;
  expect(await chats.closeForAccessChange(change)).toBeUndefined();
  expect(() => process.kill(server, 0)).toThrow();
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  expect(await until(() => gone(child), Boolean)).toBe(true);
  expect(store.write(() => chats.configure(change)).receipt.status).toBe("applied");
  expect(view().settings?.mode).toBe("default");
});

test.each([["allow_once", "succeeded", "Made x"], ["deny", "failed", "Not allowed"]] as const)(
  "a command approval is a card; %s gives Codex its decision", async (decision, rowStatus, reply) => {
    const { target, chats, view } = await running("approve this");
    const card = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
    expect(card).toMatchObject({ reviewable: true, tool: "Shell", summary: { kind: "command" } });
    expect(store.get("agent", target.agentId)?.status.value).toBe("waiting_approval");
    const shown = view();
    expect((await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision, decision })).status)
      .toBe("applied");
    await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
    const rows = view().entries;
    expect(rows.find((row) => row.id === "tool:exec-1")?.tool).toMatchObject({ name: "Shell", inputSummary: "touch x", status: rowStatus });
    expect(rows.at(-1)?.text).toBe(reply);
  });

test("a Codex question is a card, and the answer goes back into the same turn", async () => {
  const { target, chats, view } = await running("ask me");
  const asked = (await until(view, (shown) => !!shown.requests?.length)).requests![0]!;
  expect(asked.questions[0]).toMatchObject({ text: "Favourite colour?" });
  // Its row is labelled Question.
  expect(view().entries.find((entry) => entry.id === "tool:call-q1")?.tool?.name).toBe("Question");
  const option = asked.questions[0]!.options.find((choice) => choice.label === "Blue")!;
  const shown = view();
  const receipt = await chats.answer({ ...target, generation: shown.generation, requestId: asked.id, revision: asked.revision,
    reply: { kind: "answers", answers: [{ questionId: asked.questions[0]!.id, optionIds: [option.id] }] } });
  expect(receipt.status).toBe("applied");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect((await chats.lastReply(target))?.text).toBe("chosen Favourite colour?\nAnswer: Blue");
});

test("the model menu comes from Codex's list; configure checks model and effort against it", async () => {
  const { target, chats, view } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const shown = await until(view, (current) => !!current.availableModels);
  expect(shown.availableModels).toEqual([{ id: "default", label: "Default", supportsAutoMode: true, effortLevels: ["low", "max"] },
    { id: "gpt-a", label: "GPT A", supportsAutoMode: true, effortLevels: ["low", "max"] }]);
  const set = (change: object) => {
    const attempt = store.write(() => chats.configure({ ...target, generation: view().generation, ...change } as Parameters<typeof chats.configure>[0]));
    attempt.dispatch?.();
    return attempt.receipt.status;
  };
  expect(set({ model: "gpt-unknown" })).toBe("rejected");
  expect(set({ model: "gpt-a" })).toBe("applied");
  expect(set({ effort: "high" })).toBe("rejected");
  expect(set({ effort: "max" })).toBe("applied");
  expect(set({ mode: "auto" })).toBe("applied");
  expect(store.get("session", target.sessionId)?.chatSettings).toEqual({ model: "gpt-a", effort: "max", mode: "auto" });
  expect(view().selectedModel?.id).toBe("gpt-a");
});

test("a card Codex's automatic review answered first leaves at once", async () => {
  const { target, view } = await running("approve, reviewed");
  await until(view, (shown) => !!shown.approvals?.length);
  await until(view, (shown) => !shown.approvals);
  expect(store.conversations.get(target.agentId)?.outcome).toBe("running");
});

test("a one-file change asks with the edit card: path, old and new text from the diff", async () => {
  const { target, chats, view } = await running("patch a.ts");
  const card = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { kind: "file_edit", path: join(root, "a.ts") } });
  expect(JSON.stringify((card as { summary?: unknown }).summary)).toContain("old line");
  expect(JSON.stringify((card as { summary?: unknown }).summary)).toContain("new line");
  const shown = view();
  expect((await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).status).toBe("applied");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
});

test("older history pages follow on from the oldest entry shown, with nothing skipped", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "start", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  const items = Array.from({ length: 150 }, (_, i) => ({ turnId: `t${i}`,
    item: { type: "agentMessage", id: `m${i}`, text: `message ${i}`, startedAtMs: 1, completedAtMs: 2 } }));
  await Bun.write(join(dir, "fake-state.json"), JSON.stringify({ items, turns: 1 }));

  const chats = driver();
  const shown = await until(() => chats.view({ ...target, watchId: "w2" }), (view) => view.state === "ready");
  const texts = shown.entries.map(({ text }) => text);
  let before = shown.history?.before;
  for (let pages = 0; before && pages < 10; pages++) {
    const page = await chats.historyPage({ ...target, watchId: "w2", before });
    expect(page?.gap).toBe(false);
    texts.unshift(...page!.entries.map(({ text }) => text));
    before = page!.history.before;
  }
  expect(texts).toEqual(items.map(({ item }) => item.text));
});

test("the peek of a closed Codex chat reads its last reply without opening the chat", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "peek me", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();

  const peek = driver().peek(target);
  const summary = await until(() => peek().summary, (read) => read.state !== "loading");
  expect(summary).toMatchObject({ state: "ready", reply: { text: "Reply to peek me\nSTATUS: DONE ok" } });
  // The reader runs no turns: it starts with no chat identity.
  expect(envFor.at(-1)).toBeUndefined();
  expect(envFor).toContain(target.agentId);
});

test("a new Codex chat lists Codex's models and Default's efforts before its first message", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const shown = await until(view, (current) => current.state === "ready" && !!current.availableModels);
  expect(store.conversations.get(target.agentId)?.delivered).toBe(0);
  expect(shown.availableModels!.map(({ id }) => id)).toEqual(["default", "gpt-a"]);
  expect(shown.selectedModel).toMatchObject({ id: "default", effortLevels: ["low", "max"] });
  // The effort row works under Default and under a chosen model.
  const set = (change: object) => store.write(() => chats.configure({ ...target, generation: view().generation, ...change } as
    Parameters<typeof chats.configure>[0])).receipt.status;
  expect(set({ effort: "max" })).toBe("applied");
  expect(set({ model: "gpt-a" })).toBe("applied");
  expect(set({ effort: "low" })).toBe("applied");
  expect(store.get("session", target.sessionId)?.chatSettings).toMatchObject({ model: "gpt-a", effort: "low" });
});

test("Open terminal: the plan resumes the thread in a terminal with the chat's identity, and the app server stops first", async () => {
  const { target, chats, view } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  store.write(() => chats.configure({ ...target, generation: view().generation, mode: "auto" }));
  const args = { ...target, generation: view().generation, grid: { cols: 80, rows: 24 } };
  const plan = chats.handoffPlan(args);
  if (typeof plan === "string") throw new Error(plan);
  expect(plan.argv).toEqual([process.execPath, "resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "--approve-for-me", "thread-1"]);
  expect(plan.cwd).toBe(root);
  expect(envFor.at(-1)).toBe(target.agentId);
  expect(await chats.prepareHandoff(args)).toEqual({ status: "applied" });
  expect((chats as unknown as { rooms: Map<string, { runtime?: unknown }> }).rooms.get(target.agentId)?.runtime).toBeUndefined();
});

test("the first message of a new Codex chat stays in its timeline when the chat loads", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  // The send comes before any view has loaded the chat, as a lane's opening message does.
  const attempt = store.write(() => chats.reserve({ ...target, generation: chats.view({ ...target, watchId: "w" }).generation,
    text: "opening message", effort: "default" }, crypto.randomUUID()));
  attempt.dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(chats.view({ ...target, watchId: "w" }).entries.map(({ role, text }) => [role, text])).toEqual([
    ["user", "opening message"], ["assistant", "Reply to opening message\nSTATUS: DONE ok"],
  ]);
});

test("a command still running when Stop ends the turn shows as failed, as a Claude row does", async () => {
  const { target, chats, view } = await running("hang sleep");
  await until(view, (shown) => shown.entries.some((entry) => entry.id === "tool:exec-sleep"));
  const turnId = store.conversations.get(target.agentId)!.turnId!;
  expect((await chats.interrupt({ ...target, generation: view().generation, turnId })).status).toBe("applied");
  expect(view().entries.find((entry) => entry.id === "tool:exec-sleep")?.tool?.status).toBe("failed");
});

test("a send keeps the mode it was accepted in, though the mode changes while the workspace check runs", async () => {
  let release = () => {};
  let hold = false;
  const { target, driver } = await chat(() => hold ? new Promise((resolve) => { release = () => resolve(true); }) : Promise.resolve(true));
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const setMode = (mode: "default" | "bypass") => store.write(() => store.put({ entity: "session",
    value: { ...store.get("session", target.sessionId)!, chatSettings: { mode } } }));
  setMode("default");
  const { generation } = await until(view, (shown) => shown.state === "ready");
  hold = true;
  store.write(() => chats.reserve({ ...target, generation, text: "first", effort: "default" }, crypto.randomUUID())).dispatch?.();
  setMode("bypass");
  await Bun.sleep(20);
  hold = false;
  release();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const originalProfile = launchedProfile();
  const next = view();
  store.write(() => chats.reserve({ ...target, generation: next.generation, text: "second", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.commandId, () => true);
  const starts = () => fakeRecords<{ permissions: string }>(join(dir, "fake-state.json"), "start");
  await until(starts, (all) => all.length === 2);
  expect(starts().map((start) => start.permissions)).toEqual([originalProfile, ":danger-full-access"]);
});

test("an approval whose command lost its authorization while the workspace check ran is not applied", async () => {
  let release = () => {};
  let hold = false;
  const { target, driver } = await chat(() => hold ? new Promise((resolve) => { release = () => resolve(true); }) : Promise.resolve(true));
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "approve this", effort: "default" }, crypto.randomUUID())).dispatch?.();
  const card = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
  let active = true;
  hold = true;
  const deciding = chats.decide({ ...target, generation: view().generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" }, () => active);
  active = false;
  hold = false;
  release();
  expect((await deciding).status).toBe("rejected");
  expect(view().approvals?.[0]?.id).toBe(card.id);
  expect(store.conversations.get(target.agentId)?.outcome).toBe("running");
});

test("Open terminal in a worktree Lanehouse made resumes with that worktree trusted for the run", async () => {
  const { target, chats, view } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const worktree = store.get("worktree", store.get("agent", target.agentId)!.worktreeId)!;
  store.write(() => store.put({ entity: "worktree", value: { ...worktree, origin: "lanehouse" } }));
  const plan = chats.handoffPlan({ ...target, generation: view().generation, grid: { cols: 80, rows: 24 } });
  if (typeof plan === "string") throw new Error(plan);
  expect(plan.argv).toEqual([process.execPath, "resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "-s", "workspace-write", "-a", "on-request", "-c", 'approvals_reviewer="user"',
    "-c", `projects={${JSON.stringify(worktree.root)}={trust_level="trusted"}}`, "thread-1"]);
});

test("a Codex lane's Open terminal never runs Full access, though its saved mode is bypass; a chat's still does", async () => {
  const { target, chats, view } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  // An older store, or a direct write: the chat's saved mode is Full access.
  store.write(() => store.put({ entity: "session",
    value: { ...store.get("session", target.sessionId)!, chatSettings: { mode: "bypass" } } }));
  const plan = () => {
    const made = chats.handoffPlan({ ...target, generation: view().generation, grid: { cols: 80, rows: 24 } });
    if (typeof made === "string") throw new Error(made);
    return made.argv;
  };
  // Not a lane: Full access is the user's own pick, and the terminal keeps it.
  expect(plan()).toEqual([process.execPath, "resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "--dangerously-bypass-approvals-and-sandbox", "thread-1"]);
  // A lane (a lead started it): Ask, the mode its turns run in.
  store.write(() => store.lanes.saveLink({ agentId: target.agentId, parentAgentId: null,
    projectId: store.get("session", target.sessionId)!.projectId, provider: "claude", role: "build", taskFile: null,
    startedAt: new Date().toISOString() }));
  expect(plan()).toEqual([process.execPath, "resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "-s", "workspace-write", "-a", "on-request", "-c", 'approvals_reviewer="user"', "thread-1"]);
});

// The launch arguments of each chat's app server; the peek reader (no thread, no turn) has none.
const chatLaunches = () => fakeRecords<string[]>(join(dir, "fake-state.json"), "launch").filter((argv) => argv.length);

// The chat profile (Ask, Auto) of the last chat app server launched, from its `default_permissions` option.
function launchedProfile(kind: "chat" | "plan" = "chat") {
  const argv = chatLaunches().at(-1) ?? [];
  const chat = /^default_permissions="(lanehouse-[0-9a-f]{16})"$/u.exec(argv.find((part) => part.startsWith("default_permissions=")) ?? "")?.[1];
  if (!chat) throw new Error(`no Lanehouse profile in ${JSON.stringify(argv)}`);
  return kind === "chat" ? chat : chat.replace("lanehouse-", "lanehouse-plan-");
}

test.each([
  ["plan", { approvalPolicy: "on-request", approvalsReviewer: "user" }, "plan"],
  ["default", { approvalPolicy: "on-request", approvalsReviewer: "user" }, "chat"],
  ["auto", { approvalPolicy: "on-request", approvalsReviewer: "auto_review" }, "chat"],
  ["bypass", { approvalPolicy: "never", approvalsReviewer: "user" }, ":danger-full-access"],
] as const)("a turn in %s mode reaches the app server with that mode's profile and approvals", async (mode, fields, profile) => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  store.write(() => store.put({ entity: "session", value: { ...store.get("session", target.sessionId)!, chatSettings: { mode } } }));
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const starts = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "start");
  expect(starts).toHaveLength(1);
  const permissions = profile === "chat" || profile === "plan" ? launchedProfile(profile) : profile;
  expect(starts[0]).toEqual({ ...fields, permissions });
  // A profile replaces the legacy sandbox fields, which Codex refuses alongside one.
  expect(starts[0]).not.toHaveProperty("sandboxPolicy");
  const threads = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "thread");
  expect(threads).toMatchObject([{ method: "thread/start", cwd: root, permissions }]);
  expect(threads[0]).not.toHaveProperty("sandbox");
});

test("a Codex chat's app server starts in the Lanehouse profile, MCP off, no login shell, the env allowlist", async () => {
  const { target } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(isolationFor).toEqual([root]);
  const [argv, ...more] = chatLaunches();
  expect(more).toEqual([]);
  const chat = launchedProfile();
  const plan = launchedProfile("plan");
  expect(argv).toEqual([
    "-c", `default_permissions="${chat}"`,
    "-c", `permissions.${chat}.filesystem={":root"="read", ":project_roots"={"."="write"}, ":tmpdir"="write", ":slash_tmp"="write", ` +
      `"/home/u/.lanehouse-pilot"="deny", "/home/u/.ssh"="deny"}`,
    "-c", `permissions.${chat}.network={enabled=false}`,
    "-c", `permissions.${plan}.filesystem={":root"="read", "/home/u/.lanehouse-pilot"="deny", "/home/u/.ssh"="deny"}`,
    "-c", `permissions.${plan}.network={enabled=false}`,
    "-c", "allow_login_shell=false",
    "-c", `shell_environment_policy.inherit="all"`,
    "-c", "shell_environment_policy.ignore_default_excludes=true",
    "-c", "shell_environment_policy.experimental_use_profile=false",
    "-c", `shell_environment_policy.include_only=[${CODEX_SHELL_ENV.map((name) => `"${name}"`).join(", ")}]`,
    "-c", `mcp_servers.node_repl={enabled=false, command="false"}`,
    "--disable", "shell_snapshot", "--disable", "apps",
  ]);
});

test("a resumed thread names the new app server's profile, never the old one's", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "one", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const before = launchedProfile();
  await first.close();
  const second = driver();
  const next = await until(() => second.view({ ...target, watchId: "w2" }), (shown) => shown.state === "ready");
  store.write(() => second.reserve({ ...target, generation: next.generation, text: "two", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => fakeRecords(join(dir, "fake-state.json"), "start"), (all) => all.length === 2);
  const after = launchedProfile();
  expect(after).not.toBe(before);
  const threads = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "thread");
  expect(threads.map(({ method, permissions }) => [method, permissions])).toEqual([["thread/start", before], ["thread/resume", after]]);
  expect(threads[1]).not.toHaveProperty("sandbox");
});

test("a chat whose isolation cannot be read starts no app server and its message fails", async () => {
  isolation = () => { throw new Error("Lanehouse could not read /x/config.toml to turn off its MCP servers"); };
  const { target } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => !!outcome && outcome !== "running");
  expect(store.conversations.get(target.agentId)?.outcome).not.toBe("completed");
  // The transcript reader (FAKE_WHO "reader") may start for the room's model list and history whenever the view asks:
  // it runs no thread and no command, so it is not a chat and needs no isolation. Whether it has started by now is
  // timing (CI started it, the Mac did not), so only the chat's own app server is checked: it never started.
  expect(fakeRecords<string>(join(dir, "fake-state.json"), "init").filter((who) => who !== "reader")).toEqual([]);
  expect(chatLaunches()).toEqual([]);
});

test("a chat whose app server failed to initialize starts a fresh one for the next message", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  await Bun.write(join(dir, "init-fail"), "");
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "first", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => !!outcome && outcome !== "running");
  expect(store.conversations.get(target.agentId)?.outcome).not.toBe("completed");
  await rm(join(dir, "init-fail"));
  const next = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation: next.generation, text: "second", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
});

test("a peek reader that failed to initialize is replaced on the next peek", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "peek me", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  const reader = driver();
  await Bun.write(join(dir, "init-fail"), "");
  const failed = reader.peek(target);
  expect((await until(() => failed().summary, (read) => read.state !== "loading")).state).not.toBe("ready");
  await rm(join(dir, "init-fail"));
  const again = reader.peek(target);
  expect(await until(() => again().summary, (read) => read.state !== "loading"))
    .toMatchObject({ state: "ready", reply: { text: "Reply to peek me\nSTATUS: DONE ok" } });
});

test("a saved chat whose app server fails to start after a restart loads again on a new watch", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  // After the restart the first watch finds Codex failing; the same watch stays in error.
  await Bun.write(join(dir, "init-fail"), "");
  const restarted = driver();
  await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "error");
  await rm(join(dir, "init-fail"));
  await Bun.sleep(50);
  expect(restarted.view({ ...target, watchId: "w1" }).state).toBe("error");
  // A new watch (the browser reopening the chat) tries again, and the chat loads with its history.
  const view = await until(() => restarted.view({ ...target, watchId: "w2" }), (shown) => shown.state === "ready");
  expect(view.entries.map(({ text }) => text)).toContain("Reply to hello\nSTATUS: DONE ok");
});

// A failed history load is tried again by a new watch, or by a send; never by the same watches'
// repeated polls.
async function savedChatFailing() {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  await Bun.write(join(dir, "init-fail"), "");
  return { target, restarted: driver() };
}
// The chat's own app server starts (not the model and peek reader's, which has no identity).
const inits = () => fakeRecords<string | null>(join(dir, "fake-state.json"), "init").filter((who) => who !== "reader").length;

test("the watches that saw a load fail do not try again on every poll", async () => {
  const { target, restarted } = await savedChatFailing();
  const start = inits();
  await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "error");
  await until(() => restarted.view({ ...target, watchId: "w2" }), (shown) => shown.state === "error");
  // Once the two watches' own attempts have settled, their repeated polls start no app server. The new watch w2
  // started a load and cleared the failure; w1 (not new, so it starts nothing) offers a retry again only once that
  // load has failed.
  await until(() => restarted.view({ ...target, watchId: "w1" }).canRetry, Boolean);
  const before = inits();
  expect(before).toBe(start + 2);
  for (let i = 0; i < 8; i++) {
    restarted.view({ ...target, watchId: i % 2 ? "w1" : "w2" });
    await Bun.sleep(20);
  }
  expect(inits()).toBe(before);
});

test("a load that failed with no watch open is tried again by the first watch", async () => {
  const { target, restarted } = await savedChatFailing();
  expect(await restarted.lastReply(target)).toBeUndefined();
  await rm(join(dir, "init-fail"));
  const view = await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "ready");
  expect(view.entries.map(({ text }) => text)).toContain("Reply to hello\nSTATUS: DONE ok");
});

test("a send tries a failed load again", async () => {
  const { target, restarted } = await savedChatFailing();
  const failed = await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "error");
  await rm(join(dir, "init-fail"));
  const attempt = store.write(() => restarted.reserve({ ...target, generation: failed.generation, text: "again", effort: "default" },
    crypto.randomUUID()));
  expect(attempt.receipt.status).toBe("accepted");
  attempt.dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
});

test("a watch that ended is new again when it comes back, so it tries a failed load again", async () => {
  const { target, restarted } = await savedChatFailing();
  await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "error");
  restarted.unwatch({ ...target, watchId: "w1" });
  await rm(join(dir, "init-fail"));
  await until(() => restarted.view({ ...target, watchId: "w1" }), (shown) => shown.state === "ready");
});
