import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Command } from "../../../packages/contracts/src/index.ts";
import { CommandService } from "../src/commands.ts";
import { HolderFault, HolderProjection, HolderStartupError, type HolderDescriptor, type SpawnSpec } from "../src/holder.ts";
import { StateStore } from "../src/store.ts";
import { FakeHolder } from "./fake-holder.ts";

let dir: string;
let store: StateStore;
let holder: FakeHolder;
let projection: HolderProjection;
let service: CommandService;
let launchId: string;
const allowed = { canControl: () => true };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lanehouse-command-"));
  store = new StateStore(dir);
  holder = new FakeHolder();
  projection = new HolderProjection(store, holder);
  await projection.start();
  launchId = crypto.randomUUID();
  service = new CommandService(store, projection, launchId);
});

afterEach(async () => {
  service.close();
  projection.close();
  store.close();
  await rm(dir, { recursive: true, force: true });
});

async function session() {
  const command: Command = {
    type: "command", op: "session.open", requestId: "one", commandId: Bun.randomUUIDv7(),
    args: { projectRoot: dir },
  };
  const first = await service.run(command, allowed);
  expect(first.status).toBe("applied");
  return { command, sessionId: first.result!.sessionId! };
}

async function finalReceipt(id: string) {
  for (let i = 0; i < 100; i++) {
    const receipt = service.status(id);
    if (receipt && receipt.status !== "accepted") return receipt;
    await Bun.sleep(5);
  }
  throw new Error("Receipt did not settle");
}

test("changing a project lead rejects a connection that is no longer ready without saving a receipt", async () => {
  const { sessionId } = await session();
  const { projectId } = store.get("session", sessionId)!;
  const change: Command = {
    type: "command", op: "project.set_lead", requestId: "lead", commandId: Bun.randomUUIDv7(),
    args: { projectId, sessionId: null, expectedSessionId: null },
  };
  expect(await service.run(change, { ...allowed, isActive: () => false })).toEqual({
    status: "rejected", code: "NOT_READY",
  });
  expect(await service.run(change, { ...allowed, isActive: () => true })).toEqual({ status: "applied" });
});

