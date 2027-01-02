import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { AppServer } from "../src/agents/codex/app-server.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { CommandService } from "../src/commands.ts";
import { AgentIdentities } from "../src/lanes/identity.ts";
import { StateStore } from "../src/store.ts";
import { LaneService } from "../src/lanes/service.ts";
import { fakeRecords } from "./fake-app-server-log.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command, WireClient } from "./wire-client.ts";

// A Codex lane is a Codex chat, on the fake app server.
let world: LaneWorld;
beforeEach(async () => {
  world = new LaneWorld();
  world.updateEnabled = true;
  await world.setUp("lanehouse-codex-lanes-");
});
afterEach(async () => { await world.tearDown(); });

async function lanehouse(chat: Chat | undefined, ...args: string[]) {
  const io = world.io(chat);
  const code = await runAgentCli(args, io);
  return { code, out: io.stdout.join("\n"), err: io.stderr.join("\n") };
}

async function leadChat() {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  return lead;
}

test("the updater refuses while a CLI lane is checking its Codex account before its first turn", async () => {
  const lead = await leadChat();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  const account = spyOn(CommandService.prototype, "codexLaneSignedOut").mockImplementation(() => {
    entered.resolve();
    return resume.promise;
  });
  const pending = lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "work");
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("Lane never reached account check"); })]);
    const response = await fetch(new URL("/api/update", world.launch.url), { method: "POST", headers: {
      authorization: `Bearer ${world.launch.token}`, "x-lanehouse-checkout": encodeURIComponent(world.root),
    } });
    expect(response.status).toBe(409);
  } finally {
    resume.resolve(false);
    await pending;
    account.mockRestore();
  }
}, 15_000);

test("a signed-out Codex lane tells its lead how to sign in before it starts", async () => {
  const lead = await leadChat();
  const state = join(world.dir, "fake-codex-state.json");
  await writeFile(`${state}.account`, JSON.stringify({ result: { account: null, requiresOpenaiAuth: true } }));
  const reply = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "work");
  expect(reply.code).not.toBe(EXIT.ok);
  expect(reply.err.trim().split("\n")).toEqual([expect.stringContaining("codex login")]);
  expect(fakeRecords(state, "start")).toHaveLength(0);
});

test("a Codex lane starts when its account check does not answer", async () => {
  const lead = await leadChat();
  const state = join(world.dir, "fake-codex-state.json");
  await writeFile(`${state}.account`, JSON.stringify({ silent: true }));
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "work");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  expect((await lanehouse(lead, "lane", "wait", lane, "--timeout", "10")).out).toContain("DONE");
});

test("sign-out removes only the new worktree for a refused Codex lane", async () => {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const lead = await leadChat();
  const worktrees = () => Bun.$`git -C ${world.root} worktree list --porcelain`.text();
  const before = await worktrees();
  await writeFile(join(world.dir, "fake-codex-state.json.account"), JSON.stringify({ result: { account: null, requiresOpenaiAuth: true } }));
  const refused = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "work");
  expect(refused.err).toContain("codex login");
  expect(await worktrees()).toBe(before);
}, 15_000);

test("lane start --agent codex starts a Codex chat lane, and its turn end reports the STATUS word", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "do it");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  expect(started.out).toContain("(build, codex)");
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  const waited = await lanehouse(lead, "lane", "wait", lane, "--timeout", "20");
  expect(waited.out).toContain("DONE");
  const read = await lanehouse(lead, "lane", "read", lane);
  expect(read.out).toContain("Reply to do it");
});

test("a Codex lane takes --effort; an unknown --model is refused once Codex's list is known", async () => {
  const lead = await leadChat();
  const first = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--effort", "low", "--message", "go");
  expect(first).toMatchObject({ code: EXIT.ok, err: "" });
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(first.out)![1]!, "--timeout", "20");
  const refused = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--model", "gpt-nope", "--message", "go");
  expect(refused.code).not.toBe(EXIT.ok);
  expect(refused.err).toContain("--model gpt-nope is not in Codex's model list (gpt-a)");
});

