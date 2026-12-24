import { PROTOCOL_VERSION } from "@lanehouse/contracts";
import { expect, test } from "bun:test";
import type { ClientMessage, ServerMessage } from "@lanehouse/contracts";
import { ClientRuntime, type Socket } from "../src/runtime.ts";

test("browser push uses the dedicated message pair and does not resolve on a login wait update", async () => {
  const socket = {} as Socket & WebSocket;
  const sent: ClientMessage[] = [];
  const push = (frame: ServerMessage) => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  socket.send = (body) => sent.push(JSON.parse(body as string));
  socket.close = () => {};
  const runtime = new ClientRuntime({ origin: "http://127.0.0.1:47240", openSocket: () => socket,
    fetch: async (url) => url.endsWith("/api/ws-ticket") ? Response.json({ ticket: "t".repeat(43) }) :
      Response.json({ token: "s".repeat(43) }), sessionStorage: { getItem: () => "p".repeat(43), setItem: () => {} } });
  const id = crypto.randomUUID();
  const cursor = { streamId: id, afterSeq: 0 };
  await runtime.start(undefined);
  socket.onopen?.(new Event("open"));
  push({ type: "welcome", version: PROTOCOL_VERSION, serverLaunchId: id, chatProfiles: [] });
  push({ type: "state.snapshot.begin", snapshotId: id, cursor });
  push({ type: "state.snapshot.end", snapshotId: id, parts: 0 });
  push({ type: "state.ready", cursor });
  try {
    for (let i = 0; i < 20 && runtime.state.connection !== "live"; i++) await Bun.sleep(0);
    expect(runtime.state.connection).toBe("live");
    let waiting = false;
    const result = runtime.worktreePush({ action: "preview", laneId: id, projectId: id, worktreeId: id }, () => { waiting = true; });
    const frame = sent.at(-1);
    if (frame?.type !== "worktree.push") throw new Error("Missing browser push request");
    push({ type: "worktree.push.result", requestId: frame.requestId, result: { state: "waiting" } });
    push({ type: "worktree.push.result", requestId: frame.requestId, result: { state: "refused" } });
    expect(await result).toEqual({ state: "refused" });
    expect(waiting).toBe(true);
  } finally {
    runtime.stop();
  }
});
