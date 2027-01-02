// A stand-in for `codex app-server` in tests: newline-delimited JSON-RPC on stdio, like the real one.
// echo → its params; fail → an error; ask → a server request, then a notification with the reply;
// notify → a notification; child → starts `sleep` in the app server's process group and returns its pid.
// It exits when stdin closes, as the real app server does.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const send = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    const message = JSON.parse(line) as { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };
    if (message.method === undefined) {
      send({ method: "answered", params: { id: message.id, result: message.result, error: message.error } });
      if (message.id === "approve-1" && !withdrawn) approved(message.result as { decision?: string } | undefined);
      if (typeof message.id === "string" && message.id.startsWith("fixture-")) {
        record("approval-decision", { id: message.id, result: message.result });
        nextReview(running!);
      }
      if (typeof message.id === "string" && message.id.startsWith("approve-queue-")) {
        record("approval-decision", { id: message.id, result: message.result });
      }
      continue;
    }
    switch (message.method) {
      case "echo": send({ id: message.id, result: message.params }); break;
      case "fail": send({ id: message.id, error: { code: -32000, message: "nope" } }); break;
      case "ask": send({ id: "server-1", method: "item/commandExecution/requestApproval", params: message.params }); break;
      case "notify": send({ method: "turn/completed", params: message.params }); break;
      case "child": send({ id: message.id, result: spawn("sleep", ["60"], { stdio: "ignore" }).pid }); break;
      case "silent": break;
      default: codex(message.id!, message.method, (message.params ?? {}) as Record<string, unknown>);
    }
  }
});
process.stdin.on("end", () => stuck ? setInterval(() => {}, 1000) : process.exit(0));

// Enough of Codex's thread and turn methods for the chat driver. A thread's items are kept in FAKE_STATE (a JSON
// file) so a new process can list them. A prompt containing "hang" starts a turn that only Stop ends.
// `model` and `effort` are the thread's, kept from the last turn that named one, as Codex keeps them.
type Saved = { items: { turnId: string; item: Record<string, unknown> }[]; model?: string; effort?: string };
const statePath = process.env.FAKE_STATE;
const threadId = process.env.FAKE_THREAD_ID ?? "thread-1";
// What a test reads back (fake-app-server-log.ts): each app server's launch arguments and each turn's permission
// fields, one JSON line each. Appended, so app servers running at once never overwrite each other's lines.
const record = (kind: "skills" | "input" | "steer-input" | "init" | "launch" | "start" | "thread" | "inject" | "model" | "modes" | "collaboration" | "interrupt" | "group" | "approval-decision" | "account" | "helper-child" | "helper-stop" | "helper-list", value: unknown) =>
  statePath && appendFileSync(`${statePath}.log`, JSON.stringify({ kind, value }) + "\n");
const load = (): Saved => statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { items: [] };
const save = (saved: Saved) => statePath && writeFileSync(statePath, JSON.stringify(saved));
let running: string | undefined;
let accountAtThreadStart: (() => void) | undefined;
let accountNotices = 0;
let deferredAuthFailure: string | undefined;
// A prompt with "stuck": this process answers no interrupt and stays when its stdin closes, so only a kill ends it.
let stuck = false;
// The request Codex answered itself; a late reply to it is ignored, as Codex does.
let withdrawn = false;
// Codex refuses its methods before initialize. While the file FAKE_INIT_FAIL names exists, initialize fails and the
// process keeps running.
let initialized = false;
const fixtureChild = "00000000-0000-4000-8000-000000000004";
const fixtureCommand = "printf 'fixture started'; sleep 45";
const commandItem = (id: string, processId: string, status: string, extra = {}) => ({
  type: "commandExecution", id, processId, status, source: "unifiedExecStartup",
  command: "/bin/zsh -lc 'fixture command'", commandActions: [{ type: "unknown",
    command: fixtureCommand + "\n# 00000000-0000-4000-8000-000000000020\n" }], ...extra,
});
let fixtureTerminal: { turnId: string; item: ReturnType<typeof commandItem> } | undefined;
const fixtureDone = () => existsSync(`${statePath}.helper-end`);

function when(file: string, run: () => void) {
  const timer = setInterval(() => { if (existsSync(`${statePath}.${file}`)) { clearInterval(timer); run(); } }, 10);
  timer.unref();
}

