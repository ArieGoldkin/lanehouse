import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_CHAT_PROFILE, CommandService } from "../src/commands.ts";
import { HolderProjection } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { FakeClaude } from "./fake-claude.ts";
import { command } from "./wire-client.ts";

const FAKE = `${import.meta.dir}/fake-app-server.ts`;
let dir: string;
let root: string;
let store: StateStore;
let service: CommandService;
let reason: string | undefined;
let claude: FakeClaude;
const launchId = crypto.randomUUID();

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-commands-")));
  root = await mkdtemp(join(dir, "workspace-"));
  store = new StateStore(await mkdtemp(join(dir, "state-")));
  reason = undefined;
  claude = new FakeClaude();
  service = new CommandService(store, new HolderProjection(store), launchId, {
    claude,
    codexChat: { command: process.execPath, args: [FAKE], unavailable: () => reason, isolation: () => ({ denied: [], mcpServers: [] }),
      env: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE: join(dir, "fake-state.json") }) },
  });
});

afterEach(async () => {
  await service.close();
  await rm(dir, { recursive: true, force: true });
});

const open = (profile: string) => service.run(command("session.open", { projectRoot: root, profile }), { canControl: () => false });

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
test("a Codex chat asks Claude for no commands, and /clear never reaches Claude", async () => {
  const chat = async (profile: string) => {
    const { result } = await open(profile);
    const target = { agentId: result!.agentId!, sessionId: result!.sessionId!, watchId: crypto.randomUUID() };
    for (let i = 0; i < 200 && service.chatView(target)?.state !== "ready"; i++) await Bun.sleep(10);
    return target;
  };
  const codex = await chat(CODEX_CHAT_PROFILE.id);
  expect(await service.verifyChatCommandTarget(codex)).toBeFalsy();
  service.requestChatCommands(codex, 1, true);
  await Bun.sleep(50);
  expect(claude.probes).toHaveLength(0);
  expect(service.chatCommandCatalog(codex)).toBeUndefined();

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
