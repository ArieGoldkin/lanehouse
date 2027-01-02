import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import type { ChatProfile, Entity, Lane, Status } from "@lanehouse/contracts";
import { Window } from "happy-dom";
import { ClientRuntime } from "../src/runtime.ts";
import { buildChatActionMenu } from "../src/chats/chat-actions.ts";
import * as model from "../src/chats/model.ts";

// Home is the first screen. Its groups, its phrases, how the app reaches it, and the palette.
const browser = new Window({ url: "http://127.0.0.1:47260/pair/" });
const globals = {
  ...Object.fromEntries((["document", "SVGElement", "Element", "Document", "ShadowRoot", "HTMLElement", "HTMLInputElement",
    "Node", "NodeFilter", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "MutationObserver", "ResizeObserver"] as const)
    .map((key) => [key, browser[key]])),
  window: browser,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
  cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
};
const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);
Object.assign(globalThis, globals);
Bun.plugin({
  name: "vue-home-test",
  setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
      const { descriptor } = parse(await Bun.file(path).text(), { filename: path });
      const { content } = compileScript(descriptor, { id: path, inlineTemplate: true });
      return { contents: content, loader: "ts" };
    });
  },
});
mock.module("../src/terminal-surface.ts", () => ({
  createTerminalSurface: () => ({ focus() {}, dispose() {}, setWritable() {}, refreshTheme() {}, setGrid() {}, reset() {}, async write() {} }),
}));
const { createApp, h, nextTick } = await import("vue");
const { default: App } = await import("../src/App.vue");

const stamp = "2026-12-22T12:00:00.000Z";
const projectId = crypto.randomUUID();
const worktreeId = crypto.randomUUID();
const root = "/tmp/garden";
const base: Entity[] = [
  { entity: "project", value: { id: projectId, root } },
  { entity: "worktree", value: { id: worktreeId, projectId, root, branch: "main" } },
];
type Made = { id: string; agentId: string; rows: Entity[] };

function chat(title: string, status: Status["value"], options: { mode?: "terminal" | "protocol"; seen?: boolean; profile?: string } = {}): Made {
  const id = crypto.randomUUID();
  const agentId = crypto.randomUUID();
  return { id, agentId, rows: [
    { entity: "session", value: { id, title, projectId, worktreeId, createdAt: stamp, updatedAt: stamp,
      ...(options.seen !== undefined && { latestReply: { agentId, turnId: crypto.randomUUID(), seen: options.seen } }) } },
    { entity: "agent", value: { id: agentId, sessionId: id, worktreeId, role: "chat", profile: options.profile ?? "conversation",
      mode: options.mode ?? "protocol", capabilities: [], status: { value: status, source: "lifecycle", observedAt: stamp } } },
  ] };
}

function lane(title: string, state: Lane["state"], extra: Partial<Lane> = {}, status: Status["value"] = "ready"): Made {
  const made = chat(title, status, extra.provider === "terminal" ? { mode: "terminal" } : {});
  made.rows.push({ entity: "lane", value: { id: crypto.randomUUID(), sessionId: made.id, projectId, worktreeId, title,
    role: "build", provider: "claude", state, startedAt: stamp, ...extra } });
  return made;
}

const report = (kind: "DONE" | "CHECKPOINT" | "BLOCKED", word: string, text = "") =>
  ({ report: { kind, word, line: `STATUS: ${word}${text && ` ${text}`}` } });
const rosterChat = (made: Made) => model.projectChats([...base, ...made.rows]).chats.get(made.id)!;

let unmount: (() => void) | undefined;
let restoreViewport: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  restoreViewport?.();
  unmount = restoreViewport = undefined;
  browser.history.replaceState(null, "", "/pair/");
  browser.localStorage.clear();
  browser.sessionStorage.clear();
});
afterAll(async () => {
  for (const key of Object.keys(globals)) {
    const original = originalGlobals[key];
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  }
  await browser.close();
});

