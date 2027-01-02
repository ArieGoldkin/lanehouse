import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { EffortLevel, SentEffort } from "../../../packages/contracts/src/index.ts";
import { projectChats } from "../../web/src/chats/model.ts";
import { visibleReviewText } from "../src/agents/claude/approvals.ts";
import { CODEX_SHELL_ENV } from "../src/agents/codex/options.ts";
import { CodexChats } from "../src/agents/codex/runtime.ts";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { reportPromptId } from "../src/lanes/report-prompt.ts";
import { StateStore } from "../src/store.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { command } from "./wire-client.ts";

const FAKE = `${import.meta.dir}/fake-app-server.ts`;
let dir: string;
let root: string;
let stateDir: string;
let store: StateStore;
const open: CodexChats[] = [];
// The agent each app server's env was asked for (undefined: no identity).
const envFor: (string | undefined)[] = [];
beforeEach(async () => {
  envFor.length = 0;
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-chat-")));
  root = await mkdtemp(join(dir, "workspace-"));
  stateDir = await mkdtemp(join(dir, "state-"));
  store = new StateStore(stateDir);
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((chats) => chats.close()));
  await rm(dir, { recursive: true, force: true });
});

// A chat row made the usual way; the Codex driver runs it.
async function chat(verify: () => Promise<boolean> = async () => true, title?: string, nativePlan = false) {
  const service = new CommandService(store, new HolderProjection(store), crypto.randomUUID(), { claude: new FakeClaude(), claudeChatDefaults: {} });
  const { result } = await service.run(command("session.open", { projectRoot: root, profile: "conversation", title }),
    { canControl: () => false });
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  const agent = store.get("agent", target.agentId)!;
  const driver = (clock = new FakeClock(), supported = () => true) => {
    const chats = new CodexChats(store, clock, () => ({ agent, cwd: root }), verify, {
      command: process.execPath, args: [FAKE], supported, nativePlan: () => nativePlan, modeList: () => nativePlan,
      env: (agentId) => (envFor.push(agentId), { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE: join(dir, "fake-state.json"),
        FAKE_INIT_FAIL: join(dir, "init-fail"), FAKE_INIT_DELAY: join(dir, "init-delay"),
        FAKE_MODELS: join(dir, "models.json"), FAKE_CONFIG: join(dir, "config.json"), FAKE_WHO: agentId ?? "reader" }),
    });
    open.push(chats);
    return chats;
  };
  return { target, driver };
}

async function until<T>(read: () => T, ok: (value: T) => boolean, tries = 300) {
  for (let i = 0; i < tries; i++) {
    const value = read();
    if (ok(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`timed out; last ${JSON.stringify(read())}`);
}

const signedOut = { state: "signed_out", label: "Codex signed out", hint: expect.stringContaining("codex login") } as const;
const fakeState = () => join(dir, "fake-state.json");
const setAccount = (reply: object) => writeFile(`${fakeState()}.account`, JSON.stringify(reply));
const logOut = () => setAccount({ result: { account: null, requiresOpenaiAuth: true } });
const logIn = (account: object | null = { type: "apiKey" }) =>
  setAccount({ result: { account, requiresOpenaiAuth: account !== null } });
const accountReads = () => fakeRecords(fakeState(), "account").length;
const say = (chats: CodexChats, target: { agentId: string; sessionId: string }, generation: string, text: string) =>
  store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID())).dispatch?.();
const nativeStarts = () => fakeRecords(fakeState(), "start").length;

async function propose(text = "Plan a garden", verify?: () => Promise<boolean>) {
  const { target, driver } = await chat(verify, undefined, true);
  const agent = store.get("agent", target.agentId)!;
  store.write(() => store.put({ entity: "agent", value: { ...agent, profile: "codex-chat" } }));
  let chats = driver();
  const view = (watchId = "first") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.state === "ready");
  const pick = (mode: "plan" | "acceptEdits" | "auto" | "bypass") => {
    const made = store.write(() => chats.configure({ ...target, generation: view().generation, mode }));
    expect(made.receipt.status).toBe("applied");
    made.dispatch?.();
  };
  pick("acceptEdits");
  pick("plan");
  say(chats, target, generation, text);
  const ended = await until(view, (v) => !!v.turn && v.turn.outcome !== "running");
  const card = ended.approvals?.[0];
  const decision = () => ({ ...target, generation: view().generation, requestId: card!.id, revision: card!.revision });
  return { target, view, pick, ended, decision, get chats() { return chats; },
    async restart(change?: () => Promise<void>) {
      await chats.close();
      await change?.();
      chats = driver();
      await chats.recover();
      return until(view, (v) => v.state === "ready");
    } };
}

test("Codex retries a failed mode list on the next server even with models cached", async () => {
  const { target, driver } = await chat(undefined, undefined, true);
  const chats = driver();
  const failure = fakeState() + ".modes-fail";
  await writeFile(failure, "");
  await until(() => chats.listedModels(), Boolean);
  expect(fakeRecords(fakeState(), "modes")).toHaveLength(1);
  expect(chats.unavailableModes).toBeUndefined();
  await rm(failure);
  const view = () => chats.view({ ...target, watchId: "models" });
  const { generation } = await until(view, (v) => v.state === "ready");
  say(chats, target, generation, "Count the herbs");
  await until(view, (v) => v.turn?.outcome === "completed");
  expect(fakeRecords(fakeState(), "modes")).toHaveLength(2);
  expect(chats.unavailableModes).toEqual(["Explore"]);
});

test("Codex plan markers preserve emoji and line breaks and name each rejected code point", () => {
  const kept = "👩‍💻 ⚠️\t\r\n";
  expect(visibleReviewText(kept + "\r\u202E\u{E0001}a\u0301\u0302\u0303\u0304"))
    .toBe(kept + "[U+000D][U+202E][U+E0001]a[U+0301][U+0302][U+0303][U+0304]");
});

test.each(["live", "restored"])("a %s Codex plan shows invisible characters around nested backticks", async (state) => {
  const p = await propose("Plan a garden invisible");
  const shown = state === "live" ? p.ended : await p.restart();
  const visible = "(name) => `[U+200B]``Goodbye ${name}``[U+200B]`";
  expect(shown.approvals?.[0]).toMatchObject({ reviewable: true,
    summary: { kind: "plan", plan: { excerpt: visible, units: visible.length } } });
  const target = p.decision();
  const detail = await p.chats.approvalDetail({ ...target, type: "chat.approval.detail", watchId: shown.watchId, field: "plan", offset: 0 });
  expect(detail?.approvalDetail).toMatchObject({ state: "ready", text: visible });
  expect((await p.chats.decide({ ...target, decision: "allow_once" })).status).toBe("applied");
  await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(fakeRecords(fakeState(), "collaboration").at(-1)).toMatchObject({ text: "Implement the plan." });
});

test("an oversized Codex plan remains in history and cannot be approved", async () => {
  const p = await propose("Plan a garden oversized");
  expect(p.ended.approvals?.[0]).toMatchObject({ tool: "Proposed plan", reviewable: false, cause: "too_large", actions: ["deny"] });
  expect(p.ended.entries.some(({ text }) => text.includes("A large garden"))).toBe(true);
  expect((await p.chats.decide({ ...p.decision(), decision: "allow_once" })).code).toBe("INVALID_COMMAND");
  expect(nativeStarts()).toBe(1);
});

test("finished Codex plan survives restart, pages the same text, and two pages start one implementation", async () => {
  const p = await propose("Plan a garden long");
  expect(p.ended).toMatchObject({ status: { value: "waiting_approval" }, turn: { outcome: "completed" },
    settings: { mode: "acceptEdits" }, approvals: [{ reviewable: true, summary: { kind: "plan" } }] });
  expect(p.view("second").activeRequestId).toBe(p.ended.activeRequestId);
  expect(p.ended.entries.some(({ text }) => text.includes("A small garden"))).toBe(false);
  expect(JSON.stringify(store.snapshot())).not.toContain("A small garden");
  expect(p.chats.laneApprovals(p.target)[0]?.body.tool).toBe("ExitPlanMode");
  p.pick("auto");
  expect(p.view().settings?.mode).toBe("auto");
  expect(store.get("session", p.target.sessionId)?.chatSettings?.mode).toBe("plan");
  const old = p.decision();
  const restored = await p.restart();
  expect(restored.activeRequestId).toBe(old.requestId);
  expect(restored.settings?.mode).toBe("auto");
  expect((await p.chats.decide({ ...old, decision: "allow_once" })).code).toBe("STALE_REQUEST");
  const target = p.decision();
  const detail = await p.chats.approvalDetail({ ...target, type: "chat.approval.detail", watchId: restored.watchId, field: "plan", offset: 0 });
  expect(detail?.approvalDetail).toMatchObject({ state: "ready", text: expect.stringContaining("A small garden"), nextOffset: expect.any(Number) });
  const results = await Promise.all(["allow_once", "deny"].map((decision) =>
    p.chats.decide({ ...target, decision: decision as "allow_once" | "deny" })));
  expect(results.map((r) => r.code ?? r.status)).toEqual(["applied", "STALE_REQUEST"]);
  const shown = await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(shown.approvals).toBeUndefined();
  expect(shown.entries.filter(({ text }) => text.includes("A small garden"))).toHaveLength(1);
  expect(shown.entries.filter(({ role }) => role === "user").at(-1)?.text).toBe("Implement the plan.");
  expect(fakeRecords(fakeState(), "start")).toMatchObject([{ sandboxPolicy: { type: "readOnly" } },
    { sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "auto_review" }]);
  expect(store.planReturn(p.target.sessionId)).toBeUndefined();
  expect((await p.restart()).approvals).toBeUndefined();
});

test("Keep planning sends feedback once and clears the picked mode, writing retires the new plan", async () => {
  const p = await propose();
  expect(p.ended.approvals).toHaveLength(1);
  const old = p.decision();
  p.pick("bypass");
  expect((await p.chats.decide({ ...old, decision: "deny", reason: "  Add mint  " })).status).toBe("applied");
  const next = await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(next.approvals?.[0]?.id).toBeDefined();
  expect(next.activeRequestId).not.toBe(old.requestId);
  expect(next.settings?.mode).toBe("acceptEdits");
  expect(next.entries.filter(({ role }) => role === "user").at(-1)?.text).toBe("Keep planning.\n\nAdd mint");
  expect(fakeRecords(fakeState(), "start")).toMatchObject([{ sandboxPolicy: { type: "readOnly" } }, { sandboxPolicy: { type: "readOnly" } }]);
  const target = { ...old, requestId: next.activeRequestId! };
  say(p.chats, p.target, next.generation, "What about the shade?");
  expect(p.view().approvals).toBeUndefined();
  expect((await p.chats.decide({ ...target, decision: "allow_once" })).code).toBe("STALE_REQUEST");
  await until(p.view, (v) => v.turn?.outcome === "completed");
  expect((await p.restart()).approvals).toBeUndefined();
});