test.each(["ultra", "persistent"])("a Codex lane sends --effort %s unchanged and refuses it for a model without it", async (effort) => {
  const supportedReasoningEfforts = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
    .map((reasoningEffort) => ({ reasoningEffort }));
  await writeFile(join(world.dir, "codex-models.json"), JSON.stringify([
    { id: "gpt-a", displayName: "GPT A", isDefault: true, supportedReasoningEfforts },
    { id: "gpt-b", displayName: "GPT B", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
  ]));
  const lead = await leadChat();
  const start = (model: string) => lanehouse(lead, "lane", "start", "--role", "build", "--here",
    "--agent", "codex", "--model", model, "--effort", effort, "--message", "go");
  const started = await start("gpt-a");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  expect((await lanehouse(lead, "lane", "wait", lane, "--timeout", "20")).out).toContain("DONE");
  expect(fakeRecords(join(world.dir, "fake-codex-state.json"), "model").at(-1)).toEqual({ model: "gpt-a", effort });
  const refused = await start("gpt-b");
  expect(refused.code).not.toBe(EXIT.ok);
  expect(refused.err).toContain(`GPT B does not take --effort ${effort} (it takes low)`);
});

test("a Codex lane keeps sending its saved effort after a late model list arrives", async () => {
  const list = Promise.withResolvers<void>();
  const request = AppServer.prototype.request;
  const delayed = spyOn(AppServer.prototype, "request").mockImplementation(async function<T>(
    this: AppServer, method: string, params: unknown, timeoutMs?: number,
  ): Promise<T> {
    if (method === "model/list") await list.promise;
    return request.call(this, method, params, timeoutMs) as Promise<T>;
  });
  try {
    const lead = await leadChat();
    const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex",
      "--model", "gpt-a", "--effort", "persistent", "--message", "first");
    expect(started).toMatchObject({ code: EXIT.ok, err: "" });
    const lane = /lane (\S+) started/u.exec(started.out)![1]!;
    const wait = () => lanehouse(lead, "lane", "wait", lane, "--timeout", "10");
    expect((await wait()).out).toContain("DONE");
    await world.wire(async (peer) => {
      list.resolve();
      const profile = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.profiles" }> =>
        !(frame instanceof Uint8Array) && frame.type === "chat.profiles" && frame.chatProfiles.some(({ models }) => !!models));
      expect(profile.chatProfiles.find(({ id }) => id === "codex-chat")?.models?.find(({ id }) => id === "gpt-a")?.effortLevels)
        .toEqual(["low", "ultra", "max"]);
    });
    expect((await lanehouse(lead, "lane", "send", lane, "second")).code).toBe(EXIT.ok);
    expect((await wait()).out).toContain("DONE");
    expect(fakeRecords(join(world.dir, "fake-codex-state.json"), "model")).toEqual([
      { model: "gpt-a", effort: "persistent" }, { model: "gpt-a", effort: "persistent" },
    ]);
  } finally {
    list.resolve();
    delayed.mockRestore();
  }
});

test("a Codex lane starts in a new worktree, the default", async () => {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "do it");
  expect(started).toMatchObject({ code: EXIT.ok, err: "" });
  expect(started.out).toMatch(/worktree: .*worktrees/u);
  const waited = await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(started.out)![1]!, "--timeout", "20");
  expect(waited.out).toContain("DONE");
}, 20_000);

test("lane read names a Codex lane codex, as lane start does", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "check", "--here", "--agent", "codex", "--message", "do it");
  expect(started.out).toContain("(check, codex)");
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  await lanehouse(lead, "lane", "wait", lane, "--timeout", "20");
  expect((await lanehouse(lead, "lane", "read", lane)).out).toContain(`lane: ${lane} (check, codex)`);
});