async function settle() { for (let turn = 0; turn < 8; turn++) await nextTick(); }

async function open(hash: string, chats: Made[], configure?: (runtime: ClientRuntime) => void) {
  unmount?.();
  browser.history.replaceState(null, "", "/pair/" + hash);
  const runtime = new ClientRuntime({ origin: browser.location.origin, fetch, openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.state = { connection: "live", rows: [...(chats.length ? base : []), ...chats.flatMap(({ rows }) => rows)] };
  configure?.(runtime);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(() => h(App, { runtime }));
  app.mount(host);
  unmount = () => { app.unmount(); host.remove(); };
  await settle();
  return host;
}

async function go(hash: string) {
  browser.history.replaceState(null, "", hash);
  browser.dispatchEvent(new browser.Event("hashchange"));
  await settle();
}

function phone() {
  const matchMedia = window.matchMedia.bind(window);
  let matches = true;
  const changed: (() => void)[] = [];
  const spy = spyOn(window, "matchMedia").mockImplementation((query) => {
    const result = matchMedia(query);
    if (query === "(max-width: 900px)") {
      Object.defineProperty(result, "matches", { get: () => matches });
      result.addEventListener = ((_type: string, listener: () => void) => { changed.push(listener); }) as typeof result.addEventListener;
    }
    return result;
  });
  restoreViewport = () => spy.mockRestore();
  return (small: boolean) => { matches = small; for (const listener of changed) listener(); };
}

const home = (host: Element) => host.querySelector<HTMLElement>("[data-home]");
const group = (host: Element, name: string) => [...home(host)?.querySelectorAll(`[data-home-group="${name}"] li`) ?? []]
  .map((row) => [row.querySelector(".home-title")?.textContent, row.querySelector(".home-phrase")?.textContent]);
const roomTitle = (host: Element) => host.querySelector(".room-header .room-name")?.textContent;
const button = (host: Element, text: string) => [...host.querySelectorAll<HTMLElement>("button, a")]
  .find((node) => node.textContent?.trim() === text || node.getAttribute("aria-label") === text);

test("lanePhrase says in one phrase why each lane is where it is", () => {
  const phrase = (made: Made) => model.lanePhrase(rosterChat(made));
  expect(phrase(lane("a", "waiting_on_you", {}, "waiting_question"))).toBe("Asks you a question");
  expect(phrase(lane("a", "waiting_on_you", {}, "waiting_approval"))).toBe("Asks for your approval");
  expect(phrase(lane("a", "waiting_on_you"))).toBe("Waiting on you");
  expect(phrase(lane("a", "waiting_on_you", { provider: "terminal" }))).toBe(model.CODEX_ASKS_LABEL);
  expect(phrase(lane("a", "reported", report("BLOCKED", "BLOCKED", "needs a key")))).toBe("BLOCKED needs a key");
  expect(phrase(lane("a", "reported", report("DONE", "DONE")))).toBe("DONE");
  expect(phrase(lane("a", "reported"))).toBe("Reported");
  expect(phrase(lane("a", "ended_without_status"))).toBe("Ended without a STATUS line");
  expect(phrase(lane("a", "stopped"))).toBe("Stopped");
  expect(phrase(lane("a", "starting"))).toBe("Starting");
  expect(phrase(lane("a", "working", {}, "working"))).toBe("Working");
  expect(model.lanePhrase(rosterChat(lane("a", "working", {}, "working")), "Working 4m")).toBe("Working 4m");
});

test("lanePhrase covers standalone chats", () => {
  const phrase = (made: Made) => model.lanePhrase(rosterChat(made));
  expect(phrase(chat("a", "waiting_question"))).toBe("Asks you a question");
  expect(phrase(chat("a", "waiting_approval"))).toBe("Asks for your approval");
  expect(phrase(chat("a", "working"))).toBe("Working");
  expect(phrase(chat("a", "waiting"))).toBe("Waiting");
  expect(phrase(chat("a", "ready", { seen: false }))).toBe("New reply");
  expect(phrase(chat("a", "ready", { seen: true }))).toBe("Ready");
});

test("Home's needs-you group is the one that is counted; DONE lanes and unread replies are finished; read idle chats stay away", () => {
  const made = [lane("asks", "waiting_on_you", {}, "waiting_question"), lane("blocked", "reported", report("BLOCKED", "BLOCKED")),
    lane("silent", "ended_without_status"), lane("stopped", "stopped"), chat("approval", "waiting_approval"),
    lane("busy", "working", {}, "working"), chat("replying", "working"),
    lane("done", "reported", report("DONE", "DONE")), chat("unread", "ready", { seen: false }), chat("read", "ready", { seen: true }), chat("idle", "ready")];
  const chats = [...model.projectChats([...base, ...made.flatMap(({ rows }) => rows)]).chats.values()];
  const groups = model.arrangeChats(chats).groups;
  const titles = (rows: model.Chat[]) => rows.map(({ title }) => title).sort();
  expect(titles(groups.needs)).toEqual(["approval", "asks", "blocked", "silent", "stopped"]);
  expect(groups.needs).toHaveLength(model.countChats(chats).needs);
  expect(titles(groups.working)).toEqual(["busy", "replying"]);
  expect(titles(groups.finished)).toEqual(["done", "unread"]);
});

test("Home counts lanes that need you, groups the rest, and leaves finished ones out of the number", async () => {
  const host = await open("#/", [lane("Commit fix", "waiting_on_you", {}, "waiting_question"), lane("Key", "reported", report("BLOCKED", "BLOCKED", "needs a key")),
    lane("Docs", "working", {}, "working"), lane("Labels", "reported", report("DONE", "DONE", "tests pass"))]);
  expect(home(host)?.querySelector("h1")?.textContent).toBe("2 lanes need you");
  expect(group(host, "needs")).toContainEqual(["Commit fix", "Asks you a question"]);
  expect(group(host, "needs")).toContainEqual(["Key", "BLOCKED needs a key"]);
  expect(group(host, "working")).toEqual([["Docs", "Working"]]);
  expect(group(host, "finished")).toEqual([["Labels", "DONE tests pass"]]);
  expect(home(host)?.textContent).toContain("garden");
  expect(home(host)?.textContent).not.toMatch(/merge|landed/iu);
});

test("the headline names one lane, mixed chats, and nothing", async () => {
  const title = (host: Element) => home(host)?.querySelector("h1")?.textContent;
  const asks = lane("Asks", "waiting_on_you", {}, "waiting_question");
  expect(title(await open("#/", [asks]))).toBe("1 lane needs you");
  expect(title(await open("#/", [asks, chat("Plain", "waiting_question")]))).toBe("2 chats need you");
  const quiet = await open("#/", [chat("Plain", "ready")]);
  expect(title(quiet)).toBe("Nothing needs you");
  expect(home(quiet)?.textContent).toContain("Nothing is running.");
  expect(home(quiet)?.querySelector('[data-home-group="finished"]')).toBeNull();
});

test("a row opens its chat, and Answer is only on a chat with a pending request", async () => {
  const asks = lane("Asks", "waiting_on_you", {}, "waiting_question");
  const blocked = lane("Blocked", "reported", report("BLOCKED", "BLOCKED"));
  let host = await open("#/", [asks, blocked]);
  const answers = [...home(host)!.querySelectorAll<HTMLElement>("button")].filter((node) => node.textContent?.trim() === "Answer");
  expect(answers.map((node) => node.getAttribute("aria-label"))).toEqual(["Answer Asks"]);
  answers[0]!.click();
  await settle();
  expect(browser.location.hash).toBe("#/chat/" + asks.id);
  expect(roomTitle(host)).toBe("Asks");
  host = await open("#/", [asks, blocked]);
  const row = [...home(host)!.querySelectorAll("a")].find((node) => node.textContent?.includes("Blocked"))!;
  expect(row.getAttribute("href")).toEndWith("#/chat/" + blocked.id);
  row.click();
  await settle();
  expect(roomTitle(host)).toBe("Blocked");
});

test("a lane that waits in its terminal has Answer too, and it opens that lane", async () => {
  const codex = lane("Codex lane", "waiting_on_you", { provider: "terminal" });
  const host = await open("#/", [codex]);
  button(home(host)!, "Answer Codex lane")!.click();
  await settle();
  expect(browser.location.hash).toBe("#/chat/" + codex.id);
});

test("Answer waits for the connection; the rows stay readable", async () => {
  const host = await open("#/", [chat("Asks", "waiting_question")], (runtime) => { runtime.state = { ...runtime.state, connection: "reconnecting" }; });
  expect(group(host, "needs")).toEqual([["Asks", "Asks you a question"]]);
  expect(button(home(host)!, "Answer Asks")!.hasAttribute("disabled")).toBe(true);
});

test("an empty app offers Start a new chat on Home, on a phone too", async () => {
  for (const small of [false, true]) {
    if (small) phone();
    const host = await open("", []);
    expect(home(host)?.textContent).toContain("Work with one agent, or let a lead run several for you.");
    button(home(host)!, "Start a new chat")!.click();
    await settle();
    expect(host.querySelector(".new-chat-dialog")).not.toBeNull();
  }
});

test("a launch opens Home, whatever chat was last open and wherever it was started", async () => {
  const plain = chat("Plain", "ready");
  for (const startingProject of [undefined, root, "/tmp/new-folder"]) {
    browser.localStorage.setItem("lanehouse.chats.location", "#/chat/" + plain.id);
    const host = await open("", [plain], (runtime) => { runtime.state = { ...runtime.state, ...(startingProject && { startingProject }) }; });
    expect(home(host)).not.toBeNull();
    expect(host.querySelector(".room-header, .new-chat-dialog")).toBeNull();
    expect(browser.location.hash).toBe("");
  }
});

test("the starting project is still where + starts a chat from Home", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "rejected", code: "CAPACITY", commandId: worktreeId, requestId: worktreeId }));
  const host = await open("", [chat("Plain", "ready")], (runtime) => {
    runtime.command = command;
    runtime.state = { ...runtime.state, startingProject: "/tmp/new-folder", chatProfiles: [{ id: "conversation", label: "Claude chat" }] };
  });
  await choose(host, "New Claude Code chat");
  expect(command.mock.calls[0]?.[0]).toMatchObject({ op: "session.open", args: { projectRoot: "/tmp/new-folder", profile: "conversation" } });
});

