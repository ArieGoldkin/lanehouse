import { expect, test } from "bun:test";
import {
  PROTOCOL_VERSION, STARTING_PROJECT_HEADER,
  encodeTerminalOutput,
  type ChatCommandCatalog, type ChatPage, type ChatPeekView, type ChatView, type ClientMessage, type Command, type CommandAck, type Cursor, type Entity, type ServerMessage,
} from "@lanehouse/contracts";
import { ClientRuntime, type CommandCatalogState, type Socket } from "../src/runtime.ts";
import { TerminalFeed, type TerminalViewState } from "../src/terminal-feed.ts";

const launch = crypto.randomUUID();
const stream = crypto.randomUUID();
const snapshotId = crypto.randomUUID();
const session: Extract<Entity, { entity: "session" }> = {
  entity: "session",
  value: {
    id: crypto.randomUUID(), projectId: crypto.randomUUID(), worktreeId: crypto.randomUUID(),
    title: "First session", createdAt: "2026-12-03T12:00:00.000Z", updatedAt: "2026-12-03T12:00:00.000Z",
  },
};
const cursor = (afterSeq: number): Cursor => ({ streamId: stream, afterSeq });
const ack = (seq: number) => ({ type: "state.ack" as const, streamId: stream, seq });

class ScriptedSocket implements Socket {
  binaryType: BinaryType = "arraybuffer";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: ClientMessage[] = [];
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.onclose?.(new CloseEvent("close")); }
  push(...frames: ServerMessage[]) {
    for (const frame of frames) this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
  output(subscriptionId: number, seq: number) {
    const frame = encodeTerminalOutput(subscriptionId, seq, new Uint8Array([65]));
    this.onmessage?.(new MessageEvent("message", { data: frame.buffer }));
  }
}

const pageProofKey = "lanehouse.page-proof";

function harness(startingProject?: string, tabStorage: Map<string, string> | null = new Map()) {
  const sockets: ScriptedSocket[] = [];
  const requests: { url: string; bearer: string; proof?: string }[] = [];
  const uses: (string | null)[] = [];
  const timers = new Map<symbol, { at: number; run: () => void }>();
  const storage = new Map<string, string>();
  let reloads = 0;
  let now = 0;
  let ticketStatus = 200;
  let exchangeStatus = 200;
  let rejectExchange = false;
  let signOutStatus = 204;
  let refreshAfter: string | undefined;
  let redemption: object = { token: "session-token" };
  const runtime = new ClientRuntime({
    origin: "http://127.0.0.1:47260",
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    get sessionStorage() {
      if (!tabStorage) throw new Error("Browser storage is blocked");
      return {
        getItem: (key: string) => tabStorage.get(key) ?? null,
        setItem: (key: string, value: string) => tabStorage.set(key, value),
      };
    },
    fetch: async (url, request) => {
      const headers = new Headers(request.headers);
      const proof = headers.get("x-lanehouse-page-proof");
      requests.push({ url, bearer: headers.get("authorization") ?? "", ...(proof ? { proof } : {}) });
      if (url.endsWith("/lanehouse/session")) {
        uses.push(headers.get("x-lanehouse-session-use"));
        if (rejectExchange) {
          rejectExchange = false;
          throw new TypeError("Network unavailable");
        }
        return headers.has("authorization")
          ? new Response(null, { status: 204, headers: {
            "x-lanehouse-page-proof": "fixture-page-proof",
            ...(startingProject && { [STARTING_PROJECT_HEADER]: encodeURIComponent(startingProject) }),
          } })
          : Response.json(redemption, { status: exchangeStatus,
            headers: refreshAfter === undefined ? {} : { "x-lanehouse-session-refresh-after": refreshAfter },
          });
      }
      if (url.endsWith("/sign-out")) return new Response(null, { status: signOutStatus });
      if (url.endsWith("/api/health")) return Response.json({ version: "0.1.0", uptime: 2 });
      return Response.json({ ticket: "one-use-ticket" }, { status: ticketStatus });
    },
    openSocket() {
      const socket = new ScriptedSocket();
      sockets.push(socket);
      return socket;
    },
    reload: () => { reloads++; },
    random: () => 0.5,
    now: () => now,
    schedule(run, ms) {
      const key = Symbol();
      timers.set(key, { at: now + ms, run });
      return () => { timers.delete(key); };
    },
  });

  function fireTimer() {
    const first = [...timers.entries()].sort(([, a], [, b]) => a.at - b.at)[0];
    if (!first) throw new Error("No pending timer");
    timers.delete(first[0]);
    const elapsed = first[1].at - now;
    now = first[1].at;
    first[1].run();
    return elapsed;
  }

  function open(chatProfiles: Extract<ServerMessage, { type: "welcome" }>["chatProfiles"] = []) {
    const socket = sockets.at(-1)!;
    socket.onopen?.(new Event("open"));
    socket.push({ type: "welcome", version: PROTOCOL_VERSION, serverLaunchId: launch, chatProfiles });
    return socket;
  }

  return {
    runtime, sockets, requests, fireTimer, open, storage, uses,
    reloads: () => reloads,
    clock: (time: number) => { now = time; },
    setRefreshAfter: (value: string) => { refreshAfter = value; },
    setTicketStatus: (status: number) => { ticketStatus = status; },
    setExchangeStatus: (status: number) => { exchangeStatus = status; },
    rejectNextExchange: () => { rejectExchange = true; },
    setSignOutStatus: (status: number) => { signOutStatus = status; },
    setRedemption: (body: object) => { redemption = body; },
  };
}

async function flush() { await new Promise<void>((resolve) => setImmediate(resolve)); }

function snapshot(socket: ScriptedSocket, seq: number, rows: Entity[] = []) {
  socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(seq) });
  if (rows.length) socket.push({ type: "state.snapshot.part", snapshotId, part: 0, rows });
  socket.push({ type: "state.snapshot.end", snapshotId, parts: rows.length ? 1 : 0 },
    { type: "state.ready", cursor: cursor(seq) });
}

async function startLive({ runtime, open }: ReturnType<typeof harness>) {
  await runtime.start(undefined);
  const ready = Promise.withResolvers<void>();
  const unsubscribe = runtime.subscribe(({ connection }) => {
    if (connection === "live") ready.resolve();
  });
  snapshot(open(), 0);
  try {
    await ready.promise;
  } finally {
    unsubscribe();
  }
}

test("Settings reads the running version using the signed-in browser's bearer", async () => {
  const fixture = harness();
  expect(await fixture.runtime.appVersion()).toBeUndefined();
  await startLive(fixture);
  expect(await fixture.runtime.appVersion()).toBe("0.1.0");
  expect(fixture.requests.at(-1)).toEqual({ url: "http://127.0.0.1:47260/api/health", bearer: "Bearer session-token" });
  fixture.runtime.stop();
});

test("opening and real use refresh the cookie, while ping and reconnect only carry launch credentials", async () => {
  const { runtime, uses, storage, clock, setRefreshAfter, open, fireTimer, setTicketStatus } = harness();
  storage.set(pageProofKey, "fixture-page-proof");
  setRefreshAfter("60000");
  await runtime.start(undefined);
  expect(uses).toEqual(["open"]);
  const socket = open();
  snapshot(socket, 0);
  await flush();
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open"]);
  clock(60_000);
  socket.push({ type: "pong" });
  await flush();
  expect(fireTimer()).toBe(25_000);
  expect(socket.sent.some(({ type }) => type === "ping")).toBe(true);
  await flush();
  expect(uses).toEqual(["open"]);
  await runtime.noteActivity(false, true);
  await runtime.noteActivity(true, false);
  expect(uses).toEqual(["open"]);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity"]);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity"]);
  socket.close();
  setTicketStatus(401);
  fireTimer();
  await flush();
  expect(uses).toEqual(["open", "activity", null]);
  runtime.stop();
});

test("a backward page clock restarts the activity refresh delay", async () => {
  const app = harness();
  const { runtime, uses, clock, setRefreshAfter } = app;
  clock(60_000);
  setRefreshAfter("30000");
  await startLive(app);
  clock(20_000);
  await runtime.noteActivity(true, true);
  clock(49_999);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open"]);
  clock(50_000);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity"]);
  runtime.stop();
});

