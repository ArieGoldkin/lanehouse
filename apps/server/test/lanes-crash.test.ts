import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command } from "./wire-client.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { reserveTestPorts } from "./ports.ts";

// Hard kill: lanes-crash-child.ts runs a server in its own process and kills it with SIGKILL once a lane report is
// in the state a scenario names. A server started here on the same state directory is the restart after the crash.
setDefaultTimeout(60_000);
let world: LaneWorld | undefined;
afterEach(async () => {
  await world?.tearDown();
  world = undefined;
});

type State = { lead: string; leadSession: string; sessions: string; [key: string]: string };

async function crash(scenario: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-lanes-crash-")));
  const root = await mkdtemp(join(dir, "project-"));
  // Only what the child needs: no inherited secrets.
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? tmpdir() };
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.LANEHOUSE_TEST_PORT_RANGE) env.LANEHOUSE_TEST_PORT_RANGE = process.env.LANEHOUSE_TEST_PORT_RANGE;
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "lanes-crash-child.ts"), dir, root, scenario],
    { env, stdout: "pipe", stderr: "pipe" });
  const [stderr] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ signal: child.signalCode, stderr: child.signalCode === "SIGKILL" ? "" : stderr }).toEqual({ signal: "SIGKILL", stderr: "" });
  const state = JSON.parse(await readFile(join(dir, "crash-state.json"), "utf8")) as State;
  // The restart: a new server on the crashed state, with each chat's conversation as the CLI saved it.
  const next = world = new LaneWorld();
  next.dir = dir;
  next.root = root;
  next.ports = await reserveTestPorts();
  for (const session of JSON.parse(state.sessions) as string[]) next.fake.save(session, root, []);
  await next.start();
  expect(next.fake.queries).toHaveLength(0);
  return { world: next, state, lead: { agentId: state.lead, sessionId: state.leadSession } as Chat };
}

const view = (chat: Chat) => world!.wire((peer) => world!.view(peer, chat));
const prompts = async (chat: Chat) => (await view(chat)).entries.filter(({ role }) => role === "user").map(({ text }) => text);
const reportsAbout = async (chat: Chat, id: string) => (await prompts(chat)).filter((text) => text.includes(`about lane ${id}`));
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out on ${JSON.stringify(await read())}`);
}
// The user writes in the lead after the restart; its turn completes, and a report may start the next one.
async function talk(chat: Chat, text: string) {
  const opened = world!.fake.queries.length;
  await world!.wire(async (peer, launchId) => {
    const { generation } = await world!.view(peer, chat);
    const ack = await peer.command({ ...command("chat.send", { ...chat, generation, text, effort: "default" }), serverLaunchId: launchId });
    expect(ack.status).toBe("accepted");
  });
  await world!.reply(chat, "ok", opened);
  await until(() => prompts(chat), (all) => all.includes(text));
}
// The reports the lead gets after the restart, once each has had its time; each one's turn is played to completion.
async function reportsAfter(lead: Chat, id: string, expected: number) {
  if (expected) await until(() => reportsAbout(lead, id), (all) => all.length >= expected);
  for (const _ of await reportsAbout(lead, id)) {
    await world!.reply(lead, "Seen.");
    await until(() => view(lead), ({ turn }) => turn?.outcome === "completed");
  }
  await Bun.sleep(250);
  return reportsAbout(lead, id);
}
function link(laneId: string) {
  using db = new Database(join(world!.dir, "lanehouse.sqlite"), { readonly: true });
  return db.query<{ report: string | null; heard: string | null }, [string]>(
    "SELECT report_turn_id AS report, heard_turn_id AS heard FROM agent_links WHERE agent_id = ?").get(laneId)!;
}

test("hard kill: a report held for a working lead when the server is killed reaches it once after the restart", async () => {
  const { state, lead } = await crash("held");
  expect((await view(lead)).restart).toMatchObject({ cut: expect.any(String), reports: expect.any(String) });
  await talk(lead, "hello after the crash");
  const reports = await reportsAfter(lead, state.id!, 1);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toContain("STATUS: DONE held over a crash");
  expect(link(state.lane!)).toEqual({ report: link(state.lane!).report, heard: link(state.lane!).report });
});

test("hard kill: a report the lead heard before the kill is not sent again", async () => {
  const { state, lead } = await crash("heard");
  await talk(lead, "hello after the crash");
  expect(await reportsAfter(lead, state.id!, 0)).toEqual([]);
});

test("hard kill: the same words from the same lane in a later turn are sent once; the heard one is not replayed", async () => {
  const { state, lead } = await crash("same-lane");
  expect(link(state.lane!)).toEqual({ report: state.second!, heard: state.first! });
  await talk(lead, "hello after the crash");
  const reports = await reportsAfter(lead, state.id!, 1);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toContain("STATUS: DONE same words");
  expect(link(state.lane!)).toEqual({ report: state.second!, heard: state.second! });
});

test("hard kill: the same words from two lanes: only the unheard lane's report is sent", async () => {
  const { state, lead } = await crash("two-lanes");
  await talk(lead, "hello after the crash");
  expect(await reportsAfter(lead, state.b!, 1)).toHaveLength(1);
  expect(await reportsAbout(lead, state.a!)).toEqual([]);
  expect(link(state.laneA!).heard).toBe(link(state.laneA!).report);
  expect(link(state.laneB!).heard).toBe(link(state.laneB!).report);
});
