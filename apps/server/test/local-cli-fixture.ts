import { expect } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../../../package.json";
import { acquireLaunchLock, acquireOwnerLock } from "../src/owner.ts";
import { prepareStateDirectory, writeLaunchState } from "../src/state.ts";
import { reserveTestPorts, type PortLease } from "./ports.ts";

export const repository = fileURLToPath(new URL("../../../", import.meta.url));
const entry = join(repository, "bin/lanehouse");

export type Cli = {
  root: string;
  stateDir: string;
  handoff: string;
  project: string;
  range: PortLease["range"];
  cli: (args: string[], signal?: AbortSignal, cwd?: string) => Bun.Subprocess<"ignore", "pipe", "pipe">;
  invoke: (...args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
};

export async function withCli(run: (fixture: Cli) => Promise<void>, portCount = 1) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-local-cli-")));
  const { range, release } = await reserveTestPorts(portCount);
  const stateDir = join(root, "state");
  const project = join(root, "project's 工作 space");
  const handoff = join(root, "opened");
  try {
    await mkdir(project);
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    await writeFile(join(root, opener), '#!/bin/sh\numask 077\nprintf "%s\\n" "$@" > "$TEST_HANDOFF"\n', { mode: 0o700 });
    const cli: Cli["cli"] = (args, signal, cwd = project) => Bun.spawn([process.execPath, "--no-env-file", entry,
      "--state-dir", stateDir, "--port-base", String(range.portBase), "--port-limit", String(range.portLimit),
      ...args], {
      cwd, env: { PATH: root, HOME: root, TEST_HANDOFF: handoff },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", signal,
    });
    const invoke = async (...args: string[]) => {
      const child = cli(args, AbortSignal.timeout(3000));
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    await run({ root, stateDir, handoff, project, range, cli, invoke });
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
}

export async function withUnrelatedLaunch(fixture: Cli, run: () => Promise<void>) {
  const { stateDir, range } = fixture;
  await prepareStateDirectory(stateDir);
  acquireOwnerLock(stateDir)();
  // Create the launch lock too, so discovery runs its lock probe instead of stopping at a missing file.
  acquireLaunchLock(stateDir)();
  const unrelated = Bun.spawn(["/bin/sleep", "30"], { env: {}, stdout: "ignore", stderr: "ignore" });
  try {
    await writeLaunchState(stateDir, { pid: unrelated.pid, version, token: "a".repeat(43),
      url: `http://127.0.0.1:${range.portBase}/` });
    await withNoConnections(range.portBase, run);
  } finally {
    unrelated.kill();
    await unrelated.exited;
  }
}

export async function writeReapedLaunch({ stateDir, range }: Cli) {
  await prepareStateDirectory(stateDir);
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", ""], {
    env: {}, stdout: "ignore", stderr: "ignore",
  });
  expect(await child.exited).toBe(0);
  await writeLaunchState(stateDir, { pid: child.pid, version, token: "b".repeat(43),
    url: `http://127.0.0.1:${range.portBase}/` });
}

export async function withNoConnections(port: number, run: () => Promise<void>) {
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    await run();
    // Without a TCP connection, the listener cannot receive the launch bearer.
    expect(connections).toBe(0);
  } finally {
    if (listener.listening) await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}