test("renewal is single-flight and retries after a temporary exchange failure", async () => {
  const { runtime, uses, clock, setRefreshAfter, open, setExchangeStatus } = harness();
  setRefreshAfter("60000");
  await runtime.start("pair-code");
  expect(uses).toEqual([null, null]);
  const socket = open();
  snapshot(socket, 0);
  await flush();
  clock(60_000);
  setExchangeStatus(500);
  await Promise.all([runtime.noteActivity(true, true), runtime.noteActivity(true, true)]);
  expect(uses).toEqual([null, null, "activity"]);
  expect(runtime.state.connection).toBe("live");
  clock(89_999);
  await runtime.noteActivity(true, true);
  expect(uses).toHaveLength(3);
  clock(90_000);
  setExchangeStatus(200);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual([null, null, "activity", "activity"]);
  runtime.stop();
});

test("a 401 on activity refresh signs out the live browser", async () => {
  const app = harness();
  const { runtime, uses, clock, setRefreshAfter, setExchangeStatus } = app;
  setRefreshAfter("60000");
  await startLive(app);
  clock(60_000);
  setExchangeStatus(401);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity"]);
  expect(runtime.state.connection).toBe("signed-out");
  clock(120_000);
  await runtime.noteActivity(true, true);
  expect(uses).toHaveLength(2);
  runtime.stop();
});

test("a rejected activity refresh stays live and retries after 30 seconds", async () => {
  const app = harness();
  const { runtime, uses, clock, setRefreshAfter, rejectNextExchange } = app;
  setRefreshAfter("60000");
  await startLive(app);
  clock(60_000);
  rejectNextExchange();
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity"]);
  expect(runtime.state.connection).toBe("live");
  clock(89_999);
  await runtime.noteActivity(true, true);
  expect(uses).toHaveLength(2);
  clock(90_000);
  await runtime.noteActivity(true, true);
  expect(uses).toEqual(["open", "activity", "activity"]);
  expect(runtime.state.connection).toBe("live");
  runtime.stop();
});

async function questionSocket(rejected?: () => void) {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const views: ChatView[] = [];
  runtime.watchChat(target, (view) => views.push(view), undefined, undefined, rejected);
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch");
  expect(socket.sent[0]).toMatchObject({ type: "hello", version: PROTOCOL_VERSION });
  expect(watch).toBeDefined();
  const askedAt = session.value.createdAt;
  const view: ChatView = {
    ...target, watchId: watch!.watchId, type: "chat.view", generation: launch, revision: 1,
    state: "ready", status: { value: "waiting_question", source: "protocol", observedAt: askedAt },
    entries: [{ id: "tool:ask", role: "tool", text: "", streaming: false,
      question: { state: "pending", items: [{ text: "Which fruit?" }] } }],
    truncated: false,
    requests: [{ id: stream, revision: 7, turnId: launch, state: "pending", askedAt, truncated: false,
      questions: [{ id: "q1", text: "Which fruit?", multiSelect: false, allowOther: true,
        options: [{ id: "o1", label: "Pear", recommended: true, preview: "<plain>" }] }] }],
  };
  return { runtime, socket, views, view, target };
}

test("Peek isolates targets and revisions and waits for readiness after reconnect", async () => {
  const { runtime, open, fireTimer } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const other = { ...target, sessionId: crypto.randomUUID() };
  const previews: (ChatPeekView | undefined)[] = [];
  const receive = (view: ChatPeekView | undefined) => previews.push(view);
  runtime.watchChat(target, () => {});
  runtime.watchPeek(target, receive);
  await runtime.start("pair-code");
  const first = open([{ id: "claude", label: "Claude" }]);
  await flush();
  runtime.watchPeek(target, receive);
  expect(first.sent.some((frame) => frame.type === "chat.peek.watch")).toBe(false);
  snapshot(first, 0);
  await flush();
  const watch = first.sent.find((frame) => frame.type === "chat.peek.watch")!;
  expect(watch).toMatchObject(target);
  const generation = crypto.randomUUID();
  const send = (revision: number, value: Partial<ChatPeekView> = {}) => ({
    ...target, type: "chat.peek.view" as const, watchId: watch.watchId, generation, revision, state: "ready" as const,
    reply: { text: "First reply" }, ...value,
  }) as ChatPeekView;
  first.push(send(2), send(1), send(3, { agentId: crypto.randomUUID() }), send(3, { sessionId: other.sessionId }));
  await flush();
  expect(previews.filter(Boolean)).toEqual([send(2)]);
  const replaced = send(3, { generation: crypto.randomUUID() });
  first.push(replaced, send(4));
  await flush();
  expect(previews.filter(Boolean)).toEqual([send(2), replaced]);
  runtime.watchPeek(other, receive);
  const next = first.sent.findLast((frame) => frame.type === "chat.peek.watch")!;
  first.push(send(4));
  first.push(send(4, { ...other }));
  first.push(send(0, { ...other, watchId: next.watchId, reply: { text: "Second reply" } }));
  await flush();
  expect(previews.filter(Boolean).map((frame) => frame?.state === "ready" && frame.reply?.text))
    .toEqual(["First reply", "First reply", "Second reply"]);
  expect(first.sent.filter((frame) => frame.type === "chat.watch")).toHaveLength(1);
  first.close();
  expect(previews.at(-1)).toBeUndefined();
  fireTimer();
  await flush();
  const reconnected = open([{ id: "claude", label: "Claude" }]);
  await flush();
  expect(reconnected.sent.some((frame) => frame.type === "chat.peek.watch")).toBe(false);
  snapshot(reconnected, 0);
  await flush();
  const resumed = reconnected.sent.find((frame) => frame.type === "chat.peek.watch")!;
  expect(resumed).toMatchObject(other);
  expect(resumed.watchId).not.toBe(next.watchId);
  runtime.stop();
});

test("a one-time lane reply leaves the main chat and Peek watches in place", async () => {
  const fixture = harness();
  const { runtime, sockets, open } = fixture;
  await startLive(fixture);
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  runtime.watchChat(target, () => {});
  runtime.watchPeek(target, () => {});
  const original = [...sockets[0]!.sent];
  const reply: (string | undefined)[] = [];
  runtime.readPeekReply(target, (text) => reply.push(text));
  await flush();
  const child = open();
  snapshot(child, 0);
  await flush();
  const watch = child.sent.find((frame) => frame.type === "chat.peek.watch")!;
  const frame = { ...watch, type: "chat.peek.view" as const, generation: crypto.randomUUID() };
  child.push({ ...frame, revision: 0, state: "loading" });
  await flush();
  expect(reply).toEqual([]);
  child.push({ ...frame, revision: 1, state: "ready", reply: { text: "One result" } });
  await flush();
  expect(reply).toEqual(["One result"]);
  expect(child.sent.filter((value) => value.type === "chat.peek.watch")).toHaveLength(1);
  expect(child.sent.at(-1)).toEqual({ type: "chat.peek.unwatch", watchId: watch.watchId });
  expect(sockets[0]!.sent).toEqual(original);
  runtime.stop();
});

test("Peek sends a fresh watch after a roster reset on the same socket", async () => {
  const { runtime, open, sockets } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  runtime.watchPeek(target, () => {});
  await runtime.start("pair-code");
  const socket = open();
  const watches = () => socket.sent.filter((frame) => frame.type === "chat.peek.watch");
  snapshot(socket, 0);
  await flush();
  expect(watches()).toHaveLength(1);
  const original = watches()[0]!;

  socket.push({ type: "state.reset", reason: "pruned" });
  await flush();
  expect(watches()).toHaveLength(1);
  snapshot(socket, 1);
  await flush();
  expect(sockets).toEqual([socket]);
  expect(watches()).toHaveLength(2);
  expect(watches()[1]).toMatchObject(target);
  expect(watches()[1]!.watchId).not.toBe(original.watchId);
  runtime.stop();
});