test.each(["matching", "different"] as const)("a Codex lane hides the program input for a %s session", async (session) => {
  const lead = await leadChat();
  const marker = "program-input-secret";
  const steps = [
    { request: { kind: "command", command: "printf scoped-command", cwd: "/example/other",
      reason: "Review the command " + "x".repeat(600), additionalPermissions: { network: { enabled: true }, fileSystem: { write: ["/example/out"] } } } },
    { item: { type: "commandExecution", id: "exec-review", command: "read -r password",
      status: "inProgress", processId: "68296" },
      request: { kind: "writeStdin", approvalId: "input-1",
        cwd: "/example/program", reason: "hidden-input-reason",
        additionalPermissions: { fileSystem: { read: ["/example/program-data"] }, network: { enabled: true } },
        command: `write_stdin --session-id ${session === "matching" ? "68296" : "23901"} '${marker}'` } },
  ];
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message",
    "Review fixture " + JSON.stringify(steps));
  expect(started.code).toBe(EXIT.ok);
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  const child = await world.wire(async (_peer, _launch, rows) => {
    const row = rows.find((row) => row.entity === "lane" && row.value.id.startsWith(lane));
    if (row?.entity !== "lane") throw new Error("Lane missing");
    return { agentId: row.value.id, sessionId: row.value.sessionId };
  });
  const first = await lanehouse(lead, "lane", "wait", lane, "--timeout", "8");
  expect(first.code).toBe(EXIT.ok);
  await world.wire(async (peer, serverLaunchId) => {
    const frame = await world.view(peer, child);
    const card = frame.approvals![0]!;
    const receipt = await peer.command({ ...command("approval.decide", { ...child, generation: frame.generation,
      requestId: card.id, revision: card.revision, decision: "deny" }), serverLaunchId });
    expect(receipt.status).toBe("applied");
    await peer.find((message): message is Extract<ServerMessage, { type: "chat.view" }> =>
      !(message instanceof Uint8Array) && message.type === "chat.view" && message.approvals?.[0]?.tool === "Program input");
  });
  const input = await lanehouse(lead, "lane", "read", lane);
  expect(input.out).not.toContain(marker);
  expect(input.out).not.toContain("write_stdin");
  expect(input.out).toContain("Program input");
  if (session === "matching") {
    expect(input.out).toContain("read -r password");
    expect(input.out).toContain("Folder: /example/program");
    expect(input.out).toContain("Extra permissions: read /example/program-data");
    expect(input.out).toContain("Extra permissions: network");
  } else {
    expect(input.out).not.toContain("read -r password");
    expect(input.out).toContain("Program command unavailable");
  }
  expect(input.out).toContain("input not shown");
  expect(input.out).toContain("Reason not shown");
  expect(input.out).not.toContain("hidden-input-reason");
  for (const part of ["kind not given", "printf scoped-command", "/example/other", "Review the command", "network", "/example/out"]) {
    expect(first.out).toContain(part);
  }
});

test.each(["unknown", "missing"] as const)("a Codex command request with %s kind hides its contents", async (kind) => {
  const lead = await leadChat();
  const marker = "ambiguous-input-marker";
  const request = { ...(kind === "unknown" && { kind: "futureInput" }), command: `write_stdin --session-id 68296 '${marker}'` };
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message",
    "Review fixture " + JSON.stringify([{ request }]));
  expect(started.code).toBe(EXIT.ok);
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  for (const result of [await lanehouse(lead, "lane", "wait", lane, "--timeout", "8"), await lanehouse(lead, "lane", "read", lane)]) {
    expect(result.code).toBe(EXIT.ok);
    expect(result.out).not.toContain(marker);
    expect(result.out).toContain("Command not shown");
  }
});

test("a shortened Codex reason says which text was cut", async () => {
  const lead = await leadChat();
  const request = { kind: "command", command: "printf sample", reason: "r".repeat(512) + "hidden-reason-tail" };
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message",
    "Review fixture " + JSON.stringify([{ request }]));
  expect(started.code).toBe(EXIT.ok);
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  const { out } = await lanehouse(lead, "lane", "wait", lane, "--timeout", "8");
  expect(out).toContain("Reason: " + "r".repeat(512));
  expect(out).toContain("Reason shortened");
  expect(out).not.toContain("hidden-reason-tail");
});

test("a Codex lane starts in its lead's chat mode", async () => {
  const lead = await leadChat();
  const configured = await world.wire(async (peer, launchId) => {
    const view = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: view.generation, mode: "plan" }), serverLaunchId: launchId });
  });
  expect(configured).toMatchObject({ status: "applied" });
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  const rows = await world.wire(async (_peer, _launchId, rows) => rows);
  const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(lane))!;
  const session = rows.find((row) => row.entity === "session" && row.value.id === (agent.value as { sessionId: string }).sessionId)!;
  expect((session.value as { chatSettings?: object }).chatSettings).toMatchObject({ mode: "plan" });
});

// A lane's saved chat settings, read over the wire.
async function laneSettings(out: string) {
  const lane = /lane (\S+) started/u.exec(out)![1]!;
  const rows = await world.wire(async (_peer, _launchId, rows) => rows);
  const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(lane))!;
  const session = rows.find((row) => row.entity === "session" && row.value.id === (agent.value as { sessionId: string }).sessionId)!;
  return (session.value as { chatSettings?: { mode?: string } }).chatSettings;
}

async function restartLead(lead: Chat, update?: () => void) {
  world.fake.save(world.queries.get(lead.agentId)!.options.sessionId!, world.root, []);
  world.queries.clear();
  await world.launch.stop();
  update?.();
  await world.start();
  if (update) await leadModels(lead);
  await world.say(lead, "Continue with the lanes.");
}

