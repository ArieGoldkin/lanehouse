import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { PROTOCOL_VERSION } from "../../../packages/contracts/src/wire.ts";
import { AGENT_PROTOCOL_HEADER } from "../src/lanes/api.ts";
import { EXIT, runAgentCli } from "../src/lanes/cli.ts";
import { writeLaunchState } from "../src/state.ts";
import { type Chat, LaneWorld } from "./lane-fixture.ts";
import { command } from "./wire-client.ts";

let world: LaneWorld;

beforeEach(async () => {
  world = new LaneWorld();
  await world.setUp("lanehouse-agent-api-");
});

afterEach(async () => {
  await world.tearDown();
});

function post(body: unknown, authorization?: string, extra: RequestInit = {}) {
  return fetch(new URL("/api/agent/v1", world.launch.url), {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json", [AGENT_PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
      ...(authorization && { authorization }) }, ...extra,
  });
}

test("only an agent's own token is accepted: none, a wrong one and the launch token get 401", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  expect((await post({ verb: "role" })).status).toBe(401);
  expect((await post({ verb: "role" }, `Bearer ${"x".repeat(43)}`)).status).toBe(401);
  expect((await post({ verb: "role" }, `Bearer ${world.launch.token}`)).status).toBe(401);
  const ok = await post({ verb: "role" }, `Bearer ${await world.token(chat)}`);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ ok: true, text: "chat" });
});

test("a lead in Ask can prompt a Full access lane it controls", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--agent", "codex", "--here", "--message", "First"], io)).toBe(EXIT.ok);
  const id = /lane (\S+) started/u.exec(io.stdout.join("\n"))![1]!;
  await runAgentCli(["lane", "wait", id, "--timeout", "10"], world.io(lead));
  const lane = await world.wire(async (_peer, _launchId, rows) => {
    const agent = rows.find((row) => row.entity === "agent" && row.value.id.startsWith(id));
    if (agent?.entity !== "agent") throw new Error("Missing lane");
    return { agentId: agent.value.id, sessionId: agent.value.sessionId };
  });
  using db = new Database(join(world.dir, "lanehouse.sqlite"));
  db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings.mode', 'bypass') WHERE id = ?", [lane.sessionId]);
  const sent = world.io(lead);
  expect(await runAgentCli(["lane", "send", id, "Agent message"], sent)).toBe(EXIT.ok);
  expect(await runAgentCli(["lane", "wait", id, "--timeout", "10"], world.io(lead))).toBe(EXIT.ok);
});

test("switching a page chat to Full access invalidates the old bearer in the same file", async () => {
  const chat = await world.openChat();
  const first = await world.say(chat, "Ask");
  world.fake.save(first.options.sessionId!, world.root, []);
  const oldFile = first.options.env!.LANEHOUSE_AGENT_TOKEN_FILE!;
  const oldToken = await readFile(oldFile, "utf8");
  await world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, chat);
    expect(await peer.command({ ...command("chat.configure", { ...chat, generation: shown.generation, mode: "bypass" }),
      serverLaunchId })).toMatchObject({ status: "applied" });
  }, true);
  expect((await post({ verb: "role" }, `Bearer ${oldToken}`)).status).toBe(401);
  const second = await world.say(chat, "Full access");
  const newFile = second.options.env!.LANEHOUSE_AGENT_TOKEN_FILE!;
  expect(newFile).toBe(oldFile);
  expect((await post({ verb: "role" }, `Bearer ${await readFile(newFile, "utf8")}`)).status).toBe(200);
});

async function startFullAccessLead(source: "policySettings" | "userSettings" | undefined) {
  if (source) {
    const settings = { permissions: { disableBypassPermissionsMode: "disable" } };
    world.fake.onQuery = (query) => {
      query.getSettings = async () => ({ effective: settings, sources: [{ source, settings }] });
    };
  }
  const lead = await world.openChat("Lead");
  const setMode = (mode: "bypass" | "acceptEdits") => world.wire(async (peer, serverLaunchId) => {
    const { generation } = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation, mode }), serverLaunchId });
  }, true);
  expect(await setMode("bypass")).toMatchObject({ status: "applied" });
  const query = await world.say(lead, "Ready");
  expect(query.modeChanges).toEqual([source ? "auto" : "bypassPermissions"]);
  await world.setLead(lead, null);
  return { lead, query, setMode };
}