test("history pages use the room watch and leave it in place", async () => {
  const { runtime, socket, views, view } = await questionSocket();
  const pending = runtime.readChatPage(view.watchId, snapshotId);
  const history = { type: "chat.history", watchId: view.watchId, before: snapshotId } as const;
  expect(socket.sent.at(-1)).toEqual(history);
  const page: ChatPage = { type: "chat.page", sessionId: view.sessionId, agentId: view.agentId, watchId: view.watchId,
    before: snapshotId, history: { revision: launch }, entries: [], gap: false };
  socket.push(view, page, { ...view, revision: 2 });
  expect(await pending).toEqual(page);
  await flush();
  expect(views).toEqual([view, { ...view, revision: 2 }]);
  expect(socket.sent.at(-1)).toEqual(history);
  runtime.stop();
});

test("room watches wait for initial state sync", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  runtime.watchChat(target, () => {});
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  await flush();
  expect(socket.sent.filter(({ type }) => type === "chat.watch")).toEqual([]);
  snapshot(socket, 0);
  await flush();
  expect(socket.sent.filter(({ type }) => type === "chat.watch")).toEqual([
    { type: "chat.watch", ...target, watchId: expect.any(String) },
  ]);
  runtime.stop();
});

test("closing the last room sends its unwatch and an older cleanup leaves the new watch alone", async () => {
  const { runtime, socket, target } = await questionSocket();
  const closeFirst = runtime.watchChat(target, () => {});
  const closeLast = runtime.watchChat({ ...target, agentId: crypto.randomUUID() }, () => {});
  const last = socket.sent.at(-1);
  if (last?.type !== "chat.watch") throw new Error("Expected a room watch");
  closeFirst();
  expect(socket.sent.at(-1)).toEqual(last);
  closeLast();
  expect(socket.sent.at(-1)).toEqual({ type: "chat.unwatch", watchId: last.watchId });
  runtime.stop();
});

test("delivers structured requests and question entries through the active watch", async () => {
  const { runtime, socket, views, view } = await questionSocket();
  socket.push(view);
  await flush();
  expect(views).toEqual([view]);
  runtime.stop();
});

test("an explicit version refusal followed by close reloads once across boots", async () => {
  const storage = new Map<string, string>();
  const first = harness(undefined, storage);
  const next = harness(undefined, storage);
  for (const { runtime, sockets } of [first, next]) {
    await runtime.start("pair-code");
    const socket = sockets[0]!;
    socket.onopen?.(new Event("open"));
    socket.push({ type: "error", code: "UNSUPPORTED_VERSION" });
    socket.close();
    await flush();
    expect(runtime.state.connection).toBe("version-mismatch");
  }
  expect(first.reloads()).toBe(1);
  expect(next.reloads()).toBe(0);
  expect(() => next.fireTimer()).toThrow("No pending timer");
  first.runtime.stop();
  next.runtime.stop();
});

test("an invalid message before welcome reconnects without reloading", async () => {
  const { runtime, sockets, reloads, fireTimer } = harness();
  await runtime.start("pair-code");
  const socket = sockets[0]!;
  socket.onopen?.(new Event("open"));
  try {
    socket.push({ type: "error", code: "INVALID_MESSAGE" });
    await flush();
    expect(runtime.state.connection).toBe("reconnecting");
    expect(reloads()).toBe(0);
    expect(() => fireTimer()).not.toThrow();
    await flush();
    expect(sockets).toHaveLength(2);
  } finally {
    runtime.stop();
  }
});

test("an unequal welcome is rejected before state sync", async () => {
  const { runtime, sockets, reloads } = harness();
  await runtime.start("pair-code");
  const socket = sockets[0]!;
  socket.onopen?.(new Event("open"));
  socket.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "welcome", version: PROTOCOL_VERSION + 1, serverLaunchId: launch, chatProfiles: [] }),
  }));
  snapshot(socket, 0);
  await flush();
  expect(runtime.state.connection).toBe("version-mismatch");
  expect(reloads()).toBe(1);
  runtime.stop();
});

test("a version refusal with blocked session storage stops retries without auto-reloading", async () => {
  const { runtime, sockets, reloads, fireTimer } = harness(undefined, null);
  await runtime.start("pair-code");
  const socket = sockets[0]!;
  socket.onopen?.(new Event("open"));
  socket.push({ type: "error", code: "UNSUPPORTED_VERSION" });
  await flush();
  expect(runtime.state.connection).toBe("version-mismatch");
  expect(reloads()).toBe(0);
  expect(() => fireTimer()).toThrow("No pending timer");
  runtime.stop();
});

for (const field of ["requests", "question entry", "history question entry"] as const) {
  test(`rejects a malformed ${field} before delivery`, async () => {
    let rejected = 0;
    const { runtime, socket, views, view } = await questionSocket(() => { rejected++; });
    if (field === "requests") view.requests![0]!.questions[0]!.options[0]!.preview = "x".repeat(8001);
    else view.entries[0]!.question!.items[0]!.text = "";
    if (field === "history question entry") {
      const page = runtime.readChatPage(view.watchId, snapshotId);
      const result = page.catch((error: Error) => error.message);
      socket.push({ type: "chat.page", watchId: view.watchId, sessionId: view.sessionId, agentId: view.agentId,
        before: snapshotId, history: { revision: launch }, entries: view.entries, gap: false });
      expect(await result).toBe("Older messages could not be loaded.");
    } else socket.push(view);
    await flush();
    expect(views).toEqual([]);
    expect(rejected).toBe(field === "history question entry" ? 0 : 1);
    expect(runtime.state.connection).toBe("live");
    runtime.stop();
  });
}

test("stages a snapshot, applies ordered changes and ignores duplicate sequences", async () => {
  const { runtime, open, requests } = harness();
  await runtime.start("pair-code");
  const socket = open();
  socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(4) },
    { type: "state.snapshot.part", snapshotId, part: 0, rows: [session] });
  await flush();
  expect(runtime.state.rows).toEqual([]);
  expect(socket.sent.at(-1)).toEqual({ type: "state.snapshot.ack", snapshotId, part: 0 });
  socket.push({ type: "state.snapshot.end", snapshotId, parts: 1 }, { type: "state.ready", cursor: cursor(4) });
  await flush();
  expect(runtime.state).toEqual({ connection: "live", rows: [session], chatProfiles: [] });
  socket.push({ type: "state.change", seq: 5, changes: [{ kind: "remove", entity: "session", id: session.value.id }] },
    { type: "state.change", seq: 5, changes: [{ kind: "upsert", row: session }] });
  await flush();
  expect(runtime.state.rows).toEqual([]);
  expect(socket.sent.filter((frame) => frame.type === "state.ack")).toEqual([ack(4), ack(5)]);
  expect(requests).toEqual([
    { url: "http://127.0.0.1:47260/lanehouse/session", bearer: "Bearer pair-code" },
    { url: "http://127.0.0.1:47260/lanehouse/session", bearer: "", proof: "fixture-page-proof" },
    { url: "http://127.0.0.1:47260/api/ws-ticket", bearer: "Bearer session-token" },
  ]);
});

test("rejects a snapshot with a mismatched part count before publishing rows", async () => {
  const { runtime, open } = harness();
  await runtime.start("code");
  const socket = open();
  socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(4) },
    { type: "state.snapshot.part", snapshotId, part: 0, rows: [session] },
    { type: "state.snapshot.end", snapshotId, parts: 0 });
  await flush();
  expect(runtime.state).toEqual({ connection: "reconnecting", rows: [] });
  expect(socket.sent.some(({ type }) => type === "state.ack")).toBe(false);
});

for (const invalid of [cursor(3), { streamId: crypto.randomUUID(), afterSeq: 4 }]) {
  test(`rejects readiness for a different ${invalid.streamId === stream ? "sequence" : "stream"}`, async () => {
    const { runtime, open } = harness();
    await runtime.start("code");
    const socket = open();
    socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(4) },
      { type: "state.snapshot.end", snapshotId, parts: 0 }, { type: "state.ready", cursor: invalid });
    await flush();
    expect(runtime.state.connection).toBe("reconnecting");
  });
}

