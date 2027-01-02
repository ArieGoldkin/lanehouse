import { expect, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSettings, Entity, ServerMessage } from "../../../packages/contracts/src/index.ts";
import type { CliIo } from "../src/lanes/cli.ts";
import { startServer } from "../src/server.ts";
import { FakeClaude, FakeClock, type FakeQuery } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";
import { command, WireClient } from "./wire-client.ts";

// For every file that uses this fixture, its setup included: CI machines pause for up to 6 s now and then. A file can
// still set its own limit.
setDefaultTimeout(12_000);

export type Chat = { agentId: string; sessionId: string };
type View = Extract<ServerMessage, { type: "chat.view" }>;

// A Lanehouse server on the fake Claude port, with helpers to open chats, make a lead and run agent CLI calls.
export class LaneWorld {
  dir!: string;
  root!: string;
  ports!: PortLease;
  launch!: Awaited<ReturnType<typeof startServer>>;
  readonly fake = new FakeClaude();
  readonly clock = new FakeClock();
  readonly queries = new Map<string, FakeQuery>();
  // One holder for the whole world, so a terminal lane outlives a server restart as it does in the real holder.
  readonly holder = new FakeHolder();
  // Why a Codex chat cannot start here; undefined: it can.
  codexReason: string | undefined;
  codexTerminalStop = true;
  // Whether this Codex can lead. Here every Codex takes role notices in an open chat.
  codexCanLead = true;
  codexLeadId?: string;
  // The built page, for a browser test.
  webRoot?: string;
  updateEnabled = false;
  requestEnvironment?: Record<string, string>;
  chatWorkspaceGate?: (root: string) => boolean | Promise<boolean>;
  // What a new Claude chat starts on: none by default here (these tests are about lanes, not the new-chat default);
  // undefined: Lanehouse's own default, as the product runs.
  claudeChatDefaults: ChatSettings | undefined = {};

  async setUp(prefix = "lanehouse-lanes-") {
    this.dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    this.root = await mkdtemp(join(this.dir, "project-"));
    this.ports = await reserveTestPorts();
    await this.start();
  }

  async tearDown() {
    await this.launch?.stop();
    this.ports?.release();
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }

  async start() {
    this.launch = await startServer({
      stateDir: this.dir, webRoot: this.webRoot ?? this.dir, holder: this.holder, ...this.ports.range,
      ...(this.updateEnabled && { update: { checkout: this.root } }),
      commands: { claude: this.fake, chatClock: this.clock, workspaceAllowed: () => true,
        chatWorkspaceGate: this.chatWorkspaceGate,
        requestEnvironment: this.requestEnvironment ?? { PATH: "" },
        ...(this.claudeChatDefaults && { claudeChatDefaults: this.claudeChatDefaults }),
        // A Codex chat lane runs on the fake app server.
        codexChat: { command: process.execPath, args: [join(import.meta.dir, "fake-app-server.ts")], unavailable: () => this.codexReason,
          terminalStop: () => this.codexTerminalStop,
          nativePlan: () => true,
          canLead: () => this.codexCanLead,
          takesNotices: () => true,
          // A fixed isolation; codex-isolation.test.ts reads the real one.
          env: (id) => ({ PATH: process.env.PATH ?? "", FAKE_STATE: join(this.dir, "fake-codex-state.json"),
            ...(id && id === this.codexLeadId && { FAKE_THREAD_ID: id, FAKE_STATE: join(this.dir, "fake-lead.json") }),
            FAKE_INIT_FAIL: join(this.dir, "codex-init-fail"), FAKE_MODELS: join(this.dir, "codex-models.json") }) } },
    });
  }

  async wire<T>(work: (peer: WireClient, launchId: string, rows: Entity[]) => Promise<T>, page = false) {
    const peer = page ? await WireClient.page(this.launch) : new WireClient(this.launch, true, 4000);
    try {
      const welcome = await peer.open();
      const { rows } = await peer.snapshot();
      return await work(peer, welcome.serverLaunchId, rows);
    } finally {
      peer.socket.close();
    }
  }