test("a direct link opens its chat, and Back and forward move between it and Home", async () => {
  const plain = chat("Plain", "ready");
  const host = await open("#/chat/" + plain.id, [plain]);
  expect(roomTitle(host)).toBe("Plain");
  expect(home(host)).toBeNull();
  await go("#/");
  expect(home(host)).not.toBeNull();
  await go("#/chat/" + plain.id);
  expect(roomTitle(host)).toBe("Plain");
});

test("on a phone #/ is Home, its arrow opens the list at #/chats, and a chat's arrow returns to the list", async () => {
  phone();
  const plain = chat("Plain", "ready", { seen: false });
  const host = await open("", [plain]);
  const list = () => !!host.querySelector(".chats-view.phone-list");
  expect(list()).toBe(false);
  home(host)!.querySelector<HTMLElement>('a[aria-label="Projects"]')!.click();
  await settle();
  expect(browser.location.hash).toBe("#/chats");
  expect(list()).toBe(true);
  host.querySelector<HTMLElement>(`[data-chat-row="${plain.id}"]`)!.click();
  await settle();
  expect(list()).toBe(false);
  host.querySelector<HTMLElement>('.room-header a[aria-label="Projects"]')!.click();
  await settle();
  expect(browser.location.hash).toBe("#/chats");
  button(host, "Lanehouse")!.click();
  await settle();
  expect(list()).toBe(false);
  expect(home(host)).not.toBeNull();
});

