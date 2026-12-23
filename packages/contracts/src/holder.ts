export const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_PTY_BYTES = 16 * 1024;
export const MAX_ACTIVE = 32;
export const MAX_EXITED = 8;
export const MAX_INVENTORY_ROWS = MAX_ACTIVE + MAX_EXITED;
export const MAX_IN_FLIGHT = 32;
export const OUTPUT_WINDOW = 512 * 1024;
export const CONTROL_WINDOW = 64 * 1024;
export const RPC_TIMEOUT_MS = 5_000;
export const HEARTBEAT_MS = 2_000;
export const MAX_COLS = 400;
export const HOLDER_VERSION = { major: 1, minor: 1 } as const;

export type Grid = { cols: number; rows: number };
export type Version = { major: number; minor: number };
export type VersionOffer = { major: number; minMinor: number; maxMinor: number };
export type TerminalKey = { terminalId: string; epoch: string };
export type SpawnSpec = TerminalKey & {
  ordinal: number;
  name: string;
  role: string;
  profile: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  grid: Grid;
};
export type Exit = {
  code: number | null;
  signal: string | null;
  at: number;
  incomplete: boolean;
  /** Exit was observed, but cleanup of the owned session could not be confirmed. */
  cleanupFailed: boolean;
};
export type TerminalDescriptor = Omit<SpawnSpec, "argv" | "env"> & {
  pid: number | null;
  processIdentity: string | null;
  startedAt: number;
  lifecycle: "starting" | "running" | "stopping" | "draining" | "exited";
  exit: Exit | null;
};
export type ReplayCut = {
  firstAvailableSeq: number;
  throughSeq: number;
  startSeq: number;
  grid: Grid;
  reset: boolean;
  truncated: boolean;
};
export type TerminalSignal = "SIGHUP" | "SIGINT" | "SIGTERM" | "SIGKILL";
type Operations = {
  hello: { versions: VersionOffer };
  ping: Record<never, never>;
  inventory: { watch: boolean };
  spawn: SpawnSpec;
  attach: TerminalKey & { afterSeq?: number; control: boolean };
  claim: { subscriptionId: number };
  ack: { subscriptionId: number; seq: number };
  detach: { subscriptionId: number };
  input: { subscriptionId: number; data: string; bytes: number };
  resize: { subscriptionId: number; grid: Grid };
  /** Signals the owned root. Send Ctrl-C as input to interrupt the foreground job. */
  signal: { subscriptionId: number; signal: TerminalSignal };
  stop: TerminalKey & { close: boolean };
  redraw: { subscriptionId: number };
  drain: { action: "begin" | "cancel" | "shutdown" };
  diagnostics: Record<never, never>;
};

export type Operation = keyof Operations;
export type Args<K extends Operation> = Operations[K];
export type Request<K extends Operation = Operation> = {
  [P in K]: { reqId: number; token: string; op: P } & Args<P>;
}[K];
export type TerminalDiagnostics = {
  active: number; exited: number; journalBytes: number; journalRecords: number;
  peakOutstandingBytes: number; truncations: number; resyncs: number; redraws: number;
};
export type InventoryBaseline = { epoch: string; seq: number; admittedOrdinal: number; draining: boolean };
export type Replies = {
  hello: { version: Version; epoch: string; pid: number };
  ping: null;
  inventory: InventoryBaseline;
  spawn: TerminalDescriptor;
  attach: ReplayCut & { subscriptionId: number; control: boolean };
  claim: { control: boolean };
  ack: null;
  detach: null;
  input: { written: number };
  resize: { grid: Grid; queued: boolean };
  signal: null;
  stop: TerminalDescriptor;
  redraw: { accepted: boolean };
  drain: { active: number; draining: boolean };
  diagnostics: TerminalDiagnostics;
};
export const ERROR_CODES = [
  "UNAUTHORIZED", "UNSUPPORTED_VERSION", "INVALID_REQUEST", "BUSY", "CAPACITY",
  "DRAINING", "NOT_FOUND", "WRONG_EPOCH", "CONFLICT", "STALE_ORDINAL", "BAD_CURSOR",
  "NOT_CONTROLLER", "NOT_RUNNING", "SPAWN_FAILED", "PTY_FAILED", "CLEANUP_FAILED",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];
export type Response =
  | { type: "response"; reqId: number; ok: true; value: unknown }
  | { type: "response"; reqId: number; ok: false; code: ErrorCode };
export type JournalRecord =
  | { kind: "output"; seq: number; data: Uint8Array }
  | { kind: "resize"; seq: number; grid: Grid }
  | { kind: "exit"; seq: number; exit: Exit };
export type JournalFrame = TerminalKey & { type: "terminal"; subscriptionId: number; seq: number } & (
  | { kind: "output"; data: string; bytes: number }
  | { kind: "resize"; grid: Grid }
  | { kind: "exit"; exit: Exit }
);
export type StreamFrame =
  | JournalFrame
  | (TerminalKey & { type: "live"; subscriptionId: number; throughSeq: number })
  | (TerminalKey & { type: "resync"; subscriptionId: number; reason: "gap" | "stalled" | "closed" })
  | (TerminalKey & { type: "redraw-failed"; subscriptionId: number; grid: Grid })
  | { type: "inventory-item"; descriptor: TerminalDescriptor }
  | { type: "inventory-ready"; seq: number }
  | (InventoryBaseline & { type: "inventory-change"; descriptor?: TerminalDescriptor; removed?: string })
  | { type: "inventory-resync" };
