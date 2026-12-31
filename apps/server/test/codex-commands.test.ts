import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_CHAT_PROFILE, CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { command } from "./wire-client.ts";
import { fakeRecords } from "./fake-app-server-log.ts";

const FAKE = `${import.meta.dir}/fake-app-server.ts`;
let dir: string;
let root: string;
let store: StateStore;
let service: CommandService;
let reason: string | undefined;
let claude: FakeClaude;
let clock: FakeClock;
const launchId = crypto.randomUUID();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-commands-")));
  root = await mkdtemp(join(dir, "workspace-"));
  store = new StateStore(await mkdtemp(join(dir, "state-")));
  reason = undefined;
  claude = new FakeClaude();
  clock = new FakeClock();
  service = new CommandService(store, new HolderProjection(store), launchId, {
    claude, chatClock: clock,
    codexChat: { command: process.execPath, args: [FAKE], unavailable: () => reason,
      env: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE: join(dir, "fake-state.json") }) },
  });
});

afterEach(async () => {
  await service.close();
  await rm(dir, { recursive: true, force: true });
});

const open = (profile: string, cwd = root) => service.run(command("session.open", { projectRoot: cwd, profile }), { canControl: () => false });

test("the + menu lists Codex, greyed with its reason when it cannot start a chat", () => {
  expect(service.chatProfiles().map(({ id }) => id)).toContain(CODEX_CHAT_PROFILE.id);
  reason = "Codex not found";
  expect(service.chatProfiles().find(({ id }) => id === CODEX_CHAT_PROFILE.id))
    .toEqual({ ...CODEX_CHAT_PROFILE, unavailable: "Codex not found" });
});

test("a Codex chat opens with its own profile and runs on the Codex driver", async () => {
  const receipt = await open(CODEX_CHAT_PROFILE.id);
  const result = receipt.result;
  expect(receipt.status).toBe("applied");
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId! };
  expect(store.get("agent", target.agentId)).toMatchObject({ profile: CODEX_CHAT_PROFILE.id, mode: "protocol" });
  let view = service.chatView({ ...target, watchId: "w" })!;
  for (let i = 0; i < 200 && view.state !== "ready"; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  const sent = await service.run({ ...command("chat.send", { ...target, generation: view.generation, text: "hello", effort: "default" }),
    serverLaunchId: launchId },
    { canControl: () => true });
  expect(sent).toMatchObject({ status: "accepted" });
  for (let i = 0; i < 300 && store.conversations.get(target.agentId)?.outcome !== "completed"; i++) await Bun.sleep(10);
  expect((await service.chatLastReply(target))?.text).toBe("Reply to hello\nSTATUS: DONE ok");
});