test.each(["missing", "advanced"])("a saved plan is no longer actionable when history is %s", async (change) => {
  const p = await propose();
  expect(p.ended.activeRequestId).toBeDefined();
  const shown = await p.restart(async () => {
    const history = await Bun.file(fakeState()).json() as { items: object[] };
    if (change === "missing") history.items.pop();
    else history.items.push({ turnId: "external", item: { type: "userMessage", id: "later", content: [{ text: "later" }] } });
    await writeFile(fakeState(), JSON.stringify(history));
  });
  expect(shown.approvals).toBeUndefined();
  expect(shown.status.value).toBe("ready");
  expect(store.get("request", p.ended.activeRequestId!)).toBeUndefined();
});

test("a failed planning turn leaves history without an approval", async () => {
  const p = await propose("Plan a garden failed");
  expect(p.ended.approvals).toBeUndefined();
  expect(p.ended.entries.at(-1)?.text).toContain("A small garden");
});

test("a signed-out reading during output holds both queued prompts until a fresh check finds login", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "hang");
  await until(view, (v) => v.turn?.delivered === true);
  for (const text of ["first held", "second held"]) {
    expect(chats.enqueue({ ...target, generation, text, effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  }
  const result = { account: null, requiresOpenaiAuth: true };
  await setAccount({ result });
  await until(() => view("sign-out"), (v) => v.auth?.state === "signed_out");
  await setAccount({ result, streamTurn: true });
  const streaming = await until(() => view("stream"), (v) => v.entries.some(({ text }) => text === "Still replying"));
  expect(streaming.auth).toEqual(signedOut);

  const reads = accountReads();
  await setAccount({ result, finishTurn: true });
  view("finish");
  await until(accountReads, (n) => n === reads + 2);
  expect(view()).toMatchObject({ auth: signedOut, turn: { outcome: "completed" },
    queue: { paused: true, items: [{ preview: "first held" }, { preview: "second held" }] } });
  expect(nativeStarts()).toBe(1);

  expect(await chats.laneSignedOut(target)).toBe(true);
  await logIn();
  const recovered = await until(() => view("login"), (v) => v.turn?.outcome === "completed" && !v.queue);
  expect(recovered.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual(["hang", "first held", "second held"]);
  expect(nativeStarts()).toBe(3);
});

test("sign-out during thread startup holds the queue until sign-in without starting a native turn", async () => {
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, atThreadStart: true });
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.state === "ready");
  say(chats, target, generation, "draft for later");
  expect(chats.enqueue({ ...target, generation, text: "held during startup", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  const refused = await until(view, (v) => !!v.turn && v.turn.outcome !== "running");
  expect(refused.turn?.outcome).toBe("failed");
  expect(refused.auth).toEqual(signedOut);
  expect(refused.entries).toEqual([]);
  expect(refused.queue).toMatchObject({ paused: true, items: [{ preview: "held during startup" }] });
  expect(nativeStarts()).toBe(0);
  await logIn();
  await until(() => chats.view({ ...target, watchId: "sign-in" }),
    (v) => v.entries.some(({ text }) => text.startsWith("Reply to held during startup")));
  expect(nativeStarts()).toBe(1);
});

async function authPausedQueue() {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "hang");
  await until(view, (v) => v.turn?.delivered === true);
  expect(chats.enqueue({ ...target, generation, text: "held", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  await setAccount({ result: { account: { type: "apiKey" }, requiresOpenaiAuth: true }, failTurn: true });
  view("401");
  expect((await until(view, (v) => v.turn?.outcome === "failed")).queue?.paused).toBe(true);
  return { target, chats, view, generation };
}

test("a non-auth failure after sign-in keeps the queue paused until Resume", async () => {
  const { target, chats, view, generation } = await authPausedQueue();
  await logIn({ type: "chatgpt" });
  say(chats, target, generation, "quota denied");
  const failed = await until(view, (v) => !!v.usageLimit && v.turn?.outcome !== "running");
  const head = failed.queue?.items[0];
  expect(failed.queue).toMatchObject({ paused: true, items: [{ preview: "held" }] });
  expect(nativeStarts()).toBe(2);
  expect(chats.resumeQueue({ ...target, itemId: head!.id, effort: "default" }).status).toBe("applied");
  await until(view, (v) => v.entries.some(({ text }) => text.startsWith("Reply to held")));
  expect(nativeStarts()).toBe(3);
});

test("an interrupted completion after an auth error keeps the held queue paused on sign-in", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "login interrupted");
  expect(chats.enqueue({ ...target, generation, text: "held after interrupt", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  const interrupted = await until(view, (v) => v.turn?.outcome === "cancelled" && v.auth?.state === "signed_out");
  const itemId = interrupted.queue!.items[0]!.id;
  await logIn({ type: "chatgpt" });
  const recovered = await until(() => view("sign-in"), (v) => v.auth?.state === "signed_in");
  expect(recovered.queue).toMatchObject({ paused: true, items: [{ id: itemId, preview: "held after interrupt" }] });
  expect(nativeStarts()).toBe(1);
  expect(chats.resumeQueue({ ...target, itemId, effort: "default" }).status).toBe("applied");
  await until(view, (v) => v.entries.some(({ text }) => text.startsWith("Reply to held after interrupt")));
  expect(nativeStarts()).toBe(2);
});

test.each([
  ["server exit", "quota fixture workspace lost", true],
  ["turn start rejection", "reject turn start", false],
] as const)("%s after sign-in keeps the queue paused on a fresh watch until Resume", async (_failure, text, lost) => {
  const { target, chats, view, generation } = await authPausedQueue();
  await logIn({ type: "chatgpt" });
  say(chats, target, generation, text);
  const failed = await until(view, (v) => v.turn?.outcome === "failed" && (!lost || v.generation !== generation));
  const itemId = failed.queue!.items[0]!.id;
  const reads = accountReads();
  const reloaded = await until(() => view("reload"), (v) =>
    v.state === "ready" && v.auth?.state === "signed_in" && accountReads() > reads);
  expect(reloaded.queue).toMatchObject({ paused: true, items: [{ id: itemId, preview: "held" }] });
  expect(nativeStarts()).toBe(2);
  expect(chats.resumeQueue({ ...target, itemId, effort: "default" }).status).toBe("applied");
  await until(view, (v) => v.entries.some(({ text }) => text.startsWith("Reply to held")));
  expect(nativeStarts()).toBe(3);
});

test("an account notice burst during a check schedules just one more read", async () => {
  await setAccount({ result: { account: { type: "apiKey" }, requiresOpenaiAuth: true }, notify: true });
  const { target, driver } = await chat();
  const chats = driver();
  await until(() => chats.view({ ...target, watchId: "w" }), (v) => v.auth?.state === "signed_in");
  await until(accountReads, (n) => n >= 2);
  // The fixture issues a notice before each answer, including this follow-up.
  expect(accountReads()).toBe(2);
});

test("a waiter uses a replacement check's sign-out result even after it settles", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "hang");
  await until(view, (v) => v.turn?.delivered === true);
  await logOut();
  await until(() => view("sign-out"), (v) => v.auth?.state === "signed_out");
  const reads = accountReads();
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, finishTurn: true, finishDelay: 150 });
  expect(await chats.laneSignedOut(target)).toBe(true);
  expect(view().turn?.outcome).toBe("completed");
  expect(view().auth).toEqual(signedOut);
  expect(accountReads()).toBe(reads + 2);
});

test("the app-server unauthorized enum shows sign-in and hides provider details", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "login unauthorized");
  const failed = await until(view, (v) => v.turn?.outcome === "failed");
  expect(failed.auth).toEqual(signedOut);
  expect(JSON.stringify(failed.entries)).not.toMatch(/invalid_api_key|\[key\]|\[address\]|\[request\]/u);
});

test("Stop cancels automatic resume of a queue already held by a 401", async () => {
  const { target, chats, view, generation } = await authPausedQueue();
  await logIn();
  say(chats, target, generation, "hang again");
  const running = await until(view, (v) => v.turn?.delivered === true && v.turn.outcome === "running");
  expect(await chats.interrupt({ ...target, generation, turnId: running.turn!.id }, true)).toMatchObject({ status: "applied" });
  await logIn({ type: "chatgpt" });
  const recovered = await until(() => view("after-stop"), (v) => v.auth?.state === "signed_in");
  expect(recovered.queue).toMatchObject({ paused: true, items: [{ preview: "held" }] });
  expect(nativeStarts()).toBe(2);
});

test("model output clears a 401 banner and allows queueing before the reply finishes", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "login expired at completion");
  expect((await until(view, (v) => v.turn?.outcome === "failed")).auth).toEqual(signedOut);
  say(chats, target, generation, "hang stream");
  const streaming = await until(view, (v) => v.entries.some(({ text }) => text === "Half a reply"));
  expect(streaming.auth?.state).toBe("signed_in");
  expect(streaming.turn?.outcome).toBe("running");
  expect(chats.enqueue({ ...target, generation, text: "next", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
});

test("the first model output opens a queue that a 401 had paused", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "hang");
  await until(view, (v) => v.turn?.delivered === true);
  expect(chats.enqueue({ ...target, generation, text: "held", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  await setAccount({ result: { account: { type: "apiKey" }, requiresOpenaiAuth: true }, failTurn: true });
  view("new");
  expect((await until(view, (v) => v.turn?.outcome === "failed")).queue?.paused).toBe(true);
  await logIn();
  say(chats, target, generation, "hang stream");
  const recovered = await until(view, (v) => v.entries.some(({ text }) => text === "Half a reply"));
  expect(recovered.queue?.items.map(({ preview }) => preview)).toEqual(["held"]);
  expect(recovered.queue?.paused).toBeUndefined();
});

test("cold history and a send do not wait for an unanswered account read", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "remember");
  await until(view, (v) => v.turn?.outcome === "completed");
  await chats.close();
  await setAccount({ silent: true });
  const cold = driver(new FakeClock(), () => false);
  expect((await cold.lastReply(target))?.text).toContain("Reply to remember");
  const reopened = driver();
  await cold.close();
  const read = () => reopened.view({ ...target, watchId: "cold" });
  const opening = await until(read, (v) => v.state === "ready", 160);
  say(reopened, target, opening.generation, "quick");
  const sent = await until(read, (v) => v.entries.some(({ text }) => text.startsWith("Reply to quick")), 160);
  expect(sent.auth?.state).toBe("signed_in");
});

test("a late account read and an unavailable check cannot override model output", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, delay: 750 });
  const before = accountReads();
  chats.view({ ...target, watchId: "new" });
  await until(accountReads, (n) => n > before);
  say(chats, target, generation, "confirmed reply");
  await until(view, (v) => v.turn?.outcome === "completed");
  expect(view().entries.some(({ text }) => text.startsWith("Reply to confirmed reply"))).toBe(true);
  await Bun.sleep(800);
  expect(view().auth?.state).toBe("signed_in");
});

test("a signed-out retry reads again instead of waiting for a poll from before login", async () => {
  await logOut();
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.state === "ready" && v.auth?.state === "signed_out");
  const before = accountReads();
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, delay: 750 });
  clock.advance(10_000);
  view();
  await until(accountReads, (n) => n > before);
  await logIn();
  say(chats, target, generation, "after login");
  const sent = await until(view, (v) => v.turn?.outcome === "completed");
  expect(sent.entries.some(({ text }) => text.startsWith("Reply to after login"))).toBe(true);
  await Bun.sleep(800);
  expect(view().auth?.state).toBe("signed_in");
});