export type HolderFrame = Response | StreamFrame;

export function selectVersion(offer: VersionOffer): Version | null {
  const minor = Math.min(offer.maxMinor, HOLDER_VERSION.minor);
  return offer.major === HOLDER_VERSION.major && offer.minMinor <= minor ? { major: offer.major, minor } : null;
}

export function encodeFrame(value: unknown): Uint8Array {
  const frame = Buffer.from(JSON.stringify(value) + "\n");
  if (frame.byteLength > MAX_FRAME_BYTES + 1) throw new Error("Invalid frame size");
  return frame;
}

export class FrameReader {
  private readonly buffer = new Uint8Array(MAX_FRAME_BYTES);
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private length = 0;

  constructor(private readonly receive: (value: unknown) => void) {}

  push(bytes: Uint8Array): void {
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytes.length : newline;
      const size = end - start;
      if (this.length + size > this.buffer.length) throw new Error("Invalid frame size");
      this.buffer.set(bytes.subarray(start, end), this.length);
      this.length += size;
      if (newline === -1) return;
      const frame: unknown = JSON.parse(this.decoder.decode(this.buffer.subarray(0, this.length)));
      this.length = 0;
      this.receive(frame);
      start = newline + 1;
    }
  }
}

const utf8 = new TextEncoder();
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export function isInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
const isText = (value: unknown, max: number, min = 1): value is string =>
  typeof value === "string" && value.length >= min && value.length <= max &&
  !value.includes("\0") && utf8.encode(value).byteLength <= max;

export const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isSignal = (value: unknown): value is TerminalSignal =>
  value === "SIGINT" || value === "SIGTERM" || value === "SIGHUP" || value === "SIGKILL";
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

export function isGrid(value: unknown): value is Grid {
  return isObject(value) && exact(value, ["cols", "rows"]) &&
    isInteger(value.cols, 2, MAX_COLS) && isInteger(value.rows, 1, 200);
}

export function isVersionOffer(value: unknown): value is VersionOffer {
  return isObject(value) && exact(value, ["major", "minMinor", "maxMinor"]) &&
    isInteger(value.major, 1) && isInteger(value.minMinor) && isInteger(value.maxMinor, value.minMinor);
}

