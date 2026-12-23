// Hard kill: a Lanehouse server in its own process brings a lane report to the state named by argv[4], then the
// process kills itself with SIGKILL: no stop, no shutdown write. lanes-crash.test.ts starts a server on the same state
// directory afterwards. Usage: bun lanes-crash-child.ts <state dir> <project root> <scenario>
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { reserveTestPorts } from "./ports.ts";
import { command } from "./wire-client.ts";

const [dir, root, scenario] = process.argv.slice(2) as [string, string, string];
const world = new LaneWorld();
world.dir = dir;
world.root = root;
world.ports = await reserveTestPorts();
await world.start();

async function lanehouse(chat: Chat, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  if (code !== EXIT.ok) throw new Error(`lanehouse ${args.join(" ")}: ${io.stderr.join("\n")}`);
  return io.stdout.join("\n");
}
const lanes = () => world.wire(async (_peer, _launchId, rows) => rows.flatMap((row) => row.entity === "lane" ? [row.value] : []));
const prompts = async (chat: Chat) => (await world.wire((peer) => world.view(peer, chat))).entries
  .filter(({ role }) => role === "user").map(({ text }) => text);
async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean) {
  for (let i = 0; i < 500; i++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out on ${JSON.stringify(await read())}`);
}
function link(laneId: string) {
  using db = new Database(join(dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ report: string | null; heard: string | null }, [string]>(
    "SELECT report_turn_id AS report, heard_turn_id AS heard FROM agent_links WHERE agent_id = ?").get(laneId)!;
}
async function startLane(caller: Chat, reply: string | undefined, message: string) {
  const before = world.fake.queries.length;
  const id = /^lane ([0-9a-f]{8}) started/u.exec(await lanehouse(caller, "lane", "start", "--role", "build", "--here", "--message", message))![1]!;
  const row = (await lanes()).find((lane) => lane.id.startsWith(id))!;
  const lane = { agentId: row.id, sessionId: row.sessionId };
  await world.fake.liveQuery(before);
  if (reply !== undefined) await world.reply(lane, reply, before);
  return { id, lane, before };
}
async function working(chat: Chat) {
  await world.wire(async (peer, launchId) => {
    const { generation } = await world.view(peer, chat);
    await peer.command({ ...command("chat.send", { ...chat, generation, text: "work on it", effort: "default" }), serverLaunchId: launchId });
  });
  const query = world.queries.get(chat.agentId)!;
  query.echo((await query.nextPrompt())!);
  await until(() => world.wire((peer) => world.view(peer, chat)), ({ turn }) => turn?.outcome === "running" && !!turn.delivered);
}
const reported = (lane: Chat) => until(lanes, (rows) => rows.some((row) => row.id === lane.agentId && row.state === "reported"));
// A report the idle lead gets as a wake, whose turn completes: heard, and saved as heard.
async function heardWake(lead: Chat, id: string, lane: Chat) {
  await until(() => prompts(lead), (all) => all.some((text) => text.includes(`about lane ${id}`)));
  await world.reply(lead, "Seen.");
  await until(() => link(lane.agentId), ({ report, heard }) => !!report && heard === report);
}

const lead = await world.openChat("Lead");
await world.say(lead, "hi");
await world.setLead(lead, null);
const out: Record<string, string> = { lead: lead.agentId, leadSession: lead.sessionId };
if (scenario === "held") {
  const { id, lane, before } = await startLane(lead, undefined, "Count the menus");
  await working(lead);
  await world.reply(lane, "STATUS: DONE held over a crash", before);
  await reported(lane);
  Object.assign(out, { id, lane: lane.agentId });
} else if (scenario === "heard") {
  const { id, lane } = await startLane(lead, "STATUS: DONE heard before a crash", "Count the menus");
  await heardWake(lead, id, lane);
  Object.assign(out, { id, lane: lane.agentId });
} else if (scenario === "same-lane") {
  const { id, lane } = await startLane(lead, "STATUS: DONE same words", "Count the menus");
  await heardWake(lead, id, lane);
  out.first = link(lane.agentId).report!;
  await working(lead);
  await world.say(lane, "go on", "STATUS: DONE same words");
  await until(() => link(lane.agentId), ({ report }) => report !== out.first);
  await reported(lane);
  Object.assign(out, { id, lane: lane.agentId, second: link(lane.agentId).report! });
} else if (scenario === "two-lanes") {
  const a = await startLane(lead, "STATUS: DONE same words", "Lane A");
  await heardWake(lead, a.id, a.lane);
  const b = await startLane(lead, undefined, "Lane B");
  await working(lead);
  await world.reply(b.lane, "STATUS: DONE same words", b.before);
  await reported(b.lane);
  Object.assign(out, { a: a.id, b: b.id, laneA: a.lane.agentId, laneB: b.lane.agentId });
} else throw new Error(`unknown scenario ${scenario}`);
// Let any pass-on this state starts run first, as it would on a live server.
await Bun.sleep(100);
out.sessions = JSON.stringify([...world.queries.values()].map((query) => query.options.sessionId ?? query.options.resume!));
writeFileSync(join(dir, "crash-state.json"), JSON.stringify(out));
process.kill(process.pid, "SIGKILL");
