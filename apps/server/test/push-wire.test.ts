import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import { CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { AGENT_API_PATH } from "../src/lanes/api.ts";
import { runAgentCli, EXIT } from "../src/lanes/cli.ts";
import { prepareStateDirectory } from "../src/state.ts";
import { StateStore } from "../src/store.ts";
import { PROTOCOL_VERSION, SUBPROTOCOL, type PushOutcome, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { LaneWorld } from "./lane-fixture.ts";

let world: LaneWorld;
const id = crypto.randomUUID();
const preview = { type: "worktree.push", action: "preview", requestId: id, laneId: id, projectId: id, worktreeId: id };
const headers = (token: string) => ({ authorization: "Bearer " + token, origin: new URL(world.launch.url).origin });

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-push-wire-");
});
afterEach(() => world.tearDown());

async function post(path: string, token: string, body?: object) {
  return fetch(new URL(path, world.launch.url), { method: "POST",
    headers: { ...headers(token), ...(body && { "content-type": "application/json", "x-lanehouse-protocol": String(PROTOCOL_VERSION) }) },
    ...(body && { body: JSON.stringify(body) }) });
}

async function browserToken(): Promise<string> {
  const { code } = await (await post("/api/launch/code", world.launch.token)).json();
  const paired = await post("/lanehouse/session", code);
  expect(paired.status).toBe(204);
  const result = await fetch(new URL("/lanehouse/session", world.launch.url), { method: "POST", headers: {
    origin: headers(code).origin, cookie: paired.headers.get("set-cookie")!.split(";")[0]!,
    "x-lanehouse-page-proof": paired.headers.get("x-lanehouse-page-proof")!,
  } });
  expect(result.status).toBe(200);
  return (await result.json()).token;
}

async function ask(ticket: string, token: string) {
  const BunSocket = WebSocket as unknown as new (address: string, options: Bun.WebSocketOptions) => WebSocket;
  const url = new URL(world.launch.url);
  const socket = new BunSocket(`ws://${url.host}/ws${ticket ? "?ticket=" + ticket : ""}`,
    { protocols: [SUBPROTOCOL], headers: ticket ? { origin: url.origin } : { authorization: "Bearer " + token } });
  const send = (value: object) => socket.send(JSON.stringify(value));
  const done = Promise.withResolvers<ServerMessage>();
  let cursor: { streamId: string; afterSeq: number };
  socket.onopen = () => send({ type: "hello", version: PROTOCOL_VERSION });
  socket.onerror = () => done.reject(new Error("Socket did not open"));
  socket.onmessage = ({ data }) => {
    const result = JSON.parse(data) as ServerMessage;
    if (result.type === "state.snapshot.begin") cursor = result.cursor;
    if (result.type === "state.snapshot.part") send({ type: "state.snapshot.ack", snapshotId: result.snapshotId, part: result.part });
    if (result.type === "state.snapshot.end") send({ type: "state.ack", streamId: cursor.streamId, seq: cursor.afterSeq });
    if (result.type === "state.ready") send(preview);
    if (result.type === "error" || String(result.type) === "worktree.push.result") done.resolve(result);
  };
  const limit = AbortSignal.timeout(4000);
  limit.addEventListener("abort", () => done.reject(limit.reason));
  try { return await done.promise; } finally { socket.close(); }
}

test("only the paired browser reaches the lane lookup, including when the CLI mints a browser ticket", async () => {
  const requestTicket = async (token: string) => (await (await post("/api/ws-ticket", token)).json()).ticket;
  expect(await ask("", world.launch.token)).toEqual({ type: "error", code: "FORBIDDEN" });
  expect(await ask(await requestTicket(world.launch.token), "")).toEqual({ type: "error", code: "FORBIDDEN" });
  expect(await ask(await requestTicket(await browserToken()), "")).toMatchObject({
    type: "worktree.push.result", requestId: id, result: { state: "refused" },
  });
  expect((await post("/api/ws-ticket", "")).status).toBe(401);
});

