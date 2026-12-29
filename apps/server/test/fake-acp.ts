import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.argv[2];
const send = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const write = (frame: object) => process.stdout.write(send(frame));
const input = createInterface({ input: process.stdin });
let lateId: number | undefined;

if (["chat", "no-history", "close-window", "slow-load"].includes(scenario ?? "")) {
  const [, , , log, history, control] = process.argv as [string, string, string, string, string, string];
  const sessionId = "fake-session";
  const toolCallId = "edit file/1";
  const update = (role: string, text: string, session = sessionId) => ({ method: "session/update", params: {
    sessionId: session, update: { sessionUpdate: `${role}_message_chunk`, content: { type: "text", text } },
  } });
  const step = (sessionUpdate: string, fields: object) => ({ method: "session/update", params: {
    sessionId, update: { sessionUpdate, toolCallId, ...fields },
  } });
  const diff = { type: "diff", path: `${process.cwd()}/notes.txt`, oldText: "before\n", newText: "after\n" };
  const edit = { kind: "edit", title: "Edit notes", locations: [{ path: diff.path }], content: [diff] };
  const execute = { kind: "execute", title: "Print notes", rawInput: { command: "printf notes", cwd: process.cwd() } };
  const ask = (id: string, call: object, session = sessionId, options = [
    { optionId: "allow-private", kind: "allow_once" }, { optionId: "deny-private", kind: "reject_once" },
  ]) => write({ id, method: "session/request_permission", params: { sessionId: session, toolCall: { toolCallId, ...call }, options } });
  const waitForSignal = async (wanted: string) => {
    const file = Bun.file(`${control}-${wanted}`);
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await file.exists()) return;
      await Bun.sleep(10);
    }
    throw new Error(`Missing fixture signal: ${wanted}`);
  };
  let permission: { id: number; text: string } | undefined;
  const finish = async (id: number, text: string, steps: object[] = []) => {
    const frames = [update("user", text), ...steps, update("agent", "Hello "), update("agent", "from ACP")];
    write(update("agent", "wrong session", "another-session"));
    for (const frame of frames.slice(0, -1)) write(frame);
    await Bun.sleep(40);
    write(frames.at(-1)!);
    writeFileSync(history, JSON.stringify(frames), { mode: 0o600 });
    write({ id, result: { stopReason: "end_turn" } });
  };
  for await (const line of input) {
    const { method, id, params, result } = JSON.parse(line);
    const reply = id === "probe" ? `probe:${result?.outcome?.outcome}` : result?.outcome?.optionId ?? "answer";
    appendFileSync(log, `${method ?? reply}\n`, { mode: 0o600 });
    if (method === "initialize") write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: scenario !== "no-history" } } });
    if (method === "session/new") write({ id, result: { sessionId } });
    if (method === "session/load") {
      if (scenario === "slow-load") {
        await new Promise<void>((resolve) => input.once("close", resolve));
        break;
      }
      try {
        if (params.sessionId !== sessionId || params.cwd !== process.cwd()) throw new Error("wrong session or folder");
        for (const frame of JSON.parse(readFileSync(history, "utf8"))) write(frame);
        write({ id, result: {} });
      } catch {
        write({ id, error: { code: -32603, message: "Missing history" } });
      }
    }
    if (method === "session/prompt") {
      const text = params.prompt[0].text;
      if (text === "left waiting") {
        writeFileSync(history, JSON.stringify([update("user", text), update("agent", "Saved without a live reply")]), { mode: 0o600 });
      } else if (text === "execute" || text === "conflicting edit") {
        permission = { id, text };
        write(step("tool_call", { ...execute, status: "pending" }));
        ask("ask", text === "execute" ? {} : edit);
      } else if (text === "edited request") {
        permission = { id, text };
        write(step("tool_call", { ...edit, status: "pending" }));
        ask("ask", {});
        await waitForSignal("change");
        write(step("tool_call_update", { content: [{ ...diff, newText: "amended\n" }] }));
        await waitForSignal("retry");
      } else if (text === "foreign request" || text === "duplicate options" || text === "request after Stop") {
        permission = { id, text };
        write(step("tool_call", { ...edit, status: "pending" }));
        if (text === "foreign request") ask("probe", edit, "another-session");
        if (text === "duplicate options") ask("probe", edit, sessionId, [
          { optionId: "same-private", kind: "allow_once" }, { optionId: "same-private", kind: "reject_once" },
        ]);
      } else if (["actions", "unclear", "ambiguous", "stop", "slow stop", "ignore stop", "fail", "exit on deny"].includes(text)) {
        permission = { id, text };
        const pending = step("tool_call", { title: "Edit notes", kind: "edit", status: "pending", locations: [{ path: diff.path }] });
        write(pending);
        writeFileSync(history, JSON.stringify([update("user", text), pending]), { mode: 0o600 });
        write({ id: "ask", method: "session/request_permission", params: { sessionId,
          toolCall: { toolCallId, kind: "edit", title: "Edit notes", locations: [{ path: diff.path }],
            ...(text !== "unclear" && { content: [diff] }) },
          options: [{ optionId: "allow-private", kind: "allow_once" }, { optionId: "deny-private", kind: "reject_once" },
            ...(text === "ambiguous" ? [{ optionId: "other-private", kind: "allow_once" }] : [])],
        } });
      } else if (text === "ask first") {
        permission = { id, text };
        write({ id: "ask", method: "session/request_permission", params: { sessionId,
          options: [{ optionId: "deny-once", kind: "reject_once" }] } });
      } else await finish(id, text);
    }
    if (id === "ask" && permission?.text === "edited request") {
      ask("again", {});
      continue;
    }
    if ((id === "probe" || id === "again") && permission) {
      const { id: promptId, text } = permission;
      permission = undefined;
      if (text === "request after Stop") write({ id: promptId, result: { stopReason: "cancelled" } });
      else await finish(promptId, text);
    }
    if (id === "ask" && permission && !["stop", "slow stop", "ignore stop"].includes(permission.text)) {
      const { id: promptId, text } = permission;
      permission = undefined;
      if (text === "exit on deny") process.exit(7);
      if (text === "fail") write({ id: promptId, result: { stopReason: "max_tokens" } });
      else if (text !== "actions") await finish(promptId, text);
      else {
        const running = step("tool_call_update", { status: "in_progress" });
        write(running);
        const completed = step("tool_call_update", { status: "completed", content: [diff,
          { type: "content", content: { type: "text", text: "detail\n".repeat(30) + "Edited notes" } }] });
        const failed = step("tool_call", { toolCallId: "unknown", title: "Other tool", status: "failed", content: [{ type: "new-kind" }] });
        await finish(promptId, text, [running, completed, failed]);
      }
    }
    if (method === "session/cancel" && permission?.text === "request after Stop") ask("probe", edit);
    if (method === "session/cancel" && (permission?.text === "stop" || permission?.text === "slow stop")) {
      if (permission.text === "slow stop") await Bun.sleep(900);
      write(step("tool_call_update", { status: "failed", content: [{ type: "content", content: { type: "text", text: "Cancelled by agent" } }] }));
      write({ id: permission.id, result: { stopReason: "cancelled" } });
      permission = undefined;
      write(update("agent", "late text"));
    }
  }
  if (scenario === "close-window") {
    appendFileSync(log, "closing\n");
    await Bun.sleep(400);
  }
}

