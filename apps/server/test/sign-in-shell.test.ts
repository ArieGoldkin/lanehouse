import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeParse } from "valibot";
import { CommandSchema } from "@lanehouse/contracts";
import { Pty } from "../../holder/src/pty.ts";
import { startServer } from "../src/server.ts";
import type { SpawnSpec } from "../src/holder.ts";
import { signInShell } from "../src/sign-in-shell.ts";
import { FakeClaude } from "./fake-claude.ts";
import { FakeHolder } from "./fake-holder.ts";
import { reserveTestPorts } from "./ports.ts";
import { command, settle, WireClient } from "./wire-client.ts";

const grid = { cols: 80, rows: 24 };
const WAIT_MS = 5_000;
// Above the longest test: five waits for the screen, one after the other.
setDefaultTimeout(35_000);

async function fixture(run: (world: {
  page: WireClient; token: WireClient; holder: FakeHolder; root: string;
}) => Promise<void>) {
  const root = await mkdtemp("/tmp/lh-sign-in-");
  const ports = await reserveTestPorts();
  const holder = new FakeHolder();
  const shell = join(root, "normal shell");
  const claude = join(root, "Claude's CLI");
  const codex = join(root, "Codex CLI");
  let launch: Awaited<ReturnType<typeof startServer>> | undefined;
  const peers: WireClient[] = [];
  try {
    await writeFile(shell, '#!/bin/sh\nprintf "Normal shell [%s]\\n" "$*"\n', { mode: 0o700 });
    for (const executable of [claude, codex]) {
      await writeFile(executable, '#!/bin/sh\nprintf "Started [%s]\\n" "$*"\nexit 7\n', { mode: 0o700 });
    }
    launch = await startServer({ stateDir: root, webRoot: root, holder, ...ports.range, commands: {
      shell, claude: new FakeClaude(), resolveClaudeExecutable: () => ({ executable: claude, path: "/bin" }),
      codexChat: { command: codex, unavailable: () => undefined, env: () => ({ PATH: "/bin" }) },
    } });
    const page = await WireClient.page(launch);
    peers.push(page);
    await page.open();
    await page.snapshot();
    const token = new WireClient(launch, true);
    peers.push(token);
    await token.open();
    await token.snapshot();
    await run({ page, token, holder, root });
  } finally {
    for (const peer of peers) peer.socket.close();
    try { await launch?.stop(); }
    finally {
      ports.release();
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function openChat(peer: WireClient, root: string, profile?: string) {
  const opened = await peer.command(command("session.open", { projectRoot: root, profile }));
  expect(opened.status).toBe("applied");
  return opened.result!.sessionId!;
}

async function prompt(spec: SpawnSpec, product: string, expected: string, press: "\r" | "\x03" | "\x04") {
  let screen = "";
  const proc = Bun.spawn([...spec.argv], {
    cwd: spec.cwd, detached: true, env: { PATH: "/bin" },
    terminal: { ...spec.grid, data: (_terminal, bytes) => { screen += Buffer.from(bytes).toString(); } },
  });
  try {
    const ready = performance.now() + WAIT_MS;
    const skip = "Ctrl+D skips this and opens the shell.";
    while (!screen.includes(skip) && proc.exitCode === null && performance.now() < ready) await Bun.sleep(10);
    expect(screen.split(/\r?\n/u).slice(0, 3)).toEqual([
      `Press Enter to sign in to ${product}.`, `Runs: ${expected}`, skip,
    ]);
    expect(screen).not.toContain("Started");
    proc.terminal!.write(press);
    const finished = performance.now() + WAIT_MS;
    while (proc.exitCode === null && proc.signalCode === null && performance.now() < finished) await Bun.sleep(10);
    expect(proc.exitCode).toBe(0);
    const drained = performance.now() + WAIT_MS;
    while (!screen.includes("Normal shell") && performance.now() < drained) await Bun.sleep(10);
    expect(screen).toContain("Normal shell [-l]");
    expect(screen.match(/Press Enter to sign in/gu)).toHaveLength(1);
    return screen;
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await proc.exited;
    proc.terminal?.close();
  }
}

test.each([
  ["conversation", "Claude Code", "claude auth login", "auth login"],
  ["codex-chat", "Codex", "codex login", "login"],
])("a paired page stages %s, waits for Enter and then returns to the normal shell", async (profile, product, display, args) => {
  await fixture(async ({ page, token, holder, root }) => {
    const sessionId = await openChat(page, root, profile);
    const request = command("terminal.open", { sessionId, grid, signIn: true });
    expect(await token.command(request)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    const opened = await page.command(request);
    expect(opened).toMatchObject({ status: "accepted" });
    expect(await settle(page, request.commandId)).toMatchObject({ status: "applied" });
    expect(await page.command({ ...request, requestId: crypto.randomUUID() })).toMatchObject({
      status: "applied", result: { terminalId: opened.result!.terminalId },
    });
    expect(holder.spawnSpecs).toHaveLength(1);
    const screen = await prompt(holder.spawnSpecs[0]!, product, display, "\r");
    expect(screen).toContain(`Started [${args}]`);
  });
});

test.each([["Ctrl+D", "\x04"], ["Ctrl+C", "\x03"]] as const)(
  "%s at the sign-in prompt continues to the normal shell without starting the CLI", async (_key, press) => {
    await fixture(async ({ page, holder, root }) => {
      const sessionId = await openChat(page, root, "conversation");
      const request = command("terminal.open", { sessionId, grid, signIn: true });
      await page.command(request);
      await settle(page, request.commandId);
      const screen = await prompt(holder.spawnSpecs[0]!, "Claude Code", "claude auth login", press);
      expect(screen).not.toContain("Started");
    });
  });

test.skipIf(process.platform !== "darwin")("Ctrl+C at sign-in leaves the next bash shell able to interrupt a foreground command", async () => {
  const root = await mkdtemp("/tmp/lh-sign-in-interrupt-");
  let screen = "";
  let pty: Pty | undefined;
  const waitFor = async (line: string) => {
    const deadline = performance.now() + WAIT_MS;
    while (!screen.includes(line) && performance.now() < deadline) await Bun.sleep(10);
    expect(screen).toContain(line);
  };
  try {
    const login = join(root, "fixture-claude");
    await writeFile(login, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    await writeFile(join(root, ".bash_profile"), "PS1='after sign-in> '\n", { mode: 0o600 });
    pty = new Pty({
      terminalId: crypto.randomUUID(), epoch: crypto.randomUUID(), ordinal: 1, name: "Shell", role: "shell", profile: "default",
      cwd: root, grid, argv: signInShell(["/bin/bash", "-l"], login, "claude"),
      env: { HOME: root, PATH: "/bin:/usr/bin", BASH_SILENCE_DEPRECATION_WARNING: "1" },
    }, {
      output: (bytes) => { screen += Buffer.from(bytes).toString(); }, draining: () => {}, exit: () => {},
    });
    await waitFor("Ctrl+D skips this and opens the shell.");
    pty.input(Buffer.from("\x03"));
    await waitFor("after sign-in> ");

    pty.input(Buffer.from("sh -c 'printf \"%s%s\\n\" command- ready; exec sleep 30'\r"));
    await waitFor("command-ready");
    screen = "";
    pty.input(Buffer.from("\x03"));
    await waitFor("after sign-in> ");
    pty.input(Buffer.from("printf '%s%s\\n' shell- responsive\r"));
    await waitFor("shell-responsive");
  } finally {
    if (pty) {
      await pty.stop();
      await pty.finished;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("sign-in refuses plain sessions and preserves a chat's already starting shell", async () => {
  await fixture(async ({ page, holder, root }) => {
    const plain = await openChat(page, root);
    expect(await page.command(command("terminal.open", { sessionId: plain, grid, signIn: true })))
      .toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    const sessionId = await openChat(page, root, "conversation");
    const gate = Promise.withResolvers<void>();
    holder.spawnGate = gate.promise;
    const normal = command("terminal.open", { sessionId, grid });
    try {
      const opened = await page.command(normal);
      expect(await page.command(command("terminal.open", { sessionId, grid, signIn: true }))).toMatchObject({
        status: "applied", result: { terminalId: opened.result!.terminalId },
      });
    } finally {
      gate.resolve();
    }
    const settled = await settle(page, normal.commandId);
    const target = { terminalId: settled.result!.terminalId!, holderEpoch: holder.epoch };
    const text = Buffer.from("part of a command");
    await holder.input(target, text);
    expect(await page.command(command("terminal.open", { sessionId, grid, signIn: true }))).toMatchObject({
      status: "applied", result: { terminalId: target.terminalId },
    });
    expect(holder.spawnSpecs.map(({ argv }) => argv)).toEqual([[join(root, "normal shell"), "-l"]]);
    expect(holder.inputs).toEqual([text]);
  });
});

test("the sign-in request is an intent and accepts no client-supplied command", () => {
  const intent = command("terminal.open", { sessionId: crypto.randomUUID(), grid, signIn: true });
  expect(safeParse(CommandSchema, intent).success).toBe(true);
  expect(safeParse(CommandSchema, { ...intent, args: { ...intent.args, command: "other command" } }).success).toBe(false);
});
