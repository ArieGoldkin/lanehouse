import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { Window } from "happy-dom";
import type { ChatModel, ChatProfile, LaneDraft, Worktree } from "@lanehouse/contracts";
import type { ClientRuntime, GitProbe } from "../src/runtime.ts";

// The "Start a lane" card, on its own with a fake runtime.
const browser = new Window({ url: "http://127.0.0.1:47260/lanehouse/" });
const globals = Object.fromEntries((["document", "SVGElement", "Element", "Document", "ShadowRoot", "HTMLElement",
  "HTMLInputElement", "Node", "CustomEvent", "KeyboardEvent", "MouseEvent"] as const).map((key) => [key, browser[key]]));
const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);
Object.assign(globalThis, { ...globals, window: browser });
Bun.plugin({
  name: "vue-lane-card-test",
  setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
      const { descriptor } = parse(await Bun.file(path).text(), { filename: path });
      const { content } = compileScript(descriptor, { id: path, inlineTemplate: true });
      return { contents: content, loader: "ts" };
    });
  },
});
const { createApp, h, nextTick } = await import("vue");
const { default: LaneStartCard } = await import("../src/chats/LaneStartCard.vue");
const { draftCard, handCard, openHandCard, startCard } = await import("../src/chats/lane-cards.ts");

let unmount: (() => void) | undefined;
afterEach(() => unmount?.());
afterAll(async () => {
  for (const key of [...Object.keys(globals), "window"]) {
    const original = originalGlobals[key];
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  }
  await browser.close();
});

type Outcome = { status: string; code?: string; detail?: string };
const draft = (fields: Partial<LaneDraft> = {}): LaneDraft =>
  ({ id: crypto.randomUUID(), role: "build", agent: "codex", worktree: "new", task: "Fix the bell", ...fields });
const worktree = (root: string) => ({ id: crypto.randomUUID(), projectId: "p", root, state: "ready" }) as Worktree;
const both: ChatProfile[] = [{ id: "conversation", label: "Claude Code" }, { id: "codex-chat", label: "Codex" }];

function fakeRuntime(outcomes: (Outcome | Error)[], probe: GitProbe = { state: "repo", ref: "main", commit: "845dc49" } as GitProbe) {
  const answer = async () => {
    const next = outcomes.shift();
    if (next instanceof Error || !next) throw next ?? new Error("No answer");
    return next;
  };
  const sent: { op: string; args: Record<string, unknown> }[] = [];
  const runtime = {
    probeGit: async () => probe,
    startCommand: (input: (typeof sent)[number]) => { sent.push(input); return { id: "c1", receipt: answer() }; },
    command: (input: (typeof sent)[number]) => { sent.push(input); return answer(); },
    commandStatus: mock((_id: string) => answer()),
  };
  return { runtime: runtime as unknown as ClientRuntime, sent, asked: runtime.commandStatus };
}

async function settle() { for (let turn = 0; turn < 8; turn++) await nextTick(); }