function helperFixture(text: string, turnId: string, saved: Saved, threadId: string) {
  const notify = (method: string, item: Record<string, unknown>) => send({ method, params: { threadId, turnId, item } });
  const marked = (name: string) => existsSync(`${statePath}.${name}`);
  when("app-exit", () => process.exit(0));
  for (let n = 1; n <= 4; n++) when(`helper-event-${n}`, () => {
    for (const event of JSON.parse(readFileSync(`${statePath}.helper-event-${n}`, "utf8"))) {
      send({ ...event, params: { threadId, turnId, ...event.params } });
    }
  });
  if (text.includes("terminal")) {
    const ordinary = commandItem("ordinary", "80000", "inProgress");
    notify("item/started", ordinary);
    notify("item/completed", { ...ordinary, status: "failed", exitCode: 7 });
    const item = commandItem("background", "80001", "inProgress",
      marked("terminal-start-snapshot") ? { aggregatedOutput: "before the first delta\n" } : {});
    fixtureTerminal = { turnId, item };
    notify("item/started", item);
    send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: item.id, delta: "fixture started\r\n" } });
    if (marked("terminal-interrupt")) running = turnId;
    else complete(turnId, text.endsWith("WORKING") ? "STATUS: WORKING" : "The terminal is running.", saved);
    when("terminal-exit", () => {
      if (!fixtureTerminal) return;
      fixtureTerminal = undefined;
      notify("item/completed", { ...item, status: "failed", exitCode: marked("terminal-minus-one") ? -1 : 7,
        durationMs: 3000, aggregatedOutput: marked("terminal-empty-aggregate") ? "" : "fixture output\n" });
    });
    return;
  }
  const item = { type: "subAgentActivity", kind: "started", id: "spawn-call", agentThreadId: fixtureChild, agentPath: "/root/shed_note" };
  notify("item/started", item);
  notify("item/completed", item);
  saved.items.push({ turnId, item });
  complete(turnId, `STATUS: ${text.split(" ").at(-1)}`, saved);
  when("helper-end", () => {
    const finished = { ...item, kind: "completed", id: "completion-item" };
    notify("item/started", finished);
    send({ method: "turn/completed", params: { threadId: fixtureChild, turn: { id: "child-turn", status: "completed" } } });
    notify("item/completed", finished);
    const history = load();
    history.items.push({ turnId, item: finished });
    save(history);
  });
}

type ReviewStep = { method?: string; request?: Record<string, unknown>; item?: Record<string, unknown>;
  replacement?: Record<string, unknown> };
let reviewSteps: ReviewStep[] = [];
let reviewIndex = 0;