for await (const line of input) {
  const { jsonrpc, method, id, params, result, error } = JSON.parse(line);
  if (jsonrpc !== "2.0") process.exit(2);
  if (method === "initialize") {
    if (scenario === "silent") continue;
    if (params.protocolVersion !== 1) process.exit(2);
    if (scenario === "early-request") write({ method: "known", id: "early" });
    if (scenario === "early-notification") write({ method: "unexpected" });
    const initialization = send({ id, result: { protocolVersion: scenario === "version" ? 2 : 1,
      cwd: process.cwd(), marker: process.env.ACP_MARKER, inherited: process.env.ACP_TEST_PARENT } });
    process.stdout.write(initialization + (scenario === "version" ? send({ method: "unexpected" }) : ""));
    if (scenario === "no-read") {
      input.close();
      process.stdin.pause();
      await new Promise(() => { setInterval(() => {}, 1000); });
    }
  } else if (method === "frames") {
    const frames = Buffer.from(send({ method: "update", params: { text: "🙂" } }) + send({ id, result: "ok" }));
    const split = frames.indexOf(Buffer.from("🙂")) + 2;
    process.stdout.write(frames.subarray(0, split));
    await Bun.sleep(25);
    process.stdout.write(frames.subarray(split));
  } else if (method === "oversize") {
    for (let part = 0; part < 5; part++) {
      await new Promise<void>((resolve) => process.stdout.write("x".repeat(4 * 1024 * 1024), () => resolve()));
    }
  } else if (method === "uncorrelated") {
    write({ id: null, error: { code: -32700, message: "private diagnostic" } });
  } else if (method === "blank") {
    process.stdout.write("\n\r\n" + send({ id, result: "ok" }));
  } else if (method === "late") {
    lateId = id;
  } else if (method === "release-late") {
    write({ id: lateId, result: "too late" });
    write({ method: "late-arrived" });
  } else if (method === "count-write") {
    write({ id, result: params.text.length });
  } else if (method === "duplicate") {
    const ask = { method: "held", id: "same" };
    process.stdout.write(send(ask) + send(ask));
  } else if (method === "flood" || method === "one-more") {
    const count = method === "flood" ? 32 : 1;
    for (let index = 0; index < count; index++) write({ method: "held", id: `${method}-${index}` });
    if (id !== undefined) write({ id, result: count });
  } else if (method === "garbage") {
    process.stdout.write("oops\n");
  } else if (method === "bad-response") {
    write({ id, result: "ok", error: { code: -32603, message: "error" } });
  } else if (method === "exit") {
    process.exit(7);
  } else if (method === "ask") {
    write({ method: "known", id, params: { value: 4 } });
    write({ method: "unknown", id: "incoming" });
    await Bun.sleep(10);
    write({ id, result: "asked" });
  } else if (method === "remember") {
    write({ method: "remembered", params });
  } else if (method === "error") {
    write({ id, error: { code: -32000, message: "Sign in required" } });
  } else if (method === "descendant") {
    const child = spawn(process.execPath, ["--no-env-file", "-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    write({ id, result: child.pid });
  } else if (method === undefined) {
    write({ method: "answered", params: { id, result, error } });
  }
}
if (scenario === "save-on-close" || scenario === "ask-on-close") {
  if (scenario === "ask-on-close") write({ method: "known", id: "closing" });
  await Bun.sleep(100);
  writeFileSync("saved", "stdin closed", { mode: 0o600 });
}
