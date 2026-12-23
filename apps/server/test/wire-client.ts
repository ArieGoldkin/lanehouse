import { expect } from "bun:test";
import { parse } from "valibot";
import type { LaunchEndpoint } from "../src/state.ts";
import {
  PROTOCOL_VERSION, ServerMessageSchema, SUBPROTOCOL,
  type ClientMessage, type Command, type Cursor, type Entity, type ServerMessage,
} from "../../../packages/contracts/src/index.ts";

type Frame = ServerMessage | Uint8Array;
type Message<Type extends ServerMessage["type"]> = Extract<ServerMessage, { type: Type }>;
const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

export class WireClient {
  readonly socket: WebSocket;
  private queue: Frame[] = [];
  private changed = Promise.withResolvers<void>();
  private failure: unknown;
  private streamId?: string;
  readonly closed = Promise.withResolvers<CloseEvent>();

  constructor({ url, token }: LaunchEndpoint, private readonly autoAckChanges = false, private readonly frameTimeout = 2500, ticket?: string) {
    const origin = new URL(url);
    this.socket = new BunWebSocket("ws://" + origin.host + "/ws" + (ticket ? `?ticket=${ticket}` : ""), {
      headers: ticket ? { origin: origin.origin } : { authorization: "Bearer " + token },
      protocols: [SUBPROTOCOL],
    });
    this.socket.binaryType = "arraybuffer";
    this.socket.onmessage = ({ data }) => {
      try {
        const frame = typeof data === "string" ? parse(ServerMessageSchema, JSON.parse(data)) : new Uint8Array(data);
        if (this.autoAckChanges && !(frame instanceof Uint8Array) && frame.type === "state.change" && this.streamId) {
          this.ack({ streamId: this.streamId, afterSeq: frame.seq });
        } else {
          this.queue.push(frame);
        }
      } catch (error) {
        this.failure = error;
      }
      this.changed.resolve();
    };
    this.socket.onclose = (event) => {
      this.closed.resolve(event);
      this.changed.resolve();
    };
  }

  static async page(launch: LaunchEndpoint) {
    const origin = new URL(launch.url).origin;
    const post = (path: string, headers: Record<string, string>) => fetch(new URL(path, origin), {
      method: "POST", headers: { origin, ...headers },
    });
    const { code } = await (await post("/api/launch/code", { authorization: `Bearer ${launch.token}` })).json();
    const paired = await post("/lanehouse/session", { authorization: `Bearer ${code}` });
    const { token } = await (await post("/lanehouse/session", {
      cookie: paired.headers.get("set-cookie")!.split(";")[0]!,
      "x-lanehouse-page-proof": paired.headers.get("x-lanehouse-page-proof")!,
    })).json();
    const { ticket } = await (await post("/api/ws-ticket", { authorization: `Bearer ${token}` })).json();
    return new WireClient(launch, true, 4000, ticket);
  }

  async upgraded() {
    await new Promise<void>((resolve, reject) => {
      this.socket.onopen = () => resolve();
      this.socket.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    expect(this.socket.protocol).toBe(SUBPROTOCOL);
  }

  async open(cursor?: Cursor) {
    await this.upgraded();
    this.send({ type: "hello", version: PROTOCOL_VERSION, cursor });
    return this.take("welcome");
  }

  send(frame: ClientMessage) {
    this.socket.send(JSON.stringify(frame));
  }

  take<Type extends ServerMessage["type"]>(type: Type): Promise<Message<Type>> {
    return this.find((frame): frame is Message<Type> => !(frame instanceof Uint8Array) && frame.type === type);
  }

  binary() {
    return this.find((frame): frame is Uint8Array => frame instanceof Uint8Array);
  }

  async command(command: Command) {
    this.send(command);
    const ack = await this.find((frame): frame is Message<"command.ack"> =>
      !(frame instanceof Uint8Array) && frame.type === "command.ack" && frame.requestId === command.requestId);
    expect(ack.commandId).toBe(command.commandId);
    return ack;
  }

  async snapshot(initial?: Message<"state.snapshot.begin">) {
    const begin = initial ?? await this.take("state.snapshot.begin");
    this.streamId = begin.cursor.streamId;
    const rows: Entity[] = [];
    for (;;) {
      const frame = await this.find((item): item is Message<"state.snapshot.part" | "state.snapshot.end"> =>
        !(item instanceof Uint8Array) && (item.type === "state.snapshot.part" || item.type === "state.snapshot.end"));
      expect(frame.snapshotId).toBe(begin.snapshotId);
      if (frame.type === "state.snapshot.end") break;
      rows.push(...frame.rows);
      this.send({ type: "state.snapshot.ack", snapshotId: begin.snapshotId, part: frame.part });
    }
    this.ack(begin.cursor);
    expect((await this.take("state.ready")).cursor).toEqual(begin.cursor);
    return { rows, cursor: begin.cursor };
  }

  ack(cursor: Cursor) {
    this.send({ type: "state.ack", streamId: cursor.streamId, seq: cursor.afterSeq });
  }

  async find<T extends Frame>(predicate: (frame: Frame) => frame is T): Promise<T> {
    const timer = Promise.withResolvers<never>();
    const handle = setTimeout(() => timer.reject(new Error("Timed out waiting for a WebSocket frame")), this.frameTimeout);
    try {
      for (;;) {
        if (this.failure) throw this.failure;
        const index = this.queue.findIndex(predicate);
        if (index >= 0) return this.queue.splice(index, 1)[0] as T;
        if (this.socket.readyState === WebSocket.CLOSED) throw new Error("Socket closed before expected frame");
        const prior = this.changed;
        await Promise.race([prior.promise, timer.promise]);
        if (prior === this.changed) this.changed = Promise.withResolvers<void>();
      }
    } finally {
      clearTimeout(handle);
    }
  }
}

export function command<Operation extends Command["op"]>(
  op: Operation, args: Extract<Command, { op: Operation }>["args"], id = Bun.randomUUIDv7(),
) {
  return { type: "command", op, commandId: id, requestId: crypto.randomUUID(), args } as Extract<Command, { op: Operation }>;
}

export async function settle(peer: WireClient, commandId: string, timeout = 3000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const requestId = crypto.randomUUID();
    peer.send({ type: "command.status", commandId, requestId });
    const receipt = await peer.find((frame): frame is Message<"command.ack"> =>
      !(frame instanceof Uint8Array) && frame.type === "command.ack" && frame.requestId === requestId);
    if (receipt.status !== "accepted") return receipt;
    await Bun.sleep(5);
  }
  throw new Error("Command did not settle");
}