function nextReview(turnId: string) {
  while (reviewSteps.length) {
    const { item, method, request, replacement } = reviewSteps.shift()!;
    if (item) {
      const completed = item.status !== "inProgress";
      send({ method: completed ? "item/completed" : "item/started", params: { threadId, turnId, item } });
      if (completed) {
        const saved = load();
        saved.items.push({ turnId, item });
        save(saved);
      }
    }
    if (request) {
      send({ id: `fixture-${++reviewIndex}`, method: method ?? "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "exec-review", startedAtMs: 1, ...request } });
      if (replacement) send({ method: "item/started", params: { threadId, turnId, item: replacement } });
      return;
    }
  }
  complete(turnId, "Review finished", load());
}
function codex(id: number | string, method: string, params: Record<string, unknown>) {
  const saved = load();
  if (method === "initialize") {
    record("init", process.env.FAKE_WHO ?? null);
    if (process.env.FAKE_INIT_FAIL && existsSync(process.env.FAKE_INIT_FAIL)) {
      return send({ id, error: { code: -32000, message: "initialize failed" } });
    }
    const ready = () => {
      initialized = true;
      record("launch", process.argv.slice(2));
      send({ id, result: {} });
    };
    if (process.env.FAKE_INIT_DELAY && existsSync(process.env.FAKE_INIT_DELAY)) {
      setTimeout(ready, 300);
      return;
    }
    return ready();
  }
  if (!initialized) return send({ id, error: { code: -32600, message: "Not initialized" } });
  if (method === "account/read") {
    record("account", params);
    const path = `${statePath}.account`;
    const reply = statePath && existsSync(path) ? JSON.parse(readFileSync(path, "utf8"))
      : { result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } };
    if (reply.failTurn && running) {
      authFailure(running, !reply.deferFinish);
      if (reply.deferFinish) deferredAuthFailure = running;
      running = undefined;
    }
    if (reply.finishFailure && deferredAuthFailure) {
      finishAuthFailure(deferredAuthFailure);
      deferredAuthFailure = undefined;
    }
    const finishing = reply.finishTurn && running;
    if (finishing) complete(finishing, "Finished", load());
    if (reply.streamTurn && running) send({ method: "item/agentMessage/delta", params: {
      threadId, turnId: running, itemId: `msg-${running}`, delta: "Still replying",
    } });
    if (reply.silent) return;
    delete reply.failTurn;
    delete reply.deferFinish;
    delete reply.finishFailure;
    delete reply.finishTurn;
    const { delay = finishing ? reply.finishDelay : undefined, finishDelay: _finishDelay,
      streamTurn: _streamTurn, atThreadStart, notify, ...response } = reply;
    if (atThreadStart) { accountAtThreadStart = () => send({ id, ...response }); return; }
    if (notify && accountNotices++ < 4) send({ method: "account/updated", params: { authMode: "apiKey" } });
    if (delay) return void setTimeout(() => send({ id, ...response }), delay);
    return send({ id, ...response });
  }
  if (method === "collaborationMode/list") {
    record("modes", {});
    if (existsSync(`${statePath}.modes-fail`)) return send({ id, error: { code: -32603, message: "Modes unavailable" } });
    return send({ id, result: { data: [
      { mode: "plan", name: "Plan", reasoning_effort: "medium" }, { mode: "default", name: "Default" },
      { mode: "explore", name: "Explore" }, { mode: "explore", name: "Explore" }, { name: "Missing ID" },
      { mode: "bad\nmode" }, null,
    ] } });
  }
  if (method === "skills/list") {
    record("skills", { ...params, pid: process.pid });
    if (params.forceReload !== true && existsSync(`${statePath}.skills-fail-later`)) {
      return when("skills-failure-release", () => send({ id, error: { code: -32000, message: "fixture lookup failed" } }));
    }
    if (existsSync(`${statePath}.skills-hang`)) return;
    if (existsSync(`${statePath}.skills-fail`)) return send({ id, error: { code: -32000, message: "fixture lookup failed" } });
    if (!existsSync(`${statePath}.skills`)) return send({ id, error: { code: -32601, message: "missing skills/list" } });
    const fixtures = JSON.parse(readFileSync(`${statePath}.skills`, "utf8"));
    const cwds = Array.isArray(params.cwds) ? params.cwds : [];
    const reply = () => send({ id, result: { data: cwds.map((cwd) => ({ cwd, skills: fixtures[cwd] ?? [] })) } });
    if (existsSync(`${statePath}.skills-wait`)) return when("skills-release", reply);
    return reply();
  }
  if (method === "model/list") {
    // A test's own list, when it wrote one.
    if (process.env.FAKE_MODELS && existsSync(process.env.FAKE_MODELS)) {
      return send({ id, result: { data: JSON.parse(readFileSync(process.env.FAKE_MODELS, "utf8")) } });
    }
    return send({ id, result: { data: [
      { id: "gpt-a", displayName: "GPT A", hidden: false, isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }, { reasoningEffort: "max" }] },
      { id: "gpt-hidden", displayName: "Hidden", hidden: true, supportedReasoningEfforts: [] },
    ] } });
  }
  if (method === "thread/start" || method === "thread/resume") record("thread", { method, ...params });
  // The user's own Codex config, when a test wrote one; its model and effort are where a new thread starts.
  const config = process.env.FAKE_CONFIG && existsSync(process.env.FAKE_CONFIG)
    ? JSON.parse(readFileSync(process.env.FAKE_CONFIG, "utf8")) as { model?: string; model_reasoning_effort?: string } : {};
  if (method === "config/read") return send({ id, result: { config, origins: {} } });
  const settings = { model: saved.model ?? config.model ?? "sol", reasoningEffort: saved.effort ?? config.model_reasoning_effort ?? "medium" };
  if (method === "thread/start") {
    accountAtThreadStart?.();
    accountAtThreadStart = undefined;
    return send({ id, result: { thread: { id: threadId }, ...settings } });
  }
  if (method === "thread/resume") return send({ id, result: { thread: { id: params.threadId }, ...settings } });
  if (method === "thread/inject_items") {
    if (existsSync(`${statePath}.inject-fail`)) return send({ id, error: { code: -32000, message: "inject failed" } });
    record("inject", params);
    const reply = () => send({ id, result: {} });
    return existsSync(`${statePath}.inject-wait`) ? when("inject-release", reply) : reply();
  }
  if (method === "thread/items/list") {
    if (params.threadId === fixtureChild) {
      record("helper-child", params);
      const data = fixtureDone() ? [
        { item: { type: "agentMessage", id: "child-answer", text: existsSync(`${statePath}.child-more`) ? "There are 10 rakes." : "The shed holds 9 rakes.", phase: "final_answer", completedAtMs: 2 } },
        { item: commandItem("child-read", "80002", "completed", { commandActions: [{ type: "read", command: "cat note.txt", path: "note.txt" }] }) },
      ] : [];
      return send({ id, result: { data, nextCursor: existsSync(`${statePath}.child-more`) ? "older" : null } });
    }
    const all = [...saved.items].reverse();
    const start = typeof params.cursor === "string" ? Number(params.cursor) : 0;
    const end = start + (typeof params.limit === "number" ? params.limit : all.length);
    return send({ id, result: { data: all.slice(start, end), nextCursor: end < all.length ? String(end) : null, backwardsCursor: null } });
  }
  if (method === "thread/backgroundTerminals/list") {
    record("helper-list", params);
    if (existsSync(`${statePath}.terminal-error`)) return send({ id, error: { code: -32601, message: "missing list" } });
    const item = fixtureTerminal?.item;
    const mismatch = existsSync(`${statePath}.terminal-mismatch`);
    const wrongProcess = existsSync(`${statePath}.terminal-process-mismatch`);
    return send({ id, result: { data: item && !existsSync(`${statePath}.terminal-missing`) ?
      [{ itemId: mismatch ? "other-item" : item.id, processId: wrongProcess ? "80099" : item.processId }]: [], nextCursor: null } });
  }
  if (method === "thread/backgroundTerminals/terminate") {
    record("helper-stop", params);
    const terminal = fixtureTerminal;
    const terminated = !!terminal && params.threadId === threadId && params.processId === terminal.item.processId;
    const completionFirst = existsSync(`${statePath}.terminal-exit-before-ack`);
    if (!completionFirst) send({ id, result: { terminated } });
    if (terminated) {
      fixtureTerminal = undefined;
      if (!existsSync(`${statePath}.terminal-no-completion`)) send({ method: "item/completed", params: { threadId, turnId: terminal.turnId, item: {
        ...terminal.item, status: "failed", exitCode: -1, durationMs: 4000, aggregatedOutput: "fixture started\r\n",
      } } });
    }
    if (completionFirst) send({ id, result: { terminated } });
    return;
  }
  if (method === "turn/interrupt") {
    record("interrupt", params);
    if (stuck) return;
    send({ id, result: {} });
    if (running) send({ method: "turn/completed", params: { threadId, turn: { id: running, status: "interrupted" } } });
    running = undefined;
    return;
  }
  if (method === "turn/steer" && running) {
    record("steer-input", params.input);
    const answer = String((params.input as { text?: string }[])[0]?.text ?? "");
    send({ id, result: { turnId: running } });
    return complete(running, `chosen ${answer}`, saved);
  }
  if (method !== "turn/start") return send({ id, error: { code: -32601, message: `unknown ${method}` } });
  const turnId = crypto.randomUUID();
  record("start", { approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer, sandboxPolicy: params.sandboxPolicy,
    permissions: params.permissions });
  record("model", { model: params.model, effort: params.effort });
  if (typeof params.model === "string") saved.model = params.model;
  if (typeof params.effort === "string") saved.effort = params.effort;
  const input = params.input as { type: string; name?: string; text?: string }[];
  record("input", input);
  const text = input.map((item) => item.type === "skill" ? "/" + item.name : item.text ?? "").filter(Boolean).join(" ");
  record("collaboration", { text, collaborationMode: params.collaborationMode });
  if (text === "reject turn start" || (text === "Implement the plan." && existsSync(`${statePath}.refuse`))) {
    return send({ id, error: { code: -32602, message: "Turn refused" } });
  }
  if (text === "start group child") record("group", { server: process.pid, child: spawn("sleep", ["60"], { stdio: "ignore" }).pid });
  saved.items.push({ turnId, item: { type: "userMessage", id: `u-${turnId}`, clientId: params.clientUserMessageId, content: input.map(({ type, text, ...fields }) => type === "text" ? { type, text } : { type, ...fields }) } });
  send({ id, result: { turn: { id: turnId } } });
  send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  if (text.startsWith("Automatic ") && existsSync(`${statePath}.reports-fail`)) {
    send({ method: "item/started", params: { threadId, turnId, item: saved.items.at(-1)!.item } });
    // The file can name a helper event that comes before the failure.
    const kind = readFileSync(`${statePath}.reports-fail`, "utf8");
    if (kind) send({ method: "item/started", params: { threadId, turnId,
      item: { type: "subAgentActivity", kind, id: "report-helper", agentThreadId: fixtureChild, agentPath: "shed_note" } } });
    const error = { message: "Quota refused", codexErrorInfo: "usageLimitExceeded" };
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });
    return save(saved);
  }
  if (text.startsWith("Helper fixture ")) return helperFixture(text, turnId, saved, threadId);
  if (text.startsWith("Plan a garden") || text.startsWith("Keep planning.")) {
    const item = { type: "plan", id: `plan-${turnId}`, startedAtMs: 1, completedAtMs: 2,
      text: text.endsWith("invisible") ? "(name) => `\u200B``Goodbye ${name}``\u200B`"
        : text.endsWith("oversized") ? "# A large garden\n\n" + "Plant mint.\n".repeat(12_000)
        : "# A small garden\n\n1. Mark the sunny edge of the bed.\n2. Plant the herbs.\n3. Water the seedlings." +
        (text.endsWith("long") ? "\n\n- Water the mint.".repeat(900) : "") };
    send({ method: "item/completed", params: { threadId, turnId, item } });
    saved.items.push({ turnId, item });
    save(saved);
    if (text.endsWith("held")) { running = turnId; return; }
    if (text.endsWith("exit")) when("app-exit", () => process.exit(0));
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: text.endsWith("failed") ? "failed" : "completed" } } });
    return;
  }
  if (text.startsWith("Review fixture ")) {
    running = turnId;
    const fixture = text.slice("Review fixture ".length);
    reviewSteps = JSON.parse(fixture === "file" ? readFileSync(`${statePath}.review`, "utf8") : fixture);
    save(saved);
    return nextReview(turnId);
  }
  if (text === "Show edit paths.") {
    const root = process.cwd();
    const paths = [`${root}/src/inside.ts`, `${root}-next/outside.ts`];
    for (const [index, path] of paths.entries()) {
      const item = { type: "fileChange", id: `test-edit-${index}`, status: "completed", changes: [{ path, diff: "+ sample" }] };
      send({ method: "item/completed", params: { threadId, turnId, item } });
      saved.items.push({ turnId, item });
    }
    return complete(turnId, "Edit paths shown.", saved);
  }
  if (text === "Review oversized items.") {
    const payload = "oversizedData".repeat(1600);
    saved.items.push({ turnId, item: { type: "userMessage", id: "oversized-user", content: [{ text: "Oversized saved prompt " + payload }] } });
    const items = [
      { type: "commandExecution", id: "oversized-command", command: payload, aggregatedOutput: payload, exitCode: 0 },
      { type: "fileChange", id: "oversized-edit", changes: [{ path: payload, diff: payload }] },
      { type: "mcpToolCall", id: "oversized-mcp", server: "ReviewServer".repeat(12), tool: payload },
      { type: "dynamicToolCall", id: "oversized-dynamic", tool: payload },
      { type: "webSearch", id: "oversized-web", query: payload, completedAtMs: 2 },
      { type: "contextCompaction", id: "oversized-compaction", completedAtMs: 2, text: payload },
    ];
    for (const item of items) {
      const completed = { ...item, status: "completed" };
      send({ method: "item/completed", params: { threadId, turnId, item: completed } });
      saved.items.push({ turnId, item: completed });
    }
    return complete(turnId, "Oversized reply " + payload, saved);
  }
  if (text === "hang with retry") {
    send({ method: "error", params: { threadId, turnId: "older-turn", willRetry: true,
      error: { message: "Unrelated", codexErrorInfo: "serverOverloaded" } } });
    send({ method: "error", params: { threadId, turnId, willRetry: true,
      error: { message: "Provider details", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } } });
    send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "default",
      rateLimitReachedType: "rate_limit_reached", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1980000000 } } } });
    send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "default", primary: null } } });
  }
  if (text.startsWith("compact context")) {
    const item = { type: "contextCompaction", id: "compact-item" };
    send({ method: "item/started", params: { threadId, turnId, item } });
    send({ method: "item/completed", params: { threadId, turnId, item } });
    saved.items.push({ turnId, item });
  }
  if (text === "quota denied") {
    const error = { message: "Quota refused", codexErrorInfo: "usageLimitExceeded" };
    send({ method: "error", params: { threadId, turnId, willRetry: false, error } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });
    save(saved);
    return;
  }
  if (text === "login expired" || text === "login unauthorized") {
    authFailure(turnId, true, text === "login unauthorized" ? { ...authError, codexErrorInfo: "unauthorized" } : authError);
    save(saved);
    return;
  }
  if (text === "login interrupted") {
    authFailure(turnId, false);
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
    save(saved);
    return;
  }
  if (text === "login expired at completion" || text === "account changed" || text === "refused model") {
    if (text === "login expired at completion") finishAuthFailure(turnId);
    else if (text === "account changed") {
      running = turnId;
      setTimeout(() => send({ method: "account/updated", params: { authMode: "chatgpt" } }), 500);
    } else {
      const error = { message: "This model is unavailable", codexErrorInfo: "badRequest" };
      send({ method: "error", params: { threadId, turnId, willRetry: false, error } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });
    }
    save(saved);
    return;
  }
  if (text === "hang reasoning") {
    send({ method: "error", params: { threadId, turnId, willRetry: true, error: { message: "Retry", codexErrorInfo: "serverOverloaded" } } });
    send({ method: "item/started", params: { threadId, turnId, item: { type: "reasoning", id: "reason", summary: [], content: [] } } });
    send({ method: "model/rerouted", params: { threadId, turnId, fromModel: "first", toModel: "second" } });
  }
  if (text.includes("quota fixture")) {
    const primary = { usedPercent: text.includes("healthy") ? 5 : 100, windowDurationMins: 300, resetsAt: 1980000000 };
    const snapshot = text.includes("both") ? { rateLimitReachedType: "rate_limit_reached", primary,
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1980003600 } }
      : text.includes("workspace") ? (text.includes("healthy") ? { spendControlReached: false }
        : { rateLimitReachedType: "workspace_member_credits_depleted" })
        : { primary };
    send({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "default", ...snapshot } } });
    if (text.includes("lost")) {
      save(saved);
      setTimeout(() => process.exit(0), 20);
      return;
    }
  }
  // "usage": the thread's token counts, as Codex sends them: `last` is what the context holds now, `total` adds up every
  // request. "usage unknown": a model whose window Codex does not know. "usage late": an earlier turn's event.
  // "usage foreign": another thread's.
  if (text.includes("usage")) {
    const tokens = (totalTokens: number) => ({ totalTokens, inputTokens: totalTokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });
    send({ method: "thread/tokenUsage/updated", params: { threadId: text.includes("foreign") ? "thread-other" : threadId,
      turnId: text.includes("late") ? "turn-0" : turnId, tokenUsage: { total: tokens(900_000),
      last: tokens(text.includes("unknown") ? 99_000 : text.includes("foreign") ? 11_000 : text.includes("late") ? 60_000 : 57_856), modelContextWindow: text.includes("unknown") ? null : 258_400 } } });
  }
  if (["hang", "approve", "ask", "patch"].some((word) => text.includes(word))) {
    running = turnId;
    save(saved);
    stuck = text.includes("stuck");
    if (text.includes("stream")) send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: `msg-${turnId}`, delta: "Half a reply" } });
    // "hang sleep": a command that is still running when the turn is stopped.
    if (text.includes("sleep")) {
      send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution", id: "exec-sleep",
        command: "sleep 60", commandActions: [{ type: "unknown", command: "sleep 60" }], status: "inProgress" } } });
    }
    if (text.includes("patch")) {
      send({ method: "item/started", params: { threadId, turnId, item: { type: "fileChange", id: "patch-1", status: "inProgress",
        // Codex 0.177.4 sends a whole file's text for an add or a delete (no hunk), and a kind as { type }.
        changes: [text.includes("patch add") ? { path: "new.ts", kind: { type: "add" }, diff: "first line\nsecond line" }
          : text.includes("patch delete") ? { path: "old.ts", kind: { type: "delete" }, diff: "gone line\nlast line" }
          : text.includes("patch move") ? { path: "a.ts", kind: { type: "update",
            move_path: text.includes("patch move out") ? "../outside/b.ts" : "moved.ts" },
            diff: "@@ -1,2 +1,2 @@\n keep\n-old line\n+new line" }
          : text.includes("patch odd") ? { path: "a.ts", kind: { type: "update", move_path: null }, diff: "no hunk here" }
          : { path: "a.ts", kind: "update", diff: "@@ -1,2 +1,2 @@\n keep\n-old line\n+new line" }] } } });
      send({ id: "approve-1", method: "item/fileChange/requestApproval", params: { threadId, turnId, itemId: "patch-1" } });
    } else if (text === "approve queue") {
      for (let index = 1; index <= 5; index++) {
        send({ id: `approve-queue-${index}`, method: "item/commandExecution/requestApproval",
          params: { threadId, turnId, itemId: `exec-${index}`, command: `echo ${index}`, cwd: "/w",
            availableDecisions: ["accept", "decline"] } });
      }
    } else if (text.includes("approve")) {
      const requested = text.includes("approve long") ? "  # sample\n".repeat(1000) + "# ended\n" : "touch x";
      send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution", id: "exec-1",
        command: "touch x", commandActions: [{ type: "unknown", command: "touch x" }], status: "inProgress" } } });
      send({ id: "approve-1", method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "exec-1", command: requested, cwd: "/w", availableDecisions: ["accept", "decline"] } });
      // "reviewed": Codex's automatic review answers the request itself, a moment later; the turn goes on.
      if (text.includes("reviewed")) setTimeout(() => (withdrawn = true) && send({ method: "serverRequest/resolved", params: { threadId, requestId: "approve-1" } }), 100);
    }
    if (text.includes("ask")) {
      const questions = text === "ask order questions" ? [
        { title: "Which fruit should we order?", options: ["Pear", "Plum"] },
        { title: "How should it be packed?", options: ["Paper", "Cloth"] },
        { title: "Where should we deliver it?", options: ["Office", "Home"] },
      ] : [{ title: "Favourite colour?", options: ["Red", "Blue"] }];
      const id = questions.length > 1 ? `call-${turnId}` : "call-q1";
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id, delivery: "async",
        text: questions[0]!.title, startedAtMs: 1, completedAtMs: 2, questions } } });
    }
    return;
  }
  // "blocked": a turn that ends needing its lead (no commit).
  complete(turnId, `Reply to ${text}\nSTATUS: ${text.includes("blocked") ? "BLOCKED stuck" : "DONE ok"}`, saved);
}

