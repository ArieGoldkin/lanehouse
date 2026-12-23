import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatView, Entity } from "@lanehouse/contracts";
import { startServer } from "../src/server.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts } from "./ports.ts";
import { command, WireClient } from "./wire-client.ts";

async function withProject(run: (fixture: {
  root: string; otherRoot: string; holder: FakeHolder;
  restart: () => Promise<void>; connect: (autoAck?: boolean) => WireClient;
  setWorkspaceAllowed: (allowed: boolean) => void;
}) => Promise<void>) {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-project-lead-")));
  const ports = await reserveTestPorts();
  const holder = new FakeHolder();
  const clients: WireClient[] = [];
  const root = join(stateDir, "primary");
  const otherRoot = join(stateDir, "ordinary");
  let workspaceAllowed = true;
  const options = {
    stateDir, webRoot: stateDir, ...ports.range, holder,
    commands: { claude: new FakeClaude(), workspaceAllowed: () => workspaceAllowed },
  };
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await Promise.all([mkdir(root), mkdir(otherRoot)]);
    launch = await startServer(options);
    const unpaired = new WireClient({ url: launch.url, token: "x".repeat(43) });
    clients.push(unpaired);
    await expect(unpaired.upgraded()).rejects.toThrow("WebSocket failed to open");
    await run({
      root, otherRoot, holder,
      setWorkspaceAllowed: (allowed) => { workspaceAllowed = allowed; },
      restart: async () => {
        await launch?.stop();
        launch = await startServer(options);
      },
      connect: (autoAck = false) => {
        const client = new WireClient(launch!, autoAck);
        clients.push(client);
        return client;
      },
    });
  } finally {
    for (const client of clients) client.socket.close();
    await launch?.stop();
    ports.release();
    await rm(stateDir, { recursive: true, force: true });
  }
}

async function openClaude(peer: WireClient, projectRoot: string, title: string) {
  const receipt = await peer.command(command("session.open", { projectRoot, profile: "conversation", title }));
  const { sessionId, agentId } = receipt.result ?? {};
  expect(receipt.status).toBe("applied");
  if (!sessionId || !agentId) throw new Error("Expected Claude chat IDs");
  return { name: title, sessionId, agentId };
}

function projectFor(rows: Entity[], root: string) {
  const project = rows.find((row) => row.entity === "project" && row.value.root === root);
  if (project?.entity !== "project") throw new Error("Missing project");
  return project;
}

test("lead changes replay and survive restart with the existing Claude chats intact", async () => {
  await withProject(async ({ root, holder, connect, restart }) => {
    const peer = connect(true);
    await peer.open();
    await peer.snapshot();
    const first = await openClaude(peer, root, "First chat");
    const second = await openClaude(peer, root, "Second chat");
    const fresh = connect();
    await fresh.open();
    const before = await fresh.snapshot();
    const project = projectFor(before.rows, root);
    const projectId = project.value.id;
    expect(project.value.lead).toBeUndefined();

    const set = command("project.set_lead", { projectId, sessionId: first.sessionId, expectedSessionId: null });
    expect(await peer.command(set)).toMatchObject({
      status: "applied", result: { sessionId: first.sessionId, agentId: first.agentId },
    });
    expect(await peer.command({ ...set, requestId: "retry-set" })).toMatchObject({ status: "applied" });
    expect(await peer.command(command("project.set_lead", { projectId, sessionId: second.sessionId, expectedSessionId: null })))
      .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
    expect(await peer.command(command("project.set_lead", {
      projectId, sessionId: second.sessionId, expectedSessionId: first.sessionId,
    }))).toMatchObject({ status: "applied" });

    await restart();
    const replay = connect();
    await replay.open(before.cursor);
    for (const [index, { name, sessionId }] of [first, second].entries()) {
      const frame = await replay.take("state.change");
      expect(frame).toEqual({
        type: "state.change", seq: before.cursor.afterSeq + index + 1,
        changes: [{ kind: "upsert", row: { ...project, value: { ...project.value, lead: { name, sessionId } } } }],
      });
      replay.ack({ ...before.cursor, afterSeq: frame.seq });
    }
    await replay.take("state.ready");
    const restored = connect();
    await restored.open();
    const after = await restored.snapshot();
    expect(projectFor(after.rows, root).value.lead).toEqual({ name: second.name, sessionId: second.sessionId });
    expect(after.rows.filter((row) => row.entity === "session")).toEqual(
      before.rows.filter((row) => row.entity === "session"),
    );

    const watchId = crypto.randomUUID();
    restored.send({ type: "chat.watch", sessionId: first.sessionId, agentId: first.agentId, watchId });
    expect(await restored.find((frame): frame is ChatView =>
      !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && frame.state === "ready"))
      .toMatchObject({ sessionId: first.sessionId, agentId: first.agentId, owner: { state: "conversation" } });
    expect(await restored.command(command("project.set_lead", { projectId, sessionId: null, expectedSessionId: first.sessionId })))
      .toMatchObject({ status: "rejected", code: "STALE_REQUEST" });
    expect(await restored.command(command("project.set_lead", { projectId, sessionId: null, expectedSessionId: second.sessionId })))
      .toMatchObject({ status: "applied" });
    expect((await restored.take("state.change")).changes).toEqual([{ kind: "upsert", row: project }]);
    expect(holder.spawnCalls).toEqual([]);
  });
});

test("only open Claude chats in the authorized project can become lead", async () => {
  await withProject(async ({ root, otherRoot, connect, setWorkspaceAllowed }) => {
    const peer = connect(true);
    await peer.open();
    await peer.snapshot();
    const chat = await openClaude(peer, root, "Candidate");
    const foreign = await openClaude(peer, otherRoot, "Other project");
    const shell = await peer.command(command("session.open", { projectRoot: root, title: "Shell session" }));
    const fresh = connect();
    await fresh.open();
    const project = projectFor((await fresh.snapshot()).rows, root);
    const args = { projectId: project.value.id, sessionId: chat.sessionId, expectedSessionId: null };

    for (const [overrides, code] of [
      [{ projectId: crypto.randomUUID() }, "NOT_FOUND"],
      [{ sessionId: crypto.randomUUID() }, "NOT_FOUND"],
      [{ sessionId: foreign.sessionId }, "FORBIDDEN"],
      [{ sessionId: shell.result!.sessionId! }, "UNSUPPORTED_OPERATION"],
    ] as const) {
      expect(await peer.command(command("project.set_lead", { ...args, ...overrides })))
        .toMatchObject({ status: "rejected", code });
    }
    setWorkspaceAllowed(false);
    expect(await peer.command(command("project.set_lead", args))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    setWorkspaceAllowed(true);
    expect(await peer.command(command("project.set_lead", args))).toMatchObject({ status: "applied" });
    const clear = { ...args, sessionId: null, expectedSessionId: chat.sessionId };
    setWorkspaceAllowed(false);
    expect(await peer.command(command("project.set_lead", clear))).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    setWorkspaceAllowed(true);
    expect(await peer.command(command("session.close", { sessionId: chat.sessionId }))).toMatchObject({ status: "applied" });
    expect(await peer.command(command("project.set_lead", args))).toMatchObject({ status: "rejected", code: "NOT_FOUND" });
    const final = connect();
    await final.open();
    expect(projectFor((await final.snapshot()).rows, root)).toEqual(project);
  });
});