  async openChat(title = "Chat"): Promise<Chat> {
    return this.wire(async (peer) => {
      const ack = await peer.command(command("session.open", { projectRoot: this.root, profile: "conversation", title }));
      expect(ack.status).toBe("applied");
      return { agentId: ack.result!.agentId!, sessionId: ack.result!.sessionId! };
    });
  }

  async projectId() {
    return this.wire(async (_peer, _launchId, rows) => {
      const project = rows.find((row) => row.entity === "project" && row.value.root === this.root);
      if (project?.entity !== "project") throw new Error("Missing project");
      return project.value.id;
    });
  }

  async setLead(chat: Chat | null, expected: Chat | null) {
    const projectId = await this.projectId();
    await this.wire(async (peer) => {
      const receipt = await peer.command(command("project.set_lead", {
        projectId, sessionId: chat?.sessionId ?? null, expectedSessionId: expected?.sessionId ?? null,
      }));
      expect(receipt.status).toBe("applied");
    });
  }

  async closeChat(chat: Chat) {
    await this.wire(async (peer) => {
      expect((await peer.command(command("session.close", { sessionId: chat.sessionId }))).status).toBe("applied");
    });
  }

  // Sends `text` from the browser and plays a complete turn on the fake port that replies `reply`.
  async say(chat: Chat, text: string, reply = "ok", approvals?: true) {
    return this.wire(async (peer, launchId) => {
      const ready = await this.view(peer, chat);
      const before = this.fake.queries.length;
      const ack = await peer.command({ ...command("chat.send", { ...chat, generation: ready.generation, text, effort: "default", approvals }), serverLaunchId: launchId });
      expect(ack.status).toBe("accepted");
      const query = await this.reply(chat, reply, before);
      await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
        && frame.turn?.id === ack.result?.turnId && frame.turn?.outcome === "completed");
      return query;
    });
  }

  // Plays the next prompt of `chat` on the fake port to a reply. `before` is the query count before the send.
  async reply(chat: Chat, reply: string, before = this.fake.queries.length - 1) {
    let query = this.queries.get(chat.agentId);
    const prompt = query && !query.closed ? await query.nextPrompt() : undefined;
    if (!prompt) {
      query = await this.fake.liveQuery(before);
      this.queries.set(chat.agentId, query);
      query.init();
    }
    const sent = prompt ?? (await query!.nextPrompt())!;
    query!.echo(sent);
    query!.final(`msg_${crypto.randomUUID()}`, { type: "text", text: reply });
    query!.result();
    return query!;
  }

  async finishLaneWake({ agentId, sessionId }: Chat, text: string) {
    const query = this.queries.get(agentId)!;
    const prompt = (await query.nextPrompt())!;
    expect(JSON.stringify(prompt.message.content)).toContain(text);
    await this.wire(async (peer) => {
      const { turn } = await this.view(peer, { agentId, sessionId });
      expect(turn?.outcome).toBe("running");
      query.echo(prompt);
      query.final(`msg_${crypto.randomUUID()}`, { type: "text", text: "I saw the lane's update." });
      query.result();
      await peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
        && frame.turn?.id === turn?.id && frame.turn?.outcome === "completed");
    });
  }

  async view(peer: WireClient, chat: Chat) {
    const watchId = crypto.randomUUID();
    peer.send({ type: "chat.watch", ...chat, watchId });
    return peer.find((frame): frame is View => !(frame instanceof Uint8Array) && frame.type === "chat.view"
      && frame.watchId === watchId && frame.state !== "loading");
  }

  // The agent's env as its process got it: the token file Lanehouse gave it.
  tokenFile(chat: Chat) {
    const full = join(this.dir, "agents", `${chat.agentId}.full.token`);
    return existsSync(full) ? full : join(this.dir, "agents", `${chat.agentId}.token`);
  }

  io(chat: Chat | undefined): CliIo & { stdout: string[]; stderr: string[] } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      env: chat ? { LANEHOUSE_AGENT_TOKEN_FILE: this.tokenFile(chat) } : {},
      out: (line) => stdout.push(line), err: (line) => stderr.push(line), stdout, stderr,
    };
  }

  async token(chat: Chat) { return (await readFile(this.tokenFile(chat), "utf8")).trim(); }
}