// The lead's saved settings, written while the server is stopped.
async function setLeadMode(lead: Chat, mode: string, model: string) {
  await restartLead(lead, () => {
    using db = new Database(join(world.dir, "lanehouse.sqlite"));
    expect(db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings', json(?)) WHERE id = ?",
      [JSON.stringify({ mode, model }), lead.sessionId]).changes).toBe(1);
  });
}

// The fake Claude lists one model that takes Auto and one that does not; the lead's view has the list once watched.
function offerModels() {
  world.fake.onProbe = (query) => {
    query.initializationResult = async () => ({
      commands: [], models: [], agents: [], output_style: "default", available_output_styles: [], account: {},
    });
    Object.assign(query, { supportedModels: async () => [
      { value: "opus", displayName: "Opus", description: "", supportsAutoMode: true },
      { value: "haiku", displayName: "Haiku", description: "", supportsAutoMode: false },
    ] });
  };
}

async function leadModels(lead: Chat) {
  await world.wire(async (peer) => {
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", ...lead, watchId });
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array)
      && frame.type === "chat.view" && frame.watchId === watchId && !!frame.availableModels?.length);
  });
}

test("a saved Auto on a lead whose model does not take Auto starts the Codex lane in Ask, as the lead's view shows", async () => {
  offerModels();
  const lead = await leadChat();
  await setLeadMode(lead, "auto", "haiku");
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "hi");
  expect(started.code).toBe(EXIT.ok);
  expect(await laneSettings(started.out)).toMatchObject({ mode: "default" });
});

// A Codex lane's turns name its app server's Lanehouse profile (ids differ per app server).

// The fake app server gives every chat one thread, so each of these tests runs one Codex lane.
async function laneTurn(mode: string, model: string) {
  offerModels();
  const lead = await leadChat();
  await setLeadMode(lead, mode, model);
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
  const settings = await laneSettings(started.out);
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(started.out)![1]!, "--timeout", "20");
  // The fake's record of the turn can land a moment after the lane reports.
  const starts = () => fakeRecords<Record<string, unknown>>(join(world.dir, "fake-codex-state.json"), "start");
  for (let i = 0; i < 300 && !starts().length; i++) await Bun.sleep(10);
  return { settings, starts: starts() };
}

test("a lead in Auto on a model that takes it starts the Codex lane in Auto", async () => {
  const { settings, starts } = await laneTurn("auto", "opus");
  expect(settings).toMatchObject({ mode: "auto" });
  expect(starts).toEqual([{ approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false } }]);
});

test("a lead in Full access starts the Codex lane in Full access", async () => {
  const { settings, starts } = await laneTurn("bypass", "opus");
  expect(settings?.mode).toBe("bypass");
  expect(starts).toEqual([{ approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } }]);
});

// A lane's chat, by the id `lane start` printed.
async function laneChat(out: string): Promise<Chat> {
  const lane = /lane (\S+) started/u.exec(out)![1]!;
  const rows = await world.wire(async (_peer, _launchId, rows) => rows);
  const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(lane))!;
  return { agentId: agent.value.id, sessionId: (agent.value as { sessionId: string }).sessionId };
}

test("native credentials cannot widen a Codex lane; Ask still applies", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(started.out)![1]!, "--timeout", "20");
  const lane = await laneChat(started.out);
  const configure = (mode: "bypass" | "auto") => world.wire(async (peer, launchId) => {
    const view = await world.view(peer, lane);
    return peer.command({ ...command("chat.configure", { ...lane, generation: view.generation, mode }), serverLaunchId: launchId });
  });
  expect(await configure("bypass")).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect((await laneSettings(started.out))?.mode).not.toBe("bypass");
  expect(await configure("auto")).toMatchObject({ status: "applied" });
});

test("a Codex lane retains its saved Full access mode across a server restart", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "one");
  const id = /lane (\S+) started/u.exec(started.out)![1]!;
  await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  const lane = await laneChat(started.out);
  await world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lane);
    expect(await peer.command({ ...command("chat.configure", { ...lane, generation: shown.generation, mode: "bypass" }),
      serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  await restartLead(lead);
  expect(await lanehouse(lead, "lane", "send", id, "two")).toMatchObject({ code: EXIT.ok });
  expect((await world.wire((peer) => world.view(peer, lane))).settings?.mode).toBe("bypass");
  await lanehouse(lead, "lane", "wait", id, "--timeout", "20");
  const starts = () => fakeRecords<Record<string, unknown>>(join(world.dir, "fake-codex-state.json"), "start");
  for (let i = 0; i < 300 && starts().length < 2; i++) await Bun.sleep(10);
  expect(starts()).toEqual([
    { approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: { type: "readOnly", networkAccess: false } },
    { approvalPolicy: "never", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } },
  ]);
  const threads = fakeRecords<{ sandbox?: string }>(join(world.dir, "fake-codex-state.json"), "thread");
  expect(threads.map(({ sandbox }) => sandbox)).toEqual(["read-only", "danger-full-access"]);
}, 30_000);

