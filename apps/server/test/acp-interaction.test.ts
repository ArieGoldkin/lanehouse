import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatView } from "../../../packages/contracts/src/index.ts";
import { permissionReview } from "../src/agents/acp/timeline.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

const cleanup: (() => Promise<void>)[] = [];
const TEST_TIMEOUT_MS = 12_000;
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function fixture(chatWorkspaceGate?: () => Promise<boolean> | boolean) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-acp-interaction-")));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const root = await mkdtemp(join(dir, "project-"));
  const events = join(dir, "requests");
  const control = join(dir, "control");
  const ports = await reserveTestPorts();
  cleanup.push(async () => ports.release());
  const log = async () => (await readFile(events, "utf8")).trim().split("\n");
  const boot = async () => {
    const server = await startServer({ stateDir: join(dir, "state"), webRoot: dir, holder: new FakeHolder(), ...ports.range,
      commands: { claude: new FakeClaude(), chatWorkspaceGate, acpTest: { command: process.execPath, env: {},
        args: ["--no-env-file", join(import.meta.dir, "fake-acp.ts"), "chat", events, join(dir, "history.json"), control] } },
    });
    cleanup.push(() => server.stop());
    const peer = await WireClient.page(server);
    cleanup.push(async () => peer.socket.close());
    const { serverLaunchId } = await peer.open();
    await peer.snapshot();
    const open = async () => {
      const ack = await peer.command(command("session.open", { projectRoot: root, profile: "acp-test", title: "ACP interactions" }));
      expect(ack.status).toBe("applied");
      return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
    };
    const watch = (target: { agentId: string; sessionId: string }) => {
      const watchId = crypto.randomUUID();
      peer.send({ type: "chat.watch", watchId, ...target });
      const until = (check: (view: ChatView) => boolean) => peer.find((frame): frame is ChatView =>
        !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && check(frame));
      const send = (view: ChatView, text: string) => peer.command({
        ...command("chat.send", { ...target, generation: view.generation, text, effort: "default" }), serverLaunchId });
      const decision = (view: ChatView, choice: "allow_once" | "deny") => {
        const ask = view.approvals![0]!;
        return { ...command("approval.decide", { ...target, generation: view.generation, requestId: ask.id,
          revision: ask.revision, decision: choice }), serverLaunchId };
      };
      const decide = (view: ChatView, choice: "allow_once" | "deny", requester = peer) => requester.command(decision(view, choice));
      const queue = (view: ChatView, text: string) => peer.command({ ...command("chat.queue", {
        ...target, generation: view.generation, text, effort: "default" }), serverLaunchId });
      const interrupt = (view: ChatView) => peer.command({ ...command("chat.interrupt", {
        ...target, generation: view.generation, turnId: view.turn!.id }), serverLaunchId });
      const resume = (view: ChatView) => peer.command({ ...command("chat.queue_resume", {
        ...target, itemId: view.queue!.items[0]!.id, effort: "default" }), serverLaunchId });
      return { until, send, decision, decide, queue, interrupt, resume, watchId, target };
    };
    const connect = async (signedIn: boolean) => {
      const other = signedIn ? await WireClient.page(server) : new WireClient(server);
      cleanup.push(async () => other.socket.close());
      await other.open();
      await other.snapshot();
      return other;
    };
    return { open, watch, connect, peer, stop: () => server.stop() };
  };
  return { boot, log, signal: (name: string) => Bun.write(`${control}-${name}`, "go") };
}

test("a signed-in page reviews a real diff, and tool steps retain locations and text", async () => {
  const { boot, log } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), "actions");
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  const card = held.approvals![0]!;
  expect(card).toMatchObject({ reviewable: true, summary: { kind: "file_edit", path: expect.stringContaining("/notes.txt") }, actions: ["allow_once", "deny"] });
  expect(JSON.stringify(card)).not.toContain("allow-private");
  expect((await chat.decide(held, "allow_once", await launch.connect(false))).code).toBe("FORBIDDEN");
  expect((await chat.decide(held, "allow_once")).status).toBe("applied");
  expect((await chat.decide(held, "deny")).code).toBe("STALE_REQUEST");
  const ended = await chat.until(({ turn }) => turn?.outcome === "completed");
  const entry = ended.entries.find(({ approval }) => approval?.requestId === card.id)!;
  expect(entry.tool).toMatchObject({ status: "succeeded" });
  expect(entry.tool?.inputSummary).toContain("notes.txt");
  launch.peer.send({ type: "chat.step.output", watchId: chat.watchId,
    requestId: crypto.randomUUID(), entryId: entry.id });
  const output = await launch.peer.take("chat.step.output.page");
  expect(output).toMatchObject({ state: "ready" });
  for (const text of ["before", "after", "Edited notes"]) expect("text" in output && output.text).toContain(text);
  expect(ended.entries.find(({ tool }) => tool?.name === "Other tool")?.tool).toMatchObject({
    status: "failed", output: expect.stringContaining("unavailable"),
  });
  expect(await log()).toContain("allow-private");
}, TEST_TIMEOUT_MS);