test("terminal open is rejected before reserving an ordinal while the holder drains", async () => {
  const { sessionId } = await session();
  projection.ingest({ ...await holder.inventory(), draining: true });
  const open: Command = {
    type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  expect(await service.run(open, allowed)).toEqual({ status: "rejected", code: "UNAVAILABLE" });
  expect(holder.spawnCalls).toEqual([]);
  expect(store.activeTerminals()).toEqual([]);
});

test("a definitive shell spawn failure records a failed start for the browser", async () => {
  const { sessionId } = await session();
  const spawn = spyOn(holder, "spawn").mockRejectedValue(new HolderFault("rejected", "SPAWN_FAILED"));
  try {
    const open: Command = {
      type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
      args: { sessionId, grid: { cols: 80, rows: 24 } },
    };
    const initial = await service.run(open, allowed);
    expect(initial.status).toBe("accepted");
    expect(await finalReceipt(open.commandId)).toMatchObject({ status: "rejected" });
    expect(store.get("terminal", initial.result!.terminalId!)).toMatchObject({
      lifecycle: "exited", exit: { reason: "start_failed" },
    });
  } finally { spawn.mockRestore(); }
});

test("an agent spawn failure keeps the generic terminal exit reason", async () => {
  const { sessionId } = await session();
  const spawn = spyOn(holder, "spawn").mockRejectedValue(new HolderFault("rejected", "SPAWN_FAILED"));
  try {
    const start: Command = {
      type: "command", op: "agent.start", requestId: "start", commandId: Bun.randomUUIDv7(),
      args: { sessionId, role: "lead", grid: { cols: 80, rows: 24 } },
    };
    const initial = await service.run(start, allowed);
    expect(initial).toMatchObject({ status: "accepted", result: { agentId: expect.any(String) } });
    expect(await finalReceipt(start.commandId)).toMatchObject({ status: "rejected" });
    expect(store.get("terminal", initial.result!.terminalId!)).toMatchObject({
      agentId: initial.result!.agentId, lifecycle: "exited", exit: { reason: "start_unconfirmed" },
    });
  } finally { spawn.mockRestore(); }
});

test("holder startup failures keep their reason in the receipt and log each distinct error once", async () => {
  const { sessionId } = await session();
  const log = spyOn(console, "error").mockImplementation(() => {});
  const inventory = spyOn(holder, "inventory");
  try {
    for (const [kind, message] of [
      ["incompatible", "Stop the holder before upgrading."],
      ["socket_directory", "Cannot use the private terminal socket directory."],
      ["incompatible", "Stop the holder before upgrading."],
      ["state_permissions", "Unsafe holder state permissions"],
      ["timeout", "Timed out waiting for the terminal holder."],
      ["unknown", "Invalid holder launch record"],
    ] as const) {
      inventory.mockRejectedValue(new HolderStartupError(message, kind));
      await projection.start();
      const open: Command = {
        type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
        args: { sessionId, grid: { cols: 80, rows: 24 } },
      };
      const rejected = await service.run(open, allowed);
      expect(rejected).toEqual({ status: "rejected", code: "TERMINAL_SERVICE_UNAVAILABLE", holderStartupReason: kind });
      expect(service.status(open.commandId)).toEqual(rejected);
    }
    expect(log.mock.calls).toEqual([
      ["Stop the holder before upgrading."],
      ["Cannot use the private terminal socket directory."],
      ["Unsafe holder state permissions"],
      ["Timed out waiting for the terminal holder."],
      ["Invalid holder launch record"],
    ]);
  } finally {
    inventory.mockRestore();
    log.mockRestore();
  }
});

test("durable retry returns the prior receipt, conflicting arguments cannot re-execute", async () => {
  const { command, sessionId } = await session();
  expect(await service.run({ ...command, requestId: "two" }, allowed))
    .toEqual({ status: "applied", result: { sessionId } });
  expect(await service.run({ ...command, args: { ...command.args, title: "Other" } }, allowed))
    .toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  expect(store.sessionCount()).toBe(1);
});

test.each([-(24 * 60 * 60 * 1000 + 1000), 2 * 60 * 1000 + 1000])(
  "durable IDs outside the permitted time window are rejected (%d ms)",
  async (offset) => {
    const command: Command = {
      type: "command", op: "session.open", requestId: "time-window",
      commandId: Bun.randomUUIDv7("hex", Date.now() + offset), args: { projectRoot: dir },
    };
    expect(await service.run(command, allowed)).toEqual({ status: "rejected", code: "COMMAND_ID_EXPIRED" });
    expect(store.sessionCount()).toBe(0);
  },
);

test("live commands cannot reuse an ID already reserved by a durable command", async () => {
  const { command } = await session();
  const input: Command = {
    type: "command", op: "terminal.input", requestId: "reused", commandId: command.commandId, serverLaunchId: launchId,
    args: { terminalId: crypto.randomUUID(), holderEpoch: holder.epoch, subscriptionId: 1, bytes: "AAEC" },
  };
  expect(await service.run(input, allowed)).toEqual({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  expect(holder.inputs).toEqual([]);
});

test("a live command ID beyond the two-minute future skew never reaches the holder", async () => {
  const { sessionId } = await session();
  const open: Command = {
    type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  await service.run(open, allowed);
  const terminalId = (await finalReceipt(open.commandId)).result!.terminalId!;
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const input: Command = {
      type: "command", op: "terminal.input", requestId: "future",
      commandId: Bun.randomUUIDv7("hex", now + 120_001), serverLaunchId: launchId,
      args: { terminalId, holderEpoch: holder.epoch, subscriptionId: 1, bytes: "AAEC" },
    };
    expect(await service.run(input, allowed)).toEqual({ status: "rejected", code: "COMMAND_ID_EXPIRED" });
    expect(holder.inputs).toEqual([]);
    expect(await service.run({ ...input, commandId: Bun.randomUUIDv7("hex", now + 120_000) }, allowed))
      .toEqual({ status: "applied" });
    expect(holder.inputs).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
});

test("a lost spawn reply is reconciled by original ID and runs only once", async () => {
  const { sessionId } = await session();
  holder.loseSpawnReply = true;
  const command: Command = {
    type: "command", op: "terminal.open", requestId: "start", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  const initial = await service.run(command, allowed);
  expect(initial).toMatchObject({ status: "accepted" });
  expect(await finalReceipt(command.commandId)).toEqual({ status: "applied", result: initial.result });
  expect(await service.run({ ...command, requestId: "again" }, allowed)).toMatchObject({ status: "applied" });
  expect(holder.spawnCalls).toEqual([initial.result!.terminalId!]);
});

test("a lost reply before admission does not replay a spawn or leave a live reservation", async () => {
  const { sessionId } = await session();
  holder.failSpawnBeforeAdmission = true;
  const command: Command = {
    type: "command", op: "terminal.open", requestId: "start", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  const initial = await service.run(command, allowed);
  expect(initial.status).toBe("accepted");
  expect(await finalReceipt(command.commandId)).toMatchObject({ status: "outcome_unknown" });
  expect(store.activeTerminals()).toEqual([]);
  expect((await service.run(command, allowed)).status).toBe("outcome_unknown");
  expect(holder.spawnCalls).toHaveLength(1);
});

async function reserveUnconfirmedStart() {
  const { sessionId } = await session();
  let spec: SpawnSpec | undefined;
  const spawn = holder.spawn.bind(holder);
  const capture = spyOn(holder, "spawn").mockImplementation((input) => {
    spec = input;
    return spawn(input);
  });
  holder.failSpawnBeforeAdmission = true;
  try {
    const command: Command = {
      type: "command", op: "terminal.open", requestId: "delayed", commandId: Bun.randomUUIDv7(),
      args: { sessionId, grid: { cols: 80, rows: 24 } },
    };
    expect((await service.run(command, allowed)).status).toBe("accepted");
    expect((await finalReceipt(command.commandId)).status).toBe("outcome_unknown");
    if (!spec) throw new Error("Missing spawn specification");
    return spec;
  } finally {
    holder.failSpawnBeforeAdmission = false;
    capture.mockRestore();
  }
}

test("the server stops a terminal admitted after it recorded an unknown outcome", async () => {
  const spec = await reserveUnconfirmedStart();
  const stopped = Promise.withResolvers<void>();
  const stop = holder.stop.bind(holder);
  const capture = spyOn(holder, "stop").mockImplementation(async (target) => {
    await stop(target);
    stopped.resolve();
  });
  try {
    await holder.spawn(spec);
    await stopped.promise;
    expect(holder.terms.get(spec.terminalId)?.lifecycle).toBe("exited");
    expect(store.activeTerminals()).toEqual([]);
  } finally {
    capture.mockRestore();
  }
}, 1000);

test("an explicit stop reaches the holder for a terminal ended with an unconfirmed start", async () => {
  const spec = await reserveUnconfirmedStart();
  holder.watchers.clear();
  await holder.spawn(spec);
  const target = { terminalId: spec.terminalId, holderEpoch: spec.holderEpoch };
  expect(store.get("terminal", target.terminalId)?.exit?.reason).toBe("start_unconfirmed");
  const stop: Command = {
    type: "command", op: "terminal.stop", requestId: "stop-unconfirmed", commandId: Bun.randomUUIDv7(), args: target,
  };
  expect((await service.run(stop, allowed)).status).toBe("accepted");
  expect((await finalReceipt(stop.commandId)).status).toBe("applied");
  expect(holder.terms.get(target.terminalId)?.lifecycle).toBe("exited");
});

test("ambiguous input stays launch-scoped, retains no durable receipt and is never repeated", async () => {
  const { sessionId } = await session();
  const open: Command = {
    type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  await service.run(open, allowed);
  const terminalId = (await finalReceipt(open.commandId)).result!.terminalId!;
  holder.ambiguousInput = true;
  const command: Command = {
    type: "command", op: "terminal.input", requestId: "input", commandId: Bun.randomUUIDv7(), serverLaunchId: launchId,
    args: { terminalId, holderEpoch: holder.epoch, subscriptionId: 1, bytes: "AAEC" },
  };
  expect(await service.run(command, allowed)).toEqual({ status: "outcome_unknown", code: "OUTCOME_UNKNOWN" });
  expect(await service.run(command, allowed)).toEqual({ status: "outcome_unknown", code: "OUTCOME_UNKNOWN" });
  expect(await service.run({ ...command, serverLaunchId: crypto.randomUUID() }, allowed))
    .toEqual({ status: "rejected", code: "WRONG_LAUNCH" });
  expect(holder.inputs).toHaveLength(1);
  expect(store.receipt(command.commandId)).toBeUndefined();
});

test("a pending stop resumes against the same holder and settles after server restart", async () => {
  const { sessionId } = await session();
  const open: Command = {
    type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  await service.run(open, allowed);
  const terminalId = (await finalReceipt(open.commandId)).result!.terminalId!;
  const commandId = Bun.randomUUIDv7();
  const terminal = store.get("terminal", terminalId)!;
  service.close();
  projection.close();
  store.write(() => {
    store.put({ entity: "terminal", value: { ...terminal, lifecycle: "stopping" } });
    store.saveReceipt({
      id: commandId, terminalId, expiresAt: Date.now() + 5000, fingerprint: "synthetic-stop", intent: "stop",
      receipt: { status: "accepted", result: { terminalId } },
    });
  });
  projection = new HolderProjection(store, holder);
  service = new CommandService(store, projection, crypto.randomUUID());
  await projection.start();
  expect(await finalReceipt(commandId)).toMatchObject({ status: "applied", result: { terminalId } });
  expect(store.get("terminal", terminalId)?.lifecycle).toBe("exited");
});

test("a retry on a new subscription gets the original input receipt", async () => {
  const { sessionId } = await session();
  const open: Command = {
    type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
    args: { sessionId, grid: { cols: 80, rows: 24 } },
  };
  await service.run(open, allowed);
  const terminalId = (await finalReceipt(open.commandId)).result!.terminalId!;
  const input: Command = {
    type: "command", op: "terminal.input", requestId: "input", commandId: Bun.randomUUIDv7(), serverLaunchId: launchId,
    args: { terminalId, holderEpoch: holder.epoch, subscriptionId: 1, bytes: "AAEC" },
  };
  expect(await service.run(input, allowed)).toEqual({ status: "applied" });
  expect(await service.run({ ...input, args: { ...input.args, subscriptionId: 2 } }, allowed))
    .toEqual({ status: "applied" });
  expect(holder.inputs).toHaveLength(1);
});

test("reconnect rejects a queued start that the server never sent", async () => {
  const { sessionId } = await session();
  const held = Promise.withResolvers<HolderDescriptor>();
  const sent = Promise.withResolvers<void>();
  const spawn = spyOn(holder, "spawn").mockImplementation(() => { sent.resolve(); return held.promise; });
  try {
    const open: Command = {
      type: "command", op: "terminal.open", requestId: "open", commandId: Bun.randomUUIDv7(),
      args: { sessionId, grid: { cols: 80, rows: 24 } },
    };
    expect((await service.run(open, allowed)).status).toBe("accepted");
    await sent.promise;
    const queued = { ...open, commandId: Bun.randomUUIDv7() };
    expect((await service.run(queued, allowed)).status).toBe("accepted");
    projection.ingest(await holder.inventory(), true);
    expect(service.status(open.commandId)?.status).toBe("outcome_unknown");
    expect(service.status(queued.commandId)).toMatchObject({ status: "rejected", code: "UNAVAILABLE" });
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    held.reject(new HolderFault("ambiguous"));
    await Bun.sleep(0);
    spawn.mockRestore();
  }
});