async function expectInheritedMode(lead: Chat, mode: string | null) {
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--agent", "codex", "--message", "Lane work"], io))
    .toBe(mode === null ? EXIT.error : EXIT.ok);
  await world.wire(async (_peer, _launchId, rows) => {
    const lanes = rows.filter((row) => row.entity === "lane");
    expect(lanes).toHaveLength(mode === null ? 0 : 1);
    if (mode !== null) {
      expect(rows.find((row) => row.entity === "session" && row.value.id === lanes[0]!.value.sessionId))
        .toMatchObject({ value: { chatSettings: { mode } } });
    }
  });
}

test.each([
  ["saved lower under managed policy", "policySettings", "acceptEdits", "auto", "acceptEdits"],
  ["ordinary reported Auto", undefined, "bypass", "auto", "auto"],
  ["Auto from local settings", "userSettings", "bypass", "auto", "auto"],
  ["reported Plan under managed policy", "policySettings", "bypass", "plan", "plan"],
  ["unknown mode under managed policy", "policySettings", "bypass", "dontAsk", null],
] as const)("managed lane inheritance stays bounded for %s", async (_label, source, saved, reported, inherited) => {
  const { lead, query } = await startFullAccessLead(source);
  await world.wire(async (peer, serverLaunchId) => {
    const { generation, watchId } = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.send", { ...lead, generation, text: "Work", effort: "default" }), serverLaunchId }))
      .toMatchObject({ status: "accepted" });
    query.echo((await query.nextPrompt())!);
    if (saved !== "bypass") {
      using db = new Database(join(world.dir, "lanehouse.sqlite"));
      expect(db.run("UPDATE sessions SET body = json_set(body, '$.chatSettings.mode', ?) WHERE id = ?", [saved, lead.sessionId]).changes)
        .toBe(1);
    }
    query.emit({ type: "system", subtype: "status", status: null, permissionMode: reported });
    query.final("reported-mode", { type: "text", text: "Working in the reported mode" });
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === watchId && frame.turn?.outcome === "running" && frame.entries.some(({ text }) => text === "Working in the reported mode"));
  });
  await expectInheritedMode(lead, inherited);
});

test("managed lane inheritance keeps the old mode until Full access is confirmed", async () => {
  const { lead, query, setMode } = await startFullAccessLead("policySettings");
  expect(await setMode("acceptEdits")).toMatchObject({ status: "applied" });
  const applying = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<{ mode: "auto" }>();
  query.setPermissionMode = async (mode) => {
    expect(mode).toBe("auto");
    applying.resolve();
    return confirmed.promise;
  };
  const widening = setMode("bypass");
  try {
    await applying.promise;
    await expectInheritedMode(lead, "acceptEdits");
  } finally {
    confirmed.resolve({ mode: "auto" });
    expect(await widening).toMatchObject({ status: "applied" });
  }
});

test.each([["chosen before the wake", true], ["reported by the wake", false]] as const)("a lead's own wake starts a lane in Plan %s", async (_label, chosen) => {
  const lead = await world.openChat("Lead");
  const setMode = (mode: "bypass" | "plan") => world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode }), serverLaunchId });
  }, true);
  expect((await setMode("bypass")).status).toBe("applied");
  const query = await world.say(lead, "Ready");
  await world.setLead(lead, null);
  query.emit({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "watch", task_type: "local_bash", description: "Watch tests" },
  ] });
  expect(query.modeChanges).toEqual(["bypassPermissions"]);
  if (chosen) expect((await setMode("plan")).status).toBe("applied");
  expect(query.modeChanges).toEqual(chosen ? ["bypassPermissions", "plan"] : ["bypassPermissions"]);
  expect(query.closed).toBe(false);

  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, lead);
    query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, permissionMode: "plan" });
    query.partial({ type: "message_start" });
    expect(await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === watchId && frame.turn?.outcome === "running")).toMatchObject({ settings: { mode: "plan" } });
    const io = world.io(lead);
    const next = world.fake.queries.length;
    expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--message", "Plan work"], io)).toBe(EXIT.ok);
    expect((await world.fake.liveQuery(next)).options.permissionMode).toBe("plan");
  });
});