test("on a wide screen #/chats shows Home beside the list", async () => {
  const host = await open("#/chats", [chat("Plain", "ready")]);
  expect(home(host)).not.toBeNull();
  expect(host.querySelector(".list")).not.toBeNull();
});

const besides = (runtime: ClientRuntime) => { runtime.openBeside = () => {
  const second = new ClientRuntime({ origin: browser.location.origin, fetch, openSocket: () => { throw new Error("Unexpected socket"); } });
  second.state = runtime.state;
  return second;
}; };
const rooms = (host: Element) => [...host.querySelectorAll(".room-header .room-name")].map((node) => node.textContent);
const focusedRoom = (host: Element) => host.querySelector(".room-header[data-chat-focus] .room-name")?.textContent;
const splitOf = (primary: Made, beside: Made, focusedSlot = 0) =>
  JSON.stringify({ primary: primary.id, beside: beside.id, primarySlot: 0, focusedSlot, ratio: 0.5 });

test("after a restart, opening either chat of a saved split brings both back, with the opened one in focus", async () => {
  const left = chat("Left", "ready", { seen: false });
  const right = chat("Right", "ready", { seen: false });
  const other = chat("Other", "ready", { seen: false });
  const saved = splitOf(left, right);
  for (const [opened, expected] of [[left, ["Left", "Right"]], [right, ["Left", "Right"]], [other, ["Other"]]] as const) {
    browser.localStorage.setItem("lanehouse.chats.split", saved);
    const host = await open("", [left, right, other], besides);
    expect(home(host)).not.toBeNull();
    host.querySelector<HTMLElement>(`[data-home] a[href$="${opened.id}"]`)!.click();
    await settle();
    expect(rooms(host)).toEqual([...expected]);
    if (expected.length === 2) expect(focusedRoom(host)).toBe(opened === left ? "Left" : "Right");
  }
});

