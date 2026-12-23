import { afterEach, expect, test } from "bun:test";
import { AppServer, AppServerError } from "../src/agents/codex/app-server.ts";

const FAKE = `${import.meta.dir}/fake-app-server.ts`;
const started: AppServer[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((server) => server.close()));
});

function start(onRequest: (method: string, params: unknown) => Promise<unknown> = async () => ({ decision: "decline" })) {
  const notifications: [string, unknown][] = [];
  const exits: (number | null)[] = [];
  const server = new AppServer({
    command: process.execPath, args: [FAKE], cwd: import.meta.dir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    onNotification: (method, params) => notifications.push([method, params]),
    onRequest, onExit: (code) => exits.push(code),
  });
  started.push(server);
  const next = async (method: string) => {
    for (let i = 0; i < 200; i++) {
      const found = notifications.find(([name]) => name === method);
      if (found) return found[1];
      await Bun.sleep(10);
    }
    throw new Error(`no ${method}`);
  };
  return { server, notifications, exits, next };
}

test("a request gets its result, and an error reply rejects", async () => {
  const { server } = start();
  expect(await server.request("echo", { a: 1 })).toEqual({ a: 1 });
  const failed = await server.request("fail", {}).catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(AppServerError);
  expect((failed as AppServerError).message).toBe("nope");
  expect((failed as AppServerError).code).toBe(-32000);
});

test("a request with a time limit rejects when no reply comes", async () => {
  const { server } = start();
  const late = await server.request("silent", {}, 50).catch((error: unknown) => error);
  expect((late as Error).message).toBe("silent timed out");
});

test("notifications reach the handler", async () => {
  const { server, next } = start();
  await server.request("echo", {});
  server.notify("notify", { turn: { status: "completed" } });
  expect(await next("turn/completed")).toEqual({ turn: { status: "completed" } });
});

test("a server request is answered with the handler's result, or an error when it throws", async () => {
  const asked: [string, unknown][] = [];
  const { server, next } = start(async (method, params) => {
    asked.push([method, params]);
    return { decision: "accept" };
  });
  server.notify("ask", { command: "touch x" });
  expect(await next("answered")).toEqual({ id: "server-1", result: { decision: "accept" } });
  expect(asked).toEqual([["item/commandExecution/requestApproval", { command: "touch x" }]]);

  const refusing = start(async () => { throw new Error("not now"); });
  refusing.server.notify("ask", {});
  expect(await refusing.next("answered")).toEqual({ id: "server-1", error: { code: -32603, message: "not now" } });
});

test("close ends the process and its group; waiting requests reject and later ones are refused", async () => {
  const { server, exits } = start();
  const child = await server.request<number>("child", {});
  const waiting = server.request("silent", {}).catch((error: unknown) => error);
  expect(await server.close()).toBe(0);
  expect(exits).toEqual([0]);
  expect(server.running).toBe(false);
  expect(await waiting).toBeInstanceOf(AppServerError);
  expect(await server.request("echo", {}).catch((error: unknown) => (error as Error).message)).toBe("The app server has exited");
  // The group kill reaches the child the app server started.
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try {
      process.kill(child, 0);
      await Bun.sleep(10);
    } catch {
      alive = false;
    }
  }
  expect(alive).toBe(false);
});