test("ignores queued frames from a closed socket after recovery", async () => {
  const { runtime, open, fireTimer } = harness();
  await runtime.start("code");
  const old = open();
  snapshot(old, 0);
  await flush();
  old.close();
  fireTimer();
  await flush();
  const active = open();
  active.push({ type: "state.ready", cursor: cursor(0) });
  old.push({ type: "state.change", seq: 1, changes: [{ kind: "upsert", row: session }] });
  await flush();
  expect(runtime.state).toEqual({ connection: "live", rows: [], chatProfiles: [] });
  active.push({ type: "state.change", seq: 1, changes: [{ kind: "upsert", row: session }] });
  await flush();
  expect(runtime.state.rows).toEqual([session]);
  expect(active.sent.at(-1)).toEqual(ack(1));
});

test("requires welcome as the first server frame", async () => {
  const { runtime, sockets } = harness();
  await runtime.start("code");
  const socket = sockets[0]!;
  socket.onopen?.(new Event("open"));
  socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(0) });
  await flush();
  expect(runtime.state.connection).toBe("reconnecting");
});

test("cleans the link before redemption and requests no ticket when the exchange supplies no token", async () => {
  const { runtime, setRedemption, requests, sockets } = harness();
  setRedemption({});
  let requestsBeforeCleanup: number | undefined;
  await runtime.start("code", () => { requestsBeforeCleanup = requests.length; });
  expect(runtime.state.connection).toBe("signed-out");
  expect(requestsBeforeCleanup).toBe(0);
  expect(requests).toHaveLength(2);
  expect(sockets).toHaveLength(0);
});

test("the project handoff and pairing credentials stay out of page storage", async () => {
  const root = "/tmp/מסמכים Work";
  const { runtime, open, storage } = harness(root);
  await runtime.start("once-only-grant");
  snapshot(open(), 1);
  await flush();
  expect(runtime.state.startingProject).toBe(root);
  expect([...storage.entries()]).toEqual([[pageProofKey, "fixture-page-proof"]]);
  runtime.stop();
  expect(runtime.state.startingProject).toBeUndefined();
});

test("a clean page presents its stored proof and recovers the same tab after restart", async () => {
  const { runtime, open, fireTimer, requests, storage, setRedemption, setTicketStatus } = harness();
  storage.set(pageProofKey, "saved-page-proof");
  await runtime.start(undefined);
  const first = open();
  snapshot(first, 5, [session]);
  await flush();
  expect(runtime.state.connection).toBe("live");
  expect(requests[0]).toEqual({
    url: "http://127.0.0.1:47260/lanehouse/session", bearer: "", proof: "saved-page-proof",
  });
  first.close();
  setTicketStatus(401);
  setRedemption({ token: "new-launch-bearer" });
  expect(fireTimer()).toBe(250);
  await flush();
  expect(requests.at(-1)?.bearer).toBe("Bearer new-launch-bearer");
  setTicketStatus(200);
  expect(fireTimer()).toBe(500);
  await flush();
  const second = open();
  expect(second.sent[0]).toMatchObject({ cursor: cursor(5) });
  second.push({ type: "state.ready", cursor: cursor(5) });
  await flush();
  expect(runtime.state).toEqual({ connection: "live", rows: [session], chatProfiles: [] });
});

test("explicit sign out waits for revocation before clearing the stored proof and browser view", async () => {
  const { runtime, open, requests, storage, setSignOutStatus } = harness();
  await runtime.start("code");
  const socket = open();
  snapshot(socket, 1, [session]);
  await flush();
  setSignOutStatus(503);
  await expect(runtime.signOut()).rejects.toThrow("Could not sign out");
  expect(runtime.state.rows).toEqual([session]);
  expect(storage.get(pageProofKey)).toBe("fixture-page-proof");
  setSignOutStatus(204);
  await runtime.signOut();
  expect(requests.at(-1)).toMatchObject({ url: "http://127.0.0.1:47260/api/session/sign-out", bearer: "Bearer session-token" });
  expect(runtime.state).toEqual({ connection: "signed-out", rows: [] });
  expect(storage.has(pageProofKey)).toBe(false);
});

test("reconnects with the last applied cursor and retains its matching roster", async () => {
  const { runtime, open, fireTimer, requests } = harness();
  await runtime.start("code");
  const first = open();
  snapshot(first, 5, [session]);
  await flush();
  first.push({ type: "state.change", seq: 7, changes: [] });
  await flush();
  expect(runtime.state).toEqual({ connection: "reconnecting", rows: [session] });
  expect(fireTimer()).toBe(250);
  await flush();
  const second = open();
  expect(second.sent[0]).toEqual({
    type: "hello", version: PROTOCOL_VERSION, cursor: cursor(5),
  });
  second.push({ type: "state.change", seq: 6, changes: [] }, { type: "state.ready", cursor: cursor(6) });
  await flush();
  expect(runtime.state).toEqual({ connection: "live", rows: [session], chatProfiles: [] });
  expect(requests.filter(({ url }) => url.endsWith("/lanehouse/session"))).toHaveLength(2);
});

test("replaces a pruned baseline atomically and resumes from the replacement", async () => {
  const { runtime, open, fireTimer } = harness();
  await runtime.start("code");
  const first = open();
  snapshot(first, 2, [session]);
  await flush();
  first.close();
  fireTimer();
  await flush();
  const second = open();
  second.push({ type: "state.reset", reason: "pruned" });
  await flush();
  expect(runtime.state).toEqual({ connection: "reconnecting", rows: [session] });
  snapshot(second, 80);
  await flush();
  expect(runtime.state).toEqual({ connection: "live", rows: [], chatProfiles: [] });
  second.close();
  fireTimer();
  await flush();
  expect(open().sent[0]).toMatchObject({ cursor: cursor(80) });
});

test("grows and caps reconnect backoff, resets after sync, and stops when signed out", async () => {
  const { runtime, sockets, open, fireTimer, setTicketStatus, setExchangeStatus } = harness();
  await runtime.start("code");
  for (const delay of [250, 500, 1000, 2000, 4000, 8000, 8000]) {
    sockets.at(-1)!.close();
    expect(fireTimer()).toBe(delay);
    await flush();
  }
  const good = open();
  snapshot(good, 0);
  await flush();
  good.close();
  setTicketStatus(401);
  setExchangeStatus(401);
  expect(fireTimer()).toBe(250);
  await flush();
  expect(runtime.state).toEqual({ connection: "signed-out", rows: [] });
  expect(sockets).toHaveLength(8);
});

test("shows that the address is unreachable after 30 seconds and clears on recovery", async () => {
  const { runtime, open, fireTimer, setTicketStatus } = harness();
  await runtime.start("code");
  const first = open();
  snapshot(first, 0, [session]);
  await flush();
  first.close();
  setTicketStatus(503);
  for (const delay of [250, 500, 1000, 2000, 4000, 8000, 8000]) {
    expect(fireTimer()).toBe(delay);
    await flush();
    expect(runtime.state.connection).toBe("reconnecting");
  }
  expect(fireTimer()).toBe(6250);
  expect(runtime.state).toEqual({ connection: "unreachable", rows: [session] });
  expect(fireTimer()).toBe(1750);
  await flush();
  expect(runtime.state.connection).toBe("unreachable");
  setTicketStatus(200);
  expect(fireTimer()).toBe(8000);
  await flush();
  const second = open();
  second.push({ type: "state.ready", cursor: cursor(0) });
  await flush();
  expect(runtime.state.connection).toBe("live");
  second.close();
  expect(runtime.state.connection).toBe("reconnecting");
  expect(fireTimer()).toBe(250);
});