test("a saved split waits while another chat is opened first", async () => {
  const [left, right, other] = [chat("Left", "ready"), chat("Right", "ready"), chat("Other", "ready")];
  browser.localStorage.setItem("lanehouse.chats.split", splitOf(left, right));
  const host = await open("", [left, right, other], besides);
  await go("#/chat/" + other.id);
  expect(rooms(host)).toEqual(["Other"]);
  await go("#/");
  await go("#/chat/" + left.id);
  expect(rooms(host)).toEqual(["Left", "Right"]);
});

test("a chat opened at phone width keeps the focus when the window widens and its split returns", async () => {
  const [left, right] = [chat("Left", "ready"), chat("Right", "ready")];
  browser.localStorage.setItem("lanehouse.chats.split", splitOf(left, right, 1));
  const resize = phone();
  const host = await open("", [left, right], besides);
  await go("#/chat/" + left.id);
  expect(rooms(host)).toEqual(["Left"]);
  resize(false);
  await settle();
  expect(rooms(host)).toEqual(["Left", "Right"]);
  expect(focusedRoom(host)).toBe("Left");
});

test("a chat whose conversation failed needs you: Home lists it, counts it, and never under Finished", async () => {
  const failed = chat("Failed", "unknown", { seen: false });
  for (const row of failed.rows) if (row.entity === "agent") row.value.status = { ...row.value.status, reason: "failed" };
  const host = await open("#/", [failed, chat("Fine", "ready", { seen: false })]);
  expect(group(host, "needs")).toContainEqual(["Failed", "Stopped"]);
  const mark = (title: string) => [...home(host)!.querySelectorAll("li")].find((row) => row.textContent?.includes(title))!.querySelector("svg")!.getAttribute("class");
  expect(mark("Fine")).toContain("lucide-check");
  expect(mark("Failed")).not.toContain("lucide-check");
});

