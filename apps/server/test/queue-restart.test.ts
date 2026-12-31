import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import type { Ready, Step } from "./queue-restart-server.ts";
import { command, WireClient } from "./wire-client.ts";

// Queued messages survive a restart: each is afterwards in the queue once or in the conversation once, the queue is
// paused, and nothing is sent until the user presses Resume queue.

type View = Extract<ServerMessage, { type: "chat.view" }>;
type Chat = Ready["chat"];
let dir: string;
let root: string;
let ports: PortLease;
let fake: FakeClaude;
let launch: Awaited<ReturnType<typeof startServer>> | undefined;
let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
const peers = new Set<WireClient>();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-queue-restart-")));
  root = await mkdtemp(join(dir, "project-"));
  ports = await reserveTestPorts();
  fake = new FakeClaude();
});

afterEach(async () => {
  for (const peer of peers) peer.socket.close();
  peers.clear();
  await launch?.stop();
  launch = undefined;
  child?.kill("SIGKILL");
  await child?.exited;
  child = undefined;
  ports.release();
  await rm(dir, { recursive: true, force: true });
});

async function start() {
  launch = await startServer({
    stateDir: dir, webRoot: dir, holder: new FakeHolder(), ...ports.range,
    commands: { claude: fake, chatClock: new FakeClock(), workspaceAllowed: () => true },
  });
}

// Runs a server in a child process up to `step` and ends it with `signal`.
async function endedAt(step: Step, signal: "SIGTERM" | "SIGKILL", second = "B\n\nwith two lines", third = "C") {
  child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "queue-restart-server.ts"),
    dir, root, String(ports.range.portBase), step, second, third], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  let line = "";
  const output = child.stdout.getReader();
  while (!line.includes("\n")) {
    const { value, done } = await output.read();
    if (done) throw new Error("The child server ended early");
    line += Buffer.from(value).toString();
  }
  const ready = JSON.parse(line) as Ready;
  child.kill(signal);
  await child.exited;
  return ready;
}

function saved(ready: Ready, prompts = ready.prompts): SessionMessage[] {
  return prompts.map(({ uuid, text }) => ({ type: "user", uuid, session_id: ready.nativeId,
    message: { role: "user", content: text }, parent_tool_use_id: null, parent_agent_id: null }) as SessionMessage);
}

function rows() {
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ text: string; effort: string; turn: string | null; unconfirmed: number }, []>(
    "SELECT text, effort, turn_id AS turn, unconfirmed FROM protocol_chat_queue ORDER BY agent_id, position").all();
}

async function connect() {
  const peer = new WireClient(launch!, true, 4000);
  peers.add(peer);
  const { serverLaunchId } = await peer.open();
  await peer.snapshot();
  return { peer, serverLaunchId };
}

async function openChat(): Promise<Chat> {
  const { peer } = await connect();
  const ack = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title: "Queue chat" }));
  return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
}

async function tab(chat: Chat) {
  const { peer, serverLaunchId } = await connect();
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...chat, watchId });
  const until = (predicate: (view: View) => boolean) => peer.find((frame): frame is View =>
    !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && predicate(frame));
  const view = await until((frame) => frame.state !== "loading");
  const run = <Op extends "chat.send" | "chat.queue" | "chat.queue_remove" | "chat.queue_resume">(op: Op,
    args: Parameters<typeof command<Op>>[1]) => peer.command({ ...command(op, args), serverLaunchId });
  return { peer, view, until, run,
    send: (text: string) => run("chat.send", { ...chat, generation: view.generation, text, effort: "default" }),
    queue: (text: string) => run("chat.queue", { ...chat, generation: view.generation, text, effort: "default" }),
    resume: (itemId: string, effort: "default" | "high" = "default") => run("chat.queue_resume", { ...chat, itemId, effort }) };
}

const shown = (view: View) => view.queue?.items.map(({ preview, unconfirmed }) => preview + (unconfirmed ? " (may have been sent)" : ""));

const steps: { step: Step; queue: string[]; head: string }[] = [
  { step: "waiting", queue: ["B with two lines", "C"], head: "B\n\nwith two lines" },
  { step: "started", queue: ["B with two lines (may have been sent)", "C"], head: "B\n\nwith two lines" },
  { step: "handed", queue: ["B with two lines (may have been sent)", "C"], head: "B\n\nwith two lines" },
  { step: "delivered", queue: ["C"], head: "C" },
  { step: "back", queue: ["B with two lines", "C"], head: "B\n\nwith two lines" },
];
for (const signal of ["SIGTERM", "SIGKILL"] as const) {
  for (const { step, queue, head } of steps) {
    test(`${signal} while the second message is ${step}: every message is kept once, paused, and only Resume sends it`, async () => {
      const ready = await endedAt(step, signal);
      // The agent saved the first prompt, and the second only when the model had it.
      fake.save(ready.nativeId, root, saved(ready, step === "delivered" ? ready.prompts : ready.prompts.slice(0, 1)));
      await start();
      const page = await tab(ready.chat);
      expect(shown(page.view)).toEqual(queue);
      expect(page.view.queue!.paused).toBe(true);
      const activity = await page.peer.find((frame): frame is Extract<ServerMessage, { type: "chat.activity" }> =>
        !(frame instanceof Uint8Array) && frame.type === "chat.activity");
      expect(activity).toMatchObject({ paused: [ready.chat.agentId], active: [] });
      expect(fake.queries).toHaveLength(0);

      expect((await page.resume(page.view.queue!.items[0]!.id)).status).toBe("applied");
      const query = await fake.liveQuery(0);
      query.init();
      const prompt = (await query.nextPrompt())!;
      expect(prompt.message.content).toBe(head);
      query.echo(prompt);
      await page.until((view) => !!view.turn?.delivered && (view.queue?.items.length ?? 0) === queue.length - 1);
      expect(rows().map(({ text }) => text)).toEqual(queue.length === 2 ? ["C"] : []);
    });
  }
}