test("finishes the renderer write before resuming and resets truncated terminal history", async () => {
  const { runtime, open, fireTimer } = harness();
  const feed = new TerminalFeed(runtime);
  const target = { terminalId: crypto.randomUUID(), holderEpoch: crypto.randomUUID() };
  const grid = { cols: 80, rows: 24 };
  const updates: TerminalViewState[] = [];
  let finishWrite!: () => void;
  let resetCount = 0;
  feed.select({
    target,
    surface: {
      write: () => new Promise<void>((resolve) => { finishWrite = resolve; }),
      reset: () => { resetCount++; },
      setGrid() {}, setWritable() {}, refreshTheme() {}, focus() {}, dispose() {},
    },
    update: (state) => { updates.push(state); },
  });
  await runtime.start("code");
  const first = open();
  snapshot(first, 0);
  await flush();
  expect(first.sent.at(-1)).toMatchObject({ type: "terminal.attach", ...target, access: "control" });
  first.push({ type: "terminal.attached", ...target, subscriptionId: 1, grid,
    firstAvailableSeq: 1, afterSeq: 0, throughSeq: 1, reset: false, truncated: false });
  first.output(1, 1);
  await flush();
  expect(first.sent.some((frame) => frame.type === "terminal.ack")).toBe(false);
  first.close();
  fireTimer();
  await flush();
  const second = open();
  second.push({ type: "state.ready", cursor: cursor(0) });
  await flush();
  expect(second.sent.some((frame) => frame.type === "terminal.attach")).toBe(false);
  finishWrite();
  await flush();
  expect(second.sent.at(-1)).toMatchObject({ type: "terminal.attach", ...target, afterSeq: 1 });
  second.push({ type: "terminal.attached", ...target, subscriptionId: 1, grid,
    firstAvailableSeq: 4, afterSeq: 3, throughSeq: 4, reset: true, truncated: true });
  second.output(1, 4);
  await flush();
  expect(resetCount).toBe(1);
  expect(updates.at(-1)).toMatchObject({ mode: "replaying", truncated: true });
  finishWrite();
  second.push({ type: "terminal.live", subscriptionId: 1, throughSeq: 4, control: false });
  await flush();
  expect(second.sent.at(-1)).toEqual({ type: "terminal.ack", subscriptionId: 1, seq: 4 });
  expect(updates.at(-1)).toMatchObject({ mode: "read-only", truncated: true });
});

async function terminalHarness(options: { attach?: boolean; control?: boolean; throughSeq?: number } = {}) {
  const setup = harness();
  const feed = new TerminalFeed(setup.runtime);
  const target = { terminalId: crypto.randomUUID(), holderEpoch: crypto.randomUUID() };
  const grid = { cols: 80, rows: 24 };
  const updates: TerminalViewState[] = [];
  const writes: Uint8Array[] = [];
  feed.select({
    target,
    surface: {
      async write(bytes) { writes.push(bytes); },
      reset() {}, setGrid() {}, setWritable() {}, refreshTheme() {}, focus() {}, dispose() {},
    },
    update: (state) => { updates.push(state); },
  });
  await setup.runtime.start("code");
  const socket = setup.open();
  snapshot(socket, 0);
  await flush();
  function attach(destination: ScriptedSocket, subscriptionId = 1) {
    const throughSeq = options.throughSeq ?? 0;
    destination.push({ type: "terminal.attached", ...target, subscriptionId, grid,
      firstAvailableSeq: 1, afterSeq: 0, throughSeq, reset: false, truncated: false });
    if (throughSeq === 0) destination.push({
      type: "terminal.live", subscriptionId, throughSeq, control: options.control ?? true,
    });
  }
  if (options.attach !== false) {
    attach(socket);
    await flush();
  }
  return { ...setup, feed, socket, target, updates, writes, attach };
}

function commands(socket: ScriptedSocket) {
  return socket.sent.filter((frame): frame is Command => frame.type === "command");
}

function receipt(socket: ScriptedSocket, command: Command, status: CommandAck["status"] = "applied") {
  socket.push({ type: "command.ack", requestId: command.requestId, commandId: command.commandId, status });
}

const sessionCommand = { op: "session.open", args: { projectRoot: "/tmp" } } as const;

test("the client receives a persisted clear refusal and stays live", async () => {
  const { runtime, open } = harness();
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const id = crypto.randomUUID();
  const result = runtime.commandStatus(id);
  const sent = socket.sent.find((frame) => frame.type === "command.status")!;
  expect(sent.commandId).toBe(id);
  socket.push({ type: "command.ack", requestId: sent.requestId, commandId: id, status: "rejected", code: "CHAT_CLEAR_UNAVAILABLE" });
  expect(await result).toMatchObject({ status: "rejected", code: "CHAT_CLEAR_UNAVAILABLE" });
  expect(socket.sent[0]).toMatchObject({ type: "hello", version: PROTOCOL_VERSION });
  expect(runtime.state.connection).toBe("live");
  runtime.stop();
});

test("rejects commands before the roster is live, even after welcome", async () => {
  const { runtime, open } = harness();
  await runtime.start("code");
  const socket = open();
  await flush();
  const result = runtime.command(sessionCommand).catch((error: unknown) => error);
  expect(commands(socket)).toHaveLength(0);
  expect(await result).toEqual(new Error("The connection is unavailable."));
});

test("fails in-flight commands immediately on disconnection", async () => {
  const { runtime, socket } = await terminalHarness();
  let failure: unknown;
  void runtime.command(sessionCommand).catch((error: unknown) => { failure = error; });
  expect(commands(socket)).toHaveLength(1);
  socket.close();
  await flush();
  expect(failure).toEqual(new Error("The connection dropped or timed out. Check the session before retrying."));
});

test("ignores a command receipt with a mismatched request ID", async () => {
  const { runtime, socket } = await terminalHarness();
  let result: CommandAck | undefined;
  void runtime.command(sessionCommand).then((value) => { result = value; });
  const sent = commands(socket)[0]!;
  socket.push({ type: "command.ack", requestId: "other-request", commandId: sent.commandId, status: "rejected" });
  await flush();
  expect(result).toBeUndefined();
  receipt(socket, sent);
  await flush();
  expect(result).toMatchObject({ requestId: sent.requestId, status: "applied" });
});

test("allows 16 pending commands and refuses another until one finishes", async () => {
  const { runtime, socket } = await terminalHarness();
  const pending = Array.from({ length: 16 }, () => runtime.command(sessionCommand).catch((error: unknown) => error));
  try {
    const extra = runtime.command(sessionCommand).catch((error: unknown) => error);
    expect(commands(socket)).toHaveLength(16);
    expect(await extra).toEqual(new Error("Too many requests are pending."));
    receipt(socket, commands(socket)[0]!);
    await pending[0];
    void runtime.command(sessionCommand).catch(() => {});
    expect(commands(socket)).toHaveLength(17);
  } finally {
    runtime.stop();
  }
});

test("renders and acknowledges each terminal sequence only once", async () => {
  const { socket, updates, writes } = await terminalHarness({ throughSeq: 1 });
  socket.output(1, 1);
  socket.output(1, 1);
  socket.push({ type: "terminal.live", subscriptionId: 1, throughSeq: 1, control: true });
  await flush();
  expect(writes).toEqual([new Uint8Array([65])]);
  expect(socket.sent.filter(({ type }) => type === "terminal.ack")).toEqual([
    { type: "terminal.ack", subscriptionId: 1, seq: 1 },
  ]);
  expect(updates.at(-1)?.mode).toBe("control");
});

for (const incomplete of [false, true]) {
  test(`reattaches when terminal readiness ${incomplete ? "precedes rendered output" : "disagrees with the attach cut"}`, async () => {
    const { socket, updates } = await terminalHarness({ throughSeq: 1 });
    if (!incomplete) socket.output(1, 1);
    socket.push({ type: "terminal.live", subscriptionId: 1, throughSeq: incomplete ? 1 : 2, control: true });
    await flush();
    expect(socket.sent.slice(-2)).toEqual([
      { type: "terminal.detach", subscriptionId: 1 },
      expect.objectContaining({ type: "terminal.attach", afterSeq: incomplete ? 0 : 1 }),
    ]);
    expect(updates.at(-1)?.mode).toBe("attaching");
  });
}

test("reattaches after a terminal sequence gap without rendering the out-of-order record", async () => {
  const { socket, writes } = await terminalHarness({ throughSeq: 2 });
  socket.output(1, 2);
  await flush();
  expect(writes).toHaveLength(0);
  expect(socket.sent.slice(-2)).toEqual([
    { type: "terminal.detach", subscriptionId: 1 },
    expect.objectContaining({ type: "terminal.attach", afterSeq: 0 }),
  ]);
});

test("rejects terminal input until the viewer has control", async () => {
  const { socket, feed } = await terminalHarness({ control: false });
  feed.input(new Uint8Array([65]));
  await flush();
  expect(commands(socket)).toHaveLength(0);
  socket.push({ type: "terminal.control", subscriptionId: 1, control: true });
  await flush();
  feed.input(new Uint8Array([65]));
  await flush();
  expect(commands(socket)).toEqual([expect.objectContaining({ op: "terminal.input" })]);
});