test.each([["plan", "acceptEdits"], ["acceptEdits", "plan"]] as const)("a Claude lane inherits Plan when the saved mode is %s and Claude reports %s", async (saved, reported) => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Ready");
  await world.setLead(lead, null);
  await world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    expect(await peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode: saved }),
      serverLaunchId })).toMatchObject({ status: "applied" });
    expect(await peer.command({ ...command("chat.send", { ...lead, generation: shown.generation, text: "Work", effort: "default" }),
      serverLaunchId })).toMatchObject({ status: "accepted" });
    query.echo((await query.nextPrompt())!);
    query.emit({ type: "system", subtype: "status", status: null, permissionMode: reported });
    query.final("reported-mode", { type: "text", text: "Working in the reported mode" });
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === shown.watchId && frame.turn?.outcome === "running" && frame.entries.some(({ text }) => text === "Working in the reported mode"));
  });
  const next = world.fake.queries.length;
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--message", "Plan work"], world.io(lead))).toBe(EXIT.ok);
  expect((await world.fake.liveQuery(next)).options.permissionMode).toBe("plan");
});

test("a Claude wake in a mode Lanehouse cannot inherit refuses an implicit lane start", async () => {
  const lead = await world.openChat("Lead");
  const query = await world.say(lead, "Ready");
  await world.setLead(lead, null);
  await world.wire(async (peer) => {
    const { watchId } = await world.view(peer, lead);
    query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, permissionMode: "dontAsk" });
    query.partial({ type: "message_start" });
    await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
      frame.watchId === watchId && frame.turn?.outcome === "running");
  });
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--message", "Go"], io)).toBe(EXIT.error);
  expect(await runAgentCli(["lane", "draft", "--role", "build", "--here", "--message", "Go"], io)).toBe(EXIT.error);
  const list = world.io(lead);
  expect(await runAgentCli(["lane", "list"], list)).toBe(EXIT.ok);
  expect(list.stdout).toEqual(["no open lanes"]);
});

test("a waking lead in Plan cannot start a wider lane while a mode change is pending", async () => {
  const lead = await world.openChat("Lead");
  const setMode = (mode: "bypass" | "acceptEdits") => world.wire(async (peer, serverLaunchId) => {
    const shown = await world.view(peer, lead);
    return peer.command({ ...command("chat.configure", { ...lead, generation: shown.generation, mode }), serverLaunchId });
  }, true);
  expect(await setMode("bypass")).toMatchObject({ status: "applied" });
  const query = await world.say(lead, "Ready");
  await world.setLead(lead, null);
  const started = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<{ mode: "acceptEdits" }>();
  query.setPermissionMode = async () => { started.resolve(); return confirmed.promise; };
  const changing = setMode("acceptEdits");
  try {
    await started.promise;
    await world.wire(async (peer) => {
      const { watchId } = await world.view(peer, lead);
      query.emit({ type: "system", subtype: "init", cwd: query.options.cwd, permissionMode: "plan" });
      query.partial({ type: "message_start" });
      expect(await peer.find((frame): frame is Extract<ServerMessage, { type: "chat.view" }> => !(frame instanceof Uint8Array) && frame.type === "chat.view" &&
        frame.watchId === watchId && frame.turn?.outcome === "running")).toMatchObject({ settings: { mode: "plan" } });
    });
    const next = world.fake.queries.length;
    expect(await runAgentCli(["lane", "start", "--role", "build", "--here", "--message", "Go"], world.io(lead))).toBe(EXIT.ok);
    expect((await world.fake.liveQuery(next)).options.permissionMode).toBe("plan");
  } finally {
    confirmed.resolve({ mode: "acceptEdits" });
    expect(await changing).toMatchObject({ status: "applied" });
  }
});

