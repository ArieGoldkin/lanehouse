import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { AGENT_API_PATH } from "../src/lanes/api.ts";
import { runAgentCli, EXIT } from "../src/lanes/cli.ts";
import { PROTOCOL_VERSION, SUBPROTOCOL, type ServerMessage } from "../../../packages/contracts/src/index.ts";
import { LaneWorld } from "./lane-fixture.ts";
import { RequestMerges } from "../src/merge.ts";

let world: LaneWorld;
const id = crypto.randomUUID();
const preview = { type: "worktree.merge", action: "preview", requestId: id, laneId: id, projectId: id, worktreeId: id, number: 42 };
const headers = (token: string) => ({ authorization: "Bearer " + token, origin: new URL(world.launch.url).origin });

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-merge-wire-");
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
    if (result.type === "error" || String(result.type) === "worktree.merge.result") done.resolve(result);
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
    type: "worktree.merge.result", requestId: id, result: { state: "refused" },
  });
  expect((await post("/api/ws-ticket", "")).status).toBe(401);
});

test("chat and lane token holders cannot mint a ticket or invoke a merge through the agent API", async () => {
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
    const deadline = performance.now() + 3_000;
    while (!(await Bun.file(world.tokenFile(owner)).exists()) && performance.now() < deadline) await Bun.sleep(20);
    const token = await world.token(owner);
    expect((await post("/api/ws-ticket", token)).status).toBe(401);
    expect((await post(AGENT_API_PATH, token, { verb: "worktree.merge", args: preview })).status).toBe(400);
  }
});

test("F2/N7: signing out removes the session's preview and keeps another session's preview", async () => {
  const previews: string[] = [];
  let merges: RequestMerges | undefined;
  const run = spyOn(RequestMerges.prototype, "run").mockImplementation(async function (this: RequestMerges, frame, { session }) {
    merges = this;
    const previewId = crypto.randomUUID();
    const shown = { state: "preview" as const, previewId, commit: "a".repeat(40), number: 42,
      url: "https://github.com/example/repository/pull/42", repository: "github.com/example/repository",
      title: "Fixture", target: "main", subject: "Fixture", passed: 1, method: "squash" as const,
      account: "fixture", login: "gh" as const, otherPushLogin: false };
    this["slots"].set(previewId, { shown, session, laneId: frame.laneId, worktreeId: frame.worktreeId, turn: id,
      expires: performance.now() + 300_000, address: "https://github.com/example/repository",
      branch: "fixture", version: "fixture", credential: "fixture-only" });
    previews.push(previewId);
    return shown;
  });
  try {
    const first = await browserToken();
    const second = await browserToken();
    for (const bearer of [first, second]) {
      const { ticket } = await (await post("/api/ws-ticket", bearer)).json();
      expect(await ask(ticket, "")).toMatchObject({ type: "worktree.merge.result", result: { state: "preview" } });
    }
    expect([...merges!["slots"].keys()]).toEqual(previews);
    expect((await post("/api/session/sign-out", first)).status).toBe(204);
    expect([...merges!["slots"].keys()]).toEqual([previews[1]!]);
  } finally { run.mockRestore(); }
});