test("sends only the latest measured grid after an in-flight resize completes", async () => {
  const { socket, feed } = await terminalHarness();
  const first = { cols: 90, rows: 26 };
  const final = { cols: 110, rows: 32 };
  feed.setGrid(first);
  feed.setGrid({ cols: 100, rows: 28 });
  feed.setGrid(final);
  expect(commands(socket)).toEqual([expect.objectContaining({ op: "terminal.resize", args: expect.objectContaining({ grid: first }) })]);
  receipt(socket, commands(socket)[0]!);
  await flush();
  expect(commands(socket)).toHaveLength(2);
  expect(commands(socket)[1]).toMatchObject({ op: "terminal.resize", args: { grid: final } });
});

test("retries an unconfirmed terminal resize on the next matching measurement", async () => {
  const { socket, feed, updates } = await terminalHarness();
  const grid = { cols: 100, rows: 30 };
  feed.setGrid(grid);
  expect(commands(socket)[0]).toMatchObject({ op: "terminal.resize", args: { grid } });
  receipt(socket, commands(socket)[0]!, "rejected");
  await flush();
  expect(updates.at(-1)?.error).toBe("Resize could not be confirmed.");
  expect(commands(socket)).toHaveLength(1);
  feed.setGrid({ ...grid });
  expect(commands(socket)).toHaveLength(2);
  expect(commands(socket)[1]).toMatchObject({ op: "terminal.resize", args: { grid } });
  receipt(socket, commands(socket)[1]!);
  await flush();
  expect(updates.at(-1)?.error).toBeUndefined();
  feed.setGrid(grid);
  expect(commands(socket)).toHaveLength(2);
});

test("ignores unrelated errors while waiting for the terminal attach reply", async () => {
  const { socket, updates, attach } = await terminalHarness({ attach: false });
  socket.push(
    { type: "error", code: "INVALID_MESSAGE" },
    { type: "error", code: "NOT_READY" },
    { type: "error", code: "INVALID_CURSOR" },
  );
  await flush();
  expect(updates.at(-1)?.mode).toBe("attaching");
  attach(socket);
  await flush();
  expect(updates.at(-1)?.mode).toBe("control");
});

test("retries an attach refused while the roster is resynchronizing", async () => {
  const { socket, updates, attach } = await terminalHarness({ attach: false });
  socket.push({ type: "state.reset", reason: "pruned" }, { type: "error", code: "NOT_READY" });
  snapshot(socket, 4);
  await flush();
  expect(socket.sent.filter(({ type }) => type === "terminal.attach")).toHaveLength(2);
  attach(socket);
  await flush();
  expect(updates.at(-1)?.mode).toBe("control");
});

for (const code of ["UNAVAILABLE", "NOT_FOUND", "CAPACITY", "FORBIDDEN"] as const) {
  test(`surfaces an attach rejection reported as ${code}`, async () => {
    const { socket, updates, feed } = await terminalHarness({ attach: false });
    socket.push({ type: "error", code });
    await flush();
    expect(updates.at(-1)?.mode).toBe("unavailable");
    feed.retry();
    expect(socket.sent.at(-1)?.type).toBe("terminal.attach");
  });
}

for (const failure of ["outcome_unknown", "rejected", "disconnect"] as const) {
  test(`drops queued terminal input after ${failure} until the user resumes`, async () => {
    const { feed, socket, updates, fireTimer, open, attach } = await terminalHarness();
    const type = (text: string) => feed.input(new TextEncoder().encode(text));
    type("r");
    type("m");
    type(" ");
    type("x");
    await flush();
    expect(commands(socket)).toHaveLength(1);
    receipt(socket, commands(socket)[0]!);
    await flush();
    expect(commands(socket)).toHaveLength(2);
    if (failure === "disconnect") socket.close();
    else receipt(socket, commands(socket)[1]!, failure);
    await flush();
    expect(commands(socket)).toHaveLength(2);
    expect(updates.at(-1)).toMatchObject({ inputPaused: true });
    let active = socket;
    if (failure === "disconnect") {
      fireTimer();
      await flush();
      active = open();
      active.push({ type: "state.ready", cursor: cursor(0) });
      await flush();
      attach(active, 2);
      await flush();
      expect(updates.at(-1)).toMatchObject({ mode: "control", inputPaused: true });
    }
    const count = commands(active).length;
    type("y");
    await flush();
    expect(commands(active)).toHaveLength(count);
    feed.resumeInput();
    type("z");
    await flush();
    expect(commands(active).slice(count).map((frame) => frame.args)).toEqual([
      expect.objectContaining({ bytes: btoa("z") }),
    ]);
    expect(updates.at(-1)).toMatchObject({ inputPaused: false });
  });
}

test("scopes detail responses to the exact approval page, separately from history", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  runtime.watchChat(target, () => {});
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  for (let index = 0; index < 12; index++) await Promise.resolve();
  expect(socket.sent[0]).toMatchObject({ type: "hello", version: PROTOCOL_VERSION });
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const request = { watchId: watch.watchId, generation: launch, requestId: stream, revision: 7, field: "content", offset: 0 } as const;
  const page: ChatPage = { ...target, type: "chat.page", watchId: watch.watchId, before: stream,
    entries: [], gap: false, history: { revision: launch } };
  const history = runtime.readChatPage(watch.watchId, stream);
  const detail = runtime.readApprovalDetail(request);
  expect(socket.sent.at(-1)).toEqual({ type: "chat.approval.detail", ...request });
  await expect(runtime.readApprovalDetail(request)).rejects.toThrow();
  const { watchId: _, ...body } = request;
  const result = { ...body, state: "ready", text: "<literal>" } as const;
  socket.push({ ...page, approvalDetail: { ...result, revision: 6 } }, page, { ...page, approvalDetail: result });
  expect(await history).toEqual(page);
  expect(await detail).toEqual(result);
  runtime.stop();
});

test("step output accepts only its matching page and discards a retired watch", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const unwatch = runtime.watchChat(target, () => {});
  await runtime.start("pair-code");
  const socket = open([{ id: "conversation", label: "Chat" }]);
  snapshot(socket, 0);
  for (let index = 0; index < 12; index++) await Promise.resolve();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const result = runtime.readStepOutput(watch.watchId, "tool:step");
  const request = socket.sent.at(-1);
  if (request?.type !== "chat.step.output") throw new Error("No output request");
  const page = { ...target, ...request, type: "chat.step.output.page", state: "ready", text: "Saved output" } as const;
  socket.push({ ...page, requestId: crypto.randomUUID(), text: "Wrong request" }, page);
  expect(await result).toEqual(page);
  const first = runtime.readStepOutput(watch.watchId, "tool:first");
  const firstRequest = socket.sent.at(-1);
  if (firstRequest?.type !== "chat.step.output") throw new Error("No first request");
  const lifetime = new AbortController();
  const abandoned = runtime.readStepOutput(watch.watchId, "tool:abandoned", undefined, lifetime.signal);
  void abandoned.catch(() => undefined);
  lifetime.abort();
  const second = runtime.readStepOutput(watch.watchId, "tool:second");
  void second.catch(() => undefined);
  expect(socket.sent.at(-1)).toEqual(firstRequest);
  socket.push({ ...page, ...firstRequest, type: "chat.step.output.page" });
  await first;
  await expect(abandoned).rejects.toThrow();
  const secondRequest = socket.sent.at(-1);
  expect(secondRequest).toMatchObject({ entryId: "tool:second" });
  socket.push({ ...page, ...secondRequest, type: "chat.step.output.page" });
  expect(await second).toMatchObject({ entryId: "tool:second", state: "ready" });
  const retired = runtime.readStepOutput(watch.watchId, "tool:step", 8);
  unwatch();
  await expect(retired).rejects.toThrow();
  runtime.stop();
});