test("a message the agent saved before the kill is recognised by its own id, not its text: its twin stays queued", async () => {
  const ready = await endedAt("handed", "SIGKILL", "same words", "same words");
  fake.save(ready.nativeId, root, saved(ready));
  await start();
  const page = await tab(ready.chat);
  expect(shown(page.view)).toEqual(["same words"]);
  expect(rows()).toEqual([{ text: "same words", effort: "default", turn: null, unconfirmed: 0 }]);
});

test("the same words under another id in the saved conversation prove nothing: the message is kept, marked", async () => {
  const ready = await endedAt("handed", "SIGKILL", "same words", "C");
  const [first, second] = ready.prompts;
  fake.save(ready.nativeId, root, saved(ready, [first!, { ...second!, uuid: crypto.randomUUID() }]));
  await start();
  expect(shown((await tab(ready.chat)).view)).toEqual(["same words (may have been sent)", "C"]);
});

test("a saved conversation that cannot be read keeps the message, marked, also over one more restart", async () => {
  const ready = await endedAt("handed", "SIGKILL");
  fake.save(ready.nativeId, root, saved(ready));
  const { info } = fake.history;
  fake.history.info = async () => { throw new Error("unreadable"); };
  await start();
  expect(rows().map(({ turn, unconfirmed }) => ({ turn, unconfirmed }))).toEqual([
    { turn: null, unconfirmed: 1 }, { turn: null, unconfirmed: 0 }]);
  await launch!.stop();
  fake.history.info = info;
  await start();
  expect(shown((await tab(ready.chat)).view)).toEqual(["B with two lines (may have been sent)", "C"]);
});

test("a message leaves the table exactly when it leaves the queue: removed, and Resume keeps its new effort", async () => {
  await start();
  const chat = await openChat();
  const page = await tab(chat);
  await page.send("A");
  const query = await fake.liveQuery(0);
  query.init();
  query.echo((await query.nextPrompt())!);
  await page.until((view) => !!view.turn?.delivered);
  const b = await page.queue("B");
  await page.queue("C");
  expect(rows().map(({ text }) => text)).toEqual(["B", "C"]);
  expect((await page.run("chat.queue_remove", { ...chat, itemId: b.result!.entryId! })).status).toBe("applied");
  expect(rows().map(({ text }) => text)).toEqual(["C"]);

  await launch!.stop();
  fake.save(query.options.sessionId!, root, []);
  await start();
  const after = await tab(chat);
  await after.send("typed");
  await after.until((view) => view.turn?.outcome === "running");
  expect((await after.resume(after.view.queue!.items[0]!.id, "high")).status).toBe("applied");
  expect(rows()).toEqual([{ text: "C", effort: "high", turn: null, unconfirmed: 0 }]);
});

test("a chat that is closed or gone leaves no rows", async () => {
  const ready = await endedAt("waiting", "SIGKILL");
  const path = join(dir, "lanehouse.sqlite");
  // Closed with rows left, which only a crash or an older state can leave.
  using db = new Database(path);
  db.exec("PRAGMA foreign_keys=ON");
  db.run("UPDATE sessions SET closed_at = ? WHERE id = ?", [new Date().toISOString(), ready.chat.sessionId]);
  await start();
  expect(rows()).toEqual([]);
  await launch!.stop();
  launch = undefined;
  db.run("INSERT INTO protocol_chat_queue (agent_id, position, id, text, effort, approvals, unconfirmed) VALUES (?, 0, 'x', 'x', 'default', 0, 0)",
    [ready.chat.agentId]);
  db.run("DELETE FROM sessions WHERE id = ?", [ready.chat.sessionId]);
  expect(rows()).toEqual([]);
});

test("a write the database refuses leaves the queue and its rows as they were", async () => {
  await start();
  const chat = await openChat();
  const page = await tab(chat);
  await page.send("A");
  const query = await fake.liveQuery(0);
  query.init();
  query.echo((await query.nextPrompt())!);
  await page.until((view) => !!view.turn?.delivered);
  const b = await page.queue("B");
  await page.queue("C");
  using db = new Database(join(dir, "lanehouse.sqlite"));
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON protocol_chat_queue BEGIN SELECT RAISE(ABORT, 'refused'); END");
  expect((await page.queue("D")).status).toBe("outcome_unknown");
  expect((await page.run("chat.queue_remove", { ...chat, itemId: b.result!.entryId! })).status).toBe("outcome_unknown");
  // Another page reads what the server holds in memory.
  expect(shown((await tab(chat)).view)).toEqual(["B", "C"]);
  expect(rows().map(({ text }) => text)).toEqual(["B", "C"]);

  db.exec("DROP TRIGGER refuse");
  expect((await page.run("chat.queue_remove", { ...chat, itemId: b.result!.entryId! })).status).toBe("applied");
  expect(shown((await tab(chat)).view)).toEqual(["C"]);
  expect(rows().map(({ text }) => text)).toEqual(["C"]);
});