test("a Codex chat cannot open while Codex is unavailable", async () => {
  reason = "Codex 0.150.0 not supported yet";
  expect(await open(CODEX_CHAT_PROFILE.id)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
});

test.each(["conversation", CODEX_CHAT_PROFILE.id])("a %s chat takes Full access only from the signed-in page", async (profile) => {
  const opened = await open(profile);
  const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  let view = service.chatView({ ...target, watchId: "w" })!;
  for (let i = 0; i < 200 && view.state === "loading"; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  const configure = (signedInPage: boolean) => service.run({
    ...command("chat.configure", { ...target, generation: view.generation, mode: "bypass" }), serverLaunchId: launchId,
  }, { canControl: () => true, signedInPage });
  expect(await configure(false)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
  expect(await configure(true)).toMatchObject({ status: "applied" });
  expect(store.get("session", target.sessionId)?.chatSettings?.mode).toBe("bypass");
});

// Claude's command list and its fresh session are not a Codex chat's.
test("older Codex still opens, has an empty skill list and keeps /clear out of Claude", async () => {
  const chat = async (profile: string) => {
    const { result } = await open(profile);
    const target = { agentId: result!.agentId!, sessionId: result!.sessionId!, watchId: crypto.randomUUID() };
    for (let i = 0; i < 200 && service.chatView(target)?.state !== "ready"; i++) await Bun.sleep(10);
    return target;
  };
  const codex = await chat(CODEX_CHAT_PROFILE.id);
  expect(await service.verifyChatCommandTarget(codex)).toBe(true);
  service.requestChatCommands(codex, 1, true);
  const listing = await until(() => {
    const catalog = service.chatCommandCatalog(codex);
    return catalog?.state === "ready" ? catalog : undefined;
  });
  expect(claude.probes).toHaveLength(0);
  expect(listing.rows).toEqual([]);

  const { generation } = service.chatView(codex)!;
  const { watchId: _, ...target } = codex;
  const run = (op: "chat.fresh_context" | "chat.send", args: object) => service.run(
    { ...command(op, { ...target, generation, ...args } as never), serverLaunchId: launchId }, { canControl: () => true });
  expect(await run("chat.fresh_context", { action: "arm" })).toMatchObject({ status: "rejected", code: "UNSUPPORTED_OPERATION" });
  expect(store.conversations.get(target.agentId)?.freshIntentId).toBeNull();
  expect(await run("chat.send", { text: "/clear", effort: "default" })).toMatchObject({ status: "rejected", code: "INVALID_COMMAND" });
  expect(claude.queries).toHaveLength(0);

  // A Claude chat in the same folder still gets its list.
  const other = await chat("conversation");
  expect(await service.verifyChatCommandTarget(other)).toBe(true);
  service.requestChatCommands(other, 2);
  await claude.probe(0);
});

async function until<T>(read: () => T | undefined): Promise<T> {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    const result = read();
    if (result !== undefined) return result;
    await Bun.sleep(10);
  }
  throw new Error("Codex fixture did not reach the expected state");
}

async function codexWatch(cwd = root) {
  const { result } = await open(CODEX_CHAT_PROFILE.id, cwd);
  const target = { agentId: result!.agentId!, sessionId: result!.sessionId!, watchId: crypto.randomUUID() };
  const view = await until(() => {
    const view = service.chatView(target);
    return view?.state === "ready" ? view : undefined;
  });
  return { target, generation: view.generation };
}

test("Codex lists sanitized workspace skills before a thread and uses its private skill path at delivery", async () => {
  const other = await mkdtemp(join(dir, "other-workspace-"));
  const state = join(dir, "fake-state.json");
  const skill = (name: string, path: string, enabled = true, description?: string) => ({ name, path, enabled, description });
  const path = join(root, "review", "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({
    [root]: [
      skill("kit:review", path, true, "Review\u202E notes\nextra line"),
      skill("kit:review", path),
      skill("off", join(root, "off"), false),
      skill("bad path", join(root, "bad")),
      skill("newline", join(root, "bad\npath")),
      skill("relative", "missing/SKILL.md"),
      skill("duplicate", join(root, "a")),
      skill("duplicate", join(root, "b")),
      skill("help", join(root, "help")),
    ],
    [other]: [skill("other", join(other, "SKILL.md"))],
  }));
  const { target, generation } = await codexWatch();
  const same = await codexWatch();
  const otherChat = await codexWatch(other);
  expect(await service.verifyChatCommandTarget(target)).toBe(true);
  service.requestChatCommands(target, 1);
  service.requestChatCommands(same.target, 2);
  service.requestChatCommands(otherChat.target, 3);
  const rows = (watch: typeof target) => {
    const catalog = service.chatCommandCatalog(watch);
    return catalog?.state === "ready" ? catalog.rows : undefined;
  };
  const listed = [{ name: "kit:review", description: "Review notes" }];
  expect(await until(() => rows(target))).toEqual(listed);
  expect(await until(() => rows(same.target))).toEqual(listed);
  expect(await until(() => rows(otherChat.target))).toEqual([{ name: "other" }]);
  const lookups = fakeRecords<{ cwds: string[]; pid: number }>(state, "skills");
  expect(lookups.map(({ cwds }) => cwds).sort()).toEqual([[root], [other]].sort());
  expect(new Set(lookups.map(({ pid }) => pid)).size).toBe(1);
  expect(fakeRecords(state, "thread")).toHaveLength(0);
  expect(fakeRecords(state, "input")).toHaveLength(0);
  expect(JSON.stringify(rows(target))).not.toContain(path);

  const { watchId: _watch, ...chat } = target;
  const send = async (text: string, index: number) => {
    const sent = await service.run({ ...command("chat.send", { ...chat, generation, text, effort: "default" }),
      serverLaunchId: launchId }, { canControl: () => true });
    expect(sent.status).toBe("accepted");
    await until(() => store.conversations.get(chat.agentId)?.outcome === "completed" ? true : undefined);
    return fakeRecords(state, "input")[index];
  };
  const native = { type: "skill", name: "kit:review", path };
  expect(await send("/kit:review", 0)).toEqual([native]);
  expect(await send("/kit:review check  two\nlines", 1)).toEqual([
    native, { type: "text", text: "check  two\nlines", text_elements: [] },
  ]);
  expect(await send("/kit:review\n\n    keep indentation", 2)).toEqual([
    native, { type: "text", text: "\n\n    keep indentation", text_elements: [] },
  ]);
  expect(await send("/duplicate words", 3)).toEqual([{ type: "text", text: "/duplicate words", text_elements: [] }]);
  expect(service.chatView(target)?.entries.some(({ role, text }) => role === "user" && text === "/kit:review check  two\nlines")).toBe(true);
});