test("a lead in Ask cannot request Full access in the agent API, from the CLI, or in a draft", async () => {
  const lead = await world.openChat("Lead");
  await world.say(lead, "hi");
  await world.setLead(lead, null);
  const token = `Bearer ${await world.token(lead)}`;
  for (const verb of ["start", "draft"]) {
    expect((await post({ verb, role: "build", worktree: "here", message: "Go", mode: "bypass" }, token)).status).toBe(400);
    const io = world.io(lead);
    expect(await runAgentCli(["lane", verb, "--role", "build", "--here", "--message", "Go", "--mode", "bypass"], io)).toBe(EXIT.usage);
  }
  const io = world.io(lead);
  expect(await runAgentCli(["lane", "list"], io)).toBe(EXIT.ok);
  expect(io.stdout).toEqual(["no open lanes"]);
  expect((await post({ verb: "configure", mode: "bypass" }, token)).status).toBe(400);
  expect((await fetch(new URL("/api/ws-ticket", world.launch.url), {
    method: "POST", headers: { origin: new URL(world.launch.url).origin, authorization: token },
  })).status).toBe(401);
});

test("the CLI uses LANEHOUSE_URL when its launch record is unavailable", async () => {
  const chat = await world.openChat();
  await world.say(chat, "Ready");
  const launchFile = join(world.dir, "launch.json");
  const moved = join(world.dir, "launch.saved");
  await rename(launchFile, moved);
  try {
    const io = world.io(chat);
    io.env.LANEHOUSE_URL = world.launch.url;
    expect(await runAgentCli(["role"], io)).toBe(EXIT.ok);
    expect(io.stdout).toEqual(["chat"]);
  } finally {
    await rename(moved, launchFile);
  }
});

test("an oversize or malformed body is refused, and only POST is served", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  const bearer = `Bearer ${await world.token(chat)}`;
  expect((await post(JSON.stringify({ verb: "role", pad: "x".repeat(40_000) }), bearer)).status).toBe(413);
  expect((await post("{", bearer)).status).toBe(400);
  expect((await post({ verb: "unknown" }, bearer)).status).toBe(400);
  expect((await fetch(new URL("/api/agent/v1", world.launch.url), { headers: { authorization: bearer } })).status).toBe(405);
});

test("a lane message over 1 KB reaches the agent route; one over its 32 KiB limit is a size refusal, not exit 7", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  await world.setLead(chat, null);
  let io = world.io(chat);
  expect(await runAgentCli(["lane", "send", "abcdef12", "x".repeat(1500)], io)).toBe(EXIT.notFound);
  expect(io.stderr.join("\n")).toContain("no lane abcdef12");

  io = world.io(chat);
  expect(await runAgentCli(["lane", "send", "abcdef12", "x".repeat(40_000)], io)).toBe(EXIT.usage);
  expect(io.stderr.join("\n")).toContain("too large");
  expect(io.stderr.join("\n")).not.toContain("unreachable");

  // Every other route keeps the 1 KiB body limit.
  const other = await fetch(new URL("/", world.launch.url), { method: "POST", body: "x".repeat(2048) });
  expect(other.status).toBe(413);
});

test("lanehouse role says chat, then lead once the user makes the chat lead, and none with no identity", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  let io = world.io(chat);
  expect(await runAgentCli(["role"], io)).toBe(EXIT.ok);
  expect(io.stdout).toEqual(["chat"]);

  await world.setLead(chat, null);
  io = world.io(chat);
  expect(await runAgentCli(["role"], io)).toBe(EXIT.ok);
  expect(io.stdout).toEqual([`lead ${world.root.split("/").at(-1)}`]);

  io = world.io(undefined);
  expect(await runAgentCli(["role"], io)).toBe(EXIT.ok);
  expect(io.stdout).toEqual(["none"]);
});