test("chat and lane token holders cannot mint a ticket or invoke the push through the agent API", async () => {
  await Bun.$`git -C ${world.root} init -q -b fixture-base && git -C ${world.root} -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=fixture -c user.email=fixture@example.invalid commit --allow-empty -qm initial`.quiet();
  const chat = await world.openChat("Lead");
  await world.say(chat, "Plan the fixture.", "Proceed.");
  await world.setLead(chat, null);
  const cli = world.io(chat);
  const code = await runAgentCli(["lane", "start", "--role", "build", "--message", "Fixture"], cli);
  expect(code).toBe(EXIT.ok);
  const lane = await world.wire(async (_peer, _launch, rows) => rows.find((row) => row.entity === "lane"));
  if (lane?.entity !== "lane") throw new Error("Fixture lane missing");
  for (const owner of [chat, { agentId: lane.value.id, sessionId: lane.value.sessionId }]) {
    const token = await world.token(owner);
    expect((await post("/api/ws-ticket", token)).status).toBe(401);
    expect((await post(AGENT_API_PATH, token, { verb: "worktree.push", args: preview })).status).toBe(400);
  }
});

test("duplicate confirmations share the pending push, and only the owning browser session can cancel it", async () => {
  const directory = join(world.dir, "service");
  await prepareStateDirectory(directory);
  const store = new StateStore(directory);
  const holder = new HolderProjection(store, world.holder);
  const service = new CommandService(store, holder, id);
  const shown = { address: "https://github.com/example/repository.git", host: "github" as const, branch: "lane",
    commit: "a".repeat(40), baseCommit: "b".repeat(40), target: "fixture-base", title: "Fixture", commits: 1,
    files: 1, fileList: [{ path: "fixture.txt", added: 1, deleted: 0 }], added: 1, deleted: 0,
    credentials: [], incomplete: false, hook: false, loginVersion: "d".repeat(64) };
  const start = mock((signal: AbortSignal) => new Promise<PushOutcome>((resolve) => {
    signal.addEventListener("abort", () => resolve({ state: "unknown" }), { once: true });
  }));
  try {
    const lookup = spyOn(service.requests, "existing").mockReturnValueOnce({ number: 42, url: "https://github.com/example/repository/pull/42" });
    const preview = await service["showPushPreview"]({ session: "session", worktreeId: id, laneId: id, value: shown },
      { worktree: { id, projectId: id, root: directory }, projectRoot: directory, gone: new AbortController().signal, description: "" });
    expect(preview).toMatchObject({ state: "preview", existingRequest: { number: 42 } });
    if (preview.state !== "preview") throw new Error("Missing push preview");
    expect(service.requests.existing(shown.address, shown.branch)).toBeUndefined();
    expect(service["pushPreviews"].get(preview.previewId)?.allowCreate).toBe(false);
    lookup.mockRestore();
    const first = service["sharePush"]("remote", "session", "preview-one", shown, false, () => {}, start);
    expect(service.updateBusy).toBe(true);
    const second = service["sharePush"]("remote", "session", "preview-two", shown, false, () => {}, start);
    const wrong = await service["sharePush"]("remote", "session", "preview-two", { ...shown, target: "other" }, false, () => {}, start);
    expect(wrong.state).toBe("refused");
    const changedLogin = { ...shown, loginVersion: "e".repeat(64) };
    expect((await service["sharePush"]("remote", "session", "preview-three", changedLogin, false, () => {}, start)).state).toBe("refused");
    expect((await service["sharePush"]("remote", "session", "preview-four", shown, false, () => {}, start, false)).state).toBe("refused");
    expect(start).toHaveBeenCalledTimes(1);
    service.cancelWorktreePush("other-session", "preview-one");
    expect(start.mock.calls[0]![0].aborted).toBe(false);
    service.cancelWorktreePush("session", "preview-two");
    expect(await Promise.all([first, second])).toEqual([{ state: "unknown" }, { state: "unknown" }]);
    expect(service.updateBusy).toBe(false);
    await service["sharePush"]("remote", "session", "preview-one", shown, false, () => {},
      async () => ({ state: "pushed", request: 12 }));
    await service["sharePush"]("remote", "session", "preview-two", { ...shown, commit: "c".repeat(40) }, false, () => {},
      async () => ({ state: "refused", stale: true }));
    expect(service["pushed"].get("remote")?.outcome).toMatchObject({ stale: true, request: 12 });
  } finally {
    await service.close();
    holder.close();
    store.close();
  }
});