test("Codex resolves queued skill text at delivery and steers the running question with text", async () => {
  const state = join(dir, "fake-state.json");
  const path = join(root, "review", "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [] }));
  const { target, generation } = await codexWatch();
  const { watchId: _watch, ...chat } = target;
  const run = <Op extends "chat.send" | "chat.queue" | "question.answer">(op: Op, args: Parameters<typeof command<Op>>[1]) =>
    service.run({ ...command(op, args), serverLaunchId: launchId }, { canControl: () => true });
  expect(await run("chat.send", { ...chat, generation, text: "ask me", effort: "default" })).toMatchObject({ status: "accepted" });
  const asked = await until(() => service.chatView(target)?.requests?.[0]);
  const words = "Check  two\nlines";
  expect(await run("chat.queue", { ...chat, generation, text: "/review " + words, effort: "default" })).toMatchObject({ status: "applied" });

  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  service.requestChatCommands(target, 1, true);
  await until(() => service.chatCommandCatalog(target)?.rows.some(({ name }) => name === "review") ? true : undefined);
  expect(await run("question.answer", { ...chat, generation, requestId: asked.id, revision: asked.revision,
    reply: { kind: "answers", answers: [{ questionId: asked.questions[0]!.id, optionIds: [asked.questions[0]!.options[0]!.id] }] },
  })).toMatchObject({ status: "applied" });

  expect(await until(() => fakeRecords(state, "input")[1])).toEqual([
    { type: "skill", name: "review", path }, { type: "text", text: words, text_elements: [] },
  ]);
  expect(fakeRecords(state, "steer-input")).toEqual([[{
    type: "text", text: "Favourite colour?\nAnswer: Red", text_elements: [],
  }]]);
});

test("Codex retains the lists of all watched folders at the cache limit", async () => {
  const state = join(dir, "fake-state.json");
  const folders = [root];
  for (let index = 0; index < 16; index++) folders.push(await mkdtemp(join(dir, "watched-")));
  await writeFile(state + ".skills", JSON.stringify(Object.fromEntries(folders.map((cwd, index) =>
    [cwd, [{ name: "skill-" + index, enabled: true, path: join(cwd, "SKILL.md") }]]))));
  let first: Awaited<ReturnType<typeof codexWatch>>["target"] | undefined;
  for (const [index, cwd] of folders.entries()) {
    const { target } = await codexWatch(cwd);
    service.requestChatCommands(target, index);
    const rows = await until(() => {
      const catalog = service.chatCommandCatalog(target);
      return catalog?.state === "ready" ? catalog.rows : undefined;
    });
    expect(rows).toEqual([{ name: "skill-" + index }]);
    if (index === 0) first = target;
  }
  expect(service.chatCommandCatalog(first!)?.rows).toEqual([{ name: "skill-0" }]);
  expect(fakeRecords(state, "skills")).toHaveLength(folders.length);
}, 15_000);

test("closing a Codex workspace invalidates its skills for the next chat", async () => {
  const state = join(dir, "fake-state.json");
  const writeSkills = (name: string) => writeFile(state + ".skills", JSON.stringify({
    [root]: [{ name, enabled: true, path: join(root, "SKILL.md") }],
  }));
  const watchAndRead = async () => {
    const { target } = await codexWatch();
    service.requestChatCommands(target, 1);
    const rows = await until(() => {
      const catalog = service.chatCommandCatalog(target);
      return catalog?.state === "ready" ? catalog.rows : undefined;
    });
    return { target, rows };
  };
  await writeSkills("before");
  const first = await watchAndRead();
  expect(first.rows).toEqual([{ name: "before" }]);
  expect(await service.run(command("session.close", { sessionId: first.target.sessionId }), { canControl: () => true }))
    .toMatchObject({ status: "applied" });
  service.unwatchChatCommands(first.target);

  await writeSkills("after");
  expect((await watchAndRead()).rows).toEqual([{ name: "after" }]);
  expect(fakeRecords(state, "skills")).toHaveLength(2);
});

test("a new Codex watch rechecks a failure and a failed refresh keeps good skill paths usable", async () => {
  const state = join(dir, "fake-state.json");
  const failed = state + ".skills-fail";
  const path = join(root, "Review", "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  await writeFile(failed, "");
  const first = await codexWatch();
  service.requestChatCommands(first.target, 1);
  await until(() => service.chatCommandCatalog(first.target)?.state === "failed" ? true : undefined);
  await rm(failed);

  const { target, generation } = await codexWatch();
  service.requestChatCommands(target, 2);
  const readGood = () => service.chatCommandCatalog(target)?.rows.some(({ name }) => name === "review") ? true : undefined;
  expect(await until(readGood)).toBe(true);
  await writeFile(failed, "");
  service.requestChatCommands(target, 2, true);
  await until(() => fakeRecords(state, "skills").length >= 3 ? true : undefined);
  const { watchId: _watch, ...chat } = target;
  expect(await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }), serverLaunchId: launchId },
    { canControl: () => true })).toMatchObject({ status: "accepted" });
  expect(await until(() => fakeRecords(state, "input")[0])).toEqual([{ type: "skill", name: "review", path }]);
  expect(readGood()).toBe(true);
});