test("approval decision commands carry the current launch, and retired watches drop detail reads", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const close = runtime.watchChat(target, () => {});
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  for (let index = 0; index < 12; index++) await Promise.resolve();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const args = { ...target, generation: launch, requestId: stream, revision: 9, decision: "deny" } as const;
  const { id, receipt } = runtime.decideChatApproval(args);
  const outbound = socket.sent.at(-1);
  expect(outbound).toEqual({ type: "command", op: "approval.decide", requestId: id, commandId: id,
    serverLaunchId: launch, args });
  socket.push({ type: "command.ack", requestId: id, commandId: id, status: "applied" });
  expect((await receipt).status).toBe("applied");

  const detail = runtime.readApprovalDetail({ watchId: watch.watchId, generation: launch, requestId: stream,
    revision: 10, field: "content", offset: 0 });
  close();
  await expect(detail).rejects.toThrow();
  await expect(runtime.readApprovalDetail({ watchId: watch.watchId, generation: launch, requestId: stream,
    revision: 10, field: "content", offset: 0 })).rejects.toThrow();
  runtime.stop();
});

test.each(["offer actions", "tool approval state", "detail page"] as const)(
  "the shared schema rejects invalid %s before delivery", async (invalid) => {
    const { runtime, open } = harness();
    const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
    const views: ChatView[] = [];
    let rejected = 0;
    runtime.watchChat(target, (view) => views.push(view), undefined, undefined, () => { rejected++; });
    await runtime.start("pair-code");
    const socket = open([{ id: "claude", label: "Claude" }]);
    snapshot(socket, 0);
    for (let index = 0; index < 12; index++) await Promise.resolve();
    const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
    const approval: import("@lanehouse/contracts").ChatApprovalRequest = {
      id: stream, turnId: launch, revision: 4, state: "pending", askedAt: session.value.createdAt, tool: "Bash",
      reviewable: true, summary: { kind: "command", command: "printf sample" }, actions: ["allow_once", "deny"],
    };
    const view: ChatView = {
      ...target, type: "chat.view", watchId: watch.watchId, activeRequestId: approval.id,
      generation: launch, revision: 1, state: "ready", entries: [], truncated: false, approvals: [approval],
      status: { value: "waiting_approval", source: "protocol", observedAt: session.value.createdAt },
    };
    socket.push(view);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    expect(views).toHaveLength(1);
    if (invalid === "offer actions") {
      socket.push({ ...view, approvals: [{ ...approval, actions: ["open_terminal", "deny"] }] } as unknown as ChatView);
    } else if (invalid === "tool approval state") {
      socket.push({ ...view, entries: [{ id: "tool:sample", role: "tool", text: "", streaming: false,
        approval: { state: "answered", tool: "Bash" } }] } as unknown as ChatView);
    } else {
      const args = { generation: launch, requestId: stream, revision: 4, field: "content", offset: 0 } as const;
      const pending = runtime.readApprovalDetail({ watchId: watch.watchId, ...args });
      socket.push({ ...target, type: "chat.page", watchId: watch.watchId, before: stream, entries: [], gap: false,
        history: { revision: launch },
        approvalDetail: { ...args, state: "ready", text: "x", nextOffset: "1" },
      } as unknown as ChatPage);
      for (let index = 0; index < 12; index++) await Promise.resolve();
      await expect(pending).rejects.toThrow();
    }
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(views).toHaveLength(1);
    expect(rejected).toBe(invalid === "detail page" ? 0 : 1);
    expect(runtime.state.connection).toBe(invalid === "detail page" ? "reconnecting" : "live");
    runtime.stop();
  },
);

test("a refused chat view for an old watch is ignored and an invalid watch identity still loses the connection", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  let rejected = 0;
  const unwatch = runtime.watchChat(target, () => {}, undefined, undefined, () => { rejected++; });
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const old = socket.sent.find((frame) => frame.type === "chat.watch")!;
  unwatch();
  runtime.watchChat(target, () => {}, undefined, undefined, () => { rejected++; });
  socket.push({ ...old, type: "chat.view", entries: "bad" } as unknown as ChatView);
  await flush();
  expect(rejected).toBe(0);
  expect(runtime.state.connection).toBe("live");
  socket.push({ ...old, type: "chat.view", watchId: "invalid" } as unknown as ChatView);
  await flush();
  expect(rejected).toBe(0);
  expect(runtime.state.connection).toBe("reconnecting");
  runtime.stop();
});

test("command catalogs publish only complete, current revisions for the watched target", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const catalogs: CommandCatalogState[] = [];
  runtime.watchChat(target, () => {}, undefined, (catalog) => catalogs.push(catalog));
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const page = { ...target, watchId: watch.watchId, type: "chat.commands" as const, state: "ready" as const,
    revision: 1, page: 0, overflow: false, last: false, rows: [{ name: "old" }] };
  socket.push(page, { ...page, revision: 2, rows: [{ name: "first" }] });
  await flush();
  expect(catalogs.filter(value => typeof value === "object")).toEqual([]);
  socket.push({ ...page, page: 1, last: true }, { ...page, revision: 2, page: 1, last: true, sessionId: launch });
  await flush();
  expect(catalogs.filter(value => typeof value === "object")).toEqual([]);
  socket.push({ ...page, revision: 2, page: 1, last: true, agentId: launch });
  await flush();
  expect(catalogs.filter(value => typeof value === "object")).toEqual([]);
  socket.push({ ...page, revision: 2, page: 1, last: true, rows: [{ name: "second" }] });
  await flush();
  expect(catalogs.at(-1)).toEqual({ state: "ready", overflow: false, rows: [{ name: "first" }, { name: "second" }] });

  const finishPreview = runtime.readChatPreview({ ...target, agentId: crypto.randomUUID() }, () => {});
  const previewWatch = socket.sent.findLast((frame) => frame.type === "chat.watch");
  expect(previewWatch).toMatchObject({ type: "chat.watch" });
  expect(previewWatch?.watchId).not.toBe(watch.watchId);
  runtime.requestChatCommands(true);
  runtime.requestChatCommands();
  expect(socket.sent.at(-1)).toEqual(previewWatch);
  finishPreview();
  expect(socket.sent.slice(-2)).toEqual([watch, { type: "chat.commands.request", watchId: watch.watchId, refresh: true }]);
  runtime.stop();
});

test("a malformed command page for the current target fails the catalog and a newer revision can recover", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const catalogs: CommandCatalogState[] = [];
  runtime.watchChat(target, () => {}, undefined, (catalog) => catalogs.push(catalog));
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const page = { ...target, watchId: watch.watchId, type: "chat.commands" as const, state: "ready" as const,
    revision: 1, page: 0, overflow: false, last: false, rows: [{ name: "first" }] };
  const malformed = { ...page, page: 1, last: true, rows: [{ name: "invalid", description: "hidden\u202eformat" }] };
  socket.push(page, { ...malformed, watchId: crypto.randomUUID() });
  await flush();
  expect(catalogs.filter(value => typeof value === "object")).toEqual([]);
  socket.push(malformed);
  await flush();
  expect(catalogs.at(-1)).toEqual({ state: "failed", overflow: false, rows: [] });
  socket.push({ ...page, page: 1, last: true, rows: [{ name: "late" }] });
  await flush();
  expect(catalogs.at(-1)).toMatchObject({ state: "failed" });
  socket.push({ ...page, revision: 2, last: true, rows: [{ name: "fixed" }] });
  await flush();
  const recovered: ChatCommandCatalog = { state: "ready", overflow: false, rows: [{ name: "fixed" }] };
  expect(catalogs.at(-1)).toEqual(recovered);
  socket.push(malformed);
  await flush();
  expect(catalogs.at(-1)).toEqual(recovered);
  runtime.stop();
});

test("the command catalog preserves its restart status", async () => {
  const { runtime, open } = harness();
  const target = { sessionId: session.value.id, agentId: crypto.randomUUID() };
  const catalogs: CommandCatalogState[] = [];
  runtime.watchChat(target, () => {}, undefined, (catalog) => catalogs.push(catalog));
  await runtime.start("pair-code");
  const socket = open([{ id: "claude", label: "Claude" }]);
  snapshot(socket, 0);
  await flush();
  const watch = socket.sent.find((frame) => frame.type === "chat.watch")!;
  const failed = { state: "failed" as const, overflow: false, rows: [], restartRequired: true as const };
  socket.push({ ...target, watchId: watch.watchId, type: "chat.commands", revision: 1, page: 0, last: true, ...failed });
  await flush();
  expect(catalogs.at(-1)).toEqual(failed);
  runtime.stop();
});