export function decodeBytes(data: string, length: number): Uint8Array {
  if (!isInteger(length, 1, MAX_PTY_BYTES) || data.length !== Math.ceil(length / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("Invalid PTY data");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length !== length || bytes.toString("base64") !== data) throw new Error("Invalid PTY data");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}

type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const keyFields: Fields = { terminalId: isUuid, epoch: isUuid };
const spawnFields: Fields = {
  ...keyFields,
  ordinal: (v) => isInteger(v, 1),
  name: (v) => isText(v, 512) && v.length <= 128,
  role: (v) => isText(v, 96),
  profile: (v) => isText(v, 96),
  cwd: (v) => isText(v, 4096) && v.length <= 1024 && v.startsWith("/"),
  grid: isGrid,
};
const subscription: Fields = { subscriptionId: (v) => isInteger(v, 1) };
const operations: Record<Operation, Fields> = {
  hello: { versions: isVersionOffer },
  ping: {},
  inventory: { watch: isBoolean },
  spawn: {
    ...spawnFields,
    argv: (v) => Array.isArray(v) && v.length > 0 && v.length <= 32 &&
      isText(v[0], 2048) && v.every((part: unknown) => isText(part, 2048, 0)),
    env: (v) => v === undefined || (isObject(v) && Object.entries(v).every(([key, value]) =>
      isText(key, MAX_FRAME_BYTES) && !key.includes("=") && isText(value, MAX_FRAME_BYTES, 0))),
  },
  attach: { ...keyFields, afterSeq: (v) => v === undefined || isInteger(v), control: isBoolean },
  claim: subscription,
  ack: { ...subscription, seq: isInteger },
  detach: subscription,
  input: { ...subscription, data: (v) => typeof v === "string", bytes: (v) => isInteger(v, 1, MAX_PTY_BYTES) },
  resize: { ...subscription, grid: isGrid },
  signal: { ...subscription, signal: isSignal },
  stop: { ...keyFields, close: isBoolean },
  redraw: subscription,
  drain: { action: (v) => v === "begin" || v === "cancel" || v === "shutdown" },
  diagnostics: {},
};

function matches(value: Record<string, unknown>, fields: Fields): boolean {
  return exact(value, Object.keys(fields)) && Object.entries(fields).every(([key, check]) => check(value[key]));
}

export function readRequest(value: unknown): Request {
  if (!isObject(value) || typeof value.op !== "string" || !Object.hasOwn(operations, value.op)) {
    throw new Error("Invalid operation");
  }
  const op = value.op as Operation;
  const { reqId, token, op: _op, ...args } = value;
  if (!isInteger(reqId, 1) || !isToken(token) || !matches(args, operations[op])) {
    throw new Error("Invalid request");
  }
  if (op === "input") decodeBytes(args.data as string, args.bytes as number);
  if (op === "spawn" && args.env === undefined) return { ...value, env: {} } as Request;
  return value as Request;
}

const exitFields: Fields = {
  code: (v) => v === null || isInteger(v, 0, 255),
  signal: (v) => v === null || isText(v, 32),
  at: isInteger,
  incomplete: isBoolean,
  cleanupFailed: isBoolean,
};
const isExit = (v: unknown): v is Exit => isObject(v) && matches(v, exitFields);
export const isDescriptor = (v: unknown): v is TerminalDescriptor => isObject(v) && matches(v, {
  ...spawnFields,
  pid: (pid) => pid === null || isInteger(pid, 1),
  processIdentity: (identity) => identity === null || isText(identity, 256),
  startedAt: isInteger,
  lifecycle: (lifecycle) => ["starting", "running", "stopping", "draining", "exited"].includes(String(lifecycle)),
  exit: (exit) => exit === null || isExit(exit),
});
const baselineFields: Fields = { epoch: isUuid, seq: isInteger, admittedOrdinal: isInteger, draining: isBoolean };
const gridField: Fields = { grid: isGrid };
const versionField = (v: unknown) => isObject(v) && matches(v, { major: (v) => isInteger(v, 1), minor: isInteger });
const replies: Record<Operation, Check | Fields> = {
  hello: { version: versionField, epoch: isUuid, pid: (v) => isInteger(v, 1) },
  ping: (v) => v === null,
  inventory: baselineFields,
  spawn: isDescriptor,
  attach: {
    ...subscription, ...gridField, firstAvailableSeq: (v) => isInteger(v, 1), throughSeq: isInteger,
    startSeq: (v) => isInteger(v, 1), reset: isBoolean, truncated: isBoolean, control: isBoolean,
  },
  claim: { control: isBoolean },
  ack: (v) => v === null,
  detach: (v) => v === null,
  input: { written: (v) => isInteger(v, 0, MAX_PTY_BYTES) },
  resize: { ...gridField, queued: isBoolean },
  signal: (v) => v === null,
  stop: isDescriptor,
  redraw: { accepted: isBoolean },
  drain: { active: (v) => isInteger(v, 0, MAX_ACTIVE), draining: isBoolean },
  diagnostics: {
    active: isInteger, exited: isInteger, journalBytes: isInteger, journalRecords: isInteger,
    peakOutstandingBytes: isInteger, truncations: isInteger, resyncs: isInteger, redraws: isInteger,
  },
};

export function readReply<K extends Operation>(op: K, value: unknown): Replies[K] {
  const check = replies[op];
  if (!(typeof check === "function" ? check(value) : isObject(value) && matches(value, check))) {
    throw new Error("Invalid holder response");
  }
  return value as Replies[K];
}

const streamKey = { ...keyFields, ...subscription };
const streamFields: Record<string, Fields> = {
  live: { ...streamKey, throughSeq: isInteger },
  resync: { ...streamKey, reason: (v) => v === "gap" || v === "stalled" || v === "closed" },
  "redraw-failed": { ...streamKey, ...gridField },
  "inventory-item": { descriptor: isDescriptor },
  "inventory-ready": { seq: isInteger },
  "inventory-change": {
    ...baselineFields, descriptor: (v) => v === undefined || isDescriptor(v),
    removed: (v) => v === undefined || isUuid(v),
  },
  "inventory-resync": {},
};
const recordFields: Record<string, Fields> = {
  output: { bytes: (v) => isInteger(v, 1, MAX_PTY_BYTES), data: (v) => typeof v === "string" },
  resize: gridField,
  exit: { exit: isExit },
};

export function readHolderFrame(value: unknown): HolderFrame {
  if (!isObject(value)) throw new Error("Invalid holder frame");
  const { type, ...fields } = value;
  if (type === "response") {
    const base = { reqId: (v: unknown) => isInteger(v, 1), ok: isBoolean };
    const shape = fields.ok === true ? { ...base, value: () => Object.hasOwn(fields, "value") } :
      { ...base, code: (v: unknown) => ERROR_CODES.some((code) => code === v) };
    if (matches(fields, shape)) return value as HolderFrame;
  } else if (type === "terminal") {
    const { kind, ...record } = fields;
    if (typeof kind === "string" && Object.hasOwn(recordFields, kind) &&
        matches(record, { ...streamKey, seq: (v) => isInteger(v, 1), ...recordFields[kind] })) {
      if (kind === "output") decodeBytes(record.data as string, record.bytes as number);
      return value as HolderFrame;
    }
  } else if (typeof type === "string" && Object.hasOwn(streamFields, type) && matches(fields, streamFields[type]!)) {
    return value as HolderFrame;
  }
  throw new Error("Invalid holder frame");
}