test("an unknown account after 401 becomes the baseline, and a different account of that type recovers", async () => {
  await setAccount({ error: { code: -32603, message: "workspace routing discovery timed out" } });
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "unavailable");
  say(chats, target, generation, "login expired");
  await until(view, (v) => v.turn?.outcome === "failed");
  await logIn({ type: "chatgpt", email: "first@example.test" });
  clock.advance(10_000);
  view();
  await Bun.sleep(150);
  expect(view().auth).toEqual(signedOut);
  await logIn({ type: "chatgpt", email: "second@example.test" });
  clock.advance(10_000);
  expect((await until(view, (v) => v.auth?.state === "signed_in")).auth?.label).toBe("Codex signed in");
});

test("no-login providers keep a safe ordinary 401 notice and other errors retain their text", async () => {
  await logIn(null);
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "login expired");
  const refused = await until(view, (v) => v.turn?.outcome === "failed");
  expect(refused.auth?.state).toBe("signed_in");
  expect(refused.entries.some(({ text }) => text === "Codex reported an authentication error while replying.")).toBe(true);
  expect(JSON.stringify(refused.entries)).not.toMatch(/invalid_api_key|\[key\]|\[address\]|\[request\]/u);
  say(chats, target, generation, "refused model");
  await until(view, (v) => v.entries.some(({ text }) => text === "Codex reported an error: This model is unavailable"));
});

test("an account notification checks sign-out and a completed turn rechecks it", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  const initialReads = accountReads();
  say(chats, target, generation, "account changed");
  await until(view, (v) => v.turn?.delivered === true && accountReads() > initialReads);
  await logOut();
  await until(view, (v) => v.turn?.delivered === true && v.auth?.state === "signed_out");
  const before = accountReads();
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, finishTurn: true });
  view("new");
  await until(accountReads, (n) => n >= before + 2);
  expect(view().turn?.outcome).toBe("completed");
  expect((await until(view, (v) => v.auth?.state === "signed_out")).auth).toEqual(signedOut);
});

test.each(["pending Stop", "paused queue"])("login recovery respects a %s", async (reason) => {
  let stopGate: Promise<void> | undefined;
  const { target, driver } = await chat(async () => { await stopGate; return true; });
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "hang");
  const running = await until(view, (v) => v.turn?.delivered === true);
  expect(chats.enqueue({ ...target, generation, text: "stays queued", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  const gate = Promise.withResolvers<void>();
  if (reason === "pending Stop") stopGate = gate.promise;
  const stop = chats.interrupt({ ...target, generation, turnId: running.turn!.id }, true);
  if (reason === "paused queue") {
    await stop;
    say(chats, target, view().generation, "hang again");
    await until(view, (v) => v.turn?.delivered === true && v.turn.id !== running.turn?.id);
  }
  try {
    await setAccount({ result: { account: null, requiresOpenaiAuth: true }, failTurn: true });
    view("new");
    await until(view, (v) => v.turn?.outcome === "failed" && v.auth?.state === "signed_out");
  } finally { gate.resolve(); }
  await stop;
  await logIn({ type: "chatgpt" });
  clock.advance(10_000);
  const recovered = await until(view, (v) => v.auth?.state === "signed_in");
  expect(recovered.queue).toMatchObject({ paused: true, items: [{ preview: "stays queued" }] });
});

test("a new watch retains the page while a send restarts its app server", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  say(chats, target, generation, "quota fixture workspace lost");
  const lost = await until(view, (v) => v.turn?.outcome === "failed" && v.generation !== generation);
  await writeFile(join(dir, "init-delay"), "");
  const before = inits();
  say(chats, target, lost.generation, "hang stream");
  await until(inits, (n) => n > before);
  expect(view("new").state).toBe("ready");
  const shown = await until(view, (v) => v.entries.some(({ text }) => text === "Half a reply"));
  expect(shown.state).toBe("ready");
  expect(inits()).toBe(before + 1);
});

test("an exited server's unanswered check does not overwrite auth, and a new watch reloads the room", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in");
  await setAccount({ silent: true });
  say(chats, target, generation, "quota fixture workspace lost");
  const lost = await until(view, (v) => v.turn?.outcome === "failed" && v.generation !== generation);
  expect(lost.auth?.state).toBe("signed_in");
  const before = inits();
  await logOut();
  const reloaded = await until(() => view("new"), (v) => v.state === "ready" && v.auth?.state === "signed_out");
  expect(reloaded.entries.some(({ text }) => text === "quota fixture workspace lost")).toBe(true);
  expect(inits()).toBe(before + 1);
});

test("a missing account method stays optional when opening or sending", async () => {
  await setAccount({ error: { code: -32601, message: "Method not found" } });
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.state === "ready");
  say(chats, target, generation, "continue");
  expect((await until(view, (v) => v.turn?.outcome === "completed")).auth?.state).toBe("signed_in");
  view("new");
  expect(accountReads()).toBe(1);
});

test("a new Codex chat reports that the app server requires sign-in", async () => {
  await logOut();
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const opened = await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "signed_out");
  expect(opened.auth).toEqual(signedOut);
  store.write(() => chats.reserve({ ...target, generation: opened.generation, text: "draft", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  const refused = await until(view, (shown) => shown.turn?.outcome === "failed");
  expect(refused.entries).toEqual([]);
  expect(refused.queue).toBeUndefined();
  expect(fakeRecords(fakeState(), "start")).toHaveLength(0);
});

test("closing a Codex chat during workspace verification leaves no chat app server", async () => {
  const verifying = Promise.withResolvers<void>();
  const checked = Promise.withResolvers<void>();
  const { target, driver } = await chat(async () => {
    verifying.resolve();
    await checked.promise;
    return true;
  });
  const chats = driver();
  chats.view({ ...target, watchId: "w" });
  await verifying.promise;
  await chats.forget(target.sessionId);
  checked.resolve();
  await Bun.sleep(10);
  expect(envFor).not.toContain(target.agentId);
});

test("opening an empty Codex chat with an unsupported app server starts no process", async () => {
  const { target, driver } = await chat();
  const chats = driver(new FakeClock(), () => false);
  await until(() => chats.view({ ...target, watchId: "w" }), (shown) => shown.state !== "loading");
  expect(envFor).toEqual([]);
});

test("an open Codex chat notices when its account signs out", async () => {
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "signed_in");
  await logOut();
  await until(() => view("reload").auth, (auth) => auth?.state === "signed_out");
  expect(view().auth).toEqual(signedOut);
  const reads = accountReads();
  await logIn();
  clock.advance(9999);
  expect(view().auth).toEqual(signedOut);
  expect(accountReads()).toBe(reads);
  clock.advance(1);
  await until(view, (shown) => shown.auth?.state === "signed_in");
  expect(accountReads()).toBe(reads + 1);
});

test("reading a signed-out Codex lane without a browser watch does not poll its account", async () => {
  await logOut();
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: target.agentId });
  await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "signed_out");
  const reads = accountReads();
  await logIn();
  clock.advance(10_000);
  view();
  await Bun.sleep(150);
  expect(view().auth).toEqual(signedOut);
  expect(accountReads()).toBe(reads);
  await until(() => chats.view({ ...target, watchId: "browser" }), (shown) => shown.auth?.state === "signed_in");
});

