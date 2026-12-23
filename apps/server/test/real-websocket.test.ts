import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { processIdentity, stopOwned } from "../../holder/src/platform.ts";
import { readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { attach, echo, eventually, input, openSession, openTerminal, RealLaunch } from "./real-terminal-fixture.ts";
import { command, settle } from "./wire-client.ts";

test("a new terminal runs the account shell in login mode", async () => {
  const launch = await RealLaunch.create({ useAccountShell: true });
  try {
    const started = await launch.start();
    const { peer } = await launch.connect(started);
    const session = await openSession(peer, launch.directory);
    const terminal = await openTerminal(peer, session, launch.epoch);
    const row = (await launch.holderInventory()).terminals.find((item) => item.terminalId === terminal.terminalId);
    expect(row?.pid).toBeDefined();
    const args = execFileSync("/bin/ps", ["-p", String(row!.pid), "-o", "command="], { encoding: "utf8" }).trim();
    const shell = execFileSync("/usr/bin/id", ["-P"], { encoding: "utf8" }).trimEnd().split(":").at(-1);
    expect(shell).toMatch(/^\/.*$/);
    expect(args).toBe(shell + " -l");
  } finally { await launch.close(); }
}, 15_000);

test("a running server replaces a killed holder and records its old terminals as lost", async () => {
  const launch = await RealLaunch.create();
  let oldShell: ReturnType<typeof processIdentity> = null;
  try {
    const started = await launch.start();
    const holder = readHolderLaunch(launch.directory);
    const first = await launch.connect(started);
    const session = await openSession(first.peer, launch.directory);
    const target = await openTerminal(first.peer, session, holder.epoch);
    const active = await attach(first.peer, target);
    expect(active.control).toBe(true);
    const inventory = await launch.holderInventory();
    oldShell = processIdentity(inventory.terminals[0]!.pid!);
    expect(oldShell).not.toBeNull();
    process.kill(holder.pid, "SIGKILL");

    const replacement = await eventually(() => {
      try {
        const current = readHolderLaunch(launch.directory);
        return current.epoch !== holder.epoch ? current : undefined;
      } catch { return undefined; }
    }, 5_000);
    expect(replacement.pid).not.toBe(holder.pid);
    const current = await eventually(async () => {
      const connection = await launch.connect(started);
      if (connection.rows.some(({ entity, value }) =>
        entity === "terminal" && value.id === target.terminalId && value.lifecycle === "exited")) return connection;
      await launch.disconnect(connection.peer);
    });
    expect(current.serverLaunchId).toBe(first.serverLaunchId);
    expect(current.rows).toContainEqual(expect.objectContaining({ entity: "terminal", value: expect.objectContaining({
      id: target.terminalId, lifecycle: "exited", exit: expect.objectContaining({ reason: "holder_lost" }),
    }) }));
    const next = await openTerminal(current.peer, session, replacement.epoch);
    const { view } = await attach(current.peer, next);
    await echo(view, next, current.serverLaunchId, "replacement-holder");
  } finally {
    if (oldShell) await stopOwned(oldShell);
    await launch.close();
  }
}, 15_000);

test("a real WebSocket shell resizes, hands control off, resumes, survives a server kill, and stops", async () => {
  const launch = await RealLaunch.create();
  try {
    const started = await launch.start();
    const holder = readHolderLaunch(launch.directory);
    const first = await launch.connect(started);
    const session = await openSession(first.peer, launch.directory);
    const target = await openTerminal(first.peer, session, holder.epoch, "x".repeat(128));
    const active = await attach(first.peer, target);
    expect(active.control).toBe(true);
    expect((await input(active.view, target, first.serverLaunchId, "PS1=''; stty -echo\n")).status).toBe("applied");
    await echo(active.view, target, first.serverLaunchId, "original");

    const change = await first.peer.command({
      ...command("terminal.resize", { ...target, subscriptionId: active.view.subscriptionId, grid: { cols: 97, rows: 31 } }),
      serverLaunchId: first.serverLaunchId,
    });
    expect(change.status).toBe("applied");
    let resized = await active.view.next();
    while ("kind" in resized) resized = await active.view.next();
    expect(resized).toMatchObject({ type: "terminal.resize", grid: { cols: 97, rows: 31 } });
    expect((await input(active.view, target, first.serverLaunchId, "stty size\n")).status).toBe("applied");
    expect((await active.view.outputUntil("31 97")).output).toContain("31 97");
    expect((await input(active.view, target, first.serverLaunchId,
      'printf "defaults=%s:%s:%s; private=%s:%s:%s\\n" "$PATH" "$TERM" "${HOME:+set}" "$LANEHOUSE_PRIVATE" "$holder_token" "$SESSION_COOKIE"\n',
    )).status).toBe("applied");
    // The login shell can add system directories and reorder PATH.
    const defaults = (await active.view.outputUntil("private=::")).output;
    expect(defaults).toMatch(/defaults=(?:[^\r\n]*:)?\/fixture\/bin(?::[^\r\n]*)?:xterm-256color:set; private=::/);

    const waiting = await launch.connect(started);
    const second = await attach(waiting.peer, target);
    expect(second.control).toBe(false);
    expect((await input(second.view, target, waiting.serverLaunchId, "exit\n")).code).toBe("READ_ONLY");
    await launch.disconnect(first.peer);
    expect(await waiting.peer.take("terminal.control")).toMatchObject({ subscriptionId: second.view.subscriptionId, control: true });
    const cursor = second.view.cursor;
    const tail = await echo(second.view, target, waiting.serverLaunchId, "before-kill");

    await launch.stop("SIGKILL");
    const restarted = await launch.start();
    expect(readHolderLaunch(launch.directory)).toMatchObject({ pid: holder.pid, epoch: holder.epoch });
    const current = await launch.connect(restarted);
    expect(current.serverLaunchId).not.toBe(first.serverLaunchId);
    expect(current.rows).toContainEqual(expect.objectContaining({
      entity: "terminal", value: expect.objectContaining({ id: target.terminalId, lifecycle: "running" }),
    }));
    const resumed = await attach(current.peer, target, cursor);
    expect(resumed.cut).toMatchObject({ afterSeq: cursor, reset: false, grid: { cols: 97, rows: 31 } });
    expect(resumed.replay.slice(0, tail.records.length)).toEqual(tail.records);
    expect(resumed.control).toBe(true);
    await echo(resumed.view, target, current.serverLaunchId, "after-restart");
    const stop = command("terminal.stop", target);
    expect((await current.peer.command(stop)).status).toBe("accepted");
    expect((await settle(current.peer, stop.commandId)).status).toBe("applied");
    for (;;) {
      const record = await resumed.view.next();
      if (!("kind" in record) && record.type === "terminal.exit") break;
    }
  } finally { await launch.close(); }
}, 20_000);

test("a too-old WebSocket cursor resets to the retained grid and coalesces redraw", async () => {
  const launch = await RealLaunch.create();
  try {
    const started = await launch.start();
    const first = await launch.connect(started);
    const target = await openTerminal(first.peer, await openSession(first.peer, launch.directory), launch.epoch);
    const active = await attach(first.peer, target);
    expect(active.control).toBe(true);
    const commandText = "stty -echo; i=0; while [ \"$i\" -lt 400 ]; do printf '%4096s' X; i=$((i+1)); done; printf '\\n%s%s\\n' retained -tail\n";
    expect((await input(active.view, target, first.serverLaunchId, commandText)).status).toBe("applied");
    await active.view.outputUntil("retained-tail");
    await launch.disconnect(first.peer);

    const current = await launch.connect(started);
    const replayed = await attach(current.peer, target, 0);
    expect(replayed.cut).toMatchObject({ reset: true, truncated: true, grid: { cols: 80, rows: 24 } });
    expect(replayed.cut.firstAvailableSeq).toBeGreaterThan(1);
    expect(replayed.cut.afterSeq).toBe(replayed.cut.firstAvailableSeq - 1);
    const chunks = replayed.replay.flatMap((record) => "kind" in record ? [record.bytes] : []);
    expect(Buffer.concat(chunks).toString()).toContain("retained-tail");
    expect(replayed.control).toBe(true);
    await eventually(async () => (await launch.holderDiagnostics()).redraws === 1 ? true : undefined);
    await launch.disconnect(current.peer);
    const third = await launch.connect(started);
    const next = await attach(third.peer, target);
    expect(next.control).toBe(true);
    expect((await launch.holderDiagnostics()).redraws).toBe(1);
  } finally { await launch.close(); }
}, 20_000);

test("a real WebSocket admits 32 running shells and rejects the 33rd", async () => {
  const launch = await RealLaunch.create();
  try {
    const started = await launch.start();
    const { peer } = await launch.connect(started);
    const sessionId = await openSession(peer, launch.directory);
    const ids = new Set<string>();
    for (let index = 0; index < 32; index++) {
      ids.add((await openTerminal(peer, sessionId, launch.epoch)).terminalId);
    }
    expect(await peer.command(command("terminal.open", { sessionId, grid: { cols: 80, rows: 24 } })))
      .toMatchObject({ status: "rejected", code: "CAPACITY" });
    const real = await launch.holderInventory();
    expect(real.terminals.filter(({ lifecycle }) => lifecycle === "running").map((row) => row.terminalId).sort())
      .toEqual([...ids].sort());
  } finally { await launch.close(); }
}, 25_000);