function pacedSurface() {
  const writes: { bytes: Uint8Array; done: () => void }[] = [];
  const grids: number[] = [];
  return {
    writes, grids,
    surface: {
      write: (bytes: Uint8Array) => new Promise<void>((resolve) => { writes.push({ bytes, done: resolve }); }),
      reset() {}, setGrid: ({ cols }: { cols: number }) => { grids.push(cols); }, setWritable() {}, refreshTheme() {}, focus() {}, dispose() {},
    },
  };
}

async function pacedFeed() {
  const setup = harness();
  const feed = new TerminalFeed(setup.runtime);
  const target = { terminalId: crypto.randomUUID(), holderEpoch: crypto.randomUUID() };
  const paced = pacedSurface();
  const updates: TerminalViewState[] = [];
  const unselect = feed.select({ target, surface: paced.surface, update: (state) => { updates.push(state); } });
  await setup.runtime.start("code");
  const socket = setup.open();
  snapshot(socket, 0);
  await flush();
  return { ...setup, ...paced, feed, target, socket, updates, unselect };
}

const acks = (socket: ScriptedSocket) => socket.sent.filter(({ type }) => type === "terminal.ack");

test("replay hands its records to the renderer together and acknowledges each one once rendered", async () => {
  const { socket, target, writes, grids, updates } = await pacedFeed();
  socket.push({ type: "terminal.attached", ...target, subscriptionId: 1, grid: { cols: 80, rows: 24 },
    firstAvailableSeq: 1, afterSeq: 0, throughSeq: 4, reset: false, truncated: false });
  for (const seq of [1, 2, 3]) socket.output(1, seq);
  socket.push({ type: "terminal.resize", subscriptionId: 1, seq: 4, grid: { cols: 100, rows: 30 } },
    { type: "terminal.live", subscriptionId: 1, throughSeq: 4, control: true });
  await flush();
  expect(writes).toHaveLength(3);
  expect(acks(socket)).toEqual([]);
  // A resize waits for the output written at the earlier size.
  expect(grids).toEqual([80]);
  expect(updates.at(-1)?.mode).toBe("replaying");
  for (const write of writes) write.done();
  await flush();
  expect(grids).toEqual([80, 100]);
  expect(acks(socket).map((frame) => frame.type === "terminal.ack" && frame.seq)).toEqual([1, 2, 3, 4]);
  expect(updates.at(-1)?.mode).toBe("control");
});

test("selecting a kept surface again resumes after what it already rendered", async () => {
  const { socket, target, writes, surface, feed, unselect, updates } = await pacedFeed();
  socket.push({ type: "terminal.attached", ...target, subscriptionId: 1, grid: { cols: 80, rows: 24 },
    firstAvailableSeq: 3, afterSeq: 2, throughSeq: 4, reset: true, truncated: true });
  socket.output(1, 3);
  socket.output(1, 4);
  await flush();
  for (const write of writes) write.done();
  socket.push({ type: "terminal.live", subscriptionId: 1, throughSeq: 4, control: true });
  await flush();
  unselect();
  expect(socket.sent.at(-1)).toEqual({ type: "terminal.detach", subscriptionId: 1 });
  feed.select({ target, surface, update: (state) => { updates.push(state); } });
  await flush();
  expect(socket.sent.at(-1)).toMatchObject({ type: "terminal.attach", ...target, afterSeq: 4 });
  socket.push({ type: "terminal.attached", ...target, subscriptionId: 2, grid: { cols: 80, rows: 24 },
    firstAvailableSeq: 3, afterSeq: 4, throughSeq: 4, reset: false, truncated: false },
    { type: "terminal.live", subscriptionId: 2, throughSeq: 4, control: true });
  await flush();
  expect(writes).toHaveLength(2);
  expect(updates.at(-1)).toMatchObject({ mode: "control", truncated: true });
  feed.select({ target: { ...target, holderEpoch: crypto.randomUUID() }, surface, update() {} });
  await flush();
  expect(socket.sent.at(-1)).not.toHaveProperty("afterSeq");
  expect(socket.sent.at(-1)?.type).toBe("terminal.attach");
});

test("a kept surface left mid-replay resumes after the writes that finish while away", async () => {
  const { socket, target, writes, surface, feed, unselect } = await pacedFeed();
  socket.push({ type: "terminal.attached", ...target, subscriptionId: 1, grid: { cols: 80, rows: 24 },
    firstAvailableSeq: 1, afterSeq: 0, throughSeq: 3, reset: false, truncated: false });
  socket.output(1, 1);
  socket.output(1, 2);
  await flush();
  unselect();
  feed.select({ target, surface, update() {} });
  await flush();
  expect(socket.sent.at(-1)).toEqual({ type: "terminal.detach", subscriptionId: 1 });
  for (const write of writes) write.done();
  await flush();
  expect(socket.sent.at(-1)).toMatchObject({ type: "terminal.attach", ...target, afterSeq: 2 });
});

test("a chat.profiles frame replaces the + menu's agents on the open connection", async () => {
  const { runtime, open } = harness();
  await runtime.start("pair-code");
  const socket = open([{ id: "codex-chat", label: "Codex", unavailable: "Checking Codex…" }]);
  socket.push({ type: "state.snapshot.begin", snapshotId, cursor: cursor(4) }, { type: "state.snapshot.end", snapshotId, parts: 0 },
    { type: "state.ready", cursor: cursor(4) });
  await flush();
  expect(runtime.state.chatProfiles).toEqual([{ id: "codex-chat", label: "Codex", unavailable: "Checking Codex…" }]);
  socket.push({ type: "chat.profiles", chatProfiles: [{ id: "codex-chat", label: "Codex" }] });
  await flush();
  expect(runtime.state).toMatchObject({ connection: "live", chatProfiles: [{ id: "codex-chat", label: "Codex" }] });
});

test("a read of a folder's changes sends its id, takes only its own answer, and ends when the connection does", async () => {
  const id = crypto.randomUUID();
  const world = harness();
  const { runtime, sockets, fireTimer } = world;
  expect(await runtime.readChanges(id)).toBeUndefined();
  await startLive(world);
  const socket = sockets.at(-1)!;
  const asked = () => socket.sent.filter((frame): frame is Extract<ClientMessage, { type: "worktree.changes" }> => frame.type === "worktree.changes");
  const first = runtime.readChanges(id);
  expect(asked()).toEqual([{ type: "worktree.changes", readId: expect.any(String), worktreeId: id }]);
  socket.push({ type: "worktree.changes.result", readId: crypto.randomUUID(), state: "gone" },
    { type: "worktree.changes.result", readId: asked()[0]!.readId, state: "unavailable", detail: "Git took too long." });
  expect(await first).toEqual({ state: "unavailable", detail: "Git took too long." });
  // No answer in time; an answer after that changes nothing.
  const slow = runtime.readChanges(id);
  while (await Promise.race([slow.then(() => false), flush().then(() => true)])) {
    if (sockets.length > 1) throw new Error("The connection was given up before the read");
    fireTimer();
  }
  expect(await slow).toBeUndefined();
  socket.push({ type: "worktree.changes.result", readId: asked()[1]!.readId, state: "gone" });
  const lost = runtime.readChanges(id);
  socket.close();
  expect(await lost).toBeUndefined();
});

test("a silent merge confirmation settles at the page deadline without replaying", async () => {
  const rig = harness();
  await startLive(rig);
  const socket = rig.sockets.at(-1)!;
  const ids = { projectId: launch, worktreeId: stream, laneId: snapshotId, number: 42 };
  const confirmation = rig.runtime.worktreeMerge({ ...ids, action: "confirm", previewId: launch, commit: "a".repeat(40) });
  for (let i = 0; i < 4; i++) {
    expect(rig.fireTimer()).toBe(25_000);
    socket.push({ type: "pong" });
    await flush();
  }
  expect(rig.fireTimer()).toBe(10_000);
  expect(await confirmation).toEqual({ state: "unknown" });
  expect(rig.runtime.state.connection).toBe("live");
  expect(socket.sent.filter((frame) => frame.type === "worktree.merge")).toHaveLength(1);
});