test.each(["deadline", "stop"] as const)("Codex settles a send with no reader answer after %s", async (ending) => {
  const state = join(dir, "fake-state.json");
  await writeFile(state + ".skills-hang", "");
  const { target, generation } = await codexWatch();
  const { watchId: _watch, ...chat } = target;
  const pending = await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true });
  expect(pending.status).toBe("accepted");
  await until(() => fakeRecords(state, "skills")[0]);
  expect(fakeRecords(state, "input")).toEqual([]);
  if (ending === "stop") {
    expect(await service.run({
      ...command("chat.interrupt", { ...chat, generation, turnId: pending.result!.turnId! }), serverLaunchId: launchId,
    }, { canControl: () => true })).toMatchObject({ status: "applied" });
    await until(() => store.conversations.get(chat.agentId)?.outcome === "cancelled" ? true : undefined);
    clock.advance(3_000);
    await Bun.sleep(25);
    expect(fakeRecords(state, "input")).toEqual([]);
  } else {
    clock.advance(2_999);
    expect(fakeRecords(state, "input")).toEqual([]);
    clock.advance(1);
    expect(await until(() => fakeRecords(state, "input")[0])).toEqual([
      { type: "text", text: "/review", text_elements: [] },
    ]);
    await until(() => store.conversations.get(chat.agentId)?.outcome === "completed" ? true : undefined);
  }
});

test("a Codex skill wait already in progress survives another chat closing in that folder", async () => {
  const state = join(dir, "fake-state.json");
  const path = join(root, "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  await writeFile(state + ".skills-wait", "");
  const other = await codexWatch();
  const { target, generation } = await codexWatch();
  const { watchId: _watch, ...chat } = target;
  expect(await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true })).toMatchObject({ status: "accepted" });
  await until(() => fakeRecords(state, "skills")[0]);
  service.requestChatCommands(other.target, 1);
  expect(await service.run(command("session.close", { sessionId: other.target.sessionId }), { canControl: () => true }))
    .toMatchObject({ status: "applied" });
  service.unwatchChatCommands(other.target);
  await writeFile(state + ".skills-release", "");
  expect(await until(() => fakeRecords(state, "input")[0])).toEqual([{ type: "skill", name: "review", path }]);
  expect(fakeRecords(state, "skills")).toHaveLength(1);
  expect(service.chatCommandCatalog(target)?.state).toBe("loading");
});

test("a failed lookup superseded by refresh uses the last good skill paths for its waiting send", async () => {
  const state = join(dir, "fake-state.json");
  const path = join(root, "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  const { target, generation } = await codexWatch();
  service.requestChatCommands(target, 1);
  await until(() => service.chatCommandCatalog(target)?.rows[0]?.name === "review" ? true : undefined);
  clock.advance(300_000);
  await writeFile(state + ".skills-fail-later", "");
  await writeFile(state + ".skills-wait", "");

  const { watchId: _watch, ...chat } = target;
  expect(await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true })).toMatchObject({ status: "accepted" });
  await until(() => fakeRecords(state, "skills")[1]);
  service.requestChatCommands(target, 1, true);
  const refresh = await until(() => fakeRecords(state, "skills")[2]);
  expect(refresh).toMatchObject({ forceReload: true });
  await writeFile(state + ".skills-failure-release", "");

  expect(await until(() => fakeRecords(state, "input")[0])).toEqual([{ type: "skill", name: "review", path }]);
  await writeFile(state + ".skills-release", "");
});