test("a Codex lane's chat shows its context use, as a Codex chat's does", async () => {
  const started = await lanehouse(await leadChat(), "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "usage");
  const lane = await laneChat(started.out);
  const context = await world.wire(async (peer) => {
    for (let i = 0; i < 300; i++) {
      const shown = await world.view(peer, lane);
      if (shown.context) return shown.context;
      await Bun.sleep(10);
    }
  });
  expect(context).toMatchObject({ used: 57_856, window: 258_400 });
});

// The fake app server's launch arguments, one list per app server.
async function launches(): Promise<string[][]> {
  return fakeRecords(join(world.dir, "fake-codex-state.json"), "launch");
}
const trustPart = (argv: string[]) => argv.find((part) => part.startsWith("projects="));

test("a Codex lane in a worktree Lanehouse made trusts that worktree for its run; --here gets no trust part", async () => {
  await Bun.$`git -C ${world.root} init -q -b main && git -C ${world.root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init`;
  const lead = await leadChat();
  const here = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "here");
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(here.out)![1]!, "--timeout", "20");
  expect((await launches()).map(trustPart).filter(Boolean)).toEqual([]);
  const made = await lanehouse(lead, "lane", "start", "--role", "build", "--agent", "codex", "--message", "made");
  await lanehouse(lead, "lane", "wait", /lane (\S+) started/u.exec(made.out)![1]!, "--timeout", "20");
  const worktree = /worktree: (\S+)/u.exec(made.out)![1]!;
  expect((await launches()).map(trustPart).filter(Boolean)).toContain(`projects={${JSON.stringify(worktree)}={trust_level="trusted"}}`);
}, 20_000);

test("a browser connected while the Codex check runs gets its result when it ends, on the same socket", async () => {
  world.codexReason = "Checking Codex…";
  const peer = new WireClient(world.launch, true, 4000);
  try {
    const welcome = await peer.open();
    expect(welcome.chatProfiles?.find(({ id }) => id === "codex-chat")?.unavailable).toBe("Checking Codex…");
    // The check ends long after the welcome; the open socket is told.
    world.codexReason = undefined;
    const pushed = await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.profiles" }> =>
      !(frame instanceof Uint8Array) && frame.type === "chat.profiles");
    const codex = pushed.chatProfiles.find(({ id }) => id === "codex-chat");
    expect(codex).toBeDefined();
    expect(codex?.unavailable).toBeUndefined();
  } finally {
    peer.socket.close();
  }
});

test("a Codex lane takes the lead's mode at admission: a switch to Plan while the start waits gives read-only", async () => {
  const lead = await leadChat();
  // The lane's folder work waits until the lead has switched to Plan.
  const proto = LaneService.prototype as unknown as { workspace: (...args: unknown[]) => Promise<unknown> };
  const original = proto.workspace;
  const held = Promise.withResolvers<void>();
  proto.workspace = async function (this: unknown, ...args: unknown[]) {
    await held.promise;
    return original.apply(this, args);
  };
  try {
    const starting = lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
    await Bun.sleep(100);
    const configured = await world.wire(async (peer, launchId) => {
      const view = await world.view(peer, lead);
      return peer.command({ ...command("chat.configure", { ...lead, generation: view.generation, mode: "plan" }), serverLaunchId: launchId });
    });
    expect(configured).toMatchObject({ status: "applied" });
    held.resolve();
    const started = await starting;
    expect(started.code).toBe(EXIT.ok);
    expect(await laneSettings(started.out)).toMatchObject({ mode: "plan" });
  } finally {
    proto.workspace = original;
  }
});

