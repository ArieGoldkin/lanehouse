import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexChatOptions } from "../src/agents/codex/options.ts";
import { codexSupport, parseVersion, type Run } from "../src/agents/codex/version.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CHAT_METHODS = ["initialize", "thread/start", "thread/resume", "thread/turns/list", "thread/items/list", "turn/start",
  "turn/steer", "turn/interrupt", "model/list", "account/read"];
const REQUESTS = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"];
const NOTIFICATIONS = ["turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta",
  "serverRequest/resolved", "thread/tokenUsage/updated", "account/updated"];
const FIELDS: Record<string, string[]> = {
  ThreadStartParams: ["cwd", "model", "approvalPolicy", "approvalsReviewer", "sandbox", "developerInstructions"],
  ThreadResumeParams: ["threadId", "cwd", "excludeTurns", "sandbox", "approvalPolicy", "approvalsReviewer"],
  TurnStartParams: ["threadId", "input", "model", "effort", "approvalPolicy", "approvalsReviewer", "sandboxPolicy", "clientUserMessageId"],
  TurnSteerParams: ["threadId", "expectedTurnId", "input"],
};

// A fake `codex`: prints a version and writes a schema shaped like the generated one, without what `drop` names.
function fakeCodex(drop: string[] = [], version = "codex-cli 0.177.4", nativePlan = false, extraMethods: string[] = []) {
  const calls: string[][] = [];
  const union = (names: string[]) => ({ oneOf: names.filter((name) => !drop.includes(name))
    .map((name) => ({ properties: { method: { enum: [name] } } })) });
  const exec: Run = async (_command, args) => {
    calls.push(args);
    if (args[0] === "--version") return { code: 0, stdout: version + "\n" };
    const out = args.at(-1)!;
    await mkdir(join(out, "v2"), { recursive: true });
    await writeFile(join(out, "ClientRequest.json"), JSON.stringify(union([...CHAT_METHODS, "thread/inject_items", ...extraMethods])));
    await writeFile(join(out, "ServerRequest.json"), JSON.stringify(union(REQUESTS)));
    await writeFile(join(out, "ServerNotification.json"), JSON.stringify(union(NOTIFICATIONS)));
    for (const [type, fields] of Object.entries(FIELDS)) {
      const properties = Object.fromEntries(fields.filter((field) => !drop.includes(`${type}.${field}`)).map((field) => [field, {}]));
      if (type === "TurnStartParams" && nativePlan) properties.collaborationMode = {};
      await writeFile(join(out, "v2", `${type}.json`), JSON.stringify({ properties }));
    }
    return { code: 0, stdout: "" };
  };
  return { exec, calls };
}

async function stateDir() {
  const dir = await mkdtemp(join(tmpdir(), "lanehouse-codex-version-"));
  dirs.push(dir);
  return dir;
}

test("Codex mode discovery is independent of native Plan support", async () => {
  const { exec } = fakeCodex([], undefined, false, ["collaborationMode/list"]);
  const result = await codexSupport("codex", await stateDir(), exec);
  expect(result).toMatchObject({ state: "supported", modeList: true });
  expect(result).not.toHaveProperty("nativePlan");
});

test("parseVersion reads the version codex prints", () => {
  expect(parseVersion("codex-cli 0.177.4\n")).toBe("0.177.4");
  expect(parseVersion("codex-cli 1.2.3-beta.1")).toBe("1.2.3-beta.1");
  expect(parseVersion("command not found")).toBeUndefined();
});

test("no codex on the PATH is missing", async () => {
  expect(await codexSupport("codex", await stateDir(), async () => ({ code: null, stdout: "" }))).toEqual({ state: "missing" });
});