test.each(["send deadline", "lookup failure"] as const)("a Codex send keeps known skill paths after a sibling closes before %s", async (ending) => {
  const state = join(dir, "fake-state.json");
  const path = join(root, "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  const other = await codexWatch();
  const { target, generation } = await codexWatch();
  service.requestChatCommands(target, 1);
  await until(() => service.chatCommandCatalog(target)?.rows[0]?.name === "review" ? true : undefined);
  service.requestChatCommands(other.target, 1);
  clock.advance(300_000);
  await writeFile(state + ".skills-fail-later", "");

  const { watchId: _watch, ...chat } = target;
  expect(await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true })).toMatchObject({ status: "accepted" });
  await until(() => fakeRecords(state, "skills")[1]);
  expect(await service.run(command("session.close", { sessionId: other.target.sessionId }), { canControl: () => true }))
    .toMatchObject({ status: "applied" });
  expect(service.chatCommandCatalog(target)?.state).toBe("loading");
  if (ending === "send deadline") clock.advance(3_000);
  else await writeFile(state + ".skills-failure-release", "");
  expect(await until(() => fakeRecords(state, "input")[0])).toEqual([{ type: "skill", name: "review", path }]);
  expect(service.chatCommandCatalog(target)?.state).toBe("loading");
});

test("Codex offers a fresh lookup while retrying a failed skill list", async () => {
  const state = join(dir, "fake-state.json");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [] }));
  await writeFile(state + ".skills-fail", "");
  const { target } = await codexWatch();
  service.requestChatCommands(target, 1);
  await until(() => service.chatCommandCatalog(target)?.state === "failed" ? true : undefined);
  await rm(state + ".skills-fail");
  await writeFile(state + ".skills-wait", "");
  service.requestChatCommands(target, 1, true);
  expect(service.chatCommandCatalog(target)?.state).toBe("loading");
  await writeFile(state + ".skills-release", "");
  expect(await until(() => service.chatCommandCatalog(target)?.state === "ready" ? true : undefined)).toBe(true);
});

test("Codex asks the provider to bypass the cache only for an explicit skill refresh", async () => {
  const state = join(dir, "fake-state.json");
  const writeSkills = (name: string) => writeFile(state + ".skills", JSON.stringify({
    [root]: [{ name, enabled: true, path: join(root, "SKILL.md") }],
  }));
  const { target } = await codexWatch();
  await writeSkills("before");
  service.requestChatCommands(target, 1);
  await until(() => service.chatCommandCatalog(target)?.rows[0]?.name === "before" ? true : undefined);
  await writeSkills("after");
  service.requestChatCommands(target, 1, true);
  await until(() => service.chatCommandCatalog(target)?.rows[0]?.name === "after" ? true : undefined);
  const lookups = fakeRecords<{ cwds: string[]; forceReload?: boolean }>(state, "skills");
  expect(lookups).toHaveLength(2);
  expect(lookups[0]).not.toHaveProperty("forceReload");
  expect(lookups[1]).toMatchObject({ forceReload: true });
});

test("Codex keeps the late skill list after the first turn gives up waiting", async () => {
  const state = join(dir, "fake-state.json");
  const path = join(root, "SKILL.md");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "review", enabled: true, path }] }));
  await writeFile(state + ".skills-wait", "");
  const { target, generation } = await codexWatch();
  service.requestChatCommands(target, 1);
  await until(() => fakeRecords(state, "skills")[0]);
  const after = spyOn(clock, "after");
  const { watchId: _watch, ...chat } = target;
  try {
    expect(await service.run({ ...command("chat.send", { ...chat, generation, text: "/review", effort: "default" }),
      serverLaunchId: launchId }, { canControl: () => true })).toMatchObject({ status: "accepted" });
    await until(() => after.mock.calls.some(([delay]) => delay === 3_000) ? true : undefined);
  } finally {
    after.mockRestore();
  }
  clock.advance(3_000);
  expect(await until(() => fakeRecords(state, "input")[0])).toEqual([{ type: "text", text: "/review", text_elements: [] }]);
  await until(() => store.conversations.get(chat.agentId)?.outcome === "completed" ? true : undefined);
  expect(service.chatCommandCatalog(target)?.state).toBe("loading");

  clock.advance(8_000);
  await writeFile(state + ".skills-release", "");
  await until(() => service.chatCommandCatalog(target)?.rows[0]?.name === "review" ? true : undefined);
  expect(fakeRecords(state, "skills")).toHaveLength(1);
});