test("Claude saves a wider mode before applying it while lanes still inherit the narrower mode", async () => {
  const lead = await leadChat();
  const configure = (mode: "plan" | "acceptEdits") => world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode }), serverLaunchId });
  });
  expect((await configure("plan")).status).toBe("applied");
  const query = await world.say(lead, "Keep background work open");
  query.emit({ type: "system", subtype: "task_started", task_id: "work", description: "Background work", is_backgrounded: true });
  const entered = Promise.withResolvers<void>();
  const confirm = Promise.withResolvers<{ mode: "acceptEdits" }>();
  query.setPermissionMode = async () => { entered.resolve(); return confirm.promise; };
  const changing = configure("acceptEdits");
  try {
    expect(await Promise.race([entered.promise.then(() => "applying"), changing.then(() => "accepted")])).toBe("applying");
    const send = await world.wire(async (peer, serverLaunchId) => {
      const shown = await world.view(peer, lead);
      expect(shown.settings?.mode).toBe("acceptEdits");
      return peer.command({ ...command("chat.send", { ...lead, generation: shown.generation, text: "Next", effort: "default" }), serverLaunchId });
    });
    expect(send).toMatchObject({ status: "rejected", code: "SESSION_BUSY" });
    const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "go");
    expect(started.code).toBe(EXIT.ok);
    expect(await laneSettings(started.out)).toMatchObject({ mode: "plan" });
  } finally {
    confirm.resolve({ mode: "acceptEdits" });
  }
  expect((await changing).status).toBe("applied");
  expect(query.closed).toBe(false);
  query.emit({ type: "system", subtype: "task_notification", task_id: "work", status: "completed" });
}, 15_000);

test.each(["auto", "acceptEdits", "plan"] as const)("a Claude lane inherits %s from its lead", async (mode) => {
  offerModels();
  const lead = await leadChat();
  await setLeadMode(lead, mode, "opus");
  const before = world.fake.queries.length;
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "go", "--model", "opus", "--effort", "default");
  expect(started.code).toBe(EXIT.ok);
  expect(await laneSettings(started.out)).toMatchObject({ mode });
  expect((await world.fake.liveQuery(before)).options.permissionMode).toBe(mode);
}, 15_000);

test("lane send reaches a saved Codex lane whose load failed, once Codex is back", async () => {
  const lead = await leadChat();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "do it");
  const lane = /lane (\S+) started/u.exec(started.out)![1]!;
  expect((await lanehouse(lead, "lane", "wait", lane, "--timeout", "20")).out).toContain("DONE");
  await Bun.write(join(world.dir, "codex-init-fail"), "");
  await restartLead(lead);
  // Codex is down: the saved lane's load fails, so its message's turn stops.
  expect((await lanehouse(lead, "lane", "send", lane, "again")).code).toBe(EXIT.ok);
  expect((await lanehouse(lead, "lane", "wait", lane, "--timeout", "20")).out).toContain("stopped");
  // Codex is back: the next send loads the lane again and is sent.
  await rm(join(world.dir, "codex-init-fail"));
  expect(await lanehouse(lead, "lane", "send", lane, "again")).toMatchObject({ code: EXIT.ok, err: "" });
  expect((await lanehouse(lead, "lane", "wait", lane, "--timeout", "20")).out).toContain("DONE");
}, 20_000);

const pick = (chat: Chat, mode: "acceptEdits" | "plan" | "default" | "auto" | "bypass") =>
  world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, chat);
    expect(await peer.command({ ...command("chat.configure", { ...chat, generation, mode }), serverLaunchId }))
      .toMatchObject({ status: "applied" });
  }, true);