const authError = {
  message: "unexpected status 401 Unauthorized: Incorrect API key provided: [key], url: [address], request id: [request], code: invalid_api_key",
  codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
};

function authFailure(turnId: string, finish = true, error: { message: string; codexErrorInfo: unknown } = authError) {
  send({ method: "error", params: { threadId, turnId, willRetry: true,
    error: { message: authError.message, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } } } } });
  send({ method: "error", params: { threadId, turnId, willRetry: false, error } });
  if (finish) finishAuthFailure(turnId, error);
}

function finishAuthFailure(turnId: string, error: { message: string; codexErrorInfo: unknown } = authError) {
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error } } });
}

function complete(turnId: string, words: string, saved: Saved) {
  const reply = { type: "agentMessage", id: `msg-${turnId}`, text: words, startedAtMs: 1, completedAtMs: 2 };
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: reply.id, delta: "Reply" } });
  send({ method: "item/completed", params: { threadId, turnId, item: reply } });
  saved.items.push({ turnId, item: reply });
  save(saved);
  running = undefined;
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
}

function approved(result: { decision?: string } | undefined) {
  if (!running) return;
  const accepted = result?.decision === "accept";
  send({ method: "item/completed", params: { threadId, turnId: running, item: { type: "commandExecution", id: "exec-1",
    command: "touch x", commandActions: [{ type: "unknown", command: "touch x" }], status: accepted ? "completed" : "declined",
    exitCode: accepted ? 0 : null, aggregatedOutput: "" } } });
  complete(running, accepted ? "Made x" : "Not allowed", load());
}