async function show(card: ReturnType<typeof draftCard>, runtime: ClientRuntime, more: { profiles?: ChatProfile[]; worktrees?: Worktree[]; models?: ChatModel[] } = {}) {
  unmount?.();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(LaneStartCard, { card, runtime, projectRoot: "/work/demo-app", leadRoot: "/work/demo-app",
    worktrees: more.worktrees ?? [], profiles: more.profiles ?? both, models: more.models, disabled: false }));
  app.mount(host);
  unmount = () => { app.unmount(); host.remove(); };
  await settle();
  const task = host.querySelector("textarea")!;
  const radio = (text: string) => [...host.querySelectorAll("label")].find((label) => label.textContent!.includes(text))!.querySelector("input")!;
  const button = (text: string) => [...host.querySelectorAll("button")].find((found) => found.textContent!.includes(text))!;
  const select = (name: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`);
  const options = (name: string) => [...select(name)!.querySelectorAll("option")].map((option) => option.textContent!.trim());
  const pick = async (name: string, value: string) => {
    select(name)!.value = value;
    select(name)!.dispatchEvent(new browser.Event("change") as unknown as Event);
    await settle();
  };
  return { host, task, radio, button, select, options, pick, type: async (text: string) => {
    task.value = text;
    task.dispatchEvent(new browser.Event("input") as unknown as Event);
    await settle();
  } };
}

test("a lead's draft fills the card, and Start lane sends the fields as the user left them", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  const drafted = draft();
  const card = await show(draftCard("lead-1", drafted), runtime);
  expect(card.task.value).toBe("Fix the bell");
  expect(card.host.textContent).toContain("New, from main at 845dc49");
  expect(card.radio("New, from").checked).toBe(true);
  expect(card.radio("Codex").checked).toBe(true);
  expect(card.host.textContent).toContain("The lead fills this in; you can edit it. The lane gets only this task.");
  await card.type("Fix the bell, with a test");
  card.button("Start lane").click();
  await settle();
  expect(sent).toEqual([{ op: "lane.start", args: { leadSessionId: "lead-1", draftId: drafted.id, role: "build", agent: "codex",
    worktree: "new", task: "Fix the bell, with a test" } }]);
});

const modeLine = (host: HTMLElement) =>
  document.getElementById(host.querySelector('select[aria-label="Mode"]')!.getAttribute("aria-describedby")!)?.textContent;

test("a lead's draft describes the mode it drafted, for its agent", async () => {
  const { runtime } = fakeRuntime([]);
  const card = await show(draftCard("lead-1", draft({ mode: "plan" })), runtime);
  expect(card.select("Mode")!.value).toBe("plan");
  expect(modeLine(card.host)).toBe("For planning. Can read, and asks before it changes a file or goes online.");
});

test("a Claude model without Auto cannot be given Auto, and a draft with it shows Ask, which is what runs", async () => {
  const { runtime } = fakeRuntime([]);
  const models: ChatModel[] = [{ id: "opus", label: "Opus", supportsAutoMode: true }, { id: "haiku", label: "Haiku" }];
  const card = await show(draftCard("lead-1", draft({ agent: "claude", model: "haiku", mode: "auto" })), runtime, { models });
  const auto = () => card.select("Mode")!.querySelector<HTMLOptionElement>('option[value="auto"]')!;
  expect(auto().disabled).toBe(true);
  expect(card.select("Mode")!.value).toBe("default");
  expect(modeLine(card.host)).toStartWith("Can read. Asks before");
  await card.pick("Model", "opus");
  expect(auto().disabled).toBe(false);
  expect(card.select("Mode")!.value).toBe("auto");
  expect(modeLine(card.host)).toStartWith("Works mostly without asking you.");
});

test("the card has an optional Name, filled from the draft, and sends it only when there is one", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }, { status: "applied" }]);
  const named = await show(draftCard("lead-1", draft({ name: "Bell count" })), runtime);
  const field = () => named.host.querySelector<HTMLInputElement>("input[type=text]")!;
  expect(field().value).toBe("Bell count");
  field().value = " Bell sound ";
  field().dispatchEvent(new browser.Event("input") as unknown as Event);
  await settle();
  named.button("Start lane").click();
  await settle();
  expect((sent[0] as { args: { name?: string } }).args.name).toBe("Bell sound");
  openHandCard("lead-plain", "lead-plain");
  const plain = await show(handCard("lead-plain")!, runtime);
  expect(plain.host.querySelector<HTMLInputElement>("input[type=text]")!.placeholder).toBe("Optional, two to four words");
  await plain.type("Say hello");
  plain.button("Start lane").click();
  await settle();
  expect("name" in (sent[1] as { args: object }).args).toBe(false);
});

test("edits outlive a new view of the same draft and a switch to another chat", async () => {
  const { runtime } = fakeRuntime([]);
  const drafted = draft();
  await (await show(draftCard("lead-1", drafted), runtime)).type("Edited");
  expect((await show(draftCard("lead-1", { ...drafted }), runtime)).task.value).toBe("Edited");
});

test("a failed start keeps every field, says why in one line, and starts again", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "rejected", code: "UNAVAILABLE", detail: "Codex not found" }, { status: "applied" }]);
  const card = await show(draftCard("lead-1", draft({ worktree: "/work/peek" })), runtime);
  await card.type("Edited");
  card.button("Start lane").click();
  await settle();
  expect(card.host.querySelector("[role=alert]")!.textContent).toBe(
    "Could not start the lane: Codex not found. Your fields are kept; fix it and press Start lane again.");
  expect([card.task.value, card.radio("Codex").checked, card.radio("Existing: peek").checked]).toEqual(["Edited", true, true]);
  card.button("Start lane").click();
  await settle();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]!);
  expect(card.host.querySelector("[role=alert]")).toBeNull();
});

test("a start the browser stopped waiting for is asked about, never sent twice", async () => {
  const { runtime, sent, asked } = fakeRuntime([new Error("timed out"), { status: "accepted" }, { status: "applied" }]);
  openHandCard("lead-slow", "lead-slow");
  const card = await show(handCard("lead-slow")!, runtime);
  await card.type("Slow");
  card.button("Start lane").click();
  await settle();
  expect(card.button("Starting…").disabled).toBe(true);
  // A reload now must not offer the same lane again.
  expect(browser.sessionStorage.length).toBe(0);
  await Bun.sleep(4300);
  expect(asked.mock.calls).toEqual([["c1"], ["c1"]]);
  expect(sent).toHaveLength(1);
  expect(handCard("lead-slow")).toBeUndefined();
}, 10_000);

test("a server that is not ready to say how a start went is asked again", async () => {
  const { runtime, sent, asked } = fakeRuntime([new Error("timed out"), { status: "rejected", code: "NOT_READY" }, { status: "applied" }]);
  openHandCard("lead-not-ready", "lead-not-ready");
  const card = await show(handCard("lead-not-ready")!, runtime);
  await card.type("Slow");
  card.button("Start lane").click();
  await Bun.sleep(2300);
  expect(asked.mock.calls).toHaveLength(1);
  expect(card.host.querySelector("[role=alert]")?.textContent).toBeUndefined();
  expect(card.button("Starting…").disabled).toBe(true);
  await Bun.sleep(2000);
  expect(sent).toHaveLength(1);
  expect(handCard("lead-not-ready")).toBeUndefined();
}, 10_000);

test("a card opened by hand is empty, needs a task, and Cancel only closes it", async () => {
  const { runtime, sent } = fakeRuntime([]);
  openHandCard("lead-2", "lead-2");
  const card = await show(handCard("lead-2")!, runtime);
  expect(card.task.value).toBe("");
  expect(card.radio("Claude").checked).toBe(true);
  expect(card.button("Start lane").disabled).toBe(true);
  expect(card.host.textContent).not.toContain("The lead fills this in");
  card.button("Cancel").click();
  expect(handCard("lead-2")).toBeUndefined();
  expect(sent).toEqual([]);
});

test("Cancel on a lead's draft discards it on the server", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  const drafted = draft();
  (await show(draftCard("lead-1", drafted), runtime)).button("Cancel").click();
  expect(sent).toEqual([{ op: "lane.draft_discard", args: { leadSessionId: "lead-1", draftId: drafted.id } }]);
});

test("Codex is off with the server's reason when it cannot start", async () => {
  const { runtime } = fakeRuntime([]);
  openHandCard("lead-3", "lead-3");
  const card = await show(handCard("lead-3")!, runtime, { profiles: [both[0]!, { id: "codex-chat", label: "Codex", unavailable: "Codex not found" }] });
  expect(card.radio("Codex").disabled).toBe(true);
  expect(card.host.textContent).toContain("Codex not found");
  expect((await show(handCard("lead-3")!, runtime)).radio("Codex").disabled).toBe(false);
});

test("Existing offers the newest worktree, else the lead's folder; without git that is the only choice", async () => {
  const { runtime } = fakeRuntime([]);
  openHandCard("lead-4", "lead-4");
  const worktrees = [worktree("/work/demo-app"), worktree("/work/demo-app-peek")];
  expect((await show(handCard("lead-4")!, runtime, { worktrees })).radio("Existing: demo-app-peek").value).toBe("/work/demo-app-peek");
  openHandCard("lead-5", "lead-5");
  const plain = await show(handCard("lead-5")!, fakeRuntime([], { state: "not_repo" } as GitProbe).runtime);
  expect(plain.radio("not a git repository").disabled).toBe(true);
  expect(plain.radio("Existing: demo-app").checked).toBe(true);
  expect(handCard("lead-5")!.worktree).toBe("here");
});

test("several existing worktrees are a select; the one the user picks stays when a newer one appears or New is tried", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  openHandCard("lead-6", "lead-6");
  const worktrees = [worktree("/work/demo-app"), worktree("/work/demo-app-peek"), worktree("/work/older")];
  const card = await show(handCard("lead-6")!, runtime, { worktrees });
  expect(card.options("Existing worktree")).toEqual(["demo-app-peek", "older"]);
  expect(card.radio("New, from").checked).toBe(true);
  await card.pick("Existing worktree", "/work/older");
  expect(card.radio("Existing:").checked).toBe(true);
  card.radio("New, from").click();
  await settle();
  const later = await show(handCard("lead-6")!, runtime, { worktrees: [worktree("/work/newer"), ...worktrees] });
  expect(later.options("Existing worktree")).toEqual(["newer", "demo-app-peek", "older"]);
  expect(later.select("Existing worktree")!.value).toBe("/work/older");
  later.radio("Existing:").click();
  await later.type("Go");
  later.button("Start lane").click();
  expect(sent[0]!.args.worktree).toBe("/work/older");
});

const claudeModels: ChatModel[] = [{ id: "default", label: "Default", effortLevels: ["low", "high"] },
  { id: "opus", label: "Opus 5.5", effortLevels: ["high", "max"] }, { id: "haiku", label: "Haiku 5.5" }];

test("Model and Effort start on Lanehouse's default; Effort follows the model, and another agent kind resets both", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  openHandCard("lead-7", "lead-7");
  const codex = { ...both[1]!, models: [{ id: "default", label: "Default" }, { id: "gpt-a", label: "GPT A", effortLevels: ["low" as const] }] };
  const card = await show(handCard("lead-7")!, runtime, { models: claudeModels, profiles: [both[0]!, codex] });
  // A Claude card starts on Opus at medium; Claude Code's own setting is named as such.
  expect([card.select("Model")!.value, card.select("Effort")!.value]).toEqual(["opus", "medium"]);
  expect(card.options("Model")).toEqual(["Claude Code's setting", "Opus 5.5", "Haiku 5.5"]);
  await card.pick("Model", "default");
  expect(card.select("Effort")!.value).toBe("default");
  expect(card.options("Effort")).toEqual(["Default", "Low", "High"]);
  await card.pick("Effort", "high");
  await card.pick("Model", "opus");
  expect(card.select("Effort")!.value).toBe("high");
  await card.pick("Model", "haiku");
  expect([card.select("Effort")!.value, card.options("Effort")]).toEqual(["default", ["Default"]]);
  card.radio("Codex").click();
  await settle();
  expect([card.select("Model")!.value, card.options("Model")]).toEqual(["default", ["Default", "GPT A"]]);
  await card.pick("Model", "gpt-a");
  await card.pick("Effort", "low");
  expect([...card.select("Mode")!.options].filter(({ disabled }) => disabled).map(({ value }) => value)).toEqual([]);
  await card.pick("Mode", "acceptEdits");
  await card.type("Go");
  card.button("Start lane").click();
  expect(sent[0]!.args).toMatchObject({ agent: "codex", model: "gpt-a", effort: "low", mode: "acceptEdits" });
});

test("Codex offers only Default until its list is known; a draft's own model and effort still show", async () => {
  const { runtime } = fakeRuntime([]);
  openHandCard("lead-8", "lead-8");
  const plain = await show(handCard("lead-8")!, runtime, { models: claudeModels });
  plain.radio("Codex").click();
  await settle();
  expect([plain.options("Model"), plain.options("Effort")]).toEqual([["Default"], ["Default"]]);
  const drafted = await show(draftCard("lead-8", draft({ model: "gpt-b", effort: "high" })), runtime, { models: claudeModels });
  expect([drafted.select("Model")!.value, drafted.select("Effort")!.value]).toEqual(["gpt-b", "high"]);
});

// A Claude card starts on Lanehouse's default, Opus at medium, and says so; Claude Code's own
// setting is a choice of its own, sent as such.
test("a Claude card starts on Opus at medium, and Claude Code's setting is sent by name", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }, { status: "applied" }]);
  openHandCard("lead-default-model", "lead-default-model");
  const card = await show(handCard("lead-default-model")!, runtime, { models: claudeModels });
  expect([card.select("Model")!.value, card.select("Effort")!.value]).toEqual(["opus", "medium"]);
  expect(card.options("Model")[0]).toBe("Claude Code's setting");
  await card.type("Go");
  card.button("Start lane").click();
  expect(sent[0]!.args).toMatchObject({ agent: "claude", model: "opus", effort: "medium" });
  const drafted = await show(draftCard("lead-default-model-2", draft({ agent: "claude" })), runtime, { models: claudeModels });
  expect([drafted.select("Model")!.value, drafted.select("Effort")!.value]).toEqual(["opus", "medium"]);
  await drafted.pick("Model", "default");
  await drafted.pick("Effort", "default");
  drafted.button("Start lane").click();
  expect(sent[1]!.args).toMatchObject({ model: "default", effort: "default" });
});

test("a draft on Claude Code's own model shows it, with Claude Code's own level", async () => {
  const { runtime } = fakeRuntime([]);
  const own = await show(draftCard("lead-own-model", draft({ agent: "claude", model: "default" })), runtime, { models: claudeModels });
  expect([own.select("Model")!.value, own.select("Effort")!.value]).toEqual(["default", "default"]);
});

test("a start says which chat the new lane has, also when the answer comes late; a refused one says none", async () => {
  const chat = { result: { sessionId: "new-chat" } };
  const { runtime } = fakeRuntime([{ status: "applied", ...chat }, new Error("timed out"), { status: "applied", ...chat },
    { status: "rejected", code: "UNAVAILABLE", detail: "Codex not found" }]);
  const start = () => startCard(runtime, openHandCard("lead-9", "lead-9"));
  expect(await start()).toBe("new-chat");
  expect(await start()).toBe("new-chat");
  expect(await start()).toBeUndefined();
  expect(handCard("lead-9")!.problem).toContain("Codex not found");
}, 10_000);

test("what you typed for a new lane stays with the project when another chat becomes its lead, who then starts it", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  openHandCard("project", "old-lead").task = "Half a thought";
  const card = openHandCard("project", "new-lead");
  expect(card.task).toBe("Half a thought");
  await startCard(runtime, card);
  expect(sent[0]!.args).toMatchObject({ leadSessionId: "new-lead", task: "Half a thought" });
  expect(handCard("project")).toBeUndefined();
});

test("a new lead turns the old lead's folder into a New worktree; another folder and the same lead change nothing", () => {
  const card = openHandCard("moved", "old-lead");
  Object.assign(card, { worktree: "here", folder: "here" });
  openHandCard("moved", "old-lead");
  expect([card.worktree, card.leadChanged]).toEqual(["here", undefined]);
  openHandCard("moved", "new-lead");
  expect([card.worktree, card.folder, card.leadChanged]).toEqual(["new", undefined, true]);
  const named = openHandCard("named", "old-lead");
  Object.assign(named, { worktree: "/work/peek", folder: "/work/peek" });
  openHandCard("named", "new-lead");
  expect([named.worktree, named.leadChanged]).toEqual(["/work/peek", undefined]);
});

test("the form says that the folder changed because the lead did, until you choose one yourself", async () => {
  const { runtime, sent } = fakeRuntime([{ status: "applied" }]);
  Object.assign(openHandCard("said", "old-lead"), { task: "Fix the bell", worktree: "here", folder: "here" });
  const card = await show(openHandCard("said", "new-lead"), runtime);
  const said = () => card.host.querySelector(".lane-card-changed")?.textContent;
  expect(card.radio("New, from main").checked).toBe(true);
  expect(said()).toBe("The project's lead changed, so this is a New worktree now. It was the old lead's folder.");
  card.radio("Existing:").click();
  await settle();
  expect(said()).toBeUndefined();
  card.button("Start lane").click();
  await settle();
  expect(sent[0]!.args).toMatchObject({ leadSessionId: "new-lead", worktree: "here" });
});

test("in a project that is not a git repository the form names the new lead's folder instead, also while it is open", async () => {
  Object.assign(openHandCard("no-git", "old-lead"), { worktree: "here", folder: "here" });
  const card = await show(handCard("no-git")!, fakeRuntime([], { state: "not_repo" } as GitProbe).runtime);
  openHandCard("no-git", "new-lead");
  await settle();
  expect(handCard("no-git")!.worktree).toBe("here");
  expect(card.host.querySelector(".lane-card-changed")!.textContent).toBe("The project's lead changed, so the folder is the new lead's now: demo-app.");
});