test("a completed Codex plan stays with the user and cannot restore more access than its lead", async () => {
  const lead = await leadChat();
  await pick(lead, "acceptEdits");
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "one");
  const id = /lane (\S+) started/u.exec(started.out)![1]!;
  await lanehouse(lead, "lane", "wait", id, "--timeout", "10");
  const lane = await laneChat(started.out);
  await pick(lane, "plan");
  expect((await lanehouse(lead, "lane", "send", id, "Plan a garden")).code).toBe(EXIT.ok);
  const waited = await lanehouse(lead, "lane", "wait", id, "--timeout", "10");
  expect(waited.out).toContain("Plan text not shown");
  await restartLead(lead);
  expect((await lanehouse(lead, "lane", "list")).out).toContain("permission card");
  expect((await lanehouse(lead, "lane", "wait", id, "--timeout", "10")).out).toContain("Plan text not shown");
  expect((await lanehouse(lead, "lane", "read", id)).out).not.toContain("A small garden");
  expect((await lanehouse(lead, "lane", "send", id, "Implement the plan.")).err).toContain("Only the user");
  await pick(lead, "default");
  await world.wire(async (peer, serverLaunchId) => {
    const view = await world.view(peer, lane);
    const card = view.approvals![0]!;
    expect(await peer.command({ ...command("approval.decide", { ...lane, generation: view.generation,
      requestId: card.id, revision: card.revision, decision: "allow_once" }), serverLaunchId })).toMatchObject({ code: "FORBIDDEN" });
  });
  await world.wire(async (peer, serverLaunchId) => {
    const view = await world.view(peer, lane);
    expect(view.settings?.mode).toBe("default");
    const card = view.approvals![0]!;
    expect(await peer.command({ ...command("approval.decide", { ...lane, generation: view.generation,
      requestId: card.id, revision: card.revision, decision: "allow_once" }), serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  await lanehouse(lead, "lane", "wait", id, "--timeout", "10");
  expect(fakeRecords(join(world.dir, "fake-codex-state.json"), "start").at(-1)).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
}, 25_000);

// Seeded in the store together with its identity, which the fixture's Codex env does not have.
async function codexLead() {
  const lead = await world.wire(async (peer) => {
    const opened = await peer.command(command("session.open", { projectRoot: world.root, profile: "codex-chat", title: "Lead" }));
    expect(opened.status).toBe("applied");
    return { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  });
  const project = await world.projectId();
  await world.launch.stop();
  const store = new StateStore(world.dir);
  try {
    store.write(() => store.setProjectLead(project, lead.agentId));
    new AgentIdentities(store, world.dir).ensureToken(lead.agentId);
    world.codexLeadId = lead.agentId;
  } finally { store.close(); }
  await world.start();
  return lead;
}

type ChatFrame = Extract<ServerMessage, { type: "chat.view" }>;
const codexState = () => join(world.dir, "fake-lead.json");
const leadView = (lead: Chat) => world.wire((peer) => world.view(peer, lead));
async function sendCodex(lead: Chat, text: string, during?: () => Promise<void>) {
  return world.wire(async (peer, serverLaunchId) => {
    const { generation, watchId } = await world.view(peer, lead);
    const sent = await peer.command({ ...command("chat.send", { ...lead, generation, text, effort: "default", approvals: true }), serverLaunchId });
    expect(sent.status).toBe("accepted");
    if (during) {
      await peer.find((frame): frame is ChatFrame => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
        frame.watchId === watchId && frame.turn?.id === sent.result?.turnId && !!frame.turn?.delivered);
      await during();
      await writeFile(codexState() + ".account", JSON.stringify({ result: { account: { type: "apiKey" } }, finishTurn: true }));
      await leadView(lead);
    }
    return peer.find((frame): frame is ChatFrame => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === watchId && frame.turn?.id === sent.result?.turnId && frame.turn?.outcome === "completed");
  }, true);
}

async function expectReadOnlyLane() {
  const starts = () => fakeRecords(join(world.dir, "fake-codex-state.json"), "start");
  for (let i = 0; i < 300 && !starts().length; i++) await Bun.sleep(10);
  expect(starts()).toMatchObject([{ sandboxPolicy: { type: "readOnly" } }]);
}

test.each(["acceptEdits", "auto"] as const)("a Codex lead previewing %s starts a read-only lane while its plan waits", async (preview) => {
  const lead = await codexLead();
  await pick(lead, "acceptEdits");
  await pick(lead, "plan");
  const plan = await sendCodex(lead, "Plan a garden");
  expect(plan.activeRequestId).toBeDefined();
  if (preview === "auto") await pick(lead, "auto");
  expect((await leadView(lead)).settings?.mode).toBe(preview);
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "hang");
  expect(started.code).toBe(EXIT.ok);
  expect(await laneSettings(started.out)).toMatchObject({ mode: "plan" });
  await expectReadOnlyLane();
  expect((await leadView(lead)).activeRequestId).toBe(plan.activeRequestId);
}, 15_000);

test("a draft made during a Codex planning turn can start while the plan waits", async () => {
  const lead = await codexLead();
  await pick(lead, "acceptEdits");
  await pick(lead, "plan");
  const plan = await sendCodex(lead, "Plan a garden held", async () => {
    const draft = await lanehouse(lead, "lane", "draft", "--role", "build", "--here", "--agent", "codex", "--message", "hang");
    expect(draft.code).toBe(EXIT.ok);
  });
  expect(plan.settings?.mode).toBe("acceptEdits");
  const draft = plan.laneDrafts![0]!;
  expect(draft.mode).toBe("plan");
  await world.wire(async (peer, serverLaunchId) => {
    const started = await peer.command({ ...command("lane.start", { leadSessionId: lead.sessionId, draftId: draft.id,
      role: draft.role, agent: draft.agent, task: draft.task, worktree: draft.worktree }), serverLaunchId });
    expect(started).toMatchObject({ status: "applied" });
  }, true);
  await expectReadOnlyLane();
}, 15_000);

async function approveCodex(lead: Chat, plan: ChatFrame) {
  const card = plan.approvals![0]!;
  return world.wire(async (peer, serverLaunchId) => {
    const { watchId } = await world.view(peer, lead);
    const decision = await peer.command({ ...command("approval.decide", { ...lead, generation: plan.generation,
      requestId: card.id, revision: card.revision, decision: "allow_once" }), serverLaunchId });
    expect(decision.status).toBe("applied");
    return peer.find((frame): frame is ChatFrame => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === watchId && frame.turn?.id !== plan.turn?.id && !!frame.turn?.delivered);
  }, true);
}

test("a Codex lead renews its identity and gets Full access only on approval", async () => {
  const lead = await codexLead();
  await pick(lead, "plan");
  const plan = await sendCodex(lead, "Plan a garden");
  const renew = spyOn(AgentIdentities.prototype, "renew");
  try {
    await pick(lead, "bypass");
    expect(renew).not.toHaveBeenCalled();
    const result = await approveCodex(lead, plan);
    expect(renew).toHaveBeenCalledWith(lead.agentId);
    expect(result.settings?.mode).toBe("bypass");
    expect(fakeRecords(codexState(), "start").at(-1)).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
  } finally { renew.mockRestore(); }
}, 15_000);

test("closing a Codex chat with a waiting plan removes its request across restart", async () => {
  const lead = await codexLead();
  await pick(lead, "plan");
  const plan = await sendCodex(lead, "Plan a garden");
  expect(plan.activeRequestId).toBeDefined();
  await world.closeChat(lead);
  await world.launch.stop();
  const store = new StateStore(world.dir);
  try {
    expect(store.get("request", plan.activeRequestId!)).toBeUndefined();
    expect(store.conversations.savedPlans()).toEqual([]);
  } finally { store.close(); }
  await world.start();
  expect(fakeRecords(codexState(), "start")).toHaveLength(1);
}, 15_000);

test.each(["report", "question"])("a lane %s waits for the Codex lead to approve or write a message", async (kind) => {
  const lead = await codexLead();
  await pick(lead, "plan");
  const plan = await sendCodex(lead, "Plan a garden");
  expect(plan.activeRequestId).toBeDefined();
  const started = await lanehouse(lead, "lane", "start", "--role", "build", "--here", "--message", "Count beds");
  expect(started.code).toBe(EXIT.ok);
  const lane = await laneChat(started.out);
  if (kind === "report") {
    await world.reply(lane, "STATUS: DONE Seven beds", 0);
  } else {
    const query = await world.fake.liveQuery(0);
    query.init();
    query.echo((await query.nextPrompt())!);
    void query.ask([{ question: "Which bed?", header: "Bed", multiSelect: false,
      options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }] }]);
  }
  const ready = () => world.wire(async (_peer, _launch, rows) => rows.some((row) =>
    row.entity === "lane" && row.value.id === lane.agentId && row.value.state === (kind === "report" ? "reported" : "waiting_on_you")));
  for (let i = 0; i < 200 && !await ready(); i++) await Bun.sleep(10);
  expect(await ready()).toBe(true);
  await Bun.sleep(60);
  const turns = () => fakeRecords<{ text: string }>(codexState(), "collaboration").map(({ text }) => text);
  expect((await leadView(lead)).activeRequestId).toBe(plan.activeRequestId);
  expect(turns()).toEqual(["Plan a garden"]);

  if (kind === "report") await approveCodex(lead, plan);
  else await world.wire(async (peer, serverLaunchId) => {
    const sent = await peer.command({ ...command("chat.send", { ...lead, generation: plan.generation,
      text: "Try a smaller garden", effort: "default" }), serverLaunchId });
    expect(sent.status).toBe("accepted");
  });
  for (let i = 0; i < 300 && turns().length < 3; i++) await Bun.sleep(10);
  expect(turns()).toEqual(["Plan a garden", kind === "report" ? "Implement the plan." : "Try a smaller garden",
    expect.stringContaining(kind === "report" ? "STATUS: DONE Seven beds" : "Which bed?")]);
}, 15_000);
