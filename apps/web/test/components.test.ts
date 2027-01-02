import { afterAll, afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { compileScript, parse } from "@vue/compiler-sfc";
import { BROWSER_PROOF_HEADER, BROWSER_SESSION_PATH, CHAT_PEEK_REPLY_UNITS, PROTOCOL_VERSION, SETUP_ROLE,
  type ChatApprovalPage, type ChatPage, type ChatPeekView, type ChatQuestionRequest, type ChatView,
  type ChatModel, type ChatPermissionMode, type ChatSettings, type ClientMessage, type EffortLevel, type Entity,
  type ErrorCode, type Lane, type ServerMessage, type Worktree, type WorktreeChanges } from "@lanehouse/contracts";
import { Window } from "happy-dom";
import type { TerminalBinding, TerminalViewState } from "../src/terminal-feed.ts";
import type { Surface } from "../src/terminal-surface.ts";
import { ClientRuntime, type Socket } from "../src/runtime.ts";
import type { Draft } from "../src/chats/conversation.ts";
import type { Chat } from "../src/chats/model.ts";
import { compactsAt, contextMeter } from "../src/chats/context-meter.ts";
import type { RecognitionResult } from "../src/chats/dictation.ts";
import { shortcutAvailable } from "../src/chats/keyboard.ts";
import { buildChatActionMenu, laneRowActions } from "../src/chats/chat-actions.ts";
import { paletteEntries, paletteSections } from "../src/chats/palette.ts";
import { rowGuard } from "../src/chats/row-moves.ts";
import { writePaletteChoice, writeThemeChoice } from "../src/chats/theme.ts";
import { contrast } from "./color-contrast.ts";

const browser = new Window({ url: "http://127.0.0.1:47260/pair/" });
const globals = Object.fromEntries((["document", "SVGElement", "Element", "Document", "ShadowRoot",
  "HTMLElement", "HTMLInputElement", "Node", "NodeFilter", "Text", "CustomEvent", "KeyboardEvent",
  "MouseEvent", "PointerEvent"] as const).map((key) => [
  key, browser[key],
]));
Object.assign(globals, {
  window: browser,
  CSS: browser.CSS,
  getComputedStyle: browser.getComputedStyle.bind(browser),
  matchMedia: browser.matchMedia.bind(browser),
  requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
  cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
  MutationObserver: browser.MutationObserver,
  ResizeObserver: browser.ResizeObserver,
});
const originalGlobals = Object.getOwnPropertyDescriptors(globalThis);
Object.assign(globalThis, globals);

Bun.plugin({
  name: "vue-component-test",
  setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
      const { descriptor } = parse(await Bun.file(path).text(), { filename: path });
      const { content } = compileScript(descriptor, { id: path, inlineTemplate: true });
      return { contents: content, loader: "ts" };
    });
  },
});

const { Terminal } = await import("@xterm/xterm");
const { createTerminalSurface } = await import("../src/terminal-surface.ts");

mock.module("../src/terminal-surface.ts", () => ({
  createTerminalSurface(host: HTMLElement): Surface {
    const input = document.createElement("textarea");
    input.setAttribute("aria-label", "Terminal input");
    host.append(input);
    return {
      focus: () => input.focus(),
      dispose: () => input.remove(),
      setWritable() {}, refreshTheme() {},
      setGrid() {},
      reset() {},
      async write() {},
    };
  },
}));

const { createApp, h, nextTick, reactive, ref, shallowRef } = await import("vue");
const { projectChats, terminalForChat } = await import("../src/chats/model.ts");
const { observeDraft, sendMessage } = await import("../src/chats/conversation.ts");
const { default: TerminalView } = await import("../src/TerminalView.vue");
const { default: App } = await import("../src/App.vue");
const { default: ConversationPanel } = await import("../src/chats/ConversationPanel.vue");
const { default: ChatDetails } = await import("../src/chats/ChatDetails.vue");
const { default: NewChatDialog } = await import("../src/chats/NewChatDialog.vue");
const { dropLeadStart, leadStart } = await import("../src/chats/lead-start.ts");
const { default: ToolRow } = await import("../src/chats/ToolRow.vue");

test("the push dialog shows the reviewed commit and leaves opening the request to the browser", async () => {
  const { default: PushDialog } = await import("../src/chats/PushDialog.vue");
  const form = mock(async () => ({ state: "pushed" as const, url: "https://github.com/example/repo/compare/main...lane?expand=1" }));
  const host = mount(() => h(PushDialog, { live: true, run: form, cancel: () => {}, preview: {
    state: "preview", previewId: crypto.randomUUID(), host: "github", address: "ssh://git@github.com/example/repo.git",
    branch: "lane", target: "main", commit: "a".repeat(40), title: "Reviewed commit", description: "Line one.\n\nLine two.",
    commits: 1, files: 12, fileList: Array.from({ length: 10 }, (_, i) => ({ path: `file-${i + 1}.ts`, added: 3, deleted: 4 })),
    added: 3, deleted: 4, credentials: ["test/.env"], incomplete: false, hook: true,
  } }));
  await nextTick();
  expect(host.textContent).toContain("test/.env");
  expect(host.textContent).toContain("ssh://git@github.com/example/repo.git");
  expect(host.textContent).toContain("Pushing can start the project's checks");
  expect(host.textContent).toContain("file-10.ts");
  expect(host.textContent).toContain("and 2 more");
  expect(host.querySelector('[title="' + "a".repeat(40) + '"]')?.textContent).toContain("aaaaaaaa");
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(form).not.toHaveBeenCalled();
  expect(named(host, "Push").getAttribute("type")).toBe("button");
  named(host, "Push").click();
  await settleChatDialog();
  expect(form).toHaveBeenCalledTimes(1);
  expect(host.querySelector("a")?.textContent?.trim()).toBe("Open pull request on GitHub");
});

const id = crypto.randomUUID();
const stamp = "2026-12-03T12:00:00.000Z";
const session: Entity = {
  entity: "session",
  value: { id, title: "Workbench", projectId: id, worktreeId: id, createdAt: stamp, updatedAt: stamp },
};
const terminal: Extract<Entity, { entity: "terminal" }> = {
  entity: "terminal",
  value: {
    id: crypto.randomUUID(), holderEpoch: id, sessionId: id, worktreeId: id,
    name: "Shell", lifecycle: "running", grid: { cols: 80, rows: 24 }, spawnOrdinal: 1, createdAt: stamp,
  },
};
let unmount: (() => void) | undefined;

// Vue ignores an event that a capturing listener above has already seen, unless it comes in a later millisecond than the
// one its own listener was attached in. A person never clicks that fast; a test does.
async function clickable() {
  const mounted = Date.now();
  while (Date.now() <= mounted) await Bun.sleep(1);
}

function mount(view: () => ReturnType<typeof h>) {
  // A test that mounts twice must not leave the first app listening on window (its Escape closes its own Peek).
  unmount?.();
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp(view);
  app.mount(host);
  unmount = () => { app.unmount(); host.remove(); };
  return host;
}

afterEach(() => {
  setSystemTime();
  unmount?.();
  const recognition = originalGlobals.SpeechRecognition;
  if (recognition) Object.defineProperty(globalThis, "SpeechRecognition", recognition);
  else Reflect.deleteProperty(globalThis, "SpeechRecognition");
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

test("the context meter shows the model window when known, and the compaction point apart", () => {
  expect(contextMeter({ used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000 })).toBe("Context 58k / 1M");
  expect(contextMeter({ used: 9_500, limit: 160_000, window: 200_000, compactAt: 127_000 })).toBe("Context 9.5k / 200k");
  expect(compactsAt({ used: 9_500, limit: 160_000, window: 200_000, compactAt: 127_000 })).toBe("compacts at 127k");
  expect(contextMeter({ used: 640, limit: 400_000, window: 1_500_000 })).toBe("Context 640 / 1.5M");
  // Without the model window the meter keeps today's text.
  expect(contextMeter({ used: 123, limit: 10_000 })).toBe(`Context 123 / ${(10_000).toLocaleString()}`);
});

test("the roster projection joins sessions, worktrees and terminals by identity", () => {
  const older = { ...terminal.value, id: crypto.randomUUID(), lifecycle: "exited" as const };
  const shell = { ...terminal.value, spawnOrdinal: 2 };
  const focus = projectChats([terminal, second, worktree, session, project,
    { entity: "terminal", value: older }, { entity: "terminal", value: shell }]);
  const room = focus.chats.get(id)!;
  expect(focus.projects.get(id)?.chats).toHaveLength(2);
  expect(focus.terminalChats.get(shell.id)).toBe(room);
  expect(room.branch).toBe("spring");
  expect(terminalForChat(room)?.id).toBe(shell.id);
  expect(terminalForChat(room, older.id)?.id).toBe(older.id);
  expect(terminalForChat(room, "unrelated")?.id).toBe(shell.id);
  expect(focus.chats.get(secondId)?.status).toBe("unknown");
});

test("chat status prefers an active plain shell over a newer exited shell", () => {
  const newer: Entity = { entity: "terminal", value: {
    ...terminal.value, id: crypto.randomUUID(), lifecycle: "exited", spawnOrdinal: 2,
  } };
  const chat = projectChats([project, session, terminal, newer]).chats.get(id)!;
  expect(terminalForChat(chat)?.id).toBe(terminal.value.id);
  expect(chat.status).toBe("ready");
});

test("sign-in explains blocked browser storage and offers a fresh link", async () => {
  const redeem = mock(async () => new Response(null, {
    status: 204, headers: { [BROWSER_PROOF_HEADER]: "fixture-page-proof" },
  }));
  const onRedeemed = mock(() => {});
  const runtime = new ClientRuntime({
    origin: browser.location.origin,
    storage: {
      getItem: () => null,
      setItem: () => { throw new DOMException("Storage is blocked", "SecurityError"); },
      removeItem: () => {},
    },
    fetch: redeem,
    openSocket: () => { throw new Error("Unexpected socket"); },
  });
  const host = mount(() => h(App, { runtime }));
  await runtime.start("pair-code", onRedeemed);
  await nextTick();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Browser storage is blocked for this address.");
  expect(host.querySelector("main")?.textContent).toContain("Enable site storage");
  expect(host.querySelector(".recovery-aside a")?.getAttribute("href")).toBe("/lanehouse/signed-out");
  expect(onRedeemed).toHaveBeenCalledTimes(1);
  expect(redeem).toHaveBeenCalledTimes(1);
});

test.each([true, undefined] as const)("the page shows a dismissible PATH notice only on fallback (%s)", async (pathFallback) => {
  const runtime = new ClientRuntime({
    origin: browser.location.origin,
    fetch: async (url) => Response.json(url.endsWith(BROWSER_SESSION_PATH)
      ? { token: "fixture-session", pathFallback }
      : { ticket: "fixture-ticket" }),
    openSocket: () => ({
      binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, send() {}, close() {},
    }),
  });
  const host = mount(() => h(App, { runtime }));
  await runtime.start(undefined);
  await nextTick();
  const notice = () => host.querySelector(".launch-notice");
  if (pathFallback) {
    expect(notice()?.querySelector('[role="status"]')?.textContent).toBe(
      "Lanehouse could not read your login shell PATH, so tools your shell adds may be missing. Starting Lanehouse from a terminal avoids this.",
    );
    named(host, "Dismiss").click();
    await nextTick();
  }
  expect(notice()).toBeNull();
});

test.each(["dark", "light"] as const)("the PATH notice uses the selected %s Chats theme", async (theme) => {
  writeThemeChoice(theme, browser.localStorage);
  const stylesheet = document.createElement("style");
  const tokens = await Bun.file(new URL("../src/tokens.css", import.meta.url)).text();
  const shellCss = await Bun.file(new URL("../src/chats/shell.css", import.meta.url)).text();
  stylesheet.textContent = `${tokens}\n${shellCss}`;
  document.head.append(stylesheet);
  try {
    const { host } = chats(undefined, "live", undefined, (runtime) => {
      runtime.state = { ...runtime.state, pathFallback: true };
    });
    const notice = host.querySelector<HTMLElement>(".launch-notice")!;
    const shell = notice.closest<HTMLElement>(".chats-shell")!;
    const shellStyle = window.getComputedStyle(shell);
    expect(shellStyle.getPropertyValue("color-scheme")).toBe(theme);

    // Happy DOM exposes the declarations but does not resolve light-dark() colors.
    const rules = Array.from(stylesheet.sheet!.cssRules).filter((rule) => rule instanceof browser.CSSStyleRule);
    const root = rules.find((rule) => rule.selectorText === ":root");
    expect(root?.style.getPropertyValue("--panel")).toContain("light-dark(");
    const noticeRule = rules.find((rule) => rule.selectorText === ".launch-notice");
    expect(noticeRule?.style.getPropertyValue("background-color")).toBe("var(--panel)");
    expect(noticeRule?.style.getPropertyValue("border-bottom-color")).toBe("var(--border)");
  } finally {
    stylesheet.remove();
  }
});

test("terminal view focuses, shows replay and read-only state, and enables input on handoff", async () => {
  const writes: string[] = [];
  let focus = 0;
  let disposed = false;
  let unbound = false;
  let binding!: TerminalBinding;
  let onInput!: (bytes: Uint8Array) => void;
  let resumed = false;
  const sent: ClientMessage[] = [];
  const surface: Surface = {
    focus: () => { focus++; },
    dispose: () => { disposed = true; },
    setWritable() {}, refreshTheme() {},
    setGrid: () => {},
    reset: () => {},
    write: async (bytes) => { writes.push(new TextDecoder().decode(bytes)); onInput(bytes); },
  };
  const controls = {
    select(view: TerminalBinding) {
      binding = view;
      return () => { unbound = true; };
    },
    input(bytes: Uint8Array) {
      sent.push({ type: "terminal.ack", subscriptionId: 1, seq: bytes.length });
    },
    setGrid() {},
    retry() {},
    resumeInput() { resumed = true; },
  };
  const host = mount(() => h(TerminalView, {
    terminal: terminal.value, controls, live: true,
    createSurface(_host, handlers) { onInput = handlers.input; return surface; },
  }));
  const update = (mode: TerminalViewState["mode"]) => binding.update({ mode, truncated: true });
  expect(focus).toBe(1);
  update("replaying");
  await binding.surface.write(new TextEncoder().encode("history"));
  await nextTick();
  expect(host.textContent).toContain("History is incomplete");
  expect(host.textContent).toContain("Replaying output");
  expect(sent).toEqual([]);
  update("read-only");
  await nextTick();
  expect(host.textContent).toContain("Another viewer has control");
  onInput(new Uint8Array([1]));
  expect(sent).toEqual([]);
  update("control");
  await nextTick();
  onInput(new Uint8Array([1]));
  expect(host.textContent).toContain("You have control");
  expect(writes).toEqual(["history"]);
  expect(sent).toHaveLength(1);
  binding.update({ mode: "control", truncated: false, inputPaused: true });
  await nextTick();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Check the terminal before resuming.");
  onInput(new Uint8Array([1]));
  expect(sent).toHaveLength(1);
  const resume = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Resume input");
  expect(resume).toBeDefined();
  resume?.click();
  expect(resumed).toBe(true);
  unmount?.();
  unmount = undefined;
  expect(unbound && disposed).toBe(true);
});

test("a kept terminal view keeps its surface while away and binds it again on return", async () => {
  const { KeepAlive } = await import("vue");
  const shown = ref(true);
  const surfaces: Surface[] = [];
  const bound: Surface[] = [];
  let unbinds = 0;
  let disposed = 0;
  let focus = 0;
  let themes = 0;
  let grid!: (grid: { cols: number; rows: number }) => void;
  const grids: number[] = [];
  const controls = {
    select(view: TerminalBinding) { bound.push(view.surface); return () => { unbinds++; }; },
    input() {}, setGrid({ cols }: { cols: number }) { grids.push(cols); }, retry() {}, resumeInput() {},
  };
  mount(() => h(KeepAlive, null, shown.value ? [h(TerminalView, {
    key: terminal.value.id, terminal: terminal.value, controls, live: true,
    createSurface(_host, handlers) {
      grid = handlers.grid;
      const surface: Surface = { focus: () => { focus++; }, dispose: () => { disposed++; }, setGrid() {}, setWritable() {},
        refreshTheme: () => { themes++; },
        reset() {}, write: async () => {} };
      surfaces.push(surface);
      return surface;
    },
  })] : []));
  expect(bound).toHaveLength(1);
  shown.value = false;
  await nextTick();
  expect([unbinds, disposed]).toEqual([1, 0]);
  // An away view's measurements belong to no feed view.
  grid({ cols: 90, rows: 20 });
  expect(grids).toEqual([]);
  shown.value = true;
  await nextTick();
  expect(surfaces).toHaveLength(1);
  expect(bound).toEqual([surfaces[0]!, surfaces[0]!]);
  expect(focus).toBe(2);
  // Back in the document, it samples the theme again (one changed while it was away).
  expect(themes).toBe(1);
  grid({ cols: 90, rows: 20 });
  expect(grids).toEqual([90]);
});

test("the terminal view explains a failed shell start and offers no retry", async () => {
  const controls = {
    select(view: TerminalBinding) {
      view.update({ mode: "unavailable", truncated: false });
      return () => {};
    },
    input() {}, setGrid() {}, retry() {}, resumeInput() {},
  };
  const surface: Surface = { focus() {}, dispose() {}, setGrid() {}, setWritable() {}, refreshTheme() {}, reset() {}, write: async () => {} };
  const host = mount(() => h(TerminalView, {
    terminal: { ...terminal.value, lifecycle: "exited", exit: { observedAt: stamp, reason: "start_failed" } },
    controls, live: true, createSurface: () => surface,
  }));
  await nextTick();
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Could not start the shell");
  expect([...host.querySelectorAll("button")].map((button) => button.textContent?.trim())).not.toContain("Try again");
});

test.each(["running", "stopping"] as const)("a queued terminal binds when its holder reports %s", async (lifecycle) => {
  const terminalState = shallowRef<typeof terminal.value>({ ...terminal.value, lifecycle: "starting" });
  const select = mock(() => () => {});
  mount(() => h(TerminalView, { terminal: terminalState.value, live: true,
    controls: { select, input() {}, setGrid() {}, retry() {}, resumeInput() {} } }));
  expect(select).not.toHaveBeenCalled();
  terminalState.value = { ...terminalState.value, lifecycle };
  await nextTick();
  expect(select).toHaveBeenCalledTimes(1);
});

const commandErrors: [ErrorCode, string][] = [
  ["NOT_READY", "The server is still getting ready. Try again in a moment."],
  ["COMMAND_ID_CONFLICT", "The server received a conflicting request. Check the session before trying again."],
  ["INVALID_COMMAND", "Check the details and try again."],
  ["INTERNAL", "The server could not complete the request."],
];

const trustNotice = "Conversation profiles can run project settings and hooks. Use them in projects you trust.";
const openedChat = { type: "command.ack", status: "applied", commandId: id, requestId: id,
  result: { sessionId: id } } as const;
async function settleChatDialog() { await new Promise<void>((resolve) => setTimeout(resolve, 0)); }

function expectTrustNotice(button: HTMLElement) {
  const descriptions = button.getAttribute("aria-describedby")?.split(" ") ?? [];
  expect(descriptions.map((id) => document.getElementById(id)?.textContent)).toContain(trustNotice);
}

function newChatDialog(host: Element) {
  const dialog = host.querySelector<HTMLDialogElement>("dialog.new-chat-dialog");
  expect(dialog).not.toBeNull();
  return dialog!;
}

function submitNewChat(dialog: HTMLDialogElement) {
  dialog.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
}

async function openNewChat(host: Element) {
  await chooseFromNewMenu(host, ["Chat in another folder…"]);
  await settleChatDialog();
  return newChatDialog(host);
}

async function chooseFromNewMenu(host: Element, labels: string[]) {
  const trigger = named(host.querySelector(".brand")!, "New chat");
  trigger.focus();
  key(trigger, "Enter");
  for (let i = 0; i < 5; i++) await nextTick();
  const items = [...document.querySelectorAll<HTMLElement>(".new-chat-menu .item")];
  const item = labels.map((label) => items.find((entry) => entry.textContent?.includes(label))).find(Boolean);
  expect(item, "the + menu opened").toBeDefined();
  item!.click();
  for (let i = 0; i < 3; i++) await nextTick();
}

function pressPointer(target: Element, clientX = 8, clientY = 8) {
  target.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX, clientY }));
}

function clickAt(target: Element, clientX = 8, clientY = 8) {
  target.dispatchEvent(new window.MouseEvent("click", { bubbles: true, button: 0, clientX, clientY }));
}

test("selecting Folder or Name text and releasing on the backdrop keeps New chat open", async () => {
  const { host } = chats();
  const dialog = await openNewChat(host);
  spyOn(dialog, "getBoundingClientRect").mockReturnValue(new window.DOMRect(100, 100, 420, 300));
  for (const id of ["new-chat-folder", "new-chat-name"]) {
    const field = dialog.querySelector<HTMLInputElement>("#" + id)!;
    fill(field, "Selected text");
    pressPointer(field, 150, 150);
    // Chromium sends the click to the common ancestor when the press and release differ.
    clickAt(dialog);
    await nextTick();
    expect(dialog.isConnected).toBe(true);
    expect(field.value).toBe("Selected text");
  }
});

test("a backdrop press and click close New chat and return focus to its trigger", async () => {
  const { host } = chats();
  const dialog = await openNewChat(host);
  spyOn(dialog, "getBoundingClientRect").mockReturnValue(new window.DOMRect(100, 100, 420, 300));
  pressPointer(dialog);
  // The common ancestor is also the click target when releasing inside the form.
  clickAt(dialog, 150, 150);
  await nextTick();
  expect(dialog.isConnected).toBe(true);
  pressPointer(dialog);
  clickAt(dialog);
  await nextTick();
  expect(dialog.isConnected).toBe(false);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("New chat");
});

test("canceling a backdrop press keeps New chat open", async () => {
  const { host } = chats();
  const dialog = await openNewChat(host);
  spyOn(dialog, "getBoundingClientRect").mockReturnValue(new window.DOMRect(100, 100, 420, 300));
  pressPointer(dialog);
  dialog.dispatchEvent(new window.PointerEvent("pointercancel", { bubbles: true }));
  clickAt(dialog);
  await nextTick();
  expect(dialog.isConnected).toBe(true);
});

test("the native Escape cancel event closes New chat", async () => {
  const { host } = chats();
  const dialog = await openNewChat(host);
  const event = new window.Event("cancel", { cancelable: true });
  dialog.dispatchEvent(event);
  await nextTick();
  expect(event.defaultPrevented).toBe(true);
  expect(dialog.isConnected).toBe(false);
});

test("Tab wraps both ways between the first and last controls in New chat", async () => {
  const { host } = chats();
  const dialog = await openNewChat(host);
  const folder = dialog.querySelector<HTMLInputElement>("#new-chat-folder")!;
  const cancel = named(dialog, "Cancel");
  folder.focus();
  expect(key(folder, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(key(cancel, "Tab").defaultPrevented).toBe(true);
  expect(document.activeElement?.id).toBe("new-chat-folder");
});

test.each([
  ["an invisible name", "\u200b\u200d\uFE0F", "Claude chat"],
  ["a blank Braille name", "\u2800", "Claude chat"],
  ["a Hangul filler name", "\u3164", "Claude chat"],
  ["Tab in the name", " Leaf\tbed ", "Leafbed"],
  ["format characters around the name", "\u202E\u2060👩\u200d💻 plots\u202C", "👩\u200d💻 plots"],
] as const)("New chat cleans %s before sending", async (_description, name, title) => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
  });
  const dialog = await openNewChat(host);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, name);
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: project.value.root, profile: "conversation", mode: "bypass", title } }]]);
});

test("New chat puts a rejected name on the Name field and clears it on edit", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({
    type: "command.ack", status: "rejected", code: "INVALID_COMMAND", commandId: id, requestId: id,
  }));
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
  });
  const dialog = await openNewChat(host);
  const name = dialog.querySelector<HTMLInputElement>("#new-chat-name")!;
  fill(name, "My chat");
  dialog.querySelector<HTMLButtonElement>("[type=submit]")!.focus();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(name.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(name.getAttribute("aria-describedby")!)?.textContent)
    .toBe("The server rejected this name. Try a different name.");
  expect(document.activeElement?.id).toBe(name.id);
  fill(name, "Another name");
  await nextTick();
  expect(name.hasAttribute("aria-invalid")).toBe(false);
  expect(dialog.querySelector("[role=alert]")).toBeNull();
});

test("New chat rejects a relative folder without sending a command", async () => {
  const { host, runtime } = chats("#/", "live", []);
  const command = spyOn(runtime, "command");
  const dialog = await openNewChat(host);
  const input = dialog.querySelector<HTMLInputElement>("#new-chat-folder")!;
  fill(input, "relative/project");
  submitNewChat(dialog);
  await nextTick();
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe("Enter an absolute project folder path.");
  expect(command).not.toHaveBeenCalled();
});

test("the + menu’s Chat in another folder… opens the dialog, which starts only a typed session on submit", async () => {
  const otherProject = { ...project, value: { id: secondId, root: "/tmp/studio" } };
  const { host, runtime } = chats("#/project/" + id, "live", [project, worktree, session, otherProject], (runtime) => {
    runtime.command = async () => openedChat;
  });
  const command = spyOn(runtime, "command");
  const dialog = await openNewChat(host);
  expect(command).not.toHaveBeenCalled();
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-folder")?.value).toBe(project.value.root);
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-name")?.value).toBe("");
  expect(document.activeElement?.id).toBe("new-chat-name");
  expectTrustNotice(named(dialog, "Start chat"));
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: project.value.root, profile: "conversation", mode: "bypass", title: "Claude chat" } }]]);
  expect(window.location.hash).toBe("#/chat/" + id);
  expect(host.querySelector(".new-chat-dialog, .room-terminal")).toBeNull();

  await openNewChat(host);
  const secondDialog = newChatDialog(host);
  expect(command).toHaveBeenCalledTimes(1);
  expect(secondDialog.textContent).not.toContain(trustNotice);
  fill(secondDialog.querySelector<HTMLInputElement>("#new-chat-folder")!, "/tmp/studio");
  await nextTick();
  expectTrustNotice(named(secondDialog, "Start chat"));
  named(secondDialog, "Cancel").click();
  await nextTick();
  expect(document.activeElement).toBe(named(host.querySelector(".brand")!, "New chat"));
  expect(command).toHaveBeenCalledTimes(1);
});

// The + menu lists the chat agents in the welcome's order with keys 1 and 2; one that cannot start a chat is
// greyed with its reason; picking an agent starts its chat at once in the current project.
async function newMenuItems(host: Element) {
  const trigger = named(host.querySelector(".brand")!, "New chat");
  trigger.focus();
  key(trigger, "Enter");
  for (let i = 0; i < 5; i++) await nextTick();
  return [...document.querySelectorAll<HTMLElement>(".new-chat-menu .item")];
}

test("the + menu starts a Codex chat at once in the current project", async () => {
  const { host, runtime } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = async () => openedChat;
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat" }, { id: "codex-chat", label: "Codex" }];
  });
  const command = spyOn(runtime, "command");
  const items = await newMenuItems(host);
  expect(items.map((item) => item.textContent?.trim())).toEqual(["Claude Code1", "Codex2", "Start a lead in garden…Runs several agents for you", "New project", "Chat in another folder…", "New terminal", "New Claude terminal"]);
  items[1]!.click();
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: project.value.root, profile: "codex-chat", mode: "bypass", title: "Codex chat" } }]]);
  expect(host.querySelector(".new-chat-dialog")).toBeNull();
});

test("New terminal in the + menu asks for the folder when no project is open, then opens a shell there", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ ...openedChat, result: { sessionId: id, terminalId: terminal.value.id } }));
  const { host } = chats("#/", "live", [project, worktree, session], (runtime) => { runtime.command = command; });
  (await newMenuItems(host)).find((item) => item.textContent?.trim() === "New terminal")!.click();
  await settleChatDialog();
  expect(host.querySelector(".new-chat-dialog")).toBeNull();
  const form = host.querySelector<HTMLFormElement>("form.new-session")!;
  expect(form.querySelector("h2")?.textContent).toBe("New terminal");
  fill(form.querySelector<HTMLInputElement>("#project-root")!, project.value.root);
  form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await settleChatDialog();
  await settleChatDialog();
  expect(command.mock.calls.map(([request]) => request.op)).toEqual(["session.open", "terminal.open"]);
  expect(command.mock.calls[0]![0].args).toEqual({ projectRoot: project.value.root, title: undefined });
});

test("the + menu greys Codex with its reason when it cannot start a chat", async () => {
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat" },
      { id: "codex-chat", label: "Codex", unavailable: "Codex not found" }];
  });
  const codex = (await newMenuItems(host))[1]!;
  expect(codex.textContent).toContain("Codex not found");
  expect(codex.hasAttribute("data-disabled")).toBe(true);
});

test("the + menu links to installation when Claude Code is not found", async () => {
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat", unavailable: "Claude Code not found" }];
  });
  const items = await newMenuItems(host);
  const claude = items.find((item) => item.textContent?.includes("Claude Code not found"));
  const install = items.find((item) => item.textContent?.trim() === "Install Claude Code");
  expect(claude?.hasAttribute("data-disabled")).toBe(true);
  expect(install?.getAttribute("href")).toBe("https://code.claude.com/docs/en/quickstart#step-1-install-claude-code");
  expect(install?.getAttribute("role")).toBe("menuitem");
});

test("empty Home gives restart guidance under its install links", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat", unavailable: "Claude Code not found" },
      { id: "codex-chat", label: "Codex", unavailable: "Codex not found" }];
  });
  await nextTick();
  expect(host.querySelector(".home-empty")?.textContent).toContain("If it does not appear after you install it, restart Lanehouse.");
});

test("Projects + focuses a replacement path when the current folder is unavailable", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ ...openedChat, status: "rejected", code: "NOT_FOUND" }));
  const { host } = chats("#/project/" + id, "live", [project, session], (runtime) => { runtime.command = command; });
  const dialog = await openNewChat(host);
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command).toHaveBeenCalledTimes(1);
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("This project folder is unavailable. Choose an accessible folder.");
  expect(document.activeElement?.id).toBe("new-chat-folder");
});

test("Projects + reuses the disclosure after the server canonicalizes a folder", async () => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/", "live", [project, session], (runtime) => { runtime.command = command; });
  const first = await openNewChat(host);
  const input = first.querySelector<HTMLInputElement>("#new-chat-folder")!;
  fill(input, "/tmp/link-to-garden");
  submitNewChat(first);
  await settleChatDialog();
  expect(window.location.hash).toBe("#/chat/" + id);

  const dialog = await openNewChat(host);
  expect(dialog.textContent).not.toContain(trustNotice);
  expect(command).toHaveBeenCalledTimes(1);
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls.map(([request]) => request.op === "session.open" && request.args.projectRoot))
    .toEqual(["/tmp/link-to-garden", project.value.root]);
  expect(host.querySelector(".new-chat-dialog")).toBeNull();
});

test("Projects + lists recent folders and accepts an optional name", async () => {
  const recentId = crypto.randomUUID();
  const recent: Entity[] = [
    { entity: "project", value: { id: recentId, root: "/tmp/studio" } },
    { entity: "session", value: { ...session.value, id: recentId, projectId: recentId, updatedAt: "2026-12-04T12:00:00.000Z" } },
  ];
  const { host, runtime } = chats("#/", "live", [project, worktree, session, ...recent], (runtime) => {
    runtime.command = async () => openedChat;
  });
  const command = spyOn(runtime, "command");
  const dialog = await openNewChat(host);
  const input = dialog.querySelector<HTMLInputElement>("#new-chat-folder")!;
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
  expect([...dialog.querySelectorAll("datalist option")].map((option) => option.getAttribute("value")))
    .toEqual(["/tmp/studio", project.value.root]);
  fill(input, project.value.root);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, " Flower beds ");
  expect(command).not.toHaveBeenCalled();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: project.value.root, profile: "conversation", mode: "bypass", title: "Flower beds" } }]]);
});

test("the empty-project New chat button opens the same dialog", async () => {
  const { host, runtime } = chats("#/project/" + id, "live", [project]);
  const command = spyOn(runtime, "command");
  const origin = named(host.querySelector(".main")!, "New chat");
  origin.click();
  await settleChatDialog();
  const dialog = newChatDialog(host);
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-folder")?.value).toBe(project.value.root);
  expect(command).not.toHaveBeenCalled();
  named(dialog, "Cancel").click();
  await nextTick();
  expect(document.activeElement).toBe(origin);
});

test("New chat preserves whitespace in an exact known folder path", async () => {
  const root = "/tmp/garden ";
  const known = { ...project, value: { ...project.value, root } };
  const { host, runtime } = chats("#/project/" + id, "live", [known, session], (runtime) => {
    runtime.command = async () => openedChat;
  });
  const command = spyOn(runtime, "command");
  const dialog = await openNewChat(host);
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-folder")?.value).toBe(root);
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: root, profile: "conversation", mode: "bypass", title: "Claude chat" } }]]);
});

test.each([["New terminal", "Open shell"], ["New Claude terminal", "Open Claude terminal"]] as const)(
  "the command palette exposes %s as an explicit secondary action", async (action, submit) => {
    const { host, runtime } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
      runtime.command = async () => ({ ...openedChat, result: { sessionId: id, terminalId: terminal.value.id } });
    });
    const command = spyOn(runtime, "command");
    named(host, "Command palette").click();
    await nextTick();
    await filterPalette(host, action);
    const choices = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(choices.map((option) => option.textContent?.trim())).toEqual(action === "New terminal"
      ? [action, "New Claude terminal"] : [action]);
    choices[0]!.click();
    await nextTick();
    expect(command).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>("#project-root")?.value).toBe(project.value.root);
    expect(named(host.querySelector(".new-session")!, submit)).toBeDefined();
    host.querySelector(".new-session")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
    await settleChatDialog();
    expect(command.mock.calls[0]).toEqual([{ op: "session.open", args: { projectRoot: project.value.root,
      title: undefined, ...(action === "New Claude terminal" && { profile: "first-chat" }) } }]);
    expect(command.mock.calls.map(([request]) => request.op)).toEqual(action === "New Claude terminal"
      ? ["session.open"] : ["session.open", "terminal.open"]);
    expect(window.location.hash).toBe("#/chat/" + id);
  },
);

test("a launch opens Home, not the invoking project or the remembered chat", async () => {
  browser.localStorage.setItem(preferences + "location", "#/chat/" + secondId);
  const runtime = new ClientRuntime({
    origin: browser.location.origin, fetch,
    openSocket: () => { throw new Error("Unexpected socket"); },
  });
  runtime.state = { connection: "live", rows: [project, session, terminal, second],
    startingProject: project.value.root };
  const host = mount(() => h(App, { runtime }));
  await nextTick();
  expect(window.location.hash).toBe("");
  expect(host.querySelector("[data-home]")).not.toBeNull();
  expect(host.querySelector(".room-header")).toBeNull();
});

for (const [code, message] of commandErrors) {
  test(`explains ${code} in plain language and keeps the code in technical details`, async () => {
    const runtime = new ClientRuntime({
      origin: "http://127.0.0.1:47260", fetch,
      openSocket: () => { throw new Error("Unexpected socket"); },
    });
    runtime.state = { connection: "live", rows: [] };
    runtime.probeGit = async () => undefined;
    runtime.command = async () => ({ type: "command.ack", status: "rejected", code, commandId: id, requestId: id });
    const host = mount(() => h(App, { runtime }));
    const dialog = await openNewChat(host);
    fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, "/tmp");
    submitNewChat(dialog);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(`Could not create the session. ${message}`);
    expect(host.querySelector("details")?.hasAttribute("open")).toBe(false);
    expect(host.querySelector("details code")?.textContent).toBe(code);
  });
}

for (const [code, message, holderStartupReason] of [
  ["UNAVAILABLE", "Could not open the shell. The terminal service is reconnecting. Try again in a moment."],
  ["TERMINAL_SERVICE_UNAVAILABLE", "The terminal service is unavailable. You can open a shell in this session when the service is available."],
  ["TERMINAL_SERVICE_UNAVAILABLE", "Run lanehouse holder-stop, then restart Lanehouse.", "incompatible"],
  ["TERMINAL_SERVICE_UNAVAILABLE", "Check the terminal socket folder named in the server log.", "socket_directory"],
  ["TERMINAL_SERVICE_UNAVAILABLE", "Check that your Lanehouse state folder is private and owned by you.", "state_permissions"],
  ["TERMINAL_SERVICE_UNAVAILABLE", "Check the server log for the terminal service timeout.", "timeout"],
  ["TERMINAL_SERVICE_UNAVAILABLE", "Check the server log for the terminal service startup error.", "unknown"],
] as const) {
  test(`explains an Open shell rejection (${holderStartupReason ?? code})`, async () => {
    const runtime = new ClientRuntime({
      origin: "http://127.0.0.1:47240", fetch,
      openSocket: () => { throw new Error("Unexpected socket"); },
    });
    browser.history.replaceState(null, "", "#/chat/" + id);
    runtime.state = { connection: "live", rows: [project, session] };
    runtime.command = async () => ({
      type: "command.ack", status: "rejected", code, holderStartupReason, commandId: id, requestId: id,
    });
    const host = mount(() => h(App, { runtime }));
    const button = named(host, "Open shell");
    expect(button).toBeDefined();
    button!.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(host.querySelector("details code")?.textContent).toBe(code);
    const chip = host.querySelector(".runtime-chip");
    if (code === "TERMINAL_SERVICE_UNAVAILABLE") {
      expect(chip?.textContent).toContain("Holder off");
      expect(chip?.closest(".service-notice")?.closest(".chats-view")).toBeNull();
      expect(chip?.getAttribute("title")).toBe(message);
    } else {
      expect(chip).toBeNull();
    }
  });
}

const project: Extract<Entity, { entity: "project" }> = { entity: "project", value: { id, root: "/tmp/garden" } };
const secondId = crypto.randomUUID();
const second: Entity = { entity: "session", value: { ...session.value, id: secondId, title: "Seed catalog" } };
const worktree: Entity = { entity: "worktree", value: { id, projectId: id, root: "/tmp/garden", branch: "spring" } };
const preferences = "lanehouse.chats.";

function chats(hash = "#/", connection: ClientRuntime["state"]["connection"] = "live",
  rows: readonly Entity[] = [project, worktree, session, second], configure?: (runtime: ClientRuntime) => void) {
  browser.history.replaceState(null, "", "/pair/" + hash);
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch, openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.state = { connection, rows };
  runtime.probeGit = async () => undefined;
  configure?.(runtime);
  return { host: mount(() => h(App, { runtime })), runtime };
}

function named(host: Element, name: string) {
  const match = [...host.querySelectorAll<HTMLElement>("button, a")].find((node) =>
    node.getAttribute("aria-label") === name || node.textContent?.trim() === name);
  expect(match, name).toBeDefined();
  return match!;
}

const sideRow = (host: Element, title: string) => named(host.querySelector(".list")!, title);
const sideTitles = (host: Element) => [...host.querySelectorAll(".list [data-chat-row]")].map((row) => row.getAttribute("aria-label"));
const phrase = (row?: Element | null) => row?.querySelector(".row-phrase")?.textContent;
const projectName = (host: Element, name = "garden") => named(host.querySelector('nav[aria-label="Projects"]')!, name);
const projectFold = (host: Element, name = "garden") => projectName(host, `Lanes and chats of ${name}`);
// Close… from the ⋯ of a chat's row, opened from the keyboard as a person can.
async function askClose(host: Element, title = "Workbench") {
  const trigger = named(host.querySelector(".list")!, `Actions for ${title}`);
  trigger.focus();
  key(trigger, "Enter");
  for (let i = 0; i < 5; i++) await nextTick();
  const item = [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item")].find((node) => node.textContent?.trim() === "Close…")!;
  item.focus();
  item.click();
  await settleChatDialog();
  await settleChatDialog();
  return trigger;
}

function key(node: Element, key: string, options: KeyboardEventInit = {}) {
  const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  node.dispatchEvent(event);
  return event;
}

function fill(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  input.value = value;
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function typeSlash(input: HTMLTextAreaElement) {
  input.value = "/";
  input.setSelectionRange(1, 1);
  input.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: "/" }));
}

async function filterPalette(host: Element, text: string) {
  await settleChatDialog();
  const input = host.querySelector<HTMLInputElement>('[aria-label="Search commands"]')!;
  input.focus();
  input.value = text;
  input.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  await settleChatDialog();
}

function phoneViewport() {
  const matchMedia = window.matchMedia.bind(window);
  return spyOn(window, "matchMedia").mockImplementation((query) => {
    const result = matchMedia(query);
    if (query === "(max-width: 900px)") Object.defineProperty(result, "matches", { value: true });
    return result;
  });
}

test("phone Sessions hides the terminal and returns to the same mounted view", async () => {
  const viewport = phoneViewport();
  try {
    const { host } = chats("#/chat/" + id, "live", [project, session, terminal]);
    const room = host.querySelector<HTMLElement>(".room-terminal")!;
    const terminalView = room.querySelector(".terminal-view")!;
    expect(terminalView).not.toBeNull();
    named(host, "Sessions").click();
    await nextTick();
    expect(host.querySelector('[aria-label="Project sessions"]')).not.toBeNull();
    expect(host.querySelector(".terminal-view") === terminalView).toBe(true);
    expect(room.closest<HTMLElement>(".room-content")?.style.display).toBe("none");
    named(host, "Close sessions").click();
    await nextTick();
    expect(host.querySelector(".terminal-view") === terminalView).toBe(true);
    expect(room.closest<HTMLElement>(".room-content")?.style.display).not.toBe("none");
  } finally {
    viewport.mockRestore();
  }
});

test("switching to another chat and back keeps the terminal's screen", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, session, second, terminal]);
  const go = async (chat: string) => {
    browser.history.replaceState(null, "", "#/chat/" + chat);
    browser.dispatchEvent(new browser.Event("hashchange"));
    await nextTick();
  };
  const terminalView = host.querySelector(".room-terminal .terminal-view")!;
  expect(terminalView).not.toBeNull();
  await go(secondId);
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Seed catalog");
  expect(host.querySelector(".room-terminal")).toBeNull();
  await go(id);
  expect(host.querySelector(".room-terminal .terminal-view") === terminalView).toBe(true);
});

test("canceling a new shell chat returns to the same mounted terminal", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, session, terminal]);
  const room = host.querySelector<HTMLElement>(".room-terminal")!;
  const terminalView = room.querySelector(".terminal-view")!;
  expect(terminalView).not.toBeNull();
  named(host, "Command palette").click();
  await nextTick();
  await filterPalette(host, "New terminal");
  host.querySelector<HTMLElement>('[role="option"]')!.click();
  await nextTick();
  expect(host.querySelector(".new-session")).not.toBeNull();
  expect(host.querySelector(".terminal-view") === terminalView).toBe(true);
  expect(room.closest<HTMLElement>(".room-content")?.style.display).toBe("none");
  named(host, "Cancel").click();
  await nextTick();
  expect(host.querySelector(".terminal-view") === terminalView).toBe(true);
  expect(room.closest<HTMLElement>(".room-content")?.style.display).not.toBe("none");
});

function chatAgent(status: "ready" | "working" | "waiting_approval" | "waiting_question"): Extract<Entity, { entity: "agent" }> {
  return { entity: "agent", value: {
    id: crypto.randomUUID(), sessionId: id, worktreeId: id, role: "reviewer",
    profile: "local", mode: "terminal", capabilities: ["terminal"],
    status: { value: status, source: "lifecycle", observedAt: stamp },
  } };
}

test("the terminal picker shows the status of each terminal's agent", () => {
  const working = chatAgent("working");
  const waiting = chatAgent("waiting_approval");
  const { host } = chats("#/chat/" + id, "live", [
    project, session, terminal, working, waiting,
    { entity: "terminal", value: {
      ...terminal.value, id: crypto.randomUUID(), agentId: working.value.id, name: "Review A", spawnOrdinal: 2,
    } },
    { entity: "terminal", value: {
      ...terminal.value, id: crypto.randomUUID(), agentId: waiting.value.id, name: "Review B", spawnOrdinal: 3,
    } },
  ]);
  const choices = [...host.querySelectorAll("#current-terminal option")].map((option) => option.textContent);
  expect(choices).toEqual(["Review B · Waiting for approval", "Review A · Working", "Shell · Ready"]);
});

const endedShell: Entity = { entity: "terminal", value: { ...terminal.value, lifecycle: "exited" } };

for (const [scenario, rows, message] of [
  ["an exited shell", [endedShell], "The shell has ended."],
  ["a shell lost after a holder restart", [{ entity: "terminal", value: {
    ...terminal.value, lifecycle: "exited", exit: { observedAt: stamp, reason: "holder_lost" },
  } }], "The shell ended when the terminal service restarted."],
  ["a session without a terminal record", [], "This session has no terminal."],
] satisfies [string, Entity[], string][]) {
  test(`${scenario} offers one header action and no terminal controls`, async () => {
    const { host, runtime } = chats("#/chat/" + id, "live", [project, session, ...rows]);
    const send = spyOn(runtime, "command").mockResolvedValue({
      type: "command.ack", status: "applied", commandId: id, requestId: id,
      result: { terminalId: crypto.randomUUID() },
    });
    expect(host.querySelector(".room-empty")?.textContent).toBe(message);
    expect(host.querySelector(".terminal-view, .terminal-host textarea")).toBeNull();
    const label = (button: HTMLButtonElement) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "";
    const actions = [...host.querySelectorAll("button")].filter((button) => ["Open terminal", "Try again", "Open shell"].includes(label(button)));
    expect(actions.map(label)).toEqual(["Open shell"]);
    const button = host.querySelector<HTMLButtonElement>(".room-header .solid")!;
    expect(button === actions[0]).toBe(true);
    button.click();
    await nextTick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ op: "terminal.open", args: expect.objectContaining({ sessionId: id }) }));
  });
}

test("Open terminal focuses Try again after a live attach fails and retry sends a new attach", async () => {
  let listener!: Parameters<ClientRuntime["bindTerminal"]>[0];
  const sent: ClientMessage[] = [];
  const { host } = chats("#/chat/" + id, "live", [project, session, terminal], (runtime) => {
    runtime.bindTerminal = (binding) => { listener = binding; return () => {}; };
    runtime.send = (frame) => { sent.push(frame); };
  });
  await listener.frame({ type: "error", code: "UNAVAILABLE" }, () => {});
  await nextTick();
  const retry = named(host, "Try again");
  named(host, "Open terminal").click();
  await nextTick();
  expect(document.activeElement === retry).toBe(true);
  retry.click();
  await nextTick();
  expect(sent.map(({ type }) => type)).toEqual(["terminal.attach", "terminal.attach"]);
  expect(host.textContent).toContain("Opening terminal…");
  expect(retry.isConnected).toBe(false);
});

test("an exited shell in a closed session explains why it cannot be reopened", () => {
  const { host } = chats("#/chat/" + id, "live", [
    project, { entity: "session", value: { ...session.value, closedAt: stamp } }, endedShell,
  ]);
  expect(host.querySelector(".room-empty")?.textContent).toBe("This session is closed. You can’t open a new shell here.");
  expect(host.querySelector(".terminal-view")).toBeNull();
  expect(host.querySelector(".room-header .solid")).toBeNull();
  expect(host.textContent).not.toMatch(/Open terminal|Open shell|Try again/);
});

test("Peek's Open focuses the heading of the already open chat", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, session, terminal]);
  key(host.querySelector("[data-chat-row]")!, " ");
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  const open = named(peek, "Open");
  open.focus();
  open.click();
  await nextTick();
  expect(host.querySelector('[aria-label="Peek"]')).toBeNull();
  expect(document.activeElement === host.querySelector(".room-header h2")).toBe(true);
});

test("Peek shows roster data and Open for a shell chat, and gives the focus back", async () => {
  const { host } = chats("#/", "live", [project, worktree, session, terminal]);
  const trigger = named(host, "Peek at Workbench");
  trigger.click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.querySelector(".peek-title")?.textContent).toBe("Workbench");
  expect(peek.textContent).toContain("garden");
  expect(peek.querySelector<HTMLTimeElement>("time")?.dateTime).toBe(session.value.updatedAt);
  expect(peek.querySelector(".peek-status")?.textContent?.trim()).toBe("Ready");
  expect(peek.textContent).toContain("Conversation preview unavailable for terminal chats");
  expect(peek.querySelector(".peek-actions")?.textContent?.trim()).toBe("Open");
  // The folder, the branch and the worktree are not Peek's any more.
  expect(peek.textContent).not.toContain("spring");
  expect(document.activeElement).toBe(named(peek, "Close Peek"));
  expect(document.activeElement?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  key(peek, "Escape");
  await nextTick();
  expect(host.querySelector(".chats-peek")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("a press outside Peek closes it and leaves the focus where the press puts it", async () => {
  const { host } = chats();
  named(host, "Peek at Workbench").click();
  await nextTick();
  host.querySelector(".peek-title")!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
  await nextTick();
  expect(host.querySelector(".chats-peek")).not.toBeNull();
  host.querySelector(".main")!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
  await nextTick();
  expect(host.querySelector(".chats-peek")).toBeNull();
  expect(document.activeElement).not.toBe(named(host, "Peek at Workbench"));
});

test.each(["reconnecting", "unreachable"] as const)("Peek keeps cached metadata while %s", async (connection) => {
  const agent = chatAgent("working");
  const { host } = chats("#/", connection, [project, session, { ...agent, value: { ...agent.value, mode: "protocol" } }]);
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.querySelector(".peek-status")?.textContent?.trim()).toBe(connection === "reconnecting" ? "Loading status…" : "Status unavailable");
  expect(peek.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark")).toBe("idle");
  expect(peek.querySelector(".peek-quote, .peek-reply")).toBeNull();
  expect(named(peek, "Open").hasAttribute("disabled")).toBe(false);
});

test("closing a palette opened from the body focuses the palette button", async () => {
  const { host } = chats();
  const trigger = named(host, "Command palette");
  expect(document.activeElement === document.body).toBe(true);
  key(document.body, "k", { ctrlKey: true });
  await nextTick();
  const palette = host.querySelector('.command-palette[role="dialog"]')!;
  expect(palette).not.toBeNull();
  named(palette, "Close command palette").click();
  await nextTick();
  expect(host.querySelector(".command-palette")).toBeNull();
  expect(document.activeElement === trigger).toBe(true);
});

test("global shortcuts leave Cmd/Ctrl+K, Escape and composition to the mounted terminal", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, session, second, terminal]);
  key(host.querySelector("[data-chat-row]")!, " ");
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]');
  expect(peek).not.toBeNull();
  const view = host.querySelector<HTMLElement>(".terminal-view")!;
  view.tabIndex = -1;
  view.focus();
  for (const [pressed, init] of [
    ["k", { metaKey: true }], ["k", { ctrlKey: true }], ["Escape", {}],
    ["k", { ctrlKey: true, isComposing: true }], ["Escape", { isComposing: true }],
  ] as const) {
    key(view, pressed, init);
    await nextTick();
    expect(host.querySelector(".command-palette")).toBeNull();
    expect(host.querySelector('[aria-label="Peek"]') === peek).toBe(true);
  }
});

test("the shared shortcut guard rejects composition without a text-input target", () => {
  expect(shortcutAvailable(new window.KeyboardEvent("keydown", { key: "k" }))).toBe(true);
  expect(shortcutAvailable(new window.KeyboardEvent("keydown", { key: "k", isComposing: true }))).toBe(false);
});

test("the sidebar's projects and chats show roster fields by ID and open a room", async () => {
  const { host } = chats();
  expect(host.querySelector(".chats-view")).not.toBeNull();
  expect(host.querySelector('[aria-label="Projects"]')?.textContent).toContain("garden");
  expect(sideTitles(host).toSorted()).toEqual(["Seed catalog", "Workbench"]);
  named(host, "Workbench").click();
  await nextTick();
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Workbench");
  expect(host.querySelector(".room-breadcrumb")?.textContent).toBe("garden");
  expect(host.querySelector(".room-header h2")?.getAttribute("title")).toBe("spring");
  expect(named(host.querySelector(".room-header")!, "Open shell").querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(named(host.querySelector(".room-header")!, "Open shell").getAttribute("title")).toBe("Open shell");
});

function protocolRoom(otherSessions: Entity[] = [], status: "ready" | "working" | "waiting_question" = "working", profile?: string) {
  const agent = chatAgent(status);
  const target = { ...agent.value, mode: "protocol" as const, ...(profile && { profile }) };
  const base: ChatView = {
    type: "chat.view", agentId: target.id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: target.status, entries: [], truncated: false,
  };
  let publish!: (view: ChatView) => void;
  let publishCatalog: Parameters<ClientRuntime["watchChat"]>[3];
  let replaceWatch: ((watchId: string) => void) | undefined;
  const { host, runtime } = chats("#/chat/" + id, "live", [
    project, worktree, session, ...otherSessions, { entity: "agent", value: target },
    { entity: "terminal", value: { ...terminal.value, agentId: target.id } },
  ], (runtime) => {
    runtime.watchChat = (_target, receive, onWatch, onCatalog) => {
      publishCatalog = onCatalog;
      publish = receive;
      replaceWatch = onWatch;
      onWatch?.(base.watchId);
      receive(base);
      return () => {};
    };
  });
  async function update(change: Partial<ChatView>) {
    if (change.watchId) replaceWatch?.(change.watchId);
    const activeRequestId = change.requests?.find(({ state }) => state === "pending")?.id;
    publish({ ...base, activeRequestId, ...change });
    await nextTick();
  }
  return { host, runtime, update, view: base, publishCatalog: (catalog: Parameters<NonNullable<typeof publishCatalog>>[0]) => publishCatalog?.(catalog), replaceWatch: (watchId: string) => replaceWatch?.(watchId) };
}

test("the conversation shows one CLI sign-in banner only while Claude reports signed out", async () => {
  const otherAgent = chatAgent("ready");
  const { host, update } = protocolRoom([
    second, { ...otherAgent, value: { ...otherAgent.value, role: "lead", sessionId: secondId } },
  ], "ready");
  const help = ".sign-in-banner";
  const roomReady = () => host.querySelector('.room-status[data-status="ready"]');
  const rowSelector = `[data-chat-row="${id}"]`;
  const rowStatus = () => host.querySelector(`${rowSelector} .row-phrase`)?.textContent;
  const rowDescription = () => host.querySelector(rowSelector)?.getAttribute("aria-description");
  expect(roomReady()).not.toBeNull();
  expect(rowStatus()).toBe("Ready");
  expect(host.querySelector(help)).toBeNull();
  await update({ auth: { state: "unavailable", label: "Claude sign-in status unavailable" } });
  expect(host.querySelector(help)).toBeNull();
  expect(roomReady()).not.toBeNull();
  expect(rowStatus()).toBe("Ready");
  await update({ auth: { state: "signed_out", label: "Claude signed out", hint: "Run claude auth login in a terminal, then retry." } });
  expect(host.querySelectorAll(help)).toHaveLength(1);
  expect(host.querySelector(`${help} [role="status"]`)?.textContent).toContain("Claude Code is signed out.");
  expect(host.textContent?.match(/claude auth login/g)).toHaveLength(1);
  expect(host.querySelector(".room-terminal")).toBeNull();
  expect(roomReady() === null).toBe(true);
  expect(rowStatus()).toBeUndefined();
  expect(rowDescription()).not.toContain("Ready");
  expect(host.querySelector(`[data-chat-row="${secondId}"] .row-phrase`)?.textContent).toBe("Ready");
  expect(host.querySelector('.chats-view[data-live="true"]')).not.toBeNull();
  expect(host.querySelector(".connection")).toBeNull();
  await update({ auth: { state: "signed_in", label: "Claude Pro" } });
  expect(host.querySelector(help)).toBeNull();
  expect(host.textContent).toContain("Claude Pro");
  expect(roomReady()).not.toBeNull();
  expect(rowStatus()).toBe("Ready");
  expect(rowDescription()).toContain("Ready");
});

function questionRequest(): ChatQuestionRequest {
  return {
    id: crypto.randomUUID(), revision: 7, turnId: crypto.randomUUID(), askedAt: stamp,
    state: "pending", truncated: true,
    questions: [
      { id: "q1", header: "Fruit", text: "Which fruit?", context: "For the office.", multiSelect: true, allowOther: true,
        options: [
          { id: "o1", label: "Apple", description: "Crisp and sweet.", recommended: true, preview: "<b>Plain text</b>" },
          { id: "o2", label: "Pear" },
        ] },
      { id: "q2", text: "Which size?", multiSelect: false, allowOther: false, options: [
        { id: "o1", label: "Small" }, { id: "o2", label: "Large" },
      ] },
    ],
  };
}

function currentDeck(host: Element) {
  const element = host.querySelector<HTMLElement>(".question-deck");
  expect(element !== null).toBe(true);
  return element!;
}

test.each(["conversation", "codex-chat"])("the %s question deck advances without sending or losing drafts", async (profile) => {
  const { host, runtime, update } = protocolRoom([], "working", profile);
  const request = questionRequest();
  const [fruit, size] = request.questions;
  request.questions = [size!, fruit!, { ...size!, id: "q3", text: "Where to deliver?" }];
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ requests: [request], turn: { id: request.turnId, outcome: "running" } });
  const deck = currentDeck(host);
  const heading = () => deck.querySelector("h3")?.textContent;
  expect(deck.textContent).toContain("Choose an answer or skip.");
  key(deck, "1");
  await nextTick();
  expect(heading()).toBe("Which fruit?");
  expect(deck.querySelector('[role="status"]')?.textContent).toContain("Which fruit?");
  expect(deck.contains(document.activeElement)).toBe(true);
  const other = deck.querySelector<HTMLInputElement>('[aria-label="Other answer"]')!;
  fill(other, "Kiwi");
  await nextTick();
  key(other, "Enter", { isComposing: true });
  key(other, "Enter", { repeat: true });
  expect(heading()).toBe("Which fruit?");
  key(other, "Enter");
  await nextTick();
  expect(heading()).toBe("Where to deliver?");
  const lastAction = named(deck, "Send answers") as HTMLButtonElement;
  expect(lastAction.disabled).toBe(true);
  expect(document.getElementById(lastAction.getAttribute("aria-describedby")!)?.textContent).toBe("Choose an answer or skip.");
  named(deck, "Skip").click();
  await nextTick();
  expect(heading()).toBe("Where to deliver?");
  expect(named(deck, "Send answers")).toBeDefined();
  named(deck, "Undo skip").click();
  await nextTick();
  expect(heading()).toBe("Where to deliver?");
  named(deck, "Question 1, Answered").click();
  await nextTick();
  expect(deck.querySelector('[aria-keyshortcuts="1"]')?.getAttribute("aria-pressed")).toBe("true");
  key(deck, "2");
  await nextTick();
  expect(heading()).toBe("Where to deliver?");
  key(deck, "1");
  await nextTick();
  named(deck, "Question 1, Answered").click();
  await nextTick();
  key(deck, "1");
  await nextTick();
  expect(heading()).toBe("Which size?");
  named(deck, "Question 2, Answered").click();
  await nextTick();
  expect(deck.querySelector<HTMLInputElement>('input')?.value).toBe("Kiwi");
  named(deck, "Skip").click();
  await nextTick();
  named(deck, "Undo skip").click();
  await nextTick();
  named(deck, "Question 3, Answered").click();
  await nextTick();
  key(deck, "1");
  await nextTick();
  expect(heading()).toBe("Which fruit?");
  fill(deck.querySelector<HTMLInputElement>('input')!, "Kiwi");
  await nextTick();
  expect(runtime.command).not.toHaveBeenCalled();
  named(deck, "Send answers").click();
  await nextTick();
  expect(runtime.command).toHaveBeenCalledTimes(1);
});

test("Enter from a selected multi-choice option advances the question deck", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ requests: [request], turn: { id: request.turnId, outcome: "running" } });
  const deck = currentDeck(host);
  const option = deck.querySelector<HTMLButtonElement>('.question-option[aria-keyshortcuts="1"]')!;
  option.focus();
  option.click();
  await nextTick();
  const unselected = deck.querySelector<HTMLButtonElement>('.question-option[aria-keyshortcuts="2"]')!;
  unselected.focus();
  expect(key(unselected, "Enter").defaultPrevented).toBe(false);
  unselected.click(); // Native Enter activates the focused button in the browser.
  await nextTick();
  expect(unselected.getAttribute("aria-pressed")).toBe("true");
  expect(deck.querySelector("h3")?.textContent).toBe("Which fruit?");
  expect(key(option, "Enter").defaultPrevented).toBe(true);
  await nextTick();
  expect(deck.querySelector("h3")?.textContent).toBe("Which size?");
  expect(runtime.command).not.toHaveBeenCalled();
});

test("the question deck drafts picks, Other and skips, then sends once against the live revision", async () => {
  const { host, runtime, update, view } = protocolRoom();
  const request = questionRequest();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = mock(() => receipt.promise);
  await update({ requests: [request], turn: { id: request.turnId, outcome: "running" }, interrupt: "available" });
  const deck = currentDeck(host);
  expect(deck.textContent).toContain("Fruit");
  expect(deck.textContent).toContain("For the office.");
  expect(deck.textContent).toContain("Crisp and sweet.");
  expect(deck.textContent).toContain("Recommended");
  expect(deck.textContent).toContain("Part of the question was shortened.");
  expect(deck.textContent).toContain("Stop cancels this question.");
  expect(key(deck, "Enter").defaultPrevented).toBe(true);
  expect(key(deck.querySelector(".question-option")!, "Enter").defaultPrevented).toBe(false);
  expect(key(deck, "Escape").defaultPrevented).toBe(false);
  expect(runtime.command).not.toHaveBeenCalled();
  named(deck, "Preview for Apple").click();
  await nextTick();
  expect(deck.querySelector("pre")?.textContent).toBe("<b>Plain text</b>");
  expect(deck.querySelector("pre b") === null).toBe(true);
  key(deck, "2");
  key(deck, "1");
  const other = deck.querySelector<HTMLInputElement>('[aria-label="Other answer"]')!;
  expect(key(other, "2").defaultPrevented).toBe(false);
  fill(other, "  Kiwi  ");
  await nextTick();
  named(deck, "Question 2, Unanswered").click();
  await nextTick();
  expect(deck.querySelector('[aria-label="Other answer"]') === null).toBe(true);
  expect(deck.textContent).toContain("Which size?");
  named(deck, "Skip").click();
  await nextTick();
  expect(named(deck, "Question 1, Answered")).toBeDefined();
  expect(named(deck, "Question 2, Skipped")).toBeDefined();
  key(deck, "Enter", { isComposing: true });
  key(deck, "Enter", { repeat: true });
  expect(runtime.command).not.toHaveBeenCalled();
  const secondPick = deck.querySelector<HTMLElement>('.question-option[aria-keyshortcuts="2"]')!;
  expect(key(secondPick, "Enter").defaultPrevented).toBe(false);
  expect(runtime.command).not.toHaveBeenCalled();
  key(deck, "Enter");
  key(deck, "Enter");
  await nextTick();
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith({
    op: "question.answer", args: {
      sessionId: view.sessionId, agentId: view.agentId, generation: view.generation,
      requestId: request.id, revision: 7,
      reply: { kind: "answers", answers: [
        { questionId: "q1", optionIds: ["o1", "o2"], other: "Kiwi" },
        { questionId: "q2", optionIds: [], skipped: true },
      ] },
      effort: "default",
    },
  });
  expect(deck.getAttribute("aria-busy")).toBe("true");
  expect((named(deck, "Decline") as HTMLButtonElement).disabled).toBe(true);
  for (const label of ["Stop", "Open terminal"]) expect((named(host, label) as HTMLButtonElement).disabled).toBe(false);
  receipt.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(host.querySelector(".question-deck") === null).toBe(true);
});

test("a recovered answer accepted, then failed, keeps the deck and its typed answer for another send", async () => {
  // The server keeps the question until delivery, and so does the deck.
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  runtime.command = mock(async (_input, commandId) => chatReceipt(commandId ?? id, { status: "accepted" }));
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "2");
  fill(deck.querySelector<HTMLInputElement>('[aria-label="Other answer"]')!, "Teal, please");
  await nextTick();
  key(deck, "Enter");
  await Bun.sleep(0);
  const turnId = crypto.randomUUID();
  await update({ requests: [request], turn: { id: turnId, outcome: "running" } });
  expect(!!host.querySelector(".question-deck")).toBe(true);
  await update({ requests: [request], turn: { id: turnId, outcome: "failed" } });
  const kept = currentDeck(host);
  expect(kept.querySelector<HTMLInputElement>('[aria-label="Other answer"]')?.value).toBe("Teal, please");
});

test("a refused recovered answer keeps its typed text across a generation change and retries in the new one", async () => {
  // The CLI exited while applying the level, the server rotated the generation, and the
  // rebuilt deck had lost the answer.
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const sent: { generation: string }[] = [];
  runtime.command = mock(async (input, commandId) => {
    sent.push(input.args as { generation: string });
    return chatReceipt(commandId ?? id, { status: "rejected", code: "UNAVAILABLE" });
  });
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "2");
  fill(deck.querySelector<HTMLInputElement>('[aria-label="Other answer"]')!, "Teal, please");
  await nextTick();
  key(deck, "Enter");
  await Bun.sleep(0);
  const generation = crypto.randomUUID();
  await update({ generation, requests: [request] });
  const kept = currentDeck(host);
  expect(kept.querySelector<HTMLInputElement>('[aria-label="Other answer"]')?.value).toBe("Teal, please");
  key(kept, "Enter");
  await Bun.sleep(0);
  expect(sent.map((args) => args.generation)).toEqual([id, generation]);
});

test("an accepted recovered answer keeps the deck until the view drops the question, and uses the composer send status", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  runtime.command = mock(async (_input, commandId) => chatReceipt(commandId ?? id, { status: "accepted" }));
  runtime.commandStatus = mock(async (commandId) => chatReceipt(commandId, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  expect(deck.textContent).toContain("Your answer will be sent as a new message.");
  key(deck, "1");
  key(deck, "Enter");
  await Bun.sleep(0);
  expect(!!host.querySelector(".question-deck")).toBe(true);
  // Accepted is pending, not a failure.
  expect(host.textContent).not.toContain("The answer was not sent");
  expect(host.querySelector('[data-feedback="sending"]')?.textContent).toContain("Sending");
  const turnId = crypto.randomUUID();
  await update({
    requests: [], turn: { id: turnId, outcome: "running" },
    entries: [{ id: "recovered-answer", role: "user", text: "My answer", streaming: true, turnId }],
  });
  const activityStatus = host.querySelector('[data-turn-activity] [role="status"][data-feedback="sending"]');
  expect(activityStatus?.textContent).toBe("Sending…");
  expect(host.querySelectorAll('.composer-actions [data-feedback="sending"]')).toHaveLength(0);
  await Bun.sleep(520);
  expect(runtime.commandStatus).toHaveBeenCalledWith(expect.any(String));
  expect(host.querySelector('[data-feedback="unconfirmed"]')?.textContent).toContain("Send unconfirmed");
  expect(!!host.querySelector(".question-deck")).toBe(false);
});

test("a lost recovered-answer acknowledgment looks up the original send receipt on reconnect", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const ack = Promise.withResolvers<Awaited<ReturnType<ClientRuntime["command"]>>>();
  const send = mock((..._args: Parameters<ClientRuntime["command"]>) => ack.promise);
  runtime.command = send;
  const status = mock(async (commandId: string) => chatReceipt(commandId, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  runtime.commandStatus = status;
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  expect(send).toHaveBeenCalledTimes(1);
  const commandId = send.mock.calls[0]?.[1];
  const savedBeforeAck = browser.sessionStorage.getItem("lanehouse.pending-question-answers");
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBeNull();
  runtime.state.connection = "reconnecting";
  ack.reject(new Error("Connection lost before acknowledgment"));
  await Bun.sleep(0);
  expect(status).not.toHaveBeenCalled();
  runtime.state.connection = "live";
  await update({ revision: 3, turn: { id: crypto.randomUUID(), outcome: "failed" } });
  await Bun.sleep(0);
  expect(!!host.querySelector(".question-deck")).toBe(false);
  expect(host.querySelector('[data-feedback="unconfirmed"]')?.textContent).toContain("Send unconfirmed");
  expect(commandId).toEqual(expect.any(String));
  expect(savedBeforeAck).toBe(JSON.stringify([commandId]));
  expect(status).toHaveBeenCalledWith(commandId);
  expect(send).toHaveBeenCalledTimes(1);
});

test("a recovered answer rejected before its turn shows the failure after reconnect", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const ack = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const send = mock((..._args: Parameters<ClientRuntime["command"]>) => ack.promise);
  runtime.command = send;
  runtime.commandStatus = mock(async (commandId: string) => chatReceipt(commandId, { status: "rejected", code: "FORBIDDEN" }));
  const restored = { requests: [request], turn: { id: request.turnId, outcome: "cancelled" as const } };
  await update(restored);
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  runtime.state.connection = "reconnecting";
  ack.reject(new Error("Connection lost before acknowledgment"));
  await Bun.sleep(0);
  expect(host.textContent).toContain("Send unconfirmed");

  runtime.state.connection = "live";
  await update({ ...restored, revision: 3 });
  await Bun.sleep(0);
  expect(runtime.commandStatus).toHaveBeenCalledWith(send.mock.calls[0]![1]);
  expect(!!host.querySelector(".question-deck")).toBe(true);
  expect(host.textContent).not.toContain("Send unconfirmed");
  expect(host.querySelector('[data-feedback="failed"]')?.textContent?.trim()).toBe("Message failed to send.");

  await update({ ...restored, revision: 4, turn: { id: request.turnId, outcome: "failed" } });
  expect(host.textContent).toContain("The last reply could not finish.");
  expect(host.textContent).toContain("Message failed to send.");

  await update({ revision: 5, requests: [questionRequest()], turn: restored.turn });
  expect(host.textContent).not.toContain("Message failed to send.");
});

test("a stale recovered answer leaves retry confirmation in place for an earlier message", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const send = mock(async (input: Parameters<ClientRuntime["command"]>[0], commandId?: string) =>
    chatReceipt(commandId ?? id, input.op === "question.answer"
      ? { status: "rejected", code: "STALE_REQUEST" }
      : { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  runtime.command = send;
  const input = composer(host);
  fill(input, "Earlier unconfirmed message");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(host.textContent).toContain("Retry send");

  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  await Bun.sleep(0);
  await update({ revision: 3, turn: { id: request.turnId, outcome: "cancelled" } });
  expect(input.value).toBe("Earlier unconfirmed message");
  key(input, "Enter");
  expect(send.mock.calls.map(([command]) => command.op)).toEqual(["chat.send", "question.answer"]);
  expect(host.textContent).toContain("Retry send");
  named(host, "Retry send").click();
  await nextTick();
  expect(host.textContent).toContain("Resending may deliver this message twice.");
});

test("a recovered answer keeps its unconfirmed receipt when it settles in another chat", async () => {
  const { host, runtime, update } = protocolRoom([second]);
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const settlement = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const lookup = Promise.withResolvers<string>();
  runtime.command = mock(async (_input, commandId) => chatReceipt(commandId ?? id, { status: "accepted" }));
  runtime.commandStatus = mock((commandId: string) => {
    lookup.resolve(commandId);
    return settlement.promise;
  });
  fill(composer(host), "Keep my unrelated draft");
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  expect(host.textContent).not.toContain("Send unconfirmed");

  async function openChat(chatId: string) {
    browser.history.replaceState(null, "", "#/chat/" + chatId);
    browser.dispatchEvent(new browser.Event("hashchange"));
    await nextTick();
  }
  await openChat(secondId);
  expect(!!composer(host)).toBe(false);
  settlement.resolve(chatReceipt(await lookup.promise, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  await Bun.sleep(0);
  await openChat(id);
  expect(composer(host).value).toBe("Keep my unrelated draft");
  expect(host.textContent).toContain("Send unconfirmed");
  expect(host.textContent).not.toContain("Retry send");
});

test("a stale recovered answer leaves the failure banner visible for a later ordinary turn", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const send = mock(async (input: Parameters<ClientRuntime["command"]>[0], commandId?: string) =>
    chatReceipt(commandId ?? id, input.op === "question.answer"
      ? { status: "rejected", code: "STALE_REQUEST" }
      : { status: "applied" }));
  runtime.command = send;
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  await Bun.sleep(0);
  await update({ revision: 3, turn: { id: request.turnId, outcome: "cancelled" } });

  const input = composer(host);
  fill(input, "Ordinary follow-up");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(send.mock.calls.map(([command]) => command.op)).toEqual(["question.answer", "chat.send"]);
  const turnId = crypto.randomUUID();
  const entry = { id: send.mock.calls[1]![1]!, role: "user" as const, text: "Ordinary follow-up", turnId, streaming: false };
  await update({ revision: 4, turn: { id: turnId, outcome: "running" }, entries: [entry] });
  await update({ revision: 5, turn: { id: turnId, outcome: "failed" }, entries: [entry] });
  expect(host.textContent).toContain("The last reply could not finish.");
  expect(host.textContent).not.toContain("Message failed to send.");
});

test("a failed recovered answer explains the failure of its own turn", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  const turnId = crypto.randomUUID();
  const result = { turnId };
  const lookedUp = Promise.withResolvers<void>();
  runtime.command = mock(async (_input, commandId) => ({ ...chatReceipt(commandId ?? id, { status: "accepted" }), result }));
  runtime.commandStatus = mock(async (commandId: string) => {
    lookedUp.resolve();
    return { ...chatReceipt(commandId, { status: "rejected", code: "UNAVAILABLE" }), result };
  });
  await update({ requests: [request], turn: { id: request.turnId, outcome: "cancelled" } });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "Enter");
  await update({ revision: 3, turn: { id: turnId, outcome: "failed" } });
  await lookedUp.promise;
  await Bun.sleep(0);
  expect(host.textContent).toContain("Message failed to send.");
  expect(host.textContent).not.toContain("The last reply could not finish.");
});

test("skipping clears selected options before sending a partially skipped deck", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ requests: [questionRequest()] });
  const deck = currentDeck(host);
  key(deck, "1");
  named(deck, "Skip").click();
  await nextTick();
  named(deck, "Question 2, Unanswered").click();
  await nextTick();
  key(deck, "2");
  key(deck, "Enter");
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({ args: expect.objectContaining({
    reply: { kind: "answers", answers: [
      { questionId: "q1", optionIds: [], skipped: true }, { questionId: "q2", optionIds: ["o2"] },
    ] },
  }) }));
});

test("typing Other after Skip makes it an answer instead of a skip", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  const request = questionRequest();
  request.questions = request.questions.slice(0, 1);
  await update({ requests: [request] });
  const deck = currentDeck(host);
  named(deck, "Skip").click();
  fill(deck.querySelector<HTMLInputElement>("input")!, "Kiwi");
  key(deck, "Enter");
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({ args: expect.objectContaining({
    reply: { kind: "answers", answers: [{ questionId: "q1", optionIds: [], other: "Kiwi" }] },
  }) }));
});

test("Details leads with lane groups, keeps the focused lane through the fold and retains folder and context", async () => {
  const lane = (title: string, state: Lane["state"], word?: string, queuePaused?: true) => ({
    id: title, title, queuePaused, agents: [], status: "ready",
    lane: { id: title, sessionId: title, title, state, startedAt: "2026-12-13T12:00:00Z",
      ...(word && { report: { kind: word.startsWith("DONE") ? "DONE" : "CHECKPOINT", word, line: `STATUS: ${word} Check the bell` } }) },
  }) as unknown as Chat;
  const stopped = lane("Stopped lane", "stopped");
  const unknown = lane("Review lane", "reported", "ODD_WORD");
  const paused = lane("Paused lane", "reported", "DONE", true);
  const working = lane("Working lane", "working");
  const done = lane("Completed lane", "reported", "DONE");
  const lanes = ref([done, stopped, unknown, working, paused]);
  const now = ref(Date.parse(working.lane!.startedAt) + 1000);
  const activities = new Map([[working.id, { agentId: working.lane!.id, turnId: id, startedAt: working.lane!.startedAt, tool: "Reading" }]]);
  const host = mount(() => h(ChatDetails, { lanes: lanes.value, folder: "/tmp/garden", context: { used: 12, limit: 30 },
    activities, readActivityNow: () => now.value }));
  const card = host.querySelector("aside")!;
  expect(card.firstElementChild?.textContent).toContain("Lanes");
  expect(card.textContent).toContain("3 need you");
  expect(card.textContent).toContain("odd word");
  expect(card.textContent).toContain("queue paused");
  const button = card.querySelector<HTMLButtonElement>('button[aria-label*="Working lane"]')!;
  expect(button.getAttribute("aria-label")).toBe("Lane Working lane, working, Reading");
  now.value += 1000;
  await nextTick();
  expect(button.textContent).toContain("2s");
  expect(button.getAttribute("aria-label")).toBe("Lane Working lane, working, Reading");
  button.focus();
  lanes.value = [done, stopped, unknown, lane("Working lane", "reported", "DONE_WITH_CONCERNS"), paused];
  await nextTick();
  expect(document.activeElement).toBe(button);
  expect(card.querySelector('button[aria-expanded="true"]')?.textContent).toContain("1 done · 1 done with concerns");
  lanes.value = Array.from({ length: 30 }, (_, index) => lane(`Lane ${index}`, "working"));
  await nextTick();
  expect(card.querySelectorAll("button")).toHaveLength(30);
  expect(card.textContent).toContain("30 working");
  expect(card.textContent).toContain("garden");
  expect(card.querySelector('[role="meter"]')).not.toBeNull();
  lanes.value = [];
  await nextTick();
  expect(card.textContent).not.toContain("Lanes");
});

test("the lead's thread shows one live row per lane where it started; a closed lane is not a link", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const at = (minute: string) => `2026-12-13T12:${minute}:00.000Z`;
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status, truncated: false, requests: [],
    entries: [{ id: "ask", role: "user", text: "Start two lanes", at: at("00") }, { id: "done", role: "assistant", text: "Both started", at: at("05") }],
  } as unknown as ChatView;
  const base = { projectId: id, worktreeId: id, role: "build", provider: "claude" as const };
  const lanes = ref<Lane[]>([
    { ...base, id: "aaaaaaaa-0000-4000-8000-000000000001", sessionId: "s1", title: "build the thing", state: "working", startedAt: at("02") },
    { ...base, id: "bbbbbbbb-0000-4000-8000-000000000002", sessionId: "s2", title: "old check", state: "closed", startedAt: at("01"),
      closedAt: at("04") },
  ] as Lane[]);
  const opened: string[] = [];
  const host = mount(() => h(ConversationPanel, { view, runtime, draft: reactive<Draft>({ text: "" }), live: true, readOnly: false,
    lanes: lanes.value, onOpenLane: (sessionId: string) => opened.push(sessionId) }));
  const items = () => [...host.querySelectorAll<HTMLElement>(".conversation-messages > li")];
  expect(items().map((item) => item.dataset.laneRow ?? item.dataset.entryId)).toEqual(["ask", "bbbbbbbb", "aaaaaaaa", "done"]);
  const row = (laneId: string) => items().find((item) => item.dataset.laneRow === laneId)!;
  expect(row("aaaaaaaa").querySelector(".lane-stage")?.textContent).toBe("working");
  expect(row("bbbbbbbb").querySelector("button")).toBeNull();
  expect(row("bbbbbbbb").textContent).toContain("closed");
  row("aaaaaaaa").querySelector<HTMLElement>("button")!.click();
  expect(opened).toEqual(["s1"]);
  // Live: the row follows the lane as the server sends it.
  lanes.value = [{ ...lanes.value[0]!, state: "reported", report: { kind: "CHECKPOINT", word: "NEEDS_CONTEXT",
    line: "STATUS: NEEDS_CONTEXT pick a plan" } }, lanes.value[1]!];
  await nextTick();
  expect(row("aaaaaaaa").querySelector(".lane-stage")?.textContent).toBe("needs context");
  expect(row("aaaaaaaa").querySelector(".lane-line")?.textContent).toBe("pick a plan");
  // Stage and report are in the row button's description.
  expect(row("aaaaaaaa").querySelector("button")?.getAttribute("aria-description")).toBe("NEEDS_CONTEXT, build, Claude, STATUS: NEEDS_CONTEXT pick a plan");
  expect(row("aaaaaaaa").querySelector("button")?.getAttribute("aria-label")).toContain("NEEDS_CONTEXT, pick a plan");
  // No lanes: the thread is only its entries.
  lanes.value = [];
  await nextTick();
  expect(items().map((item) => item.dataset.entryId)).toEqual(["ask", "done"]);
});

test("lane rows show in the lead's chat when its transcript is empty, without the empty prompt", () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const view = { type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id, revision: 1, state: "ready",
    status: chatAgent("ready").value.status, truncated: false, requests: [], entries: [] } as unknown as ChatView;
  const lane = { id: "cccccccc-0000-4000-8000-000000000003", sessionId: "s3", projectId: id, worktreeId: id, title: "started from the CLI",
    role: "build", provider: "claude", state: "working", startedAt: "2026-12-13T12:00:00.000Z" } as Lane;
  const draw = (lanes: Lane[]) => mount(() => h(ConversationPanel, { view, runtime, draft: reactive<Draft>({ text: "" }), live: true,
    readOnly: false, lanes }));
  const withLane = draw([lane]);
  expect([...withLane.querySelectorAll<HTMLElement>(".conversation-messages > li")].map((item) => item.dataset.laneRow)).toEqual(["cccccccc"]);
  expect(withLane.textContent).not.toContain("Write a message to start the conversation.");
  expect(draw([]).textContent).toContain("Write a message to start the conversation.");
});

test("reports show the full STATUS line, but only the latest reads the lane's reply", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const lane = { id: "cccccccc-0000-4000-8000-000000000003", sessionId: "s3", projectId: id, worktreeId: id, title: "Door test",
    role: "build", provider: "claude", state: "working", startedAt: "2026-12-13T12:00:00.000Z" } as Lane;
  const text = "Automatic report about lane cccccccc. Read /fixture/agent-note for the reply.";
  const report = { lane: "cccccccc", title: "Door test", word: "CHECKPOINT", line: "child started" };
  const view = { type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id, revision: 1, state: "ready",
    status: chatAgent("ready").value.status, truncated: false, requests: [], entries: [
      { id: "1", role: "user", text, streaming: false, report }, { id: "2", role: "user", text, streaming: false },
    ] } as unknown as ChatView;
  const opened: string[] = [];
  let receive: ((text?: string) => void) | undefined;
  runtime.readPeekReply = mock((_target, accept) => { receive = accept; return () => {}; });
  const panel = ref<InstanceType<typeof ConversationPanel>>();
  const projectLanes = ref<Lane[]>([]);
  const draw = (lanes: Lane[]) => {
    projectLanes.value = lanes;
    return mount(() => h(ConversationPanel, { view, runtime, draft: reactive<Draft>({ text: "" }), live: true,
      readOnly: false, projectLanes: projectLanes.value, ref: panel, onOpenLane: (sessionId: string) => opened.push(sessionId) }));
  };
  const host = draw([lane]);
  const [card, typed] = [...host.querySelectorAll<HTMLElement>(".conversation-messages > li")];
  expect(card!.dataset.role).toBe("report");
  expect(card!.querySelector(".user-message")).toBeNull();
  const trigger = card!.querySelector<HTMLButtonElement>("button")!;
  expect(trigger.getAttribute("aria-label")).toContain("Door test, CHECKPOINT, child started");
  expect(card!.querySelector(".lane-stage")?.textContent).toBe("checkpoint");
  expect(card!.outerHTML).not.toMatch(/Automatic report|\/fixture\/agent-note/u);
  expect(panel.value!.revealLaneReport({ ...lane, state: "reported",
    report: { kind: "CHECKPOINT", word: "CHECKPOINT", line: "STATUS: CHECKPOINT newer note" } })).toBe(false);
  for (const state of ["waiting_on_you", "stopped", "ended_without_status", "working"] as const) {
    expect(panel.value!.revealLaneReport({ ...lane, state })).toBe(false);
  }
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  trigger.click();
  await nextTick();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(card!.textContent).toContain("checkpoint child started");
  expect(card!.outerHTML).not.toMatch(/Automatic report|\/fixture\/agent-note/u);
  expect(runtime.readPeekReply).not.toHaveBeenCalled();
  expect(card!.querySelector("strong")?.textContent).toBe("Door test");
  named(card!, "Open lane").click();
  expect(opened).toEqual(["s3"]);
  expect(typed!.dataset.role).toBe("user");
  expect(typed!.querySelector(".user-message")?.textContent).toContain(text);
  const matching: Lane = { ...lane, state: "reported",
    report: { kind: "CHECKPOINT", word: report.word, line: "STATUS: CHECKPOINT child started" } };
  projectLanes.value = [matching];
  await nextTick();
  expect(card!.textContent).toContain("Loading lane reply");
  expect(runtime.readPeekReply).toHaveBeenCalledTimes(1);
  const reply = "First line\n<strong>Second line</strong>";
  receive?.(reply + "\nSTATUS: CHECKPOINT child started");
  await nextTick();
  expect(card!.querySelector(".conversation-lane-body")!.textContent).not.toMatch(/STATUS:|checkpoint child started/u);
  expect(card!.textContent).toContain(reply);
  expect(card!.outerHTML).not.toMatch(/Automatic report|\/fixture\/agent-note|<strong>Second line/u);
  const cut = ("The first part of the reply.\n".repeat(20)).slice(0, CHAT_PEEK_REPLY_UNITS) + "…";
  trigger.click();
  await nextTick();
  trigger.click();
  await nextTick();
  receive?.(cut);
  await nextTick();
  expect(card!.querySelector(".lane-reply")?.textContent).toBe(cut);
  trigger.click();
  await nextTick();
  trigger.click();
  await nextTick();
  receive?.("STATUS: DONE another turn\n" + cut.slice(0, CHAT_PEEK_REPLY_UNITS - 26));
  await nextTick();
  expect(card!.textContent).toContain("Lane reply unavailable");
  expect(card!.textContent).toContain("checkpoint child started");
  trigger.click();
  await nextTick();
  trigger.click();
  await nextTick();
  projectLanes.value = [lane];
  await nextTick();
  receive?.(cut);
  await nextTick();
  expect(card!.querySelector(".lane-reply")).toBeNull();
  // The lane's own title wins over the report's, which has no quotes.
  expect(draw([{ ...lane, title: 'The "door" test' }]).querySelector('[data-role="report"]')!.textContent).toContain('The "door" test');
  const closed = draw([{ ...lane, title: 'The "door" test', state: "closed" }]).querySelector('[data-role="report"]')!;
  expect(closed.textContent).toContain('The "door" test');
  closed.querySelector("button")!.click();
  await nextTick();
  expect(closed.textContent).toContain("checkpoint child started");
  expect(closed.querySelectorAll("button")).toHaveLength(1);
  // The browser no longer has its lane: the card stays, with the report's title, and opens nothing.
  const after = draw([]).querySelector<HTMLElement>('[data-role="report"]')!;
  expect(after.textContent).toContain("Door test");
  after.querySelector("button")!.click();
  await nextTick();
  expect(after.textContent).toContain("checkpoint child started");
  expect(after.querySelectorAll("button")).toHaveLength(1);
});

test("a lane's start card says started once the chat has any report from that lane", () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const lane = { id: "cccccccc-0000-4000-8000-000000000003", sessionId: "s3", projectId: id, worktreeId: id, title: "Bell check",
    role: "build", provider: "claude", state: "reported", startedAt: "2026-12-13T12:00:00.000Z",
    report: { kind: "DONE", word: "DONE", line: "STATUS: DONE bell rings" } } as Lane;
  const draw = (entries: object[]) => mount(() => h(ConversationPanel, { view: { type: "chat.view", agentId: id, sessionId: id, watchId: id,
    generation: id, revision: 1, state: "ready", status: chatAgent("ready").value.status, truncated: false, requests: [], entries } as unknown as ChatView,
    runtime, draft: reactive<Draft>({ text: "" }), live: true, readOnly: false, lanes: [lane], projectLanes: [lane] }))
    .querySelector<HTMLElement>('[data-lane-row="cccccccc"]')!;
  const report = { id: "1", role: "user", text: "report", streaming: false, report: { lane: "cccccccc", title: "Bell check", word: "DONE", line: "bell rings" } };
  const under = draw([report]);
  expect(under.querySelector(".lane-stage")?.textContent).toBe("started");
  expect(under.querySelector(".lane-line")).toBeNull();
  // The report message has single spaces; the lane's own line keeps what the lane wrote.
  lane.report!.line = "STATUS: DONE bell  rings";
  expect(draw([report]).querySelector(".lane-line")).toBeNull();
  lane.report!.line = "STATUS: DONE bell rings";
  // The same word with other text is an older report too, also when the newest line ends with it or it has no text.
  for (const line of ["", "rings"]) {
    expect(draw([{ ...report, report: { ...report.report, line } }]).querySelector(".lane-stage")?.textContent).toBe("started");
  }
  // A historical report also keeps the start marker distinct.
  const older = { ...report, report: { ...report.report, word: "BLOCKED", line: "no bell" } };
  expect(draw([older]).querySelector(".lane-stage")?.textContent).toBe("started");
  // A lead that read the report itself (lane wait, lane read) has no report card: the start card still says it.
  expect(draw([]).querySelector(".lane-line")?.textContent).toBe("bell rings");
});

test("the composer shows the context alone; a click shows the model, the sign-in and the token counts", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const draw = (more: object) => mount(() => h(ConversationPanel, { view: { type: "chat.view", agentId: id, sessionId: id, watchId: id,
    generation: id, revision: 1, state: "ready", status: chatAgent("ready").value.status, truncated: false, requests: [], entries: [],
    ...more } as unknown as ChatView, runtime, draft: reactive<Draft>({ text: "" }), live: true, readOnly: false }));
  const host = draw({ model: { actual: "claude-opus-5-5", configured: "opus" }, auth: { state: "signed_in", label: "Claude Team" },
    context: { used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000 }, turn: { id, outcome: "completed", usage: { input: 2, output: 70 } } });
  const usage = host.querySelector<HTMLDetailsElement>("details.conversation-usage")!;
  expect(usage.open).toBe(false);
  expect(usage.querySelector("summary")!.textContent!.trim()).toBe("Context 58k / 1M");
  expect(usage.querySelector("summary")!.title).toBe("Context 58k / 1M");
  expect(usage.querySelector(".context-used")!.getAttribute("stroke-dasharray")).toBe("5.8 100");
  expect([...usage.querySelectorAll("li")].map((part) => part.textContent!.trim())).toEqual(
    ["claude-opus-5-5", "Claude Team", "compacts at 767k", "Input 2 · Output 70"]);
  expect(host.querySelector(".conversation-heading")).toBeNull();
  // A stopped reply reports only zeros, which say nothing.
  expect(draw({ model: { actual: "claude-opus-5-5" }, turn: { id, outcome: "cancelled", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } })
    .querySelector(".context-details")!.textContent!.trim()).toBe("claude-opus-5-5");
  // Before the first reply there is no context yet.
  expect(draw({ auth: { state: "signed_in", label: "Claude Team" } }).querySelector("summary")!.textContent!.trim()).toBe("Chat details");
});

test("every mode of a Claude chat says what it may do and when it asks", async () => {
  mount(() => h(ChatModelModeMenu, { models: menuModels, settings: {}, disabled: false,
    selectedModel: { id: "default", label: "Default", supportsAutoMode: true } }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const modes = [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Mode"] [role="menuitemradio"] .mode-two')]
    .map((item) => [...item.children].map((part) => part.textContent));
  // A screen reader hears the mode's name, then its line.
  expect([...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Mode"] [role="menuitemradio"]')]
    .map((item) => [item.getAttribute("aria-label"), document.getElementById(item.getAttribute("aria-describedby")!)?.textContent])).toEqual(modes);
  expect(modes).toEqual([
    ["Ask permissions", "Can read. Asks before it changes a file or runs most commands, unless your own rules or hooks allow it."],
    ["Accept edits", "Changes, moves and deletes files in this folder by itself. Asks before most other commands."],
    ["Plan", "Writes a plan and waits for your approval before it edits files. Commands it runs meanwhile can still change something."],
    ["Auto", "Works mostly without asking you. Claude checks risky steps itself and can block them."],
    ["Full access", "Runs as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts."],
  ]);
});

test("a deck action cannot send when the composer changes before the buttons update", () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  const draft = reactive<Draft>({ text: "" });
  const request = questionRequest();
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("working").value.status,
    entries: [], truncated: false, requests: [request], activeRequestId: request.id,
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false }));
  const decline = named(currentDeck(host), "Decline") as HTMLButtonElement;
  draft.feedback = "sending";
  expect(decline.disabled).toBe(false);
  decline.click();
  expect(runtime.command).not.toHaveBeenCalled();
});

test("the helper tray defaults to ready and honors an explicit not-ready state", () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const draw = (tasksReady?: boolean) => mount(() => h(ConversationPanel, {
    runtime, draft: { text: "" }, live: true, readOnly: false, tasks: { agentId: id, helpers: 1, commands: 0, names: ["Check the shed"] },
    tray: { read: async () => undefined }, ...(tasksReady === undefined ? {} : { tasksReady }),
  }));
  expect(draw().querySelector(".helper-head")?.getAttribute("aria-label")).toBe("1 helper running");
  expect(draw(false).querySelector(".helper-head")?.getAttribute("aria-label")).toBe("1 helper");
});

test("the command menu explains when a restart is required and offers refresh for retryable failures", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.requestChatCommands = mock(() => {});
  const draft = reactive<Draft>({ text: "" });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("working").value.status,
    entries: [], truncated: false,
  };
  const catalog = reactive({ state: "failed" as const, rows: [], overflow: false, restartRequired: true as true | undefined });
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false,
    commandCatalog: catalog }));
  composer(host).focus();
  typeSlash(composer(host));
  await nextTick();
  expect(host.querySelector(".command-status")?.textContent).toBe("Claude commands need a Lanehouse restart to load.");
  expect(host.querySelector(".command-menu-heading button")?.textContent).toBeUndefined();

  catalog.restartRequired = undefined;
  await nextTick();
  expect(host.querySelector(".command-status")?.textContent).toBe("Claude commands could not load.");
  named(host, "Retry").click();
  expect(runtime.requestChatCommands).toHaveBeenLastCalledWith(true);
});

test.each(["focused", "blurred", "composing", "dismissed"] as const)("readiness rechecks an early slash query in a %s composer", async (mode) => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.requestChatCommands = mock(() => {});
  const draft = reactive<Draft>({ text: "" });
  const view = ref<ChatView>({
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "loading", status: chatAgent("ready").value.status, entries: [], truncated: false,
  });
  const host = mount(() => h(ConversationPanel, { view: view.value, runtime, draft, live: true, readOnly: false,
    commandCatalog: { state: "ready", rows: [{ name: "plugin:review" }], overflow: false } }));
  const box = composer(host);
  box.focus();
  box.value = "/plug";
  box.setSelectionRange(4, 4);
  box.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: "k" }));
  await nextTick();
  expect(host.querySelector('[role="listbox"]')).toBeNull();

  if (mode === "blurred") box.blur();
  if (mode === "composing") compose(box, "compositionstart");
  if (mode === "dismissed") key(box, "Escape");
  view.value = { ...view.value, revision: 2, state: "ready" };
  await nextTick();
  expect(host.querySelector('[role="option"]')?.textContent).toBe(mode === "focused" ? "/plugin:review" : undefined);
  expect(box.value).toBe("/plug");
});

test.each([
  [undefined, "Commands from plugins and this project show after the first message."],
  ["user", "This project's own commands show after the first message."],
] as const)("Claude explains which commands are still missing for catalog source %s", async (source, notice) => {
  const { host, publishCatalog } = protocolRoom([], "ready");
  publishCatalog({ state: "ready", source, rows: [{ name: "review" }], overflow: false });
  const box = composer(host);
  box.focus();
  typeSlash(box);
  await nextTick();
  expect(host.querySelector(".command-menu")?.textContent).toContain(notice);
});

test.each([undefined, "saved"] as const)("a quiet command menu announces match counts with source %s", async (source) => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const draft = reactive<Draft>({ text: "" });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status,
    entries: [], truncated: false,
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false, commandCatalog: {
    state: "ready", source, rows: [{ name: "review" }, { name: "format" }], overflow: false,
  } }));
  const input = composer(host);
  input.focus();
  typeSlash(input);
  await nextTick();
  const status = host.querySelector('.command-menu [role="status"]');
  expect(status?.textContent).toBe("4 matches");
  expect(status?.nextElementSibling?.textContent).toContain("Commands from plugins and this project");
  input.value = "/revi";
  input.setSelectionRange(5, 5);
  input.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: "i" }));
  await nextTick();
  expect(status?.textContent).toBe("1 match");
});

test("a cold command menu in a chat with messages says after the next message", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const draft = reactive<Draft>({ text: "" });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status,
    entries: [{ id, role: "user", text: "Earlier message", streaming: false }], truncated: false,
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false,
    commandCatalog: { state: "ready", rows: [{ name: "review" }], overflow: false } }));
  composer(host).focus();
  typeSlash(composer(host));
  await nextTick();
  expect(host.querySelector(".command-menu")?.textContent)
    .toContain("Commands from plugins and this project show after the next message.");
});

test("a deck action cannot race an interrupt before the buttons update", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = mock(() => receipt.promise);
  await update({ requests: [request], turn: { id: request.turnId, outcome: "running" }, interrupt: "available" });
  const decline = named(currentDeck(host), "Decline") as HTMLButtonElement;
  await settledButton(host);
  named(host, "Stop").click();
  expect(decline.disabled).toBe(false);
  decline.click();
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({ op: "chat.interrupt" }));
  receipt.resolve(chatReceipt(id, { status: "applied" }));
});

test("the activity announces waiting for input while a question deck is visible", async () => {
  const { host, update, view } = protocolRoom();
  const request = questionRequest();
  const turn = { id: request.turnId, outcome: "running" as const };
  await update({ requests: [request], turn });
  expect(currentDeck(host)).toBeDefined();
  expect(host.querySelector(".turn-status [role=status]")?.textContent).toBe("Waiting for you");
  await update({ requests: [], turn, status: { ...view.status, value: "waiting" } });
  expect(host.querySelector(".turn-status [role=status]")?.textContent).toBe("Waiting…");
  await update({ requests: [], turn });
  expect(host.querySelector(".turn-status [role=status]")?.textContent).toBe("Working");
});

test.each(["Skip", "Decline"] as const)("question %s sends a decline for a whole deck, then shows the next request", async (action) => {
  const { host, runtime, update } = protocolRoom();
  const first = questionRequest();
  first.questions = first.questions.slice(0, 1);
  const next = questionRequest();
  next.questions[0]!.text = "Another request";
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ requests: [first, next] });
  named(currentDeck(host), action).click();
  await nextTick();
  if (action === "Skip") named(currentDeck(host), "Send answers").click();
  await Bun.sleep(0);
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({
    args: expect.objectContaining({ requestId: first.id, reply: { kind: "decline" } }),
  }));
  expect(host.querySelector(".question-deck")).toBeNull();
  await update({ requests: [next] });
  expect(currentDeck(host).textContent).toContain("Another request");
  expect((named(currentDeck(host), "Next question") as HTMLButtonElement).disabled).toBe(true);
});

test.each([
  ["INVALID_COMMAND", "The answer did not match this question. Check your choices and try again."],
  ["FORBIDDEN", "The answer was not sent. Try again."],
  [undefined, "The answer is unconfirmed."],
] as const)("question submission failure %s preserves the selection", async (code, message) => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  request.questions = request.questions.slice(1);
  runtime.command = mock(async () => {
    if (!code) throw new Error("Disconnected");
    return chatReceipt(id, { status: "rejected", code });
  });
  await update({ requests: [request] });
  const deck = currentDeck(host);
  key(deck, "1");
  key(deck, "2");
  await nextTick();
  named(deck, "Send answers").click();
  await Bun.sleep(0);
  expect(currentDeck(host) === deck).toBe(true);
  expect(deck.textContent).toContain(message);
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({
    args: expect.objectContaining({ reply: { kind: "answers", answers: [{ questionId: "q2", optionIds: ["o2"] }] } }),
  }));
  expect((named(deck, "Send answers") as HTMLButtonElement).disabled).toBe(false);
  if (!code) {
    await update({ revision: 2, requests: [request] });
    expect(deck.textContent).not.toContain(message);
    expect(deck.querySelector('.question-option[aria-pressed="true"]')?.textContent).toContain("Large");
  }
});

test.each(["lost", "unknown"] as const)("a delivered answer is shown after a %s receipt", async (receipt) => {
  const { host, runtime, update } = protocolRoom();
  const entryId = "tool:lost-receipt";
  const request = { ...questionRequest(), entryId };
  runtime.command = mock(async () => {
    if (receipt === "lost") throw new Error("Disconnected");
    return chatReceipt(id, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" });
  });
  await update({ requests: [request] });
  named(currentDeck(host), "Decline").click();
  await Bun.sleep(0);
  expect(currentDeck(host).textContent).toContain("The answer is unconfirmed.");
  await update({ revision: 2, requests: [], entries: [{
    id: entryId, role: "tool", streaming: false, text: "",
    question: { state: "declined", items: [{ text: "Which fruit?" }] },
  }] });
  expect(host.querySelector(".question-deck")).toBeNull();
  expect(host.textContent).not.toContain("The answer is unconfirmed.");
  expect(host.querySelector(".question-record")?.textContent).toContain("Declined");
});

test.each([true, false])("a stale receipt leaves a pending request open until the view settles it (%s)", async (viewFirst) => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = () => receipt.promise;
  await update({ requests: [request] });
  named(currentDeck(host), "Decline").click();
  if (viewFirst) await update({ requests: [] });
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  if (!viewFirst) {
    expect(currentDeck(host).textContent).toContain("This question is still pending.");
    expect(host.textContent).not.toContain("Already answered");
    expect((named(currentDeck(host), "Decline") as HTMLButtonElement).disabled).toBe(false);
    await update({ requests: [] });
  }
  expect(host.querySelector(".question-deck") === null).toBe(true);
  expect(host.textContent).toContain("Already answered");
});

test.each([true, false])("a stale receipt does not report a cancelled question as answered (%s)", async (viewFirst) => {
  const { host, runtime, update } = protocolRoom();
  const request = { ...questionRequest(), entryId: "tool:cancelled" };
  const cancelledView: Partial<ChatView> = { requests: [], entries: [{
    id: request.entryId, role: "tool", streaming: false, text: "",
    question: { state: "cancelled", items: [{ text: "Which fruit?" }] },
  }] };
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = () => receipt.promise;
  await update({ requests: [request] });
  named(currentDeck(host), "Decline").click();
  if (viewFirst) await update(cancelledView);
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  if (!viewFirst) await update(cancelledView);
  expect(host.querySelector(".question-deck")).toBeNull();
  expect(host.textContent).not.toContain("Already answered");
  expect(host.querySelector(".question-record")?.textContent).toContain("Cancelled");
});

test("another tab's answer replaces a local question draft and shows the winning answer", async () => {
  const { host, update } = protocolRoom();
  const entryId = "tool:ask";
  const request = { ...questionRequest(), entryId };
  await update({ requests: [request] });
  key(currentDeck(host), "2");
  const composer = host.querySelector<HTMLTextAreaElement>("#conversation-message")!;
  composer.focus();
  await update({ requests: [], entries: [{
    id: entryId, role: "tool", streaming: false, text: "",
    question: { state: "answered", items: [{ text: "Which fruit?", answer: "Apple" }] },
  }] });
  expect(host.querySelector(".question-deck")).toBeNull();
  expect(host.querySelector(".question-notice")?.textContent).toContain("Already answered");
  expect(host.querySelector(".question-record dd")?.textContent).toBe("Apple");
  expect(document.activeElement === composer).toBe(true);
});

test("only a pending revision is actionable and a replacement revision starts with a fresh draft", async () => {
  const { host, update } = protocolRoom();
  const request = questionRequest();
  request.questions = [{ ...request.questions[0]!, multiSelect: false }];
  await update({ requests: [{ ...request, id: crypto.randomUUID(), state: "cancelled" }, request] });
  const deck = currentDeck(host);
  const other = deck.querySelector<HTMLInputElement>('[aria-label="Other answer"]')!;
  expect(other.maxLength).toBe(2000);
  fill(other, "Banana");
  key(deck, "1");
  await nextTick();
  expect(other.value).toBe("");
  fill(other, "Kiwi");
  await nextTick();
  expect(deck.querySelector('[aria-pressed="true"]') === null).toBe(true);
  expect((named(deck, "Send answers") as HTMLButtonElement).disabled).toBe(false);
  await update({ requests: [{ ...request, revision: request.revision + 1 }], interrupt: "stopping" });
  const replacement = currentDeck(host);
  expect(replacement === deck).toBe(false);
  expect(replacement.querySelector<HTMLInputElement>('[aria-label="Other answer"]')?.value).toBe("");
  expect((named(replacement, "Decline") as HTMLButtonElement).disabled).toBe(true);
  await update({ requests: [{ ...request, revision: request.revision + 1 }] });
  expect((named(replacement, "Decline") as HTMLButtonElement).disabled).toBe(false);
  expect((named(replacement, "Send answers") as HTMLButtonElement).disabled).toBe(true);
  await update({ requests: [{ ...request, state: "cancelled" }] });
  expect(host.querySelector(".question-deck") === null).toBe(true);
});

test("an existing polite live region announces each new question request", async () => {
  const { host, update } = protocolRoom();
  const region = host.querySelector('[role="status"][aria-live="polite"].question-announcement')!;
  expect(region?.textContent).toBe("");
  const request = questionRequest();
  await update({ requests: [request] });
  const first = region.firstElementChild;
  expect(first?.textContent).toBe("Claude asked a question.");
  await update({ revision: 2, requests: [{ ...request }] });
  expect(region.firstElementChild === first).toBe(true);
  await update({ revision: 3, requests: [{ ...request, revision: request.revision + 1 }] });
  expect(region.firstElementChild === first).toBe(false);
  expect(region.firstElementChild?.textContent).toBe("Claude asked a question.");
  await update({ requests: [] });
  expect(region.textContent).toBe("");
});

test("in a Codex chat the live region says Codex asked, as the question card does", async () => {
  const { host, update } = protocolRoom([], "working", "codex-chat");
  await update({ requests: [questionRequest()] });
  expect(host.querySelector(".question-announcement")?.textContent).toBe("Codex asked a question.");
});

test("a Codex chat has the same context meter, with nothing about Claude in it", async () => {
  const { host, update } = protocolRoom([], "ready", "codex-chat");
  const meter = () => host.querySelector(".conversation-usage");
  expect(meter()).toBeNull();
  const context = { used: 57_856, limit: 258_400, window: 258_400, model: "default" };
  await update({ context });
  expect(meter()?.querySelector("summary")?.textContent?.trim()).toBe("Context 58k / 258k");
  // A Codex chat reports no model of its own, no sign-in and no token counts, so the details say what is known.
  const details = () => [...meter()!.querySelectorAll("li")].map((part) => part.textContent);
  expect(details()).toEqual(["Codex's own model", `${(57_856).toLocaleString()} of ${(258_400).toLocaleString()} tokens in context`]);
  await update({ context, selectedModel: { id: "gpt-a", label: "GPT A" } });
  expect(details()[0]).toBe("GPT A");
  await update({ context, selectedModel: undefined, stillRuns: { model: "GPT B" } });
  expect(details()[0]).toBe("GPT B");
  await update({ context, stillRuns: undefined, settings: { model: "gpt-a" } });
  expect(meter()?.querySelector("summary")?.textContent?.trim()).toBe("Context 58k / 258k");
  // The waiting model change stays in sight, outside the ring.
  expect(host.querySelector(".context-note")?.textContent).toBe("New model applies from your next message");
});

test("a Codex chat shows loading, retry, empty, and skills in the shared menu", async () => {
  const { host, runtime, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  runtime.requestChatCommands = mock(() => {});
  const box = composer(host);
  box.focus();
  typeSlash(box);
  await nextTick();
  const menu = () => host.querySelector(".command-menu");
  const status = () => menu()?.querySelector('[role="status"]')?.textContent;
  expect(status()).toBe("Loading Codex skills…");
  publishCatalog({ state: "failed", rows: [], overflow: false });
  await nextTick();
  expect(status()).toBe("Codex skills could not load.");
  named(host, "Retry").click();
  expect(runtime.requestChatCommands).toHaveBeenCalledWith(true);
  publishCatalog({ state: "ready", rows: [], overflow: false });
  await nextTick();
  expect(status()).toBe("No matching skills.");
  publishCatalog({ state: "ready", rows: [{ name: "kit:review", description: "Review your changes" }], overflow: false });
  await nextTick();
  expect(menu()?.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Codex skills");
  expect([...menu()!.querySelectorAll(".command-name")].map((option) => option.textContent)).toEqual(["/kit:review"]);
  expect(box.labels?.item(0)?.textContent).toBe("Message");
  key(box, "Tab");
  expect(box.value).toBe("/kit:review ");
});

test("a Codex refusal leaves visible keyboard choices and a valid active descendant", async () => {
  const { host, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  publishCatalog({ state: "ready", rows: [{ name: "review" }], overflow: false });
  await nextTick();
  const box = composer(host);
  box.focus();
  box.value = "/revi";
  box.setSelectionRange(box.value.length, box.value.length);
  box.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType: "insertText", data: "i" }));
  await nextTick();
  expect(host.querySelector('[role="option"]')?.textContent).toContain("/review");
  box.form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await nextTick();
  expect(host.querySelector(".composer-refusal")?.textContent).toContain("Your draft was kept.");
  const active = box.getAttribute("aria-activedescendant");
  expect(active).toBeTruthy();
  expect(host.ownerDocument.getElementById(active!)?.getAttribute("role")).toBe("option");
  key(box, "Enter");
  expect(box.value).toBe("/review ");
});

test("Codex's ready menu offers Refresh skills", async () => {
  const { host, runtime, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  runtime.requestChatCommands = mock(() => {});
  publishCatalog({ state: "ready", rows: [{ name: "review" }], overflow: false });
  const box = composer(host);
  box.focus();
  typeSlash(box);
  await nextTick();
  named(host, "Refresh skills").click();
  expect(runtime.requestChatCommands).toHaveBeenCalledWith(true);
});

test.each(["/clear", "/new", "/clear now", "/help", "/status", "/compact", " /kit:review "])("a Codex chat refuses %s with that text, also while a turn runs", async (text) => {
  const { host, runtime, update, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  publishCatalog({ state: "ready", rows: [], overflow: false });
  await nextTick();
  runtime.command = mock(async () => chatReceipt(crypto.randomUUID(), { status: "applied" }));
  runtime.sendChat = mock(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "applied" })) }));
  const input = composer(host);
  const submit = async () => {
    input.form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await nextTick();
  };
  const refusal = () => host.querySelector(".composer-refusal");
  fill(input, text);
  await nextTick();
  await submit();
  expect(refusal()?.textContent).toContain("This command is available in the command-line app. Your draft was kept.");
  expect(refusal()?.querySelector("button")).toBeNull();
  fill(input, "");
  await nextTick();
  expect(refusal()).toBeNull();
  await update({ turn: { id, outcome: "running", delivered: true }, interrupt: "available" });
  fill(input, text);
  await nextTick();
  await submit();
  expect(refusal()?.textContent).toContain("This command is available in the command-line app. Your draft was kept.");
  expect(input.value).toBe(text);
  expect(runtime.command).not.toHaveBeenCalled();
  expect(runtime.sendChat).not.toHaveBeenCalled();
});

test.each(["loading", "failed"] as const)("Codex sends a bare name while skills are %s", async (state) => {
  const { host, runtime, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  publishCatalog({ state, rows: [], overflow: false });
  runtime.sendChat = mock(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "applied" })) }));
  const box = composer(host);
  fill(box, "/kit:review");
  await nextTick();
  box.form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await nextTick();
  expect(runtime.sendChat).toHaveBeenCalledTimes(1);
});

test.each([
  ["codex-chat", "/review the diff"], ["codex-chat", "/src/a.ts"], ["conversation", "/compact"],
])("a %s still sends %s: only a message that is nothing but a command is refused, and only in a Codex chat", async (profile, text) => {
  const { host, runtime } = protocolRoom([], "ready", profile);
  runtime.sendChat = mock(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "applied" })) }));
  fill(composer(host), text);
  await nextTick();
  composer(host).form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await nextTick();
  expect(runtime.sendChat).toHaveBeenCalledTimes(1);
});

test.each([
  ["UNAVAILABLE", "Codex is unavailable. Your draft was kept."],
  ["STALE_REQUEST", "Codex has finished this reply. Your draft was kept; press Enter to send it."],
] as const)("a Codex chat's queue refusal %s names Codex", async (code, words) => {
  const { host, runtime, update } = protocolRoom([], "ready", "codex-chat");
  runtime.command = mock(async () => chatReceipt(id, { status: "rejected", code }));
  await update({ turn: { id, outcome: "running", delivered: true }, interrupt: "available" });
  fill(composer(host), "next");
  await nextTick();
  composer(host).form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await Bun.sleep(0);
  expect(host.querySelector(".queue-feedback")?.textContent).toBe(words);
});

test("a Codex chat's queue that cannot resume yet names Codex", async () => {
  const { host, runtime, update } = protocolRoom([], "ready", "codex-chat");
  runtime.command = mock(async () => chatReceipt(id, { status: "rejected", code: "SESSION_BUSY" }));
  await update({ queue: { paused: true, items: [{ id: crypto.randomUUID(), preview: "next" }] } });
  named(host, "Resume queue").click();
  await Bun.sleep(0);
  expect(host.querySelector(".queue-error")?.textContent).toBe("Codex is still stopping. Try Resume again in a moment.");
});

test("a stale answer from an older generation leaves the replacement question open", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = questionRequest();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = () => receipt.promise;
  await update({ requests: [request] });
  const deck = currentDeck(host);
  named(deck, "Decline").click();
  await update({ generation: crypto.randomUUID(), requests: [request] });
  const newerDeck = currentDeck(host);
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  expect(currentDeck(host) === newerDeck).toBe(true);
  expect(host.textContent).not.toContain("Already answered");
  expect((named(newerDeck, "Decline") as HTMLButtonElement).disabled).toBe(false);
});

test("an applied receipt only dismisses the deck it was sent from while that deck is showing", async () => {
  const { host, runtime, update } = protocolRoom();
  const original = questionRequest();
  const replacement = questionRequest();
  replacement.questions[0]!.text = "Replacement question";
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = () => receipt.promise;
  await update({ requests: [original] });
  named(currentDeck(host), "Decline").click();
  await update({ requests: [replacement, original] });
  receipt.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(currentDeck(host).textContent).toContain("Replacement question");
  await update({ requests: [original] });
  expect(currentDeck(host).textContent).toContain("Which fruit?");
});

test("a replacement question preserves focus in the composer", async () => {
  const { host, update } = protocolRoom();
  const request = questionRequest();
  await update({ requests: [request] });
  const composer = host.querySelector<HTMLTextAreaElement>("#conversation-message")!;
  composer.focus();
  await update({ requests: [{ ...request, revision: request.revision + 1 }] });
  expect(document.activeElement === composer).toBe(true);
});

test("Peek shows a pending question as text and takes focus to the deck", async () => {
  const { host, update } = protocolRoom();
  const request = questionRequest();
  await update({ requests: [request] });
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.textContent).toContain("Which fruit?");
  expect(peek.textContent).not.toContain("Send answers");
  named(peek, "Open question").click();
  await nextTick();
  expect(host.querySelector('[aria-label="Peek"]')).toBeNull();
  expect(document.activeElement === currentDeck(host)).toBe(true);
});

test("Peek and its row show the same current activity while the room request view catches up", async () => {
  const request = questionRequest();
  const agent = chatAgent("working");
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session,
    { ...agent, value: { ...agent.value, mode: "protocol", activeTurnId: request.turnId } },
  ], (runtime) => {
    runtime.state = { ...runtime.state, activity: [{
      agentId: agent.value.id, turnId: request.turnId,
      startedAt: new Date(Date.now() + 60_000).toISOString(), tool: "Shell",
    }] };
    runtime.watchChat = (target, receive, onWatch) => {
      onWatch?.(id);
      receive({ ...target, type: "chat.view", watchId: id, generation: id, revision: 1, state: "ready",
        status: { value: "waiting_question", source: "protocol", observedAt: stamp },
        requests: [request], activeRequestId: request.id, truncated: false, entries: [] });
      return () => {};
    };
  });
  named(host, "Peek at Workbench").click();
  await nextTick();
  expect(host.querySelector(".row-phrase")?.textContent).toBe("Working 0s · Shell");
  expect(host.querySelector(".peek-status")?.textContent?.trim()).toBe("Working for 0s · Shell");
  expect(host.querySelector(".peek-question")?.textContent).toBe("Which fruit?");
});

test("a typed chat title update renders plain text in the room, sidebar, Peek, sessions list and browser tab", async () => {
  const agent = chatAgent("working");
  let publish!: (state: ClientRuntime["state"]) => void;
  const { host, runtime } = chats("#/chat/" + id, "live", [
    project, worktree, session, { entity: "agent", value: { ...agent.value, mode: "protocol" } }, chatAgent("ready"),
  ], (client) => {
    client.subscribe = (listener) => {
      publish = listener;
      listener(client.state);
      return () => {};
    };
  });
  named(host, "Peek at Workbench").click();
  await nextTick();
  const title = "<em>Plan</em> the launch";
  publish({ ...runtime.state, rows: runtime.state.rows.map((row) => row.entity === "session"
    ? { ...row, value: { ...row.value, title: "<em>Plan</em>\u202e the\u0080 launch" } }
    : row) });
  await nextTick();
  for (const selector of [".room-header h2", ".row-title", ".peek-title"]) {
    const heading = host.querySelector(selector);
    expect(heading?.textContent).toBe(title);
    expect(heading?.querySelector("em")).toBeNull();
  }
  expect(document.title).toBe(title + " | Lanehouse");
  named(host, "Close Peek").click();
  named(host, "Sessions").click();
  await nextTick();
  const list = host.querySelector(".chats-tower .t");
  expect(list?.firstChild?.textContent).toBe(title);
  expect(list?.querySelector("em")).toBeNull();
  unmount?.();
  expect(document.title).toBe("Lanehouse");
});

test("chat titles fall back to the placeholder for control-only typed rows", () => {
  const agent = chatAgent("working");
  const roster = projectChats([project, worktree,
    { entity: "session", value: { ...session.value, title: "\u0080\u202e" } },
    { entity: "agent", value: { ...agent.value, mode: "protocol" } },
  ]);
  expect(roster.chats.get(id)?.title).toBe("Claude chat");
});

test("chat titles keep Lanehouse as the terminal room's browser tab title", () => {
  const agent = chatAgent("working");
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session, agent,
    { entity: "terminal", value: { ...terminal.value, agentId: agent.value.id } },
  ]);
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Workbench");
  expect(document.title).toBe("Lanehouse");
});

test("chat titles in the sessions list use a single line with an ellipsis", async () => {
  const css = await Bun.file(new URL("../src/chats/chats.css", import.meta.url)).text();
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  const title = "W".repeat(60);
  const { host } = chats("#/chat/" + id, "live", [project, worktree,
    { entity: "session", value: { ...session.value, title } }, chatAgent("working"), chatAgent("ready"),
  ]);
  try {
    named(host, "Sessions").click();
    await nextTick();
    const label = host.querySelector(".chats-tower .it .t")!;
    expect(label.firstChild?.textContent).toBe(title);
    const clipping = getComputedStyle(label.querySelector(".session-title") ?? label);
    expect(clipping.whiteSpace).toBe("nowrap");
    expect(clipping.overflow).toBe("hidden");
    expect(clipping.textOverflow).toBe("ellipsis");
  } finally {
    style.remove();
  }
});

test("Peek quotes the first pending question and leaves settled requests out", async () => {
  const { host, update } = protocolRoom();
  const settled = { ...questionRequest(), state: "answered" as const };
  const pending = questionRequest();
  pending.questions[0]!.text = "Current question?";
  await update({ requests: [settled, pending] });
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.querySelector(".peek-question")?.textContent).toBe("Current question?");
  await update({ requests: [settled] });
  expect(peek.querySelector(".peek-question")).toBeNull();
  expect(peek.textContent).not.toContain("Open question");
});

test("Peek retains the selected secondary agent's room question and keeps preview replies scoped to the default agent", async () => {
  const primary = chatAgent("working");
  const secondary = chatAgent("waiting_question");
  const request = questionRequest();
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session,
    { ...primary, value: { ...primary.value, role: "assistant", mode: "protocol" } },
    { ...secondary, value: { ...secondary.value, mode: "protocol" } },
  ], (runtime) => {
    runtime.watchChat = (target, receive) => {
      const selected = target.agentId === secondary.value.id;
      receive({ ...target, type: "chat.view", state: "ready", watchId: id, generation: id, revision: 1,
        status: selected ? secondary.value.status : primary.value.status, truncated: false,
        entries: selected ? [{ id: "private", role: "assistant", text: "Secondary agent reply", streaming: false }] : [],
        context: selected ? { used: 333, limit: 444 } : undefined,
        requests: selected ? [request] : [],
        activeRequestId: selected ? request.id : undefined,
      });
      return () => {};
    };
  });
  named(host, "Sessions").click();
  await nextTick();
  const tower = host.querySelector('[aria-label="Project sessions"]')!;
  named(tower, "reviewerlocal · Waiting for answer").click();
  await nextTick();
  named(tower, "Close sessions").click();
  await nextTick();
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.querySelector(".peek-question")?.textContent).toBe("Which fruit?");
  expect(named(peek, "Open question")).toBeDefined();
  expect(peek.textContent).not.toContain("Secondary agent reply");
  expect(peek.querySelectorAll(".peek-reply")).toHaveLength(0);
});

test("Open question from Peek waits for the room view to finish loading before focusing the deck", async () => {
  const { host, update } = protocolRoom([], "waiting_question");
  await update({ state: "loading" });
  named(host, "Peek at Workbench").click();
  await nextTick();
  named(host.querySelector('[aria-label="Peek"]')!, "Open question").click();
  await nextTick();
  expect(host.querySelector(".question-deck")).toBeNull();
  await update({ requests: [questionRequest()] });
  expect(document.activeElement === currentDeck(host)).toBe(true);
});

test("Peek can reveal the question deck when the same room is showing its shell", async () => {
  const shell = { ...terminal, value: { ...terminal.value, id: crypto.randomUUID(), agentId: undefined, lifecycle: "running" as const } };
  const { host, update } = protocolRoom([shell]);
  await nextTick();
  expect(host.querySelector(".room-terminal")).not.toBeNull();
  await update({ requests: [questionRequest()] });
  named(host, "Peek at Workbench").click();
  await nextTick();
  named(host.querySelector('[aria-label="Peek"]')!, "Open question").click();
  await nextTick();
  const deck = currentDeck(host);
  expect(deck.closest<HTMLElement>(".conversation")?.style.display).not.toBe("none");
  expect(document.activeElement === deck).toBe(true);
});

test("question tool rows render structured outcomes and never expose raw tool input", async () => {
  const { host, update } = protocolRoom();
  const entries: ChatView["entries"] = ["answered", "declined", "cancelled", "ended", "pending"].map((state, index) => ({
    id: `ask-${index}`, role: "tool", text: "raw-input", streaming: false,
    tool: { name: "AskUserQuestion", status: "succeeded", inputSummary: "raw-summary", output: "raw-output" },
    question: { state: state as NonNullable<ChatView["entries"][number]["question"]>["state"], items: [
      { header: "Fruit", text: "Which fruit?", answer: index === 0 ? "<Pear>" : undefined },
      ...(index === 0 ? [{ text: "Which size?", answer: "Skipped" }] : []),
    ] },
  }));
  await update({ entries });
  expect(host.textContent).not.toMatch(/raw-(?:input|summary|output)/);
  expect(host.querySelectorAll(".conversation-work .question-record")).toHaveLength(0);
  for (const text of ["Which fruit?", "<Pear>", "Skipped", "Declined", "Cancelled", "Ended"]) {
    expect(host.querySelector(".conversation-thread")?.textContent).toContain(text);
  }
  expect(host.querySelector(".conversation-thread pear") === null).toBe(true);
});

test("an AskUserQuestion entry without structured question data stays in the tool fold", async () => {
  const { host, update } = protocolRoom();
  await update({ entries: [
    { id: "legacy", role: "tool", text: "Question input", streaming: false,
      tool: { name: "AskUserQuestion", status: "unknown" } },
    { id: "search", role: "tool", text: "", streaming: false, tool: { name: "Search", status: "succeeded" } },
  ] });
  const work = host.querySelector<HTMLDetailsElement>(".conversation-work");
  expect(work?.open).toBe(false);
  expect(work?.querySelector("summary")?.textContent).toContain("2 steps");
  expect(work?.textContent).toContain("AskUserQuestion");
  expect(host.querySelector(".question-record")).toBeNull();
});

test("Peek omits questions from a different room or agent and restores focus when opening the conversation", async () => {
  const { host, update } = protocolRoom();
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  const requests = [questionRequest()];
  await update({ sessionId: secondId, requests });
  expect(peek.querySelector(".peek-question")).toBeNull();
  await update({ agentId: secondId, requests });
  expect(peek.querySelector(".peek-question")).toBeNull();
  expect(peek.textContent).not.toContain("Open question");
  expect(peek.querySelector(".peek-actions .primary")).toBeNull();
  named(peek, "Open").click();
  await nextTick();
  expect(host.querySelector(".chats-peek")).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(".room-header h2"));
});

test("Peek for a different chat omits the open room's reply and context", async () => {
  const { host, update } = protocolRoom([second]);
  await update({
    context: { used: 750, limit: 1000 },
    entries: [{ id: "reply", role: "assistant", text: "The checklist is ready.", at: stamp, streaming: false }],
  });
  named(host, "Peek at Seed catalog").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Workbench");
  expect(peek.querySelector(".peek-title")?.textContent).toBe("Seed catalog");
  expect(peek.querySelectorAll(".peek-quote, .peek-reply")).toHaveLength(0);
});

test("live Peek shows roster metadata, verified empty, escaped reply and history unavailable", async () => {
  const agent = chatAgent("working");
  const target = { agentId: agent.value.id, sessionId: secondId };
  let receive!: (view: ChatPeekView | undefined) => void;
  const { host } = chats("#/", "live", [project, worktree, second,
    { ...agent, value: { ...agent.value, sessionId: secondId, mode: "protocol" } }], (runtime) => {
    runtime.watchPeek = (selected, accept) => {
      expect(selected).toEqual(target);
      receive = accept;
      return () => {};
    };
  });
  named(host, "Peek at Seed catalog").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.textContent).toContain("Seed catalog");
  expect(peek.textContent).toContain("Loading conversation summary…");
  const base = { type: "chat.peek.view" as const, ...target, generation: id, watchId: id, revision: 0 };
  receive({ ...base, state: "ready" });
  await nextTick();
  expect(peek.textContent).toContain("No reply yet");
  const reply = "<img src=x onerror=alert(1)>";
  receive({ ...base, revision: 1, state: "ready", reply: { text: reply, at: stamp }, context: { used: 25, limit: 100 } });
  await nextTick();
  expect(peek.querySelector(".peek-reply p")?.textContent).toBe(reply);
  expect(peek.querySelector("img")).toBeNull();
  receive({ ...base, revision: 2, state: "unavailable", reason: "HISTORY_TIMEOUT" });
  await nextTick();
  expect(peek.textContent).toContain("Conversation summary unavailable.");
  expect(peek.querySelector(".peek-quote, .peek-reply")).toBeNull();
});

test("background Peek shows a waiting protocol agent even when the session lead is working", async () => {
  const waiting = chatAgent("waiting_question");
  const working = chatAgent("working");
  const { host } = protocolRoom([
    second,
    { ...waiting, value: { ...waiting.value, sessionId: secondId, mode: "protocol" } },
    { ...working, value: { ...working.value, sessionId: secondId, role: "lead" } },
  ]);
  named(host, "Peek at Seed catalog").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.querySelector(".peek-status")?.textContent?.trim()).toBe("Asks you a question");
  expect(peek.querySelector(".peek-question")).toBeNull();
  expect(named(peek, "Open question")).toBeDefined();
});

test("phone header controls keep their accessible names and use Lucide icons", () => {
  const viewport = phoneViewport();
  try {
    const { host } = protocolRoom();
    for (const [selector, labels] of [
      [".brand", ["New chat", "Command palette"]],
      [".room-header", ["Projects", "Open terminal", "Sessions"]],
    ] as const) {
      const header = host.querySelector(selector)!;
      for (const label of labels) {
        expect(named(header, label).querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      }
    }
  } finally {
    viewport.mockRestore();
  }
});

const roundButton = (host: Element) => host.querySelector<HTMLButtonElement>(".composer-button")!;
async function until(done: () => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    if (done()) return;
    await Bun.sleep(10);
  }
  throw new Error("The condition did not come true");
}
// Every change of what the button does makes it ignore presses for half a second.
const settledButton = (host: Element) => until(() => !roundButton(host).hasAttribute("aria-disabled"));

function composer(host: HTMLElement) { return host.querySelector<HTMLTextAreaElement>("#conversation-message")!; }

function chatReceipt(commandId: string, receipt: Pick<
  Awaited<ReturnType<ClientRuntime["command"]>>, "status" | "code" | "result" | "detail"
>) {
  return { type: "command.ack" as const, requestId: id, commandId, ...receipt };
}

test("a fresh recovery shows sending until its reserved turn is withdrawn", async () => {
  const { host, runtime, update } = protocolRoom();
  const previous = { id: crypto.randomUUID(), outcome: "failed" as const };
  const freshIntentId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const receipt = Promise.withResolvers<Awaited<ReturnType<ClientRuntime["sendChat"]>["receipt"]>>();
  runtime.sendChat = mock(() => ({ id, receipt: receipt.promise }));
  const recovering = { state: "error" as const, canRecoverFresh: true as const, freshIntentId };
  await update({ ...recovering, turn: previous });
  fill(composer(host), "Start a new conversation");
  key(composer(host), "Enter");
  await nextTick();
  const activity = () => host.querySelector("[data-turn-activity]");
  expect(activity()?.textContent).toContain("Sending…");

  receipt.resolve({ ...chatReceipt(id, { status: "accepted" }), result: { turnId, entryId: id } });
  await update({ ...recovering, turn: { id: turnId, outcome: "running" } });
  expect(activity()?.textContent).toContain("Sending…");
  await update({ ...recovering, turn: previous });
  expect(activity()).toBeNull();
});

test("the composer clears on Send, keeps focus and typed-ahead text, and sends as soon as the turn ends", async () => {
  const { host, runtime, update } = protocolRoom();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const sendChat = mock(() => ({ id, receipt: first.promise }));
  runtime.sendChat = sendChat;
  const input = composer(host);
  fill(input, "Send this");
  await nextTick();
  const send = named(host, "Send") as HTMLButtonElement;
  send.focus();
  send.click();
  await nextTick();
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
  expect(host.querySelector(".conversation-prompt")?.textContent).toBe("Send this");
  expect(host.querySelector(".message-pending")?.textContent).toBe("Pending");
  expect(send.disabled).toBe(true);
  expect((named(host, "Wait for the message to finish sending before dictating.") as HTMLButtonElement).disabled).toBe(true);

  const prompt = { id, text: "Send this", role: "user" as const, streaming: true, turnId: id };
  await update({ entries: [prompt], turn: { id, outcome: "running" }, interrupt: "available" });
  expect(host.querySelectorAll(".conversation-prompt")).toHaveLength(1);
  expect((named(host, "Stop") as HTMLButtonElement).disabled).toBe(false);
  fill(input, "Send this");
  expect(key(input, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
  expect(key(input, "Enter", { isComposing: true }).defaultPrevented).toBe(false);
  key(input, "Enter");
  expect(sendChat).toHaveBeenCalledTimes(1);

  const entries: ChatView["entries"] = [
    { ...prompt, streaming: false },
    { id: "reply", role: "assistant", text: "Reply is visible", streaming: false, turnId: id },
  ];
  await update({ entries, turn: { id, outcome: "running" }, interrupt: "available" });
  expect(input.value).toBe("Send this");
  expect(host.querySelector(".turn-status [role=status]")?.textContent).toBe("Working");
  await update({ entries, turn: { id, outcome: "completed" } });
  expect((named(host, "Dictate") as HTMLButtonElement).disabled).toBe(false);
  key(input, "Enter");
  expect(sendChat).toHaveBeenCalledTimes(2);
  first.resolve(chatReceipt(id, { status: "applied" }));
});

test.each([
  ["failed", { status: "rejected", code: "SESSION_BUSY" }, "Message failed to send."],
  ["busy", { status: "rejected", code: "SESSION_BUSY", detail: "Wait for the current reply to finish." }, "Wait for the current reply to finish."],
  ["not sent", { status: "rejected", code: "FORBIDDEN" }, "Message failed to send."],
  ["unsupported operation", { status: "rejected", code: "UNSUPPORTED_OPERATION" }, "Message failed to send."],
  ["capacity rejection", { status: "rejected", code: "CAPACITY" }, "All chat slots are busy. Try again when another reply finishes."],
  ["sign-in rejection", { status: "rejected", code: "SIGN_IN_REQUIRED" }, "Sign in to send a message. Your draft was kept."],
  ["unconfirmed", { status: "outcome_unknown" }, "Send unconfirmed. Check the conversation before trying again."],
  ["receipt unavailable", { status: "rejected", code: "COMMAND_NOT_FOUND" }, "Send unconfirmed. Check the conversation before trying again."],
  ["disconnected", undefined, "Send unconfirmed. Check the conversation before trying again."],
] as const)("the composer restores a %s send and keeps the newer draft", async (_, outcome, feedback) => {
  const { host, runtime } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await nextTick();
  expect(input.value).toBe("");
  fill(input, "New draft");
  if (outcome) receipt.resolve(chatReceipt(id, outcome));
  else receipt.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  expect(input.value).toBe("New draft\n\nOriginal message");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe(feedback);
  expect(host.querySelector(".message-pending")).toBeNull();
});

test("retrying an unchanged unconfirmed send requires explicit confirmation", async () => {
  const { host, runtime } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retryId = crypto.randomUUID();
  const send = mock(() => ({ id: retryId, receipt: Promise.resolve(chatReceipt(retryId, { status: "applied" })) }))
    .mockImplementationOnce(() => ({ id, receipt: receipt.promise }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, "Keep my message");
  key(input, "Enter");
  receipt.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(true);
  key(input, "Enter");
  expect(send).toHaveBeenCalledTimes(1);
  named(host, "Retry send").click();
  await nextTick();
  expect(host.textContent).toContain("Resending may deliver this message twice.");
  expect(send).toHaveBeenCalledTimes(1);
  named(host, "Cancel retry").click();
  await nextTick();
  expect(host.textContent).not.toContain("Resending may deliver this message twice.");
  named(host, "Retry send").click();
  await nextTick();
  named(host, "Send again").click();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  await Bun.sleep(0);
});

test("editing an unconfirmed draft enables ordinary Send", async () => {
  const { host, runtime } = protocolRoom();
  const send = mock(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  fill(input, "Revised message");
  await nextTick();
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(false);
  key(input, "Enter");
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Revised message" }));
  await Bun.sleep(0);
});

async function unconfirmedComposer(original = "Original message", newer = "New draft") {
  const { host, runtime } = protocolRoom();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retryId = crypto.randomUUID();
  const send = mock((_args: Parameters<ClientRuntime["sendChat"]>[0]) =>
    ({ id: retryId, receipt: Promise.resolve(chatReceipt(retryId, { status: "applied" })) }))
    .mockImplementationOnce(() => ({ id, receipt: first.promise }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, original);
  key(input, "Enter");
  await nextTick();
  fill(input, newer);
  first.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe(newer ? newer + "\n\n" + original : original);
  return { host, input, send };
}

function editComposer(input: HTMLTextAreaElement, inputType: string, start: number, end: number, value: string) {
  input.setSelectionRange(start, end);
  input.dispatchEvent(new window.InputEvent("beforeinput", { bubbles: true, inputType }));
  input.value = value;
  input.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType }));
}

async function expectRetryWarning({ host, input, send }: Awaited<ReturnType<typeof unconfirmedComposer>>) {
  await nextTick();
  const button = named(host, "Send") as HTMLButtonElement;
  key(input, "Enter");
  expect(send).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  button.click();
  expect(send).toHaveBeenCalledTimes(1);
  named(host, "Retry send").click();
  await nextTick();
  expect(host.textContent).toContain("Resending may deliver this message twice.");
  expect(send).toHaveBeenCalledTimes(1);
}

test("deleting the newer draft holds Enter and retry does not revive the draft", async () => {
  const room = await unconfirmedComposer();
  fill(room.input, "Original message");
  await expectRetryWarning(room);
  named(room.host, "Send again").click();
  await nextTick();
  expect(room.send).toHaveBeenCalledTimes(2);
  expect(room.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Original message" }));
  expect(room.input.value).toBe("");
});

test("cutting the selected newer draft holds Enter and retry does not revive the draft", async () => {
  const room = await unconfirmedComposer();
  editComposer(room.input, "deleteByCut", 0, "New draft\n\n".length, "Original message");
  await expectRetryWarning(room);
  named(room.host, "Send again").click();
  await nextTick();
  expect(room.send).toHaveBeenCalledTimes(2);
  expect(room.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Original message" }));
  expect(room.input.value).toBe("");
});

test.each([
  ["a trailing space", " ", "insertText"],
  ["a trailing newline", "\n", "insertLineBreak"],
] as const)("%s after the unconfirmed message still holds Enter", async (_, suffix, inputType) => {
  const room = await unconfirmedComposer("Original message", "");
  const end = room.input.value.length;
  editComposer(room.input, inputType, end, end, "Original message" + suffix);
  await expectRetryWarning(room);
});

test.each([
  ["deleting the newer draft while typing", "Original message", "deleteContentBackward", "New draft\n\n".length, "Original message", true],
  ["cutting the newer draft", "Original message", "deleteByCut", "New draft\n\n".length, "Original message", true],
  ["undo restoring the original", "Original message", "historyUndo", undefined, "Original message", true],
  ["pasting over the whole draft", "Original message", "insertFromPaste", undefined, "Original message", true],
  ["adding leading whitespace", "Original message", "insertFromPaste", undefined, " \nOriginal message", true],
  ["adding trailing whitespace", "Original message", "insertFromPaste", undefined, "Original message\t ", true],
  ["removing whitespace from the original", " \tOriginal message  ", "insertFromPaste", undefined, "Original message", true],
  ["adding punctuation", "Original message", "insertFromPaste", undefined, " Original message! ", false],
] as const)("the unconfirmed send rule applies after %s", async (_, original, inputType, end, edited, held) => {
  const room = await unconfirmedComposer(original);
  if (inputType === "historyUndo") fill(room.input, "Original message!");
  editComposer(room.input, inputType, 0, end ?? room.input.value.length, edited);
  if (held) {
    await expectRetryWarning(room);
  } else {
    await nextTick();
    const button = named(room.host, "Send") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(room.host.textContent).not.toContain("Retry send");
    expect(room.host.textContent).not.toContain("Resending may deliver this message twice.");
    button.click();
    expect(room.send).toHaveBeenCalledTimes(2);
    expect(room.send).toHaveBeenLastCalledWith(expect.objectContaining({ text: edited }));
  }
});

test("typing and deleting an edit keeps the same unconfirmed text gated", async () => {
  const { host, runtime } = protocolRoom();
  const send = mock(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  const sendButton = named(host, "Send") as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);
  fill(input, "Original message!");
  await nextTick();
  expect(sendButton.disabled).toBe(false);
  fill(input, "Original message");
  await nextTick();
  expect(sendButton.disabled).toBe(true);
  sendButton.click();
  key(input, "Enter");
  expect(send).toHaveBeenCalledTimes(1);
  named(host, "Retry send").click();
  await nextTick();
  expect(host.textContent).toContain("Resending may deliver this message twice.");
});

test.each([
  ["a short restore", "Original message"],
  ["an over-limit restore", "a".repeat(16_000)],
] as const)("retry sends only the original from %s and keeps the newer draft", async (_, original) => {
  const { host, runtime } = protocolRoom();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retryId = crypto.randomUUID();
  const send = mock((_args: Parameters<ClientRuntime["sendChat"]>[0]) =>
    ({ id: retryId, receipt: Promise.resolve(chatReceipt(retryId, { status: "applied" })) }))
    .mockImplementationOnce(() => ({ id, receipt: first.promise }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, original);
  key(input, "Enter");
  await nextTick();
  fill(input, "New draft");
  first.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe("New draft\n\n" + original);
  named(host, "Retry send").click();
  await nextTick();
  named(host, "Send again").click();
  await Bun.sleep(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: original }));
  expect(input.value).toBe("New draft");
});

test("retry replaces the transport-lost send ID in tab storage", async () => {
  const { host, runtime } = protocolRoom();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retry = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retryId = crypto.randomUUID();
  runtime.sendChat = mock(() => ({ id: retryId, receipt: retry.promise }))
    .mockImplementationOnce(() => ({ id, receipt: first.promise }));
  runtime.commandStatus = mock(() => new Promise<ReturnType<typeof chatReceipt>>(() => {}));
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  first.reject(new Error("Ack lost"));
  await Bun.sleep(0);
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBe(JSON.stringify([id]));
  named(host, "Retry send").click();
  await nextTick();
  named(host, "Send again").click();
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBe(JSON.stringify([retryId]));
  retry.resolve(chatReceipt(retryId, { status: "applied" }));
  await Bun.sleep(0);
});

test("Retry send is hidden during IME composition", async () => {
  const { host, runtime } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(host.textContent).toContain("Retry send");
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  await nextTick();
  expect(host.textContent).not.toContain("Retry send");
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  await Bun.sleep(0);
  expect(host.textContent).toContain("Retry send");
});

test("a retry confirmation expires when the conversation becomes unavailable", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  named(host, "Retry send").click();
  await nextTick();
  expect(host.textContent).toContain("Resending may deliver this message twice.");
  await update({ state: "loading" });
  expect(host.textContent).not.toContain("Retry send");
  await update({ state: "ready" });
  expect(host.textContent).not.toContain("Resending may deliver this message twice.");
  expect(host.textContent).toContain("Retry send");
});

test("a retry confirmation is consumed before dispatch can reenter the composer", async () => {
  const { host, runtime } = protocolRoom();
  const retryId = crypto.randomUUID();
  let repeatClick = () => {};
  const send = mock(() => {
    repeatClick();
    return { id: retryId, receipt: Promise.resolve(chatReceipt(retryId, { status: "applied" })) };
  }).mockImplementationOnce(() => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  named(host, "Retry send").click();
  await nextTick();
  const confirm = named(host, "Send again");
  repeatClick = () => {
    repeatClick = () => {};
    confirm.dispatchEvent(new window.Event("click", { bubbles: true }));
  };
  confirm.click();
  expect(send).toHaveBeenCalledTimes(2);
  await Bun.sleep(0);
});

test.each([
  [{ status: "applied" }, "Message sent.", "New draft"],
  [{ status: "rejected", code: "UNAVAILABLE" }, "Message failed to send.", "New draft\n\nOriginal message"],
  [{ status: "outcome_unknown" }, "Send unconfirmed. Check the conversation before trying again.", "New draft\n\nOriginal message"],
  [{ status: "rejected", code: "COMMAND_NOT_FOUND" }, "Send unconfirmed. Check the conversation before trying again.", "New draft\n\nOriginal message"],
] as const)("a fresh view reconciles a transport-lost receipt %j", async (outcome, feedback, expected) => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const status = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  runtime.commandStatus = mock(() => status.promise);
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await nextTick();
  fill(input, "New draft");
  runtime.state.connection = "reconnecting";
  receipt.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  expect(runtime.commandStatus).not.toHaveBeenCalled();
  runtime.state.connection = "live";
  await update({ state: "loading" });
  expect(runtime.commandStatus).not.toHaveBeenCalled();
  await update({ turn: { id, outcome: "failed" } });
  await update({ revision: 2, turn: { id, outcome: "failed" } });
  expect(runtime.commandStatus).toHaveBeenCalledTimes(1);
  expect(runtime.commandStatus).toHaveBeenCalledWith(id);
  status.resolve(chatReceipt(id, outcome));
  await Bun.sleep(0);
  expect(input.value).toBe(expected);
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe(feedback);
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBeNull();
});

test("a view that arrives during an accepted receipt check can settle the send", async () => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const status = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  runtime.commandStatus = mock(async () => chatReceipt(id, { status: "applied" }))
    .mockImplementationOnce(() => status.promise);
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  receipt.reject(new Error("Ack lost"));
  await Bun.sleep(0);
  expect(runtime.commandStatus).toHaveBeenCalledTimes(1);
  await update({ turn: { id, outcome: "completed" } });
  expect(runtime.commandStatus).toHaveBeenCalledTimes(1);
  status.resolve(chatReceipt(id, { status: "accepted" }));
  await Bun.sleep(0);
  expect(runtime.commandStatus).toHaveBeenCalledTimes(2);
  expect(input.value).toBe("");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Message sent.");
});

test("a NOT_READY lookup keeps the original receipt recoverable after a state reset", async () => {
  browser.sessionStorage.setItem("lanehouse.pending-chat-sends", JSON.stringify([id]));
  const { host, runtime, update } = protocolRoom();
  const initial = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.commandStatus = mock(async () => chatReceipt(id, { status: "applied" }))
    .mockImplementationOnce(() => initial.promise);
  await update({ turn: { id, outcome: "running" },
    entries: [{ id, turnId: id, role: "user", text: "Recover this message", streaming: true }] });
  runtime.state.connection = "reconnecting";
  initial.resolve(chatReceipt(id, { status: "rejected", code: "NOT_READY" }));
  await Bun.sleep(0);
  expect(composer(host).value).toBe("Recover this message");
  expect(host.querySelector("[data-feedback]")?.getAttribute("data-feedback")).toBe("unconfirmed");
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBe(JSON.stringify([id]));
  runtime.state.connection = "live";
  await update({ turn: { id, outcome: "completed" } });
  await Bun.sleep(0);
  expect(composer(host).value).toBe("");
  expect(host.querySelector("[data-feedback]")?.getAttribute("data-feedback")).toBe("sent");
});

test.each([
  ["removes an untouched restore", undefined, ""],
  ["keeps intentional edits", "Intentional composition", "Intentional composition"],
] as const)("a late confirmation during IME %s", async (_label, edited, expected) => {
  const { host, runtime, update } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(input.value).toBe("Original message");
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  await update({ entries: [{ id, role: "user", text: "Original message", streaming: false }] });
  if (edited) fill(input, edited);
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  await Bun.sleep(0);
  expect(input.value).toBe(expected);
  expect(host.querySelector("[data-feedback]")?.getAttribute("data-feedback")).toBe("sent");
});

test("ending an unchanged composition still lets a later confirmation clear the restore", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await Bun.sleep(0);
  await update({ entries: [{ id, role: "user", text: "Original message", streaming: false }] });
  expect(input.value).toBe("");
});

test("a late confirmation keeps text changed only at composition commit", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await Bun.sleep(0);
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  input.value = "Committed composition";
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await Bun.sleep(0);
  expect(input.value).toBe("Committed composition");
  await update({ entries: [{ id, role: "user", text: "Original message", streaming: false }] });
  expect(input.value).toBe("Committed composition");
});

test("a stopped standalone chat explains the failure in the room and needs you in the sidebar", () => {
  const { value: seed } = chatAgent("ready");
  const agent = { ...seed, mode: "protocol", status: { value: "unknown", source: "lifecycle", reason: "failed", observedAt: stamp } } as const;
  const message = "Claude chat opened in a different folder. Start a new chat to continue.";
  const stopped: ChatView = {
    type: "chat.view", agentId: agent.id, sessionId: id, watchId: id, generation: id, revision: 1,
    state: "error", status: agent.status, message, turn: { id, outcome: "failed" }, truncated: false,
    entries: [{ id, role: "user", text: "Before Claude changed folders", streaming: false }],
  };
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session, { entity: "agent", value: agent }], (runtime) => {
    runtime.watchChat = (_target, receive, onWatch) => {
      onWatch?.(stopped.watchId);
      receive(stopped);
      return () => {};
    };
  });

  expect(host.querySelector(".room-status")?.textContent).toContain("Stopped");
  const row = host.querySelector(`[data-chat-row="${id}"]`);
  expect(phrase(row)).toBe("Stopped");
  expect(row?.getAttribute("aria-description")).toContain("Stopped");
  expect(row?.getAttribute("data-group")).toBe("needs");
  expect(host.querySelector(".home-link [data-needs-count]")?.textContent).toBe("1");
  const explanation = host.querySelector('[role="alert"]');
  expect(explanation?.textContent).toBe(message);
  expect(explanation?.closest(".conversation-thread")).toBeNull();
  expect(host.querySelector(".conversation-thread")?.textContent).toContain("Before Claude changed folders");
  expect((named(host, "Send, nothing written yet") as HTMLButtonElement).disabled).toBe(true);
});

test("a stopped conversation keeps another agent's approval visible in the sidebar", () => {
  const { value: seed } = chatAgent("ready");
  const stopped = { ...seed, mode: "protocol", status: { value: "unknown", source: "lifecycle", reason: "failed", observedAt: stamp } } as const;
  const { host } = chats("#/", "live", [project, worktree, session,
    { entity: "agent", value: stopped }, chatAgent("waiting_approval")]);

  const row = host.querySelector(`[data-chat-row="${id}"]`);
  expect(row?.getAttribute("data-group")).toBe("needs");
  expect(phrase(row)).toBe("Asks for your approval");
});

test("a stopped conversation shows its reset explanation without the generic turn failure", async () => {
  const { host, update } = protocolRoom();
  const message = "The conversation was reset outside this chat. This chat can no longer send messages. Start a new chat to continue.";
  await update({ state: "error", message, turn: { id, outcome: "failed" } });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(host.textContent).not.toContain("The last reply could not finish.");
  expect((named(host, "Send, nothing written yet") as HTMLButtonElement).disabled).toBe(true);
});

test("a recoverable stopped chat explains the reset and offers a fresh session", async () => {
  const { host, update } = protocolRoom();
  const message = "The conversation was reset outside this chat. Start a fresh session to continue here.";
  await update({ state: "error", message, canRecoverFresh: true, turn: { id, outcome: "failed" } });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(named(host, "Start a fresh session")).toBeDefined();
});

test("a conversation error with its own message hides the generic turn failure", async () => {
  const { host, update } = protocolRoom();
  const message = "Claude chat unavailable.";
  await update({ state: "error", message, turn: { id, outcome: "failed" } });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(host.querySelector('[data-turn="failed"]')).toBeNull();
});

test("failure preserves a new IME composition and a restored draft over the input limit", async () => {
  const { host, runtime } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  const original = "a".repeat(16_000);
  fill(input, original);
  key(input, "Enter");
  await nextTick();
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  fill(input, "新");
  receipt.resolve(chatReceipt(id, { status: "rejected" }));
  await Bun.sleep(0);
  expect(input.value).toBe("新");
  input.dispatchEvent(new window.Event("compositionend", { bubbles: true }));
  await Bun.sleep(0);
  expect(input.value).toBe("新\n\n" + original);
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(true);
});

test("Stop before this composer sends restores the draft with stopped feedback", async () => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const turnId = crypto.randomUUID();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  runtime.command = mock(async () => chatReceipt(crypto.randomUUID(), { status: "applied" }));
  const input = composer(host);
  fill(input, "Stop me");
  key(input, "Enter");
  await update({
    entries: [{ id, turnId, role: "user", text: "Stop me", streaming: true }],
    turn: { id: turnId, outcome: "running" }, interrupt: "available",
  });
  await settledButton(host);
  named(host, "Stop").click();
  expect(runtime.command).toHaveBeenCalledWith({
    op: "chat.interrupt", args: { agentId: expect.any(String), generation: id, sessionId: id, turnId, force: false },
  });
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "UNAVAILABLE" }));
  await update({ turn: { id: turnId, outcome: "cancelled" } });
  await Bun.sleep(0);
  expect(input.value).toBe("Stop me");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim())
    .toBe("Stopped before sending. Your message is back in the box.");
});

test.each(["failed", "answered"] as const)("another tab keeps its composer independent when a foreign send is %s", async (outcome) => {
  browser.sessionStorage.setItem("lanehouse.pending-chat-sends", JSON.stringify([crypto.randomUUID()]));
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const status = mock(() => receipt.promise);
  runtime.commandStatus = status;
  const send = mock(() => ({ id: crypto.randomUUID(), receipt: receipt.promise }));
  runtime.sendChat = send;
  const input = composer(host);
  fill(input, "Tab B own draft");
  const prompt = { id, turnId: id, role: "user", text: "Sent from tab A", streaming: true } as const;
  await update({ entries: [prompt], turn: { id, outcome: "running" }, interrupt: "available" });
  expect(host.querySelector(".message-pending")?.textContent).toBe("Pending");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBeUndefined();
  expect(roundButton(host).dataset.mode).toBe("queue");
  expect((named(host, "Stop") as HTMLButtonElement).disabled).toBe(false);
  key(input, "Enter");
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe("Tab B own draft");
  expect(status).not.toHaveBeenCalled();

  const failed = outcome === "failed";
  await update({
    entries: failed ? [] : [{ ...prompt, streaming: false }],
    turn: { id, outcome: failed ? "failed" : "completed" },
  });
  receipt.resolve(chatReceipt(id, { status: failed ? "rejected" : "applied" }));
  await Bun.sleep(0);
  expect(host.querySelector(".message-pending")?.textContent).toBeUndefined();
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBeUndefined();
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(false);
  expect(input.value).toBe("Tab B own draft");
});

test("a fresh session holds sends during another tab's turn and reconciles an unconfirmed retry", async () => {
  const { host, runtime, update, view } = protocolRoom();
  const freshIntentId = crypto.randomUUID();
  const firstId = crypto.randomUUID();
  const retryId = crypto.randomUUID();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const retry = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const send = mock((_args: Parameters<ClientRuntime["sendChat"]>[0]) => ({ id: retryId, receipt: retry.promise }))
    .mockImplementationOnce(() => ({ id: firstId, receipt: first.promise }));
  runtime.sendChat = send;
  runtime.command = mock(async () => chatReceipt(freshIntentId, { status: "applied" }));
  const input = composer(host);
  const foreignTurn = crypto.randomUUID();
  const foreignPrompt = { id: "1:" + crypto.randomUUID(), turnId: foreignTurn, role: "user", text: "From another tab", streaming: true } as const;
  await update({ entries: [foreignPrompt], turn: { id: foreignTurn, outcome: "running" }, interrupt: "available" });
  fill(input, "/clear");
  key(input, "Enter");
  await nextTick();
  expect(roundButton(host).dataset.mode).toBe("queue");
  expect(runtime.command).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe("/clear");

  await update({ entries: [{ ...foreignPrompt, streaming: false }], turn: { id: foreignTurn, outcome: "completed" } });
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(false);
  input.form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await Bun.sleep(0);
  expect(runtime.command).toHaveBeenCalledWith({ op: "chat.fresh_context", args: {
    action: "arm", agentId: view.agentId, sessionId: view.sessionId, generation: view.generation,
  } });
  expect(input.value).toBe("");
  await update({ freshIntentId });
  expect(host.textContent).toContain("Your next message starts a fresh session");

  fill(input, "Start fresh");
  key(input, "Enter");
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Start fresh", freshIntentId }));
  first.resolve(chatReceipt(firstId, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe("Start fresh");
  fill(input, " Start fresh ");
  await expectRetryWarning({ host, input, send });
  named(host, "Send again").click();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Start fresh", freshIntentId }));

  fill(input, "Newer draft");
  retry.resolve(chatReceipt(retryId, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe("Newer draft\n\nStart fresh");
  await update({ generation: crypto.randomUUID(), entries: [
    { id: "2:boundary", role: "session_boundary", text: "New session", streaming: false },
    { id: "2:" + retryId, role: "user", text: "Start fresh", streaming: false },
  ] });
  expect(host.querySelector('[role="separator"][aria-label="New session"]')).not.toBeNull();
  expect(host.textContent).not.toContain("Your next message starts a fresh session");
  expect(input.value).toBe("Newer draft");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Message sent.");
});

test("the sending tab monitors its pending row after reload and restores it if the send fails", async () => {
  browser.sessionStorage.setItem("lanehouse.pending-chat-sends", JSON.stringify([id]));
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const status = mock(() => receipt.promise);
  runtime.commandStatus = status;
  await update({
    turn: { id, outcome: "running" }, interrupt: "available",
    entries: [{ id, turnId: id, role: "user", text: "Recover this", streaming: true }],
  });
  expect(composer(host).value).toBe("");
  expect(host.querySelector(".message-pending")?.textContent).toBe("Pending");
  expect(status).toHaveBeenCalledWith(id);
  expect((named(host, "Stop") as HTMLButtonElement).disabled).toBe(false);
  await update({ turn: { id, outcome: "failed" } });
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "FORBIDDEN" }));
  await Bun.sleep(0);
  expect(composer(host).value).toBe("Recover this");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Message failed to send.");
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBeNull();
});

test("reload can recover a still-pending send after a transport error", async () => {
  const first = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  first.runtime.sendChat = () => ({ id, receipt: receipt.promise });
  fill(composer(first.host), "Still pending");
  key(composer(first.host), "Enter");
  const pending = {
    entries: [{ id, turnId: id, role: "user", text: "Still pending", streaming: true }],
    turn: { id, outcome: "running" },
  } satisfies Partial<ChatView>;
  await first.update(pending);
  receipt.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  expect(composer(first.host).value).toBe("Still pending");

  unmount?.();
  const reloaded = protocolRoom();
  const status = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  reloaded.runtime.commandStatus = mock(() => status.promise);
  await reloaded.update(pending);
  expect(reloaded.runtime.commandStatus).toHaveBeenCalledWith(id);
  await reloaded.update({ turn: { id, outcome: "failed" } });
  status.resolve(chatReceipt(id, { status: "rejected", code: "UNAVAILABLE" }));
  await Bun.sleep(0);
  expect(composer(reloaded.host).value).toBe("Still pending");
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBeNull();
});

test("reload skips restoring a pending prompt cut by the truncated view", async () => {
  browser.sessionStorage.setItem("lanehouse.pending-chat-sends", JSON.stringify([id]));
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const status = mock(() => receipt.promise);
  runtime.commandStatus = status;
  const input = composer(host);
  fill(input, "My new draft");
  await update({
    truncated: true, turn: { id, outcome: "running" },
    entries: [{ id, turnId: id, role: "user", text: "\u0001".repeat(6_000), streaming: true }],
  });
  expect(host.querySelector(".message-pending")?.textContent).toBe("Pending");
  await update({ turn: { id, outcome: "failed" } });
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "UNAVAILABLE" }));
  await Bun.sleep(0);
  expect(input.value.length).toBe("My new draft".length);
  expect(input.value).toBe("My new draft");
  expect(status).not.toHaveBeenCalled();
});

test("an unavailable session store does not prevent sending or restoring an in-memory draft", async () => {
  Object.defineProperty(browser, "sessionStorage", {
    configurable: true,
    get() { throw new DOMException("Storage is blocked", "SecurityError"); },
  });
  try {
    const { host, runtime } = protocolRoom();
    const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
    const sendChat = mock(() => ({ id, receipt: receipt.promise }));
    runtime.sendChat = sendChat;
    const input = composer(host);
    fill(input, "Keep my message");
    key(input, "Enter");
    await nextTick();
    expect(sendChat).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    receipt.resolve(chatReceipt(id, { status: "rejected" }));
    await Bun.sleep(0);
    expect(input.value).toBe("Keep my message");
  } finally {
    Reflect.deleteProperty(browser, "sessionStorage");
  }
});

test("the tab stores only the newest 32 pending command IDs and forgets a confirmed ID", async () => {
  const oldest = Array.from({ length: 32 }, () => crypto.randomUUID());
  browser.sessionStorage.setItem("lanehouse.pending-chat-sends", JSON.stringify(oldest));
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  fill(input, "Do not store this message");
  key(input, "Enter");
  await nextTick();
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBe(JSON.stringify([...oldest.slice(1), id]));
  await update({ entries: [{ id, role: "user", text: "Do not store this message", streaming: false }] });
  receipt.resolve(chatReceipt(id, { status: "applied" }));
  expect(browser.sessionStorage.getItem("lanehouse.pending-chat-sends")).toBe(JSON.stringify(oldest.slice(1)));
});

test.each([
  ["untouched restored text", [], "New draft"],
  ["edited restored text", ["New draft\n\nOriginal with edits"], "New draft\n\nOriginal with edits"],
  ["restored text after an edit to the newer draft", ["Edited draft\n\nOriginal message"], "Edited draft"],
  ["restored text between new edits", ["Edited draft\n\nOriginal message", "Edited draft\n\nOriginal message and more"], "Edited draft and more"],
] as const)("a late echo clears only %s", async (_, edits, expected) => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  fill(input, "Original message");
  key(input, "Enter");
  await nextTick();
  fill(input, "New draft");
  receipt.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe("New draft\n\nOriginal message");
  for (const edit of edits) fill(input, edit);
  await update({ entries: [{ id, role: "user", text: "Original message", streaming: false }] });
  expect(input.value).toBe(expected);
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Message sent.");
});

test("a late echo clears identical text retyped after a send was unconfirmed", async () => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  fill(input, "Type this again");
  key(input, "Enter");
  receipt.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe("Type this again");

  fill(input, "");
  await nextTick();
  fill(input, "Type this again");
  await update({ entries: [{ id, role: "user", text: "Type this again", streaming: false }] });
  expect(input.value).toBe("");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Message sent.");
});

test.each([
  ["an unrelated replacement", "", ["", "concatenate notes"], "concatenate notes"],
  ["an identical newer draft after deleting the restored copy", "cat", ["cat"], "cat"],
  ["another occurrence in the newer draft", "cat notes", ["cat memo\n\ncat"], "cat memo"],
] as const)("a late echo preserves %s", async (_, newer, edits, expected) => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = () => ({ id, receipt: receipt.promise });
  const input = composer(host);
  fill(input, "cat");
  key(input, "Enter");
  await nextTick();
  fill(input, newer);
  receipt.resolve(chatReceipt(id, { status: "outcome_unknown" }));
  await Bun.sleep(0);
  expect(input.value).toBe(newer ? newer + "\n\ncat" : "cat");
  for (const edit of edits) fill(input, edit);
  await update({ entries: [{ id, role: "user", text: "cat", streaming: false }] });
  expect(input.value).toBe(expected);
});

test.each([
  ["a paste before an identical restored word", 0, 0, "cat note cat", "cat note "],
  ["a replacement that shares the restored prefix", 0, 3, "catalog notes", "catalog notes"],
] as const)("a late echo preserves %s", async (_, start, end, edited, expected) => {
  const { host, runtime, update } = protocolRoom();
  runtime.sendChat = () => ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "outcome_unknown" })) });
  const input = composer(host);
  fill(input, "cat");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(input.value).toBe("cat");
  input.setSelectionRange(start, end);
  input.dispatchEvent(new window.InputEvent("beforeinput", { bubbles: true, inputType: "insertFromPaste" }));
  await Promise.resolve();
  fill(input, edited);
  await update({ entries: [{ id, role: "user", text: "cat", streaming: false }] });
  expect(input.value).toBe(expected);
});

test("a late echo ignores stale beforeinput selection after a programmatic draft edit", async () => {
  const runtime = new ClientRuntime({
    origin: browser.location.origin, fetch, openSocket: () => { throw new Error("Unexpected socket"); },
  });
  const draft = reactive<Draft>({
    text: "New draft\n\ncat", feedback: "unconfirmed",
    awaiting: { id, text: "cat", restoredPrevious: "New draft", restoredOffset: "New draft\n\n".length },
  });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("working").value.status, entries: [], truncated: false,
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false }));
  const input = composer(host);
  const end = input.value.length;
  // An uncommitted DOM change makes this selection stale against the model.
  input.value += "!";
  input.setSelectionRange(0, end);
  input.dispatchEvent(new window.InputEvent("beforeinput", { bubbles: true, inputType: "deleteByCut" }));

  draft.text = "Edited draft\n\ncat";
  observeDraft(runtime, draft, { ...view, entries: [{ id, role: "user", text: "cat", streaming: false }] });
  await nextTick();
  expect(input.value).toBe("Edited draft");
});

test("a late echo leaves the draft alone when the tracked span no longer matches", () => {
  const { runtime, view } = protocolRoom();
  const draft: Draft = {
    text: "Note cat", feedback: "unconfirmed",
    awaiting: { id, text: "cat", restoredPrevious: "", restoredOffset: 0 },
  };
  observeDraft(runtime, draft, { ...view, entries: [{ id, role: "user", text: "cat", streaming: false }] });
  expect(draft.text).toBe("Note cat");
  expect(draft.feedback).toBe("sent");
});

test("unmounting during composition releases a deferred restore and lets Enter send again", async () => {
  const { host, runtime } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const sendChat = mock(() => ({ id, receipt: receipt.promise }));
  runtime.sendChat = sendChat;
  const input = composer(host);
  fill(input, "First message");
  key(input, "Enter");
  await nextTick();
  input.dispatchEvent(new window.Event("compositionstart", { bubbles: true }));
  receipt.resolve(chatReceipt(id, { status: "rejected" }));
  await Bun.sleep(0);
  expect(input.value).toBe("");

  async function openChat(chatId: string) {
    browser.history.replaceState(null, "", "#/chat/" + chatId);
    browser.dispatchEvent(new browser.Event("hashchange"));
    await nextTick();
  }
  await openChat(crypto.randomUUID());
  expect(!!composer(host)).toBe(false);
  await openChat(id);
  const remounted = composer(host);
  expect(remounted.value).toBe("First message");
  key(remounted, "Enter");
  expect(sendChat).toHaveBeenCalledTimes(2);
});

test.each(["resolves", "rejects"] as const)("a stale receipt that %s after a view confirmation leaves the new send alone", async (outcome) => {
  const { host, runtime, update } = protocolRoom();
  const first = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const second = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const secondCommandId = crypto.randomUUID();
  runtime.sendChat = mock(() => ({ id: secondCommandId, receipt: second.promise }))
    .mockImplementationOnce(() => ({ id, receipt: first.promise }));
  const input = composer(host);
  fill(input, "First prompt");
  key(input, "Enter");
  await update({ entries: [{ id, role: "user", text: "First prompt", streaming: false }] });
  expect(host.querySelector("[data-feedback]")?.getAttribute("data-feedback")).toBe("sent");
  fill(input, "Second prompt");
  await nextTick();
  key(input, "Enter");
  await nextTick();
  fill(input, "Something else");

  if (outcome === "resolves") first.resolve(chatReceipt(id, { status: "applied" }));
  else first.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  expect(input.value).toBe("Something else");
  expect(host.querySelector("[data-feedback]")?.getAttribute("data-feedback")).toBe("sending");
  expect(host.querySelector('[data-entry-id="' + secondCommandId + '"] .message-pending')?.textContent).toBe("Pending");
  second.resolve(chatReceipt(secondCommandId, { status: "applied" }));
  await Bun.sleep(0);
});

test("a send carries the effort the chat shows: a listed level, else Default", () => {
  const { runtime, view } = protocolRoom();
  const sendChat = mock((_args: { effort: string }) => ({ id, receipt: Promise.withResolvers<ReturnType<typeof chatReceipt>>().promise }));
  runtime.sendChat = sendChat as unknown as typeof runtime.sendChat;
  const sendAt = (settings: ChatSettings, selectedModel?: ChatModel, availableModels = menuModels) => {
    sendMessage(runtime, { text: "Hello" }, { ...view, settings, selectedModel, availableModels });
    return sendChat.mock.calls.at(-1)![0].effort;
  };
  expect(sendAt({ model: "opus", effort: "high" }, menuModels[1])).toBe("high");
  // A saved level the shown model does not list runs as Claude Code's own setting, so it is sent as Default.
  expect(sendAt({ effort: "max" }, { id: "default", label: "Default", effortLevels: ["low"] })).toBe("default");
  // With no model list yet the menu shows Default, and so does the send.
  expect(sendAt({ effort: "high" }, undefined, [])).toBe("default");
  // The listed row stands in for a missing resolved model, as in the menu.
  expect(sendAt({ effort: "high" })).toBe("high");
  expect(sendAt({})).toBe("default");
});

test("the send controller ignores a second submit while its first send is pending", () => {
  const { runtime, view } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const sendChat = mock(() => ({ id, receipt: receipt.promise }));
  runtime.sendChat = sendChat;
  const draft: Draft = { text: "First prompt" };
  sendMessage(runtime, draft, view);
  draft.text = "Second prompt";
  sendMessage(runtime, draft, view);
  expect(sendChat).toHaveBeenCalledTimes(1);
  expect(draft.text).toBe("Second prompt");
});

test("whitespace-only text leaves the Send button disabled", async () => {
  const { host } = protocolRoom();
  fill(composer(host), " \n\t ");
  await nextTick();
  expect((named(host, "Send, nothing written yet") as HTMLButtonElement).disabled).toBe(true);
});

test("resending clears the prior rejection from the composer", async () => {
  const { host, runtime } = protocolRoom();
  const second = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  const secondCommandId = crypto.randomUUID();
  runtime.sendChat = mock(() => ({ id: secondCommandId, receipt: second.promise }))
    .mockImplementationOnce(() => ({
      id, receipt: Promise.resolve(chatReceipt(id, { status: "rejected", code: "CAPACITY" })),
    }));
  const input = composer(host);
  fill(input, "Try again");
  key(input, "Enter");
  await Bun.sleep(0);
  expect(input.value).toBe("Try again");
  expect(host.querySelector("[data-feedback]")?.textContent?.trim())
    .toBe("All chat slots are busy. Try again when another reply finishes.");
  key(input, "Enter");
  await nextTick();
  expect(host.querySelector("[data-feedback]")?.textContent?.trim()).toBe("Sending…");
  second.resolve(chatReceipt(secondCommandId, { status: "applied" }));
  await Bun.sleep(0);
});

test("dictation preserves all of an over-limit restored draft", async () => {
  class Recognition {
    static available = async () => "available";
    processLocally = false;
    onresult?: (event: { results: RecognitionResult[] }) => void;
    onend?: () => void;
    start() { this.onresult?.({ results: [{ isFinal: true, 0: { transcript: "Dictated words" } }] }); }
    stop() { this.onend?.(); }
    abort() {}
  }
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: Recognition });
  try {
    const { host, runtime } = protocolRoom();
    const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
    runtime.sendChat = () => ({ id, receipt: receipt.promise });
    const input = composer(host);
    const original = "a".repeat(16_000);
    fill(input, original);
    key(input, "Enter");
    await nextTick();
    fill(input, "New draft");
    receipt.resolve(chatReceipt(id, { status: "rejected" }));
    await Bun.sleep(0);
    const restored = "New draft\n\n" + original;
    expect(input.value).toBe(restored);
    named(host, "Dictate").click();
    await Bun.sleep(0);
    expect(input.value).toBe(restored + " Dictated words");
    named(host, "Stop dictation").click();
    await nextTick();
    expect(input.value).toBe(restored + " Dictated words");
    expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    const original = originalGlobals.SpeechRecognition;
    if (original) Object.defineProperty(globalThis, "SpeechRecognition", original);
    else Reflect.deleteProperty(globalThis, "SpeechRecognition");
  }
});

test("legacy recovery shows Try again until the restored conversation can take messages", async () => {
  const { host, runtime, update, view } = protocolRoom([], "ready");
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ legacyTerminal: "blocked" });
  expect(host.querySelector("#conversation-message")).toBeNull();
  expect(host.textContent).toContain("could not confirm that this chat’s old terminal stopped");
  named(host, "Try again").click();
  expect(runtime.command).toHaveBeenCalledWith({
    op: "chat.retry_legacy_terminal", args: { sessionId: view.sessionId, agentId: view.agentId },
  });
  await update({ legacyTerminal: "restored" });
  expect(host.textContent).toContain("This chat was in its terminal. It is back here, with everything that was said there.");
  expect(composer(host).disabled).toBe(false);
});

test("the blocked legacy room can close its chat without asking the holder to stop again", async () => {
  const legacy = { ...terminal, value: { ...terminal.value, agentId: undefined, name: "Conversation terminal" } };
  const { host, runtime, update, view } = protocolRoom([legacy], "ready");
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update({ legacyTerminal: "blocked" });
  expect(host.textContent).toContain("End the old terminal’s agent if it’s still running");
  expect(host.textContent).toContain("The agent keeps the saved conversation.");
  named(host, "Close chat").click();
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith({ op: "session.close", args: { sessionId: view.sessionId } });
});

test("a shell that fails to start leaves the chat usable and reports the failure", async () => {
  const failed = { ...terminal, value: { ...terminal.value, id: crypto.randomUUID(), agentId: undefined, name: "Shell",
    lifecycle: "exited" as const, exit: { observedAt: stamp, reason: "start_failed" as const } } };
  const { host } = protocolRoom([failed], "ready");
  expect(host.textContent).toContain("Could not start the shell.");
  expect(composer(host).disabled).toBe(false);
  expect((named(host, "Open terminal") as HTMLButtonElement).disabled).toBe(false);
});

test("the room terminal refreshes its opaque background and ANSI colors with theme and palette", async () => {
  const chats = document.createElement("div");
  chats.className = "chats-view";
  chats.dataset.chatsTheme = "light";
  chats.dataset.chatsPalette = "graphite";
  chats.innerHTML = '<div class="room-terminal-view"><div class="terminal-scroll"><div class="terminal-host"></div></div></div>';
  const host = chats.querySelector<HTMLElement>(".terminal-host")!;
  const css = await Bun.file(new URL("../src/tokens.css", import.meta.url)).text();
  const paletteTokens = css.split('[data-chats-palette]:not([data-chats-palette="graphite"]) {')[1]?.split("}")[0];
  const style = spyOn(globalThis, "getComputedStyle").mockImplementation((element) => {
    const light = chats.dataset.chatsTheme === "light";
    const backgroundColor = !light ? "rgb(0, 0, 0)"
      : element === host.parentElement ? "rgba(24, 24, 27, 0.07)" : "rgb(252, 252, 252)";
    return {
      backgroundColor, color: light ? "#18181b" : "#f5f5f5",
      getPropertyValue: (token: string) => {
        const declaration = new RegExp(`^\\s*${token}: ([^;]+);`, "m");
        const override = chats.dataset.chatsPalette === "teal" ? paletteTokens?.match(declaration)?.[1] : undefined;
        return override ?? css.match(declaration)?.[1] ?? "";
      },
    } as CSSStyleDeclaration;
  });
  const canvas = {
    fillStyle: "",
    base: 0,
    fillRect() {
      const [red = 0, , , alpha = 1] = this.fillStyle.match(/\d+(?:\.\d+)?/g)!.map(Number);
      this.base = red * alpha + this.base * (1 - alpha);
    },
    getImageData() { return { data: new Uint8ClampedArray([this.base, this.base, this.base, 255]) }; },
  };
  const getContext = spyOn(browser.HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(canvas as unknown as ReturnType<typeof browser.HTMLCanvasElement.prototype.getContext>);
  type Renderer = InstanceType<typeof Terminal>;
  let renderer: Renderer | undefined;
  const open = spyOn(Terminal.prototype, "open").mockImplementation(function (this: Renderer) { renderer = this; });
  let surface: Surface | undefined;
  try {
    surface = createTerminalSurface(host, { room: true, input() {}, grid() {}, keyboardHelpId: "help", leaveFocus() {} });
    const light = renderer?.options.theme;
    expect(light?.background).toBe("#ececec");
    chats.dataset.chatsTheme = "dark";
    await browser.happyDOM.whenAsyncComplete();
    const dark = renderer?.options.theme;
    expect(dark?.background).toBe("#000000");
    expect(dark?.yellow).toBe("#e6b566");

    expect(renderer?.options.minimumContrastRatio).toBe(4.5);
    for (const theme of [light!, dark!]) {
      for (const color of ["foreground", "yellow", "brightYellow", "brightBlack"] as const) {
        expect(contrast(theme[color]!, theme.background!), color).toBeGreaterThanOrEqual(4.5);
      }
      for (const color of ["white", "brightWhite"] as const) {
        expect(contrast(theme[color]!, "#000000"), color).toBeGreaterThanOrEqual(10);
      }
      expect(contrast(theme.black!, "#000000")).toBeLessThan(2);
      expect(contrast(theme.brightWhite!, "#000000")).toBeGreaterThan(contrast(theme.white!, "#000000"));
      for (const [normal, bright] of [
        ["black", "brightBlack"], ["red", "brightRed"], ["green", "brightGreen"], ["yellow", "brightYellow"],
        ["blue", "brightBlue"], ["magenta", "brightMagenta"], ["cyan", "brightCyan"], ["white", "brightWhite"],
      ] as const) {
        expect(theme[bright], bright).toMatch(/^#[a-f\d]{6}$/i);
        expect(theme[normal], normal).toMatch(/^#[a-f\d]{6}$/i);
        expect(theme[bright], bright).not.toBe(theme[normal]);
      }
    }

    expect(dark?.blue).toBe("#7ccaeb");
    chats.dataset.chatsPalette = "teal";
    await browser.happyDOM.whenAsyncComplete();
    expect(renderer?.options.theme?.blue).toBe("#8fb8ff");
  } finally {
    surface?.dispose();
    open.mockRestore();
    getContext.mockRestore();
    style.mockRestore();
  }
});

// A Codex lane's room is its terminal: its id and title, the Codex chip, a "Codex asks" strip while it
// waits on you, and Stop lane in the terminal strip. There are no Allow or Deny buttons.
function codexLane(state: "working" | "waiting_on_you") {
  return { entity: "lane", value: { id: crypto.randomUUID(), sessionId: id, projectId: id, worktreeId: id, title: "Holder flake",
    role: "build", provider: "terminal", state, startedAt: stamp } } as Entity;
}

test("a Codex lane's room is its terminal with the Codex chip, Codex asks while it waits, and Stop lane", async () => {
  const lane = codexLane("waiting_on_you");
  const { host, runtime } = chats("#/chat/" + id, "live", [project, session, terminal, lane]);
  const command = mock(async () => ({ type: "command.ack", status: "applied", commandId: id, requestId: id }) as const);
  runtime.command = command;
  const header = host.querySelector(".room-header")!;
  expect(header.querySelector("h2")?.textContent).toBe(`Workbench ${(lane.value as { id: string }).id.slice(0, 8)}`);
  expect(header.querySelector("[data-lane-kind]")?.textContent).toBe("Codex");
  expect(host.querySelector(".codex-asks")?.textContent).toBe("Codex asksAnswer in the terminal below.");
  expect(host.querySelector(".room-terminal")).not.toBeNull();
  expect([...host.querySelectorAll("button")].map((button) => button.textContent?.trim())).not.toContain("Allow once");
  named(host.querySelector(".terminal-strip")!, "Stop lane").click();
  expect(command).toHaveBeenCalledWith({
    op: "terminal.stop", args: { terminalId: terminal.value.id, holderEpoch: terminal.value.holderEpoch },
  });
});

test("a working Codex lane shows no Codex asks strip; a plain terminal keeps Stop terminal and no chip", () => {
  const working = chats("#/chat/" + id, "live", [project, session, terminal, codexLane("working")]).host;
  expect(working.querySelector(".codex-asks")).toBeNull();
  expect(working.querySelector("[data-lane-kind]")?.textContent).toBe("Codex");
  const plain = chats("#/chat/" + id, "live", [project, session, terminal]).host;
  expect(plain.querySelector("[data-lane-kind]")).toBeNull();
  expect(plain.querySelector(".room-lane-id")).toBeNull();
  expect(named(plain.querySelector(".terminal-strip")!, "Stop terminal")).toBeTruthy();
});

test("a lane's row names its agent for a screen reader and says Codex asks for a Codex lane that waits on you", async () => {
  const { rows } = laneRoster();
  const codex = { entity: "lane", value: { id: crypto.randomUUID(), sessionId: second.value.id, projectId: id, worktreeId: id,
    title: "Holder flake", role: "fix", provider: "terminal", state: "waiting_on_you", startedAt: "2026-12-03T12:09:00.000Z" } } as Entity;
  const { host } = chats("#/", "live", [...rows, codex]);
  const row = sideRow(host, "Seed catalog");
  expect(row.getAttribute("data-group")).toBe("needs");
  expect(phrase(row)).toBe("Codex asks · answer in the terminal");
  expect(row.getAttribute("aria-description")).toMatch(/^Lane fix .*Codex asks · answer in the terminal, Codex/u);
  expect(sideRow(host, "Lane · build · peek").getAttribute("aria-description")).toContain("Claude");
});

test.each(["terminal strip", "phone tower"] as const)("Stop terminal works in the %s", async (mode) => {
  const viewport = mode === "phone tower" ? phoneViewport() : undefined;
  try {
    const { host, runtime } = chats("#/chat/" + id, "live", [project, session, terminal]);
    const command = mock(async () => ({
      type: "command.ack", status: "applied", commandId: id, requestId: id,
    }) as const);
    runtime.command = command;
    if (mode === "phone tower") {
      named(host, "Sessions").click();
      await nextTick();
      expect(host.querySelector('[aria-label="Project sessions"]')).not.toBeNull();
    }
    const actions = host.querySelector(mode === "phone tower" ? ".room-header" : ".terminal-strip")!;
    named(actions, "Stop terminal").click();
    expect(command).toHaveBeenCalledWith({
      op: "terminal.stop", args: { terminalId: terminal.value.id, holderEpoch: terminal.value.holderEpoch },
    });
  } finally {
    viewport?.mockRestore();
  }
});

test("native message copy preserves the selection and Copy Markdown copies the reply", async () => {
  const { host, update } = protocolRoom();
  await update({ entries: [
    { id: "prompt", role: "user", text: "Whole user message", streaming: false },
    { id: "reply", role: "assistant", text: "**Whole reply**", streaming: false },
  ] });
  const writeText = spyOn(browser.navigator.clipboard, "writeText").mockResolvedValue(undefined);
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: browser.navigator });
  try {
    for (const selector of [".conversation-prompt", ".conversation-markdown strong"]) {
      const event = new window.Event("copy", { bubbles: true, cancelable: true });
      host.querySelector(selector)!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(writeText).not.toHaveBeenCalled();
    named(host, "Copy Markdown").click();
    expect(writeText.mock.calls).toEqual([["**Whole reply**"]]);
  } finally {
    Object.defineProperty(globalThis, "navigator", originalGlobals.navigator!);
    writeText.mockRestore();
  }
});

// A not-sent or never-started turn already ends in its own notice; the generic banner would contradict it.
test("the failed-reply banner shows under a failed reply but not under a failed turn's own notice", async () => {
  const { host, update } = protocolRoom();
  const turnId = crypto.randomUUID();
  const prompt = { id: "prompt", role: "user", text: "Check the route", streaming: false, at: stamp, turnId } as const;
  await update({ entries: [prompt, { id: "reply", role: "assistant", text: "Partial", streaming: false, at: stamp, turnId }],
    turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent?.trim()).toBe("The last reply could not finish.");
  const notSent = "Not sent: Claude's prompt check stopped this message before it reached the model. Your draft was kept.";
  await update({ entries: [{ id: "notice", role: "notice", text: notSent, streaming: false, at: stamp, turnId }],
    turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent).toBeUndefined();
  expect(host.querySelector(".conversation-banner")?.textContent).toBe(notSent);
  // A tool-denial notice is not the turn's end; the API failure after it still shows.
  const denial = "This approval is unavailable. Switch to Full access before retrying.";
  await update({ entries: [prompt, { id: "denial", role: "notice", text: denial, streaming: false, at: stamp, turnId }],
    turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent?.trim()).toBe("The last reply could not finish.");
  // Another of the turn's own end-of-turn notices hides it, but the same notice from an earlier turn does not.
  const unconfirmed = "Claude did not confirm this message within 15 seconds. It may not have been sent. Send it again to retry.";
  await update({ entries: [prompt, { id: "late", role: "notice", text: unconfirmed, streaming: false, at: stamp, turnId }],
    turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent).toBeUndefined();
  await update({ entries: [prompt, { id: "late", role: "notice", text: unconfirmed, streaming: false, at: stamp, turnId: crypto.randomUUID() }],
    turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent?.trim()).toBe("The last reply could not finish.");
});

test("tool groups keep both user choices and row details when tools arrive and history is prepended", async () => {
  const { host, runtime, update } = protocolRoom();
  const tool = (toolId: string, streaming: boolean) => ({
    id: toolId, turnId: id, role: "tool" as const, streaming, text: "",
    tool: { name: toolId, status: streaming ? "running" as const : "succeeded" as const, output: "Tool output" },
  });
  const first = tool("Read", false);
  const next = tool("Search", true);
  const history = { revision: id, before: "before-tools" };
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work")!;
  const row = () => group().querySelector<HTMLDetailsElement>(".conversation-tool")!;
  const summary = () => group().querySelector("summary")!;
  const rowSummary = () => row().querySelector("summary")!;
  await update({ history, entries: [first] });
  expect(group().open).toBe(false);
  summary().click();
  rowSummary().click();
  await nextTick();
  expect(group().open).toBe(true);
  expect(row().querySelector("pre")?.textContent).toBe("Tool output");

  await update({ history, entries: [first, next] });
  expect(group().open).toBe(true);
  expect(group().textContent).toContain("Search");
  expect(row().open).toBe(true);
  await update({ history, entries: [first, tool("Search", false)] });
  expect(group().open).toBe(true);
  expect(summary().getAttribute("aria-expanded")).toBe("true");
  expect(rowSummary().getAttribute("aria-expanded")).toBe("true");

  runtime.readChatPage = async (watchId, before) => ({
    type: "chat.page", agentId: id, sessionId: id, watchId, before, gap: false,
    history: { revision: id }, entries: [tool("Earlier", false)],
  });
  named(host, "Load older messages").click();
  await Promise.resolve();
  await nextTick();
  expect(group().textContent).toContain("3 steps");
  expect(group().open).toBe(true);
  const retainedRow = [...group().querySelectorAll<HTMLDetailsElement>(".conversation-tool")]
    .find((details) => details.querySelector("strong")?.textContent === "Read");
  expect(retainedRow?.open).toBe(true);

  summary().click();
  await update({ entries: [first, next, tool("Write", true)] });
  expect(group().open).toBe(false);
  expect(summary().getAttribute("aria-expanded")).toBe("false");
});

// A long reply folded the moment it ended, while the reader was still in it.
test("the newest long reply stays open when it ends and after the next message; an older one opens folded", async () => {
  const { host, update } = protocolRoom();
  const text = "Start " + "word ".repeat(400) + "the end";
  const reply = (name: string, streaming = false) => ({ id: name, turnId: id, role: "assistant" as const, text: `${name} ${text}`, streaming });
  const prompt = (name: string) => ({ id: name, role: "user" as const, text: name, streaming: false });
  const shows = (name: string) => host.querySelector(`[data-entry-id="${name}"]`)!.textContent!.includes("the end");
  const old = [prompt("p1"), reply("r1"), prompt("p2")];
  await update({ turn: { id, outcome: "running" }, entries: [...old, reply("r2", true)] });
  expect([shows("r1"), shows("r2")]).toEqual([false, true]);
  await update({ turn: { id, outcome: "completed" }, entries: [...old, reply("r2")] });
  expect([shows("r1"), shows("r2")]).toEqual([false, true]);
  await update({ turn: { id, outcome: "completed" }, entries: [...old, reply("r2"), prompt("p3")] });
  expect([shows("r1"), shows("r2")]).toEqual([false, true]);
  named(host, "Read full reply").click();
  await nextTick();
  expect(shows("r1")).toBe(true);
  // The reader can still fold any of them.
  [...host.querySelectorAll<HTMLButtonElement>('[data-entry-id="r2"] button')].find((button) => button.textContent === "Show less")!.click();
  await nextTick();
  expect(shows("r2")).toBe(false);
});

// A finished group says how long it took, from its first step to what came next.
test("a finished group of steps says how long it worked", async () => {
  const { host, update } = protocolRoom();
  const at = (seconds: number) => new Date(Date.parse(stamp) + seconds * 1_000).toISOString();
  const step = (name: string, seconds?: number, status: "running" | "succeeded" | "failed" = "succeeded") => ({ id: name, turnId: id, role: "tool" as const,
    text: "", streaming: status === "running", at: seconds === undefined ? undefined : at(seconds), tool: { name, status } });
  const reply = (seconds: number) => ({ id: "reply", turnId: id, role: "assistant" as const, text: "Done", streaming: false, at: at(seconds) });
  const label = () => host.querySelector(".work-summary")?.textContent?.replace(/\s+/g, " ").trim();
  const done = { turn: { id, outcome: "completed" as const } };

  await update({ turn: { id, outcome: "running" }, entries: [step("Read", 0), step("Edit", 5, "running")] });
  expect(label()).toBe("2 steps");
  await update({ ...done, entries: [step("Read", 0), step("Edit", 5), reply(42)] });
  expect(label()).toBe("Worked for 42 s · 2 steps");
  await update({ ...done, entries: [step("Read", 0), step("Edit", 5, "failed"), reply(140)] });
  expect(label()).toBe("Worked for 2 min · 2 steps · 1 failed");
  await update({ ...done, entries: [step("Read", 0), reply(3_900)] });
  expect(label()).toBe("Worked for 1 h 5 min · 1 step");
  // The next message of the user can come much later, so it does not count.
  await update({ ...done, entries: [step("Read", 0), step("Edit", 5), { id: "next", role: "user", text: "Next", streaming: false, at: at(9_000) }] });
  expect(label()).toBe("Worked for 5 s · 2 steps");
  await update({ ...done, entries: [step("Read"), reply(42)] });
  expect(label()).toBe("1 step");
});

test("intermediate steps show a quiet action summary and closed details show the failure reason", async () => {
  const { host, update } = protocolRoom();
  const entries: ChatView["entries"] = [
    { id: "command", turnId: id, role: "tool", text: "", streaming: false, at: stamp,
      tool: { name: "Bash", action: "run", description: "Check the calculation", command: "check totals", status: "failed",
        failure: { kind: "exit", reason: "Exit code 1: Different totals" }, output: "Different totals" } },
    { id: "edit", turnId: id, role: "tool", text: "", streaming: false, at: stamp,
      tool: { name: "Edit", action: "edit", description: "Update the calculation", status: "succeeded", fileCount: 3 } },
    { id: "reply", turnId: id, role: "assistant", text: "Keep going.", streaming: false, at: stamp },
  ];
  await update({ turn: { id, outcome: "running" }, entries });
  const group = host.querySelector<HTMLDetailsElement>(".conversation-work")!;
  const groupSummary = group.querySelector<HTMLElement>(".work-summary")!;
  expect(groupSummary.textContent?.replace(/\s+/gu, " ").trim()).toBe("Ran 1 command, edited 3 files · 1 failed");
  expect(group.open).toBe(false);
  groupSummary.click();
  await nextTick();
  const row = group.querySelector<HTMLDetailsElement>(".conversation-tool")!;
  expect(row.open).toBe(false);
  expect(row.querySelector("summary")?.textContent).toContain("Exit code 1: Different totals");
  expect(row.querySelector("summary")?.textContent).not.toContain("check totals");
  row.querySelector("summary")!.click();
  await nextTick();
  expect(row.open).toBe(true);
  expect(row.textContent).toContain("check totals");
});

test("untouched tool groups follow the streaming default", async () => {
  const { host, update } = protocolRoom();
  const entry = { id: "tool", turnId: id, role: "tool" as const, text: "Tool input", streaming: true };
  await update({ entries: [entry] });
  expect(host.querySelector<HTMLDetailsElement>(".conversation-work")?.open).toBe(true);
  await update({ entries: [{ ...entry, streaming: false }] });
  expect(host.querySelector<HTMLDetailsElement>(".conversation-work")?.open).toBe(false);
  expect(host.querySelector<HTMLDetailsElement>(".conversation-tool")?.open).toBe(false);
});

// A tool added to a closed group is never seen entering, so it must not enter when the group opens later.
test("a tool added to a closed work group is not left fresh", async () => {
  // happy-dom has no layout; the fresh-row rule treats a thread with no boxes as hidden.
  const rects = HTMLElement.prototype.getClientRects;
  HTMLElement.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList; };
  try {
    const { host, update } = protocolRoom();
    const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work")!;
    const read = (n: number, streaming: boolean) => ({ id: "tool-" + n, turnId: id, role: "tool" as const, text: "Read " + n, streaming });
    const running = { id, outcome: "running" as const };
    await update({ turn: running, entries: [read(1, true)] });
    expect(group().open).toBe(true);
    group().querySelector("summary")!.click();
    await nextTick();
    expect(group().open).toBe(false);
    await update({ turn: running, entries: [read(1, false), read(2, true)] });
    expect(group().open).toBe(false);
    expect(host.querySelector('[data-fresh-id="tool-2"]')).toBeNull();
    group().querySelector("summary")!.click();
    await nextTick();
    expect(group().open).toBe(true);
    expect(host.querySelector('[data-fresh-id="tool-2"]')).toBeNull();
    // An open group still lets a new tool fade in.
    await update({ turn: running, entries: [read(1, false), read(2, false), read(3, true)] });
    expect(host.querySelector('[data-fresh-id="tool-3"]')?.getAttribute("data-enter")).toBe("fade");
  } finally {
    HTMLElement.prototype.getClientRects = rects;
  }
});

// A run of tools in one running turn kept closing the group between tools, so it flickered.
test("an untouched tool group stays open between tools while its turn runs and closes once when it ends", async () => {
  const { host, update } = protocolRoom();
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work");
  const read = (n: number, streaming: boolean) => ({ id: "tool-" + n, turnId: id, role: "tool" as const, text: "Read " + n, streaming });
  const running = { id, outcome: "running" as const };
  await update({ turn: running, entries: [read(1, true)] });
  expect(group()?.open).toBe(true);
  await update({ turn: running, entries: [read(1, false)] });
  expect(group()?.open).toBe(true);
  await update({ turn: running, entries: [read(1, false), read(2, true)] });
  expect(group()?.open).toBe(true);
  await update({ turn: running, entries: [read(1, false), read(2, false)] });
  expect(group()?.open).toBe(true);
  await update({ turn: { id, outcome: "completed" as const }, entries: [read(1, false), read(2, false)] });
  expect(group()?.open).toBe(false);
});

// History can replace a live tool's turn ID while the turn still runs; the untouched group must not close.
test("an untouched tool group stays open when history replaces the live turn ID while the turn runs", async () => {
  const { host, update } = protocolRoom();
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work");
  const tool = { id: "toolu_live", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  const running = { id, outcome: "running" as const };
  await update({ turn: running, entries: [tool] });
  expect(group()?.open).toBe(true);
  await update({ turn: running, entries: [{ ...tool, turnId: crypto.randomUUID() }] });
  expect(group()?.open).toBe(true);
  await update({ turn: { id, outcome: "completed" as const }, entries: [{ ...tool, turnId: crypto.randomUUID() }] });
  expect(group()?.open).toBe(false);
});

// The runtime keeps the last chat view while the socket is down (disconnect() and state.reset keep the
// roster's rows and only replace the watch ID), so a turn that ended on the server still reads as running here.
function droppedConnection(room: ReturnType<typeof protocolRoom>) {
  const rows = room.runtime.state.rows;
  const publish = (connection: ClientRuntime["state"]["connection"]) => {
    (room.runtime as unknown as { publish(state: typeof connection, kept: typeof rows): void }).publish(connection, rows);
    return nextTick();
  };
  return {
    async drop() {
      room.replaceWatch(crypto.randomUUID());
      await publish("reconnecting");
    },
    unreachable: () => publish("unreachable"),
    live: () => publish("live"),
  };
}

function shown(node: Element | null | undefined) {
  for (let at = node; at; at = at.parentElement) if ((at as HTMLElement).style?.display === "none") return false;
  return !!node;
}

test("an untouched tool group does not stay open on a stale running view while the connection is down", async () => {
  const room = protocolRoom();
  const { host, update } = room;
  const connection = droppedConnection(room);
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work");
  const tool = { id: "toolu_live", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  await update({ turn: { id, outcome: "running" }, entries: [tool] });
  expect(group()?.open).toBe(true);

  await connection.drop();
  expect(host.querySelector('[data-connection="reconnecting"]')?.textContent?.trim()).toBe("Reconnecting");
  expect(host.textContent).toContain("Waiting for the server…");
  expect(shown(group())).toBe(true);
  expect(group()?.open).toBe(false);
  expect(group()?.querySelector("summary")?.getAttribute("aria-expanded")).toBe("false");
  await connection.unreachable();
  expect(shown(group())).toBe(true);
  expect(group()?.open).toBe(false);

  await connection.live();
  await update({ watchId: crypto.randomUUID(), revision: 2, turn: { id, outcome: "completed" }, entries: [tool] });
  expect(host.querySelector(".connection")).toBeNull();
  expect(group()?.open).toBe(false);
});

test("a resynced view whose turn still runs opens an untouched tool group again", async () => {
  const room = protocolRoom();
  const connection = droppedConnection(room);
  const group = () => room.host.querySelector<HTMLDetailsElement>(".conversation-work");
  const tool = { id: "toolu_live", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  const running = { id, outcome: "running" as const };
  await room.update({ turn: running, entries: [tool] });
  await connection.drop();
  expect(group()?.open).toBe(false);
  await connection.live();
  await room.update({ watchId: crypto.randomUUID(), revision: 2, turn: running, entries: [tool, { ...tool, id: "toolu_next" }] });
  expect(group()?.textContent).toContain("2 steps");
  expect(group()?.open).toBe(true);
});

test("a tool group the user opened stays open while the connection is down and after resync", async () => {
  const room = protocolRoom();
  const connection = droppedConnection(room);
  const group = () => room.host.querySelector<HTMLDetailsElement>(".conversation-work")!;
  const tool = { id: "toolu_live", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  await room.update({ turn: { id, outcome: "running" }, entries: [tool] });
  group().querySelector("summary")!.click();
  await nextTick();
  expect(group().open).toBe(false);
  group().querySelector("summary")!.click();
  await nextTick();
  expect(group().open).toBe(true);

  await connection.drop();
  expect(group().open).toBe(true);
  await connection.unreachable();
  expect(group().open).toBe(true);
  await connection.live();
  await room.update({ watchId: crypto.randomUUID(), revision: 2, turn: { id, outcome: "completed" }, entries: [tool] });
  expect(group().open).toBe(true);
  expect(group().querySelector("summary")?.getAttribute("aria-expanded")).toBe("true");
});

test("an open tool group stays open when history replaces the live turn ID", async () => {
  const { host, update } = protocolRoom();
  const tool = { id: "toolu_1", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  await update({ entries: [tool] });
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work")!;
  group().querySelector("summary")!.click();
  await nextTick();
  expect(group().open).toBe(true);

  await update({ entries: [{ ...tool, turnId: crypto.randomUUID() }] });
  expect(group().open).toBe(true);
  expect(group().querySelector("summary")?.getAttribute("aria-expanded")).toBe("true");
});

test("a later tool keeps the group choice after the original anchor is trimmed", async () => {
  const { host, update } = protocolRoom();
  const first = { id: "first-tool", turnId: id, role: "tool" as const, text: "Read file", streaming: false };
  const second = { ...first, id: "second-tool" };
  const group = () => host.querySelector<HTMLDetailsElement>(".conversation-work")!;
  await update({ entries: [first] });
  group().querySelector("summary")!.click();
  await update({ entries: [first, second] });
  await update({ entries: [second] });
  expect(group().closest("[data-entry-id]")?.getAttribute("data-entry-id")).toBe(second.id);
  expect(group().open).toBe(true);
});

test("the thread and composer render streamed roles, tool details and turn states", async () => {
  const { host, runtime, update } = protocolRoom();
  const turnId = crypto.randomUUID();
  const entries: ChatView["entries"] = [
    { id: "prompt", role: "user", text: "Check the route", streaming: true, at: stamp, turnId },
    { id: "tool", role: "tool", text: "", streaming: true, at: stamp, turnId,
      tool: { name: "Read", status: "running", inputSummary: "src/routes.ts" } },
    { id: "reply", role: "assistant", text: "**Reply**", streaming: false, at: stamp, turnId },
  ];
  await update({ entries, turn: { id: turnId, outcome: "running" }, interrupt: "available" });
  expect(host.querySelector('[data-role="user"] .conversation-prompt')?.textContent).toBe("Check the route");
  expect(host.querySelector('[data-role="user"] .message-pending')?.textContent).toBe("Pending");
  expect(host.querySelector('[data-role="assistant"] .conversation-markdown strong')?.textContent).toBe("Reply");
  expect(named(host, "Copy Markdown").querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  const tool = host.querySelector('[data-role="tool"] .conversation-tool')!;
  expect(tool.textContent).toContain("src/routes.ts");
  expect(tool.querySelector('.tool-icon[data-lamp-status="working"][aria-hidden="true"]')).not.toBeNull();
  expect(tool.querySelector("time")?.dateTime).toBe(stamp);
  expect(host.querySelector(".turn-status [role=status]")?.textContent).toBe("Sending…");
  const stop = named(host, "Stop") as HTMLButtonElement;
  expect(stop.disabled).toBe(false);
  expect(stop.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  const command = mock(async () => ({
    type: "command.ack", status: "applied", commandId: id, requestId: id,
  }) as const);
  runtime.command = command;
  await settledButton(host);
  stop.focus();
  stop.click();
  expect(document.activeElement?.id).toBe("conversation-message");
  expect(command).toHaveBeenCalledWith({
    op: "chat.interrupt", args: { sessionId: id, agentId: expect.any(String), generation: id, turnId, force: false },
  });
  await update({ entries, turn: { id: turnId, outcome: "running" }, interrupt: "stopping" });
  expect((named(host, "Stopping") as HTMLButtonElement).disabled).toBe(true);

  await update({ entries, turn: { id: turnId, outcome: "failed" } });
  expect(host.querySelector('[data-turn="failed"]')?.textContent?.trim()).toBe("The last reply could not finish.");
  const send = named(host, "Send, nothing written yet") as HTMLButtonElement;
  expect(send.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(send.disabled).toBe(true);
  const input = host.querySelector<HTMLTextAreaElement>("#conversation-message")!;
  input.value = "Retry";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await nextTick();
  expect(send.disabled).toBe(false);
  expect(key(input, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
  expect(key(input, "Enter", { isComposing: true }).defaultPrevented).toBe(false);
  expect(key(input, "Enter", { repeat: true }).defaultPrevented).toBe(true);
  expect(command).toHaveBeenCalledTimes(1);
  const sendChat = mock((_args: Parameters<ClientRuntime["sendChat"]>[0]) => ({ id, receipt: Promise.resolve({
    type: "command.ack", status: "applied", commandId: id, requestId: id,
  } as const) }));
  runtime.sendChat = sendChat;
  // Enter is held for a moment after the Stop above.
  await until(() => { expect(key(input, "Enter").defaultPrevented).toBe(true); return sendChat.mock.calls.length > 0; });
  expect(sendChat).toHaveBeenCalledTimes(1);
  input.value = "";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await nextTick();
  expect(send.disabled).toBe(true);
  input.value = "Send with the button";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await nextTick();
  await settledButton(host);
  send.click();
  expect(sendChat.mock.calls).toEqual([
    [expect.objectContaining({ text: "Retry" })],
    [expect.objectContaining({ text: "Send with the button" })],
  ]);
});

test.each([
  ["Read", "file-text"], ["File", "file-text"], ["fIlErEaD", "file-text"], ["Read_File", "file-text"],
  ["Edit", "pencil"], ["WRITE", "pencil"], ["Shell", "terminal"], ["Bash", "terminal"], ["Terminal", "terminal"],
  ["Search", "search"], ["Grep", "search"], ["Glob", "search"], ["Custom", "wrench"],
])("tool %s has the %s icon", (name, icon) => {
  const host = mount(() => h(ToolRow, { entry: {
    id: "tool", role: "tool", text: "", streaming: false, tool: { name, status: "succeeded" },
  } }));
  expect(host.querySelector(`.tool-icon.lucide-${icon}`)).not.toBeNull();
});

test("a tool row without metadata keeps its result and has no label", () => {
  const host = mount(() => h(ToolRow, { entry: {
    id: "tool", role: "tool", text: "Saved tool text", streaming: false,
  } }));
  expect(host.querySelector("summary")?.textContent?.trim()).toBe("");
  expect(host.querySelector("pre")?.textContent).toBe("Saved tool text");
  expect(host.querySelector(".tool-icon.lucide-wrench")).not.toBeNull();
});

test.each([
  ["Agent", "running", "Guide runtime architecture analysis", "Running"],
  ["Agent", "failed", "Guide timeline analysis", "Failed"],
  ["Task", "succeeded", "Legacy research", "Succeeded"],
  ["Agent", "running", undefined, "Running"],
] as const)("%s row in %s state shows the description in plain text and keeps its details", (name, status, description, label) => {
  const text = JSON.stringify({ description, subagent_type: "explore", prompt: "Review the source" });
  const output = status === "failed" ? "Could not complete the analysis" : undefined;
  const host = mount(() => h(ToolRow, { entry: {
    id: "tool", role: "tool", text, streaming: status === "running",
    tool: { name, status, inputSummary: description, output },
  } }));
  const summary = host.querySelector("summary");
  expect(summary?.querySelector(".tool-description")?.textContent).toBe(description ? `${name} · ${description}` : name);
  expect(summary?.querySelector("code")).toBeNull();
  expect(summary?.querySelector(".tool-status")?.textContent).toBe(label);
  expect(host.querySelector("details")?.open).toBe(false);
  expect([...host.querySelectorAll("pre")].map(({ textContent }) => textContent)).toEqual(output ? [text, output] : [text]);
});

test("an Agent approval row keeps its plain description and decision status", () => {
  const description = "Guide runtime analysis";
  const host = mount(() => h(ToolRow, { entry: {
    id: "tool", role: "tool", text: "", streaming: false,
    tool: { name: "Agent", status: "failed", inputSummary: description, output: "Permission denied" },
    approval: { tool: "Agent", state: "denied", summary: description },
  } }));
  expect(host.querySelector(".tool-description")?.textContent).toBe("Agent · Guide runtime analysis");
  expect(host.querySelector("summary code")).toBeNull();
  expect(host.querySelector("[data-approval-state]")?.textContent).toBe("Denied");
  expect(host.querySelector("[data-tool-status]")?.textContent).toBe("Failed");
  expect(host.querySelector("pre")?.textContent).toBe("Permission denied");
});

test("the list brand and search have named icons, and each project folds on its own", async () => {
  const studio: Entity = { entity: "project", value: { id: crypto.randomUUID(), root: "/tmp/studio" } };
  const other: Entity = { entity: "session", value: { ...session.value, id: crypto.randomUUID(), projectId: studio.value.id, title: "Other work" } };
  const { host } = chats("#/", "live", [project, worktree, session, studio, other]);
  const list = host.querySelector('[aria-label="Projects and chats"]')!;
  const brand = list.querySelector(".brand")!;
  expect([...brand.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")))
    .toEqual(["New chat", "Command palette", "Collapse projects"]);
  expect(brand.querySelectorAll('button svg[aria-hidden="true"]')).toHaveLength(3);
  expect(list.querySelector('.chat-search svg[aria-hidden="true"]')).not.toBeNull();
  expect(list.querySelector('.chat-search input[aria-label="Search chats"]')).not.toBeNull();

  const fold = projectFold(host);
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(sideTitles(host)).toEqual(["Workbench", "Other work"]);
  fold.click();
  await nextTick();
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  const body = document.getElementById(fold.getAttribute("aria-controls")!)!;
  expect(body.hidden).toBe(true);
  expect(sideTitles(host)).toEqual(["Other work"]);
  // It is remembered for that project only.
  const again = chats("#/", "live", [project, worktree, session, studio, other]).host;
  expect(projectFold(again).getAttribute("aria-expanded")).toBe("false");
  expect(projectFold(again, "studio").getAttribute("aria-expanded")).toBe("true");
});

test("a folded project shows its most urgent chat and how many are like it", async () => {
  const { rows } = laneRoster();
  const { host } = chats("#/", "live", rows);
  expect(projectName(host).querySelector(".project-summary")).toBeNull();
  projectFold(host).click();
  await nextTick();
  const summary = projectName(host).querySelector<HTMLElement>(".project-summary")!;
  expect(summary.dataset.summary).toBe("needs");
  expect(summary.textContent?.trim()).toBe("1");
  expect(projectName(host).title).toContain("Lane · fix · unread: NEEDS_CONTEXT need a decision on the test plan");
  const calm = chats("#/", "live", rows.filter((row) => !(row.entity === "lane" && row.value.state === "reported"))).host;
  expect(projectName(calm).querySelector<HTMLElement>(".project-summary")?.dataset.summary).toBe("working");
});

test("Home's number, the rows and the project's description come from the roster", async () => {
  const otherId = crypto.randomUUID();
  const otherProject: Entity = { entity: "project", value: { id: otherId, root: "/tmp/studio" } };
  const ready: Entity = { entity: "session", value: {
    ...session.value, id: crypto.randomUUID(), projectId: otherId, title: "Idle shell",
  } };
  const working = chatAgent("working");
  const needs = chatAgent("waiting_approval");
  const { host } = chats("#/", "live", [
    project, otherProject, session, second, ready, terminal, working, needs,
    { entity: "agent", value: { ...working.value, id: crypto.randomUUID(), sessionId: secondId } },
  ]);
  const home = host.querySelector<HTMLElement>(".home-link")!;
  expect(home.querySelector("[data-needs-count]")?.textContent).toBe("1");
  expect(home.getAttribute("aria-description")).toBe("1 need you");
  expect(home.getAttribute("aria-current")).toBe("page");
  expect(document.getElementById(projectName(host).getAttribute("aria-describedby")!)?.textContent).toBe("1 need attention, 1 working, 0 idle");

  expect(sideTitles(host)).toEqual(["Workbench", "Seed catalog", "Idle shell"]);
  const row = sideRow(host, "Workbench");
  expect(row.getAttribute("data-group")).toBe("needs");
  expect(row.querySelector("time")?.getAttribute("datetime")).toBe(stamp);
  expect(row.querySelector(".row-title")?.textContent).toBe("Workbench");
  expect(phrase(row)).toBe("Asks for your approval");
  expect(phrase(sideRow(host, "Seed catalog"))).toBe("Working");
  expect(named(host, "Peek at Workbench").querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(host.querySelector(".unread-dot")).toBeNull();

  fill(host.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!, "seed");
  await nextTick();
  expect(sideTitles(host)).toEqual(["Seed catalog"]);
  expect(home.querySelector("[data-needs-count]")?.textContent).toBe("1");
  fill(host.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!, "nothing like it");
  await nextTick();
  expect(host.querySelector(".list-empty")?.textContent).toBe("No matching chats.");
});

test("Home's number stays while a chat is open and in the collapsed rail, and both lead Home", async () => {
  const { host } = chats("#/chat/" + secondId, "live", [project, worktree, session, second, chatAgent("waiting_question")]);
  const home = () => host.querySelector<HTMLElement>("[data-home-link]")!;
  expect(home().querySelector("[data-needs-count]")?.textContent).toBe("1");
  expect(home().getAttribute("aria-current")).toBeNull();
  named(host, "Collapse projects").click();
  await nextTick();
  expect(home().closest(".chats-rail")).not.toBeNull();
  expect(home().querySelector("[data-needs-count]")?.textContent).toBe("1");
  home().click();
  await nextTick();
  expect(browser.location.hash).toBe("#/");
  expect(home().getAttribute("aria-current")).toBe("page");
});

test("a row shows an accessible dot for an unseen reply", async () => {
  const reply = (row: typeof session, seen: boolean) => ({ ...row, value: { ...row.value,
    latestReply: { turnId: crypto.randomUUID(), agentId: crypto.randomUUID(), seen } } }) as Entity;
  const { host } = chats("#/", "live", [project, worktree, reply(session, false), reply(second as typeof session, true)]);
  const workbench = sideRow(host, "Workbench");
  expect(workbench.getAttribute("aria-description")).toContain("unread reply");
  expect(workbench.querySelector(".unread-dot")?.getAttribute("aria-label")).toBe("Unread reply");
  expect(sideRow(host, "Seed catalog").querySelector(".unread-dot")).toBeNull();
});

test("a clock tick updates the working label and description with zero idle row reads", async () => {
  const { default: ChatsList } = await import("../src/chats/ChatsList.vue");
  const roster = projectChats([project, session, chatAgent("working")]);
  const working = roster.chats.get(id)!;
  let idleReads = 0;
  const idle = Array.from({ length: 50 }, (_, index) => ({
    ...working, id: crypto.randomUUID(), status: "ready" as const, agents: [],
    get title() { idleReads++; return `Idle ${index}`; },
  }));
  const projects = [{ ...roster.projects.get(id)!, chats: [working, ...idle], counts: { needs: 0, working: 1, idle: 50 } }];
  const startedAt = new Date(stamp).toISOString();
  const time = shallowRef(Date.parse(startedAt) + 239_000);
  const activity = new Map([[id, { agentId: id, turnId: id, startedAt, tool: "Shell" }]]);
  const hues = new Map();
  const readActivityNow = () => time.value;
  const host = mount(() => h(ChatsList, { projects, needs: 0, atHome: true, hues, opened: [], guard: rowGuard(), query: "", flyout: false, canCreate: true, openingChat: false,
    loading: false, profiles: [], activity, readActivityNow, actions: () => [] }));
  const row = named(host, "Workbench");
  expect(phrase(row)).toBe("Working 3m · Shell");
  expect(host.querySelectorAll('[data-chat-row][data-group="idle"]')).toHaveLength(50);
  idleReads = 0;
  time.value += 1_000;
  await nextTick();
  expect(phrase(row)).toBe("Working 4m · Shell");
  expect(row.getAttribute("aria-description")).toContain("Working 4m · Shell");
  expect(idleReads).toBe(0);
});

test("the shared chat actions let a lead with open lanes be replaced", () => {
  const firstAgent = chatAgent("ready");
  const secondAgent = chatAgent("ready");
  const owner = { ...firstAgent, value: { ...firstAgent.value, mode: "protocol" as const, profile: "conversation" } };
  const alternate = { ...owner, value: { ...owner.value, id: secondAgent.value.id, sessionId: secondId } };
  const bound = { ...project, value: { ...project.value, lead: { sessionId: id, name: "Workbench" } } };
  const { projects, chats } = projectChats([bound, session, second, owner, alternate]);
  const active = projects.get(id)!;
  const other = chats.get(secondId)!;
  const available = { available: true };
  // A lead with open lanes can still be replaced; the new lead takes the lanes over, as the server allows.
  expect(buildChatActionMenu(active, other, available)).toMatchObject([
    { label: "Make project lead", disabledReason: undefined },
    { label: "Open terminal", disabledReason: undefined },
    { id: "close", label: "Close…", disabledReason: undefined },
  ]);
  expect(buildChatActionMenu(active, chats.get(id)!, available)[0]?.label).toBe("Stop being lead");
  // A chat with no agent, a plain terminal, can only be closed.
  expect(buildChatActionMenu(active, { ...other, agents: [] }, available).map(({ id }) => id)).toEqual(["close"]);
});

test("palette lead actions identify the project when chat titles match", () => {
  const anotherProjectId = crypto.randomUUID();
  const otherProject = { ...project, value: { id: anotherProjectId, root: "/tmp/workshop" } };
  const otherSession = { ...second, value: { ...second.value, title: session.value.title, projectId: anotherProjectId } };
  const { projects } = projectChats([project, otherProject, session, otherSession]);
  const entries = paletteEntries([...projects.values()], new Map(), () => [{ id: "make-lead", label: "Make project lead" }]);
  const actions = paletteSections(entries, "make project lead").find((section) => section.label === "Actions")?.entries;
  expect(actions?.map(({ detail }) => detail)).toEqual(["Workbench · garden", "Workbench · workshop"]);
  expect(paletteSections(entries, "Workbench").flatMap(({ entries }) => entries).map(({ target }) => target.kind))
    .toEqual(["chat", "chat"]);
});

test("New lane is in the palette and the + menu only where the project has a lead", async () => {
  const { rows } = laneRoster();
  const { projects } = projectChats([...rows, { entity: "project", value: { id: crypto.randomUUID(), root: "/tmp/no-lead" } } as Entity]);
  const lanes = (blocked?: string) => paletteEntries([...projects.values()], new Map(), () => [], [], undefined, blocked)
    .filter(({ target }) => target.kind === "new-lane").map(({ label, disabledReason }) => [label, disabledReason]);
  expect(lanes()).toEqual([["New lane in garden", undefined]]);
  expect(lanes("Wait for the connection.")).toEqual([["New lane in garden", "Wait for the connection."]]);
  const items = async (host: Element) => {
    const trigger = named(host.querySelector(".brand")!, "New chat");
    trigger.focus();
    key(trigger, "Enter");
    for (let i = 0; i < 5; i++) await nextTick();
    const found = [...document.querySelectorAll<HTMLElement>(".new-chat-menu .item")].map((item) => item.textContent!.trim());
    key(trigger, "Escape");
    await nextTick();
    return found;
  };
  expect(await items(chats(`#/chat/${id}`, "live", rows).host)).toContain("New lane in garden…");
  const plain = await items(chats(`#/chat/${id}`, "live", [project, worktree, session, second]).host);
  expect(plain.length).toBeGreaterThan(0);
  expect(plain.join()).not.toContain("New lane");
});

test("the sidebar pins the lead above plain chats in activity order", async () => {
  const recent = { ...second, value: { ...second.value, updatedAt: "2026-12-03T13:00:00.000Z" } };
  const older = { ...second, value: { ...second.value, id: crypto.randomUUID(), title: "Older chat",
    updatedAt: "2026-12-03T12:30:00.000Z" } };
  const bound = { ...project, value: { ...project.value, lead: { sessionId: id, name: session.value.title } } };
  const { host } = chats("#/", "live", [bound, session, older, recent]);
  expect(sideTitles(host)).toEqual(["Workbench", "Seed catalog", "Older chat"]);
  expect([...host.querySelectorAll(".row-lead")].map((tag) => tag.textContent)).toEqual(["Lead"]);
});

// A fixed roster with a lead, two open lanes, a closed lane and a plain chat.
function laneRoster(lead = true) {
  const lanes = [
    { title: "Lane · build · peek", minute: "01", extra: { state: "working" as const } },
    { title: "Lane · fix · unread", minute: "02", extra: { state: "reported" as const,
      report: { kind: "CHECKPOINT" as const, word: "NEEDS_CONTEXT", line: "STATUS: NEEDS_CONTEXT need a decision on the test plan" } } },
    { title: "Lane · old · done", minute: "03", extra: { state: "closed" as const, closedAt: stamp } },
  ].map(({ title, minute, extra }) => {
    const sessionId = crypto.randomUUID();
    const base = (session as Extract<Entity, { entity: "session" }>).value;
    const laneSession: Entity = { entity: "session", value: { ...base, id: sessionId, title } };
    const lane: Entity = { entity: "lane", value: { id: crypto.randomUUID(), sessionId, projectId: id, worktreeId: id, title,
      role: title.split(" · ")[1]!, provider: "claude", startedAt: `2026-12-03T12:${minute}:00.000Z`, ...extra } };
    // The roster never sends a closed session, only the closed lane's own row.
    return { sessionId, laneId: lane.value.id, rows: extra.state === "closed" ? [lane] : [laneSession, lane] };
  });
  const bound = lead ? { ...project, value: { ...project.value, lead: { sessionId: id, name: "Workbench" } } } : project;
  return { lanes, rows: [bound, worktree, session, second, ...lanes.flatMap((lane) => lane.rows)] };
}

test("a project draws its lead, its lanes by urgency with one phrase each, then its other chats in a fold", async () => {
  const { lanes, rows } = laneRoster();
  const { host } = chats("#/", "live", rows);
  expect(sideTitles(host)).toEqual(["Workbench", "Lane · fix · unread", "Lane · build · peek", "Seed catalog"]);
  const [fix, build] = ["Lane · fix · unread", "Lane · build · peek"].map((title) => sideRow(host, title)) as [HTMLElement, HTMLElement];
  const mark = (row: Element) => row.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark");
  expect([mark(fix), phrase(fix)]).toEqual(["needs", "NEEDS_CONTEXT need a decision on the test plan"]);
  expect([mark(build), phrase(build)]).toEqual(["working", "Working"]);
  expect(sideRow(host, "Workbench").querySelector(".row-extra")?.textContent).toContain("2 lanes");
  // The id is in the description and the tooltip only.
  const id8 = lanes[0]!.laneId.slice(0, 8);
  expect(build.textContent).not.toContain(id8);
  expect(build.getAttribute("aria-description")).toContain(`Lane build ${id8}`);
  expect(build.title).toContain(id8);
  expect(host.querySelector(".list")!.textContent).not.toContain("Lane · old · done");
});

test("a lane that is done with concerns has the check and still says so", async () => {
  const { rows } = laneRoster();
  const done = (word: string) => {
    const changed = rows.map((row) => row.entity === "lane" && row.value.state === "working"
      ? { ...row, value: { ...row.value, state: "reported", report: { kind: "DONE", word, line: `STATUS: ${word} see notes` } } } as Entity : row);
    const row = sideRow(chats("#/", "live", changed).host, "Lane · build · peek");
    return [row.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark"), phrase(row)];
  };
  expect(done("DONE_WITH_CONCERNS")).toEqual(["done", "DONE_WITH_CONCERNS see notes"]);
  expect(done("DONE")).toEqual(["done", "DONE see notes"]);
});

test("a tool that waits for approval does not say it is running", async () => {
  const { default: ToolRow } = await import("../src/chats/ToolRow.vue");
  const words = (state: string) => {
    const host = mount(() => h(ToolRow, { entry: { id: "1", role: "tool", text: "", streaming: false, tool: { name: "Write", status: "running" },
      approval: { tool: "Write", summary: "note.txt", state } } as never }));
    return [[...host.querySelectorAll(".tool-status")].map((part) => part.textContent), !!host.querySelector('.tool-icon[data-lamp-status="working"]')];
  };
  expect(words("pending")).toEqual([["Waiting for approval"], false]);
  expect(words("allowed")).toEqual([["Allowed", "Running"], true]);
});

test("a chat's agent, model and effort read in the menu's words, and a row has them in its tooltip and description", async () => {
  const { agentSettings } = await import("../src/chats/effort.ts");
  const protocol = (profile: string) => [{ mode: "protocol", profile }] as unknown as Parameters<typeof agentSettings>[0]["agents"];
  const profiles = [{ id: "conversation", label: "Claude chat", models: [
    { id: "default", label: "Default", effortLevels: ["low", "high"] }, { id: "claude-opus-5-5", label: "Opus 5.5", effortLevels: ["medium"] },
  ] }] as unknown as Parameters<typeof agentSettings>[1];
  const says = (chatSettings: object | undefined, list = profiles) => agentSettings({ agents: protocol("conversation"), chatSettings } as never, list);
  expect(says(undefined)).toBe("Claude Code's model");
  expect(says({ effort: "high" })).toBe("Claude Code's model · High");
  expect(says({ model: "claude-opus-5-5", effort: "medium" })).toBe("Opus 5.5 · Medium");
  // The list only names the model: the saved effort shows without it, and an unlisted model shows its id.
  expect(says({ effort: "medium" })).toBe("Claude Code's model · Medium");
  expect(says({ model: "claude-opus-5-5", effort: "medium" }, [])).toBe("claude-opus-5-5 · Medium");
  expect(agentSettings({ agents: [] }, profiles)).toBeUndefined();

  const { rows, lanes } = laneRoster();
  const settled = rows.map((row) => row.entity === "session" && row.value.id === lanes[0]!.sessionId
    ? { ...row, value: { ...row.value, chatSettings: { model: "claude-opus-5-5", effort: "medium" } } } as Entity : row);
  const agent = (sessionId: string) => ({ entity: "agent", value: { ...chatAgent("ready").value, id: crypto.randomUUID(), sessionId,
    mode: "protocol", profile: "conversation" } }) as Entity;
  const { host } = chats("#/", "live", [...settled, agent(id), agent(lanes[0]!.sessionId)], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: profiles };
  });
  const lane = sideRow(host, "Lane · build · peek");
  expect(lane.title).toContain("Claude · Opus 5.5 · Medium");
  expect(lane.getAttribute("aria-description")).toContain("Claude, Opus 5.5 · Medium");
  expect(sideRow(host, "Workbench").title).toContain("Claude Code's model");
  expect(lane.textContent).not.toContain("Opus");
});

// The actions a row's menu shows, opened from the keyboard as a person can.
async function rowMenuOpen(row: Element) {
  const trigger = row.querySelector<HTMLElement>(".chat-action-trigger")!;
  trigger.focus();
  key(trigger, "Enter");
  for (let i = 0; i < 5; i++) await nextTick();
  return trigger;
}
async function rowMenu(row: Element) {
  const trigger = await rowMenuOpen(row);
  const items = [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item span")].map((item) => item.textContent);
  expect(items.length, "the row's menu opened").toBeGreaterThan(0);
  key(trigger, "Escape");
  await nextTick();
  return items;
}

test("lane rows offer no Make project lead; a plain chat row still does", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const base = laneRoster().rows;
  // Every chat needs its conversation agent, or it has no menu at all.
  const agents = base.flatMap((row) => row.entity === "session" ? [{ entity: "agent" as const, value: { ...chatAgent("ready").value,
    id: crypto.randomUUID(), sessionId: row.value.id, role: "lead", profile: "conversation" as const, mode: "protocol" as const } } as unknown as Entity] : []);
  const roster = projectChats([...base, ...agents]);
  const actions = (chat: ReturnType<typeof projectChats>["chats"] extends Map<string, infer C> ? C : never) => buildChatActionMenu(roster.projects.get(id)!, chat, { available: true });
  const tree = chats("#/", "live", [...base, ...agents]).host;
  const lane = sideRow(tree, "Lane · build · peek").closest("li")!;
  expect(await rowMenu(lane)).not.toContain("Make project lead");
  const plain = sideRow(tree, "Seed catalog").closest("li")!;
  expect(await rowMenu(plain)).toContain("Make project lead");
  const view = mount(() => h(LanesView, { project: roster.projects.get(id)!, actions }));
  expect(await rowMenu(view.querySelector("[data-lane-row]")!)).not.toContain("Make project lead");
  // The lane's own chat menu keeps it: a lane can still be made lead from there.
  expect(actions(roster.projects.get(id)!.lanes[1]!).map(({ label }) => label)).toContain("Make project lead");
});

test("the other chats sit in a labelled fold its button controls; folded, it keeps the ones that need you", async () => {
  const { rows } = laneRoster();
  const { host } = chats("#/", "live", rows);
  const fold = () => host.querySelector<HTMLElement>(".chats-fold")!;
  const list = () => document.getElementById(fold().getAttribute("aria-controls")!)!;
  expect(fold().textContent?.replace(/\s+/gu, " ").trim()).toBe("Chats 1");
  expect(list().getAttribute("aria-label")).toBe("garden chats");
  expect([...list().querySelectorAll("[data-chat-row]")].map((row) => row.getAttribute("aria-label"))).toEqual(["Seed catalog"]);
  fold().click();
  await nextTick();
  expect(fold().getAttribute("aria-expanded")).toBe("false");
  // The list stays for aria-controls but is hidden, so no empty list is announced.
  expect(list().hidden).toBe(true);
  expect(sideTitles(host)).toEqual(["Workbench", "Lane · fix · unread", "Lane · build · peek"]);
  // Remembered, and a chat that starts to need you comes out of the fold.
  const asks = chatAgent("waiting_question");
  const again = chats("#/", "live", [...rows, { ...asks, value: { ...asks.value, sessionId: secondId } }]).host;
  expect(again.querySelector(".chats-fold")?.getAttribute("aria-expanded")).toBe("false");
  expect(sideTitles(again)).toContain("Seed catalog");
});

test("a project with no lead and no lanes lists its chats directly; one with a lane and no lead has the fold", () => {
  const plain = chats("#/", "live", [project, worktree, session, second]).host;
  expect(plain.querySelector(".chats-fold")).toBeNull();
  expect(sideTitles(plain).toSorted()).toEqual(["Seed catalog", "Workbench"]);
  const tree = chats("#/", "live", laneRoster(false).rows).host;
  expect(tree.querySelector(".chats-fold")).not.toBeNull();
  expect(sideTitles(tree).slice(0, 2)).toEqual(["Lane · fix · unread", "Lane · build · peek"]);
  expect(sideTitles(tree).slice(2).toSorted()).toEqual(["Seed catalog", "Workbench"]);
});

test("Close on a lane follows its real requests and turn, not its Needs you group", () => {
  const { lanes, rows } = laneRoster();
  const reportedLane = lanes[1]!;
  const agent = (status: "ready" | "working" | "waiting_question") => ({ entity: "agent" as const, value: {
    ...chatAgent(status).value, sessionId: reportedLane.sessionId, role: "lead", profile: "conversation" as const,
    mode: "protocol" as const } }) as unknown as Entity;
  const close = (status: "ready" | "working" | "waiting_question") => {
    const roster = projectChats([...rows, agent(status)]);
    const chat = roster.chats.get(reportedLane.sessionId)!;
    return buildChatActionMenu(roster.projects.get(id)!, chat, { available: true }).find((action) => action.id === "close");
  };
  // A NEEDS_CONTEXT lane is in Needs you, yet nothing on it is pending: Close is open.
  expect(close("ready")).toMatchObject({ disabledReason: undefined });
  expect(close("waiting_question")?.disabledReason).toBe("Answer or decline its request first");
  expect(close("working")?.disabledReason).toBeDefined();
});

test("Close on a lane in any state follows only the chat's real activity", () => {
  const { lanes, rows } = laneRoster();
  const target = lanes[1]!;
  type LaneRow = Extract<Entity, { entity: "lane" }>["value"];
  const close = (state: LaneRow["state"], status: "ready" | "working") => {
    const laneRows = rows.map((row) => row.entity === "lane" && row.value.sessionId === target.sessionId
      ? { ...row, value: { ...row.value, state, report: undefined } } : row);
    const agent = { entity: "agent" as const, value: { ...chatAgent(status).value, sessionId: target.sessionId, role: "lead",
      profile: "conversation" as const, mode: "protocol" as const } } as unknown as Entity;
    const roster = projectChats([...laneRows, agent]);
    return buildChatActionMenu(roster.projects.get(id)!, roster.chats.get(target.sessionId)!, { available: true })
      .find((action) => action.id === "close")?.disabledReason;
  };
  // The lane's state says working or waiting on you, but the chat itself is idle: Close is open.
  expect(close("working", "ready")).toBeUndefined();
  expect(close("waiting_on_you", "ready")).toBeUndefined();
  // The lane says stopped, but a turn runs in the chat: Close waits for it.
  expect(close("stopped", "working")).toBeDefined();
});

test("Peek shows Stopped for a stopped lane, not Unknown", async () => {
  const { default: ChatsPeek } = await import("../src/chats/ChatsPeek.vue");
  const { lanes, rows } = laneRoster();
  const target = lanes[0]!;
  const stoppedRows = rows.map((row) => row.entity === "lane" && row.value.sessionId === target.sessionId
    ? { ...row, value: { ...row.value, state: "stopped" as const } } : row);
  const failed = { entity: "agent" as const, value: { ...chatAgent("ready").value, sessionId: target.sessionId, role: "lead",
    profile: "conversation", mode: "protocol", status: { value: "unknown", source: "lifecycle", observedAt: stamp, reason: "failed" } } } as unknown as Entity;
  const chat = projectChats([...stoppedRows, failed]).chats.get(target.sessionId)!;
  const host = mount(() => h(ChatsPeek, { chat, available: true, loading: false, welcomed: true }));
  expect(host.querySelector(".peek-status")?.textContent?.trim()).toBe("Stopped");
});

test("a lane's phrase starts from the server's word, also for an old clipped BLOCKED line", async () => {
  const { lanes, rows } = laneRoster();
  const target = lanes[1]!;
  // What the 31a5b47 parser saved for STATUS:, 240 spaces and BLOCKED; the server recovers the word.
  const clipped = `STATUS:${" ".repeat(240)}BLOCKED`.trim().slice(0, 240);
  const legacy = rows.map((row) => row.entity === "lane" && row.value.sessionId === target.sessionId
    ? { ...row, value: { ...row.value, report: { kind: "BLOCKED" as const, word: "BLOCKED", line: clipped } } } : row);
  const row = sideRow(chats("#/", "live", legacy).host, "Lane · fix · unread");
  expect(phrase(row)).toBe("BLOCKED");
  expect(row.getAttribute("aria-description")).toContain("BLOCKED");
});

test("the name comes before the branch, which follows the phrase and gives way first", async () => {
  const managed = { entity: "worktree" as const, value: { id, projectId: id, root: "/tmp/garden-lead", branch: "lanehouse/lead-1a2b3c",
    origin: "lanehouse" as const, state: "ready" as const } } as unknown as Entity;
  const { host } = chats("#/", "live", laneRoster().rows.map((row) => row.entity === "worktree" ? managed : row));
  const chat = sideRow(host, "Seed catalog");
  const branch = chat.querySelector("[data-chat-branch]")!;
  expect(branch.textContent).toBe("lanehouse/lead-1a2b3c");
  expect(branch.closest(".row-line")).not.toBeNull();
  expect(chat.querySelector(".row-title")!.parentElement!.querySelector(":scope > [data-chat-branch]")).toBeNull();
  const source = await Bun.file(new URL("../src/chats/ChatRow.vue", import.meta.url)).text();
  expect(source).toMatch(/\.row-extra \{ flex: 0 99 auto;/u);
  // A lane's row leaves its worktree to the description.
  const lane = sideRow(host, "Lane · fix · unread");
  expect(lane.querySelector("[data-chat-branch]")).toBeNull();
  expect(lane.getAttribute("aria-description")).toContain("worktree lanehouse/lead-1a2b3c");
  expect(sideRow(host, "Workbench").getAttribute("aria-description")).toContain("worktree lanehouse/lead-1a2b3c");
});

// The lead's Lanes view. `resultPath` rides on the reported lane.
function lanesViewRoster() {
  const { lanes, rows } = laneRoster();
  const withResult = rows.map((row) => row.entity === "lane" && row.value.sessionId === lanes[1]!.sessionId && row.value.report
    ? { ...row, value: { ...row.value, report: { ...row.value.report, resultPath: "/tmp/garden/result.md" } } } : row);
  return { lanes, roster: projectChats(withResult) };
}

test("the Lanes view is a table in the sidebar's order: name, what it waits on, agent and one action", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  setSystemTime(new Date("2026-12-03T12:45:00.000Z"));
  const { lanes, roster } = lanesViewRoster();
  const opened: string[] = [];
  const host = mount(() => h(LanesView, { project: roster.projects.get(id)!, live: true, actions: () => [{ id: "close" as const, label: "Close…" }],
    onOpenChat: (chatId: string) => opened.push(chatId) }));
  expect([...host.querySelectorAll('[role="table"] [role="columnheader"]')].map((head) => head.textContent)).toEqual(["Lane", "Waits on", "Changes", "Agent", "Action"]);
  const rows = [...host.querySelectorAll<HTMLElement>("[data-lane-row]")];
  const text = (row: Element, part: string) => row.querySelector(part)?.textContent?.replace(/\s+/gu, " ").trim() ?? null;
  expect(rows.map((row) => ({ title: text(row, ".lane-title"), waits: text(row, ".lane-phrase"), result: text(row, ".lane-result code"),
    agent: text(row, ".lane-agent"), action: text(row, ".lane-action") }))).toEqual([
    { title: "Lane · fix · unread", waits: "NEEDS_CONTEXT need a decision on the test plan", result: "/tmp/garden/result.md",
      agent: `Claude · fix · ${lanes[1]!.laneId.slice(0, 8)} · spring · started 43m ago`, action: "Open" },
    { title: "Lane · build · peek", waits: "Working", result: null,
      agent: `Claude · build · ${lanes[0]!.laneId.slice(0, 8)} · spring · started 44m ago`, action: "Open" },
  ]);
  // What only a phone shows in the row is in the tooltip and the description everywhere.
  const open = rows[0]!.querySelector<HTMLElement>(".lane-open")!;
  for (const words of [open.title, open.getAttribute("aria-description")!]) {
    for (const word of ["NEEDS_CONTEXT", "fix", lanes[1]!.laneId.slice(0, 8), "spring"]) expect(words).toContain(word);
  }
  // Vue drops a click from the same millisecond its listeners were added in.
  setSystemTime();
  open.click();
  rows[1]!.querySelector<HTMLElement>(".lane-action")!.click();
  expect(opened).toEqual([lanes[1]!.sessionId, lanes[0]!.sessionId]);
});

test("the Changes column says what each lane changed, one read at a time", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { createChanges } = await import("../src/chats/use-changes.ts");
  const { rows } = laneRoster();
  // Each lane in a folder of its own.
  const folders: string[] = [];
  const own = rows.map((row) => row.entity !== "session" || !rows.some((lane) => lane.entity === "lane" && lane.value.sessionId === row.value.id) ? row
    : { ...row, value: { ...row.value, worktreeId: folders[folders.push(crypto.randomUUID()) - 1]! } });
  const asked: { id: string; answer: (result: WorktreeChanges) => void }[] = [];
  const changes = createChanges({ state: { connection: "live", rows: [] }, readChanges: (id) => new Promise((answer) => { asked.push({ id, answer }); }) });
  const host = mount(() => h(LanesView, { project: projectChats(own).projects.get(id)!, live: true, changes, actions: () => [] }));
  const cells = () => [...host.querySelectorAll("td.lane-changes")].map((cell) => cell.textContent?.replace(/\s+/gu, " ").trim());
  expect(cells()).toEqual(["", ""]);
  expect(asked).toHaveLength(1);
  asked[0]!.answer({ state: "read", files: 3, uncommitted: 1, added: 12, deleted: 4, list: [] });
  await settleChatDialog();
  expect(cells()).toEqual(["3 files +12 −4", ""]);
  expect(asked).toHaveLength(2);
  expect(asked.map(({ id }) => id).sort()).toEqual([...folders].sort());
  for (const [answer, text] of [[{ state: "read", files: 0, uncommitted: 0, added: 0, deleted: 0, list: [] }, "none"],
    [{ state: "read", files: 0, uncommitted: 0, added: 0, deleted: 0, list: [], elsewhere: {} }, "not on its branch"],
    [{ state: "read", files: 0, uncommitted: 0, added: 0, deleted: 0, list: [], unchecked: 2 }, "2 not checked"],
    [{ state: "read", files: 1, uncommitted: 0, added: 2, deleted: 0, list: [], elsewhere: {}, unchecked: 2 }, "1 file +2 −0 not on its branch, 2 not checked"],
    [{ state: "unavailable", detail: "Git took too long." }, "not read"], [{ state: "gone" }, "folder gone"]] as const) {
    asked.at(-1)!.answer({ ...answer, ...("list" in answer && { list: [] }) } as WorktreeChanges);
    await settleChatDialog();
    expect(cells()[1]).toBe(text);
    changes.read(asked[1]!.id);
  }
});

test("a click on a lane's row that moved by itself just now does nothing", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { lanes, rows } = laneRoster();
  const project = shallowRef(projectChats(rows).projects.get(id)!);
  const opened: string[] = [];
  const host = mount(() => h(LanesView, { project: project.value, live: true, actions: () => [], onOpenChat: (chatId: string) => opened.push(chatId) }));
  // The page's clock is set here, so the test does not depend on how fast the machine is.
  let time = 10_000;
  const clock = spyOn(performance, "now").mockImplementation(() => time);
  try {
    const press = () => host.querySelector("[data-lane-row] .lane-open")!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    await Bun.sleep(2);
    press();
    expect(opened).toEqual([lanes[1]!.sessionId]);
    // The lane that was second now asks, and the first one works again: they change places.
    project.value = projectChats(rows.map((row) => row.entity !== "lane" ? row : { ...row, value: { ...row.value, report: undefined,
      state: row.value.sessionId === lanes[1]!.sessionId ? "working" as const : "waiting_on_you" as const } }) as Entity[]).projects.get(id)!;
    await nextTick();
    expect(host.querySelector("[data-lane-row]")!.getAttribute("data-place")).toBe(lanes[0]!.sessionId);
    press();
    expect(opened).toHaveLength(1);
    time += 499;
    press();
    expect(opened).toHaveLength(1);
    time += 1;
    press();
    expect(opened).toEqual([lanes[1]!.sessionId, lanes[0]!.sessionId]);
  } finally { clock.mockRestore(); }
});

test("a closed lane that moved just now is guarded too, so Remove worktree… never names another lane", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { lanes, rows } = closedLaneRows();
  const project = shallowRef(projectChats(rows.filter((row) => row.value.id !== lanes[0]!.value.id)).projects.get(id)!);
  const removing: string[] = [];
  const host = mount(() => h(LanesView, { project: project.value, actions: () => [], onRemoveWorktree: (laneId: string) => removing.push(laneId) }));
  let time = 10_000;
  const clock = spyOn(performance, "now").mockImplementation(() => time);
  try {
    const press = () => host.querySelector("[data-remove-lane-worktree]:not(:disabled)")!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    await Bun.sleep(2);
    // Its folder is free only for the newest one, which arrives on top.
    project.value = projectChats(rows).projects.get(id)!;
    await nextTick();
    project.value = projectChats([...rows.filter((row) => row.value.id !== lanes[0]!.value.id),
      { ...lanes[0]!, value: { ...lanes[0]!.value, closedAt: "2026-12-03T12:00:00.000Z" } }] as Entity[]).projects.get(id)!;
    await nextTick();
    // Vue drops a click from the same millisecond its listeners were added in.
    await Bun.sleep(2);
    press();
    expect(removing).toEqual([]);
    time += 500;
    press();
    expect(removing).toEqual([lanes[0]!.value.id]);
  } finally { clock.mockRestore(); }
});

test("New lane describes the chosen mode of the chosen agent", async () => {
  const { rows } = laneRoster();
  const { host } = chats(`#/chat/${id}`, "live", rows, (configured) => {
    configured.state.chatProfiles = [{ id: "conversation", label: "Claude" }, { id: "codex-chat", label: "Codex" }];
    configured.probeGit = async () => ({ type: "git.probe.result", probeId: id, state: "repo", ref: "main", commit: "845dc49" });
  });
  await nextTick();
  await chooseFromNewMenu(host, ["New lane in garden…"]);
  await settleChatDialog();
  const form = document.querySelector<HTMLElement>(".new-lane")!;
  const mode = form.querySelector<HTMLSelectElement>('select[aria-label="Mode"]')!;
  const line = () => document.getElementById(mode.getAttribute("aria-describedby")!)?.textContent;
  expect(line()).toStartWith("Runs as you:");
  mode.value = "auto";
  mode.dispatchEvent(new window.Event("change", { bubbles: true }));
  await nextTick();
  expect(line()).toBe("Works mostly without asking you. Claude checks risky steps itself and can block them.");
  [...form.querySelectorAll("label")].find((label) => label.textContent!.includes("Codex"))!.querySelector("input")!.click();
  await nextTick();
  expect(line()).toBe("Changes files in this folder by itself. Codex's own review decides about anything beyond that.");
});

test("a lead that changes while New lane is open turns \"the lead's folder\" into a New worktree, and the form says so", async () => {
  const { rows } = laneRoster();
  const agents = rows.flatMap((row) => row.entity === "session" ? [{ ...conversation, value: { ...conversation.value,
    id: crypto.randomUUID(), sessionId: row.value.id } } as Entity] : []);
  const all = [...rows, ...agents];
  const { host, runtime } = chats(`#/chat/${id}`, "live", all, (configured) => {
    configured.probeGit = async () => ({ type: "git.probe.result", probeId: id, state: "repo", ref: "main", commit: "845dc49" });
  });
  await nextTick();
  const plus = named(host.querySelector(".brand")!, "New chat");
  plus.focus();
  key(plus, "Enter");
  await settleChatDialog();
  document.querySelector<HTMLElement>(".new-chat-menu .new-lane-item")!.click();
  await settleChatDialog();
  const form = () => document.querySelector<HTMLElement>(".new-lane")!;
  const choice = (text: string) => [...form().querySelectorAll("label")].find((label) => label.textContent!.includes(text))!.querySelector("input")!;
  choice("Existing:").click();
  await nextTick();
  expect(choice("Existing:").checked).toBe(true);
  await pushRows(runtime, all.map((row) => row.entity === "project"
    ? { ...row, value: { ...row.value, lead: { sessionId: second.value.id, name: "Seed catalog" } } } as Entity : row));
  await nextTick();
  expect(choice("New, from main").checked).toBe(true);
  expect(form().querySelector(".lane-card-changed")!.textContent).toContain("The project's lead changed");
});

test("a lane's one action: Answer a question, Close… a DONE lane once its last reply is read, else Open", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { lanes, rows } = laneRoster();
  const { sessionId } = lanes[1]!;
  const agentId = crypto.randomUUID();
  const shown = async (state: "waiting_on_you" | "reported", seen?: boolean, close: { disabledReason?: string } = {}) => {
    const changed = rows.map((row) => row.entity === "lane" && row.value.sessionId === sessionId
      ? { ...row, value: { ...row.value, state, report: state === "reported" ? { kind: "DONE" as const, word: "DONE", line: "STATUS: DONE all green" } : undefined } }
      : row.entity === "session" && row.value.id === sessionId
        ? { ...row, value: { ...row.value, latestReply: seen === undefined ? undefined : { agentId, turnId: crypto.randomUUID(), seen } } } : row) as Entity[];
    const agent = { entity: "agent" as const, value: { ...chatAgent(state === "reported" ? "ready" : "waiting_question").value, id: agentId, sessionId,
      role: "lead", profile: "conversation" as const, mode: "protocol" as const } } as unknown as Entity;
    const events: string[] = [];
    const host = mount(() => h(LanesView, { project: projectChats([...changed, agent]).projects.get(id)!, live: true,
      actions: () => [{ id: "close" as const, label: "Close…", ...close }],
      onAnswer: () => events.push("answer"), onOpenChat: () => events.push("open"), onAction: (_: string, action: string) => events.push(action) }));
    const button = [...host.querySelectorAll<HTMLElement>("[data-lane-row]")].find((row) => row.textContent!.includes("unread"))!.querySelector<HTMLElement>(".lane-action")!;
    await Bun.sleep(2);
    button.click();
    return [button.textContent!.trim(), ...events];
  };
  expect(await shown("waiting_on_you", true)).toEqual(["Answer", "answer"]);
  expect(await shown("reported", false)).toEqual(["Open", "open"]);
  expect(await shown("reported")).toEqual(["Open", "open"]);
  expect(await shown("reported", true)).toEqual(["Close…", "close"]);
  expect(await shown("reported", true, { disabledReason: "Wait for the connection." })).toEqual(["Open", "open"]);
});

test("Copy in the Lanes view puts the lane's result path on the clipboard", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { roster } = lanesViewRoster();
  const copied: string[] = [];
  const clipboard = { writeText: async (text: string) => { copied.push(text); } };
  const had = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: clipboard });
  const host = mount(() => h(LanesView, { project: roster.projects.get(id)!, actions: () => [] }));
  await clickable();
  host.querySelector<HTMLElement>(".lane-result button")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  expect(copied).toEqual(["/tmp/garden/result.md"]);
  expect(host.querySelector(".lane-result button")?.textContent?.trim()).toBe("Copied");
  if (had) Object.defineProperty(globalThis.navigator, "clipboard", had);
  else delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
});

test("Copied belongs to the path that was copied: a new result path reads Copy again", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const had = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
  // The same chats each time; only the reported lane's result path changes.
  const { rows } = laneRoster();
  const withPath = (path: string) => projectChats(rows.map((row) => row.entity === "lane" && row.value.report
    ? { ...row, value: { ...row.value, report: { ...row.value.report, resultPath: path } } } : row)).projects.get(id)!;
  const project = shallowRef(withPath("/tmp/garden/one.md"));
  const host = mount(() => h(LanesView, { project: project.value, actions: () => [] }));
  const button = () => host.querySelector<HTMLElement>(".lane-result button")!;
  await clickable();
  button().click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  expect(button().textContent?.trim()).toBe("Copied");
  project.value = withPath("/tmp/garden/two.md");
  await nextTick();
  expect(button().textContent?.trim()).toBe("Copy");
  if (had) Object.defineProperty(globalThis.navigator, "clipboard", had);
  else delete (globalThis.navigator as { clipboard?: unknown }).clipboard;
});

test("the Lanes view says No lanes yet. for a lead with no lanes", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const roster = projectChats([{ ...project, value: { ...(project as Extract<Entity, { entity: "project" }>).value,
    lead: { sessionId: id, name: "Workbench" } } }, worktree, session, second]);
  const host = mount(() => h(LanesView, { project: roster.projects.get(id)!, actions: () => [] }));
  expect(host.textContent?.trim()).toBe("No lanes yet.");
  expect(host.querySelector("[data-lane-row]")).toBeNull();
});

test("the lead's room shows the Lanes view behind its Lanes switch", async () => {
  const { lanes, rows } = laneRoster();
  const host = chats(`#/chat/${id}`, "live", rows).host;
  await nextTick();
  const toggle = named(host.querySelector(".room-header")!, "Lanes");
  toggle.click();
  await nextTick();
  // The same order as the sidebar beside it.
  const titles = [...host.querySelectorAll("[data-lane-row] .lane-title")].map((node) => node.textContent!);
  expect(titles).toEqual(["Lane · fix · unread", "Lane · build · peek"]);
  expect(sideTitles(host).filter((title) => titles.includes(title!))).toEqual(titles);
  expect(lanes).toHaveLength(3);
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  toggle.click();
  await nextTick();
  expect(host.querySelector(".lanes-view")).toBeNull();
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
});

test("the sidebar's rows, folds and row buttons get the 40 px phone sizes", async () => {
  const phone = async (name: string) => {
    const source = await Bun.file(new URL(`../src/chats/${name}.vue`, import.meta.url)).text();
    return source.slice(source.indexOf("@media (max-width: 700px)"));
  };
  expect(await phone("ChatsList")).toMatch(/\.home-link, \.project-fold, \.project-link, \.chats-fold,[^{]*\{ min-width: 40px; min-height: 40px; \}/u);
  expect(await phone("ChatRow")).toMatch(/\.row-peek,[^{]*chat-action-trigger\)\) \{[^}]*height: 40px;/u);
});

test("a direct link opens its chat, and a stale one offers a way out", async () => {
  const { host } = chats("#/chat/" + secondId);
  await nextTick();
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Seed catalog");
  browser.history.replaceState(null, "", "#/chat/" + crypto.randomUUID());
  browser.dispatchEvent(new browser.Event("hashchange"));
  await nextTick();
  expect(host.textContent).toContain("This chat is closed or no longer exists.");
  named(host, "Back to projects").click();
  await nextTick();
  expect(host.querySelector(".room-header")).toBeNull();
  expect(host.querySelector("[data-home]")).not.toBeNull();
});

test("a Welcome link pasted into an open tab shows Chats at the Chats address", async () => {
  const { host } = chats("#/chat/" + id);
  await nextTick();
  expect(host.querySelector(".room-header")).not.toBeNull();
  browser.history.replaceState(null, "", "#/welcome");
  browser.dispatchEvent(new browser.Event("hashchange"));
  await nextTick();
  expect(browser.location.hash).toBe("#/");
  expect(host.querySelector(".room-header")).toBeNull();
  expect(host.textContent).not.toContain("This chat is closed or no longer exists.");
});

test.each(["", "#/welcome"])("an empty launch from %j opens Chats and + still opens New chat", async (hash) => {
  browser.localStorage.setItem(preferences + "location", "#/chat/" + id);
  const { host, runtime } = chats(hash, "live", [], (client) => {
    client.state = { ...client.state, startingProject: project.value.root };
  });
  const command = spyOn(runtime, "command");
  await nextTick();
  // An old Welcome link lands on the Chats address; the (pairing) path is left alone.
  expect(browser.location.pathname + browser.location.hash).toBe(hash ? "/pair/#/" : "/pair/");
  expect(host.querySelector(".list-empty")?.textContent).toBe("No chats yet.");
  expect(host.querySelector(".main")?.textContent).toContain("Work with one agent, or let a lead run several for you.");
  expect(host.querySelector(".welcome, dialog")).toBeNull();
  const dialog = await openNewChat(host);
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-folder")?.value).toBe(project.value.root);
  expect(dialog.querySelector<HTMLInputElement>("#new-chat-name")?.value).toBe("");
  expect(command).not.toHaveBeenCalled();
});

test("the roster still hides old setup sessions and their otherwise empty projects", () => {
  const oldSetup = chatAgent("working");
  const rows = [project, session, { ...oldSetup, value: { ...oldSetup.value, role: SETUP_ROLE } }];
  const roster = projectChats(rows);
  expect(roster.chats.size).toBe(0);
  expect(roster.projects.size).toBe(0);
});

test("the signed-out shell carries both saved appearance choices", () => {
  writeThemeChoice("dark");
  writePaletteChoice("rose");
  const { host } = chats("#/", "signed-out", []);
  const shell = host.querySelector(".chats-shell.recovery-shell");
  expect(shell?.getAttribute("data-chats-theme")).toBe("dark");
  expect(shell?.getAttribute("data-chats-palette")).toBe("rose");
});

test("the sidebar and recovery show the Lanehouse mark right before the name", async () => {
  for (const connection of ["signed-out", "live"] as const) {
    const { host } = chats("#/", connection, connection === "live" ? [project, worktree, session] : []);
    await nextTick();
    const wordmark = host.querySelector(connection === "live" ? ".brand .wordmark" : ".recovery .wordmark")!;
    expect(wordmark.textContent).toBe("Lanehouse");
    const mark = wordmark.firstElementChild!;
    expect(mark.tagName.toLowerCase()).toBe("svg");
    expect(mark.classList.contains("brand-mark")).toBe(true);
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(wordmark.querySelectorAll("svg")).toHaveLength(1);
  }
  const css = await Bun.file(new URL("../src/chats/shell.css", import.meta.url)).text();
  expect(css).toMatch(/\.chats-shell \.wordmark \{[^}]*display: inline-flex;[^}]*align-items: center;[^}]*gap: 6px;/u);
});

test("the signed-out shell links to the server's sign-in instructions", () => {
  const { host } = chats("#/", "signed-out", []);
  const shell = host.querySelector(".recovery-shell")!;
  expect(shell.querySelector(".wordmark")?.textContent).toBe("Lanehouse");
  expect(shell.querySelector(".connection")?.textContent).toBe("Signed out");
  expect(shell.querySelector(".recovery h1")?.textContent).toBe("Open Lanehouse");
  expect(shell.querySelector(".recovery-aside a")?.getAttribute("href")).toBe("/lanehouse/signed-out");
  expect(shell.querySelector("button, input, textarea, code")).toBeNull();
});

test("the storage-blocked shell says what to allow, then the same way back in", () => {
  writeThemeChoice("light");
  writePaletteChoice("teal");
  const { host } = chats("#/", "storage-blocked", []);
  const shell = host.querySelector(".chats-shell.recovery-shell")!;
  expect(shell.getAttribute("data-chats-theme")).toBe("light");
  expect(shell.getAttribute("data-chats-palette")).toBe("teal");
  expect(shell.querySelector(".connection")?.textContent).toBe("Browser storage is blocked for this address.");
  expect(shell.querySelector(".recovery h1")?.textContent).toBe("Open Lanehouse");
  expect(shell.querySelector(".recovery p")?.textContent?.replace(/\s+/g, " ").trim())
    .toBe("This browser cannot keep its sign-in. Enable site storage for this address, then follow the sign-in instructions.");
  expect(shell.querySelector(".recovery-aside a")?.getAttribute("href")).toBe("/lanehouse/signed-out");
});

test("a version mismatch shows a reload action", () => {
  const reload = mock(() => {});
  const { host } = chats("#/", "version-mismatch", [], (runtime) => { runtime.reloadPage = reload; });
  expect(host.querySelector(".connection")?.textContent).toContain("This page and the server use different versions.");
  expect(host.textContent).not.toContain("Server off");
  named(host, "Reload page").click();
  expect(reload).toHaveBeenCalledTimes(1);
});

test("a phone launch opens Home even when a stored chat exists", async () => {
  const viewport = phoneViewport();
  try {
    browser.localStorage.setItem(preferences + "location", "#/chat/" + id);
    const { host } = chats("");
    await nextTick();
    expect(window.location.hash).toBe("");
    expect(host.querySelector(".phone-list")).toBeNull();
    expect(host.querySelector("[data-home]")).not.toBeNull();
    expect(host.querySelector(".room-header")).toBeNull();
  } finally {
    viewport.mockRestore();
  }
});

test("Settings displays a failed Sign out beside its button", async () => {
  const { host } = chats("#/", "live", [project, session], (runtime) => {
    runtime.signOut = async () => { throw new Error("Could not sign out. Try again."); };
  });
  named(host, "Settings").click();
  await nextTick();
  const dialog = host.querySelector('[role="dialog"]')!;
  named(dialog, "Sign out").click();
  await settle();
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Could not sign out. Try again.");
});

test("the same connection live region announces reconnection and recovery", async () => {
  const room = protocolRoom();
  const region = room.host.querySelector('[role="status"][data-connection-announcement]');
  expect(region?.textContent?.trim()).toBe("Live");
  const connection = droppedConnection(room);
  await connection.drop();
  expect(region?.textContent?.trim()).toBe("Reconnecting");
  const notice = room.host.querySelector('[data-connection="reconnecting"]');
  expect(notice?.getAttribute("role")).toBeNull();
  await connection.live();
  expect(region?.textContent?.trim()).toBe("Live");
  expect(room.host.querySelector('[role="status"][data-connection-announcement]')).toBe(region);
});

test("the shell shows the offline reason when the server is unreachable", () => {
  const { host } = chats("#/", "unreachable", []);
  const notice = host.querySelector('[data-connection="unreachable"]');
  expect(notice?.textContent).toBe("Server unreachable at this address.");
  expect(notice?.closest(".chats-view")).toBeNull();
});

test("the runtime shows Terminal unknown when the selected terminal is unavailable", () => {
  const { host } = chats("#/chat/" + id, "live", [
    project, session, { entity: "terminal", value: { ...terminal.value, lifecycle: "unknown" } },
  ]);
  const chip = host.querySelector(".runtime-chip");
  expect(chip?.textContent).toContain("Terminal unknown");
  expect(chip?.getAttribute("title")).toBe("This terminal is unavailable");
  expect(chip?.closest(".service-notice")?.closest(".chats-view")).toBeNull();
});

test("the project rail folds, opens a project, and expands", async () => {
  const { host } = chats("#/", "live", [project, session, second, chatAgent("working")]);
  named(host, "Collapse projects").click();
  await nextTick();
  const rail = host.querySelector('[aria-label="Project rail"]')!;
  expect(rail).not.toBeNull();
  expect(named(rail, "Expand projects").querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  const projectCell = named(rail, "garden");
  expect(projectCell.title).toBe("/tmp/garden · 0 need attention, 1 working, 1 idle");
  expect(document.getElementById(projectCell.getAttribute("aria-describedby")!)?.textContent)
    .toBe("0 need attention, 1 working, 1 idle");
  expect(projectCell.querySelector('[data-lamp-status="working"]')).not.toBeNull();
  expect(projectCell.querySelector(".rail-running")?.textContent).toBe("1");
  projectCell.click();
  await nextTick();
  expect(host.querySelector(".room-header")?.textContent).toContain("garden");
  named(rail, "Expand projects").click();
  await nextTick();
  expect(host.querySelector('[aria-label="Project rail"]')).toBeNull();
  browser.localStorage.clear();
});

test("search opens matching folded rows, J and Space work on them and Peek restores focus", async () => {
  const { host } = chats();
  const inbox = host.querySelector(".list")!;
  projectFold(host).click();
  await nextTick();
  expect(inbox.querySelectorAll("[data-chat-row]")).toHaveLength(0);
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!;
  fill(search, "spring");
  await nextTick();
  const rows = inbox.querySelectorAll<HTMLElement>("[data-chat-row]");
  expect(rows).toHaveLength(2);
  rows[0]!.focus();
  key(rows[0]!, "j");
  await nextTick();
  expect(document.activeElement).toBe(rows[1]!);
  key(rows[1]!, " ");
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.textContent).toContain(rows[1]!.getAttribute("aria-label")!);
  expect(peek.querySelector(".terminal-view")).toBeNull();
  key(peek, "Escape");
  await nextTick();
  expect(document.activeElement).toBe(rows[1]!);
  key(search, "Escape");
  await nextTick();
  expect(search.value).toBe("");
  browser.localStorage.clear();
});

test("J advances and K goes back in a sidebar with three rows", async () => {
  const third: Entity = { entity: "session", value: {
    ...session.value, id: crypto.randomUUID(), title: "Third chat", updatedAt: "2026-12-03T11:00:00.000Z",
  } };
  const newer: Entity = { entity: "session", value: { ...second.value, updatedAt: "2026-12-03T13:00:00.000Z" } };
  const { host } = chats("#/", "live", [project, session, newer, third]);
  const rows = host.querySelectorAll<HTMLElement>("[data-chat-row]");
  expect([...rows].map((row) => row.getAttribute("aria-label"))).toEqual(["Seed catalog", "Workbench", "Third chat"]);
  rows[1]!.focus();
  key(rows[1]!, "j");
  await nextTick();
  expect(document.activeElement === rows[2]).toBe(true);
  key(rows[2]!, "k");
  await nextTick();
  expect(document.activeElement === rows[1]).toBe(true);
});

test("Settings shows both saved appearance choices", async () => {
  writeThemeChoice("system");
  writePaletteChoice("orchid");
  const { host } = chats();
  await nextTick();
  const button = named(host, "Settings");
  expect(button.getAttribute("aria-haspopup")).toBe("dialog");
  button.click();
  await settleChatDialog();
  const dialog = host.querySelector('[role="dialog"]')!;
  expect([...dialog.querySelectorAll<HTMLInputElement>("input:checked")].map((choice) =>
    (choice.getAttribute("aria-label") ?? choice.closest("label")?.textContent)?.trim())).toEqual(["System", "Orchid"]);
  expect(host.querySelector(".chats-view")?.getAttribute("data-chats-palette")).toBe("orchid");
});

test("palette ranks roster matches, supports Peek, and ignores shortcut in a field or IME", async () => {
  const { host } = chats();
  const root = host.querySelector(".chats-view")!;
  const field = host.querySelector('[aria-label="Search chats"]')!;
  key(field, "k", { metaKey: true });
  key(root, "k", { ctrlKey: true, isComposing: true });
  await nextTick();
  expect(host.querySelector(".command-palette")).toBeNull();
  key(root, "k", { ctrlKey: true });
  await nextTick();
  await filterPalette(host, "seed");
  const result = host.querySelector<HTMLElement>('[role="option"]')!;
  expect(result.textContent).toContain("Seed catalog");
  result.focus();
  key(result, " ");
  await settleChatDialog();
  expect(host.querySelector(".command-palette")).toBeNull();
  expect(host.querySelector('[aria-label="Peek"]')?.textContent).toContain("Seed catalog");
});

test("palette search leaves Space to text entry and keeps Peek closed", async () => {
  const { host } = chats();
  named(host, "Command palette").click();
  await nextTick();
  await filterPalette(host, "Seed");
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search commands"]')!;
  expect(key(search, " ").defaultPrevented).toBe(false);
  expect(host.querySelector(".command-palette")).not.toBeNull();
  expect(host.querySelector('[aria-label="Peek"]')).toBeNull();
});

test("an empty project offers its first agent, and opening the tower can return to the session", async () => {
  const agent: Entity = {
    entity: "agent",
    value: { id: crypto.randomUUID(), sessionId: secondId, worktreeId: id, role: "reviewer",
      profile: "local", mode: "terminal", capabilities: ["terminal"], status: { value: "unknown", source: "lifecycle", observedAt: stamp } },
  };
  const { host } = chats("#/project/" + id, "live", [project, session, second, worktree, agent,
    { entity: "agent", value: { ...agent.value, id: crypto.randomUUID(), role: "tester" } }]);
  expect(host.querySelector(".lead-offer")?.textContent).toContain("Let a lead run the work");
  named(host, "Open reviewer").click();
  await nextTick();
  expect(host.querySelector(".room-header h2")?.textContent).toBe("Seed catalog");
  expect(host.textContent).toContain("This agent has no terminal.");
  named(host, "Sessions").click();
  await nextTick();
  const tower = host.querySelector('[aria-label="Project sessions"]')!;
  expect(tower).not.toBeNull();
  tower.querySelector<HTMLButtonElement>(`[data-session="${secondId}"]`)?.click();
  await nextTick();
  expect(host.querySelector(".room-empty")?.textContent).toContain("This session has no terminal.");
});

test("palette actions change the theme", async () => {
  const { host } = chats();
  async function run(label: string, searchText: string) {
    named(host, "Command palette").click();
    await nextTick();
    await filterPalette(host, searchText);
    const option = [...host.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === label);
    expect(option).toBeDefined();
    option!.click();
    await nextTick();
  }
  await run("Toggle theme", "toggle");
  expect(host.querySelector(".chats-view")?.getAttribute("data-chats-theme")).toBe("dark");
});

function approvalRequest(overrides: Partial<import("@lanehouse/contracts").ChatApprovalRequest> = {}) {
  return {
    id: crypto.randomUUID(), revision: 9, turnId: crypto.randomUUID(), askedAt: stamp, entryId: "tool:approval",
    state: "pending", tool: "Bash", reviewable: true, actions: ["allow_once", "deny"],
    summary: { kind: "command", command: "printf '<b>literal</b>  \u2800\u00a0\uE000\u0378\uFFFC\uFFFD'", description: "Print a line" },
    reason: "<i>Review</i>", blockedPath: "/tmp/demo",
    ...overrides,
  } as import("@lanehouse/contracts").ChatApprovalRequest;
}

function approvalView(request: ReturnType<typeof approvalRequest>) {
  return {
    approvals: [request], activeRequestId: request.id,
    turn: { id: request.turnId, outcome: "running" as const }, interrupt: "available" as const,
    status: { value: "waiting_approval" as const, source: "protocol" as const, observedAt: stamp },
  };
}

function writeApproval(text = "é") {
  return approvalRequest({ tool: "Write", summary: { kind: "file_write", path: "/tmp/demo", content: {
    excerpt: "", units: text.length, bytes: new TextEncoder().encode(text).length,
  } } });
}

function approvalPage(request: ReturnType<typeof approvalRequest>, text = "é"): ChatApprovalPage {
  return { generation: id, requestId: request.id, revision: request.revision, field: "content", offset: 0, state: "ready", text };
}

function allowOnce(host: Element) {
  return named(host.querySelector(".approval-card")!, "Allow once") as HTMLButtonElement;
}

async function renderApproval() {
  for (let index = 0; index < 12; index++) await nextTick();
}

test.each(["input", "textarea", "contenteditable", "button"] as const)(
  "a background approval preserves focus on %s", async (kind) => {
    const { host, update } = protocolRoom();
    const field = document.createElement(kind === "contenteditable" ? "div" : kind);
    if (kind === "contenteditable") {
      field.contentEditable = "true";
      field.tabIndex = 0;
    }
    host.append(field);
    field.focus();
    await update(approvalView(approvalRequest()));
    await renderApproval();
    expect(document.activeElement === field).toBe(true);
  },
);

test("a background approval takes focus from the room heading", async () => {
  const { host, update } = protocolRoom();
  host.querySelector<HTMLElement>(".room-header h2")!.focus();
  await update(approvalView(approvalRequest()));
  await renderApproval();
  expect(document.activeElement === host.querySelector(".approval-card")).toBe(true);
});

test.each([
  ["a live connection", "live", true],
  ["an in-socket resync", "reconnecting", true],
  ["a disconnected socket", "reconnecting", false],
] as const)("Peek approval during %s", async (_description, connection, welcomed) => {
  const waiting = chatAgent("waiting_approval");
  waiting.value.mode = "protocol";
  const { host } = chats("#/", connection, [project, worktree, session, waiting], (runtime) => {
    if (welcomed) runtime.state.chatProfiles = [];
  });
  named(host, "Peek at Workbench").click();
  await nextTick();
  const peek = host.querySelector('[aria-label="Peek"]')!;
  expect(peek.textContent).toContain(connection === "live" ? "Asks for your approval" : "Loading status…");
  expect(peek.textContent?.includes("Open approval")).toBe(welcomed);
  if (welcomed) expect((named(peek, "Open approval") as HTMLButtonElement).disabled).toBe(connection !== "live");
});

test.each([
  ["a wrong page offset", { offset: 1 }],
  ["a UTF-8 byte mismatch", { text: "x" }],
] as const)("a file approval rejects %s", async (_label, mismatch) => {
  const { host, runtime, update } = protocolRoom();
  const request = writeApproval();
  runtime.readApprovalDetail = async () => ({ ...approvalPage(request), ...mismatch });
  await update(approvalView(request));
  await renderApproval();
  expect(allowOnce(host).disabled).toBe(true);
  expect(host.textContent).toContain("Could not read all file text.");
});

test("a file approval ignores a runtime detail frame for the wrong offset", async () => {
  const sent: ClientMessage[] = [];
  const socket = {
    binaryType: "arraybuffer", onclose: null,
    onopen: null as ((event: Event) => void) | null,
    onmessage: null as ((event: MessageEvent) => void) | null,
    send(frame: string) { sent.push(JSON.parse(frame)); }, close() {},
  } satisfies Socket;
  const push = (...frames: ServerMessage[]) => {
    for (const frame of frames) socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  };
  const runtime = new ClientRuntime({ origin: browser.location.origin, schedule: () => () => {}, openSocket: () => socket,
    fetch: async (url) => Response.json(url.endsWith(BROWSER_SESSION_PATH) ? { token: "test-session" } : { ticket: "test-ticket" }),
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const incoming = shallowRef<ChatView>();
  const target = { agentId: crypto.randomUUID(), sessionId: id };
  runtime.watchChat(target, (view) => { incoming.value = view; });
  const host = mount(() => h(ConversationPanel, { view: incoming.value, runtime, draft: { text: "" }, live: true, readOnly: false }));
  try {
    await runtime.start("test-pairing-code");
    socket.onopen?.(new Event("open"));
    const cursor = { streamId: id, afterSeq: 0 };
    push({ type: "welcome", version: PROTOCOL_VERSION, serverLaunchId: id, chatProfiles: [{ id: "claude", label: "Claude" }] },
      { type: "state.snapshot.begin", snapshotId: id, cursor },
      { type: "state.snapshot.end", snapshotId: id, parts: 0 }, { type: "state.ready", cursor });
    await renderApproval();
    const watch = sent.find((frame) => frame.type === "chat.watch")!;
    const request = writeApproval();
    const page: ChatPage = { ...target, type: "chat.page", watchId: watch.watchId, before: request.id,
      entries: [], gap: false, history: { revision: id }, approvalDetail: { ...approvalPage(request), offset: 1 } };
    push({ ...target, ...approvalView(request), watchId: watch.watchId, type: "chat.view", generation: id,
      revision: 1, state: "ready", entries: [], truncated: false });
    await renderApproval();
    expect(sent.at(-1)).toMatchObject({ type: "chat.approval.detail", offset: 0 });
    push(page);
    await renderApproval();
    expect(allowOnce(host).disabled).toBe(true);
    expect(host.textContent).toContain("Reading file text");
    push({ ...page, approvalDetail: approvalPage(request) });
    await renderApproval();
    expect(allowOnce(host).disabled).toBe(false);
  } finally {
    runtime.stop();
  }
});

test("a pending Stop disables approval decisions before the server view changes", async () => {
  const { host, runtime, update } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = mock(() => receipt.promise);
  await update(approvalView(approvalRequest()));
  const allow = allowOnce(host);
  expect(allow.disabled).toBe(false);
  await settledButton(host);
  named(host, "Stop").click();
  // The handler must reject a decision even before Vue updates the button.
  allow.click();
  await nextTick();
  expect(allow.disabled).toBe(true);
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({ op: "chat.interrupt" }));
  receipt.resolve(chatReceipt(id, { status: "applied" }));
});

test("a Write after Bash keeps Allow once disabled until the first file page arrives", async () => {
  const { host, runtime, update } = protocolRoom();
  const firstPage = Promise.withResolvers<ChatApprovalPage>();
  runtime.readApprovalDetail = mock(() => firstPage.promise);
  await update(approvalView(approvalRequest()));
  expect(allowOnce(host).disabled).toBe(false);
  const write = writeApproval();
  await update(approvalView(write));
  expect(allowOnce(host).disabled).toBe(true);
  expect(runtime.readApprovalDetail).toHaveBeenCalledTimes(1);
  firstPage.resolve(approvalPage(write));
  await renderApproval();
  expect(allowOnce(host).disabled).toBe(false);
});

function proposedPlan(markdown: string) {
  return approvalRequest({ tool: "ExitPlanMode", reason: undefined, blockedPath: undefined, summary: {
    kind: "plan", plan: { excerpt: "", units: markdown.length, bytes: new TextEncoder().encode(markdown).length },
  } });
}

test("plan approval waits for the full Markdown and renders it using chat safety rules", async () => {
  const { host, runtime, update } = protocolRoom();
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  const first = "# Build outline\n\n- **Review inputs**\n";
  const last = "\n<script>plain text</script>\n\n[unsafe](javascript:alert(1))\n\n[Docs](https://example.test/)";
  const request = proposedPlan(first + last);
  const remaining = Promise.withResolvers<ChatApprovalPage>();
  runtime.readApprovalDetail = mock(({ watchId: _, ...args }) => args.offset === 0 ?
    Promise.resolve({ ...args, state: "ready", text: first, nextOffset: first.length }) : remaining.promise);
  await update(approvalView(request));
  const card = host.querySelector<HTMLElement>(".approval-card")!;
  const approve = named(card, "Approve") as HTMLButtonElement;
  expect(approve.disabled).toBe(true);
  expect(card.querySelector(".approval-body h1")).toBeNull();
  expect(runtime.readApprovalDetail).toHaveBeenLastCalledWith(expect.objectContaining({ field: "plan", offset: first.length }));
  remaining.resolve({ generation: id, requestId: request.id, revision: request.revision, field: "plan",
    offset: first.length, state: "ready", text: last });
  await renderApproval();
  expect(approve.disabled).toBe(false);
  expect(card.querySelector(".approval-body h1")?.textContent).toBe("Build outline");
  expect(card.querySelector(".approval-body ul strong")?.textContent).toBe("Review inputs");
  expect(card.querySelector("script")).toBeNull();
  expect(card.querySelector(".approval-body")?.textContent).toContain("<script>plain text</script>");
  expect([...card.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://example.test/"]);
  expect(key(card, "Enter").defaultPrevented).toBe(true);
  expect(key(approve, "Enter").defaultPrevented).toBe(false);
  expect(key(card.querySelector("a")!, "Enter").defaultPrevented).toBe(false);
  expect(runtime.command).not.toHaveBeenCalled();
  approve.click();
  expect(runtime.command).toHaveBeenCalledWith(expect.objectContaining({ op: "approval.decide",
    args: expect.objectContaining({ requestId: request.id, decision: "allow_once" }),
  }), expect.any(String));
});

test.each(["Try the cached path.\nCheck the budget.", ""])("Keep planning sends optional plan feedback %j", async (reason) => {
  const { host, runtime, update } = protocolRoom();
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  const request = proposedPlan("Review me");
  await update(approvalView(request));
  const card = host.querySelector<HTMLElement>(".approval-card")!;
  const field = card.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(field.labels?.[0]?.textContent).toContain("Feedback for Keep planning");
  expect(key(field, "Enter").defaultPrevented).toBe(false);
  fill(field, reason);
  const keepPlanning = named(card, "Keep planning");
  expect(key(keepPlanning, "Enter").defaultPrevented).toBe(false);
  keepPlanning.click();
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith({ op: "approval.decide", args: {
    sessionId: id, agentId: expect.any(String), generation: id, requestId: request.id, revision: request.revision,
    decision: "deny", ...(reason && { reason }),
  } }, expect.any(String));
});

test("a file approval omits the scroll hint when the full text fits", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = writeApproval();
  runtime.readApprovalDetail = async () => approvalPage(request);
  await update(approvalView(request));
  await renderApproval();
  expect(host.textContent).toContain("All file text loaded.");
  expect(host.textContent).not.toContain("Scroll to review it.");
});

test("replacing the runtime watch invalidates completed file review before a new view arrives", async () => {
  const { host, runtime, update, replaceWatch } = protocolRoom();
  const request = writeApproval();
  const first = Promise.withResolvers<ChatApprovalPage>();
  const second = Promise.withResolvers<ChatApprovalPage>();
  runtime.readApprovalDetail = mock(({ watchId }) => watchId === id ? first.promise : second.promise);
  const change = approvalView(request);
  await update(change);
  first.resolve(approvalPage(request));
  await renderApproval();
  expect(allowOnce(host).disabled).toBe(false);
  const watchId = crypto.randomUUID();
  replaceWatch(watchId);
  await renderApproval();
  expect(allowOnce(host).disabled).toBe(true);
  expect(runtime.readApprovalDetail).toHaveBeenCalledTimes(1);
  await update({ ...change, watchId });
  expect(runtime.readApprovalDetail).toHaveBeenLastCalledWith(expect.objectContaining({ watchId, offset: 0 }));
  second.resolve(approvalPage(request));
  await renderApproval();
  expect(allowOnce(host).disabled).toBe(false);
});

test("approval command text is inert and Enter never allows, even on the Allow once button", async () => {
  const { host, runtime, update, view } = protocolRoom();
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.command = mock(() => receipt.promise);
  const request = approvalRequest({ subagent: "child_1" });
  await update({ ...approvalView(request), requests: [questionRequest()] });
  const card = host.querySelector<HTMLElement>(".approval-card")!;
  expect(card).not.toBeNull();
  expect(card).toBe(document.activeElement as unknown as HTMLElement);
  expect(host.querySelector(".question-deck")).toBeNull();
  expect(card.querySelector("b, i")).toBeNull();
  expect(card.textContent).toContain("<b>literal</b>  ");
  for (const name of ["U+2800", "U+00A0", "U+E000", "U+0378", "U+FFFC", "U+FFFD"]) expect(card.textContent).toContain(name);
  expect(card.textContent).toContain("<i>Review</i>");
  expect(card.textContent).toContain("Requested by a subagent.");
  const allow = named(card, "Allow once") as HTMLButtonElement;
  expect(key(card, "Enter").defaultPrevented).toBe(true);
  allow.focus();
  expect(key(allow, "Enter").defaultPrevented).toBe(true);
  key(card, "Escape");
  expect(runtime.command).not.toHaveBeenCalled();
  allow.click();
  await nextTick();
  expect(runtime.command).toHaveBeenCalledWith({ op: "approval.decide", args: {
    sessionId: id, agentId: view.agentId, generation: id,
    requestId: request.id, revision: 9, decision: "allow_once",
  } }, expect.any(String));
  expect((named(card, "Deny") as HTMLButtonElement).disabled).toBe(true);
  expect((named(host, "Stop") as HTMLButtonElement).disabled).toBe(false);
  receipt.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  for (let index = 0; index < 5; index++) await nextTick();
  expect(host.querySelector(".approval-card")).toBeNull();
  expect(host.textContent).toContain("This approval is no longer pending.");
});

test("file approval requires complete matching pages for both Edit fields and resumes a failed read", async () => {
  const { host, runtime, update } = protocolRoom();
  const part = (text: string) => ({ excerpt: text.slice(0, 1), units: text.length, bytes: new TextEncoder().encode(text).length });
  const oldText = "a👨‍👩‍👧";
  const newText = "<strong>new</strong>";
  const request = approvalRequest({ tool: "Edit", summary: {
    kind: "file_edit", path: "/tmp/sample.txt", oldText: part(oldText), newText: part(newText),
  } });
  const readers: { args: Parameters<ClientRuntime["readApprovalDetail"]>[0];
    result: ReturnType<typeof Promise.withResolvers<import("@lanehouse/contracts").ChatApprovalPage>> }[] = [];
  runtime.readApprovalDetail = (args) => {
    const result = Promise.withResolvers<import("@lanehouse/contracts").ChatApprovalPage>();
    readers.push({ args, result });
    return result.promise;
  };
  const settlePage = async (text: string, nextOffset?: number) => {
    const { args: { watchId: _, ...args }, result } = readers.at(-1)!;
    result.resolve({ ...args, state: "ready", text, nextOffset });
    for (let index = 0; index < 5; index++) await nextTick();
  };
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  await update(approvalView(request));
  const card = host.querySelector(".approval-card")!;
  expect(card).not.toBeNull();
  const allow = named(card, "Allow once") as HTMLButtonElement;
  expect(allow.disabled).toBe(true);
  expect(readers.map(({ args }) => [args.field, args.offset])).toEqual([["oldText", 0]]);
  await settlePage("a👨", 3);
  expect(allow.disabled).toBe(true);
  expect(readers.at(-1)?.args).toMatchObject({ field: "oldText", offset: 3 });
  await settlePage("‍👩‍👧");
  expect(allow.disabled).toBe(true);
  expect(readers.at(-1)?.args).toMatchObject({ field: "newText", offset: 0 });
  readers.at(-1)!.result.reject(new Error("Fixture failure"));
  for (let index = 0; index < 5; index++) await nextTick();
  expect(card.textContent).toContain("Could not read");
  named(card, "Retry file read").click();
  expect(readers.at(-1)?.args).toMatchObject({ field: "newText", offset: 0 });
  await settlePage(newText);
  expect(allow.disabled).toBe(false);
  expect(card.textContent).toContain(oldText);
  expect(card.textContent).toContain(newText);
  expect(card.querySelector(".approval-text strong")).toBeNull();
});

test.each([20, 21])("the command card warns about %i blank lines only above the threshold", async (count) => {
  const { host, update } = protocolRoom();
  const command = "# Review\r\n" + " \t\r\n".repeat(count);
  await update(approvalView(approvalRequest({ summary: { kind: "command", command } })));
  const footer = host.querySelector(".approval-footer")!;
  if (count > 20) expect(footer.textContent).toContain(`Contains ${count} blank lines in a row.`);
  else expect(footer.textContent).not.toContain("blank lines");
  expect(allowOnce(host).disabled).toBe(false);
});

test("a ready room opts sends into approvals", async () => {
  const { host, runtime } = protocolRoom();
  const send = mock((_args: Parameters<ClientRuntime["sendChat"]>[0]) =>
    ({ id, receipt: Promise.resolve(chatReceipt(id, { status: "applied" })) }));
  runtime.sendChat = send;
  const input = host.querySelector<HTMLTextAreaElement>("#conversation-message")!;
  fill(input, "First prompt");
  await nextTick();
  named(host, "Send").click();
  expect(send.mock.calls[0]?.[0]).toMatchObject({ text: "First prompt", approvals: true });
});

test("an active question has priority over a queued approval, and the newest approval revision is used", async () => {
  const { host, runtime, update } = protocolRoom();
  const question = questionRequest();
  const approval = approvalRequest();
  const change = approvalView(approval);
  await update({ ...change, requests: [question], activeRequestId: question.id });
  expect(currentDeck(host)).toBeDefined();
  expect(host.querySelector(".approval-card")).toBeNull();
  await update(change);
  expect(host.querySelector(".question-deck")).toBeNull();
  const updated = { ...approval, revision: approval.revision + 1 };
  await update({ ...change, approvals: [updated] });
  const command = mock((_input: unknown, commandId?: string) =>
    Promise.resolve(chatReceipt(commandId!, { status: "outcome_unknown" })));
  const status = mock(async (commandId: string) => chatReceipt(commandId, { status: "applied" }));
  runtime.command = command;
  runtime.commandStatus = status;
  named(host.querySelector(".approval-card")!, "Deny").click();
  for (let index = 0; index < 8; index++) await nextTick();
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0]?.[0]).toMatchObject({ op: "approval.decide",
    args: { requestId: approval.id, revision: updated.revision, decision: "deny" },
  });
  const commandId = command.mock.calls[0]?.[1];
  if (!commandId) throw new Error("Missing approval command ID");
  expect(status.mock.calls).toEqual([[commandId]]);
  expect(host.querySelector(".approval-card")).toBeNull();
});

test("a page from a retired watch cannot enable Allow once on the replacement card", async () => {
  const { host, runtime, update } = protocolRoom();
  const request = approvalRequest({ tool: "Write", summary: {
    kind: "file_write", path: "/tmp/demo", content: { excerpt: "x", units: 1, bytes: 1 },
  } });
  const first = Promise.withResolvers<import("@lanehouse/contracts").ChatApprovalPage>();
  const second = Promise.withResolvers<import("@lanehouse/contracts").ChatApprovalPage>();
  runtime.readApprovalDetail = mock((args) => args.watchId === id ? first.promise : second.promise);
  const change = approvalView(request);
  await update(change);
  const watchId = crypto.randomUUID();
  await update({ ...change, watchId });
  expect(runtime.readApprovalDetail).toHaveBeenCalledTimes(1);
  const page = { generation: id, requestId: request.id, revision: request.revision, field: "content", offset: 0,
    state: "ready", text: "x" } as const;
  first.resolve(page);
  for (let index = 0; index < 5; index++) await nextTick();
  const allow = named(host.querySelector(".approval-card")!, "Allow once") as HTMLButtonElement;
  expect(allow.disabled).toBe(true);
  expect(runtime.readApprovalDetail).toHaveBeenLastCalledWith({ watchId, generation: id, requestId: request.id,
    revision: request.revision, field: "content", offset: 0 });
  second.resolve(page);
  for (let index = 0; index < 5; index++) await nextTick();
  expect(allow.disabled).toBe(false);
});

test("approval tool rows keep the decision label separate from execution status", () => {
  const states = ["allowed", "denied", "cancelled", "ended"] as const;
  const host = mount(() => h("div", states.map((state) => h(ToolRow, { entry: {
    id: state, role: "tool", streaming: false, text: "", tool: { name: "Write", status: "unknown" },
    approval: { tool: "Write", state, summary: "<summary>Plain text</summary>" },
  } }))));
  expect([...host.querySelectorAll("[data-approval-state]")].map((label) => label.textContent))
    .toEqual(["Allowed", "Denied", "Cancelled", "Ended"]);
  expect(host.querySelectorAll('[data-tool-status="unknown"]')).toHaveLength(4);
  expect(host.querySelectorAll("summary")).toHaveLength(0);
});

test("an ended command step shows a neutral Ended label", () => {
  const host = mount(() => h(ToolRow, { entry: {
    id: "ended-command", role: "tool", streaming: false, text: "", tool: { name: "Shell", status: "ended" },
  } }));
  const label = host.querySelector('[data-tool-status="ended"]');
  expect(label?.textContent).toBe("Ended");
  expect(label?.classList.contains("sr-only")).toBe(false);
  expect(host.querySelector(".step-reason")).toBeNull();
});

const lanehouseTree: Entity = { entity: "worktree", value: {
  id, projectId: id, root: "/tmp/lanehouse/worktrees/garden/fix-login-0123456789abcdef",
  checkout: "/tmp/lanehouse/worktrees/garden/fix-login-0123456789abcdef", branch: "lanehouse/fix-login-3fa1c2",
  origin: "lanehouse", state: "ready", baseRef: "main", baseCommit: "a".repeat(40), createdAt: stamp,
} };

function whereChoice(dialog: HTMLDialogElement, value: "local" | "new_worktree") {
  return dialog.querySelector<HTMLInputElement>(`input[name=new-chat-where][value=${value}]`)!;
}

const readyCopy = { state: "repo", ref: "main", commit: "34fca75" } as const;
const probeWait = () => new Promise<void>((resolve) => setTimeout(resolve, 320));

test("New project skips managed worktree projects and preserves spaces in the selected parent", async () => {
  const baseProject: Entity = { ...project, value: { ...project.value, root: "/tmp/Projects /Garden" } };
  const managedProject: Entity = { ...project, value: { id: secondId, root: lanehouseTree.value.root } };
  const { host } = chats("#/project/" + secondId, "live", [baseProject, lanehouseTree, managedProject], (runtime) => {
    runtime.probeGit = async (root) => ({ state: "missing", root });
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, "Field Notes");
  await probeWait();
  expect(dialog.querySelector("output")?.textContent).toBe("/tmp/Projects /Field Notes");
});

test("New project defaults beside the known enclosing project", async () => {
  const outer: Entity = { ...project, value: { ...project.value, root: "/tmp/Projects/Garden" } };
  const inner: Entity = { ...project, value: { id: secondId, root: "/tmp/Projects/Garden/Notes" } };
  const { host } = chats("#/project/" + secondId, "live", [outer, inner], (runtime) => {
    runtime.probeGit = async (root) => ({ state: "missing", root });
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, "Field Notes");
  await probeWait();
  expect(dialog.querySelector("output")?.textContent).toBe("/tmp/Projects/Field Notes");
});

test("New project shows when the confirmed destination is inside another project", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state.projectHome = "/tmp/Projects";
    runtime.probeGit = async (root) => ({ state: "missing", root, insideProject: true });
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, "Field Notes");
  await probeWait();
  expect(dialog.textContent).toContain("This place is inside another project. That project will not include the new files.");
});

test("New chat describes the chosen mode of the chosen agent under the field", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude" }, { id: "codex-chat", label: "Codex" }];
    runtime.probeGit = async () => ({ state: "not_repo" });
  });
  const dialog = await openNewChat(host);
  const mode = dialog.querySelector<HTMLSelectElement>("#new-chat-mode")!;
  const line = () => dialog.querySelector(`#${mode.getAttribute("aria-describedby")}`)?.textContent;
  expect(line()).toStartWith("Runs as you:");
  mode.value = "plan";
  mode.dispatchEvent(new window.Event("change", { bubbles: true }));
  await nextTick();
  expect(line()).toBe("Writes a plan and waits for your approval before it edits files. Commands it runs meanwhile can still change something.");
  dialog.querySelector<HTMLInputElement>('input[value="codex-chat"]')!.click();
  await nextTick();
  expect(line()).toBe("For planning. Can read, and asks before it changes a file or goes online.");
});

test("New project describes its default full access before creating a folder", async () => {
  const { host } = chats("#/", "live", [], (runtime) => { runtime.state.projectHome = "/tmp/Projects"; });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  expect(dialog.textContent).toContain("Full access. Runs as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts.");
  expect(dialog.querySelector("select")).toBeNull();
});

test.each(["quick submit", "unavailable"] as const)("remembered separate copy never submits in the real folder on %s", async (when) => {
  const root = project.value.root;
  browser.localStorage.setItem(preferences + "where", JSON.stringify({ [root]: "new_worktree" }));
  const pending = Promise.withResolvers<undefined>();
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async () => when === "quick submit" ? pending.promise : { state: "unavailable" };
  });
  const dialog = await openNewChat(host);
  if (when === "unavailable") await probeWait();
  submitNewChat(dialog);
  pending.resolve(undefined);
  await settleChatDialog();
  expect(command).not.toHaveBeenCalled();
  expect(dialog.textContent).toContain("Lanehouse couldn’t check whether this folder supports a separate copy.");
  named(dialog, "Use this folder").click();
  await nextTick();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls[0]?.[0].args).toMatchObject({ projectRoot: root });
  expect(command.mock.calls[0]?.[0].args).not.toHaveProperty("workspace");
});

test.each(["chosen", "opened"] as const)("New chat keeps the %s agent while it is unavailable", async (how) => {
  const available = [{ id: "conversation", label: "Claude Code" }, { id: "codex-chat", label: "Codex" }];
  const profiles = shallowRef<readonly { id: string; label: string; unavailable?: string }[]>(available);
  const start = mock<(...args: unknown[]) => void>(() => {});
  const host = mount(() => h(NewChatDialog, { initialFolder: "/tmp/agent-choice", folders: [],
    initialProfile: how === "opened" ? "codex-chat" : undefined, profiles: profiles.value,
    canStart: true, busy: false, folderWasDisclosed: () => true, onStart: start }));
  await nextTick();
  const dialog = newChatDialog(host);
  const selected = () => dialog.querySelector<HTMLInputElement>('[name="new-chat-agent"]:checked')?.value;
  if (how === "chosen") {
    const codex = dialog.querySelector<HTMLInputElement>('[name="new-chat-agent"][value="codex-chat"]')!;
    codex.checked = true;
    codex.dispatchEvent(new window.Event("change", { bubbles: true }));
  }
  expect(selected()).toBe("codex-chat");
  profiles.value = [available[0]!, { ...available[1]!, unavailable: "Codex not found" }];
  await nextTick();
  expect(selected()).toBe("codex-chat");
  expect(dialog.textContent).toContain("Codex not found");
  expect((named(dialog, "Start chat") as HTMLButtonElement).disabled).toBe(true);
  submitNewChat(dialog);
  expect(start).not.toHaveBeenCalled();
  profiles.value = [available[0]!];
  await nextTick();
  expect(selected()).toBe("codex-chat");
  expect((named(dialog, "Start chat") as HTMLButtonElement).disabled).toBe(true);
  profiles.value = available;
  await nextTick();
  expect(selected()).toBe("codex-chat");
  expect((named(dialog, "Start chat") as HTMLButtonElement).disabled).toBe(false);
  submitNewChat(dialog);
  expect(start.mock.calls[0]?.[3]).toBe("codex-chat");
});

test("New chat waits for another submit if the agent changes during the folder check", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ClientRuntime["probeGit"]>>>();
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.command = command;
    runtime.probeGit = () => pending.promise;
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude Code" }, { id: "codex-chat", label: "Codex" }];
  });
  const dialog = await openNewChat(host);
  const root = "/tmp/agent-choice";
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, root);
  submitNewChat(dialog);
  await nextTick();
  const codex = dialog.querySelector<HTMLInputElement>('[name="new-chat-agent"][value="codex-chat"]')!;
  codex.checked = true;
  codex.dispatchEvent(new window.Event("change", { bubbles: true }));
  pending.resolve({ state: "not_repo", root });
  await settleChatDialog();
  expect(command).not.toHaveBeenCalled();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls[0]?.[0].args).toMatchObject({ projectRoot: root, profile: "codex-chat" });
});

test("New chat rechecks a folder kept after setup failed and can start in it", async () => {
  const root = project.value.root;
  const alias = "/tmp/shortcut-to-garden";
  let kept = false;
  const command = mock<ClientRuntime["command"]>(async (frame) => {
    if (frame.op === "session.open" && frame.args.workspace?.kind === "new_project") {
      kept = true;
      return { ...openedChat, status: "rejected", code: "PROJECT_SETUP_FAILED", result: { projectRoot: root } };
    }
    return openedChat;
  });
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (path) => kept && path === root ? { state: "not_repo", root } : { state: "missing", root };
  });
  const dialog = await openNewChat(host);
  const folder = dialog.querySelector<HTMLInputElement>("#new-chat-folder")!;
  fill(folder, alias);
  await probeWait();
  submitNewChat(dialog);
  await settleChatDialog();
  named(dialog, "Create folder and start chat").click();
  await probeWait();
  expect(dialog.textContent).toContain("Lanehouse couldn’t save its first version.");
  expect(dialog.textContent).not.toContain("Create folder and start chat");
  expect(named(dialog, "Start chat")).toBeDefined();
  expect(folder.value).toBe(root);
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls.map(([frame]) => frame.op === "session.open" && frame.args.workspace?.kind))
    .toEqual(["new_project", undefined]);
  expect(command.mock.calls[1]?.[0].args).toMatchObject({ projectRoot: root });
});

test("New chat refreshes a missing folder on refusal and requires an explicit create click", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ ...openedChat, status: "rejected", code: "NOT_FOUND" }));
  let gone = false;
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (root) => gone ? { state: "missing", root } : readyCopy;
  });
  const dialog = await openNewChat(host);
  await probeWait();
  gone = true;
  submitNewChat(dialog);
  await probeWait();
  const create = named(dialog, "Create folder and start chat");
  expect(dialog.querySelector("output")?.textContent).toBe(project.value.root);
  submitNewChat(dialog);
  create.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 2 }));
  await settleChatDialog();
  expect(command.mock.calls).toHaveLength(1);
  create.click();
  await settleChatDialog();
  expect(command.mock.calls[1]?.[0].args).toMatchObject({ workspace: { kind: "new_project", confirmedRoot: project.value.root } });
});

test("New chat offers a separate copy only after the folder probe and remembers it", async () => {
  let release!: () => void;
  const command = mock<ClientRuntime["command"]>(async (request) =>
    request.op === "session.open" && "workspace" in request.args
      ? new Promise((resolve) => { release = () => resolve(openedChat); }) : openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (root) => root === project.value.root ? readyCopy : { state: "not_repo" };
  });
  let dialog = await openNewChat(host);
  expect(whereChoice(dialog, "new_worktree")).toBeNull();
  await probeWait();
  expect(whereChoice(dialog, "local").checked).toBe(true);
  whereChoice(dialog, "new_worktree").click();
  await nextTick();
  expect(dialog.textContent).toContain("A separate copy lets you try changes without changing this folder.");
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-name")!, "Fix login");
  submitNewChat(dialog);
  await nextTick();
  expect(dialog.querySelector("[type=submit]")!.textContent).toBe("Creating separate copy…");
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: {
    projectRoot: project.value.root, profile: "conversation", mode: "bypass", title: "Fix login", workspace: { kind: "new_worktree" },
  } }]]);
  release();
  await settleChatDialog();
  dialog = await openNewChat(host);
  await probeWait();
  expect(whereChoice(dialog, "new_worktree").checked).toBe(true);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, "/tmp/elsewhere");
  await probeWait();
  expect(whereChoice(dialog, "new_worktree")).toBeNull();
  expect(dialog.textContent).toContain("Separate copies need a Git project with a saved version.");
});

test("New chat ignores a late positive probe for a previously typed folder", async () => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const old = Promise.withResolvers<typeof readyCopy>();
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (root) => root === "/tmp/old" ? old.promise : { state: "not_repo" };
  });
  const dialog = await openNewChat(host);
  const input = dialog.querySelector<HTMLInputElement>("#new-chat-folder")!;
  fill(input, "/tmp/old");
  await probeWait();
  fill(input, "/tmp/current");
  await probeWait();
  old.resolve(readyCopy);
  await settleChatDialog();
  expect(whereChoice(dialog, "new_worktree")).toBeNull();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls[0]?.[0].args).toMatchObject({ projectRoot: "/tmp/current" });
  expect(command.mock.calls[0]?.[0].args).not.toHaveProperty("workspace");
});

test("chat mode follows the resolved project folder and saves an explicit choice there", async () => {
  const canonical = "/tmp/Studio";
  const alias = "/tmp/link-to-studio";
  const command = mock<ClientRuntime["command"]>(async () => ({
    ...openedChat, result: { ...openedChat.result, projectRoot: canonical },
  }));
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (root) => ({ state: "not_repo", ...(root !== "/tmp/missing" && { root: canonical }) });
  });
  let dialog = await openNewChat(host);
  const enter = async (root: string) => {
    fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, root);
    await new Promise((resolve) => setTimeout(resolve, 270));
    await nextTick();
    return dialog.querySelector<HTMLSelectElement>("#new-chat-mode")!;
  };
  const mode = await enter(alias);
  mode.value = "default";
  mode.dispatchEvent(new window.Event("change", { bubbles: true }));
  submitNewChat(dialog);
  await settleChatDialog();
  expect(browser.localStorage.getItem(preferences + "mode." + canonical)).toBe("default");
  expect(browser.localStorage.getItem(preferences + "mode." + alias)).toBeNull();
  dialog = await openNewChat(host);
  for (const root of [canonical, canonical + "/", "/tmp/studio", alias]) expect((await enter(root)).value).toBe("default");
  expect((await enter("/tmp/missing")).value).toBe("bypass");
});

test.each(["new_worktree", "local"] as const)("a folder's saved Where applies until the user picks one; then %s stays", async (pick) => {
  browser.localStorage.setItem(preferences + "where", JSON.stringify({ "/tmp/saved": "new_worktree" }));
  const start = mock(() => {});
  const host = mount(() => h(NewChatDialog, { initialFolder: "", folders: [], folderWasDisclosed: () => true,
    canStart: true, busy: false, onStart: start, probe: async () => readyCopy }));
  const dialog = newChatDialog(host);
  const folder = async (path: string) => {
    fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, path);
    await probeWait();
  };
  await folder("/tmp/saved");
  expect(whereChoice(dialog, "new_worktree").checked).toBe(true);
  await folder("/tmp/other");
  expect(whereChoice(dialog, "local").checked).toBe(true);
  // For Local this is the choice already shown: clicking it is still a pick.
  whereChoice(dialog, pick).click();
  await nextTick();
  await folder("/tmp/other/deeper");
  expect(whereChoice(dialog, pick).checked).toBe(true);
  await folder("/tmp/saved");
  expect(whereChoice(dialog, pick).checked).toBe(true);
  submitNewChat(dialog);
  expect(start.mock.calls as unknown[][]).toEqual([["/tmp/saved", undefined, pick, "conversation", "bypass", false, undefined, false]]);
});

test.each([
  ["UNSUPPORTED_OPERATION", undefined, "Separate copies need a Git project with a saved version."],
  ["WORKTREE_FAILED", "fatal: invalid reference: main", "Could not create the separate copy."],
  ["UNAVAILABLE", "Worktree kept at /tmp/lanehouse/worktrees/example.", "Could not create the session. The terminal service is reconnecting. Try again in a moment."],
] as const)("New worktree shows %s in the dialog", async (code, detail, message) => {
  const command = mock<ClientRuntime["command"]>(async () => ({
    type: "command.ack", status: "rejected", code, commandId: id, requestId: id, ...(detail && { detail }),
  }));
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async () => readyCopy;
  });
  const dialog = await openNewChat(host);
  await probeWait();
  whereChoice(dialog, "new_worktree").click();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(dialog.isConnected).toBe(true);
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe(message);
  expect(dialog.querySelector("details code")?.textContent).toBe(code);
  expect(dialog.querySelector("details .detail:not([data-where-base])")?.textContent).toBe(detail);
});

test("a worktree chat shows its branch in Chat details and in its row", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, lanehouseTree, session]);
  await nextTick();
  named(host.querySelector(".room-header")!, "Chat details").click();
  await nextTick();
  const card = host.querySelector(".chat-details")!;
  expect(card.querySelector("[data-chat-branch]")?.textContent).toBe("lanehouse/fix-login-3fa1c2");
  expect(card.querySelector(".worktree")?.textContent).toBe("worktree");
  const rows = [...host.querySelectorAll<HTMLElement>(".list [data-chat-branch]")];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(row.textContent?.trim()).toBe("lanehouse/fix-login-3fa1c2");
  }
});

test("a Local chat shows no branch line even when its folder has a branch", async () => {
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session]);
  await nextTick();
  expect(host.querySelector("[data-chat-branch]")).toBeNull();
  expect(host.querySelector(".room-header h2")?.getAttribute("title")).toBe("spring");
});

// Git probe lines, Remove worktree…, Worktree missing.

test.each([
  [readyCopy, "Worktree from main @ 34fca75"],
  [{ state: "repo", ref: "HEAD", commit: "34fca75" }, "Worktree from detached HEAD @ 34fca75"],
  [{ state: "not_repo", reason: "no_commit" }, "The repository has no commit."],
  [{ state: "not_repo", reason: "untracked" }, "The current commit does not contain this subfolder."],
] as const)("New chat puts the Git probe result in Technical details (%o)", async (result, line) => {
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.probeGit = async () => result;
  });
  const dialog = await openNewChat(host);
  await probeWait();
  expect(dialog.querySelector("details [data-where-base]")?.textContent).toBe(line);
  expect(!!whereChoice(dialog, "new_worktree")).toBe(result.state === "repo");
});

test("New chat on a folder that is not a git repository shows Local only and sends a Local chat", async () => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const probes: string[] = [];
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = command;
    runtime.probeGit = async (root) => { probes.push(root); return { state: "not_repo" }; };
  });
  const dialog = await openNewChat(host);
  await probeWait();
  expect(probes).toEqual([project.value.root]);
  expect(dialog.querySelector("[data-where-note]")?.textContent).toBe("Separate copies need a Git project with a saved version.");
  expect(dialog.querySelector("input[name=new-chat-where]")).toBeNull();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls).toHaveLength(1);
  expect(command.mock.calls[0]![0]).toMatchObject({ op: "session.open", args: { projectRoot: project.value.root, profile: "conversation" } });
  expect("workspace" in command.mock.calls[0]![0].args).toBe(false);
});

function removeConfirm() {
  return document.querySelector<HTMLElement>("[data-remove-worktree-confirm]");
}

// Closed lanes in the lead's Lanes view. One on its own Lanehouse folder, one on a folder an open chat uses,
// one whose folder was removed.
function closedLaneRows() {
  const lead = { ...project, value: { ...(project as Extract<Entity, { entity: "project" }>).value, lead: { sessionId: id, name: "Workbench" } } };
  const tree = (name: string, state: "ready" | "removed") => ({ entity: "worktree" as const, value: {
    ...(lanehouseTree as Extract<Entity, { entity: "worktree" }>).value, id: crypto.randomUUID(),
    root: `/tmp/lanehouse/worktrees/garden/${name}`, checkout: `/tmp/lanehouse/worktrees/garden/${name}`, branch: `lanehouse/${name}`, state } });
  const own = tree("fix-a-1a2b3c", "ready");
  const shared = tree("fix-b-4d5e6f", "ready");
  const gone = tree("fix-c-7a8b9c", "removed");
  const busy = { entity: "session" as const, value: { ...(session as Extract<Entity, { entity: "session" }>).value, id: crypto.randomUUID(),
    title: "Still working here", worktreeId: shared.value.id } };
  const closed = (worktreeId: string, title: string, minute: string) => ({ entity: "lane" as const, value: { id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(), projectId: id, worktreeId, title, role: "fix", provider: "claude" as const, state: "closed" as const,
    startedAt: stamp, closedAt: `2026-12-03T13:${minute}:00.000Z` } });
  const lanes = [closed(own.value.id, "fix a", "03"), closed(shared.value.id, "fix b", "02"), closed(gone.value.id, "fix c", "01")];
  return { own, lanes, rows: [lead, worktree, session, own, shared, gone, busy, ...lanes] as Entity[] };
}

test("the Lanes view lists closed lanes newest first, with Remove worktree only where it can work", async () => {
  const { default: LanesView } = await import("../src/chats/LanesView.vue");
  const { lanes, rows } = closedLaneRows();
  const removing: string[] = [];
  const host = mount(() => h(LanesView, { project: projectChats(rows).projects.get(id)!, actions: () => [],
    onRemoveWorktree: (laneId: string) => removing.push(laneId) }));
  const closed = [...host.querySelectorAll<HTMLElement>("[data-closed-lane]")];
  expect(closed.map((row) => {
    const remove = row.querySelector<HTMLButtonElement>("[data-remove-lane-worktree]");
    return { id: row.querySelector(".lane-id")?.textContent, title: row.querySelector(".lane-title")?.textContent,
      branch: row.querySelector(".closed-branch")?.textContent, folder: row.querySelector(".closed-folder")?.textContent,
      remove: remove ? (remove.disabled ? row.querySelector(".closed-in-use")?.textContent : "enabled") : null };
  })).toEqual([
    { id: lanes[0]!.value.id.slice(0, 8), title: "fix a", branch: "lanehouse/fix-a-1a2b3c",
      folder: "/tmp/lanehouse/worktrees/garden/fix-a-1a2b3c", remove: "enabled" },
    { id: lanes[1]!.value.id.slice(0, 8), title: "fix b", branch: "lanehouse/fix-b-4d5e6f",
      folder: "/tmp/lanehouse/worktrees/garden/fix-b-4d5e6f", remove: "In use by an open chat" },
    { id: lanes[2]!.value.id.slice(0, 8), title: "fix c", branch: "lanehouse/fix-c-7a8b9c",
      folder: "/tmp/lanehouse/worktrees/garden/fix-c-7a8b9c", remove: null },
  ]);
  // Vue drops a click from the same millisecond its listeners were added in.
  await Bun.sleep(2);
  closed[0]!.querySelector<HTMLElement>("[data-remove-lane-worktree]")!.click();
  expect(removing).toEqual([lanes[0]!.value.id]);
  // No open lanes and no closed ones: still No lanes yet.
  const empty = mount(() => h(LanesView, { project: projectChats([project, worktree, session]).projects.get(id)!, actions: () => [] }));
  expect(empty.textContent?.trim()).toBe("No lanes yet.");
});

test("Remove worktree on a closed lane confirms, asks again for a dirty folder, and sends no chat", async () => {
  const removals: [string, true | undefined, string | undefined][] = [];
  const answers = [
    { type: "command.ack", status: "rejected", code: "WORKTREE_DIRTY", detail: "4 changed or untracked files (notes/)", commandId: id, requestId: id },
    { type: "command.ack", status: "applied", result: { worktreeId: id }, commandId: id, requestId: id },
  ] as const;
  const { own, rows } = closedLaneRows();
  const { host } = chats(`#/chat/${id}`, "live", rows, (runtime) => {
    runtime.removeWorktree = async (worktreeId, force, sessionId) => {
      removals.push([worktreeId, force, sessionId]);
      return answers[removals.length - 1]!;
    };
  });
  await nextTick();
  named(host.querySelector(".room-header")!, "Lanes").click();
  // Vue drops a click from the same millisecond its listeners were added in.
  await Bun.sleep(2);
  host.querySelector<HTMLElement>("[data-closed-lane] [data-remove-lane-worktree]")!.click();
  await settleChatDialog();
  const first = removeConfirm()!;
  expect(first.textContent).toContain("Remove worktree?");
  expect(first.textContent).toContain("The lane is already closed.");
  expect(first.textContent).not.toContain("closes the chat");
  expect(first.textContent).toContain("/tmp/lanehouse/worktrees/garden/fix-a-1a2b3c");
  expect(first.textContent).toContain("The branch and its commits stay in the repository.");
  named(first, "Remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  const second = removeConfirm()!;
  expect(second.textContent).toContain("4 changed or untracked files (notes/)");
  named(second, "Delete changes and remove").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(removals).toEqual([[own.value.id, undefined, undefined], [own.value.id, true, undefined]]);
  expect(removeConfirm()).toBeNull();
});

test("the Lanes panel starts with a heading, and heading levels in the lead's room never skip", async () => {
  const { rows } = closedLaneRows();
  const { lanes, rows: open } = laneRoster();
  const { host } = chats(`#/chat/${id}`, "live", [...rows, ...open.filter((row) => row.entity === "lane" || row.entity === "session")]);
  await nextTick();
  named(host.querySelector(".room-header")!, "Lanes").click();
  await nextTick();
  const panel = host.querySelector<HTMLElement>(".lanes-view")!;
  expect(panel.firstElementChild?.tagName).toBe("H3");
  expect([...panel.querySelectorAll("h2, h3, h4, h5, h6")].map((heading) => `${heading.tagName} ${heading.textContent}`))
    .toEqual(["H3 Open", "H3 Closed"]);
  const levels = [...host.querySelectorAll(".room-header h2, .lanes-view h2, .lanes-view h3, .lanes-view h4")].map((heading) => Number(heading.tagName[1]));
  expect(levels[0]).toBe(2);
  expect(levels.every((level, index) => index === 0 || level - levels[index - 1]! <= 1)).toBe(true);
  expect(lanes.length).toBeGreaterThan(0);
});

test("Cancel at a closed lane's dirty second confirm sends no forced removal", async () => {
  const removals: [string, true | undefined, string | undefined][] = [];
  const { own, rows } = closedLaneRows();
  const { host } = chats(`#/chat/${id}`, "live", rows, (runtime) => {
    runtime.removeWorktree = async (worktreeId, force, sessionId) => {
      removals.push([worktreeId, force, sessionId]);
      return { type: "command.ack", status: "rejected", code: "WORKTREE_DIRTY", detail: "1 changed or untracked file (notes/)", commandId: id, requestId: id };
    };
  });
  await nextTick();
  named(host.querySelector(".room-header")!, "Lanes").click();
  // Vue drops a click from the same millisecond its listeners were added in.
  await Bun.sleep(2);
  host.querySelector<HTMLElement>("[data-closed-lane] [data-remove-lane-worktree]")!.click();
  await settleChatDialog();
  named(removeConfirm()!, "Remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  const second = removeConfirm()!;
  expect(second.textContent).toContain("1 changed or untracked file (notes/)");
  named(second, "Cancel").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(removeConfirm()).toBeNull();
  expect(removals).toEqual([[own.value.id, undefined, undefined]]);
  expect(host.querySelectorAll("[data-closed-lane]")).toHaveLength(3);
});

test("a closed lane's Remove refused because a chat opened in the folder says so", async () => {
  const { rows } = closedLaneRows();
  const { host } = chats(`#/chat/${id}`, "live", rows, (runtime) => {
    runtime.removeWorktree = async () => ({ type: "command.ack", status: "rejected", code: "SESSION_BUSY", commandId: id, requestId: id });
  });
  await nextTick();
  named(host.querySelector(".room-header")!, "Lanes").click();
  // Vue drops a click from the same millisecond its listeners were added in.
  await Bun.sleep(2);
  host.querySelector<HTMLElement>("[data-closed-lane] [data-remove-lane-worktree]")!.click();
  await settleChatDialog();
  named(removeConfirm()!, "Remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(host.textContent).toContain("a chat is open in this folder. Close it first");
});

test("Chat details says that a chat's worktree is missing or removed", async () => {
  const missing: Entity = { entity: "worktree", value: { ...lanehouseTree.value, state: "missing" } as Worktree };
  let { host } = chats("#/chat/" + id, "live", [project, missing, session]);
  await nextTick();
  named(host.querySelector(".room-header")!, "Chat details").click();
  await nextTick();
  expect(host.querySelector(".chat-details [data-chat-branch]")?.textContent).toBe("lanehouse/fix-login-3fa1c2");
  expect(host.querySelector(".chat-details .worktree")?.textContent).toBe("worktree missing");
  const removed: Entity = { entity: "worktree", value: { ...lanehouseTree.value, state: "removed" } as Worktree };
  ({ host } = chats("#/chat/" + id, "live", [project, removed, session]));
  await nextTick();
  named(host.querySelector(".room-header")!, "Chat details").click();
  await nextTick();
  expect(host.querySelector(".chat-details .worktree")?.textContent).toBe("worktree removed");
});

// Close: one Close… for a conversation chat, in its menu and in Peek; its dialog can also remove the worktree.
const conversation: Entity = { entity: "agent", value: {
  id: crypto.randomUUID(), sessionId: id, worktreeId: id, role: "assistant", profile: "conversation", mode: "protocol",
  capabilities: ["timeline", "native_resume"], status: { value: "ready", source: "lifecycle", observedAt: stamp },
} };

function closeConfirm() {
  return document.querySelector<HTMLElement>("[data-close-chat-confirm]");
}

function withStatus(status: "working" | "waiting_question"): Entity {
  return { ...conversation, value: { ...conversation.value, status: { value: status, source: "lifecycle", observedAt: stamp } } } as Entity;
}

test("Close… is the last chat action; it waits for a reply and remains available with a shell", () => {
  const running: Entity = { ...terminal, value: { ...terminal.value, sessionId: id, agentId: conversation.value.id, lifecycle: "running" } };
  const menu = (rows: Entity[], available = true) => {
    const { projects, chats } = projectChats([project, worktree, session, ...rows]);
    return buildChatActionMenu(projects.get(id)!, chats.get(id)!, { available }).at(-1);
  };
  expect(menu([conversation])).toEqual({ id: "close", label: "Close…", disabledReason: undefined });
  expect(menu([conversation], false)?.disabledReason).toBe("Wait for the connection.");
  expect(menu([withStatus("working")])?.disabledReason).toBe("Stop the reply to close");
  expect(menu([withStatus("waiting_question")])?.disabledReason).toBe("Answer or decline its request first");
  expect(menu([conversation, running])?.disabledReason).toBeUndefined();
  const stopping = { ...running, value: { ...running.value, lifecycle: "stopping" } } as Entity;
  expect(menu([conversation, stopping])?.disabledReason).toBeUndefined();
  const { projects, chats: rows } = projectChats([project, worktree, session, conversation]);
  expect(buildChatActionMenu(projects.get(id)!, rows.get(id)!, { available: true, queued: true }).at(-1)?.disabledReason)
    .toBe("Resume or remove the queued messages first");
});

test("Close… on an idle conversation without a shell closes without a stop prompt", async () => {
  const command = mock<ClientRuntime["command"]>(async () => chatReceipt(id, { status: "applied" }));
  const { host } = openConversationChat((runtime) => { runtime.command = command; });
  await askClose(host);
  expect(closeConfirm()).toBeNull();
  expect(command).toHaveBeenCalledWith({ op: "session.close", args: { sessionId: id } });
});

test.each([false, true])("Close… stops a running shell before closing its session (conversation: %s)", async (withConversation) => {
  const running: Entity = { ...terminal, value: { ...terminal.value, sessionId: id, agentId: undefined, lifecycle: "running" } };
  const rows: Entity[] = [project, worktree, session, ...(withConversation ? [conversation] : [])];
  const ops: string[] = [];
  const ended = { ...running, value: { ...running.value, lifecycle: "exited" } } as Entity;
  const { host, runtime } = chats("#/", "live", [...rows, running], (runtime) => {
    runtime.command = async (request) => {
      ops.push(request.op);
      return { type: "command.ack", status: "applied", commandId: id, requestId: id };
    };
  });
  await askClose(host);
  const dialog = closeConfirm()!;
  expect(dialog.textContent).toContain("Its terminal stops, and anything still running in it.");
  if (!withConversation) expect(dialog.textContent).not.toContain("agent");
  expect(ops).toEqual([]);
  named(dialog, "Close").click();
  await settleChatDialog();
  // Not closed while the shell still runs: the server would refuse it (SESSION_BUSY).
  expect(ops).toEqual(["terminal.stop"]);
  runtime.state = { connection: "live", rows: [...rows, ended] };
  for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
  await settleChatDialog();
  await settleChatDialog();
  expect(ops).toEqual(["terminal.stop", "session.close"]);
});

test("Close… on a plain terminal that ended closes it with nothing to stop", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: id, requestId: id }));
  const ended: Entity = { ...terminal, value: { ...terminal.value, sessionId: id, agentId: undefined, lifecycle: "exited" } };
  const { host } = chats("#/", "live", [project, worktree, session, ended], (runtime) => { runtime.command = command; });
  await askClose(host);
  expect(closeConfirm()!.textContent).not.toContain("Its terminal stops");
  named(closeConfirm()!, "Close").click();
  await settleChatDialog();
  expect(command.mock.calls.map(([request]) => request.op)).toEqual(["session.close"]);
});

test("Close… on a plain terminal that will not stop keeps it open", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "rejected", code: "UNAVAILABLE", commandId: id, requestId: id }));
  const running: Entity = { ...terminal, value: { ...terminal.value, sessionId: id, agentId: undefined, lifecycle: "running" } };
  const { host } = chats("#/", "live", [project, worktree, session, running], (runtime) => { runtime.command = command; });
  await askClose(host);
  named(closeConfirm()!, "Close").click();
  await settleChatDialog();
  expect(command.mock.calls.map(([request]) => request.op)).toEqual(["terminal.stop"]);
  expect(host.textContent).toContain("Could not stop the terminal");
});

test("Close… in a row's menu closes a chat and keeps its worktree by default", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: id, requestId: id }));
  const removals: string[] = [];
  const { host } = chats("#/", "live", [project, lanehouseTree, session, conversation], (runtime) => {
    runtime.command = command;
    runtime.removeWorktree = async (worktreeId) => { removals.push(worktreeId); throw new Error("Unexpected remove"); };
  });
  await askClose(host);
  const dialog = closeConfirm()!;
  expect(dialog.textContent).toContain("Close Workbench?");
  expect(dialog.textContent).toContain("Lanehouse cannot reopen it.");
  expect(dialog.textContent).toContain("/tmp/lanehouse/worktrees/garden/fix-login-0123456789abcdef");
  expect(dialog.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!.checked).toBe(false);
  named(dialog, "Close").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(command.mock.calls.map(([input]) => input)).toEqual([{ op: "session.close", args: { sessionId: id } }]);
  expect(removals).toEqual([]);
  expect(closeConfirm()).toBeNull();
});

test("Close with Also remove its worktree uses worktree.remove, and the dirty step offers Close, keep worktree", async () => {
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: id, requestId: id }));
  const removals: [string, true | undefined, string | undefined][] = [];
  const { host } = chats("#/", "live", [project, lanehouseTree, session, conversation], (runtime) => {
    runtime.command = command;
    runtime.removeWorktree = async (worktreeId, force, sessionId) => {
      removals.push([worktreeId, force, sessionId]);
      return { type: "command.ack", status: "rejected", code: "WORKTREE_DIRTY", detail: "2 changed or untracked files", commandId: id, requestId: id };
    };
  });
  await askClose(host);
  const box = closeConfirm()!.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!;
  box.click();
  await nextTick();
  expect(closeConfirm()!.textContent).toContain("The branch and its commits stay in the repository.");
  expect(closeConfirm()!.textContent).toContain("If there are changes that are not committed, you are asked again first.");
  named(closeConfirm()!, "Close and remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  const dirty = closeConfirm()!;
  expect(dirty.textContent).toContain("The folder has changes that are not committed");
  expect(dirty.textContent).toContain("2 changed or untracked files");
  named(dirty, "Delete changes, remove and close");
  named(dirty, "Close, keep worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(removals).toEqual([[id, undefined, id]]);
  expect(command.mock.calls.map(([input]) => input)).toEqual([{ op: "session.close", args: { sessionId: id } }]);
});

test("Close's remove names its chat, and a chat closed meanwhile removes nothing", async () => {
  const removals: (string | undefined)[] = [];
  const { host } = chats("#/", "live", [project, lanehouseTree, session, conversation], (runtime) => {
    runtime.removeWorktree = async (_worktreeId, _force, sessionId) => {
      removals.push(sessionId);
      return { type: "command.ack", status: "rejected", code: "NOT_FOUND", commandId: id, requestId: id };
    };
  });
  await askClose(host);
  closeConfirm()!.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!.click();
  await nextTick();
  named(closeConfirm()!, "Close and remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(removals).toEqual([id]);
  expect(host.querySelector(".action-error [role=alert]")?.textContent)
    .toBe("This chat was already closed. Its worktree was not removed.");
});

test("a row's menu shows why Close… waits for a running reply", async () => {
  const { host } = chats("#/", "live", [project, lanehouseTree, session, withStatus("working")]);
  await rowMenuOpen(sideRow(host, "Workbench").closest("li")!);
  const close = [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item")].find((item) => item.textContent?.includes("Close…"))!;
  expect(close.hasAttribute("data-disabled")).toBe(true);
  expect(close.querySelector("small")?.textContent).toBe("Stop the reply to close");
});

// A working Codex lane: its lane row, its terminal agent and the running terminal Codex is in.
const codexAgentId = crypto.randomUUID();
function codexLaneRows(lifecycle: "running" | "exited" = "running"): Entity[] {
  return [
    { entity: "lane", value: { id: codexAgentId, sessionId: id, projectId: id, worktreeId: id, title: "Holder flake",
      role: "build", provider: "terminal", state: "working", startedAt: stamp } } as Entity,
    { entity: "agent", value: { id: codexAgentId, sessionId: id, worktreeId: id, role: "lane", profile: "codex", mode: "terminal",
      capabilities: ["terminal"], status: { value: "working", source: "terminal", observedAt: stamp }, activeTurnId: crypto.randomUUID() } },
    { ...terminal, value: { ...terminal.value, agentId: codexAgentId, name: "Codex", lifecycle } },
  ];
}

// The server's roster change once Codex has stopped: its terminal exited.
function codexExited(runtime: ClientRuntime) {
  runtime.state = { connection: "live", rows: [project, lanehouseTree, session, ...codexLaneRows("exited")] };
  for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
}

test("a lane's Close dialog leaves worktree removal unchecked when another chat uses the folder", async () => {
  const other = { ...session, value: { ...session.value, id: crypto.randomUUID(), title: "Review this change" } } as Entity;
  const { host } = chats("#/", "live", [project, lanehouseTree, session, other, ...codexLaneRows("exited")]);
  await askClose(host);
  const dialog = closeConfirm()!;
  expect(dialog.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!.checked).toBe(false);
  named(dialog, "Close");
});

test("a Codex lane's menu is Close… alone, not blocked by its running terminal or turn; other menus are unchanged", () => {
  const { projects, chats: rows } = projectChats([project, lanehouseTree, session, ...codexLaneRows()]);
  const menu = (chat = rows.get(id)!, available = true) => buildChatActionMenu(projects.get(id)!, chat, { available });
  expect(menu()).toEqual([{ id: "close", label: "Close…", disabledReason: undefined }]);
  expect(menu(undefined, false)).toEqual([{ id: "close", label: "Close…", disabledReason: "Wait for the connection." }]);
  expect(laneRowActions((chat) => menu(chat), rows.get(id)!)).toEqual(menu());
  // A plain terminal that is not a lane can be closed the same way.
  const plain = projectChats([project, worktree, session, terminal]);
  expect(buildChatActionMenu(plain.projects.get(id)!, plain.chats.get(id)!, { available: true }))
    .toEqual([{ id: "close", label: "Close…", disabledReason: undefined }]);
  // A Claude lane keeps its menu, and its row drops only Make project lead.
  const claudeLane = { entity: "lane", value: { id: conversation.value.id, sessionId: id, projectId: id, worktreeId: id,
    title: "Fix login", role: "build", provider: "claude", state: "working", startedAt: stamp } } as Entity;
  const claude = projectChats([project, lanehouseTree, session, conversation, claudeLane]);
  const claudeMenu = (chat: typeof claude.chats extends Map<string, infer C> ? C : never) =>
    buildChatActionMenu(claude.projects.get(id)!, chat, { available: true });
  expect(claudeMenu(claude.chats.get(id)!).map(({ id }) => id)).toEqual(["make-lead", "open-terminal", "close"]);
  expect(laneRowActions(claudeMenu, claude.chats.get(id)!).map(({ id }) => id)).toEqual(["open-terminal", "close"]);
});

test("Close… on a working Codex lane stops Codex, waits for its terminal to exit, then closes the session", async () => {
  const sent: unknown[] = [];
  const { host, runtime } = chats("#/", "live", [project, lanehouseTree, session, ...codexLaneRows()], (runtime) => {
    runtime.command = async (input) => {
      sent.push(input);
      return { type: "command.ack", status: input.op === "agent.stop" ? "accepted" : "applied", commandId: id, requestId: id };
    };
  });
  await askClose(host);
  const dialog = closeConfirm()!;
  expect(dialog.textContent).toContain("Close Workbench?");
  const box = dialog.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!;
  expect(box.checked).toBe(true);
  box.click();
  await nextTick();
  named(dialog, "Close").click();
  await settleChatDialog();
  await settleChatDialog();
  // Not closed while Codex still runs: the server would refuse it (SESSION_BUSY).
  expect(sent).toEqual([{ op: "agent.stop", args: { agentId: codexAgentId, generation: id } }]);
  codexExited(runtime);
  await settleChatDialog();
  await settleChatDialog();
  expect(sent).toEqual([
    { op: "agent.stop", args: { agentId: codexAgentId, generation: id } },
    { op: "session.close", args: { sessionId: id } },
  ]);
  expect(host.querySelector(".action-error [role=alert]")).toBeNull();
});

test("Close and remove worktree on a working Codex lane stops Codex before it removes the worktree", async () => {
  const sent: unknown[] = [];
  const { host, runtime } = chats("#/", "live", [project, lanehouseTree, session, ...codexLaneRows()], (runtime) => {
    runtime.command = async (input) => {
      sent.push(input);
      return { type: "command.ack", status: input.op === "agent.stop" ? "accepted" : "applied", commandId: id, requestId: id };
    };
  });
  await askClose(host);
  expect(closeConfirm()!.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!.checked).toBe(true);
  named(closeConfirm()!, "Close and remove worktree").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(sent).toEqual([{ op: "agent.stop", args: { agentId: codexAgentId, generation: id } }]);
  codexExited(runtime);
  await settleChatDialog();
  await settleChatDialog();
  expect(sent).toEqual([
    { op: "agent.stop", args: { agentId: codexAgentId, generation: id } },
    { op: "worktree.remove", args: { worktreeId: id, sessionId: id } },
  ]);
});

test("Close of the project lead says the project will have no lead, and explains a busy chat", async () => {
  const bound = { ...project, value: { ...project.value, lead: { sessionId: id, name: "Workbench" } } };
  const { host } = chats("#/", "live", [bound, worktree, session, conversation], (runtime) => {
    runtime.command = async () => ({ type: "command.ack", status: "rejected", code: "SESSION_BUSY", commandId: id, requestId: id });
  });
  await askClose(host);
  const dialog = closeConfirm()!;
  expect(dialog.textContent).toContain("garden will have no project lead.");
  expect(dialog.querySelector("[data-also-remove-worktree]")).toBeNull();
  named(dialog, "Close").click();
  await settleChatDialog();
  await settleChatDialog();
  expect(host.querySelector(".action-error [role=alert]")?.textContent).toBe("The chat is still busy: a reply, a request, queued messages or its terminal. Try Close again when it is idle.");
});

test("Escape and Cancel in the Close dialog give the focus back to the button that opened it", async () => {
  const { host } = chats("#/", "live", [project, lanehouseTree, session, conversation]);
  for (const dismiss of ["Escape", "Cancel"] as const) {
    const trigger = await askClose(host);
    const dialog = closeConfirm()!;
    if (dismiss === "Escape") key(document.activeElement ?? dialog, "Escape");
    else named(dialog, "Cancel").click();
    await settleChatDialog();
    await settleChatDialog();
    expect(closeConfirm()).toBeNull();
    expect(document.activeElement === trigger, `${dismiss} returns focus`).toBe(true);
  }
});

test.each([["Second", "Third"], ["Third", "Second"], ["Workbench", "Second"]])(
  "after closing %s the keyboard goes on from %s", async (closed, next) => {
  const titles = ["Workbench", "Second", "Third"];
  const made = titles.map((title, index) => {
    const sessionId = index ? crypto.randomUUID() : id;
    return { title, sessionId, rows: [
      { ...session, value: { ...session.value, id: sessionId, title, updatedAt: `2026-12-03T12:0${5 - index}:00.000Z` } },
      { ...conversation, value: { ...conversation.value, id: crypto.randomUUID(), sessionId } }] as Entity[] };
  });
  let runtime!: ClientRuntime;
  const { host } = chats("#/", "live", [project, worktree, ...made.flatMap(({ rows }) => rows)], (configured) => {
    runtime = configured;
    configured.command = async (input) => {
      const { sessionId } = input.args as { sessionId: string };
      runtime.state = { ...runtime.state, rows: runtime.state.rows.filter((row) => !(row.entity === "session" && row.value.id === sessionId)) };
      for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
      return { type: "command.ack", status: "applied", commandId: id, requestId: id };
    };
  });
  await askClose(host, closed);
  for (let i = 0; i < 4; i++) await settleChatDialog();
  expect(sideTitles(host)).toEqual(titles.filter((title) => title !== closed));
  expect(document.activeElement?.getAttribute("aria-label")).toBe(next!);
});

test("Mark unread and Open beside are in a row's menu", async () => {
  const seen = { ...second, value: { ...second.value, latestReply: { agentId: id, turnId: id, seen: true, revision: 3 } } } as Entity;
  const command = mock<ClientRuntime["command"]>(async () => ({ type: "command.ack", status: "applied", commandId: id, requestId: id }));
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session, conversation, seen,
    { ...conversation, value: { ...conversation.value, id: crypto.randomUUID(), sessionId: secondId } } as Entity], (runtime) => { runtime.command = command; });
  await nextTick();
  const row = sideRow(host, "Seed catalog").closest("li")!;
  expect(await rowMenu(row)).toEqual(["Open beside", "Mark unread", "Make project lead", "Open terminal", "Close…"]);
  // The chat that is open has no place beside itself, and one with no reply has nothing to mark.
  expect(await rowMenu(sideRow(host, "Workbench").closest("li")!)).toEqual(["Make project lead", "Open terminal", "Close…"]);
  await rowMenuOpen(row);
  [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item")].find((item) => item.textContent?.includes("Mark unread"))!.click();
  await settleChatDialog();
  expect(command.mock.calls.map(([input]) => input)).toEqual([
    { op: "chat.set_read", args: { sessionId: secondId, turnId: id, seen: false, revision: 3 } }]);
});

test("a click on a row that moved by itself a moment ago does nothing; the keyboard is not affected", async () => {
  const asks = (sessionId: string) => ({ ...chatAgent("waiting_question"), value: { ...chatAgent("waiting_question").value, sessionId } }) as Entity;
  const older = { ...second, value: { ...second.value, updatedAt: "2026-12-03T11:00:00.000Z" } } as Entity;
  const { host, runtime } = chats("#/", "live", [project, worktree, session, older]);
  const push = async (rows: Entity[]) => {
    runtime.state = { ...runtime.state, rows };
    for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
    await nextTick();
  };
  const click = (title: string, detail: number) => sideRow(host, title).dispatchEvent(
    new window.MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  expect(sideTitles(host)).toEqual(["Workbench", "Seed catalog"]);
  await atOnce(async () => {
    await push([project, worktree, session, older, asks(secondId)]);
    expect(sideTitles(host)).toEqual(["Seed catalog", "Workbench"]);
    click("Seed catalog", 1);
    await nextTick();
    expect(browser.location.hash).toBe("#/");
    click("Workbench", 0);
    await nextTick();
    expect(browser.location.hash).toBe("#/chat/" + id);
  });
  await until(() => { click("Seed catalog", 1); return browser.location.hash === "#/chat/" + secondId; });
});

// The roster change a server would push.
function pushRows(runtime: ClientRuntime, rows: Entity[], connection: ClientRuntime["state"]["connection"] = "live") {
  runtime.state = { ...runtime.state, connection, rows };
  for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
  return nextTick();
}
// Runs with the page's clock stopped, so a slow machine is still inside the guard's half second.
async function atOnce(run: () => Promise<void>) {
  const clock = spyOn(performance, "now").mockReturnValue(performance.now());
  try { await run(); } finally { clock.mockRestore(); }
}
const pointerClick = (target: Element) => target.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));

test("rows that a new project pushes down are guarded; a fold of your own guards nothing", async () => {
  const early: Entity[] = [{ entity: "project", value: { id: crypto.randomUUID(), root: "/tmp/aaa" } }];
  early.push({ entity: "session", value: { ...session.value, id: crypto.randomUUID(), projectId: early[0]!.value.id, title: "Early bird" } });
  const base = [project, worktree, session];
  const { host, runtime } = chats("#/", "live", base);
  await atOnce(async () => {
    await pushRows(runtime, [...base, ...early]);
    expect(sideTitles(host)).toEqual(["Early bird", "Workbench"]);
    pointerClick(sideRow(host, "Workbench"));
    await nextTick();
    expect(browser.location.hash).toBe("#/");
  });
  const again = chats("#/", "live", [...base, ...early]).host;
  pointerClick(projectFold(again, "aaa"));
  await nextTick();
  expect(sideTitles(again)).toEqual(["Workbench"]);
  pointerClick(sideRow(again, "Workbench"));
  await nextTick();
  expect(browser.location.hash).toBe("#/chat/" + id);
});

test("an open menu's item works though its row has just moved", async () => {
  const older = { ...second, value: { ...second.value, updatedAt: "2026-12-03T11:00:00.000Z" } } as Entity;
  const olderAgent = { ...conversation, value: { ...conversation.value, id: crypto.randomUUID(), sessionId: secondId } } as Entity;
  const command = mock<ClientRuntime["command"]>(async () => chatReceipt(id, { status: "applied" }));
  const { host, runtime } = chats("#/", "live", [project, worktree, session, older, olderAgent],
    (runtime) => { runtime.command = command; });
  await rowMenuOpen(sideRow(host, "Seed catalog").closest("li")!);
  const failed = { ...olderAgent, value: { ...olderAgent.value, status: { value: "unknown", source: "lifecycle", reason: "failed", observedAt: stamp } } } as Entity;
  await atOnce(async () => {
    await pushRows(runtime, [project, worktree, session, older, failed]);
    expect(sideTitles(host)).toEqual(["Seed catalog", "Workbench"]);
    pointerClick([...document.querySelectorAll<HTMLElement>(".chat-action-menu .item")].find((item) => item.textContent?.includes("Close…"))!);
  });
  await settleChatDialog();
  expect(command).toHaveBeenCalledWith({ op: "session.close", args: { sessionId: secondId } });
});

test("on Home a click on a row that has just moved does nothing either", async () => {
  const older = { ...second, value: { ...second.value, updatedAt: "2026-12-03T11:00:00.000Z" } } as Entity;
  const asks = (sessionId: string) => ({ ...chatAgent("waiting_question"), value: { ...chatAgent("waiting_question").value, sessionId } }) as Entity;
  const { host, runtime } = chats("#/", "live", [project, worktree, session, older, asks(secondId)]);
  const link = (title: string) => [...host.querySelectorAll<HTMLElement>("[data-home] a.home-open")].find((node) => node.textContent?.includes(title))!;
  await atOnce(async () => {
    await pushRows(runtime, [project, worktree, session, older, asks(secondId), asks(id)]);
    pointerClick(link("Seed catalog"));
    await nextTick();
    expect(browser.location.hash).toBe("#/");
  });
  await until(() => { pointerClick(link("Seed catalog")); return browser.location.hash === "#/chat/" + secondId; });
});

test("rows that arrive with the first load are not guarded, on Home and in the sidebar", async () => {
  for (const pick of ["[data-home] a.home-open", ".list [data-chat-row]"]) {
    const asks = chatAgent("waiting_question");
    const { host, runtime } = chats("#/", "live", []);
    await nextTick();
    await pushRows(runtime, [project, worktree, session, asks]);
    pointerClick(host.querySelector(pick)!);
    await nextTick();
    expect(browser.location.hash, pick).toBe("#/chat/" + id);
  }
});

test("a shell chat's row keeps the focus when its menu gains or loses its only action", async () => {
  const rows = [project, worktree, session, conversation, second];
  const { host, runtime } = chats("#/chat/" + id, "live", rows);
  await nextTick();
  const row = sideRow(host, "Seed catalog");
  row.focus();
  await pushRows(runtime, rows, "reconnecting");
  await pushRows(runtime, rows, "live");
  expect(sideRow(host, "Seed catalog") === row).toBe(true);
  expect(document.activeElement === row).toBe(true);
});

test("the arrow folds a project; its name opens it, also a project with no chats", async () => {
  const empty: Entity = { entity: "project", value: { id: crypto.randomUUID(), root: "/tmp/zeta" } };
  const { host } = chats("#/", "live", [project, worktree, session, empty]);
  projectName(host, "zeta").click();
  await nextTick();
  expect(browser.location.hash).toBe("#/project/" + empty.value.id);
  expect(projectName(host, "zeta").getAttribute("aria-current")).toBe("page");
  expect(projectName(host).getAttribute("aria-current")).toBeNull();
  expect(host.querySelector(".room-breadcrumb")?.textContent).toBe("zeta");
  expect(sideTitles(host)).toEqual(["Workbench"]);
  projectFold(host).click();
  await nextTick();
  expect(browser.location.hash).toBe("#/project/" + empty.value.id);
  expect(sideTitles(host)).toEqual([]);
});

test("folded Chats keeps the open chat and unread replies; a focused row that leaves it hands the focus to the next", async () => {
  const { rows } = laneRoster();
  const made = (title: string, minute: number, seen?: boolean) => ({ ...session, value: { ...session.value, id: crypto.randomUUID(), title,
    updatedAt: `2026-12-03T10:0${minute}:00.000Z`, ...(seen !== undefined && { latestReply: { turnId: id, agentId: id, seen } }) } }) as typeof session;
  const [asking, fresh, quiet] = [made("Asking", 3), made("Fresh reply", 2, false), made("Quiet", 1, true)];
  const agent = (status: "waiting_question" | "working") => ({ ...chatAgent(status), value: { ...chatAgent(status).value, id: asking.value.id, sessionId: asking.value.id } }) as Entity;
  browser.localStorage.setItem(`${preferences}chats-closed:${id}`, "true");
  const all = (status: "waiting_question" | "working") => [...rows, asking, fresh, quiet, agent(status)];
  const { host, runtime } = chats("#/chat/" + secondId, "live", all("waiting_question"));
  await nextTick();
  const lanes = ["Workbench", "Lane · fix · unread", "Lane · build · peek"];
  expect(sideTitles(host)).toEqual([...lanes, "Asking", "Fresh reply", "Seed catalog"]);
  expect(sideRow(host, "Seed catalog").getAttribute("aria-current")).toBe("page");
  sideRow(host, "Asking").focus();
  await pushRows(runtime, all("working"));
  expect(sideTitles(host)).toEqual([...lanes, "Fresh reply", "Seed catalog"]);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Fresh reply");
});

test("when your reading moves a row, a click on another row still counts", async () => {
  const made = (title: string, minute: number) => ({ ...session, value: { ...session.value, id: crypto.randomUUID(), title,
    updatedAt: `2026-12-03T10:0${minute}:00.000Z` } }) as typeof session;
  const [mine, other, idle] = [made("Mine", 1), made("Other", 9), made("Idle", 5)];
  const agent = (of: typeof session, status: "working" | "ready") => ({ ...chatAgent(status), value: { ...chatAgent(status).value, id: of.value.id, sessionId: of.value.id } }) as Entity;
  const read = (seen: boolean) => ({ ...mine, value: { ...mine.value, latestReply: { turnId: id, agentId: mine.value.id, seen } } }) as Entity;
  const rows = (first: Entity, status: "working" | "ready") => [project, worktree, first, other, idle, agent(mine, status), agent(other, "working"), agent(idle, "ready")];
  const { host, runtime } = chats("#/chat/" + mine.value.id, "live", rows(read(false), "ready"));
  await nextTick();
  expect(sideTitles(host)).toEqual(["Mine", "Other", "Idle"]);
  await atOnce(async () => {
    await pushRows(runtime, rows(read(true), "ready"));
    expect(sideTitles(host)).toEqual(["Other", "Idle", "Mine"]);
    pointerClick(sideRow(host, "Other"));
    await nextTick();
    expect(browser.location.hash).toBe("#/chat/" + other.value.id);
  });
});

test("a search that leaves a parent lane out does not indent its child under another row", async () => {
  const { lanes, rows } = laneRoster();
  const nested = rows.map((row) => row.entity === "lane" && row.value.sessionId === lanes[1]!.sessionId
    ? { ...row, value: { ...row.value, parentAgentId: lanes[0]!.laneId } } as Entity : row);
  const { host } = chats("#/", "live", nested);
  const item = () => sideRow(host, "Lane · fix · unread").closest("li")!;
  expect(item().classList.contains("lane-child")).toBe(true);
  fill(host.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!, "fix");
  await nextTick();
  expect(sideTitles(host)).toEqual(["Lane · fix · unread"]);
  expect(item().classList.contains("lane-child")).toBe(false);
  expect(item().querySelector(".row-extra")?.textContent).toBe("from Lane · build · peek");
});

test("every row starts its second line with its agent's icon, and says the agent once to a screen reader", async () => {
  const { rows, lanes } = laneRoster();
  const agent = (sessionId: string, profile: string) => ({ ...conversation, value: { ...conversation.value, id: crypto.randomUUID(), sessionId, profile } }) as Entity;
  const codexChat = { ...session, value: { ...session.value, id: crypto.randomUUID(), title: "Codex chat" } } as typeof session;
  const { host } = chats("#/", "live", [...rows, codexChat, agent(id, "conversation"), agent(codexChat.value.id, "codex-chat"), agent(lanes[0]!.sessionId, "codex-chat")]);
  const icon = (title: string) => {
    const first = sideRow(host, title).querySelector(".row-line")!.firstElementChild!;
    expect(first.getAttribute("aria-hidden"), title).toBe("true");
    return first.getAttribute("data-agent-icon");
  };
  expect(["Workbench", "Lane · build · peek", "Lane · fix · unread", "Codex chat", "Seed catalog"].map(icon))
    .toEqual(["Claude", "Codex", "Claude", "Codex", "Terminal"]);
  expect(sideRow(host, "Workbench").querySelector(".row-extra")?.textContent).toBe("2 lanes");
  const says = (title: string, word: RegExp) => sideRow(host, title).getAttribute("aria-description")!.match(word) ?? [];
  expect(says("Workbench", /Claude/gu)).toHaveLength(1);
  expect(says("Lane · build · peek", /Codex/gu)).toHaveLength(1);
  expect(says("Codex chat", /Codex/gu)).toHaveLength(1);
  expect(says("Seed catalog", /Terminal/gu)).toHaveLength(1);
});

test("an update renders only the rows it is about", async () => {
  const sessions = Array.from({ length: 20 }, (_, index) => ({ ...session, value: { ...session.value, id: crypto.randomUUID(), title: `Chat ${index}` } }) as typeof session);
  const agent = (of: typeof session, status: "working" | "ready") => ({ ...conversation, value: { ...conversation.value, id: of.value.id, sessionId: of.value.id,
    status: { value: status, source: "lifecycle", observedAt: stamp } } }) as Entity;
  const agents = sessions.map((row) => agent(row, "ready"));
  const rows = [project, worktree, ...sessions];
  const { default: ChatRow } = await import("../src/chats/ChatRow.vue");
  const renders: string[] = [];
  const hooks = ChatRow as unknown as { updated?: (this: { chat: { title: string } }) => void };
  hooks.updated = function () { renders.push(this.chat.title); };
  try {
    const again = chats("#/", "live", [...rows, ...agents]);
    await nextTick();
    await pushRows(again.runtime, [...rows, agent(sessions[7]!, "working"), ...agents.filter((_, index) => index !== 7)]);
    expect(phrase(sideRow(again.host, "Chat 7"))).toBe("Working");
    expect(new Set(renders)).toEqual(new Set(["Chat 7"]));
  } finally { delete hooks.updated; }
});

test("a fold does nothing during a search, so clearing the search shows what was there", async () => {
  const { host } = chats();
  const search = host.querySelector<HTMLInputElement>('[aria-label="Search chats"]')!;
  fill(search, "seed");
  await nextTick();
  expect(projectFold(host).getAttribute("aria-disabled")).toBe("true");
  projectFold(host).click();
  fill(search, "");
  await nextTick();
  expect(projectFold(host).getAttribute("aria-expanded")).toBe("true");
  expect(sideTitles(host)).toHaveLength(2);
});

test("on a phone, after closing a lane from the lead's Lanes view the focus is in the lead's room, not on a hidden row", async () => {
  const viewport = phoneViewport();
  try {
    const { lanes, rows } = laneRoster();
    const agents = rows.flatMap((row) => row.entity === "session" ? [{ ...conversation, value: { ...conversation.value,
      id: crypto.randomUUID(), sessionId: row.value.id } } as Entity] : []);
    let runtime!: ClientRuntime;
    const { host } = chats("#/chat/" + id, "live", [...rows, ...agents], (configured) => {
      runtime = configured;
      configured.command = async (input) => {
        const { sessionId } = input.args as { sessionId: string };
        await pushRows(runtime, runtime.state.rows.filter((row) => !(row.entity === "session" && row.value.id === sessionId) &&
          !(row.entity === "lane" && row.value.sessionId === sessionId)));
        return { type: "command.ack", status: "applied", commandId: id, requestId: id };
      };
    });
    await nextTick();
    named(host.querySelector(".room-header")!, "Lanes").click();
    await nextTick();
    await rowMenuOpen(host.querySelectorAll("[data-lane-row]")[0]!);
    [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item")].find((item) => item.textContent?.includes("Close…"))!.click();
    for (let i = 0; i < 4; i++) await settleChatDialog();
    expect(host.querySelectorAll("[data-lane-row]")).toHaveLength(1);
    expect(lanes).toHaveLength(3);
    expect(document.activeElement === host.querySelector(".room-header h2")).toBe(true);
  } finally { viewport.mockRestore(); }
});

test("on a phone: Escape in a Close dialog opened from the palette goes to the room's button, not to a hidden row", async () => {
  const viewport = phoneViewport();
  try {
    const { host } = chats("#/chat/" + id, "live", [project, lanehouseTree, session, conversation]);
    await nextTick();
    key(host.querySelector(".chats-view")!, "k", { ctrlKey: true });
    await nextTick();
    await filterPalette(host, "close");
    [...host.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes("Close…"))!.click();
    await settleChatDialog();
    key(document.activeElement ?? closeConfirm()!, "Escape");
    await settleChatDialog();
    await settleChatDialog();
    expect(closeConfirm()).toBeNull();
    expect(document.activeElement === named(host.querySelector(".room-header")!, "Actions for Workbench")).toBe(true);
  } finally { viewport.mockRestore(); }
});

test("signed out hides only Ready; a DONE lane and a new reply keep their phrase", async () => {
  const { default: ChatRow } = await import("../src/chats/ChatRow.vue");
  const says = (rows: Entity[], sessionId: string, paused: string[] = []) => {
    const chat = projectChats(rows, { paused }).chats.get(sessionId)!;
    return phrase(mount(() => h(ChatRow, { chat, age: "now", selected: false, actions: [], signedOut: true })));
  };
  const { lanes, rows } = laneRoster();
  const done = rows.map((row) => row.entity === "lane" && row.value.sessionId === lanes[1]!.sessionId
    ? { ...row, value: { ...row.value, report: { kind: "DONE", word: "DONE", line: "STATUS: DONE all green" } } } as Entity : row);
  expect(says(done, lanes[1]!.sessionId)).toBe("DONE all green");
  const unread = { ...session, value: { ...session.value, latestReply: { agentId: id, turnId: id, seen: false } } } as Entity;
  expect(says([project, worktree, unread, conversation], id)).toBe("New reply");
  expect(says([project, worktree, session, conversation], id)).toBeUndefined();
  expect(says([project, worktree, session, conversation], id, [conversation.value.id])).toBe("Queue paused");
});

test("a Codex chat says Opening until it can send; then Ready", async () => {
  const { host, update } = protocolRoom([], "ready", "codex-chat");
  const says = () => host.querySelector(".room-status")?.textContent?.trim();
  expect(says()).toBe("Ready");
  await update({ state: "loading" });
  expect(says()).toBe("Opening");
  expect(host.querySelector(".room-status")?.getAttribute("data-status")).toBe("opening");
  await update({ state: "ready", revision: 2 });
  expect(says()).toBe("Ready");
});

test("while the Close dialog is open, Ctrl+K does not open the command palette", async () => {
  const { host } = chats("#/", "live", [project, lanehouseTree, session, conversation]);
  await askClose(host);
  key(closeConfirm()!, "k", { ctrlKey: true });
  await settleChatDialog();
  expect(document.querySelector(".command-palette")).toBeNull();
  expect(closeConfirm()).not.toBeNull();
});

function openConversationChat(configure?: (runtime: ClientRuntime) => void) {
  const view: ChatView = {
    type: "chat.view", agentId: conversation.value.id, sessionId: id, watchId: id, generation: id, revision: 1,
    state: "ready", status: { value: "ready", source: "lifecycle", observedAt: stamp }, entries: [], truncated: false,
  };
  return chats("#/chat/" + id, "live", [project, worktree, session, conversation], (runtime) => {
    runtime.watchChat = (_target, receive, onWatch) => { onWatch?.(view.watchId); receive(view); return () => {}; };
    configure?.(runtime);
  });
}

test("Close warns that this tab's unsent message for the chat will be discarded", async () => {
  const { host } = openConversationChat();
  await nextTick();
  const composer = host.querySelector<HTMLTextAreaElement>(".conversation-composer textarea")!;
  fill(composer, "half a thought");
  await nextTick();
  await askClose(host);
  expect(closeConfirm()!.querySelector("[data-close-draft]")?.textContent).toBe("Your unsent message will be discarded.");
  named(closeConfirm()!, "Cancel").click();
  await settleChatDialog();
  fill(composer, "   ");
  await nextTick();
  await askClose(host);
  expect(closeConfirm()).toBeNull();
});

test.each(["Close", "Close and remove worktree"] as const)(
  "after %s of the open chat the app goes back to the list, though the roster dropped it before the receipt", async (button) => {
  const applied = { type: "command.ack", status: "applied", result: { sessionId: id }, commandId: id, requestId: id } as const;
  let runtime!: ClientRuntime;
  // The server's roster change reaches the tab before the command's receipt does.
  const dropChat = () => {
    runtime.state = { ...runtime.state, rows: runtime.state.rows.filter((row) => !(row.entity === "session" && row.value.id === id)) };
    for (const listener of (runtime as unknown as { listeners: Set<(state: ClientRuntime["state"]) => void> }).listeners) listener(runtime.state);
  };
  const { host } = openConversationChat((configured) => {
    runtime = configured;
    configured.state = { ...configured.state, rows: configured.state.rows.map((row) => row.entity === "worktree" ? lanehouseTree : row) };
    configured.command = async () => { dropChat(); await nextTick(); return applied; };
    configured.removeWorktree = async () => { dropChat(); await nextTick(); return applied; };
  });
  await nextTick();
  expect(browser.location.hash).toBe("#/chat/" + id);
  await askClose(host);
  if (button !== "Close") {
    closeConfirm()!.querySelector<HTMLInputElement>("[data-also-remove-worktree]")!.click();
    await nextTick();
  }
  named(closeConfirm()!, button).click();
  await settleChatDialog();
  await settleChatDialog();
  expect(browser.location.hash).toBe("#/");
});

const { default: ChatModelModeMenu } = await import("../src/chats/ChatModelModeMenu.vue");
const menuModels: ChatModel[] = [
  { id: "default", label: "Default", effortLevels: ["low", "high"] },
  { id: "opus", label: "Opus", supportsAutoMode: true, effortLevels: ["low", "medium", "high"] },
  { id: "haiku", label: "Haiku" },
];

// Vue's runtime-dom ignores a DOM event that is not later, by Date.now(), than the millisecond its listener was
// attached, once an earlier Vue listener on the path has stamped the event (`e._vts <= invoker.attached`). On the
// trigger, our capture guardMenuKeys stamps the key first, so Reka's own keydown skipped it whenever the test
// pressed in the same millisecond as the mount: the menu did not open. A person's key always comes after the
// render. So these tests freeze the clock and step it before each user event, which makes every event later than
// the render before it, on any machine speed.
function userEvent(target: EventTarget, event: Event) {
  setSystemTime(new Date(Date.now() + 1));
  return target.dispatchEvent(event);
}

function pressKey(target: EventTarget, key: string) {
  return userEvent(target, new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

// The parent applies each choice at once, as ConversationPanel does through chat.configure.
async function openModelMenu() {
  setSystemTime(new Date(Date.now()));
  const settings = reactive<ChatSettings>({});
  const picks: string[] = [];
  mount(() => h(ChatModelModeMenu, {
    models: menuModels, settings, disabled: false,
    onModel: (model: string) => { picks.push(`model:${model}`); settings.model = model; },
    onEffort: (level: string) => {
      picks.push(`effort:${level}`);
      if (level === "default") delete settings.effort; else settings.effort = level as EffortLevel;
    },
    onMode: (mode: ChatPermissionMode) => { picks.push(`mode:${mode}`); settings.mode = mode; },
  }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Model and mode"]');
  expect(menu()).not.toBeNull();
  const item = (name: string, within: ParentNode = menu()!) => [...within.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find((element) => (element.getAttribute("aria-label") ?? element.textContent)?.trim() === name)!;
  const row = () => menu()!.querySelector<HTMLElement>('[role="group"][aria-label^="Effort for "]');
  // Escape from the focused item, as a person would; it must close the menu and return focus to the trigger.
  const close = async () => {
    pressKey(document.activeElement ?? trigger, "Escape");
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
  };
  return { settings, picks, menu, item, row, trigger, close };
}

async function settle() {
  for (let i = 0; i < 5; i++) { await nextTick(); await new Promise((resolve) => setTimeout(resolve, 0)); }
}

async function pick(element: HTMLElement, how: "click" | "Enter" | " ") {
  if (how === "click") userEvent(element, new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  else {
    element.focus();
    pressKey(element, how);
  }
  await settle();
}

test("choosing a model keeps the model menu open and moves the effort row to that model", async () => {
  const { picks, menu, item, row, close } = await openModelMenu();
  expect(row()?.getAttribute("aria-label")).toBe("Effort for Claude Code's setting");
  await pick(item("Opus"), "click");
  expect(picks).toEqual(["model:opus"]);
  expect(menu()).not.toBeNull();
  expect(item("Opus").getAttribute("aria-checked")).toBe("true");
  expect(item("Claude Code's setting").getAttribute("aria-checked")).toBe("false");
  expect(row()?.getAttribute("aria-label")).toBe("Effort for Opus");
  expect([...row()!.querySelectorAll('[role="menuitemradio"]')].map((level) => level.textContent?.trim()))
    .toEqual(["Default", "Low", "Medium", "High"]);
  await pick(item("Haiku"), "Enter");
  expect(picks).toEqual(["model:opus", "model:haiku"]);
  expect(menu()).not.toBeNull();
  expect(row()).toBeNull();
  expect(document.activeElement).toBe(item("Haiku"));
  await close();
});

test("choosing an effort level keeps the model menu open with the level checked", async () => {
  const { picks, menu, item, row, trigger, close } = await openModelMenu();
  await pick(item("High", row()!), "click");
  expect(picks).toEqual(["effort:high"]);
  expect(menu()).not.toBeNull();
  expect(item("High", row()!).getAttribute("aria-checked")).toBe("true");
  expect(trigger.getAttribute("aria-label")).toBe("Model and mode: Claude Code's setting · High · Ask permissions");
  await pick(item("Low", row()!), " ");
  expect(picks).toEqual(["effort:high", "effort:low"]);
  expect(menu()).not.toBeNull();
  expect(item("Low", row()!).getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(item("Low", row()!));
  await close();
});

test("choosing a mode keeps the model menu open; Escape closes it to the trigger", async () => {
  const { picks, menu, item, trigger, close } = await openModelMenu();
  await pick(item("Opus"), "click");
  await pick(item("Auto"), "click");
  await pick(item("Plan"), "Enter");
  expect(picks).toEqual(["model:opus", "mode:auto", "mode:plan"]);
  expect(menu()).not.toBeNull();
  expect(item("Plan").getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(item("Plan"));
  expect(trigger.getAttribute("aria-label")).toBe("Model and mode: Opus · Plan");
  await close();
});

// A choice is sent with chat.configure and shows only once the server's view carries it, so a second pick made
// while the first receipt is outstanding must never show as chosen without being sent.
function configureRoom() {
  setSystemTime(new Date(Date.now()));
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const receipts: Array<(status: "applied") => void> = [];
  const sent: Array<Record<string, unknown>> = [];
  runtime.command = mock((message: ClientMessage) => {
    sent.push((message as { args: Record<string, unknown> }).args);
    return new Promise((resolve) => receipts.push((status) => resolve(chatReceipt(id, { status }))));
  }) as unknown as typeof runtime.command;
  const draft = reactive<Draft>({ text: "" });
  const view = reactive<ChatView>({
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status,
    entries: [], truncated: false,
    settings: {}, availableModels: menuModels, selectedModel: menuModels[0],
  });
  mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Model and mode"]');
  const item = (name: string, within: ParentNode = menu()!) => [...within.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find((element) => (element.getAttribute("aria-label") ?? element.textContent)?.trim() === name)!;
  const row = () => menu()!.querySelector<HTMLElement>('[role="group"][aria-label^="Effort for "]');
  const checked = () => [...menu()!.querySelectorAll('[role="menuitemradio"][aria-checked="true"]')]
    .map((element) => (element.querySelector(".mode-two > span") ?? element).textContent?.trim());
  // The server applies a receipt and sends a new view with the setting.
  const apply = async (settings: ChatSettings, selectedModel = view.selectedModel) => {
    receipts.shift()!("applied");
    Object.assign(view, { revision: view.revision + 1, settings: { ...view.settings, ...settings }, selectedModel });
    await settle();
  };
  // Only the receipt, with no new view yet.
  const ack = async () => {
    receipts.shift()!("applied");
    await settle();
  };
  const show = async (settings: ChatSettings) => {
    Object.assign(view, { revision: view.revision + 1, settings: { ...view.settings, ...settings } });
    await settle();
  };
  const sendButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
  return { trigger, menu, item, row, checked, sent, apply, ack, show, draft, sendButton };
}

test("a second pick while a chat setting is saving is not shown as chosen, and nothing is dropped", async () => {
  const { trigger, menu, item, row, checked, sent, apply } = configureRoom();
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  await pick(item("High", row()!), "click");
  await pick(item("Plan"), "click");
  expect(sent.map(({ effort, mode }) => effort ?? mode)).toEqual(["high"]);
  expect(menu()).not.toBeNull();
  expect(checked()).toEqual(["Claude Code's setting", "Default", "Ask permissions"]);
  expect(item("Plan").getAttribute("aria-disabled")).toBe("true");
  expect(menu()!.querySelector(".model-mode-note")?.textContent).toBe("Saving…");

  await apply({ effort: "high" });
  expect(checked()).toEqual(["Claude Code's setting", "High", "Ask permissions"]);
  expect(item("Plan").getAttribute("aria-disabled")).toBeNull();
  await pick(item("Plan"), "click");
  expect(sent.map(({ effort, mode }) => effort ?? mode)).toEqual(["high", "plan"]);
  await apply({ mode: "plan" });
  expect(checked()).toEqual(["Claude Code's setting", "High", "Plan"]);
  expect(menu()!.querySelector(".model-mode-note")?.textContent).toBe("These settings apply to this chat only.");
});

test("the menu and Send stay locked from a chat setting's receipt until the view shows it", async () => {
  // A receipt that lands before its view must not unlock a pick or a send made against the old view.
  const { trigger, item, row, checked, sent, ack, show, draft, sendButton } = configureRoom();
  draft.text = "Hello";
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  await pick(item("High", row()!), "click");
  expect(sendButton().disabled).toBe(true);
  expect(document.querySelector(".composer-message[role=status]")?.textContent).toContain("Applying chat settings");
  await ack();
  expect(item("Plan").getAttribute("aria-disabled")).toBe("true");
  expect(sendButton().disabled).toBe(true);
  await pick(item("Plan"), "click");
  expect(sent.map(({ effort, mode }) => effort ?? mode)).toEqual(["high"]);

  await show({ effort: "high" });
  expect(checked()).toEqual(["Claude Code's setting", "High", "Ask permissions"]);
  expect(item("Plan").getAttribute("aria-disabled")).toBeNull();
  expect(sendButton().disabled).toBe(false);
});

test("a chat setting whose view never comes unlocks after the bound with a visible reason", async () => {
  const { trigger, item, row, ack, draft, sendButton } = configureRoom();
  draft.text = "Hello";
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  // Hold only the 5 s bound; the test's own zero-delay settling keeps real timers.
  const real = globalThis.setTimeout;
  const bounds: Array<() => void> = [];
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
    if (ms !== 5_000) return real(callback, ms);
    bounds.push(callback);
    return 0;
  }) as typeof setTimeout);
  try {
    await pick(item("High", row()!), "click");
    await ack();
    expect(sendButton().disabled).toBe(true);
    expect(item("Plan").getAttribute("aria-disabled")).toBe("true");
    expect(bounds).toHaveLength(1);
    bounds[0]!();
    await settle();
  } finally {
    timers.mockRestore();
  }
  expect(item("Plan").getAttribute("aria-disabled")).toBeNull();
  expect(sendButton().disabled).toBe(false);
  expect(document.querySelector('.composer-message[data-feedback="failed"]')?.textContent)
    .toBe("The chat setting was saved but has not shown yet. Check the selection before you send.");
});

test("an effort pick right after a model pick waits for the new model's row", async () => {
  const { trigger, item, row, checked, sent, apply } = configureRoom();
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  await pick(item("Opus"), "click");
  // The row is still the old model's until the server confirms Opus; a level in it is not sent or shown.
  expect(row()?.getAttribute("aria-label")).toBe("Effort for Claude Code's setting");
  expect(item("High", row()!).getAttribute("aria-disabled")).toBe("true");
  await pick(item("High", row()!), "Enter");
  expect(sent.map(({ model, effort }) => model ?? effort)).toEqual(["opus"]);
  expect(checked()).toEqual(["Claude Code's setting", "Default", "Ask permissions"]);

  await apply({ model: "opus" }, menuModels[1]);
  expect(row()?.getAttribute("aria-label")).toBe("Effort for Opus");
  expect(checked()).toEqual(["Opus", "Default", "Ask permissions"]);
  await pick(item("Medium", row()!), "Enter");
  expect(sent.map(({ model, effort }) => model ?? effort)).toEqual(["opus", "medium"]);
  await apply({ effort: "medium" });
  expect(checked()).toEqual(["Opus", "Medium", "Ask permissions"]);
});

test("an older chosen model missing from the shortlist still shows in the menu with its effort row", async () => {
  setSystemTime(new Date(Date.now()));
  const settings = reactive<ChatSettings>({ model: "claude-opus-5-2", effort: "high" });
  const picks: string[] = [];
  const older: ChatModel = { id: "claude-opus-5-2", label: "Opus 5.2", effortLevels: ["low", "high"] };
  mount(() => h(ChatModelModeMenu, {
    models: [{ id: "default", label: "Default" }, { id: "claude-opus-5-5", label: "Opus 5.5", effortLevels: ["high"] }],
    selectedModel: older, settings, disabled: false,
    onModel: (model: string) => picks.push(`model:${model}`),
    onEffort: (level: string) => {
      picks.push(`effort:${level}`);
      if (level === "default") delete settings.effort; else settings.effort = level as EffortLevel;
    },
    onMode: () => {},
  }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.getAttribute("aria-label")).toBe("Model and mode: Opus 5.2 · High · Ask permissions");
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Model and mode"]')!;
  const names = [...menu.querySelectorAll('[role="menuitemradio"]')].map((element) => element.textContent?.trim());
  expect(names.slice(0, 3)).toEqual(["Claude Code's setting", "Opus 5.2", "Default"]);
  const row = menu.querySelector<HTMLElement>('[role="group"][aria-label="Effort for Opus 5.2"]')!;
  const level = (name: string) => [...row.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find((element) => element.textContent?.trim() === name)!;
  expect(level("High").getAttribute("aria-checked")).toBe("true");
  await pick(level("Default"), "click");
  expect(picks).toEqual(["effort:default"]);
  expect(trigger.getAttribute("aria-label")).toBe("Model and mode: Opus 5.2 · Ask permissions");
  pressKey(document.activeElement ?? trigger, "Escape");
  await settle();
});

test("after Make lead a Codex chat says that Codex is told", async () => {
  const { clearLeadHint, leadHintGeneration, noteLeadChange } = await import("../src/chats/lead-hints.ts");
  noteLeadChange("demo-app", id, null);
  const { host } = protocolRoom([], "ready", "codex-chat");
  await nextTick();
  expect(host.querySelector(".lead-hint")?.textContent).toBe("This chat now leads demo-app. Codex is told on your next message.");
  clearLeadHint(id, leadHintGeneration(id));
});

test("after Make lead the chat shows when Claude is told, and the hint stays until a send is applied", async () => {
  const { leadHintText, noteLeadChange } = await import("../src/chats/lead-hints.ts");
  const previous = crypto.randomUUID();
  noteLeadChange("demo-app", id, previous);
  expect(leadHintText("demo-app", false)).toBe("This chat no longer leads demo-app. Claude is told on your next message.");
  const { host, runtime } = protocolRoom([], "ready");
  const receipts = [chatReceipt(id, { status: "rejected", code: "CAPACITY" }), chatReceipt(id, { status: "applied" })];
  runtime.sendChat = mock(() => ({ id, receipt: Promise.resolve(receipts.shift()!) }));
  await nextTick();
  const hint = () => host.querySelector(".lead-hint");
  const text = "This chat now leads demo-app. Claude is told on your next message.";
  expect(hint()?.textContent).toBe(text);
  expect(hint()?.getAttribute("role")).toBe("status");
  const send = async (message: string) => {
    fill(composer(host), message);
    await nextTick();
    await settledButton(host);
    (named(host, "Send") as HTMLButtonElement).click();
    for (let tick = 0; tick < 5; tick++) await Bun.sleep(0);
    await nextTick();
  };
  await send("Rejected for capacity");
  expect(runtime.sendChat).toHaveBeenCalledTimes(1);
  expect(hint()?.textContent).toBe(text);
  await send("Hello lead");
  expect(runtime.sendChat).toHaveBeenCalledTimes(2);
  expect(hint()).toBeNull();
});

test("the lead hint goes once Claude has a newer message that was not sent from here, such as a lane's report", async () => {
  const { noteLeadChange } = await import("../src/chats/lead-hints.ts");
  noteLeadChange("demo-app", id, null);
  const { host, update } = protocolRoom([], "ready");
  await nextTick();
  const hint = () => host.querySelector(".lead-hint");
  const turnId = crypto.randomUUID();
  const message = (offset: number) => [{ id: crypto.randomUUID(), role: "user" as const, text: "Automatic report", turnId,
    at: new Date(Date.now() + offset).toISOString(), streaming: false }];
  await update({ entries: message(-60_000), turn: { id: turnId, outcome: "completed" } });
  expect(hint()).not.toBeNull();
  await update({ entries: message(1000), turn: { id: turnId, outcome: "running" } });
  expect(hint()).not.toBeNull();
  await update({ entries: message(1000), turn: { id: turnId, outcome: "running", delivered: true } });
  expect(hint()).toBeNull();
});

test("a send started before a newer lead hint does not clear that hint when it is applied", async () => {
  const { noteLeadChange } = await import("../src/chats/lead-hints.ts");
  noteLeadChange("demo-app", id, null);
  const { host, runtime } = protocolRoom([], "ready");
  const receipt = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
  runtime.sendChat = mock(() => ({ id, receipt: receipt.promise }));
  await nextTick();
  fill(composer(host), "Sent before Stop");
  await nextTick();
  (named(host, "Send") as HTMLButtonElement).click();
  await nextTick();
  noteLeadChange("demo-app", null, id);
  await nextTick();
  const newer = "This chat no longer leads demo-app. Claude is told on your next message.";
  expect(host.querySelector(".lead-hint")?.textContent).toBe(newer);
  receipt.resolve(chatReceipt(id, { status: "applied" }));
  for (let tick = 0; tick < 5; tick++) await Bun.sleep(0);
  await nextTick();
  expect(host.querySelector(".lead-hint")?.textContent).toBe(newer);
});

// Messages queued while Claude works.
function queuedRoom() {
  const room = protocolRoom();
  const commands: { op: string; args: Record<string, unknown> }[] = [];
  const ids: (string | undefined)[] = [];
  const replies: PromiseWithResolvers<ReturnType<typeof chatReceipt>>[] = [];
  room.runtime.command = mock((input: { op: string; args: Record<string, unknown> }, commandId?: string) => {
    commands.push(input);
    ids.push(commandId);
    const reply = Promise.withResolvers<ReturnType<typeof chatReceipt>>();
    replies.push(reply);
    return reply.promise;
  }) as unknown as ClientRuntime["command"];
  return { ...room, commands, ids, replies };
}
const running = { turn: { id, outcome: "running" as const, delivered: true as const }, interrupt: "available" as const };
const itemA = crypto.randomUUID();
const itemB = crypto.randomUUID();

test("while Claude works, Enter and the Queue button queue the draft beside Stop; the box clears once the server holds it", async () => {
  const { host, update, commands, replies } = queuedRoom();
  await update(running);
  expect(named(host, "Stop")).toBeDefined();
  const input = composer(host);
  fill(input, "Then add a line about the bell.");
  await nextTick();
  const queue = named(host, "Queue message") as HTMLButtonElement;
  expect(queue.disabled).toBe(false);
  key(input, "Enter");
  await nextTick();
  expect(commands).toEqual([{ op: "chat.queue", args: {
    sessionId: id, agentId: expect.any(String), generation: id, text: "Then add a line about the bell.", approvals: true, effort: "default",
  } }]);
  expect(input.value).toBe("Then add a line about the bell.");
  expect(queue.disabled).toBe(true);
  replies[0]!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(input.value).toBe("");
  await update({ ...running, queue: { items: [{ id: itemA, preview: "Then add a line about the bell." }] } });
  const strip = host.querySelector(".queue-strip")!;
  expect(strip.getAttribute("aria-label")).toBe("Queued messages");
  expect(strip.querySelector(".queue-head")?.textContent).toContain("Queued · 1");
  expect(strip.querySelector(".queue-head")?.textContent).toContain("Sent one at a time, after this reply");
  // The strip sits right above the composer.
  expect(strip.nextElementSibling?.classList.contains("conversation-activity-row")).toBe(true);
});

// One round button that sends, stops or queues.
test("one round button says what it does in every state", async () => {
  const { host, update } = queuedRoom();
  const button = roundButton(host);
  const state = () => [button.getAttribute("aria-label"), button.disabled];
  expect(state()).toEqual(["Send, nothing written yet", true]);
  fill(composer(host), "Hello");
  await nextTick();
  expect(state()).toEqual(["Send", false]);
  await update(running);
  expect(state()).toEqual(["Queue message", false]);
  fill(composer(host), "  ");
  await nextTick();
  expect(state()).toEqual(["Stop", false]);
  await update({ ...running, interrupt: "stopping" });
  expect(state()).toEqual(["Stopping", true]);
  await update({ ...running, interrupt: "unconfirmed" });
  expect(state()).toEqual(["Stop chat", false]);
  expect(button.textContent?.trim()).toBe("Stop chat");
  // Nothing can be queued now, so the forced stop stays with text typed too.
  fill(composer(host), "Later");
  await nextTick();
  expect(state()).toEqual(["Stop chat", false]);
  expect(host.querySelectorAll(".composer-button")).toHaveLength(1);
  expect(roundButton(host) === button).toBe(true);
});

test("a press within half a second of a change of meaning does nothing", async () => {
  const { host, runtime, update, commands } = queuedRoom();
  const send = mock(() => ({ id: crypto.randomUUID(), receipt: new Promise<never>(() => {}) }));
  runtime.sendChat = send;
  const button = roundButton(host);
  // Typing makes an idle button useful at once: before, a press did nothing.
  fill(composer(host), "Go");
  await nextTick();
  button.click();
  expect(send).toHaveBeenCalledTimes(1);
  // The second click of a double click must not stop the reply it just asked for.
  await update(running);
  expect(button.getAttribute("aria-label")).toBe("Stop");
  button.click();
  expect(commands).toEqual([]);
  await settledButton(host);

  fill(composer(host), "Next");
  await settledButton(host);
  // The reply ends just as Queue is clicked: the click must not send.
  button.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await update({ turn: { id, outcome: "completed" } });
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(send).toHaveBeenCalledTimes(1);
  expect(commands).toEqual([]);
  expect(composer(host).value).toBe("Next");
});

test("a fresh click on Send after a Full access turn ends sends the draft immediately", async () => {
  const { host, runtime, update, commands } = queuedRoom();
  const send = mock(() => ({ id: crypto.randomUUID(), receipt: new Promise<never>(() => {}) }));
  runtime.sendChat = send;
  await update({ ...running, settings: { mode: "bypass" } });
  fill(composer(host), "Next");
  await nextTick();
  const button = roundButton(host);
  button.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await update({ turn: { id, outcome: "completed" } });
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(send).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  expect(composer(host).value).toBe("Next");
  await nextTick();
  expect(host.querySelector(".composer-message[data-feedback=failed]")?.textContent).toContain("Your draft was kept");
  button.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  button.dispatchEvent(new window.MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(send).toHaveBeenCalledTimes(1);
});

test.each(["", "Typed"])("a Stop aimed at a reply that just ended does not stop the next queued one (text: '%s')", async (text) => {
  const { host, update, commands } = queuedRoom();
  await update(running);
  fill(composer(host), text);
  await nextTick();
  await settledButton(host);
  const next = { ...running, turn: { ...running.turn, id: crypto.randomUUID() } };
  // The server ends one turn and starts the next in one step.
  await update(next);
  const stop = named(host, "Stop") as HTMLButtonElement;
  stop.click();
  expect(commands).toEqual([]);
  await until(() => { stop.click(); return commands.length > 0; });
  expect(commands[0]).toMatchObject({ op: "chat.interrupt", args: { turnId: next.turn.id } });
});

test("Queue does not turn into Stop under a second click once the box clears", async () => {
  const { host, update, commands, replies } = queuedRoom();
  await update(running);
  fill(composer(host), "Queue me");
  await nextTick();
  await settledButton(host);
  roundButton(host).click();
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "applied" }));
  await until(() => roundButton(host).getAttribute("aria-label") === "Stop");
  roundButton(host).click();
  expect(commands.map(({ op }) => op)).toEqual(["chat.queue"]);
  await settledButton(host);
  roundButton(host).click();
  expect(commands.map(({ op }) => op)).toEqual(["chat.queue", "chat.interrupt"]);
});

test("Enter just after Stop, or just after the stopped reply ends, keeps the text and sends nothing", async () => {
  const { host, runtime, update, commands, replies } = queuedRoom();
  const send = mock(() => ({ id: crypto.randomUUID(), receipt: new Promise<never>(() => {}) }));
  runtime.sendChat = send;
  await update(running);
  const input = composer(host);
  fill(input, "Not yet");
  await nextTick();
  await until(() => !named(host, "Stop").hasAttribute("aria-disabled"));
  named(host, "Stop").click();
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(key(input, "Enter").defaultPrevented).toBe(true);
  expect(commands.map(({ op }) => op)).toEqual(["chat.interrupt"]);
  await update({ turn: { id, outcome: "cancelled" } });
  key(input, "Enter");
  expect(send).not.toHaveBeenCalled();
  expect(input.value).toBe("Not yet");
  await nextTick();
  expect(host.querySelector(".composer-message[data-feedback=failed]")?.textContent).toContain("Your draft was kept");
  await until(() => { key(input, "Enter"); return send.mock.calls.length > 0; });
  expect(input.value).toBe("");
});

test("a reply that ends by itself does not hold Enter back", async () => {
  const { host, runtime, update } = queuedRoom();
  const send = mock(() => ({ id: crypto.randomUUID(), receipt: new Promise<never>(() => {}) }));
  runtime.sendChat = send;
  await update(running);
  fill(composer(host), "Go on");
  await update({ turn: { id, outcome: "completed" } });
  key(composer(host), "Enter");
  expect(send).toHaveBeenCalledTimes(1);
});

test("with text typed, Stop waits in the Working line and hands its focus back when the reply ends", async () => {
  const { host, update } = queuedRoom();
  await update(running);
  expect(host.querySelector(".turn-stop")).toBeNull();
  fill(composer(host), "Later");
  await nextTick();
  const stop = host.querySelector<HTMLButtonElement>(".turn-stop")!;
  expect(stop.textContent?.trim()).toBe("Stop");
  // Before the box, so Shift+Tab reaches it.
  expect(stop.compareDocumentPosition(composer(host)) & 4).toBe(4);
  stop.focus();
  await update({ turn: { id, outcome: "completed" } });
  await nextTick();
  expect(host.querySelector(".turn-stop")).toBeNull();
  expect(document.activeElement?.id).toBe("conversation-message");
});

test("a Codex chat's refusal of /compact says its sentence once", async () => {
  const { host, publishCatalog } = protocolRoom([], "ready", "codex-chat");
  publishCatalog({ state: "ready", rows: [], overflow: false });
  composer(host).focus();
  fill(composer(host), "/compact");
  await nextTick();
  composer(host).form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await nextTick();
  expect(host.textContent!.split("This command is available in the command-line app. Your draft was kept.")).toHaveLength(2);
  expect(host.querySelector(".composer-refusal button")).toBeNull();
});

test.each([
  ["full", { status: "rejected", code: "CAPACITY" }, "The queue is full. Remove a message or wait for this reply."],
  ["refused", { status: "rejected", code: "SESSION_BUSY" }, "This chat cannot take queued messages right now. Your draft was kept."],
  ["unconfirmed", undefined, "Check the queue before sending again."],
] as const)("a %s queue command keeps the draft and says why", async (_, outcome, message) => {
  const { host, update, replies } = queuedRoom();
  await update({ ...running, queue: { items: [{ id: itemA, preview: "First" }] } });
  const input = composer(host);
  fill(input, "Keep me");
  key(input, "Enter");
  await nextTick();
  if (outcome) replies[0]!.resolve(chatReceipt(id, outcome));
  else replies[0]!.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  await nextTick();
  expect(input.value).toBe("Keep me");
  expect(host.querySelector(".queue-error")?.textContent).toBe(message);
});

test("text typed while a queue command is in flight stays in the box", async () => {
  const { host, update, replies } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "Queued text");
  key(input, "Enter");
  await nextTick();
  fill(input, "Queued text, and more");
  replies[0]!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(input.value).toBe("Queued text, and more");
});

test("a reset command is not queued; a full queue disables Queue", async () => {
  const { host, update, commands } = queuedRoom();
  const items = Array.from({ length: 10 }, (_, index) => ({ id: crypto.randomUUID(), preview: `Q${index}` }));
  await update({ ...running, queue: { items: items.slice(0, 9) } });
  const input = composer(host);
  fill(input, "/clear");
  key(input, "Enter");
  await nextTick();
  expect(commands).toEqual([]);
  expect(host.textContent).toContain("Wait for this reply to finish, then start a fresh session.");
  fill(input, "Eleventh");
  await update({ ...running, queue: { items } });
  expect((named(host, "Queue message") as HTMLButtonElement).disabled).toBe(true);
});

test("Remove sends the row's id; a paused queue says so and Resume releases it", async () => {
  const { host, update, commands, replies } = queuedRoom();
  await update({ turn: { id, outcome: "cancelled" }, queue: { paused: true, items: [
    { id: itemA, preview: "Then add a line about the bell." },
    { id: itemB, preview: "After that, run the web tests.", truncated: true },
  ] } });
  const strip = host.querySelector(".queue-strip")!;
  expect(strip.hasAttribute("data-paused")).toBe(true);
  expect(strip.getAttribute("aria-label")).toBe("Queued messages, paused");
  expect(strip.querySelector(".queue-head strong")?.textContent).toBe("Queue paused · 2");
  expect(strip.textContent).toContain("Kept until you resume or remove them, even if Lanehouse restarts");
  expect([...strip.querySelectorAll(".queue-text")].map((node) => node.textContent)).toEqual([
    "Then add a line about the bell.", "After that, run the web tests.",
  ]);
  // Idle and paused: the composer sends as usual (the queue stays paused).
  expect(named(host, "Send, nothing written yet")).toBeDefined();

  const remove = named(strip, "Remove queued message 2") as HTMLButtonElement;
  remove.click();
  await nextTick();
  expect(commands.at(-1)).toEqual({ op: "chat.queue_remove", args: { sessionId: id, agentId: expect.any(String), itemId: itemB } });
  expect(remove.disabled).toBe(true);
  replies.at(-1)!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);

  const resume = named(strip, "Resume queue") as HTMLButtonElement;
  resume.click();
  await nextTick();
  expect(commands.at(-1)).toEqual({ op: "chat.queue_resume", args: { sessionId: id, agentId: expect.any(String), itemId: itemA, effort: "default" } });
  replies.at(-1)!.resolve(chatReceipt(id, { status: "rejected", code: "SESSION_BUSY" }));
  await Bun.sleep(0);
  await nextTick();
  expect(strip.querySelector(".queue-error")?.textContent).toBe("Claude is still stopping. Try Resume again in a moment.");
  await update({ ...running, queue: { items: [{ id: itemA, preview: "Then add a line about the bell." }] } });
  expect(host.querySelector(".queue-strip")?.hasAttribute("data-paused")).toBe(false);
  await update({ ...running });
  expect(host.querySelector(".queue-strip")).toBeNull();
});

// Edit takes a queued message back into the box. The view has only a flattened preview, so Edit needs the
// exact text, which this page has for what it queued itself.
async function queuedByThisPage(text: string) {
  const room = queuedRoom();
  await room.update(running);
  fill(composer(room.host), text);
  key(composer(room.host), "Enter");
  await nextTick();
  room.replies[0]!.resolve(chatReceipt(id, { status: "applied", result: { entryId: itemA } }));
  await Bun.sleep(0);
  await room.update({ ...running, queue: { items: [{ id: itemA, preview: "First line Second line" }, { id: itemB, preview: "From another tab" }] } });
  return room;
}
const queueNote = (host: Element) => host.querySelector(".queue-error, .queue-feedback")?.textContent;

test("Edit returns the exact text, before what is typed, once the server has taken it out of the queue", async () => {
  const { host, update, commands, replies } = await queuedByThisPage("First line\nSecond line");
  expect([...host.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "Edit")).toHaveLength(1);
  fill(composer(host), "Typed since");
  named(host, "Edit queued message 1").click();
  await nextTick();
  expect(commands.at(-1)).toEqual({ op: "chat.queue_remove", args: { sessionId: id, agentId: expect.any(String), itemId: itemA } });
  expect(composer(host).value).toBe("Typed since");
  replies.at(-1)!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  await update({ ...running });
  expect(composer(host).value).toBe("First line\nSecond line\n\nTyped since");
  expect(document.activeElement?.id).toBe("conversation-message");
});

test("Edit of a message that was already sent puts nothing in the box and says so", async () => {
  const { host, replies } = await queuedByThisPage("First line\nSecond line");
  named(host, "Edit queued message 1").click();
  await nextTick();
  replies.at(-1)!.resolve(chatReceipt(id, { status: "rejected", code: "NOT_FOUND" }));
  await Bun.sleep(0);
  await nextTick();
  expect(composer(host).value).toBe("");
  expect(queueNote(host)).toBe("That message is no longer in the queue. It may have been sent already.");
});

test("a note about the queue does not hide what happens to the next message", async () => {
  const { host, runtime, update, replies } = await queuedByThisPage("First line\nSecond line");
  named(host, "Edit queued message 1").click();
  await nextTick();
  replies.at(-1)!.resolve(chatReceipt(id, { status: "rejected", code: "NOT_FOUND" }));
  await Bun.sleep(0);
  await update({ turn: { id, outcome: "completed" } });
  expect(queueNote(host)).toContain("no longer in the queue");
  runtime.sendChat = mock(() => ({ id: crypto.randomUUID(), receipt: Promise.resolve(chatReceipt(id, { status: "rejected", code: "CAPACITY" })) }));
  fill(composer(host), "Next");
  key(composer(host), "Enter");
  for (let tick = 0; tick < 5; tick++) await Bun.sleep(0);
  await nextTick();
  expect(host.textContent).toContain("All chat slots are busy.");
});

test("after an unconfirmed Edit the text is in the box, so the message no longer offers Edit", async () => {
  const { host, replies } = await queuedByThisPage("First line\nSecond line");
  named(host, "Edit queued message 1").click();
  await nextTick();
  replies.at(-1)!.reject(new Error("Disconnected"));
  await Bun.sleep(0);
  await nextTick();
  expect(host.querySelectorAll('[aria-label="Edit queued message 1"]')).toHaveLength(0);
  expect((named(host, "Remove queued message 1") as HTMLButtonElement).disabled).toBe(false);
});

// Combined review: text that reached the box while a queue receipt was pending was sent twice.
const pressEdit = (host: Element) => (named(host, "Edit queued message 1") as HTMLButtonElement).click();
// What a screen reader says about an Edit that has to wait.
const editReason = (host: Element) => {
  const button = named(host, "Edit queued message 1");
  if (button.getAttribute("aria-disabled") !== "true") return;
  return host.querySelector("#" + button.getAttribute("aria-describedby"))?.textContent?.trim();
};
const settled = async () => { for (let i = 0; i < 4; i++) { await Bun.sleep(0); await nextTick(); } };
const compose = (input: Element, type: "compositionstart" | "compositionend") =>
  input.dispatchEvent(new window.CompositionEvent(type, { bubbles: true }));
const applied = () => chatReceipt(id, { status: "applied" });
const ops = (commands: { op: string }[]) => commands.map(({ op }) => op);

test("Edit waits while a message is being queued", async () => {
  const { host, commands, replies } = await queuedByThisPage("First line\nSecond line");
  fill(composer(host), "B");
  key(composer(host), "Enter");
  await nextTick();
  expect(editReason(host)).toBe("Edit waits until your other message has arrived.");
  pressEdit(host);
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue"]);
  replies.at(-1)!.resolve(applied());
  await Bun.sleep(0);
  await nextTick();
  expect(composer(host).value).toBe("");
  expect(editReason(host)).toBeUndefined();
});

test("nothing is queued while an Edit is on its way", async () => {
  const { host, commands, replies } = await queuedByThisPage("First line\nSecond line");
  fill(composer(host), "B");
  pressEdit(host);
  await nextTick();
  key(composer(host), "Enter");
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue_remove"]);
  replies.at(-1)!.resolve(applied());
  await Bun.sleep(0);
  expect(composer(host).value).toBe("First line\nSecond line\n\nB");
  key(composer(host), "Enter");
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue_remove", "chat.queue"]);
});

test("a chat that is left and opened again still waits for its queue receipt", async () => {
  const { runtime, view, commands, replies } = queuedRoom();
  const draft = reactive<Draft>({ text: "B", queued: new Map([[itemA, "First"]]) });
  const open = ref(true);
  const host = mount(() => h("div", open.value ? [h(ConversationPanel, { runtime, draft, live: true, readOnly: false,
    view: { ...view, ...running, queue: { items: [{ id: itemA, preview: "First" }] } } })] : []));
  key(composer(host), "Enter");
  open.value = false;
  await nextTick();
  open.value = true;
  await nextTick();
  expect(composer(host).value).toBe("B");
  key(composer(host), "Enter");
  pressEdit(host);
  expect(ops(commands)).toEqual(["chat.queue"]);
  replies[0]!.resolve(applied());
  await Bun.sleep(0);
  await nextTick();
  expect(composer(host).value).toBe("");
});

test("dictation waits for a queue receipt when the reply ends first", async () => {
  const { host, update, replies } = queuedRoom();
  await update(running);
  fill(composer(host), "B");
  key(composer(host), "Enter");
  await update({ turn: { id, outcome: "completed" } });
  const blocked = named(host, "Wait for the message to finish sending before dictating.") as HTMLButtonElement;
  expect(blocked.disabled).toBe(true);
  expect(blocked.title).toBe(blocked.getAttribute("aria-label")!);
  replies[0]!.resolve(applied());
  await Bun.sleep(0);
  await nextTick();
  expect((named(host, "Dictate") as HTMLButtonElement).disabled).toBe(false);
});

class DraftRecognition {
  static last: DraftRecognition;
  static available = async () => "available";
  processLocally = false;
  stopping = false;
  onend?: () => void;
  onresult?: (event: { results: RecognitionResult[] }) => void;
  start() { DraftRecognition.last = this; }
  stop() { this.stopping = true; }
  abort() { this.stopping = false; }
  hear(transcript: string) { this.onresult?.({ results: [{ isFinal: false, 0: { transcript } }] }); }
  finishWith(transcript: string) {
    if (this.stopping) this.hear(transcript);
    this.onend?.();
  }
}

test("dictation keeps speaking through startup, a new reply and a lane report until a question opens", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const { host, update, commands } = queuedRoom();
  await update({ state: "loading" });
  named(host, "Dictate").click();
  await settled();
  DraftRecognition.last.hear("words during startup");
  await update({ ...running, entries: [{ id: itemA, role: "user", text: "Lane completed", streaming: false,
    report: { lane: itemB, title: "Check notes", word: "DONE", line: "Lane completed" } }] });
  expect(composer(host).value).toBe("words during startup");
  DraftRecognition.last.hear("words during startup and reply");
  await nextTick();
  const input = composer(host);
  input.focus();
  input.setSelectionRange(0, 0);
  compose(input, "compositionstart");
  key(input, "Enter");
  expect(input.value).toBe("words during startup and reply");
  await update({ ...running, requests: [questionRequest()] });
  expect(host.querySelector(".question-deck")).not.toBeNull();
  DraftRecognition.last.finishWith("words during startup and reply, with the ending");
  input.value = "入力 " + input.value;
  compose(input, "compositionend");
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await settled();
  expect(input.value).toBe("入力 words during startup and reply, with the ending");
  expect(commands).toEqual([]);
});

test("finishing dictation with a full queue leaves all words and explains why", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const room = queuedRoom();
  const { host, update, commands } = room;
  await update(running);
  named(host, "Dictate").click();
  await settled();
  DraftRecognition.last.hear("keep the whole draft");
  key(composer(host), "Enter");
  const { CHAT_QUEUE_LIMIT } = await import("../../../packages/contracts/src/index.ts");
  await update({ ...running, queue: { items: Array.from({ length: CHAT_QUEUE_LIMIT }, () => ({
    id: crypto.randomUUID(), preview: "Queued",
  })) } });
  DraftRecognition.last.onend?.();
  await settled();
  expect(composer(host).value).toBe("keep the whole draft");
  expect(host.querySelector(".queue-error")?.textContent).toContain("The queue is full");
  expect(commands).toEqual([]);

  await update(running);
  named(host, "Dictate").click();
  await settled();
  DraftRecognition.last.hear("and keep the offline words");
  const connection = droppedConnection(room);
  await connection.drop();
  key(composer(host), "Enter");
  DraftRecognition.last.onend?.();
  await settled();
  expect(composer(host).value).toBe("keep the whole draft and keep the offline words");
  expect(host.textContent).toContain("Waiting for the server");
  expect(host.textContent).toContain("Dictation lost its connection. Your draft was kept.");
  expect(commands).toEqual([]);
  await connection.live();
  await update(running);
  expect(host.textContent).not.toContain("Waiting for the server");
});

test("dictation explains why a question interrupted a pending send", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const { host, update, commands } = queuedRoom();
  await update(running);
  named(host, "Dictate").click();
  await settled();
  const input = composer(host);
  key(input, "Enter");
  await update({ ...running, requests: [questionRequest()] });
  DraftRecognition.last.finishWith("words that arrived after the question");
  await settled();
  expect(host.querySelector(".composer-actions [role=status]")?.textContent).toContain("Your draft was kept");
  expect(input.value).toBe("words that arrived after the question");
  expect(commands).toEqual([]);
  await update(running);
  expect(host.textContent).not.toContain("A question is waiting. Your draft was kept.");
});

test("an interrupted empty dictation leaves no draft notice", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const { host, update, commands } = queuedRoom();
  await update(running);
  named(host, "Dictate").click();
  await settled();
  const input = composer(host);
  key(input, "Enter");
  await update({ ...running, requests: [questionRequest()] });
  DraftRecognition.last.finishWith("");
  await settled();
  expect(input.value).toBe("");
  expect(host.textContent).not.toContain("A question is waiting. Your draft was kept.");
  expect(commands).toEqual([]);
});

test("a successful queue clears the earlier dictation refusal", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const { host, update, commands, replies } = queuedRoom();
  await update({ turn: { id, outcome: "running" }, interrupt: "available" });
  named(host, "Dictate").click();
  await settled();
  const input = composer(host);
  key(input, "Enter");
  DraftRecognition.last.finishWith("queue this when ready");
  await settled();
  expect(host.textContent).toContain("Your draft was kept");
  expect(commands).toEqual([]);
  await update(running);
  key(input, "Enter");
  await settled();
  replies[0]!.resolve(applied());
  await settled();
  expect(input.value).toBe("");
  expect(ops(commands)).toEqual(["chat.queue"]);
  expect(host.textContent).not.toContain("Your draft was kept");
});

test("Enter during the hold after Stop tells the dictating user to press it again", async () => {
  Object.defineProperty(globalThis, "SpeechRecognition", { configurable: true, value: DraftRecognition });
  const { host, update, commands } = queuedRoom();
  await update(running);
  named(host, "Dictate").click();
  await settled();
  const stop = host.querySelector<HTMLButtonElement>(".turn-stop")!;
  await until(() => !stop.hasAttribute("aria-disabled"));
  stop.click();
  key(composer(host), "Enter");
  await nextTick();
  expect(host.textContent).toContain("Your draft was kept. Press Enter again in a moment");
  expect(DraftRecognition.last.stopping).toBe(false);
  expect(ops(commands)).toEqual(["chat.interrupt"]);
});

// An unconfirmed send whose text is back in the box, beside a queued message this page can edit.
async function unconfirmedBesideQueue(text = "Fix the door", queued = "Fix the bell") {
  const room = await queuedByThisPage(queued);
  const sendId = crypto.randomUUID();
  room.runtime.sendChat = mock(() => ({ id: sendId, receipt: Promise.resolve(chatReceipt(sendId, { status: "outcome_unknown" })) }));
  const queue = { paused: true as const, items: [{ id: itemA, preview: queued }] };
  await room.update({ turn: { id, outcome: "cancelled" }, queue });
  fill(composer(room.host), text);
  key(composer(room.host), "Enter");
  await settled();
  expect(composer(room.host).value).toBe(text);
  return { ...room, sendId, queue };
}

test.each([
  ["untouched", "Fix the door"], ["cleared", ""], ["changed", "Fix a door"],
])("Edit waits beside an unconfirmed send whose text is %s; Remove does not", async (how, text) => {
  const { host, commands } = await unconfirmedBesideQueue();
  if (how === "cleared") editComposer(composer(host), "deleteContentBackward", 0, 12, "");
  if (how === "changed") editComposer(composer(host), "insertText", 4, 7, text);
  await settled();
  expect(editReason(host)).toBe("Edit waits: your last message is unconfirmed. When no reply is running, send it again or send another one. You can also remove this one.");
  pressEdit(host);
  await nextTick();
  expect(ops(commands)).toEqual(["chat.queue"]);
  expect(composer(host).value).toBe(text);
  named(host, "Remove queued message 1").click();
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue_remove"]);
});

test("after a late confirmation Edit returns the same text as the message that was sent", async () => {
  const { host, update, queue, sendId, replies } = await unconfirmedBesideQueue("continue", "continue");
  const input = composer(host);
  editComposer(input, "deleteContentBackward", 0, 8, "");
  await settled();
  pressEdit(host);
  await update({ turn: { id, outcome: "cancelled" }, queue, entries: [{ id: sendId, role: "user", text: "continue", streaming: false }] });
  expect(editReason(host)).toBeUndefined();
  pressEdit(host);
  await nextTick();
  replies.at(-1)!.resolve(applied());
  await settled();
  expect(input.value).toBe("continue");
});

test("text typed after an unconfirmed send was cleared is kept for a reload", async () => {
  const { host } = await unconfirmedBesideQueue();
  const input = composer(host);
  editComposer(input, "deleteContentBackward", 0, 12, "");
  await settled();
  editComposer(input, "insertText", 0, 0, "Fix the bell");
  await settled();
  const stored = Object.entries({ ...browser.sessionStorage }).filter(([name]) => name.startsWith("lanehouse.chats.draft."));
  expect(stored.map(([, text]) => text)).toEqual(["Fix the bell"]);
});

test("sending another message ends the wait of an unconfirmed one", async () => {
  const { host, runtime, commands } = await unconfirmedBesideQueue();
  editComposer(composer(host), "deleteContentBackward", 0, 12, "");
  await settled();
  runtime.sendChat = mock(() => ({ id: crypto.randomUUID(), receipt: Promise.resolve(applied()) }));
  fill(composer(host), "Next");
  key(composer(host), "Enter");
  await settled();
  expect(editReason(host)).toBeUndefined();
  pressEdit(host);
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue_remove"]);
});

test("nothing is sent while an Edit is on its way", async () => {
  const { host, runtime, update, replies } = await queuedByThisPage("First");
  await update({ turn: { id, outcome: "cancelled" }, queue: { paused: true, items: [{ id: itemA, preview: "First" }] } });
  const sendChat = mock(() => ({ id: crypto.randomUUID(), receipt: new Promise<never>(() => {}) }));
  runtime.sendChat = sendChat;
  fill(composer(host), "B");
  pressEdit(host);
  await nextTick();
  key(composer(host), "Enter");
  expect(sendChat).not.toHaveBeenCalled();
  replies.at(-1)!.resolve(applied());
  await settled();
  expect(composer(host).value).toBe("First\n\nB");
});

test("one composition takes back at most one message, and none is lost", async () => {
  const { host, update, commands, replies } = await queuedByThisPage("First");
  const input = composer(host);
  fill(input, "Second");
  key(input, "Enter");
  await nextTick();
  replies.at(-1)!.resolve(chatReceipt(id, { status: "applied", result: { entryId: itemB } }));
  await settled();
  pressEdit(host);
  await nextTick();
  compose(input, "compositionstart");
  replies.at(-1)!.resolve(applied());
  await settled();
  await update({ ...running, queue: { items: [{ id: itemB, preview: "Second" }] } });
  expect(editReason(host)).toBe("Edit waits until you finish the word you are typing.");
  pressEdit(host);
  await nextTick();
  expect(ops(commands)).toEqual(["chat.queue", "chat.queue", "chat.queue_remove"]);
  compose(input, "compositionend");
  await settled();
  expect(input.value).toBe("First");
  expect(editReason(host)).toBeUndefined();
});

test.each([["cancelled", "B", ""], ["finished with more words", "B and C", "B and C"]])(
  "a composition open when the queue receipt arrives, then %s", async (_, text, left) => {
    const { host, update, commands, replies } = queuedRoom();
    await update(running);
    const input = composer(host);
    fill(input, "B");
    key(input, "Enter");
    await nextTick();
    compose(input, "compositionstart");
    replies.at(-1)!.resolve(applied());
    await settled();
    input.value = text;
    compose(input, "compositionend");
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    await settled();
    expect(input.value).toBe(left);
    key(input, "Enter");
    await nextTick();
    expect(commands.map(({ args }) => args.text)).toEqual(left ? ["B", left] : ["B"]);
  });

test.each(["queue", "edit"].flatMap((op) => ["disconnected", "rejected", "outcome_unknown", "applied"].map((how) => [op, how] as const)))(
  "a chat left before the receipt of its %s command (%s) waits for nothing afterwards", async (op, how) => {
    const { runtime, view, replies } = queuedRoom();
    const draft = reactive<Draft>({ text: "B", queued: new Map([[itemA, "First"]]) });
    const open = ref(true);
    const host = mount(() => h("div", open.value ? [h(ConversationPanel, { runtime, draft, live: true, readOnly: false,
      view: { ...view, ...running, queue: { items: [{ id: itemA, preview: "First" }] } } })] : []));
    if (op === "queue") key(composer(host), "Enter");
    else pressEdit(host);
    compose(composer(host), "compositionstart");
    await nextTick();
    open.value = false;
    await nextTick();
    if (how === "disconnected") replies[0]!.reject(new Error("Disconnected"));
    else replies[0]!.resolve(chatReceipt(id, how === "rejected" ? { status: how, code: "NOT_FOUND" } : { status: how as "applied" }));
    await settled();
    expect([draft.queueing, draft.queueEditing || undefined, draft.composing || undefined]).toEqual([undefined, undefined, undefined]);
    const kept = op === "queue" ? how === "applied" ? "" : "B" : how === "rejected" ? "B" : "First\n\nB";
    expect(draft.text).toBe(kept);
  });

test("a send confirmed while its edited text is being queued leaves nothing in the box", async () => {
  const { host, update, queue, sendId, replies, commands } = await unconfirmedBesideQueue();
  const input = composer(host);
  editComposer(input, "insertText", 12, 12, "Fix the door and the lock");
  await update({ ...running, queue: { items: queue.items } });
  key(input, "Enter");
  await nextTick();
  expect(commands.at(-1)).toMatchObject({ op: "chat.queue", args: { text: "Fix the door and the lock" } });
  await update({ ...running, queue: { items: queue.items }, entries: [{ id: sendId, role: "user", text: "Fix the door", streaming: false }] });
  replies.at(-1)!.resolve(applied());
  await Bun.sleep(0);
  await nextTick();
  expect(input.value).toBe("");
});

test.each(["outcome_unknown", "disconnected"])("an Edit the server did not confirm (%s) keeps the text and warns", async (how) => {
  const { host, replies } = await queuedByThisPage("First line\nSecond line");
  named(host, "Edit queued message 1").click();
  await nextTick();
  if (how === "disconnected") replies.at(-1)!.reject(new Error("Disconnected"));
  else replies.at(-1)!.resolve(chatReceipt(id, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  await Bun.sleep(0);
  await nextTick();
  expect(composer(host).value).toBe("First line\nSecond line");
  expect(queueNote(host)).toBe("The edit is unconfirmed. The text is in the box, but it may also be queued or sent: check before you send it.");
});

test("Enter while another tab's send is still pending neither queues nor clears the draft", async () => {
  const { host, update, commands } = queuedRoom();
  const pending = { id, turnId: id, role: "user" as const, text: "Sent from tab A", streaming: true };
  await update({ ...running, turn: { id, outcome: "running" }, entries: [pending] });
  const input = composer(host);
  fill(input, "Draft in the other tab");
  await nextTick();
  expect((named(host, "Queue message") as HTMLButtonElement).disabled).toBe(true);
  key(input, "Enter");
  await Bun.sleep(0);
  expect(commands).toEqual([]);
  expect(input.value).toBe("Draft in the other tab");
  // Once Claude has the prompt, the turn is really running and Enter queues.
  await update({ ...running, entries: [{ ...pending, streaming: false }] });
  key(input, "Enter");
  await nextTick();
  expect(commands.map(({ op }) => op)).toEqual(["chat.queue"]);
});

test("while a fresh session is prepared (a running turn with no prompt row yet), Enter neither queues nor clears", async () => {
  const { host, update, commands } = queuedRoom();
  await update({ ...running, turn: { id, outcome: "running" }, entries: [] });
  const input = composer(host);
  fill(input, "Written for the old context");
  await nextTick();
  expect((named(host, "Queue message") as HTMLButtonElement).disabled).toBe(true);
  key(input, "Enter");
  await Bun.sleep(0);
  expect(commands).toEqual([]);
  expect(input.value).toBe("Written for the old context");
  // Delivery, not the absence of a pending row, enables Queue.
  await update({ ...running, entries: [] });
  expect((named(host, "Queue message") as HTMLButtonElement).disabled).toBe(false);
});

test("a queued message that may have reached Claude says so in the paused strip", async () => {
  const { host, update } = queuedRoom();
  await update({ queue: { paused: true, items: [{ id: itemA, preview: "B", unconfirmed: true }, { id: itemB, preview: "C" }] } });
  const rows = [...host.querySelectorAll(".queue-item")];
  expect(rows[0]!.querySelector(".queue-unconfirmed")?.textContent).toBe("May have been sent");
  expect(rows[1]!.querySelector(".queue-unconfirmed")).toBeNull();
});

test("Send waits while a queue command is in flight, even when the reply ends first", async () => {
  const { host, update, commands } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "Queued text");
  key(input, "Enter");
  await nextTick();
  await update({ turn: { id, outcome: "completed" } });
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(true);
  key(input, "Enter");
  await nextTick();
  expect(commands.map(({ op }) => op)).toEqual(["chat.queue"]);
});

test("a refused first queue command says why beside the composer, where there is no strip yet", async () => {
  const { host, update, replies } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "First in line");
  key(input, "Enter");
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "rejected", code: "SESSION_BUSY" }));
  await Bun.sleep(0);
  await nextTick();
  expect(host.querySelector(".queue-strip")).toBeNull();
  expect(host.querySelector(".queue-feedback")?.textContent).toBe("This chat cannot take queued messages right now. Your draft was kept.");
  expect(input.value).toBe("First in line");
  // Once a strip shows, it carries the message instead.
  await update({ ...running, queue: { items: [{ id: itemA, preview: "Earlier" }] } });
  expect(host.querySelector(".queue-feedback")).toBeNull();
  expect(host.querySelector(".queue-error")?.textContent).toBe("This chat cannot take queued messages right now. Your draft was kept.");
});

test("a queue command refused because Claude has finished keeps the draft and says to send it", async () => {
  const { host, update, replies } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "Late");
  key(input, "Enter");
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  await nextTick();
  expect(input.value).toBe("Late");
  expect(host.querySelector(".queue-feedback")?.textContent).toBe("Claude has finished this reply. Your draft was kept; press Enter to send it.");
});

test("Resume names the head it shows, and a refusal because the queue changed says so", async () => {
  const { host, update, commands, replies } = queuedRoom();
  await update({ turn: { id, outcome: "failed" }, queue: { paused: true, items: [{ id: itemB, preview: "B" }, { id: itemA, preview: "C" }] } });
  (named(host, "Resume queue") as HTMLButtonElement).click();
  await nextTick();
  expect(commands.at(-1)).toEqual({ op: "chat.queue_resume", args: { sessionId: id, agentId: expect.any(String), itemId: itemB, effort: "default" } });
  replies.at(-1)!.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  await nextTick();
  expect(host.querySelector(".queue-error")?.textContent).toBe("The queue changed. Check it, then resume again.");
});

test("a queued message clears the lead hint it was queued under, not a newer one", async () => {
  const { leadHint, noteLeadChange } = await import("../src/chats/lead-hints.ts");
  const { host, update, replies } = queuedRoom();
  await update(running);
  noteLeadChange("demo-app", id, null);
  const input = composer(host);
  fill(input, "Queued under the first hint");
  key(input, "Enter");
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(leadHint(id)).toBeUndefined();
  fill(input, "Queued under the old hint");
  noteLeadChange("demo-app", id, null);
  key(input, "Enter");
  await nextTick();
  noteLeadChange("demo-app", null, id); // a newer hint arrives while the queue command is in flight
  replies[1]!.resolve(chatReceipt(id, { status: "applied" }));
  await Bun.sleep(0);
  expect(leadHint(id)).toBe("This chat no longer leads demo-app. Claude is told on your next message.");
});

test("a queue command with an unknown outcome is never retried under its id: check the queue, then a new submission", async () => {
  const { host, update, commands, ids, replies } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "Maybe queued");
  key(input, "Enter");
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "outcome_unknown", code: "OUTCOME_UNKNOWN" }));
  await Bun.sleep(0);
  await nextTick();
  expect(input.value).toBe("Maybe queued");
  expect(host.querySelector(".queue-feedback")?.textContent).toBe("Check the queue before sending again.");
  key(input, "Enter");
  await nextTick();
  expect(commands.map(({ op }) => op)).toEqual(["chat.queue", "chat.queue"]);
  expect(ids[1]).toBeUndefined(); // the runtime makes a new id
});

test("sending the kept draft clears the note that Claude had finished", async () => {
  const { host, update, commands, replies } = queuedRoom();
  await update(running);
  const input = composer(host);
  fill(input, "Late");
  key(input, "Enter");
  await nextTick();
  replies[0]!.resolve(chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }));
  await Bun.sleep(0);
  await update({ turn: { id, outcome: "completed" } });
  expect(host.querySelector(".queue-feedback")).not.toBeNull();
  key(input, "Enter");
  await nextTick();
  expect(commands.at(-1)?.op).toBe("chat.send");
  expect(host.querySelector(".queue-feedback")).toBeNull();
});

test("a row Codex's own review allowed says so", () => {
  const host = mount(() => h(ToolRow, { entry: {
    id: "tool:exec-1", role: "tool", text: "", streaming: false, tool: { name: "Shell", status: "succeeded", inputSummary: "ls" },
    approval: { tool: "Shell", state: "allowed", automatic: true },
  } }));
  expect(host.querySelector("[data-approval-state]")?.textContent).toBe("Allowed · reviewed automatically");
});

test("a Codex chat's mode menu offers its saved mode choices", async () => {
  setSystemTime(new Date(Date.now()));
  mount(() => h(ChatModelModeMenu, { codex: true, models: menuModels, settings: {}, disabled: false }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.textContent).toContain("Ask");
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const modes = [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Mode"] [role="menuitemradio"]')]
    .map((item) => item.textContent?.trim());
  expect(modes).toEqual(["AskCan read. Asks before it changes a file or goes online.",
    "Accept editsChanges files in this folder by itself. Asks before it works elsewhere or goes online.",
    "PlanFor planning. Can read, and asks before it changes a file or goes online.",
    "AutoChanges files in this folder by itself. Codex's own review decides about anything beyond that.",
    "Full accessRuns as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts."]);
  setSystemTime();
});

for (const codex of [false, true]) {
  for (const [mode, label] of [["default", codex ? "Ask" : "Ask permissions"], ["acceptEdits", "Accept edits"],
    ["plan", "Plan"], ["auto", "Auto"], ["bypass", "Full access"]] as const) {
    test(`${codex ? "Codex" : "Claude"} shows the saved ${label} mode`, () => {
      const host = mount(() => h(ChatModelModeMenu, { codex, models: menuModels,
        selectedModel: { id: "default", label: "Default", supportsAutoMode: true }, settings: { mode }, disabled: false }));
      expect(host.querySelector(".model-mode-trigger")?.getAttribute("aria-label")).toEndWith(` · ${label}`);
    });
  }
}

test("the menu says which model and effort still apply when Codex's default is not known", async () => {
  setSystemTime(new Date(Date.now()));
  mount(() => h(ChatModelModeMenu, { codex: true, models: menuModels, settings: {}, disabled: false,
    stillRuns: { model: "Astra", effort: "high" } }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.textContent).toContain("Default (still Astra)");
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  expect(document.querySelector("[data-still-runs]")?.textContent?.trim())
    .toBe("Codex still runs Astra: its default model is not known yet. Effort is still High: the model's default is not known yet.");
  setSystemTime();
});

test("the meter does not promise a new model while the old one still applies", async () => {
  const { host, update } = protocolRoom([], "ready", "codex-chat");
  const context = { used: 57_856, limit: 258_400, window: 258_400, model: "astra" };
  await update({ context, settings: { model: "default" }, stillRuns: { model: "Astra" } });
  expect(host.querySelector(".conversation-usage summary")?.textContent?.trim()).toBe("Context 58k / 258k");
});

test("a Codex chat in Full access shows it is outside isolation on the menu's trigger", () => {
  mount(() => h(ChatModelModeMenu, { codex: true, models: menuModels, settings: { mode: "bypass" }, disabled: false }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.textContent).toContain("Full access");
  expect(trigger.getAttribute("aria-label")).toContain("Full access");
});

test("the Full access menu names Claude's managed Auto review", async () => {
  setSystemTime(new Date(Date.now()));
  const host = mount(() => h(ChatModelModeMenu, {
    models: menuModels, settings: { mode: "bypass" }, accessReview: "policy", disabled: false,
  }));
  const trigger = host.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain(
    "Runs as you: your logins, tools and network. Claude reviews risky steps itself, because your organization turned off running without checks. A mistake can delete files or reach your accounts.");
  setSystemTime();
});

test("a Claude chat's mode menu shows Full access and offers sandboxed modes", async () => {
  setSystemTime(new Date(Date.now()));
  mount(() => h(ChatModelModeMenu, { models: menuModels, settings: { mode: "bypass" }, disabled: false }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.textContent).toContain("Full access");
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const modes = [...document.querySelectorAll<HTMLElement>('[role="group"][aria-label="Mode"] [role="menuitemradio"]')]
    .map((item) => item.textContent?.trim() ?? "");
  expect(modes.length).toBeGreaterThan(0);
  expect(modes).toContain("Full accessRuns as you: your logins, tools and network. Does not ask first. A mistake can delete files or reach your accounts.");
  expect(modes.some((mode) => mode.startsWith("Ask permissions"))).toBe(true);
  setSystemTime();
});

test("pressing 2 in the open + menu starts the second agent's chat", async () => {
  const { host, runtime } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.command = async () => openedChat;
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat" }, { id: "codex-chat", label: "Codex" }];
  });
  const command = spyOn(runtime, "command");
  await newMenuItems(host);
  key(document.activeElement ?? document.body, "2");
  await settleChatDialog();
  expect(command.mock.calls).toEqual([[{ op: "session.open", args: { projectRoot: project.value.root, profile: "codex-chat", mode: "bypass", title: "Codex chat" } }]]);
  expect(document.querySelector(".new-chat-menu")).toBeNull();
});

test("with no project, + then Codex opens New chat with Codex picked, and it starts a Codex chat", async () => {
  const { host, runtime } = chats("#/", "live", [project, worktree, session], (runtime) => {
    runtime.command = async () => openedChat;
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat" }, { id: "codex-chat", label: "Codex" }];
  });
  const command = spyOn(runtime, "command");
  (await newMenuItems(host))[1]!.click();
  await settleChatDialog();
  const dialog = newChatDialog(host);
  const agents = [...dialog.querySelectorAll<HTMLInputElement>("input[name=new-chat-agent]")];
  expect(agents.map((input) => [input.parentElement!.textContent!.trim(), input.checked])).toEqual([["Claude Code", false], ["Codex", true]]);
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, "/tmp/studio");
  await nextTick();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls.at(-1)).toEqual([{ op: "session.open", args: { projectRoot: "/tmp/studio", profile: "codex-chat", mode: "bypass", title: "Codex chat" } }]);
});

test("the New chat dialog lets you change the agent: Claude Code starts a Claude chat", async () => {
  const { host, runtime } = chats("#/", "live", [project, worktree, session], (runtime) => {
    runtime.command = async () => openedChat;
    runtime.state.chatProfiles = [{ id: "conversation", label: "Claude chat" }, { id: "codex-chat", label: "Codex" }];
  });
  const command = spyOn(runtime, "command");
  (await newMenuItems(host))[1]!.click();
  await settleChatDialog();
  const dialog = newChatDialog(host);
  const claude = dialog.querySelector<HTMLInputElement>("input[name=new-chat-agent][value=conversation]")!;
  claude.checked = true;
  claude.dispatchEvent(new window.Event("change", { bubbles: true }));
  fill(dialog.querySelector<HTMLInputElement>("#new-chat-folder")!, "/tmp/studio");
  await nextTick();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls.at(-1)).toEqual([{ op: "session.open", args: { projectRoot: "/tmp/studio", profile: "conversation", mode: "bypass", title: "Claude chat" } }]);
});

test("each row has a ⋯ button that opens the chat's menu, the same one as a right click", async () => {
  const agent = chatAgent("ready");
  const { host } = chats("#/", "live", [project, worktree, session,
    { entity: "agent", value: { ...agent.value, mode: "protocol", profile: "conversation" } }]);
  await settleChatDialog();
  const card = sideRow(host, "Workbench").closest<HTMLElement>("li")!;
  const trigger = card.querySelector<HTMLElement>(".chat-action-trigger")!;
  expect(trigger.getAttribute("aria-label")).toBe("Actions for Workbench");
  const items = await rowMenu(card);
  expect(items.length).toBeGreaterThan(0);
  card.querySelector(".chat-row")!.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  for (let i = 0; i < 5; i++) await nextTick();
  const rightClick = [...document.querySelectorAll<HTMLElement>(".chat-action-menu .item span")].map((item) => item.textContent);
  expect(rightClick).toEqual(items);
});

test("a Codex question card says Codex asks", async () => {
  const { default: QuestionDeck } = await import("../src/chats/QuestionDeck.vue");
  const request = { id: crypto.randomUUID(), revision: 0, turnId: crypto.randomUUID(), askedAt: stamp, state: "pending" as const,
    truncated: false, questions: [{ id: "q1", text: "Colour?", header: "Codex", multiSelect: false, allowOther: true,
      options: [{ id: "o1", label: "Red" }, { id: "o2", label: "Blue" }] }] };
  const codex = mount(() => h(QuestionDeck, { request, disabled: false, sending: false, agent: "Codex" }));
  expect(codex.textContent).toContain("Codex asks");
  const claude = mount(() => h(QuestionDeck, { request, disabled: false, sending: false }));
  expect(claude.textContent).toContain("Claude asks");
});

test("a Codex chat card has the whole chat menu, and the lead one can stop; an old terminal lane offers Close alone", () => {
  const agent = chatAgent("ready");
  const codexAgent = { ...agent, value: { ...agent.value, mode: "protocol" as const, profile: "codex-chat" } };
  const { projects, chats } = projectChats([project, session, codexAgent]);
  const available = { available: true };
  expect(buildChatActionMenu(projects.get(id)!, chats.get(id)!, available).map(({ id: action }) => action))
    .toEqual(["make-lead", "open-terminal", "close"]);
  const led = projectChats([{ ...project, value: { ...project.value, lead: { sessionId: id, name: "Workbench" } } }, session, codexAgent]);
  expect(buildChatActionMenu(led.projects.get(id)!, led.chats.get(id)!, available).map(({ id: action }) => action))
    .toEqual(["clear-lead", "open-terminal", "close"]);
  const terminalLane = { ...chats.get(id)!, lane: { id, sessionId: id, projectId: id, worktreeId: id, title: "Lane", role: "build",
    provider: "terminal" as const, state: "working" as const, startedAt: stamp } };
  expect(buildChatActionMenu(projects.get(id)!, terminalLane, available).map(({ id: action }) => action)).toEqual(["close"]);
});

test("a chat whose load can be tried again keeps Send, which tries it", async () => {
  const { host, runtime, update } = protocolRoom();
  const sendChat = mock(() => ({ id, receipt: Promise.withResolvers<ReturnType<typeof chatReceipt>>().promise }));
  runtime.sendChat = sendChat;
  await update({ state: "error", canRetry: true });
  fill(composer(host), "Try again");
  await nextTick();
  (named(host, "Send") as HTMLButtonElement).click();
  await nextTick();
  expect(sendChat).toHaveBeenCalledTimes(1);
});

// Lanehouse's own default (Opus at medium) and the meter while a model change waits.
test("the meter says when a model change waits for the next message", () => {
  const reading = { used: 57_856, limit: 800_000, window: 1_000_000, compactAt: 767_000, model: "opus" };
  expect(contextMeter(reading, "opus")).toBe("Context 58k / 1M");
  expect(contextMeter(reading, "sonnet")).toBe("Context 58k / 1M · new model applies from your next message");
  // A reading saved before the meter knew its model says nothing either way.
  expect(contextMeter({ used: 9_500, limit: 160_000, window: 200_000 }, "sonnet")).toBe("Context 9.5k / 200k");
});

test("with no model list yet, the default pair's own level shows and is sent; any other level waits for the list", async () => {
  const { shownEffort } = await import("../src/chats/effort.ts");
  expect(shownEffort({ model: "opus", effort: "medium" })).toBe("medium");
  expect(shownEffort({ model: "opus", effort: "medium" }, undefined, [])).toBe("medium");
  expect(shownEffort({ model: "opus", effort: "high" })).toBe("default");
  expect(shownEffort({ model: "sonnet", effort: "medium" })).toBe("default");
  // Once a list is known it decides, as before.
  expect(shownEffort({ model: "opus", effort: "medium" }, undefined, [{ id: "opus", label: "Opus 5.5", effortLevels: ["high"] }])).toBe("default");
});

test("Claude Code's own model choice says what it is, in the menu and in a lane's line", async () => {
  const { agentSettings } = await import("../src/chats/effort.ts");
  const protocol = [{ mode: "protocol", profile: "conversation" }] as unknown as Parameters<typeof agentSettings>[0]["agents"];
  expect(agentSettings({ agents: protocol, chatSettings: undefined } as never, [])).toBe("Claude Code's model");
  // A Codex chat's unset model is Codex's own default, never Claude Code's.
  const codex = [{ mode: "protocol", profile: "codex-chat" }] as unknown as typeof protocol;
  expect(agentSettings({ agents: codex, chatSettings: undefined } as never, [])).toBe("Codex default");
  expect(agentSettings({ agents: codex, chatSettings: { mode: "auto", effort: "high" } } as never, [])).toBe("Codex default · High");
  // Lanehouse's default before any list names it: "Opus", with its level.
  expect(agentSettings({ agents: protocol, chatSettings: { model: "opus", effort: "medium" } } as never, [])).toBe("Opus · Medium");
  setSystemTime(new Date(Date.now()));
  mount(() => h(ChatModelModeMenu, { models: [{ id: "default", label: "Default (recommended)" }, { id: "opus", label: "Opus 5.5 1M" }],
    settings: {}, disabled: false }));
  const trigger = document.querySelector<HTMLButtonElement>(".model-mode-trigger")!;
  expect(trigger.getAttribute("aria-label")).toBe("Model and mode: Claude Code's setting · Ask permissions");
  trigger.focus();
  pressKey(trigger, "Enter");
  await settle();
  const names = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitemradio"] .model-name')].map((item) => item.textContent?.trim());
  expect(names).toEqual(["Claude Code's setting", "Opus 5.5 1M"]);
});

// The work panel with a chat's changes.
const madeWorktree: Entity = { entity: "worktree", value: { id, projectId: id, root: "/tmp/w", checkout: "/tmp/w", branch: "lanehouse/w", origin: "lanehouse", state: "ready" } };
const someChanges: Extract<WorktreeChanges, { state: "read" }> = { state: "read", base: { ref: "main", commit: "845dc49" }, files: 5, uncommitted: 2, uncounted: 1, added: 120, deleted: 7, list: [
  { path: "src/<b>new</b>.ts", change: "new", added: 90, deleted: 0, uncommitted: true },
  { path: "odd\\u{202E}name", change: "conflict", added: 1, deleted: 1, uncommitted: true },
  { path: "README.md", change: "changed", added: 29, deleted: 6 },
  { path: "logo.png", change: "renamed", binary: true },
] };
function changesRoom(answer: WorktreeChanges | undefined = someChanges, rows: Entity[] = []) {
  const agent = chatAgent("ready");
  const asked: string[] = [];
  const { host, runtime } = chats("#/chat/" + id, "live", [project, madeWorktree, session, second, ...rows,
    { ...agent, value: { ...agent.value, mode: "protocol", profile: "conversation" } }], (runtime) => {
    runtime.readChanges = async (worktreeId) => { asked.push(worktreeId); return answer; };
    runtime.watchChat = (target, receive) => {
      receive({ ...target, type: "chat.view", state: "ready", watchId: id, generation: id, revision: 1, status: agent.value.status, truncated: false, entries: [] });
      return () => {};
    };
  });
  const panel = () => host.querySelector<HTMLElement>('[aria-label="Changes"].work-panel');
  const text = (selector: string) => [...panel()?.querySelectorAll(selector) ?? []].map((node) => node.textContent?.replace(/\s+/gu, " ").trim());
  return { host, runtime, asked, panel, text, button: () => named(host.querySelector(".room-header")!, "Changes") };
}

test("Changes opens the panel at once; git fills it in, names stay text, and what can be lost comes first", async () => {
  const { host, asked, panel, text, button } = changesRoom();
  expect(!!panel()).toBe(false);
  expect(asked).toEqual([]);
  expect(button().getAttribute("aria-expanded")).toBe("false");
  button().click();
  await nextTick();
  expect(button().getAttribute("aria-expanded")).toBe("true");
  expect(panel()!.textContent).toContain("Reading changes…");
  await settleChatDialog();
  expect(asked).toEqual([id]);
  expect(text("h3")).toEqual(["5 files changed"]);
  expect(text("[data-changes-summary]")).toEqual(["+120 −7 since main (845dc49), 2 files not committed"]);
  expect(text("section")).toEqual(["Not committed" + "src/<b>new</b>.ts" + "new" + "+90" + "odd\\u{202E}name" + "conflict" + "+1 −1",
    "Committed" + "README.md" + "+29 −6" + "logo.png" + "renamed, binary"]);
  expect(!!panel()!.querySelector("li b")).toBe(false);
  expect(text(".quiet").slice(1)).toEqual(["Lines in 1 new file are not counted.", "and 1 more file"]);
  named(host, "Close changes").click();
  await nextTick();
  expect(!!panel()).toBe(false);
});

test.each([
  [{ state: "gone" }, "The chat’s folder is gone"],
  [{ state: "unavailable", detail: "Git took too long." }, "Changes could not be readGit took too long.Try again"],
  [{ ...someChanges, files: 0, uncommitted: 0, uncounted: undefined, list: [] }, "No changessince main (845dc49)"],
  [{ ...someChanges, base: undefined, uncounted: undefined, shared: true, files: 1, list: [someChanges.list[0]!] },
    "1 file changed +120 −7, not committed Lanehouse did not make this folder, so only what is not committed shows here."
    + "Other chats use this folder too, so some changes may not be from this one.Review changesNot committed" + "src/<b>new</b>.ts" + "new" + "+90"],
  [{ ...someChanges, uncommitted: 0, uncounted: undefined, files: 1, list: [someChanges.list[2]!] },
    "1 file changed +120 −7 since main (845dc49), all committed" + "Review changesCommitted" + "README.md" + "+29 −6"],
] as [WorktreeChanges, string][])("the panel says what it knows: %j", async (answer, words) => {
  const { asked, panel, text, button } = changesRoom(answer);
  button().click();
  await settleChatDialog();
  const squeeze = (value?: string | null) => value?.replace(/\s+/gu, "");
  expect(squeeze(panel()!.querySelector(".work-body")!.textContent)).toBe(squeeze(words));
  if (answer.state !== "unavailable") return;
  named(panel()!, "Try again").click();
  await settleChatDialog();
  expect(asked.length).toBeGreaterThan(1);
  expect(text("h3")).toEqual(["Changes could not be read"]);
});

test("a file's row leaves out a count of zero, and one with no counts has its word", async () => {
  const file = (path: string, rest: object) => ({ path, change: "changed", ...rest });
  const { text, button } = changesRoom({ ...someChanges, uncounted: undefined, added: 2, deleted: 0, files: 6, list: [
    file("new", { change: "new", added: 2, deleted: 0 }), file("gone", { change: "deleted", added: 0, deleted: 3 }), file("both", { added: 1, deleted: 1 }),
    file("moved", { change: "renamed", added: 0, deleted: 0 }), file("mode", { added: 0, deleted: 0 }), file("large", { change: "new" })] } as WorktreeChanges);
  button().click();
  await settleChatDialog();
  expect(text("li")).toEqual(["newnew+2", "gonedeleted−3", "both+1 −1", "movedrenamed", "modechanged", "largenew"]);
  expect(text("[data-changes-summary]")[0]).toStartWith("+2 −0 since main");
});

test("kept review comments leave a way back when there are no changes", async () => {
  window.sessionStorage.setItem("lanehouse.review.draft." + id + "." + id, JSON.stringify({ comments: [{}, {}] }));
  const { host, panel } = changesRoom({ ...someChanges, files: 0, uncommitted: 0, uncounted: undefined, list: [] });
  named(host, "Changes, 2 review comments").click();
  await settleChatDialog();
  expect(named(panel()!, "Review changes · 2 comments").textContent).toContain("2 comments");
});

test("two files with the same shown name leave no old row behind", async () => {
  const twin = { path: "…same/end.ts", change: "changed" as const, uncommitted: true as const };
  const answers: WorktreeChanges[] = [
    { ...someChanges, uncounted: undefined, files: 3, list: [{ ...twin, added: 1 }, { ...twin, added: 2 }, { path: "z.ts", change: "new", added: 3, uncommitted: true }] },
    { ...someChanges, uncounted: undefined, files: 2, list: [{ path: "a.ts", change: "new", added: 4, uncommitted: true }, { ...twin, added: 5 }] },
    { ...someChanges, uncounted: undefined, files: 1, list: [{ path: "other.ts", change: "new", added: 6, uncommitted: true }] },
  ];
  const { runtime, text, button } = changesRoom();
  runtime.readChanges = async () => answers.shift();
  button().click();
  await settleChatDialog();
  expect(text("li")).toEqual(["…same/end.ts+1", "…same/end.ts+2", "z.tsnew+3"]);
  for (const rows of [["a.tsnew+4", "…same/end.ts+5"], ["other.tsnew+6"]]) {
    window.dispatchEvent(new window.Event("focus"));
    await settleChatDialog();
    expect(text("li")).toEqual(rows);
  }
});

test("the panel says when the folder is not on its own branch, and which files it could not check", async () => {
  const none = { ...someChanges, files: 0, uncommitted: 0, uncounted: undefined, added: 0, deleted: 0, list: [] };
  const words = async (answer: WorktreeChanges) => {
    const { panel, button } = changesRoom(answer);
    button().click();
    await settleChatDialog();
    return panel()!.querySelector(".work-body")!.textContent!.replace(/\s+/gu, " ");
  };
  expect(await words({ ...none, elsewhere: { branch: "side" } })).toContain("The folder is on branch side. Commits on the chat’s own branch do not show here.");
  const detached = await words({ ...none, elsewhere: {} });
  expect(detached).toContain("The folder is on no branch. Commits on the chat’s own branch do not show here.");
  expect(detached).toContain("Nothing changed where the folder is now");
  const unchecked = await words({ ...someChanges, uncounted: undefined, files: 1, uncommitted: 0, unchecked: 1,
    list: [{ path: "big.bin", change: "unchecked" }, { path: "a.bin", change: "changed", added: 1, deleted: 1, unchecked: true }] });
  expect(unchecked).toContain("1 file changed");
  expect(unchecked).not.toContain("all committed");
  expect(unchecked).toContain("Not checked (filter)");
  expect(unchecked).not.toContain("more file");
  expect(await words({ ...none, unchecked: 1, list: [{ path: "big.bin", change: "unchecked" }] })).toContain("1 file not checked");
});

test("the panel reads again when it or the window gets the focus, not while the focus moves inside it", async () => {
  const { host, asked, panel, button } = changesRoom();
  button().click();
  await settleChatDialog();
  const close = named(host, "Close changes");
  close.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true, relatedTarget: button() }));
  await settleChatDialog();
  expect(asked).toHaveLength(2);
  close.dispatchEvent(new window.FocusEvent("focusin", { bubbles: true, relatedTarget: panel()!.querySelector("h2") }));
  await settleChatDialog();
  expect(asked).toHaveLength(2);
  window.dispatchEvent(new window.Event("focus"));
  await settleChatDialog();
  expect(asked).toHaveLength(3);
  close.focus();
  close.click();
  await settleChatDialog();
  expect(document.activeElement === button()).toBe(true);
  window.dispatchEvent(new window.Event("focus"));
  await settleChatDialog();
  expect(asked.length).toBeLessThanOrEqual(4);
  const settled = asked.length;
  window.dispatchEvent(new window.Event("focus"));
  await settleChatDialog();
  expect(asked).toHaveLength(settled);
});

test("] shows and hides the panel, but never while typing, in a menu or a dialog, or with a modifier held", async () => {
  const { host, panel } = changesRoom();
  const box = host.querySelector<HTMLElement>(".conversation-composer textarea")!;
  expect(!!box).toBe(true);
  const press = async (target: Element, options: KeyboardEventInit = {}) => {
    const event = key(target, "]", options);
    await nextTick();
    return event.defaultPrevented;
  };
  // Somewhere in the page of each kind that keeps its own keys.
  const places = document.createElement("div");
  places.innerHTML = `<input><textarea></textarea><select></select><div contenteditable="true"></div><div role="textbox"></div>
    <div class="terminal-view"><button></button></div><div role="menu"><div role="menuitem" tabindex="-1"></div></div>
    <div role="listbox"><div role="option"></div></div><div role="dialog"><button></button></div><div role="alertdialog"><button></button></div><dialog><button></button></dialog>`;
  document.body.append(places);
  try {
    const targets = [box, ...places.querySelectorAll("input, textarea, select, [contenteditable], [role=textbox], button, [role=menuitem], [role=option]")];
    expect(targets).toHaveLength(12);
    for (const target of targets) {
      await press(target);
      expect(!!panel(), target.outerHTML).toBe(false);
    }
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey", "repeat", "isComposing"]) {
      await press(document.body, { [modifier]: true });
      expect(!!panel(), modifier).toBe(false);
    }
  } finally {
    places.remove();
  }
  await press(document.body);
  expect(!!panel()).toBe(true);
  await press(box);
  expect(!!panel()).toBe(true);
  await press(document.body);
  expect(!!panel()).toBe(false);
});

test("] does nothing while a real dialog or menu of the page is open", async () => {
  const { host, panel } = changesRoom();
  named(host, "Command palette").click();
  await nextTick();
  key(document.body, "]");
  await nextTick();
  expect(!!panel()).toBe(false);
  key(document.activeElement!, "Escape");
  await nextTick();
  // The menu of a chat's row, then the dialog its Close… opens.
  await askClose(host);
  expect(!!closeConfirm()).toBe(true);
  key(document.body, "]");
  await nextTick();
  expect(!!panel()).toBe(false);
});

test("a chat in the project's own folder has no Changes, and ] does nothing there", async () => {
  const agent = chatAgent("ready");
  const { host } = chats("#/chat/" + id, "live", [project, worktree, session, { ...agent, value: { ...agent.value, mode: "protocol" } }]);
  expect(!!host.querySelector('.room-header [aria-label="Changes"]')).toBe(false);
  key(document.body, "]");
  await nextTick();
  expect(!!host.querySelector(".work-panel")).toBe(false);
});

test("on a wide screen Sessions is only for a chat with more than one agent, and shares its column with Changes", async () => {
  const single = changesRoom();
  expect(!!single.host.querySelector('.room-header [aria-label="Sessions"]')).toBe(false);
  const { host, panel, button } = changesRoom(someChanges, [chatAgent("ready")]);
  named(host, "Sessions").click();
  await nextTick();
  expect(!!host.querySelector(".chats-tower")).toBe(true);
  button().click();
  await nextTick();
  expect(!!host.querySelector(".chats-tower")).toBe(false);
  expect(!!panel()).toBe(true);
  named(host, "Sessions").click();
  await nextTick();
  expect(!!panel()).toBe(false);
  expect(!!host.querySelector(".chats-tower")).toBe(true);
});

test("a replayed lead answer is shown as plain question text", async () => {
  const { host, update } = protocolRoom();
  const text = "Answered by the lead, not by the user. This is not the user's approval. <Pear>";
  await update({ entries: [{ id: "saved-ask", role: "tool", text: "", streaming: false,
    tool: { name: "AskUserQuestion", status: "succeeded", output: text },
    question: { state: "answered", items: [{ text: "Which fruit?" }] },
  }] });
  const row = host.querySelector(".question-record")!;
  expect(row.textContent).toContain(text);
  expect(row.querySelector("pear")).toBeNull();
});

test("Continue leaves the draft and the separate paused queue intact", async () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  runtime.command = mock(async () => chatReceipt(id, { status: "applied" }));
  const draft = reactive<Draft>({ text: "My unsent draft" });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status,
    entries: [], truncated: false, restart: { cut: id },
    queue: { paused: true, items: [{ id, preview: "Queued text" }] },
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft, live: true, readOnly: false }));
  const buttons = () => [...host.querySelectorAll("button")];
  expect(buttons().some(({ textContent }) => textContent?.trim() === "Resume queue")).toBe(true);
  buttons().find(({ textContent }) => textContent?.trim() === "Continue")!.click();
  await nextTick();
  expect(runtime.command).toHaveBeenCalledTimes(1);
  expect(runtime.command).toHaveBeenCalledWith({ op: "chat.restart",
    args: { agentId: id, sessionId: id, generation: id, id, action: "continue" } }, expect.any(String));
  expect(composer(host).value).toBe("My unsent draft");
  expect(host.textContent).toContain("Queued text");
});

test.each(["conversation", "codex-chat"])("a stopped %s turn without a restart mark offers no Continue", async (profile) => {
  const { host, update } = protocolRoom([], "ready", profile);
  await update({ turn: { id, outcome: "cancelled" } });
  expect(host.querySelector(".restart-notice")).toBeNull();
  expect([...host.querySelectorAll("button")].some(({ textContent }) => textContent?.trim() === "Continue")).toBe(false);
});

test("an armed fresh context hides Continue while keeping the cut notice", () => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id, freshIntentId: id,
    revision: 1, state: "ready", status: chatAgent("ready").value.status,
    entries: [], truncated: false, restart: { cut: id },
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft: reactive<Draft>({ text: "" }), live: true, readOnly: false }));
  expect(host.textContent).toContain("Cut off by a restart");
  expect(host.querySelector(".restart-notice p")?.textContent).toBe("Your next message goes on from here.");
  expect([...host.querySelectorAll("button")].some(({ textContent }) => textContent?.trim() === "Continue")).toBe(false);
});

test.each(["ready", "loading", "running", "offline", "read-only"] as const)("Continue availability when the chat is %s", (state) => {
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47260", fetch,
    openSocket: () => { throw new Error("Unexpected socket"); } });
  const view: ChatView = {
    type: "chat.view", agentId: id, sessionId: id, watchId: id, generation: id,
    revision: 1, state: state === "loading" ? "loading" : "ready", status: chatAgent("ready").value.status,
    entries: [], truncated: false, restart: { cut: id }, ...(state === "running" && running),
  };
  const host = mount(() => h(ConversationPanel, { view, runtime, draft: { text: "" }, live: state !== "offline", readOnly: state === "read-only" }));
  expect((named(host, "Continue") as HTMLButtonElement).disabled).toBe(state !== "ready");
});

test.each([
  [{ status: "rejected", code: "CAPACITY" }, "All chat slots are in use. Try again when one is free."],
  [{ status: "outcome_unknown" }, "Could not confirm that this was sent. Check the chat before you continue again."],
] as const)("Continue explains %j and clears its error for a new mark", async (receipt, message) => {
  const { host, runtime, update } = protocolRoom([], "ready");
  runtime.command = mock(async () => chatReceipt(id, receipt));
  await update({ restart: { cut: id } });
  named(host, "Continue").click();
  const alert = () => host.querySelector(".restart-notice [role=alert]");
  await until(() => !!alert());
  expect(alert()?.textContent).toBe(message);
  await update({ restart: undefined });
  await update({ restart: { cut: secondId } });
  expect(host.querySelector(".restart-notice")).not.toBeNull();
  expect(alert()).toBeNull();
});

test("a stale Dismiss still explains its refusal on the reports notice", async () => {
  const { host, runtime, update } = protocolRoom([], "ready");
  const receipt = Promise.withResolvers<Awaited<ReturnType<ClientRuntime["command"]>>>();
  runtime.command = mock(() => receipt.promise);
  await update({ restart: { cut: id, reports: secondId } });
  named(host, "Dismiss").click();
  await update({ restart: { reports: secondId } });
  const detail = "The restart notice changed. Check the chat and try again.";
  receipt.resolve({ ...chatReceipt(id, { status: "rejected", code: "STALE_REQUEST" }), detail });
  await until(() => !!host.querySelector(".restart-notice [role=alert]"));
  expect(host.querySelector(".restart-notice [role=alert]")?.textContent).toBe(detail);
});

// The tests share one chat id and one module, so no wait may reach the next test.
afterEach(() => dropLeadStart(id));

// Starting a lead: the forms, and the new chat until the roster says that it leads.
const claudeOnly = [{ id: "conversation", label: "Claude chat" }];
const bothAgents = [...claudeOnly, { id: "codex-chat", label: "Codex" }];
const noClaude = [{ id: "conversation", label: "Claude chat", unavailable: "Claude Code not found" }, { id: "codex-chat", label: "Codex" }];
const work = (dialog: Element, lead: boolean) => dialog.querySelector<HTMLInputElement>(`input[name=new-chat-work][value=${lead}]`)!;
const ledBy = (sessionId: string, name: string): Entity => ({ ...project, value: { ...project.value, lead: { sessionId, name } } });
const actionButton = (dialog: Element) => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;

// Nothing answers set_lead until the test does, and the roster changes only when the test says so.
async function startedLead() {
  const agent = { ...chatAgent("ready").value, mode: "protocol" as const, profile: "conversation" };
  const view: ChatView = { type: "chat.view", agentId: agent.id, sessionId: id, watchId: id, generation: id, revision: 1,
    state: "ready", status: agent.status, entries: [], truncated: false };
  const others: Entity[] = [worktree, second];
  let publish!: Parameters<ClientRuntime["subscribe"]>[0];
  const answers: PromiseWithResolvers<Awaited<ReturnType<ClientRuntime["command"]>>>[] = [];
  const command = mock<ClientRuntime["command"]>(async (input) => {
    if (input.op === "session.open") return openedChat;
    const answer = Promise.withResolvers<Awaited<ReturnType<ClientRuntime["command"]>>>();
    answers.push(answer);
    return answer.promise;
  });
  const sendChat = mock(() => ({ id, receipt: new Promise<never>(() => {}) }));
  const { host, runtime } = chats("#/project/" + id, "live", [project, ...others], (client) => {
    client.state.chatProfiles = bothAgents;
    client.command = command;
    client.sendChat = sendChat;
    client.subscribe = (listener) => { publish = listener; listener(client.state); return () => {}; };
    client.watchChat = (_target, receive, onWatch) => { onWatch?.(id); receive(view); return () => {}; };
  });
  const roster = async (lead?: Entity, connection: ClientRuntime["state"]["connection"] = "live", chat = true) => {
    runtime.state = { ...runtime.state, connection, rows: [lead ?? project, ...others, ...(chat ? [session, { entity: "agent", value: agent } as Entity] : [])] };
    publish(runtime.state);
    for (let i = 0; i < 5; i++) await nextTick();
  };
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await nextTick();
  const dialog = newChatDialog(host);
  expect(dialog.querySelector("h2")?.textContent).toBe("Start a lead in garden");
  submitNewChat(dialog);
  await settleChatDialog();
  const leadCalls = () => command.mock.calls.filter(([input]) => input.op === "project.set_lead").map(([input]) => input.args);
  const answer = async (receipt: Parameters<typeof chatReceipt>[1] | Error) => {
    const pending = answers.at(-1)!;
    if (receipt instanceof Error) pending.reject(receipt); else pending.resolve(chatReceipt(id, receipt));
    await settleChatDialog();
  };
  return { host, command, sendChat, roster, leadCalls, answer, state: () => host.querySelector(".lead-state") };
}

test("Start a lead on a project's page opens a Claude chat named Lead and sets it once the roster shows it", async () => {
  const { command, roster, leadCalls, state, host } = await startedLead();
  expect(command.mock.calls[0]![0]).toEqual({ op: "session.open", args: { projectRoot: project.value.root, profile: "conversation", mode: "bypass", title: "Lead" } });
  expect(leadCalls()).toEqual([]);
  await roster();
  await roster();
  expect(leadCalls()).toEqual([{ projectId: id, sessionId: id, expectedSessionId: null }]);
  expect(state()?.querySelector("[role=status]")?.textContent).toBe("Making this chat the lead…");
  expect(host.querySelector(".lead-start")).toBeNull();
  await roster(ledBy(id, "Workbench"));
  expect(state()).toBeNull();
  expect(host.querySelector(".lead-start h3")?.textContent).toBe("This chat leads garden");
  expect([...host.querySelectorAll(".composer-suggestions button")].map((button) => button.textContent))
    .toEqual(["Suggest three lanes for this project", "Plan a goal and start the lanes"]);
});

test("the first message waits until the chat leads, and the typed text stays", async () => {
  const { host, sendChat, roster } = await startedLead();
  await roster();
  const input = composer(host);
  expect(host.querySelector(".composer-suggestions")).toBeNull();
  fill(input, "Plan the garden");
  await nextTick();
  expect((named(host, "Send") as HTMLButtonElement).disabled).toBe(true);
  key(input, "Enter");
  await nextTick();
  expect(sendChat).not.toHaveBeenCalled();
  expect(input.value).toBe("Plan the garden");
  expect(host.querySelector(".composer-actions")?.textContent).toContain("This chat is still starting. Your draft was kept.");
  await roster(ledBy(id, "Workbench"));
  expect(input.value).toBe("Plan the garden");
  expect(host.querySelector(".composer-actions")?.textContent).not.toContain("still starting");
  key(input, "Enter");
  await nextTick();
  expect(sendChat).toHaveBeenCalledTimes(1);
});

test.each([["a refusal", { status: "rejected", code: "CAPACITY" }], ["a dropped connection", new Error("lost")]] as const)(
  "after %s the chat says it does not lead; Try again sets it once more", async (_name, outcome) => {
  const { host, roster, leadCalls, answer, state } = await startedLead();
  await roster();
  const input = composer(host);
  input.focus();
  await answer(outcome);
  expect(state()?.querySelector("[role=status]")?.textContent).toBe("This chat does not lead. Lanehouse could not set it.");
  expect(document.activeElement).toBe(input);
  expect(host.querySelector(".lead-start")).toBeNull();
  // Without a connection the page does not know who leads, so it does not say it.
  await roster(undefined, "reconnecting");
  expect(state()).toBeNull();
  await roster();
  expect(leadCalls()).toHaveLength(1);
  const retry = named(host, "Try again");
  retry.focus();
  retry.click();
  await nextTick();
  expect(leadCalls()).toHaveLength(2);
  expect(state()?.textContent).toContain("Making this chat the lead…");
  // The pressed button is gone; the message box has the focus, not the page.
  expect(document.activeElement).toBe(input);
  await roster(ledBy(id, "Workbench"));
  expect(state()).toBeNull();
});

test("a refusal that says why shows its reason in the new chat", async () => {
  const { roster, answer, state } = await startedLead();
  await roster();
  await answer({ status: "rejected", code: "UNSUPPORTED_OPERATION", detail: "Update Codex, then try again." });
  expect(state()?.querySelector("[role=status]")?.textContent).toBe("This chat does not lead. Update Codex, then try again.");
});

test("a Claude lane's card in a Codex lead's chat lists Claude's models", async () => {
  const model = (name: string) => ({ id: name, label: name, supportsAutoMode: true });
  const { host, runtime, update } = protocolRoom([ledBy(id, "Workbench")], "ready", "codex-chat");
  runtime.state.chatProfiles = [{ ...claudeOnly[0]!, models: [model("claude-small")] }, { ...bothAgents[1]!, models: [model("gpt-a")] }];
  await update({ availableModels: [model("gpt-a")], laneDrafts: [{ id, role: "build", agent: "claude", task: "Water it", worktree: "new" }] });
  await nextTick();
  const names = [...host.querySelectorAll(".lane-card option")].map((option) => option.textContent?.trim());
  expect(names).toContain("claude-small");
  expect(names).not.toContain("gpt-a");
});

test("Continue as a single chat keeps the text and can send at once", async () => {
  const { host, sendChat, roster, leadCalls, answer, state } = await startedLead();
  await roster();
  await answer({ status: "rejected", code: "CAPACITY" });
  const input = composer(host);
  fill(input, "Just you");
  await nextTick();
  key(input, "Enter");
  await nextTick();
  expect(sendChat).not.toHaveBeenCalled();
  named(host, "Continue as a single chat").click();
  await nextTick();
  expect(state()).toBeNull();
  expect(input.value).toBe("Just you");
  key(input, "Enter");
  await nextTick();
  expect(sendChat).toHaveBeenCalledTimes(1);
  await roster();
  expect(leadCalls()).toHaveLength(1);
});

test("when another chat leads by then, the new chat stays a single chat and says who leads", async () => {
  const { host, sendChat, roster, leadCalls, state } = await startedLead();
  await roster(ledBy(secondId, "Seed catalog"));
  expect(leadCalls()).toEqual([]);
  expect(state()?.textContent?.trim()).toBe("Another chat leads this project: Seed catalog. This one is a single chat.");
  expect(host.querySelector(".lead-start")).toBeNull();
  const input = composer(host);
  fill(input, "Hello");
  await nextTick();
  key(input, "Enter");
  await nextTick();
  expect(sendChat).toHaveBeenCalledTimes(1);
});

test("New project starts with a lead, and Single chat is one click away", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state = { ...runtime.state, projectHome: "/tmp/Projects", chatProfiles: bothAgents };
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  expect(work(dialog, true).checked).toBe(true);
  expect(actionButton(dialog).textContent?.trim()).toBe("Start project with a lead");
  work(dialog, false).click();
  await nextTick();
  expect(actionButton(dialog).textContent?.trim()).toBe("Start project");
  work(dialog, true).click();
  await nextTick();
  dialog.querySelector<HTMLInputElement>('input[value="codex-chat"]')!.click();
  await nextTick();
  expect(work(dialog, true).checked).toBe(true);
  expect(actionButton(dialog).textContent?.trim()).toBe("Start project with a lead");
});

test("with only Codex, New project starts with a Codex lead", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state = { ...runtime.state, projectHome: "/tmp/Projects", chatProfiles: noClaude };
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  expect(dialog.querySelector<HTMLInputElement>('input[value="codex-chat"]')!.checked).toBe(true);
  expect(work(dialog, true).checked).toBe(true);
  expect(actionButton(dialog).textContent?.trim()).toBe("Start project with a lead");
});

test("with no agent New project chooses Single chat by itself", async () => {
  const { host } = chats("#/", "live", [], (runtime) => {
    runtime.state = { ...runtime.state, projectHome: "/tmp/Projects", chatProfiles: noClaude.map((each) => ({ ...each, unavailable: "Not found" })) };
  });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  expect(work(dialog, false).checked).toBe(true);
  expect(work(dialog, true).disabled).toBe(true);
  expect(actionButton(dialog).textContent?.trim()).toBe("Start project");
});

test("New chat starts a single chat, and a project with a lead offers no second one", async () => {
  const setup = (runtime: ClientRuntime) => { runtime.state = { ...runtime.state, chatProfiles: bothAgents }; };
  const plain = await openNewChat(chats("#/project/" + id, "live", [project, worktree, session], setup).host);
  expect(work(plain, false).checked).toBe(true);
  expect(actionButton(plain).textContent?.trim()).toBe("Start chat");
  unmount!();
  const { host } = chats("#/project/" + id, "live", [ledBy(id, "Workbench"), worktree, session], setup);
  expect(host.querySelector(".lead-offer")).toBeNull();
  expect((await newMenuItems(host)).some((item) => item.textContent?.includes("Start a lead"))).toBe(false);
  key(document.activeElement!, "Escape");
  await settleChatDialog();
  const led = await openNewChat(host);
  expect(work(led, true)).toBeNull();
  expect(led.textContent).toContain("Workbench leads this project. To add a lane, ask it or choose New lane.");
  expect(actionButton(led).textContent?.trim()).toBe("Start chat");
});

test("without Claude, Start a lead opens a Codex chat named Lead, and says which mode its lane commands need", async () => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: noClaude };
    runtime.command = command;
  });
  (await newMenuItems(host)).find((item) => item.textContent?.includes("Start a lead in garden…"))!.click();
  for (let i = 0; i < 3; i++) await nextTick();
  const dialog = newChatDialog(host);
  expect(dialog.textContent).toContain("Claude Code not found");
  const note = "A Codex lead needs Full access to start lanes.";
  expect(dialog.textContent).not.toContain(note);
  const mode = dialog.querySelector<HTMLSelectElement>("#new-chat-mode")!;
  for (const [value, shown] of [["default", true], ["bypass", false]] as const) {
    mode.value = value;
    mode.dispatchEvent(new window.Event("change", { bubbles: true }));
    await nextTick();
    expect(dialog.textContent!.includes(note)).toBe(shown);
  }
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command.mock.calls[0]![0]).toMatchObject({ op: "session.open", args: { profile: "codex-chat", title: "Lead" } });
});

test.each([
  ["the parent folder is gone", { state: "unavailable", reason: "parent" }, undefined, "Choose an existing parent folder."],
  ["the folder is gone", { state: "missing", root: "/tmp/garden" }, undefined, "This folder doesn’t exist. Create it and start a chat here?"],
  ["the server refuses the folder", { state: "not_repo" }, "FORBIDDEN", "This folder is outside the permitted workspace. Choose a different location."],
] as const)("Start a lead says it when %s", async (_name, probe, code, text) => {
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: claudeOnly };
    runtime.probeGit = async () => probe as Awaited<ReturnType<ClientRuntime["probeGit"]>>;
    runtime.command = async () => chatReceipt(id, { status: "rejected", code });
  });
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await nextTick();
  const dialog = newChatDialog(host);
  await probeWait();
  submitNewChat(dialog);
  await settleChatDialog();
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe(text);
  expect(document.activeElement).toBe(dialog.querySelector("#new-chat-name"));
});

test("a chat that waits to be the lead always has a way out", async () => {
  const { host, sendChat, roster, answer, state } = await startedLead();
  await roster();
  const input = composer(host);
  fill(input, "Plan the garden");
  await nextTick();
  // The receipt came, and no roster change follows on this connection.
  await answer({ status: "applied" });
  expect(state()?.textContent).toContain("Making this chat the lead…");
  named(host, "Continue as a single chat").click();
  await nextTick();
  key(input, "Enter");
  await nextTick();
  expect(sendChat).toHaveBeenCalledTimes(1);
});

test("applied, reconnected, no lead in the roster: both buttons show and the draft stays", async () => {
  const { host, roster, leadCalls, answer, state } = await startedLead();
  await roster();
  fill(composer(host), "Plan the garden");
  await answer({ status: "applied" });
  await roster(undefined, "reconnecting");
  await roster();
  expect(state()?.querySelector("[role=status]")?.textContent).toBe("This chat does not lead. Lanehouse could not set it.");
  named(host, "Try again");
  named(host, "Continue as a single chat");
  expect(composer(host).value).toBe("Plan the garden");
  expect(leadCalls()).toHaveLength(1);
});

test.each([["a repository", readyCopy], ["no repository", { state: "not_repo" }]] as const)(
  "Start a lead uses the project's folder in %s and keeps the saved Where", async (_name, probe) => {
  const saved = JSON.stringify({ [project.value.root]: "new_worktree" });
  browser.localStorage.setItem(preferences + "where", saved);
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: claudeOnly };
    runtime.command = command;
    runtime.probeGit = async () => probe;
  });
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await probeWait();
  const dialog = newChatDialog(host);
  expect(actionButton(dialog).disabled).toBe(false);
  submitNewChat(dialog);
  await settleChatDialog();
  const [sent] = command.mock.calls[0]!;
  expect(sent).toMatchObject({ op: "session.open", args: { projectRoot: project.value.root } });
  expect(sent.args).not.toHaveProperty("workspace");
  expect(browser.localStorage.getItem(preferences + "where")).toBe(saved);
});

test.each(["before", "after"] as const)("Start a lead does not start in another project when the folder moved (submit %s the check)", async (when) => {
  const command = mock<ClientRuntime["command"]>(async () => openedChat);
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: claudeOnly };
    runtime.command = command;
    runtime.probeGit = async () => ({ ...readyCopy, root: "/tmp/elsewhere" });
  });
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await nextTick();
  const dialog = newChatDialog(host);
  if (when === "after") await probeWait();
  submitNewChat(dialog);
  await settleChatDialog();
  await settleChatDialog();
  expect(command).not.toHaveBeenCalled();
  expect(dialog.querySelector("h2")?.textContent).toBe("Start a lead in garden");
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe("This project’s folder now leads to /tmp/elsewhere. To work there, open that folder with New chat.");
});

test("a Claude and a Codex chat are both offered the lead for later", async () => {
  const { host } = chats("#/", "live", [], (runtime) => { runtime.state = { ...runtime.state, projectHome: "/tmp/Projects", chatProfiles: bothAgents }; });
  await chooseFromNewMenu(host, ["New project"]);
  const dialog = newChatDialog(host);
  expect(dialog.querySelector("#work-chat-note")?.textContent).toBe("One agent works with you directly. You can make it the lead later.");
  dialog.querySelector<HTMLInputElement>('input[value="codex-chat"]')!.click();
  await nextTick();
  expect(dialog.querySelector("#work-chat-note")?.textContent).toBe("One agent works with you directly. You can make it the lead later.");
});

test("offline, a chat that failed to lead does not point to buttons that are not there", async () => {
  const { host, roster, answer } = await startedLead();
  await roster();
  await answer({ status: "rejected", code: "CAPACITY" });
  const input = composer(host);
  fill(input, "Plan the garden");
  await nextTick();
  key(input, "Enter");
  await nextTick();
  const line = () => host.querySelector(".composer-actions")?.textContent;
  expect(line()).toContain("First choose one of the two buttons above.");
  await roster(undefined, "reconnecting");
  expect(line()).toContain("Waiting for the server…");
  expect(line()).not.toContain("buttons");
  expect(input.value).toBe("Plan the garden");
});

test("Start a lead does not offer to create a folder that belongs somewhere else", async () => {
  let moved = false;
  const command = mock<ClientRuntime["command"]>(async () => { moved = true; return chatReceipt(id, { status: "rejected", code: "NOT_FOUND" }); });
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: claudeOnly };
    runtime.command = command;
    runtime.probeGit = async () => moved ? { state: "missing", root: "/tmp/elsewhere" } : { ...readyCopy, root: project.value.root };
  });
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await probeWait();
  const dialog = newChatDialog(host);
  submitNewChat(dialog);
  await settleChatDialog();
  await probeWait();
  expect(dialog.querySelector("[role=alert]")?.textContent).toBe("This project’s folder now leads to /tmp/elsewhere. To work there, open that folder with New chat.");
  expect(dialog.textContent).not.toContain("Create folder and start chat");
  expect(dialog.textContent).not.toContain("Folder to create");
  submitNewChat(dialog);
  await settleChatDialog();
  expect(command).toHaveBeenCalledTimes(1);
});

test.each([["another project", "/tmp/elsewhere", false], ["the named project", project.value.root, true]] as const)(
  "a chat from Start a lead that was opened in %s", async (_name, projectRoot, waits) => {
  const { host } = chats("#/project/" + id, "live", [project, worktree, session], (runtime) => {
    runtime.state = { ...runtime.state, chatProfiles: claudeOnly };
    runtime.command = async (input) => input.op === "session.open" ? { ...openedChat, result: { sessionId: id, projectRoot } } : new Promise<never>(() => {});
  });
  named(host.querySelector(".lead-offer")!, "Start a lead").click();
  await nextTick();
  submitNewChat(newChatDialog(host));
  await settleChatDialog();
  await settleChatDialog();
  expect(window.location.hash).toBe("#/chat/" + id);
  expect(leadStart(id)).toBe(waits ? "setting" : undefined);
  expect(host.querySelector(".action-error [role=alert]")?.textContent).toBe(waits ? undefined
    : "This chat was opened in /tmp/elsewhere, because the project’s folder leads there now. It is a single chat.");
});