test("on a phone Peek closes when the page behind it changes", async () => {
  phone();
  const host = await open("#/chats", [chat("Plain", "ready")]);
  button(host, "Peek at Plain")!.click();
  await settle();
  expect(host.querySelector(".chats-peek")).not.toBeNull();
  button(host, "Lanehouse")!.click();
  await settle();
  expect(host.querySelectorAll(".chats-peek")).toHaveLength(0);
  expect(host.querySelector(".main")!.hasAttribute("inert")).toBe(false);
});

test("on a phone a closed chat leaves for the list, as before; on a wide screen for Home", async () => {
  for (const small of [true, false]) {
    if (small) phone();
    const plain = chat("Plain", "ready");
    const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: plain.id, requestId: plain.id }));
    const host = await open("#/chat/" + plain.id, [plain], (runtime) => { runtime.command = command; });
    await choose(host, "Close…", "Close Plain");
    expect(document.querySelector("[data-close-chat-confirm]")).toBeNull();
    await settle();
    expect(command.mock.calls.map(([request]) => request.op)).toEqual(["session.close"]);
    expect(browser.location.hash).toBe(small ? "#/chats" : "#/");
    restoreViewport?.();
    restoreViewport = undefined;
  }
});

async function choose(host: Element, label: string, query = "") {
  button(host, "Command palette")!.click();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await settle();
  if (query) {
    const input = document.querySelector<HTMLInputElement>('[aria-label="Search commands"]')!;
    input.value = query;
    input.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: query }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await settle();
  }
  const option = [...host.ownerDocument.querySelectorAll<HTMLElement>(".command-option")].find((node) => node.querySelector(".command-label")?.textContent === label);
  expect(option, label).toBeDefined();
  option!.click();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await settle();
  return option!;
}

test("the palette opens Home", async () => {
  const plain = chat("Plain", "ready");
  const host = await open("#/chat/" + plain.id, [plain]);
  await choose(host, "Home");
  expect(browser.location.hash).toBe("#/");
  expect(home(host)).not.toBeNull();
});

const agents: ChatProfile[] = [{ id: "conversation", label: "Claude chat" }, { id: "codex-chat", label: "Codex" }];

test.each([["New Claude Code chat", { profile: "conversation", title: "Claude chat" }], ["New Codex chat", { profile: "codex-chat", title: "Codex chat" }]] as const)(
  "the palette's %s starts at once in the current project, as + does", async (label, sent) => {
    // A saved Plan from an earlier version is no default: the chat starts in Full access.
    for (const [saved, mode] of [[undefined, "bypass"], ["auto", "auto"], ["acceptEdits", "acceptEdits"], ["plan", "bypass"]] as const) {
      if (saved) browser.localStorage.setItem(`lanehouse.chats.mode.${root}`, saved);
      const plain = chat("Plain", "ready");
      const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: plain.id, requestId: plain.id, result: { sessionId: plain.id } }));
      const host = await open("#/project/" + projectId, [plain], (runtime) => {
        runtime.command = command;
        runtime.state = { ...runtime.state, chatProfiles: agents };
      });
      await choose(host, label);
      expect(host.querySelector(".new-chat-dialog")).toBeNull();
      expect(roomTitle(host)).toBe("Plain");
      const create = button(host.querySelector(".brand")!, "New chat")!;
      create.focus();
      create.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await settle();
      const index = sent.profile === "conversation" ? 0 : 1;
      document.querySelectorAll<HTMLElement>(".new-chat-menu .item")[index]!.click();
      await settle();
      const openChat = { op: "session.open", args: { projectRoot: root, ...sent, mode } } as const;
      expect(command.mock.calls.map(([request]) => request)).toEqual([openChat, openChat]);
    }
  });