const editCall = { kind: "edit", content: [{ type: "diff", path: "/fixture/notes.txt", oldText: "before\n", newText: "after\n" }] };
const executeInput = { command: "printf notes", cwd: "/fixture" };
test.each([
  ["a different location", { ...editCall, locations: [{ path: "/fixture/other.txt" }] }],
  ["an unknown call field", { ...editCall, extraAction: "outside the diff" }],
  ["unknown execute input", { kind: "execute", rawInput: { ...executeInput, env: { FIXTURE: "value" } } }],
  ["raw input on an edit", { ...editCall, rawInput: executeInput }],
])("a permission review refuses %s", (_name, call) => {
  expect(permissionReview(call, true).body).toMatchObject({ reviewable: false, actions: ["deny"] });
});

test("an execute card shows the earlier command and working folder", async () => {
  const { boot, log } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), "execute");
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  expect(held.approvals![0]).toMatchObject({ reviewable: true, summary: { kind: "command", command: "printf notes",
    cwd: expect.stringContaining("/project-") } });
  expect((await chat.decide(held, "allow_once")).status).toBe("applied");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  expect(await log()).toContain("allow-private");
}, TEST_TIMEOUT_MS);

test("a partial edit request cannot hide earlier execute input", async () => {
  const { boot, log } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), "conflicting edit");
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  expect(held.approvals![0]).toMatchObject({ reviewable: false, actions: ["deny"] });
  expect((await chat.decide(held, "allow_once")).code).toBe("INVALID_COMMAND");
  expect((await chat.decide(held, "deny")).status).toBe("applied");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  expect(await log()).toContain("deny-private");
}, TEST_TIMEOUT_MS);

test("a changed tool cancels its card, and its revised request and reused ID get new cards", async () => {
  const { boot, log, signal } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), "edited request");
  const original = await chat.until(({ approvals }) => !!approvals?.length);
  await signal("change");
  const changed = await chat.until(({ entries }) => entries.some(({ tool }) => tool?.output?.includes("amended")))
    .catch((cause) => { throw new Error("Waiting for the amended tool", { cause }); });
  expect(changed.approvals).toBeUndefined();
  expect((await chat.decide(original, "allow_once")).code).toBe("STALE_REQUEST");

  await signal("retry");
  const revised = await chat.until(({ approvals }) => !!approvals?.length && approvals[0]?.id !== original.approvals![0]?.id)
    .catch((cause) => { throw new Error("Waiting for the revised card", { cause }); });
  expect(revised.approvals![0]).toMatchObject({ entryId: original.approvals![0]!.entryId, reviewable: true,
    summary: { kind: "file_edit", newText: { excerpt: "amended\n" } } });
  expect((await chat.decide(revised, "allow_once")).status).toBe("applied");
  const ended = await chat.until(({ turn }) => turn?.id === original.turn?.id && turn?.outcome === "completed")
    .catch((cause) => { throw new Error("Waiting for the revised turn to finish", { cause }); });

  await chat.send(ended, "execute");
  const later = await chat.until(({ turn, approvals }) => turn?.id !== original.turn?.id && !!approvals?.length)
    .catch((cause) => { throw new Error("Waiting for the later turn's card", { cause }); });
  expect(later.approvals![0]).toMatchObject({ reviewable: true, summary: { kind: "command" } });
  expect(later.approvals![0]?.entryId).not.toBe(revised.approvals![0]?.entryId);
  expect(later.approvals![0]?.id).not.toBe(revised.approvals![0]?.id);
  expect((await chat.decide(later, "deny")).status).toBe("applied");
  await chat.until(({ turn }) => turn?.id === later.turn?.id && turn?.outcome === "completed");
  expect((await log()).filter((event) => event === "allow-private")).toHaveLength(1);
}, TEST_TIMEOUT_MS);

test.each(["foreign request", "duplicate options", "request after Stop"])("cancels %s without offering a card", async (text) => {
  const { boot, log } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), text);
  if (text === "request after Stop") {
    const working = await chat.until(({ turn }) => turn?.delivered === true);
    expect((await chat.interrupt(working)).status).toBe("applied");
  }
  const ended = await chat.until(({ turn, approvals }) => !!approvals?.length || turn?.outcome === (text === "request after Stop" ? "cancelled" : "completed"));
  expect(ended.approvals).toBeUndefined();
  expect(ended.entries.some(({ approval }) => approval !== undefined)).toBe(false);
  expect(await log()).toContain("probe:cancelled");
}, TEST_TIMEOUT_MS);

