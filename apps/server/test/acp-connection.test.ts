import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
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

test.each(["oversize", "garbage", "bad-response", "exit"])("%s ends the connection and rejects waiting requests", async (method) => {
  const { connection } = await open();
  const waiting = Promise.allSettled([connection.request("hold"), connection.request(method)]);
  expect((await waiting).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(connection.closed.aborted).toBe(true);
  await expect(connection.request("frames")).rejects.toThrow();
});

test("rejects a wrong protocol version and times out startup", async () => {
  const notifications: string[] = [];
  await expect(open("version", { onNotification: (method) => notifications.push(method) })).rejects.toThrow("Unsupported ACP protocol version");
  expect(notifications).toEqual([]);
  await expect(open("silent", { startTimeoutMs: 75 })).rejects.toThrow("timed out");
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