test("with no project yet the palette opens New chat with that agent picked", async () => {
  const command = mock<ClientRuntime["command"]>(async () => { throw new Error("Unexpected command"); });
  const host = await open("#/", [], (runtime) => {
    runtime.command = command;
    runtime.state = { ...runtime.state, chatProfiles: agents };
  });
  await choose(host, "New Codex chat");
  const dialog = host.querySelector(".new-chat-dialog")!;
  expect(dialog).not.toBeNull();
  expect(dialog.querySelector<HTMLInputElement>('input[value="codex-chat"]')?.checked).toBe(true);
  expect([...dialog.querySelectorAll<HTMLOptionElement>("#new-chat-mode option")].map(({ value, disabled }) => [value, disabled]))
    .toEqual([["bypass", false], ["default", false], ["acceptEdits", false], ["plan", false], ["auto", false]]);
  expect(command).not.toHaveBeenCalled();
});

test("an agent that cannot start a chat is greyed in the palette with its reason", async () => {
  const command = mock<ClientRuntime["command"]>(async () => { throw new Error("Unexpected command"); });
  const host = await open("#/project/" + projectId, [chat("Plain", "ready")], (runtime) => {
    runtime.command = command;
    runtime.state = { ...runtime.state, chatProfiles: [agents[0]!, { ...agents[1]!, unavailable: "Codex not found" }] };
  });
  const option = await choose(host, "New Codex chat");
  expect(option.textContent).toContain("Codex not found");
  expect(option.hasAttribute("data-disabled")).toBe(true);
  expect(command).not.toHaveBeenCalled();
});

test("while the connection is down the palette's new chats are greyed, as + is", async () => {
  const host = await open("#/", [chat("Plain", "ready")], (runtime) => { runtime.state = { ...runtime.state, connection: "reconnecting", chatProfiles: agents }; });
  expect(button(host, "New chat")!.hasAttribute("disabled")).toBe(true);
  const option = await choose(host, "New Codex chat");
  expect(option.hasAttribute("data-disabled")).toBe(true);
  expect(option.textContent).toContain("Wait for the connection.");
  expect(document.querySelector(".command-palette")).not.toBeNull();
});

test("a paused queue needs you, under its own phrase; a request or a running turn is said first", () => {
  const plain = chat("Plain", "ready");
  const done = lane("Done lane", "reported", report("DONE", "DONE"));
  const stopped = lane("Stopped lane", "stopped", { startedAt: "2026-12-22T12:01:00.000Z" });
  const asks = lane("Asking lane", "waiting_on_you", {}, "waiting_question");
  const busy = lane("Busy lane", "working", {}, "working");
  const made = [plain, done, stopped, asks, busy];
  const paused = made.map(({ rows }) => rows.flatMap((row) => row.entity === "agent" ? [row.value.id] : [])[0]!);
  const shown = (marks: { paused?: string[] }) => {
    const chats = [...model.projectChats([...base, ...made.flatMap(({ rows }) => rows)], marks).chats.values()];
    return made.map(({ id }) => chats.find((item) => item.id === id)!).map((item) => [model.chatStatus(item).group, model.lanePhrase(item)]);
  };
  expect(shown({})).toEqual([["idle", "Ready"], ["idle", "DONE"], ["needs", "Stopped"], ["needs", "Asks you a question"], ["working", "Working"]]);
  expect(shown({ paused })).toEqual([["needs", "Queue paused"], ["needs", "Queue paused"], ["needs", "Queue paused"],
    ["needs", "Asks you a question"], ["working", "Working"]]);
  const chats = model.projectChats([...base, ...made.flatMap(({ rows }) => rows)], { paused }).chats;
  // After what asks you, with the stopped ones; and a finished lane is not offered Close…, which the server would refuse.
  expect(model.arrangeChats(chats.values()).groups.needs.map(({ title }) => title)).toEqual(["Asking lane", "Done lane", "Stopped lane", "Plain"]);
  const { projects } = model.projectChats([...base, ...made.flatMap(({ rows }) => rows)], { paused });
  const close = buildChatActionMenu(projects.get(projectId)!, chats.get(done.id)!, { available: true }).find(({ id }) => id === "close");
  expect(close?.disabledReason).toBe("Resume or remove the queued messages first");
});