test("a Codex catalog can retry a provider error and keeps turns available", async () => {
  const state = join(dir, "fake-state.json");
  await writeFile(state + ".skills", JSON.stringify({ [root]: [{ name: "recovered", enabled: true, path: join(root, "SKILL.md") }] }));
  await writeFile(state + ".skills-fail", "");
  const { target } = await codexWatch();
  service.requestChatCommands(target, 1);
  await until(() => service.chatCommandCatalog(target)?.state === "failed" ? true : undefined);
  expect(service.chatView(target)?.state).toBe("ready");
  await rm(state + ".skills-fail");
  service.requestChatCommands(target, 1, true);
  const catalog = await until(() => {
    const catalog = service.chatCommandCatalog(target);
    return catalog?.state === "ready" ? catalog : undefined;
  });
  expect(catalog.rows).toEqual([{ name: "recovered" }]);
});

test("a one-file Codex edit card serves its old and new text to the browser, so it can be allowed", async () => {
  const opened = await open(CODEX_CHAT_PROFILE.id);
  const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  let view = service.chatView({ ...target, watchId: "w" })!;
  for (let i = 0; i < 200 && view.state !== "ready"; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  await service.run({ ...command("chat.send", { ...target, generation: view.generation, text: "patch a.ts", effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true });
  for (let i = 0; i < 300 && !view.approvals?.length; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  const card = view.approvals![0]!;
  const page = (field: "oldText" | "newText") => service.chatApprovalDetail({ ...target, watchId: "w",
    generation: view.generation, requestId: card.id, revision: card.revision, field, offset: 0, type: "chat.approval.detail" as const });
  expect((await page("oldText"))?.approvalDetail).toMatchObject({ state: "ready", text: "keep\nold line" });
  expect((await page("newText"))?.approvalDetail).toMatchObject({ state: "ready", text: "keep\nnew line" });
});

// Each one-file change kind shows its whole text before it can be allowed; one that cannot be shown is not
// allowed in the app.
async function editCard(text: string) {
  const opened = await open(CODEX_CHAT_PROFILE.id);
  const target = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  let view = service.chatView({ ...target, watchId: "w" })!;
  for (let i = 0; i < 200 && view.state !== "ready"; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  await service.run({ ...command("chat.send", { ...target, generation: view.generation, text, effort: "default" }),
    serverLaunchId: launchId }, { canControl: () => true });
  for (let i = 0; i < 300 && !view.approvals?.length; i++) {
    await Bun.sleep(10);
    view = service.chatView({ ...target, watchId: "w" })!;
  }
  const card = view.approvals![0]!;
  const page = async (field: "oldText" | "newText" | "content") => (await service.chatApprovalDetail({ ...target, watchId: "w",
    generation: view.generation, requestId: card.id, revision: card.revision, field, offset: 0, type: "chat.approval.detail" as const }))
    ?.approvalDetail;
  const allow = () => service.run({ ...command("approval.decide", { ...target, generation: view.generation, requestId: card.id,
    revision: card.revision, decision: "allow_once" }), serverLaunchId: launchId }, { canControl: () => true });
  return { card, page, allow };
}

test("a one-file add shows the new file's whole text before it can be allowed", async () => {
  const { card, page } = await editCard("patch add");
  expect(card).toMatchObject({ reviewable: true });
  expect(await page("content")).toMatchObject({ state: "ready", text: "first line\nsecond line" });
});

test("a one-file delete shows the deleted file's whole text before it can be allowed", async () => {
  const { card, page } = await editCard("patch delete");
  expect(card).toMatchObject({ reviewable: true });
  expect(await page("oldText")).toMatchObject({ state: "ready", text: "gone line\nlast line" });
});

test("a change the card cannot show in full is not allowed in the app", async () => {
  const { card, allow } = await editCard("patch odd");
  expect(card.reviewable).toBeFalsy();
  expect(await allow()).toMatchObject({ status: "rejected" });
});

test("a one-file move is not allowed in the app: its card names only the source", async () => {
  const { card, allow } = await editCard("patch move");
  expect(card.reviewable).toBeFalsy();
  expect(await allow()).toMatchObject({ status: "rejected" });
});

test("a one-file move out of the worktree is not allowed in the app either", async () => {
  const { card, allow } = await editCard("patch move out");
  expect(card.reviewable).toBeFalsy();
  expect(await allow()).toMatchObject({ status: "rejected" });
});
