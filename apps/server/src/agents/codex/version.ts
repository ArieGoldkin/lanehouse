import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

// Which Codex this Lanehouse can run as a chat. The app server's protocol is experimental, and it
// ignores fields it does not know, so a removed field would fail silently. Before a Codex version is
// used, its own schema is generated (about 0.5 s) and checked for every method, request, notification
// and field Lanehouse uses. The result is kept per version under the state directory.

// What a Codex chat needs; without any of these Codex is offered as "not supported yet".
const CHAT = {
  methods: ["initialize", "thread/start", "thread/resume", "thread/turns/list", "thread/items/list", "turn/start",
    "turn/steer", "turn/interrupt", "model/list"],
  requests: ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"],
  notifications: ["turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta",
    "serverRequest/resolved", "thread/tokenUsage/updated"],
  fields: {
    ThreadStartParams: ["cwd", "model", "approvalPolicy", "approvalsReviewer", "sandbox", "developerInstructions"],
    ThreadResumeParams: ["threadId", "cwd", "excludeTurns", "sandbox", "approvalPolicy", "approvalsReviewer"],
    TurnStartParams: ["threadId", "input", "model", "effort", "approvalPolicy", "approvalsReviewer", "sandboxPolicy"],
    TurnSteerParams: ["threadId", "expectedTurnId", "input"],
  },
};
// What a Codex project lead needs on top: role notices in an open thread, and its own id on each message, which keeps a
// lane's report a card. It runs lane commands in its shell.
const LEAD = { methods: ["thread/inject_items"], requests: [], notifications: [], fields: { TurnStartParams: ["clientUserMessageId"] } };

export type CodexSupport =
  | { state: "missing" }
  | { state: "unsupported"; version: string; missing: string[] }
  | { state: "supported"; version: string; lead: boolean; missingForLead: string[]; terminalStop?: true; nativePlan?: true; modeList?: true };

export type Run = (command: string, args: string[]) => Promise<{ code: number | null; stdout: string }>;

// Runs a command with a time limit; its output is read, never shown.
export const run: Run = (command, args) => new Promise((resolve) => {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
  let stdout = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-4096); });
  child.on("error", () => { clearTimeout(timer); resolve({ code: null, stdout: "" }); });
  child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout }); });
});

// The version `codex --version` prints, as `codex-cli 0.177.4`.
export function parseVersion(output: string) {
  return /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*$/u.exec(output.trim())?.[1];
}

export async function codexSupport(command: string, stateDir: string, exec: Run = run): Promise<CodexSupport> {
  const printed = await exec(command, ["--version"]);
  const version = printed.code === 0 ? parseVersion(printed.stdout) : undefined;
  if (!version) return { state: "missing" };
  const root = join(stateDir, "codex-schema");
  const dir = join(root, version);
  if (!await exists(join(dir, "ClientRequest.json"))) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await rm(dir, { recursive: true, force: true });
    const made = await exec(command, ["app-server", "generate-json-schema", "--experimental", "--out", dir]);
    if (made.code !== 0) return { state: "unsupported", version, missing: ["app-server schema"] };
    await restrict(dir);
  }
  const schema = await readSchema(dir);
  const missing = missingFrom(schema, CHAT);
  if (missing.length) return { state: "unsupported", version, missing };
  const missingForLead = missingFrom(schema, LEAD);
  const terminalStop = ["list", "terminate"].every((name) => schema.methods.has(`thread/backgroundTerminals/${name}`));
  const nativePlan = schema.fields.get("TurnStartParams")?.has("collaborationMode");
  return { state: "supported", version, lead: !missingForLead.length, missingForLead,
    ...(terminalStop && { terminalStop: true }), ...(nativePlan && { nativePlan: true }),
    ...(schema.methods.has("collaborationMode/list") && { modeList: true }) };
}

type Schema = { methods: Set<string>; requests: Set<string>; notifications: Set<string>; fields: Map<string, Set<string>> };
type Needs = { methods: string[]; requests: string[]; notifications: string[]; fields: Record<string, string[]> };

function missingFrom(schema: Schema, needs: Needs) {
  return [
    ...needs.methods.filter((name) => !schema.methods.has(name)),
    ...needs.requests.filter((name) => !schema.requests.has(name)),
    ...needs.notifications.filter((name) => !schema.notifications.has(name)),
    ...Object.entries(needs.fields).flatMap(([type, names]) =>
      names.filter((name) => !schema.fields.get(type)?.has(name)).map((name) => `${type}.${name}`)),
  ];
}

async function readSchema(dir: string): Promise<Schema> {
  const fields = new Map<string, Set<string>>();
  for (const type of Object.keys(CHAT.fields)) {
    const json = await readJson(join(dir, "v2", `${type}.json`));
    const properties = json && typeof json === "object" ? (json as { properties?: object }).properties : undefined;
    fields.set(type, new Set(properties ? Object.keys(properties) : []));
  }
  return {
    methods: names(await readJson(join(dir, "ClientRequest.json"))),
    requests: names(await readJson(join(dir, "ServerRequest.json"))),
    notifications: names(await readJson(join(dir, "ServerNotification.json"))),
    fields,
  };
}

// Method names appear as `enum` or `const` strings in the request and notification unions.
function names(json: unknown, found = new Set<string>()) {
  if (Array.isArray(json)) for (const item of json) names(item, found);
  else if (json && typeof json === "object") {
    for (const [key, value] of Object.entries(json)) {
      if (key === "enum" && Array.isArray(value)) for (const item of value) typeof item === "string" && found.add(item);
      else if (key === "const" && typeof value === "string") found.add(value);
      else names(value, found);
    }
  }
  return found;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

async function exists(path: string) {
  return stat(path).then(() => true, () => false);
}

// State files are 0600 in 0700 directories, the generated schema included.
async function restrict(path: string): Promise<void> {
  const entries = await readdir(path, { withFileTypes: true });
  await chmod(path, 0o700);
  await Promise.all(entries.map((entry) => entry.isDirectory()
    ? restrict(join(path, entry.name)) : chmod(join(path, entry.name), 0o600)));
}