test("a report that asks something of you is said before the paused queue", () => {
  const blocked = lane("Blocked lane", "reported", report("BLOCKED", "BLOCKED", "no test key"));
  const { chats } = model.projectChats([...base, ...blocked.rows], { paused: [blocked.agentId] });
  expect(model.lanePhrase(chats.get(blocked.id)!)).toBe("BLOCKED no test key");
});

test("helpers move a finished lane to Working while commands preserve unread state", () => {
  const helping = lane("Checking receipts", "reported", report("DONE", "DONE"));
  const serving = chat("Local server", "ready", { seen: false });
  const noReport = lane("No report yet", "ended_without_status");
  const blocked = lane("Blocked with helpers", "reported", report("BLOCKED", "BLOCKED"));
  const question = lane("Question with helpers", "waiting_on_you", {}, "waiting_question");
  const roster = model.projectChats([...base, ...helping.rows, ...serving.rows, ...noReport.rows, ...blocked.rows, ...question.rows], {
    restartCuts: [helping.agentId], tasks: [
      { agentId: helping.agentId, helpers: 2, commands: 0, names: ["First", "Second"] },
      { agentId: serving.agentId, helpers: 0, commands: 1, names: ["Serve"] },
      ...[noReport, blocked, question].map(({ agentId }) => ({ agentId, helpers: 1, commands: 0, names: ["Review"] })),
    ],
  });
  const active = roster.chats.get(helping.id)!;
  expect(active.restart).toBe("cut");
  const idle = roster.chats.get(serving.id)!;
  const groups = model.arrangeChats([active, idle]).groups;
  expect(groups.working).toContain(active);
  expect(model.lanePhrase(active)).toBe("Working · 2 helpers");
  expect(model.lanePhrase(active, "Working 35s")).toBe("Working 35s · 2 helpers");
  expect(groups.finished).toContain(idle);
  expect(model.lanePhrase(idle)).toBe("New reply · 1 command running");
  expect(model.activityStatus(active).group).toBe("idle");
  expect(model.chatStatus(roster.chats.get(noReport.id)!).group).toBe("working");
  expect(model.chatStatus(roster.chats.get(blocked.id)!).group).toBe("needs");
  expect(model.chatStatus(roster.chats.get(question.id)!).group).toBe("needs");
});

test("Home puts a cut chat and a report-only recipient in Needs you", async () => {
  const cut = lane("Interrupted lane", "stopped");
  const lead = chat("Idle recipient", "ready");
  const host = await open("#/", [cut, lead], (runtime) => {
    runtime.state.marks = { restartCuts: [cut.agentId], restartReports: [lead.agentId] };
  });
  const needs = host.querySelector('[data-home-group="needs"]');
  expect(needs?.textContent).toContain("Interrupted lane");
  expect(needs?.textContent).toContain("Cut off by a restart");
  expect(needs?.textContent).toContain("Idle recipient");
  expect(needs?.textContent).toContain("Waiting since a restart");
});

test.each([["working", "Working"], ["waiting_approval", "Asks for your approval"], ["waiting_question", "Asks you a question"]] as const)(
  "a waiting report leaves a %s chat's row status visible", (status, text) => {
    const lead = chat("Recipient", status);
    const row = model.projectChats([...base, ...lead.rows], { restartReports: [lead.agentId] }).chats.get(lead.id)!;
    expect(model.lanePhrase(row)).toBe(text);
  },
);
