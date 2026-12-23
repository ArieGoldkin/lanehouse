import { expect, test } from "bun:test";
import { readHolderLaunch } from "../../../packages/holder-client/src/index.ts";
import { attach, echo, input, openSession, openTerminal, RealLaunch } from "./real-terminal-fixture.ts";

test("ten server kills in 60 seconds preserve and replay all 20 attached shells", async () => {
  const launch = await RealLaunch.create();
  try {
    const started = await launch.start();
    const holder = readHolderLaunch(launch.directory);
    let client = await launch.connect(started);
    const session = await openSession(client.peer, launch.directory);
    const targets = [];
    for (let index = 0; index < 20; index++) targets.push(await openTerminal(client.peer, session, holder.epoch));
    let viewers = [];
    for (const target of targets) {
      const { view, control } = await attach(client.peer, target);
      expect(control).toBe(true);
      expect((await input(view, target, client.serverLaunchId, "PS1=''; stty -echo\n")).status).toBe("applied");
      await echo(view, target, client.serverLaunchId, "ready");
      viewers.push(view);
    }

    const identities = async () => (await launch.holderInventory()).terminals
      .map(({ terminalId, pid, processIdentity, lifecycle }) => ({ terminalId, pid, processIdentity, lifecycle }))
      .sort((left, right) => left.terminalId.localeCompare(right.terminalId));
    const before = await identities();
    expect(before).toHaveLength(20);
    expect(before.every(({ pid, processIdentity, lifecycle }) => pid && processIdentity && lifecycle === "running")).toBe(true);

    const recovery: number[] = [];
    const killTimes: number[] = [];
    const begin = performance.now();
    for (let cycle = 1; cycle <= 10; cycle++) {
      const checkpoints = [];
      for (const [index, target] of targets.entries()) {
        const view = viewers[index]!;
        const cursor = view.cursor;
        const { records } = await echo(view, target, client.serverLaunchId, "before-" + cycle + "-" + index);
        checkpoints.push({ cursor, records });
      }
      // Send ten kills at the starts of ten six-second slots.
      await Bun.sleep(Math.max(0, begin + (cycle - 1) * 6000 - performance.now()));
      killTimes.push(Math.round(performance.now() - begin));
      await launch.stop("SIGKILL");
      const restarting = performance.now();
      const restarted = await launch.start();
      expect(readHolderLaunch(launch.directory)).toMatchObject({ epoch: holder.epoch, pid: holder.pid });
      expect(await identities()).toEqual(before);
      const next = await launch.connect(restarted);
      expect(next.serverLaunchId).not.toBe(client.serverLaunchId);
      client = next;

      const resumed = [];
      for (const [index, target] of targets.entries()) {
        const { cursor, records } = checkpoints[index]!;
        const attached = await attach(client.peer, target, cursor);
        expect(attached.cut).toMatchObject({ afterSeq: cursor, reset: false });
        expect(attached.control).toBe(true);
        expect(attached.replay.slice(0, records.length)).toEqual(records);
        await echo(attached.view, target, client.serverLaunchId, "after-" + cycle + "-" + index);
        resumed.push(attached.view);
      }
      expect(resumed).toHaveLength(20);
      viewers = resumed;
      recovery.push(Math.round(performance.now() - restarting));
    }
    await Bun.sleep(Math.max(0, begin + 60_000 - performance.now()));
    expect(await identities()).toEqual(before);
    expect(killTimes.at(-1)).toBeLessThan(60_000);
    console.log(JSON.stringify({
      serverKills: killTimes.length, terminalIdentities: before.length, replayAndResponseChecks: 200,
      elapsedMs: Math.round(performance.now() - begin), killMs: killTimes, recoveryMs: recovery,
    }));
  } finally { await launch.close(); }
}, 80_000);
