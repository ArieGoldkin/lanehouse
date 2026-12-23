import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeProcesses } from "../src/agents/claude/process.ts";
import { InstalledClaude } from "../src/agents/claude/sdk.ts";
import { processIdentity } from "../../holder/src/platform.ts";
import { FakeQuery } from "./fake-claude.ts";

test("quarantines an invalid process marker and ignores an unfinished temporary marker", async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-child-")));
  const marker = `protocol-child-${crypto.randomUUID()}.json`;
  try {
    await writeFile(join(sandbox, marker), "{", { mode: 0o600 });
    await writeFile(join(sandbox, `${marker}.${crypto.randomUUID()}.tmp`), "", { mode: 0o600 });
    const owner = new ClaudeProcesses(sandbox);
    await owner.recover();
    expect(owner.blocked).toBe(true);
    const files = await readdir(sandbox);
    expect(files).not.toContain(marker);
    expect(files.filter((file) => file.startsWith(marker + ".quarantined-"))).toHaveLength(1);
    expect(files.filter((file) => file.endsWith(".tmp"))).toHaveLength(1);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("retries a quarantined identity and clears it when the process is confirmed stopped", async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-child-")));
  const marker = `protocol-child-${crypto.randomUUID()}.json`;
  const identity = { pid: 100, session: 100, group: 100, uid: process.getuid!(), identity: "123.456" };
  const attempted: unknown[] = [];
  let stopped = false;
  const start = async () => {
    const owner = new ClaudeProcesses(sandbox, async (record) => { attempted.push(record); return stopped; });
    await owner.recover();
    return owner;
  };
  try {
    await writeFile(join(sandbox, marker), JSON.stringify(identity), { mode: 0o600 });
    expect((await start()).blocked).toBe(true);
    expect(attempted).toEqual([identity]);
    const quarantined = await readdir(sandbox);
    expect(quarantined).toEqual([expect.stringContaining(marker + ".quarantined-")]);
    expect((await start()).blocked).toBe(true);
    expect(attempted).toEqual([identity, identity]);
    expect(await readdir(sandbox)).toEqual(quarantined);

    stopped = true;
    expect((await start()).blocked).toBe(false);
    expect(attempted).toEqual([identity, identity, identity]);
    expect(await readdir(sandbox)).toEqual([]);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("an SDK import failure is cached and reported without probing a real CLI", async () => {
  let loads = 0;
  const installed = new InstalledClaude(new ClaudeProcesses("/unused"), {
    loadSdk: () => { loads++; throw new Error("Synthetic loading error"); },
  });
  expect(installed.available()).toBe(false);
  expect(await installed.auth("/unused")).toEqual({ state: "unavailable", label: "Claude chat unavailable." });
  expect(loads).toBe(1);
});

test("prefers the terminal login PATH, falls back to server PATH and only gives the SDK the child allowlist", async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-child-")));
  const loginPath = join(sandbox, "login-bin");
  const serverPath = join(sandbox, "server-bin");
  const seen: FakeQuery[] = [];
  try {
    for (const path of [loginPath, serverPath]) {
      await mkdir(path, { mode: 0o700 });
      await writeFile(join(path, "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    }
    const installed = new InstalledClaude(new ClaudeProcesses(sandbox), {
      loginShellPath: loginPath,
      environment: {
        PATH: serverPath, HOME: sandbox, CLAUDE_CONFIG_DIR: join(sandbox, "config"),
        LANEHOUSE_TEST_SENTINEL: "server-only", HTTPS_PROXY: "https://example.invalid",
      },
      loadSdk: () => ({
        query: ({ prompt, options }) => {
          const query = new FakeQuery(prompt, options, () => {});
          seen.push(query);
          return query;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
      }),
    });
    for (const expectedPath of [loginPath, serverPath]) {
      const query = installed.query({
        prompt: (async function* () {})(), options: { cwd: sandbox },
        owner: { agentId: crypto.randomUUID(), generation: crypto.randomUUID() }, exited: () => {},
      });
      expect(seen.at(-1)?.options.pathToClaudeCodeExecutable).toBe(join(expectedPath, "claude"));
      expect(seen.at(-1)?.options.env).toEqual({
        PATH: expectedPath, HOME: sandbox, CLAUDE_CONFIG_DIR: join(sandbox, "config"),
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CTK_CONTRACT: "off",
      });
      await query.close();
      if (expectedPath === loginPath) await rm(join(loginPath, "claude"));
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("gates a fake provider process on a private record and verifies exit before releasing it", async () => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-child-")));
  const id = crypto.randomUUID();
  const marker = join(sandbox, "protocol-child-" + id + ".json");
  const publish = fs.renameSync;
  const publications: { destinationExists: boolean; source: string; record: string }[] = [];
  const rename = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (destination === marker) {
      publications.push({
        destinationExists: fs.existsSync(marker),
        source: String(source),
        record: fs.readFileSync(source, "utf8"),
      });
    }
    publish(source, destination);
  });
  const exited = Promise.withResolvers<void>();
  const owner = new ClaudeProcesses(sandbox);
  const child = owner.spawn({
    command: "/bin/sh", args: ["-c", "printf '%s\\n' \"$$\"; exec /bin/sleep 30"], cwd: sandbox,
    env: { PATH: process.env.PATH }, signal: new AbortController().signal,
  }, id, exited.resolve);
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      child.child.stdout.once("data", (data: Buffer) => resolve(Number(data.toString().trim())));
      child.child.once("error", reject);
      child.child.once("exit", () => reject(new Error("Fake provider exited before opening the gate")));
    });
    expect((await lstat(marker)).mode & 0o777).toBe(0o600);
    expect(publications).toEqual([{
      destinationExists: false,
      source: expect.stringMatching(/\.json\.[0-9a-f-]+\.tmp$/),
      record: fs.readFileSync(marker, "utf8"),
    }]);
    expect(await readdir(sandbox)).toEqual([`protocol-child-${id}.json`]);
    expect(processIdentity(pid)?.session).toBe(pid);
    await child.close();
    await exited.promise;
    expect(processIdentity(pid)?.zombie ?? true).toBe(true);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    rename.mockRestore();
    await child.close();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 5000);