test("a page that disconnects during verification cannot answer its permission card", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  let hold = false;
  const { boot, log } = await fixture(() => {
    if (!hold) return true;
    entered.resolve();
    return release.promise;
  });
  const launch = await boot();
  const departing = await launch.connect(true);
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), "execute");
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  const choice = chat.decision(held, "allow_once");
  hold = true;
  departing.send(choice);
  try {
    await entered.promise;
    departing.socket.close();
    await departing.closed.promise;
  } finally {
    hold = false;
    release.resolve(true);
  }
  expect(await settle(launch.peer, choice.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
  expect((await chat.decide(held, "deny")).status).toBe("applied");
  await chat.until(({ turn }) => turn?.outcome === "completed");
  expect(await log()).not.toContain("allow-private");
}, TEST_TIMEOUT_MS);

test.each(["unclear", "ambiguous", "fail", "exit on deny"])("%s has safe decisions and pauses work on failure", async (text) => {
  const { boot, log } = await fixture();
  const launch = await boot();
  const chat = launch.watch(await launch.open());
  await chat.send(await chat.until(({ state }) => state === "ready"), text);
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  const denyOnly = text === "unclear" || text === "ambiguous";
  if (denyOnly) {
    expect(held.approvals![0]).toMatchObject({ reviewable: false, actions: ["deny"], reason: expect.any(String) });
    expect((await chat.decide(held, "allow_once")).code).toBe("INVALID_COMMAND");
  } else expect((await chat.queue(held, "waiting")).status).toBe("applied");
  expect((await chat.decide(held, "deny")).status).toBe("applied");
  const ended = await chat.until(({ turn }) => turn?.outcome === (denyOnly ? "completed" : "failed"));
  if (!denyOnly) expect(ended.queue).toMatchObject({ paused: true, items: [{ preview: "waiting" }] });
  expect(await log()).toContain("deny-private");
  expect((await log()).filter((method) => method === "session/prompt")).toHaveLength(1);
}, TEST_TIMEOUT_MS);

test.each(["stop", "slow stop", "ignore stop"])("%s cancels the card and holds the queue for explicit resume", async (text) => {
  const { boot, log } = await fixture();
  const first = await boot();
  const target = await first.open();
  const chat = first.watch(target);
  await chat.send(await chat.until(({ state }) => state === "ready"), text);
  const held = await chat.until(({ approvals }) => !!approvals?.length);
  for (const message of ["one", "two"]) expect((await chat.queue(held, message)).status).toBe("applied");
  expect((await chat.interrupt(held)).status).toBe("applied");
  const stopped = await chat.until(({ turn }) => turn?.outcome === "cancelled");
  expect(stopped.approvals).toBeUndefined();
  expect(stopped.entries.some(({ approval }) => approval?.state === "cancelled")).toBe(true);
  expect(stopped.entries.some(({ text }) => text === "late text")).toBe(false);
  expect(stopped.queue).toMatchObject({ paused: true, items: [{ preview: "one" }, { preview: "two" }] });
  expect((await log()).slice(-2)).toEqual(["session/cancel", "answer"]);
  if (text === "ignore stop") {
    expect(stopped.entries.some(({ text }) => text.includes("did not answer Stop"))).toBe(true);
    await first.stop();
    const prior = await log();
    const next = await boot();
    expect(await log()).toEqual(prior);
    const reopened = next.watch(target);
    const ready = await reopened.until(({ state }) => state === "ready");
    expect(ready.approvals).toBeUndefined();
    expect(ready.entries.find(({ tool }) => !!tool)?.tool?.status).toBe("ended");
    expect(ready.queue?.paused).toBe(true);
    expect((await log()).filter((method) => method === "session/prompt")).toHaveLength(1);
    expect((await reopened.resume(ready)).status).toBe("applied");
    await reopened.until(({ entries, queue }) => !queue && entries.some(({ text }) => text === "two"));
    expect((await log()).filter((method) => method === "session/load")).toHaveLength(1);
  } else {
    expect(stopped.entries.some(({ text }) => text.includes("did not answer Stop"))).toBe(false);
    expect((await chat.resume(stopped)).status).toBe("applied");
    await chat.until(({ entries, queue }) => !queue && entries.some(({ text }) => text === "two"));
    expect((await log()).filter((method) => method === "initialize")).toHaveLength(1);
  }
  expect((await log()).filter((method) => method === "session/new")).toHaveLength(1);
}, TEST_TIMEOUT_MS);