test.each(["PATH", "the home local bin"])("a missing Codex is found later on %s and keeps that executable", async (location) => {
  const state = await stateDir();
  const first = join(state, "first"), second = join(state, "second");
  await mkdir(first);
  await mkdir(second);
  const path = `${first}:${second}`;
  const local = join(state, ".local", "bin");
  await mkdir(local, { recursive: true });
  const options = codexChatOptions(state, { PATH: path, HOME: state }, () => ({}));
  expect(options.unavailable()).toBe("Codex not found");
  const { exec } = fakeCodex();
  await codexSupport("fixture", state, exec);
  const executable = join(location === "PATH" ? second : local, "codex");
  await writeFile(executable, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$0.launches"\nprintf "%s\\n" "codex-cli 0.177.4"\n', { mode: 0o700 });
  expect(options.unavailable()).toBe("Checking Codex…");
  const until = Date.now() + 3_000;
  while (options.unavailable() === "Checking Codex…" && Date.now() < until) await Bun.sleep(10);
  expect(options.unavailable()).toBeUndefined();
  await writeFile(join(first, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(options.unavailable()).toBeUndefined();
  expect(options.command).toBe(executable);
  expect(await Bun.file(`${executable}.launches`).text()).toBe("--version\n");
});

test("a full schema supports chats and a lead; the schema is kept per version, 0600 files in 0700 folders", async () => {
  const state = await stateDir();
  const { exec, calls } = fakeCodex();
  expect(await codexSupport("codex", state, exec)).toEqual({ state: "supported", version: "0.177.4", lead: true, missingForLead: [] });
  const dir = join(state, "codex-schema", "0.177.4");
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(dir, "v2"))).mode & 0o777).toBe(0o700);
  expect((await stat(join(dir, "ClientRequest.json"))).mode & 0o777).toBe(0o600);
  // The second check reads the kept schema: only --version runs.
  await codexSupport("codex", state, exec);
  expect(calls.map((args) => args[0])).toEqual(["--version", "app-server", "--version"]);
});

test("native Plan is an optional turn field, even without a mode list", async () => {
  const { exec } = fakeCodex([], "codex-cli 0.180.0", true);
  expect(await codexSupport("codex", await stateDir(), exec)).toMatchObject({ state: "supported", nativePlan: true });
});

test("a schema without a chat method or field is not supported, and names what is missing", async () => {
  const { exec } = fakeCodex(["turn/steer", "TurnStartParams.effort"]);
  expect(await codexSupport("codex", await stateDir(), exec))
    .toEqual({ state: "unsupported", version: "0.177.4", missing: ["turn/steer", "TurnStartParams.effort"] });
});

test("a schema without account methods can still run Codex chat", async () => {
  const { exec } = fakeCodex(["account/read", "account/updated"]);
  expect(await codexSupport("codex", await stateDir(), exec)).toMatchObject({
    state: "supported",
  });
});

test("a Codex whose threads and turns cannot name a permission profile runs no chat", async () => {
  const { exec } = fakeCodex(["ThreadStartParams.sandbox", "ThreadResumeParams.sandbox", "TurnStartParams.sandboxPolicy"]);
  expect(await codexSupport("codex", await stateDir(), exec)).toEqual({ state: "unsupported", version: "0.177.4",
    missing: ["ThreadStartParams.sandbox", "ThreadResumeParams.sandbox", "TurnStartParams.sandboxPolicy"] });
});

test("a schema without the call for role notices still runs chats, but cannot lead", async () => {
  const { exec } = fakeCodex(["thread/inject_items"]);
  expect(await codexSupport("codex", await stateDir(), exec)).toEqual({
    state: "supported", version: "0.177.4", lead: false, missingForLead: ["thread/inject_items"],
  });
});

test("a schema whose turns take no message id cannot lead, as a lane's report would lose its card", async () => {
  const { exec } = fakeCodex(["TurnStartParams.clientUserMessageId"]);
  expect(await codexSupport("codex", await stateDir(), exec))
    .toMatchObject({ state: "supported", lead: false, missingForLead: ["TurnStartParams.clientUserMessageId"] });
});

test("a Codex without the message id cannot lead, but its chats still take role notices", async () => {
  const state = await stateDir();
  const bin = join(state, "bin");
  await mkdir(bin);
  await codexSupport("fixture", state, fakeCodex(["TurnStartParams.clientUserMessageId"]).exec);
  await writeFile(join(bin, "codex"), '#!/bin/sh\nprintf "%s\\n" "codex-cli 0.177.4"\n', { mode: 0o700 });
  const options = codexChatOptions(state, { PATH: bin, HOME: state }, () => ({}));
  const until = Date.now() + 3_000;
  while (options.unavailable() && Date.now() < until) await Bun.sleep(10);
  expect([options.unavailable(), options.canLead(), options.takesNotices()]).toEqual([undefined, false, true]);
});

test("a failed schema generation is unsupported", async () => {
  const exec: Run = async (_command, args) => args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.200.0" } : { code: 2, stdout: "" };
  expect(await codexSupport("codex", await stateDir(), exec))
    .toEqual({ state: "unsupported", version: "0.200.0", missing: ["app-server schema"] });
});