test("a Codex login that expires during a reply shows the sign-in hint", async () => {
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "signed_in");
  store.write(() => chats.reserve({ ...target, generation, text: "login expired", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  const failed = await until(view, (shown) => shown.turn?.outcome === "failed");
  expect(failed.auth).toEqual(signedOut);
  expect(failed.entries.map(({ text }) => text).join("\n")).not.toMatch(/\[key\]|\[address\]|\[request\]|invalid_api_key/u);
  const reads = accountReads();
  clock.advance(10_000);
  await until(() => (view(), accountReads()), (count) => count > reads);
  expect(view().auth).toEqual(signedOut);
  store.write(() => chats.reserve({ ...target, generation, text: "try again", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  await until(view, (shown) => shown.turn?.outcome === "completed" && shown.auth?.state === "signed_in");
});

test.each([{ type: "apiKey" }, { type: "chatgpt" }, { type: "futureLogin" }, null])(
  "a Codex chat accepts usable account mode %j and checks again on restart", async (account) => {
    await logIn(account);
    const { target, driver } = await chat();
    const chats = driver();
    const view = () => chats.view({ ...target, watchId: "w" });
    const signedIn = await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "signed_in");
    expect(signedIn.auth?.state).toBe("signed_in");
    store.write(() => chats.reserve({ ...target, generation: signedIn.generation, text: "before restart", effort: "default" },
      crypto.randomUUID())).dispatch?.();
    await until(view, (shown) => shown.turn?.outcome === "completed");
    await chats.close();
    await logOut();
    const restarted = driver();
    const cold = await until(() => restarted.view({ ...target, watchId: "cold" }), (shown) => shown.state === "ready" && shown.auth?.state === "signed_out");
    expect(cold.auth).toEqual(signedOut);
    expect(cold.entries.some(({ text }) => text === "before restart")).toBe(true);
  });

test.each([
  [{ error: { code: -32603, message: "workspace routing discovery timed out" } }, "workspace routing discovery timed out"],
  [{ silent: true }, "did not answer"],
])("a Codex account-check failure stays unavailable and still permits a send: %j", async (response, words) => {
  await setAccount(response);
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const settled = await until(view, (shown) => shown.state === "ready" && shown.auth?.state === "unavailable", 650);
  expect(settled.auth).toMatchObject({ state: "unavailable", hint: expect.stringContaining(words) });
  store.write(() => chats.reserve({ ...target, generation: settled.generation, text: "still send", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  await until(view, (shown) => shown.turn?.outcome === "completed", 650);
  expect(view().auth?.state).toBe("signed_in");
}, 15_000);

test.each([false, true])("Codex auth recovery sends held queue items in order (before turn end: %s)", async (deferFinish) => {
  const { target, driver } = await chat();
  const clock = new FakeClock();
  const chats = driver(clock);
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "hang", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  await until(view, (shown) => shown.turn?.delivered === true);
  for (const text of ["first in queue", "second in queue"]) {
    expect(chats.enqueue({ ...target, generation, text, effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  }
  await setAccount({ result: { account: null, requiresOpenaiAuth: true }, failTurn: true, deferFinish });
  const failed = await until(() => view("reload"), (shown) => shown.auth?.state === "signed_out");
  expect(failed.auth).toEqual(signedOut);
  expect(failed.queue).toMatchObject({ items: [{ preview: "first in queue" }, { preview: "second in queue" }] });
  if (!deferFinish) expect(failed.queue?.paused).toBe(true);
  await logIn({ type: "chatgpt" });
  clock.advance(10_000);
  if (deferFinish) {
    expect(chats.enqueue({ ...target, generation, text: "keep the draft", effort: "default" }, crypto.randomUUID())).toEqual({
      status: "rejected", code: "SIGN_IN_REQUIRED",
    });
    const signedIn = await until(view, (shown) => shown.auth?.state === "signed_in");
    expect(signedIn.turn?.outcome).toBe("running");
    await setAccount({ result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true }, finishFailure: true });
    view("finish");
  }
  const recovered = await until(view, (shown) => shown.turn?.outcome === "completed" && !shown.queue);
  expect(recovered.entries.filter(({ role }) => role === "user").map(({ text }) => text)).toEqual([
    "hang", "first in queue", "second in queue",
  ]);
});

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

test("Codex publishes structured retry and quota notices without inventing a retry time or count", async () => {
  const { target, driver } = await chat();
  const clock = new FakeClock(1979999999000);
  const chats = driver(clock);
  const view = () => chats.view({ ...target, watchId: "waiting" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  const accepted = store.write(() => chats.reserve({ ...target, generation, text: "hang with retry", effort: "default" }, crypto.randomUUID()));
  accepted.dispatch?.();
  const waiting = await until(view, (shown) => !!shown.retry && !!shown.usageLimit);
  expect(waiting.retry).toEqual({ reason: "connection", key: expect.any(String), turnId: waiting.turn!.id });
  expect(waiting.usageLimit).toEqual({ kind: "five_hour", resetsAtMs: 1980000000000 });
  expect(waiting.status.value).toBe("working");
  expect(waiting.entries.some(({ text }) => text.includes("Provider details"))).toBe(false);
  expect((await chats.interrupt({ ...target, generation, turnId: waiting.turn!.id })).status).toBe("applied");
  const stopped = await until(view, (shown) => shown.turn?.outcome === "cancelled");
  expect(stopped.retry).toBeUndefined();
  expect(stopped.usageLimit).toEqual(waiting.usageLimit);
  clock.advance(1001);
  expect(view().usageLimit).toBeUndefined();
  store.write(() => chats.reserve({ ...target, generation: view().generation, text: "quota denied", effort: "default" },
    crypto.randomUUID())).dispatch?.();
  const denied = await until(view, (shown) => shown.turn?.outcome === "failed");
  expect(denied.usageLimit).toEqual({ kind: "usage" });
});

test.each([
  ["F1 reasoning", "", "hang reasoning", undefined],
  ["F2 successful later turn", "quota denied", "hello", undefined],
  ["F2 healthy snapshot", "quota denied", "hang stream quota fixture healthy", undefined],
  ["F2 both windows", "", "hang stream quota fixture both", { kind: "usage", resetsAtMs: 1980003600000 }],
  ["F2 healthy workspace after process replacement", "quota fixture workspace lost", "hang stream quota fixture workspace healthy", undefined],
] as const)("review %s: Codex clears or updates the notice", async (_, initial, next, expected) => {
  const { target, driver } = await chat();
  const chats = driver(new FakeClock(1979999999000));
  const view = () => chats.view({ ...target, watchId: "waiting" });
  await until(view, (shown) => shown.state === "ready");
  const send = (text: string) => {
    const attempt = store.write(() => chats.reserve({ ...target, generation: view().generation, text, effort: "default" }, crypto.randomUUID()));
    expect(attempt.receipt.status).toBe("accepted");
    attempt.dispatch?.();
    return attempt.receipt.result!.turnId;
  };
  if (initial) {
    const turn = send(initial);
    const failed = await until(view, (shown) => shown.turn?.id === turn && shown.turn?.outcome === "failed");
    expect(failed.usageLimit?.kind).toBe(initial.includes("workspace") ? "workspace_credits" : "usage");
  }
  const turn = send(next);
  const seen = await until(view, (shown) => shown.turn?.id === turn && (shown.turn?.outcome === "completed" ||
    shown.entries.some(({ text }) => text === "Half a reply" || text === "This turn ran on second instead of first.")));
  expect(seen.retry).toBeUndefined();
  expect(seen.usageLimit).toEqual(expected);
});

test("Codex renders one completed compaction with the same identity in cold history", async () => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "waiting" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "compact context", effort: "default" }, crypto.randomUUID())).dispatch?.();
  const completed = await until(view, (shown) => shown.turn?.outcome === "completed");
  expect(completed.entries.map(({ text }) => text)).toEqual([
    "compact context", "Conversation compacted", "Reply to compact context\nSTATUS: DONE ok",
  ]);
  const marker = completed.entries.find(({ compaction }) => !!compaction);
  expect(marker).toMatchObject({ id: "compact:compact-item", compaction: {} });
  await chats.close();
  const cold = driver();
  const reloaded = await until(() => cold.view({ ...target, watchId: "cold" }), (shown) => shown.state === "ready");
  expect(reloaded.entries.filter(({ compaction }) => !!compaction)).toEqual([
    expect.objectContaining({ id: marker!.id, compaction: {} }),
  ]);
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

test("a legacy limited Codex chat shows its native-mode notice before the next message only", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const send = async (chats: CodexChats, text: string) => {
    const view = () => chats.view({ ...target, watchId: "mode-notice" });
    const { generation } = await until(view, (shown) => shown.state === "ready");
    const reserved = store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID()));
    reserved.dispatch?.();
    await until(() => store.conversations.get(target.agentId), (binding) =>
      binding?.turnId === reserved.receipt.result?.turnId && binding?.outcome === "completed");
    return view().entries;
  };
  await send(first, "Before");
  await first.close();
  store.write(() => store.saveRoleTold(target.agentId, { role: "none", projectId: null, revision: 0 }));
  const text = "This chat now uses Codex's own limits for this mode.";
  const second = driver();
  const shown = await send(second, "Next");
  const notice = shown.findIndex((entry) => entry.text === text);
  expect(notice).toBeGreaterThanOrEqual(0);
  expect(shown[notice + 1]?.text).toBe("Next");
  await second.close();
  expect((await send(driver(), "Again")).some((entry) => entry.text === text)).toBe(false);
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
async function stickyChat(models: object[] = listed(true), config: object = {}, nativePlan = false) {
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  await writeFile(join(dir, "models.json"), JSON.stringify(models));
  const { target, driver } = await chat(undefined, undefined, nativePlan);
  let chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const ready = () => until(view, (shown) => shown.state === "ready" && !!shown.availableModels);
  return {
    target, view, ready,
    set: async (change: { model: string } | { effort: SentEffort } | { mode: "plan" | "acceptEdits" }) => {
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
      const ended = await until(() => store.conversations.get(target.agentId)?.outcome,
        (outcome) => outcome === "completed" || outcome === "failed");
      expect(ended).toBe("completed");
      return fakeRecords<{ model?: string; effort?: string }>(join(dir, "fake-state.json"), "model").at(-1);
    },
    restart: async () => { await chats.close(); chats = driver(); },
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

test("Codex reports every effort, and Ultra and Persistent are saved and sent unchanged", async () => {
  const effortLevels: EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  const models = listed(true);
  models[0]!.supportedReasoningEfforts = [...effortLevels, "future-level", "ultra"]
    .map((reasoningEffort) => ({ reasoningEffort }));
  const { ready, set, turn, restart } = await stickyChat(models);
  const { availableModels } = await ready();
  expect(availableModels?.filter(({ id }) => id === "default" || id === "sol")).toEqual([
    { id: "default", label: "Default", supportsAutoMode: true, effortLevels, unavailableEffortLevels: ["future-level"] },
    { id: "sol", label: "Sol", supportsAutoMode: true, effortLevels, unavailableEffortLevels: ["future-level"] },
  ]);
  await set({ effort: "ultra" });
  expect(await turn()).toEqual({ effort: "ultra" });
  await set({ effort: "persistent" });
  await restart();
  expect((await ready()).settings?.effort).toBe("persistent");
  expect(await turn()).toEqual({ effort: "persistent" });
  await set({ model: "astra" });
  expect((await ready()).settings?.effort).toBeUndefined();
});

test("a queued Codex prompt is kept when its effort no longer fits the chosen model", async () => {
  const models = listed(true);
  models[0]!.supportedReasoningEfforts.push({ reasoningEffort: "persistent" });
  await writeFile(join(dir, "models.json"), JSON.stringify(models));
  const { target, driver } = await chat();
  const chats = driver();
  const view = (watchId = "w") => chats.view({ ...target, watchId });
  const { generation } = await until(view, (v) => v.auth?.state === "signed_in" && !!v.availableModels);
  const configure = (change: { model: string } | { effort: SentEffort }) => {
    const { receipt, dispatch } = store.write(() => chats.configure({ ...target, generation, ...change }));
    expect(receipt.status).toBe("applied");
    dispatch?.();
  };
  configure({ model: "sol" });
  configure({ effort: "persistent" });
  say(chats, target, generation, "hang");
  await until(view, (v) => v.turn?.delivered === true);
  expect(chats.enqueue({ ...target, generation, text: "queued draft", effort: "persistent" }, crypto.randomUUID()).status).toBe("applied");
  configure({ model: "astra" });
  await setAccount({ result: { account: { type: "apiKey" }, requiresOpenaiAuth: true }, finishTurn: true });
  view("finish");
  const shown = await until(view, (v) => !!v.queue?.paused || nativeStarts() > 1);
  expect(nativeStarts()).toBe(1);
  expect(shown.queue).toMatchObject({ paused: true, items: [{ preview: "queued draft" }] });
});

test("a chat on Default can send an offered effort when Codex config names another model", async () => {
  const { ready, set, turn } = await stickyChat(listed(true), { model: "astra" });
  expect((await ready()).selectedModel).toMatchObject({ id: "default", effortLevels: ["medium", "high"] });
  await set({ effort: "medium" });
  expect(await turn()).toEqual({ effort: "medium" });
});

test("with no default in Codex's list nothing is sent, and the view says what still applies", async () => {
  const { set, turn, view } = await stickyChat(listed(false));
  await set({ model: "astra" });
  expect(view().stillRuns).toBeUndefined();
  await turn();
  await set({ model: "default" });
  expect(view().stillRuns).toEqual({ model: "Astra" });
  expect(await turn()).toEqual({});
  expect(view()).toMatchObject({ stillRuns: { model: "Astra" }, context: { model: "astra" } });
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

test("the next Default turn restores the default model after another writer changed it", async () => {
  const { turn, restart, view } = await stickyChat();
  await turn();
  await restart();
  const state = join(dir, "fake-state.json");
  await writeFile(state, JSON.stringify({ ...await Bun.file(state).json(), model: "astra", effort: "high" }));
  await until(view, (shown) => shown.state === "ready");
  expect(await turn()).toEqual({ model: "sol", effort: "medium" });
});

async function running(text: string, mode?: "bypass" | "default" | "acceptEdits" | "auto") {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (shown) => shown.state === "ready");
  if (mode) expect(store.write(() => chats.configure({ ...target, generation, mode })).receipt.status).toBe("applied");
  store.write(() => chats.reserve({ ...target, generation, text, effort: "default" }, crypto.randomUUID())).dispatch?.();
  return { target, chats, view, driver };
}

test.each([["acceptEdits", "plan"], ["auto", "default"]] as const)("a running Codex turn keeps %s when %s is requested", async (mode, next) => {
  const { target, chats, view } = await running("approve this", mode);
  const { generation } = await until(view, (shown) => !!shown.approvals?.length);
  const setMode = (value: typeof mode | typeof next) => store.write(() => chats.configure({ ...target, generation, mode: value }));
  expect(setMode(mode).receipt.status).toBe("applied");
  expect(setMode(next).receipt).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(view().settings?.mode).toBe(mode);
});

test("closing Codex ends its process group, including a child that outlived its turn", async () => {
  const { target, chats } = await running("start group child", "bypass");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const { server, child } = fakeRecords<{ server: number; child: number }>(join(dir, "fake-state.json"), "group")[0]!;
  await chats.close();
  expect(() => process.kill(server, 0)).toThrow();
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  expect(await until(() => gone(child), Boolean)).toBe(true);
});

test("both directions of an idle Codex mode change use the same app server", async () => {
  const { target, chats, view } = await running("first", "default");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  for (const mode of ["bypass", "default"] as const) {
    const { generation } = view();
    const before = fakeRecords(join(dir, "fake-state.json"), "start").length;
    expect(store.write(() => chats.configure({ ...target, generation, mode })).receipt.status).toBe("applied");
    expect(fakeRecords(join(dir, "fake-state.json"), "start")).toHaveLength(before);
    const send = store.write(() => chats.reserve({ ...target, generation, text: mode, effort: "default" }, crypto.randomUUID()));
    send.dispatch?.();
    await until(() => store.conversations.get(target.agentId), (binding) =>
      binding?.turnId === send.receipt.result?.turnId && binding?.outcome === "completed");
  }
  const starts = fakeRecords<{ sandboxPolicy: { type: string } }>(join(dir, "fake-state.json"), "start");
  expect(starts.map(({ sandboxPolicy }) => sandboxPolicy.type)).toEqual(["readOnly", "dangerFullAccess", "readOnly"]);
  expect(chatLaunches()).toHaveLength(1);
});

test.each([["allow_once", "succeeded", "Made x"], ["deny", "failed", "Not allowed"]] as const)(
  "a command approval is a card; %s gives Codex its decision", async (decision, rowStatus, reply) => {
    const { target, chats, view, driver } = await running("approve this");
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
    if (decision === "deny") {
      await chats.close();
      // The fake sends a completion event but only writes replies to its history by default.
      const history = Bun.file(join(dir, "fake-state.json"));
      const recorded = await history.json() as { items: { turnId: string; item: unknown }[] };
      recorded.items.splice(-1, 0, { turnId: recorded.items.at(-1)!.turnId, item: {
        type: "commandExecution", id: "exec-1", command: "touch x", status: "declined",
      } });
      await Bun.write(history, JSON.stringify(recorded));
      const reopened = driver();
      const saved = await until(() => reopened.view({ ...target, watchId: "reload" }), (value) => value.state === "ready");
      expect(saved.entries.find((row) => row.id === "tool:exec-1")?.tool?.failure?.kind).toBe("denied");
    }
  });

test("a long Codex command approval pages the exact request text", async () => {
  const { target, chats, view } = await running("approve long");
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  const expected = "  # sample\n".repeat(1000) + "# ended\n";
  expect(card).toMatchObject({ reviewable: true, tool: "Shell", summary: { kind: "command", command: { units: expected.length } } });
  let actual = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const page = await chats.approvalDetail({ ...target, watchId: shown.watchId, generation: shown.generation,
      requestId: card.id, revision: card.revision, field: "command", offset, type: "chat.approval.detail" });
    if (page?.approvalDetail?.state !== "ready") throw new Error("Command page was unavailable");
    actual += page.approvalDetail.text;
    offset = page.approvalDetail.nextOffset;
  }
  expect(actual).toBe(expected);
  expect(await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).toMatchObject({ status: "applied" });
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
});

test("the fifth Codex approval is declined with a notice while four stay pending", async () => {
  const { view } = await running("approve queue");
  const decisions = () => fakeRecords(join(dir, "fake-state.json"), "approval-decision");
  expect(await until(decisions, (items) => items.length !== 0)).toEqual([
    { id: "approve-queue-5", result: { decision: "decline" } },
  ]);
  const shown = view();
  expect(shown.approvals).toHaveLength(4);
  expect(shown.entries).toContainEqual(expect.objectContaining({ role: "notice", turnId: shown.turn?.id,
    text: "Tool declined because the approval queue is full." }));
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
  expect(shown.availableModels).toEqual([{ id: "default", label: "Default", supportsAutoMode: true, effortLevels: ["low", "ultra", "max"] },
    { id: "gpt-a", label: "GPT A", supportsAutoMode: true, effortLevels: ["low", "ultra", "max"] }]);
  const set = (change: object) => {
    const attempt = store.write(() => chats.configure({ ...target, generation: view().generation, ...change } as Parameters<typeof chats.configure>[0]));
    attempt.dispatch?.();
    return attempt.receipt.status;
  };
  expect(set({ model: "gpt-unknown" })).toBe("rejected");
  expect(set({ model: "gpt-a" })).toBe("applied");
  expect(set({ effort: "high" })).toBe("rejected");
  expect(set({ ultracode: true })).toBe("rejected");
  expect(view().ultracodeAvailable).toBeUndefined();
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

// Of 150 messages the newest 100 are the first page, so 50 is its oldest.
test.each([["the oldest of its page", 150, [50]], ["in the middle of a page", 150, [20, 100]],
  ["a run of more pages than one request reads", 900, Array.from({ length: 750 }, (_, i) => 100 + i)]] as const)(
  "a report that was sent again and is not shown hides nothing older: %s", async (_name, total, refused) => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "start", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  const hidden = new Set<number>(refused);
  const items = Array.from({ length: total }, (_, i) => {
    if (!hidden.has(i)) return { turnId: `t${i}`, item: { type: "agentMessage", id: `m${i}`, text: `message ${i}`, startedAtMs: 1, completedAtMs: 2 } };
    const text = `Lane 0a1b2c3d "Count" ended its turn with: STATUS: DONE ${i}`;
    const clientId = reportPromptId(text);
    store.write(() => store.saveReceipt({ id: clientId, fingerprint: "", expiresAt: Date.now() + 60_000,
      receipt: { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" } }));
    return { turnId: `t${i}`, item: { type: "userMessage", id: `m${i}`, clientId, content: [{ type: "text", text }] } };
  });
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
  expect(texts).toEqual(Array.from({ length: total }, (_, i) => i).filter((i) => !hidden.has(i)).map((i) => `message ${i}`));
});

test("a saved command page identifies output cut by the app server", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "first" }), (value) => value.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "start", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  const output = "Beginning\n... command output truncated for persistence ...\nEnd";
  await Bun.write(join(dir, "fake-state.json"), JSON.stringify({ turns: 1, items: [{
    turnId: "fixture", item: { type: "commandExecution", id: "saved", command: "check", status: "completed",
      aggregatedOutput: output },
  }] }));
  const chats = driver();
  const watchId = "output";
  await until(() => chats.view({ ...target, watchId }), (value) => value.state === "ready");
  expect(await chats.stepOutput({ ...target, type: "chat.step.output", watchId, requestId: crypto.randomUUID(),
    entryId: "tool:saved" })).toMatchObject({ state: "ready", partial: "provider", text: output });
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
  expect(shown.selectedModel).toMatchObject({ id: "default", effortLevels: ["low", "ultra", "max"] });
  // The effort row works under Default and under a chosen model.
  const set = (change: object) => store.write(() => chats.configure({ ...target, generation: view().generation, ...change } as
    Parameters<typeof chats.configure>[0])).receipt.status;
  expect(set({ effort: "max" })).toBe("applied");
  expect(set({ model: "gpt-a" })).toBe("applied");
  expect(set({ effort: "low" })).toBe("applied");
  expect(store.get("session", target.sessionId)?.chatSettings).toMatchObject({ model: "gpt-a", effort: "low" });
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

test("a confirmed Stop is replayed only on steps without their own outcome in that turn", async () => {
  const { target, chats, view, driver } = await running("hang sleep");
  await until(view, (shown) => shown.entries.some((entry) => entry.id === "tool:exec-sleep"));
  const turnId = store.conversations.get(target.agentId)!.turnId!;
  expect((await chats.interrupt({ ...target, generation: view().generation, turnId })).status).toBe("applied");
  expect(view().entries.find((entry) => entry.id === "tool:exec-sleep")?.tool).toMatchObject({
    status: "failed", failure: { kind: "stopped", reason: "You stopped this step." },
  });
  await chats.close();

  const history = Bun.file(join(dir, "fake-state.json"));
  const recorded = await history.json() as { items: { turnId: string; item: unknown }[] };
  const savedTurn = recorded.items.at(-1)!.turnId;
  const command = { type: "commandExecution", command: "sleep 60", status: "failed" };
  recorded.items.push(
    { turnId: savedTurn, item: { ...command, id: "exec-sleep" } },
    { turnId: savedTurn, item: { ...command, id: "exec-exit", exitCode: 1 } },
    { turnId: savedTurn, item: { ...command, id: "exec-done", status: "completed" } },
    { turnId: savedTurn, item: { ...command, id: "exec-denied" } },
    { turnId: crypto.randomUUID(), item: { ...command, id: "exec-other", status: "interrupted" } },
  );
  await Bun.write(history, JSON.stringify(recorded));
  const binding = store.conversations.get(target.agentId)!;
  expect(store.conversations.interrupted(target.agentId, [binding.commandId!]).get(binding.commandId!)).toBe(savedTurn);
  store.write(() => {
    store.conversations.registerApproval(binding, "exec-denied");
    store.conversations.settleApproval(binding, "exec-denied", "denied");
  });
  const reopened = driver();
  const saved = await until(() => reopened.view({ ...target, watchId: "reload" }), (value) => value.state === "ready");
  const tool = (id: string) => saved.entries.find((row) => row.id === `tool:${id}`)?.tool;
  expect(tool("exec-sleep")?.failure).toEqual({ kind: "stopped", reason: "You stopped this step." });
  expect(tool("exec-exit")?.failure?.kind).toBe("exit");
  expect(tool("exec-done")).toMatchObject({ status: "succeeded", failure: undefined });
  expect(tool("exec-denied")?.failure?.kind).toBe("denied");
  expect(tool("exec-other")?.failure).toEqual({ kind: "failed", reason: "The step was interrupted." });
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
  const next = view();
  const second = store.write(() => chats.reserve({ ...target, generation: next.generation, text: "second", effort: "default" }, crypto.randomUUID()));
  second.dispatch?.();
  await until(() => store.conversations.get(target.agentId), (binding) =>
    binding?.turnId === second.receipt.result?.turnId && binding?.outcome === "completed");
  setMode("default");
  store.write(() => chats.reserve({ ...target, generation: view().generation, text: "third", effort: "default" }, crypto.randomUUID())).dispatch?.();
  const starts = () => fakeRecords<{ sandboxPolicy: { type: string }; approvalPolicy: string }>(join(dir, "fake-state.json"), "start");
  await until(starts, (all) => all.length === 3);
  expect(starts().map(({ sandboxPolicy, approvalPolicy }) => [sandboxPolicy.type, approvalPolicy])).toEqual([
    ["readOnly", "on-request"], ["dangerFullAccess", "never"], ["readOnly", "on-request"],
  ]);
  expect(chatLaunches()).toHaveLength(1);
  expect(fakeRecords(join(dir, "fake-state.json"), "thread")).toHaveLength(1);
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

// The launch arguments of each chat's app server; the peek reader (no thread, no turn) has none.
const chatLaunches = () => fakeRecords<string[]>(join(dir, "fake-state.json"), "launch").filter((argv) => argv.length);

test.each([
  ["plan", "read-only", { type: "readOnly", networkAccess: false }, "on-request", "user"],
  ["default", "read-only", { type: "readOnly", networkAccess: false }, "on-request", "user"],
  ["acceptEdits", "workspace-write", { type: "workspaceWrite", writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false }, "on-request", "user"],
  ["auto", "workspace-write", { type: "workspaceWrite", writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false }, "on-request", "auto_review"],
  ["bypass", "danger-full-access", { type: "dangerFullAccess" }, "never", "user"],
] as const)("a turn in %s mode reaches the app server with its native policy", async (mode, sandbox, sandboxPolicy, approvalPolicy, approvalsReviewer) => {
  const { target, driver } = await chat();
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  store.write(() => store.put({ entity: "session", value: { ...store.get("session", target.sessionId)!, chatSettings: { mode } } }));
  const { generation } = await until(view, (shown) => shown.state === "ready");
  store.write(() => chats.reserve({ ...target, generation, text: "hello", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const starts = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "start");
  expect(starts).toEqual([{ approvalPolicy, approvalsReviewer, sandboxPolicy }]);
  const threads = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "thread");
  expect(threads).toMatchObject([{ method: "thread/start", cwd: root, sandbox, approvalPolicy, approvalsReviewer }]);
  expect(threads[0]).not.toHaveProperty("permissions");
});

test("a Codex chat retains the shell environment allowlist and login shell guard", async () => {
  const { target } = await running("hello");
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  const [argv, ...more] = chatLaunches();
  expect(more).toEqual([]);
  expect(argv).toEqual([
    "-c", "allow_login_shell=false",
    "-c", `shell_environment_policy.inherit="all"`,
    "-c", "shell_environment_policy.ignore_default_excludes=true",
    "-c", "shell_environment_policy.experimental_use_profile=false",
    "-c", `shell_environment_policy.include_only=[${CODEX_SHELL_ENV.map((name) => `"${name}"`).join(", ")}]`,
    "--disable", "shell_snapshot",
  ]);
});

test("a resumed thread sets the native mode from the next send", async () => {
  const { target, driver } = await chat();
  const first = driver();
  const { generation } = await until(() => first.view({ ...target, watchId: "w" }), (shown) => shown.state === "ready");
  store.write(() => first.reserve({ ...target, generation, text: "one", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  await first.close();
  store.write(() => store.put({ entity: "session", value: { ...store.get("session", target.sessionId)!, chatSettings: { mode: "auto" } } }));
  const second = driver();
  const next = await until(() => second.view({ ...target, watchId: "w2" }), (shown) => shown.state === "ready");
  store.write(() => second.reserve({ ...target, generation: next.generation, text: "two", effort: "default" }, crypto.randomUUID())).dispatch?.();
  await until(() => fakeRecords(join(dir, "fake-state.json"), "start"), (all) => all.length === 2);
  const threads = fakeRecords<Record<string, unknown>>(join(dir, "fake-state.json"), "thread");
  expect(threads.map(({ method, sandbox, approvalsReviewer }) => [method, sandbox, approvalsReviewer])).toEqual([
    ["thread/start", "read-only", "user"], ["thread/resume", "workspace-write", "auto_review"],
  ]);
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

const marker = "# 12345678-1234-4123-8123-123456789abc";
const script = "printf sample\n" + marker + "\n";
const wrapped = "/bin/zsh -lc '" + script + "'";
const fixture = (steps: object[]) => "Review fixture " + JSON.stringify(steps);
const commandRequest = { kind: "command", environmentId: "local", command: wrapped,
  commandActions: [{ type: "unknown", command: script }],
  proposedExecpolicyAmendment: ["/bin/zsh", "-lc", script], proposedNetworkPolicyAmendments: [],
  availableDecisions: ["accept", "decline"] };
const stdinRequest = { kind: "writeStdin", environmentId: "local", approvalId: "input-1",
  command: "write_stdin --session-id 68296 'exit\n'", commandActions: [{ type: "unknown", command: "write_stdin" }],
  availableDecisions: ["accept", "decline", "cancel"] };
const writePath = { access: "write", path: { type: "path", path: "/sample/out" } };
const runningItem = { type: "commandExecution", id: "exec-review", command: wrapped,
  commandActions: [{ command: script }], status: "inProgress", processId: "68296" };

test("a different folder and every extra grant are reviewed before plain accept", async () => {
  const { target, chats, view } = await running(fixture([{ request: { ...commandRequest, cwd: "/sample/work",
    reason: "Review the additional permissions.",
    additionalPermissions: { network: { enabled: true }, fileSystem: {
      read: ["/sample/in"], write: ["/sample/out"],
      entries: [{ access: "read", path: { type: "path", path: "/sample/in" } }, writePath],
    } }, description: { future: [true, "whole"] } } }]));
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, reason: "Review the additional permissions.",
    summary: { kind: "command", command: "printf sample\n", cwd: "/sample/work",
      permissions: [{ access: "read", path: "/sample/in" }, { access: "write", path: "/sample/out" }, { access: "network" }] },
    unknownFields: [{ source: "metadata", name: "description", value: '{"future":[true,"whole"]}' }] });
  expect(await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).toMatchObject({ status: "applied" });
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(fakeRecords(join(dir, "fake-state.json"), "approval-decision")).toEqual([
    { id: "fixture-1", result: { decision: "accept" } },
  ]);
});

test("the chat folder, null options and empty extra permissions keep the ordinary card", async () => {
  const { view } = await running(fixture([{ request: { ...commandRequest, kind: null, environmentId: null,
    grantRoot: null, networkApprovalContext: null, cwd: root + "/.",
    additionalPermissions: { network: null, fileSystem: { read: [], write: null, entries: [] } } } }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { kind: "command", command: "printf sample\n" } });
  expect(card).not.toHaveProperty("summary.cwd");
  expect(card).not.toHaveProperty("summary.permissions");
});

test("a working folder with parent traversal stays visible even when it resolves to the chat folder", async () => {
  const cwd = root + "/../" + basename(root);
  const { view } = await running(fixture([{ request: { ...commandRequest, cwd } }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { cwd } });
});

const mixedScript = "echo \"it's\" 'a $HOME test'\n" + marker + "\n";
const mixedWrapper = "/bin/zsh -c \"echo \\\"it's\\\" 'a \"'$HOME test'\"'\n" + marker + "\n\"";
const earlierMarker = "echo a\n" + marker + "\necho b\n";
const continuedMarker = "printf 'sample\\" + "\n'\n" + marker + "\n";
const continuedWrapper = "/bin/sh -c '" + continuedMarker.replaceAll("'", "'\\''") + "'";
const openQuoteMarker = 'printf "sample\n' + marker + "\n";
test.each([
  ["verified mixed quoting", mixedWrapper, mixedScript, mixedScript.slice(0, mixedScript.lastIndexOf(marker))],
  ["verified bash", wrapped.replace("/bin/zsh", "/bin/bash"), script, "printf sample\n"],
  ["verified sh", wrapped.replace("/bin/zsh", "/bin/sh"), script, "printf sample\n"],
  ["earlier marker", "/bin/zsh -c '" + earlierMarker + marker + "\n'", earlierMarker + marker + "\n", earlierMarker],
  ["mismatched action", wrapped, "echo other\n" + marker + "\n", wrapped],
  ["unrecognized shell", wrapped.replace("/bin/zsh", "/sample/zsh"), script, wrapped.replace("/bin/zsh", "/sample/zsh")],
  ["extra shell argument", wrapped + " extra", script, wrapped + " extra"],
  ["active expansion", '/bin/sh -c "printf $USER"', "printf $USER", '/bin/sh -c "printf $USER"'],
  ["marker-like raw text", script, script, script],
  ["marker inside a here-document", "/bin/sh -c 'cat <<EOF\n" + marker + "\n'", "cat <<EOF\n" + marker + "\n", "cat <<EOF\n" + marker + "\n"],
  ["marker after a quoted backslash-newline", continuedWrapper, continuedMarker, continuedMarker],
  ["marker inside an open quote", "/bin/sh -c '" + openQuoteMarker + "'", openQuoteMarker, openQuoteMarker],
])("approval command preserves the actual script for %s", async (_, command, action, expected) => {
  const { view } = await running(fixture([{ request: { ...commandRequest, command, commandActions: [{ command: action }] } }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { command: expected } });
});

test.each(["🙂", "\r\n"])("a long reason keeps Allow and never splits %j", async (next) => {
  const preview = "a".repeat(511);
  const { view } = await running(fixture([{ request: { ...commandRequest, reason: preview + next + " and more" } }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, reason: preview, reasonTruncated: true, actions: ["allow_once", "deny"] });
});

test.each([
  ["network context", { networkApprovalContext: { host: "example.test", protocol: "https" } }, "network_context"],
  ["environment", { environmentId: "remote" }, "environment"],
  ["human command", { kind: "humanCommand" }, "command_kind"],
  ["new kind", { kind: "future" }, "command_kind"],
  ["relative working folder", { cwd: "relative" }, "working_folder"],
  ["pattern", { additionalPermissions: { fileSystem: { entries: [
    { access: "read", path: { type: "glob_pattern", pattern: "/sample/*" } }] } } }, "extra_permissions"],
  ["special path", { additionalPermissions: { fileSystem: { entries: [
    { access: "read", path: { type: "special", value: { type: "root" } } }] } } }, "extra_permissions"],
  ["deny rule", { additionalPermissions: { fileSystem: { entries: [{ ...writePath, access: "deny" }] } } }, "extra_permissions"],
  ["scan depth", { additionalPermissions: { fileSystem: { globScanMaxDepth: 2 } } }, "extra_permissions"],
  ["future permission", { additionalPermissions: { network: { enabled: true, extra: true } } }, "extra_permissions"],
  ["disagreement", { additionalPermissions: { fileSystem: { write: ["/sample/other"], entries: [writePath] } } }, "extra_permissions"],
  ["a parent component in a legacy grant", { additionalPermissions: { fileSystem: {
    write: ["/sample/in/../.."],
  } } }, "extra_permissions"],
  ["a parent component in a typed grant", { additionalPermissions: { fileSystem: {
    entries: [{ access: "read", path: { type: "path", path: "/sample/../out" } }],
  } } }, "extra_permissions"],
  ["an object as reason", { reason: { detail: "read or write" } }, "unsupported_input"],
  ["an object as approval ID", { approvalId: { value: "request-1" } }, "unsupported_input"],
  ["unshowable field", { futureOption: "x".repeat(513) }, "unknown_field"],
  ["unknown program", stdinRequest, "stdin_program"],
])("a request with %s has no Allow, including through a direct decision", async (_, fields, cause) => {
  const { target, chats, view } = await running(fixture([{ request: { ...commandRequest, ...fields } }]));
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  expect(card).toMatchObject({ reviewable: false, cause, actions: ["deny"] });
  const decide = (decision: "allow_once" | "deny") => chats.decide({ ...target, generation: shown.generation,
    requestId: card.id, revision: card.revision, decision });
  expect(await decide("allow_once")).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(await decide("deny")).toMatchObject({ status: "applied" });
  await until(() => store.conversations.get(target.agentId)?.outcome, (outcome) => outcome === "completed");
  expect(fakeRecords(join(dir, "fake-state.json"), "approval-decision")).toEqual([
    { id: "fixture-1", result: { decision: "decline" } },
  ]);
});

test.each([
  ["a different session", { ...stdinRequest, command: "write_stdin --session-id 72345 'exit\n'" }, "stdin_program"],
  ["an unparseable input", { ...stdinRequest, command: "write_stdin --session-id 68296 \"$INPUT\"" }, "stdin_input"],
  ["multiple bare words", { ...stdinRequest, command: "write_stdin --session-id 68296 y no" }, "stdin_input"],
  ["a bare shell expression", { ...stdinRequest, command: "write_stdin --session-id 68296 y;no" }, "stdin_input"],
])("a known launch is deny-only for %s", async (_, request, cause) => {
  const item = { type: "commandExecution", id: "exec-review", command: wrapped, commandActions: [{ command: script }],
    status: "inProgress", processId: "68296" };
  const { view } = await running(fixture([{ item, request }]));
  const card = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ tool: "Program input", reviewable: false, cause, actions: ["deny"] });
});

test.each([
  ["one bare word", "y", "y"],
  ["a quote and trailing spaces", "\"it's ok   \"", "it's ok   "],
  ["Ctrl-C", "'\x03'", "\x03"],
])("the recorded %s input is shown whole and can be allowed", async (_, literal, expected) => {
  const { target, chats, view } = await running(fixture([{ item: runningItem, request: { ...stdinRequest,
    command: "write_stdin --session-id 68296 " + literal } }]));
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  expect(card).toMatchObject({ tool: "Program input", reviewable: true, summary: { command: JSON.stringify(expected) } });
  expect(await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).toMatchObject({ status: "applied" });
  await until(view, (value) => value.turn?.outcome === "completed");
  expect(fakeRecords(join(dir, "fake-state.json"), "approval-decision")).toEqual([{ id: "fixture-1", result: { decision: "accept" } }]);
});

test("a known launch that exceeds the review limit is deny-only with the size explanation", async () => {
  const { view } = await running(fixture([{ item: { ...runningItem, command: "a".repeat(4200) }, request: stdinRequest }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: false, cause: "too_large", actions: ["deny"] });
});

test.each([undefined, "nested-1"])("launch metadata survives an accepted command callback with approval ID %j", async (approvalId) => {
  const { target, chats, view } = await running(fixture([
    { item: runningItem, request: { ...commandRequest, approvalId, command: "printf another" } },
    { request: { ...stdinRequest, command: "write_stdin --session-id 72345 'exit\n'" } },
    { request: { ...stdinRequest, approvalId: "input-correct" } },
  ]));
  const current = async (previous?: string) => (await until(view, (value) =>
    !!value.approvals?.some(({ id }) => id !== previous))).approvals![0]!;
  const decide = (card: Awaited<ReturnType<typeof current>>, decision: "allow_once" | "deny") =>
    chats.decide({ ...target, generation: view().generation, requestId: card.id, revision: card.revision, decision });
  const nested = await current();
  expect(await decide(nested, "allow_once")).toMatchObject({ status: "applied" });
  const wrong = await current(nested.id);
  expect(wrong).toMatchObject({ reviewable: false, cause: "stdin_program", actions: ["deny"] });
  expect(await decide(wrong, "deny")).toMatchObject({ status: "applied" });
  expect(await current(wrong.id)).toMatchObject({ reviewable: true, summary: { runningProgram: "printf sample\n" } });
});

test("a repeated event for the same running command and session does not stale an open input card", async () => {
  const { target, chats, view } = await running(fixture([{ item: runningItem, request: stdinRequest, replacement: runningItem }]));
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  expect(await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).toMatchObject({ status: "applied" });
});

test("allowed and denied input rows finish in memory and show their shortened input", async () => {
  const long = "a".repeat(500);
  const summary = '"' + long.slice(0, 399);
  const { target, chats, view } = await running(fixture([
    { item: runningItem, request: { ...stdinRequest, command: "write_stdin --session-id 68296 '" + long + "'" } },
    { request: { ...stdinRequest, approvalId: "input-2" } },
    { request: { ...stdinRequest, approvalId: "input-3" } },
  ]));
  const read = async (previous?: string) => (await until(view, (value) =>
    !!value.approvals?.some(({ id }) => id !== previous))).approvals![0]!;
  const decide = (card: Awaited<ReturnType<typeof read>>, decision: "allow_once" | "deny") =>
    chats.decide({ ...target, generation: view().generation, requestId: card.id, revision: card.revision, decision });
  const allow = await read();
  expect(await decide(allow, "allow_once")).toMatchObject({ status: "applied" });
  const deny = await read(allow.id);
  expect(await decide(deny, "deny")).toMatchObject({ status: "applied" });
  const last = await read(deny.id);
  const expected = [
    { id: allow.entryId, streaming: false, approval: { state: "allowed", summary, shortened: true }, tool: { status: "succeeded" } },
    { id: deny.entryId, streaming: false, approval: { state: "denied", summary: '"exit\\n"' }, tool: { status: "failed" } },
  ];
  const inputRows = (shown: ReturnType<typeof view>) => shown.entries.filter(({ id }) => id === allow.entryId || id === deny.entryId);
  expect(inputRows(view())).toMatchObject(expected);
  expect(await decide(last, "deny")).toMatchObject({ status: "applied" });
  await until(view, (value) => value.turn?.outcome === "completed");
  expect(inputRows(view())).toMatchObject(expected);
});

test("input decisions write outcomes to the database without writing input text", async () => {
  const allowedText = "sample-input-allowed-91ac";
  const deniedText = "sample-input-denied-37be";
  await writeFile(join(dir, "fake-state.json.review"), JSON.stringify([
    { item: runningItem, request: { ...stdinRequest, command: "write_stdin --session-id 68296 '" + allowedText + "'" } },
    { request: { ...stdinRequest, approvalId: "input-2", command: "write_stdin --session-id 68296 '" + deniedText + "'" } },
  ]));
  const { target, chats, view } = await running("Review fixture file");
  const first = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(first).toMatchObject({ reviewable: true, summary: { command: JSON.stringify(allowedText) } });
  const decide = (card: typeof first, decision: "allow_once" | "deny") =>
    chats.decide({ ...target, generation: view().generation, requestId: card.id, revision: card.revision, decision });
  expect(await decide(first, "allow_once")).toMatchObject({ status: "applied" });
  const second = (await until(view, (value) => !!value.approvals?.some(({ id }) => id !== first.id))).approvals![0]!;
  expect(second).toMatchObject({ reviewable: true, summary: { command: JSON.stringify(deniedText) } });
  expect(await decide(second, "deny")).toMatchObject({ status: "applied" });
  await until(view, (value) => value.turn?.outcome === "completed");
  const binding = store.conversations.get(target.agentId)!;
  const outcomes = store.conversations.approvals(binding, ["approval:exec-review:input-1", "approval:exec-review:input-2"]);
  expect(outcomes.get("approval:exec-review:input-1")).toBe("allowed");
  expect(outcomes.get("approval:exec-review:input-2")).toBe("denied");

  const files = [join(stateDir, "lanehouse.sqlite"), join(stateDir, "lanehouse.sqlite-wal")];
  for (const path of files) {
    const file = Bun.file(path);
    if (path.endsWith("-wal") && !await file.exists()) continue;
    const bytes = Buffer.from(await file.arrayBuffer());
    expect(bytes.includes(allowedText)).toBe(false);
    expect(bytes.includes(deniedText)).toBe(false);
  }
});

test("an input approval cannot authorize a replacement launch with the same item and command", async () => {
  const item = { type: "commandExecution", id: "exec-review", command: wrapped, commandActions: [{ command: script }],
    status: "inProgress", processId: "68296" };
  const { target, chats, view } = await running(fixture([
    { item, request: stdinRequest, replacement: { ...item, processId: "72345" } },
  ]));
  const shown = await until(view, (value) => !!value.approvals?.length);
  const card = shown.approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { programSession: "68296" } });
  expect(await chats.decide({ ...target, generation: shown.generation, requestId: card.id, revision: card.revision,
    decision: "allow_once" })).toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
  expect(fakeRecords(join(dir, "fake-state.json"), "approval-decision")).toEqual([]);
});

test("a retry gets its own decision and stdin in a later turn preserves the program row and saved outcome", async () => {
  const { target, chats, view, driver } = await running(fixture([
    { request: commandRequest }, { request: { ...commandRequest, approvalId: "retry-1", reason: "Try again." } },
  ]));
  const decide = (card: NonNullable<ReturnType<typeof view>["approvals"]>[number], decision: "allow_once" | "deny") =>
    chats.decide({ ...target, generation: view().generation, requestId: card.id, revision: card.revision, decision });
  const first = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
  expect(await decide(first, "allow_once")).toMatchObject({ status: "applied" });
  const second = (await until(view, (shown) => shown.approvals?.[0]?.reason === "Try again.")).approvals![0]!;
  expect(second.id).not.toBe(first.id);
  expect(await decide(first, "allow_once")).toMatchObject({ status: "rejected" });
  expect(await decide(second, "allow_once")).toMatchObject({ status: "applied" });
  await until(view, (shown) => shown.turn?.outcome === "completed");
  const finished = { type: "commandExecution", id: "exec-review", command: wrapped, status: "completed", exitCode: 0 };
  store.write(() => chats.reserve({ ...target, generation: view().generation, effort: "default",
    text: fixture([{ request: stdinRequest }, { item: finished }, { request: { ...stdinRequest, approvalId: "input-2" } }]) },
  crypto.randomUUID())).dispatch?.();
  const input = (await until(view, (shown) => !!shown.approvals?.length)).approvals![0]!;
  expect(input).toMatchObject({ tool: "Program input", reviewable: true,
    summary: { command: '"exit\\n"', runningProgram: "printf sample\n", programSession: "68296" } });
  expect(input.entryId).not.toBe("tool:exec-review");
  expect(await decide(input, "deny")).toMatchObject({ status: "applied" });
  const unknown = (await until(view, (shown) => !!shown.approvals?.some(({ id }) => id !== input.id))).approvals![0]!;
  expect(unknown).toMatchObject({ tool: "Program input", reviewable: false, cause: "stdin_program", actions: ["deny"] });
  expect(await decide(unknown, "deny")).toMatchObject({ status: "applied" });
  await until(view, (shown) => shown.turn?.outcome === "completed");
  expect(fakeRecords<{ result: { decision: string } }>(join(dir, "fake-state.json"), "approval-decision")
    .map(({ result }) => result.decision)).toEqual(["accept", "accept", "decline", "decline"]);
  expect(view().entries.find(({ id }) => id === "tool:exec-review")?.tool?.status).toBe("succeeded");
  expect(view().entries.find(({ id }) => id === "tool:exec-review")?.approval?.state).not.toBe("denied");
  await chats.close();
  const reopened = driver();
  const history = await until(() => reopened.view({ ...target, watchId: "reopen" }), (shown) => shown.state === "ready");
  expect(history.entries.find(({ id }) => id === "tool:exec-review")?.tool).toMatchObject({ status: "succeeded" });
  expect(history.entries.find(({ id }) => id === "tool:exec-review")?.approval?.state).not.toBe("denied");
});

test.each([
  ["grant root", "item/fileChange/requestApproval", { grantRoot: "/sample/out" }, "grant_root"],
  ["standalone permissions", "item/permissions/requestApproval", {}, "permissions_request"],
])("a %s request has no Allow even for a known edit", async (_, method, request, cause) => {
  const item = { type: "fileChange", id: "exec-review", status: "inProgress",
    changes: [{ path: "new.txt", kind: { type: "add" }, diff: "sample" }] };
  const { view } = await running(fixture([{ item, method, request }]));
  const card = (await until(view, (value) => !!value.approvals?.length)).approvals![0]!;
  expect(card).toMatchObject({ reviewable: false, cause, actions: ["deny"] });
});

test("native Plan and Default keep the effective model and effort on entry, exit and resume", async () => {
  const { set, turn, view, restart } = await stickyChat(listed(true), { model: "astra", model_reasoning_effort: "high" }, true);
  await set({ mode: "plan" });
  await turn("first");
  await set({ model: "sol" });
  await set({ effort: "medium" });
  await turn("second");
  await set({ mode: "acceptEdits" });
  expect(view().settings).toMatchObject({ model: "sol", effort: "medium" });
  await turn("third");
  await set({ model: "default" });
  await set({ effort: "default" });
  await restart();
  await turn("fourth");
  const high = { model: "astra", reasoning_effort: "high", developer_instructions: null };
  const medium = { model: "sol", reasoning_effort: "medium", developer_instructions: null };
  expect(fakeRecords(fakeState(), "collaboration")).toEqual([
    { text: "first", collaborationMode: { mode: "plan", settings: high } },
    { text: "second", collaborationMode: { mode: "plan", settings: medium } },
    { text: "third", collaborationMode: { mode: "default", settings: medium } },
    { text: "fourth", collaborationMode: { mode: "default", settings: high } },
  ]);
  expect(fakeRecords(fakeState(), "start")[0]).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false },
    approvalPolicy: "on-request", approvalsReviewer: "user" });
  expect(fakeRecords(fakeState(), "start")[2]).toMatchObject({ sandboxPolicy: { type: "workspaceWrite" } });
});

test("native Plan needs a known model, an ordinary turn can still start without one", async () => {
  await writeFile(join(dir, "config.json"), JSON.stringify({ model: "" }));
  await writeFile(join(dir, "models.json"), "[]");
  const { target, driver } = await chat(undefined, undefined, true);
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "w" });
  const { generation } = await until(view, (v) => v.state === "ready" && !!v.availableModels);
  store.write(() => chats.configure({ ...target, generation, mode: "plan" })).dispatch?.();
  say(chats, target, generation, "keep this draft");
  const ended = await until(view, (v) => !!v.turn && v.turn.outcome !== "running");
  expect(ended.turn?.outcome).toBe("failed");
  expect(ended.entries).toEqual([]);
  expect(nativeStarts()).toBe(0);
  store.write(() => chats.configure({ ...target, generation, mode: "default" })).dispatch?.();
  say(chats, target, generation, "ordinary");
  await until(view, (v) => v.turn?.outcome === "completed");
  expect(fakeRecords(fakeState(), "collaboration")).toEqual([{ text: "ordinary" }]);
});

test("a Codex without native Plan keeps its read-only turn and omits collaborationMode", async () => {
  const { set, turn } = await stickyChat();
  await set({ mode: "plan" });
  await turn("legacy");
  expect(fakeRecords(fakeState(), "collaboration")).toEqual([{ text: "legacy" }]);
  expect(fakeRecords(fakeState(), "start")[0]).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
});

test("unsupported Codex requestUserInput returns empty answers and only a generic notice", async () => {
  const secret = "private fixture question";
  await writeFile(fakeState() + ".review", JSON.stringify([{ method: "item/tool/requestUserInput",
    request: { questions: [{ id: "one", question: secret, isSecret: true }] } }]));
  const { view } = await running("Review fixture file");
  const ended = await until(view, (v) => v.turn?.outcome === "completed");
  expect(fakeRecords(fakeState(), "approval-decision")).toEqual([{ id: "fixture-1", result: { answers: {} } }]);
  expect(ended.entries.filter(({ role }) => role === "notice").map(({ text }) => text)).toEqual([
    "Codex asked a question in a way Lanehouse cannot show.",
  ]);
  expect(ended.requests).toBeUndefined();
  expect(JSON.stringify([ended, store.snapshot(), store.conversations.savedQuestions()])).not.toContain(secret);
});

test("a queued Codex turn consumes a finished plan, even before any page decides", async () => {
  const { target, driver } = await chat(undefined, undefined, true);
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "queued" });
  const { generation } = await until(view, (v) => v.state === "ready");
  store.write(() => chats.configure({ ...target, generation, mode: "plan" })).dispatch?.();
  say(chats, target, generation, "Plan a garden");
  expect(chats.enqueue({ ...target, generation, text: "Consider shade", effort: "default" }, crypto.randomUUID()).status).toBe("applied");
  const result = await until(view, (v) => !v.queue && v.turn?.outcome === "completed");
  expect(result.entries.filter(({ text }) => text.includes("A small garden"))).toHaveLength(1);
  expect(result.approvals).toBeUndefined();
  expect(store.snapshot().rows.filter(({ entity }) => entity === "request")).toEqual([]);
});

test.each(["turn/start", "workspace"])("an approved Codex plan explains a %s failure before the follow-up starts", async (cause) => {
  let remaining = Infinity;
  const p = await propose("Plan a garden", async () => remaining-- > 0);
  if (cause === "workspace") remaining = 1; // Pass the decision check, fail the send.
  else await writeFile(fakeState() + ".refuse", "");
  const decision = { ...p.decision(), decision: "allow_once" as const };
  expect((await p.chats.decide(decision)).status).toBe("applied");
  const shown = await until(p.view, (v) => v.turn?.outcome === "failed");
  expect(shown.activeRequestId).toBeUndefined();
  expect(nativeStarts()).toBe(cause === "workspace" ? 1 : 2);
  expect(shown.entries.filter(({ role, text }) => role === "notice" &&
    text === "The plan was approved, but Codex did not start. Write a message to continue.")).toHaveLength(1);
});

test("a Codex app server exit while a plan waits restores the same card and rejects the old decision", async () => {
  const p = await propose("Plan a garden exit");
  const old = p.decision();
  await writeFile(fakeState() + ".app-exit", "");
  const restored = await until(p.view, (v) => v.generation !== old.generation && v.activeRequestId === old.requestId);
  expect(restored.approvals).toMatchObject([{ reviewable: true, summary: { kind: "plan" } }]);
  expect((await p.chats.decide({ ...old, decision: "allow_once" })).code).toBe("STALE_REQUEST");
  expect((await p.chats.decide({ ...p.decision(), decision: "allow_once" })).status).toBe("applied");
  await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(nativeStarts()).toBe(2);
});

test("Codex plan decisions preserve the pending request if the follow-up cannot be admitted", async () => {
  const p = await propose();
  const target = p.decision();
  p.pick("auto");
  const original = p.chats.reserve;
  p.chats.reserve = () => ({ receipt: { status: "rejected", code: "SESSION_BUSY" } });
  expect(await p.chats.decide({ ...target, decision: "allow_once" })).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
  expect(store.get("request", target.requestId)).toBeDefined();
  expect(store.planReturn(target.sessionId)).toEqual({ mode: "acceptEdits", picked: "auto" });
  expect(nativeStarts()).toBe(1);
  p.chats.reserve = original;
  expect((await p.chats.decide({ ...target, decision: "allow_once" })).status).toBe("applied");
  await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(nativeStarts()).toBe(2);
});

test("Codex recovery keeps the waiting plan while provider discovery is pending", async () => {
  const p = await propose();
  const request = p.decision();
  await p.chats.close();
  const reopened = new CodexChats(store, new FakeClock(), () => ({ agent: store.get("agent", p.target.agentId)!, cwd: root }),
    async () => true, { command: process.execPath, args: ["--no-env-file", FAKE], supported: () => false, nativePlan: () => false,
      env: () => ({ FAKE_STATE: fakeState() }) });
  open.push(reopened);
  await reopened.recover();
  const shown = await until(() => reopened.view({ ...p.target, watchId: "after" }), (v) => v.state === "ready");
  expect(shown.activeRequestId).toBe(request.requestId);
  expect((await reopened.decide({ ...request, generation: shown.generation, decision: "allow_once" })).status).toBe("rejected");
  expect(store.get("request", request.requestId)).toBeDefined();
});

test("a signed-out Codex chat keeps the plan and mode until it can send the decision", async () => {
  const p = await propose();
  await p.restart(logOut);
  await until(p.view, (v) => v.auth?.state === "signed_out");
  const target = p.decision();
  expect(await p.chats.decide({ ...target, decision: "allow_once" })).toMatchObject({ code: "SIGN_IN_REQUIRED" });
  expect(p.view().activeRequestId).toBe(target.requestId);
  expect(store.get("session", p.target.sessionId)?.chatSettings?.mode).toBe("plan");
  await logIn();
  await until(() => p.view("again"), (v) => v.auth?.state === "signed_in");
  expect((await p.chats.decide({ ...target, decision: "allow_once" })).status).toBe("applied");
  await until(p.view, (v) => v.turn?.outcome === "completed");
  expect(nativeStarts()).toBe(2);
});

test("Keep planning with no model after resume preserves the Codex plan", async () => {
  const p = await propose();
  await p.restart(async () => {
    const history = await Bun.file(fakeState()).json();
    await writeFile(fakeState(), JSON.stringify({ ...history, model: "" }));
    await writeFile(join(dir, "models.json"), "[]");
  });
  const target = p.decision();
  expect(await p.chats.decide({ ...target, decision: "deny", reason: "Add mint" })).toMatchObject({ code: "INVALID_COMMAND" });
  expect(p.view().activeRequestId).toBe(target.requestId);
  expect(nativeStarts()).toBe(1);
});

test("an incompatible queued effort pauses without consuming a finished Codex plan", async () => {
  await writeFile(join(dir, "models.json"), JSON.stringify(listed(true)));
  const { target, driver } = await chat(undefined, undefined, true);
  const chats = driver();
  const view = () => chats.view({ ...target, watchId: "queued" });
  const { generation } = await until(view, (v) => v.state === "ready" && !!v.availableModels);
  store.write(() => chats.configure({ ...target, generation, mode: "plan" })).dispatch?.();
  say(chats, target, generation, "Plan a garden");
  expect(chats.enqueue({ ...target, generation, text: "Add mint", effort: "medium" }, crypto.randomUUID()).status).toBe("applied");
  store.write(() => chats.configure({ ...target, generation, model: "astra" })).dispatch?.();
  const shown = await until(view, (v) => !!v.queue?.paused);
  expect(nativeStarts()).toBe(1);
  expect(shown.approvals?.[0]).toMatchObject({ summary: { kind: "plan" } });
});
