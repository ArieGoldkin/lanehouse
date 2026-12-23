import { spawn } from "node:child_process";
import {
  lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Duplex } from "node:stream";
import type { SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import { processIdentity, stopOwned, type OwnedProcess } from "../../../../holder/src/platform.ts";

// The launch gate keeps the executable stopped until its identity is durable.
// A separate descriptor is held only by the server. EOF also covers host death.
const BOOT = `
IFS= read -r start <&4 || exit 125
exec 4<&-
(
  trap '' TERM HUP
  IFS= read -r parent <&3
  kill -TERM 0
  sleep 1
  kill -KILL 0
) </dev/null >/dev/null 2>&1 &
cd -P -- "$1" || exit 125
shift
exec "$@" 3<&-
`;

const RECORD = /^protocol-child-[0-9a-f-]{36}\.json$/;
const QUARANTINED = /^protocol-child-[0-9a-f-]{36}\.json\.quarantined-[0-9a-f-]{36}$/;

export class ClaudeProcesses {
  private recoveryBlocked = false;

  constructor(readonly stateDir: string, private readonly recoverChild = reap) {}

  get blocked() { return this.recoveryBlocked; }

  async recover() {
    this.recoveryBlocked = false;
    for (const name of readdirSync(this.stateDir)) {
      const quarantined = QUARANTINED.test(name);
      if (!quarantined && !RECORD.test(name)) continue;
      const path = join(this.stateDir, name);
      try {
        const identity = readOwner(path);
        if (!await this.recoverChild(identity)) throw new Error("Previous protocol child could not be stopped");
        remove(path);
      } catch {
        this.recoveryBlocked = true;
        if (quarantined) continue;
        try {
          renameSync(path, `${path}.quarantined-${crypto.randomUUID()}`);
        } catch {
          // Leave the record in place if it cannot be moved. Sends stay blocked.
        }
      }
    }
  }

  spawn(options: SpawnOptions, agentId: string, exited: () => void, stderr?: (data: string) => void) {
    if (this.blocked) throw new Error("Previous protocol child could not be verified");
    const marker = join(this.stateDir, `protocol-child-${agentId}.json`);
    const child = spawn("/bin/sh", ["-c", BOOT, "lanehouse-chat", options.cwd ?? ".", options.command, ...options.args], {
      detached: true, env: options.env, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
    });
    // A failed native spawn can return no stdio and emit its error on the next tick.
    let reportSpawnError: (() => void) | undefined;
    child.once("error", () => reportSpawnError?.());
    const lifetime = child.stdio?.[3];
    const gate = child.stdio?.[4];
    if (!(lifetime instanceof Duplex) || !(gate instanceof Duplex)) {
      lifetime?.destroy();
      gate?.destroy();
      if (child.pid !== undefined) child.kill("SIGKILL");
      throw new Error("Could not open protocol child pipes. Check the open file descriptor limit (EMFILE).");
    }
    const stopOnPipeError = () => child.kill("SIGKILL");
    lifetime.on("error", stopOnPipeError);
    gate.on("error", stopOnPipeError);
    const stderrPipe = child.stderr;
    const stderrClosed = stderr && stderrPipe ? new Promise<void>((resolve) => {
      stderrPipe.setEncoding("utf8").on("data", stderr).once("close", resolve);
    }) : undefined;
    let owned: OwnedProcess | undefined;
    let cleanup: Promise<void> | undefined;
    const clean = () => cleanup ??= (async () => {
      lifetime.destroy();
      gate.destroy();
      if (owned) {
        if (!await reap(owned)) throw new Error("Protocol child exit could not be confirmed");
        remove(marker);
      } else if (child.exitCode == null && child.signalCode == null) {
        child.kill("SIGKILL");
      }
      // The SDK's custom spawn path does not drain diagnostics. Let the final stderr
      // line arrive even when exit precedes stdio close, without waiting on inherited pipes.
      if (stderrClosed) await Promise.race([stderrClosed, Bun.sleep(250)]);
    })();
    const reported = () => { void clean().catch(() => {}).finally(exited); };
    reportSpawnError = reported;
    stderrPipe?.resume();
    child.once("exit", reported);
    let releaseAttempted = false;
    const release = () => {
      if (releaseAttempted || cleanup || child.pid === undefined) return;
      releaseAttempted = true;
      try {
        const identity = processIdentity(child.pid);
        if (!identity || !validOwner(identity)) throw new Error("Could not verify protocol process");
        writeOwner(marker, identity);
        owned = identity;
        gate.end("start\n");
      } catch {
        gate.destroy();
        child.kill("SIGKILL");
      }
    };
    // Bun can deliver "spawn" before we attach a listener when extra stdio is used.
    if (child.pid !== undefined) release();
    else child.once("spawn", release);
    return { child: child as SpawnedProcess, close: clean };
  }
}

function readOwner(path: string): OwnedProcess {
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600 || file.size > 2048) {
    throw new Error("Invalid protocol process state");
  }
  const identity: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!validOwner(identity)) throw new Error("Invalid protocol process identity");
  return identity;
}

function writeOwner(marker: string, identity: OwnedProcess) {
  const temporary = `${marker}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(identity), { flag: "wx", mode: 0o600, flush: true });
    // The server owns the state-directory lock, and each chat owns a single runtime.
    if (lstatSync(marker, { throwIfNoEntry: false })) throw new Error("Protocol child record already exists");
    renameSync(temporary, marker);
  } finally {
    remove(temporary);
  }
}

function validOwner(value: unknown): value is OwnedProcess {
  if (!value || typeof value !== "object") return false;
  const info = value as Partial<OwnedProcess>;
  return Number.isSafeInteger(info.pid) && info.pid! > 1 && info.session === info.pid && info.group === info.pid &&
    info.uid === process.getuid?.() && typeof info.identity === "string" && /^\d+\.\d+$/.test(info.identity);
}

async function reap(owner: OwnedProcess) {
  const live = processIdentity(owner.pid);
  // A recycled pid and its new session belong to someone else.
  if (live && (live.identity !== owner.identity || live.session !== owner.session || live.uid !== owner.uid)) return true;
  return stopOwned(owner);
}

function remove(path: string) {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
