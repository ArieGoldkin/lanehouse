import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpConnection, ACP_PENDING_LIMIT } from "../src/agents/acp/connection.ts";

const resources: { cwd: string; connection?: AcpConnection }[] = [];
afterEach(async () => {
  for (const { cwd, connection } of resources.splice(0)) {
    await connection?.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

async function open(scenario = "normal", options?: Partial<Parameters<typeof AcpConnection.start>[0]>) {
  const resource: typeof resources[number] = { cwd: await realpath(await mkdtemp(join(tmpdir(), "lanehouse-acp-"))) };
  resources.push(resource);
  const started = await AcpConnection.start({
    command: process.execPath, args: ["--no-env-file", join(import.meta.dir, "fake-acp.ts"), scenario],
    cwd: resource.cwd, env: { ACP_MARKER: "from caller" }, ...options,
  });
  resource.connection = started.connection;
  return { ...started, cwd: resource.cwd };
}

test("initializes v1 in the supplied folder and environment, and reads split UTF-8 and joined frames", async () => {
  const updates: unknown[] = [];
  process.env.ACP_TEST_PARENT = "parent only";
  const { connection, initialization, cwd } = await open("normal", {
    onNotification: (method, params) => updates.push({ method, params }),
  }).finally(() => { delete process.env.ACP_TEST_PARENT; });
  expect(initialization).toEqual({ protocolVersion: 1, cwd, marker: "from caller" });
  expect(await connection.request("frames", {})).toBe("ok");
  const remembered = Promise.withResolvers<unknown>();
  const second = await open("normal", { onNotification: (_, params) => remembered.resolve(params) });
  second.connection.notify("remember", { value: 3 });
  expect(await remembered.promise).toEqual({ value: 3 });
  expect(updates).toEqual([{ method: "update", params: { text: "🙂" } }]);
});

test("handles agent requests in the opposite direction when their IDs overlap", async () => {
  const replies: unknown[] = [];
  const answered = Promise.withResolvers<void>();
  const { connection } = await open("normal", {
    onRequest: (method, params) => method === "known" ? params : undefined,
    onNotification: (_, params) => {
      replies.push(params);
      if (replies.length === 2) answered.resolve();
    },
  });
  expect(await connection.request("ask", {})).toBe("asked");
  await answered.promise;
  expect(replies).toContainEqual({ id: 2, result: { value: 4 } });
  expect(replies).toContainEqual({ id: "incoming", error: { code: -32601, message: "Method not found" } });
  await expect(connection.request("error")).rejects.toMatchObject({ code: -32000 });
});

test.each([
  ["oversize", "ACP line too large"], ["garbage", "Invalid ACP message"], ["bad-response", "Invalid ACP message"],
  ["exit", "ACP process ended"], ["uncorrelated", "ACP agent reported an uncorrelated error"],
])("%s ends the connection and rejects waiting requests", async (method, reason) => {
  const { connection } = await open();
  const waiting = Promise.allSettled([connection.request("hold"), connection.request(method)]);
  for (const result of await waiting) expect(result).toMatchObject({ status: "rejected", reason: { message: reason } });
  expect(connection.closed.aborted).toBe(true);
  await expect(connection.request("frames")).rejects.toThrow();
});

test("stops queuing writes when the agent stops reading", async () => {
  const { connection } = await open("no-read");
  const chunk = { text: "x".repeat(1024 * 1024) };
  for (let index = 0; index < 24 && !connection.closed.aborted; index++) connection.notify("large", chunk);
  expect(connection.closed.reason?.message).toBe("ACP write limit exceeded");
});

test("completed pipe writes free the budget for more data", async () => {
  const { connection } = await open();
  const text = "x".repeat(4 * 1024 * 1024);
  for (let index = 0; index < 5; index++) {
    expect(await connection.request("count-write", { text }, 3_000)).toBe(text.length);
  }
  expect(connection.closed.aborted).toBe(false);
});

test("ignores blank lines and late answers and reuses a timed-out slot", async () => {
  const late = Promise.withResolvers<void>();
  const { connection } = await open("normal", { onNotification: (method) => { if (method === "late-arrived") late.resolve(); } });
  expect(await connection.request("blank", {}, 2_000)).toBe("ok");
  const waiting = Promise.allSettled(Array.from({ length: ACP_PENDING_LIMIT - 1 }, () => connection.request("hold")));
  await expect(connection.request("late", {}, 20)).rejects.toThrow("timed out");
  expect(await connection.request("blank", {}, 2_000)).toBe("ok");
  connection.notify("release-late");
  await late.promise;
  expect(await connection.request("blank", {}, 2_000)).toBe("ok");
  await connection.close();
  expect((await waiting).every(({ status }) => status === "rejected")).toBe(true);
});

test("refuses a duplicate ID while the original agent request remains outstanding", async () => {
  let calls = 0;
  const { connection } = await open("normal", { onRequest: () => { calls++; return new Promise(() => {}); } });
  await expect(connection.request("duplicate", {}, 2_000)).rejects.toThrow("Invalid ACP message");
  expect(calls).toBe(1);
});

test("limits unanswered agent requests", async () => {
  let held = 0;
  const { connection } = await open("normal", { onRequest: () => { held++; return new Promise(() => {}); } });
  expect(await connection.request("flood", {}, 2_000)).toBe(32);
  expect(held).toBe(32);
  await expect(connection.request("one-more", {}, 2_000)).rejects.toThrow("Too many ACP requests from the agent");
  expect(held).toBe(32);
});

test.each([{ value: 1n }, { toJSON: () => undefined }])("reports an unsendable handler result and keeps the connection open", async (result) => {
  const replied = Promise.withResolvers<unknown>();
  const { connection } = await open("normal", {
    onRequest: (method) => method === "known" ? result : undefined,
    onNotification: (_, value) => { if ((value as { id?: number }).id === 2) replied.resolve(value); },
  });
  await connection.request("ask", {}, 2_000);
  expect(await replied.promise).toEqual({ id: 2, error: { code: -32603, message: "Request failed" } });
  expect(await connection.request("frames", {}, 2_000)).toBe("ok");
});

test("reports a missing program and lets an agent save after stdin closes", async () => {
  await expect(open("normal", { command: join(import.meta.dir, "missing-acp-program") })).rejects.toThrow("ACP process ended");
  const { connection, cwd } = await open("save-on-close");
  await connection.close();
  expect(await readFile(join(cwd, "saved"), "utf8")).toBe("stdin closed");
});

test("does not dispatch an agent request during the close grace period", async () => {
  const methods: string[] = [];
  const { connection, cwd } = await open("ask-on-close", { onRequest: (method) => methods.push(method) });
  await connection.close();
  expect(await readFile(join(cwd, "saved"), "utf8")).toBe("stdin closed");
  expect(methods).toEqual([]);
});

test.each(["early-request", "early-notification"])("rejects %s before initialization completes", async (scenario) => {
  const methods: string[] = [];
  await expect(open(scenario, {
    onRequest: (method) => methods.push(method), onNotification: (method) => methods.push(method),
  })).rejects.toThrow("Invalid ACP message");
  expect(methods).toEqual([]);
});

test("rejects a wrong protocol version and times out startup", async () => {
  const notifications: string[] = [];
  await expect(open("version", { onNotification: (method) => notifications.push(method) })).rejects.toThrow("Unsupported ACP protocol version");
  expect(notifications).toEqual([]);
  await expect(open("silent", { startTimeoutMs: 75 })).rejects.toThrow("timed out");
});

test("distinguishes a notification handler failure from a bad peer frame", async () => {
  const { connection } = await open("normal", { onNotification: () => { throw new Error("handler data"); } });
  await expect(connection.request("frames")).rejects.toThrow("ACP notification handler failed");
  expect(connection.closed.aborted).toBe(true);
});

test("bounds pending requests and times out only requests with a deadline", async () => {
  const { connection } = await open();
  let promptEnded = false;
  const prompt = connection.request("session/prompt", {}, 10).catch(() => { promptEnded = true; });
  await expect(connection.request("hold", {}, 40)).rejects.toThrow("timed out");
  expect(promptEnded).toBe(false);
  const waiting = Array.from({ length: ACP_PENDING_LIMIT - 1 }, () => connection.request("hold"));
  const settled = Promise.allSettled(waiting);
  await expect(connection.request("hold")).rejects.toThrow("Too many ACP requests");
  await connection.close();
  expect((await settled).every(({ status }) => status === "rejected")).toBe(true);
  await prompt;
  expect(promptEnded).toBe(true);
});

test("closing twice reaps the child and stops its process group", async () => {
  const { connection } = await open();
  const descendant = await connection.request<number>("descendant", {}, 2_000);
  expect(() => process.kill(descendant, 0)).not.toThrow();
  let ends = 0;
  connection.closed.addEventListener("abort", () => { ends++; });
  await Promise.all([connection.close(), connection.close()]);
  expect(ends).toBe(1);
  expect(() => process.kill(connection.pid!, 0)).toThrow();
  // The OS can take a moment to reap the grandchild after the group dies.
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(descendant, 0); } catch (error) {
      expect(error).toMatchObject({ code: "ESRCH" });
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("The fake agent left a process behind");
});
