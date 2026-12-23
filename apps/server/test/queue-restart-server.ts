// A Lanehouse server on the fake Claude port in a process of its own, so queue-restart.test.ts can end it with a real
// TERM or KILL. It brings one chat to `step`, prints what the test needs as one JSON line, and waits for the signal.
// Usage: queue-restart-server.ts <state dir> <project root> <port> <step> <second message> <third message>
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "../../../packages/contracts/src/index.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { command, WireClient } from "./wire-client.ts";

// Where the second message is when the server ends: waiting; its turn reserved, with nothing handed over; handed to
// the agent; in the model; back in the queue after a failure.
export type Step = "waiting" | "started" | "handed" | "delivered" | "back";
export type Ready = { chat: { agentId: string; sessionId: string }; nativeId: string; prompts: { uuid: string; text: string }[] };
type View = Extract<ServerMessage, { type: "chat.view" }>;

if (import.meta.main) {
  const [stateDir, root, port, step, second, third] = process.argv.slice(2) as [string, string, string, Step, string, string];
  const fake = new FakeClaude();
  let held = false;
  const launch = await startServer({
    stateDir, webRoot: stateDir, holder: new FakeHolder(), portBase: Number(port), portLimit: Number(port),
    commands: { claude: fake, chatClock: new FakeClock(), workspaceAllowed: () => true,
      chatWorkspaceGate: () => held ? new Promise<boolean>(() => {}) : true },
  });
  // As bin.ts stops.
  process.on("SIGTERM", () => void launch.stop().finally(() => process.exit()));

  const peer = new WireClient(launch, true, 4000);
  const { serverLaunchId } = await peer.open();
  await peer.snapshot();
  const opened = await peer.command(command("session.open", { projectRoot: root, profile: "conversation", title: "Queue chat" }));
  const chat = { agentId: opened.result!.agentId!, sessionId: opened.result!.sessionId! };
  const watchId = crypto.randomUUID();
  peer.send({ type: "chat.watch", ...chat, watchId });
  const until = (predicate: (view: View) => boolean) => peer.find((frame): frame is View =>
    !(frame instanceof Uint8Array) && frame.type === "chat.view" && frame.watchId === watchId && predicate(frame));
  const { generation } = await until((view) => view.state === "ready");
  const send = (op: "chat.send" | "chat.queue", text: string) =>
    peer.command({ ...command(op, { ...chat, generation, text, effort: "default" }), serverLaunchId });

  const prompts: Ready["prompts"] = [];
  const query = (await send("chat.send", "first"), await fake.liveQuery(0));
  const take = async () => {
    const prompt = (await query.nextPrompt())!;
    prompts.push({ uuid: String(prompt.uuid), text: String(prompt.message.content) });
    return prompt;
  };
  const answer = (prompt: SDKUserMessage) => {
    query.echo(prompt);
    query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "ok" });
    query.result();
  };
  query.init();
  const first = await take();
  query.echo(first);
  await until((view) => !!view.turn?.delivered);
  await send("chat.queue", second);
  await send("chat.queue", third);
  const waiting = await until((view) => view.queue?.items.length === 2);

  if (step !== "waiting") {
    held = step === "started";
    answer(first);
    await until((view) => view.turn?.id !== waiting.turn!.id && view.queue?.items.length === 1);
    if (step !== "started") {
      const prompt = await take();
      if (step === "delivered") {
        query.echo(prompt);
        await until((view) => view.turn?.id !== waiting.turn!.id && !!view.turn?.delivered);
      } else if (step === "back") {
        query.emit({ type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" });
        query.result(true);
        await until((view) => !!view.queue?.paused && view.queue.items.length === 2);
      }
    }
  }
  console.log(JSON.stringify({ chat, nativeId: query.options.sessionId!, prompts } satisfies Ready));
}