test("a closed chat's identity is gone: role says none", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  const io = world.io(chat);
  await world.closeChat(chat);
  expect(await runAgentCli(["role"], io)).toBe(EXIT.ok);
  expect(io.stdout).toEqual(["none"]);
});

test("a stopped server gives exit 7", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  await world.launch.stop();
  const io = world.io(chat);
  expect(await runAgentCli(["role"], io)).toBe(EXIT.unreachable);
  expect(io.stderr.join("\n")).toContain("unreachable");
  await world.start();
});

test("the shim in the state folder runs lanehouse role end to end", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  const run = Bun.spawn([join(world.dir, "bin", "lanehouse"), "role"], {
    env: { PATH: "/usr/bin:/bin", HOME: world.dir, LANEHOUSE_AGENT_TOKEN_FILE: world.tokenFile(chat) },
    stdout: "pipe", stderr: "pipe",
  });
  expect(await run.exited).toBe(0);
  expect(await new Response(run.stderr).text()).toBe("");
  expect(await new Response(run.stdout).text()).toBe("chat\n");
});

// An agent's login shell can put another install's `lanehouse` first on PATH. Its CLI and this server must be the
// same protocol, or the call is refused before it changes anything, naming this server's own shim.
test("a call without the protocol marker, as a 31a5b47 CLI sends it, is refused before it acts and names the shim", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  await world.setLead(chat, null);
  const bearer = `Bearer ${await world.token(chat)}`;
  const shim = join(world.dir, "bin", "lanehouse");
  const listed = async () => {
    const io = world.io(chat);
    expect(await runAgentCli(["lane", "list"], io)).toBe(EXIT.ok);
    return io.stdout.join("\n");
  };
  const before = await listed();
  const queries = world.fake.queries.length;
  for (const marker of [undefined, String(PROTOCOL_VERSION - 1), "nonsense"]) {
    const reply = await post({ verb: "start", role: "build", worktree: "here", message: "do it" }, bearer,
      { headers: { "content-type": "application/json", authorization: bearer, ...(marker !== undefined && { [AGENT_PROTOCOL_HEADER]: marker }) } });
    // 200 with ok:false: the body an old CLI prints as it is, with exit 1.
    expect(reply.status).toBe(200);
    const body = await reply.json() as { ok: boolean; code: string; text: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("FAILED");
    expect(body.text).toContain(`Run the server's own CLI with the same arguments instead: ${shim} lane`);
    expect(body.text).toContain("Nothing was changed");
  }
  // Nothing started: the lane list and the Claude port are as they were, and the matching CLI still works.
  expect(await listed()).toBe(before);
  expect(world.fake.queries.length).toBe(queries);
});

test("this CLI refuses a server of another protocol before it sends anything, and names that server's shim", async () => {
  const chat = await world.openChat();
  await world.say(chat, "hi");
  const shim = join(world.dir, "bin", "lanehouse");
  let received = 0;
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { received += 1; return Response.json({ ok: true, text: "lead x" }); } });
  try {
    for (const protocol of [undefined, PROTOCOL_VERSION + 1]) {
      // A launch record as a 31a5b47 server writes it (no protocol), or as a newer one does.
      await writeLaunchState(world.dir, { url: other.url.href, token: world.launch.token, pid: process.pid, version: "0.1.0",
        ...(protocol !== undefined && { protocol }) } as Parameters<typeof writeLaunchState>[1]);
      for (const args of [["role"], ["lane", "list"], ["lane", "close", "abcdef12"]]) {
        const io = world.io(chat);
        expect(await runAgentCli(args, io)).toBe(EXIT.error);
        const said = io.stderr.join("\n");
        expect(said).toContain(`Run the server's own CLI instead: ${[shim, ...args].join(" ")}`);
        expect(said).toContain("Nothing was sent");
      }
    }
    expect(received).toBe(0);
  } finally {
    other.stop(true);
    await writeLaunchState(world.dir, { url: world.launch.url, token: world.launch.token, pid: process.pid, version: "0.1.0",
      protocol: PROTOCOL_VERSION } as Parameters<typeof writeLaunchState>[1]);
  }
});
