import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import type { Status } from "../../../packages/contracts/src/index.ts";
import { readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import type { AgentPort } from "../src/commands.ts";
import { stopHolder } from "../src/holder-stop.ts";
import { startServer } from "../src/server.ts";
import { UnixHolder } from "../src/unix-holder.ts";
import { reserveTestPorts } from "./ports.ts";
import { attach, eventually, grid, openSession } from "./real-terminal-fixture.ts";
import { WireClient, command, settle } from "./wire-client.ts";

test("agent commands and status join a real shell by the holder generation", async () => {
  const dir = await mkdtemp("/tmp/lh-agent-shell-");
  const ports = await reserveTestPorts();
  const adapter = new UnixHolder(dir, { PATH: "/bin" });
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  let peer: WireClient | undefined;
  let receive: ((id: string, generation: string, status: Status) => void) | undefined;
  const agent: AgentPort = {
    async send({ text, target }) { await adapter.input(target, Buffer.from(text)); },
    observe(accept) {
      receive = accept;
      return () => { receive = undefined; };
    },
  };
  try {
    launch = await startServer({ stateDir: dir, webRoot: dir, holder: adapter, commands: { agent }, ...ports.range });
    peer = new WireClient(launch);
    const { serverLaunchId } = await peer.open();
    const { cursor } = await peer.snapshot();
    const generation = readHolderLaunch(dir).epoch;
    const start = command("agent.start", { sessionId: await openSession(peer, dir), grid, role: "lead" });
    expect((await peer.command(start)).status).toBe("accepted");
    const { status, result } = await settle(peer, start.commandId);
    expect(status).toBe("applied");
    const agentId = result!.agentId!;
    const target = { terminalId: result!.terminalId!, holderEpoch: generation };
    const { view, control } = await attach(peer, target);
    expect(control).toBe(true);
    const oldGeneration = crypto.randomUUID();
    const send = (holderEpoch: string) => peer!.command({
      ...command("agent.send", {
        agentId, generation: holderEpoch, subscriptionId: view.subscriptionId, text: "printf '%s%s\\n' agent -generation\n",
      }),
      serverLaunchId,
    });
    expect((await send(oldGeneration)).status).toBe("rejected");
    expect((await send(generation)).status).toBe("applied");
    await view.outputUntil("agent-generation");

    const seenAt = new Date().toISOString();
    receive!(agentId, oldGeneration, { value: "waiting", source: "terminal", observedAt: seenAt });
    receive!(agentId, generation, { value: "working", source: "terminal", observedAt: seenAt });
    const observations: string[] = [];
    await eventually(async () => {
      const frame = await peer!.take("state.change");
      peer!.ack({ ...cursor, afterSeq: frame.seq });
      for (const change of frame.changes) {
        if (change.kind === "upsert" && change.row.entity === "agent") observations.push(change.row.value.status.value);
      }
      return observations.includes("working") ? true : undefined;
    });
    expect(observations).not.toContain("waiting");
    expect((await peer.command(command("agent.stop", { agentId, generation: oldGeneration }))).status).toBe("rejected");
    const stop = command("agent.stop", { agentId, generation });
    expect((await peer.command(stop)).status).toBe("accepted");
    expect((await settle(peer, stop.commandId)).status).toBe("applied");
  } finally {
    peer?.socket.close();
    await launch?.stop();
    adapter.close();
    try { await stopHolder(dir); } finally {
      ports.release();
      await rm(dir, { recursive: true, force: true });
    }
  }
}, 12_000);
