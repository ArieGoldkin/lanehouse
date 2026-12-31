#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
import { realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { requireSupportedBun } from "../../../packages/bun-version.ts";
import { version } from "../../../package.json";
import { openBrowser } from "./browser.ts";
import { runAgentCli } from "./lanes/cli.ts";
import type { CommandOptions } from "./commands.ts";
import { discoverPairing, findPairing } from "./discovery.ts";
import { DesktopMigrationRequired } from "./migrations.ts";
import { ServerAlreadyRunning } from "./owner.ts";
import { startServer } from "./server.ts";
import { stopHolder } from "./holder-stop.ts";
import { terminalAccount, terminalEnvironment } from "./terminal-environment.ts";
import { UnixHolder } from "./unix-holder.ts";

const webSource = fileURLToPath(new URL("../../web/", import.meta.url));
const webRoot = join(webSource, "dist");
const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const help = `Start, reopen or manage Lanehouse.

  lanehouse [--no-open]       Start Lanehouse, optionally without opening the browser.
  lanehouse open [--print]    Open the running app, or print a pairing link.
  lanehouse pair              Print a pairing link for another browser.
  lanehouse update            Update the running checkout.
  lanehouse holder-stop       Stop the terminal holder.
  lanehouse --version         Print the installed version.
  lanehouse --help            Show this help.

Usage guide: https://github.com/ArieGoldkin/lanehouse/blob/main/docs/usage.md`;

export async function main(options: Pick<CommandOptions, "shell"> = {}) {
  requireSupportedBun();
  // An agent inside Lanehouse: `lanehouse role` and `lanehouse lane <verb>` (lanes/cli.ts).
  const agentCommand = Bun.argv[2];
  if (agentCommand === "role" || agentCommand === "lane") {
    process.exitCode = await runAgentCli(Bun.argv.slice(2));
    return;
  }
  const defaultStateDir = resolve(homedir(), ".lanehouse");
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      version: { type: "boolean" },
      "no-open": { type: "boolean" },
      "desktop-update": { type: "string" },
      print: { type: "boolean" },
      "port-base": { type: "string" },
      "port-limit": { type: "string" },
      "state-dir": { type: "string", default: defaultStateDir },
    },
  });
  const command = positionals.length === 1 ? positionals[0] : undefined;
  if (values.help || command === "help") return console.log(help);
  if (values.version || command === "version") return console.log(version);
  const stateDir = resolve(values["state-dir"]);
  if (command === "update") {
    const { updateCheckout } = await import("./update.ts");
    return updateCheckout(realpathSync(workspaceRoot), stateDir, version);
  }
  if (command === "open" || command === "pair") {
    const print = command === "pair" || values.print;
    const pairing = await discoverPairing(stateDir, { print, command });
    if (print) {
      console.log(pairing.address);
      console.log("Paste this address into your browser. It works once and expires in five minutes.");
      return;
    }
    return openDiscoveredBrowser(pairing);
  }
  if (command === "holder-stop") {
    if (values.print) throw new Error("Use --print with lanehouse open");
    const outcome = await stopHolder(stateDir);
    console.log(outcome === "stopped" ? "Lanehouse holder stopped." : "No Lanehouse holder is running for this state directory.");
    return;
  }
  if (positionals.length) throw new Error("Unknown Lanehouse command. Run lanehouse --help for usage.");
  if (values.print) throw new Error("Use --print with lanehouse open");
  const noOpen = values["no-open"];
  const projectRoot = noOpen ? undefined : invokingDirectory();
  if (!noOpen) {
    const pairing = await findPairing(stateDir, { projectRoot });
    if (pairing) return openDiscoveredBrowser(pairing);
  }

  const inherited = { ...process.env };

  const portBase = values["port-base"] === undefined ? undefined : Number(values["port-base"]);
  const portLimit = values["port-limit"] === undefined ? undefined : Number(values["port-limit"]);
  const account = terminalAccount();
  const { environment, pathFallback } = await terminalEnvironment(inherited, undefined, {
    ...account, shell: options.shell ?? account.shell,
  }, workspaceRoot, undefined, { stateDir });
  const holder = new UnixHolder(stateDir, environment);
  const launch = await startServer({
    desktopUpdate: values["desktop-update"],
    stateDir, webRoot, portBase, portLimit, holder, loginShellPath: environment.PATH, terminalEnvironment: environment, pathFallback,
    preview: stateDir !== defaultStateDir,
    requireHolder: true, commands: { shell: environment.SHELL }, prepareWeb, codexChats: true,
    dictation: import.meta.main ? true : undefined,
    update: { checkout: realpathSync(workspaceRoot), stopped: (code) => process.exit(code ?? 0), opening() {
      const marker = process.env.LANEHOUSE_UPDATE_DB_MARKER;
      if (marker) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    } },
  }).catch(async (error: unknown) => {
    if (!(error instanceof ServerAlreadyRunning) || noOpen) throw error;
    const pairing = await waitForPairing(stateDir, projectRoot);
    if (!pairing) throw error;
    await openDiscoveredBrowser(pairing);
  });
  if (!launch) return;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await launch.stop();
    } catch (error) {
      reportError(error);
    } finally {
      process.exit();
    }
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  if (!noOpen) {
    try {
      const { address } = await discoverPairing(stateDir, { projectRoot });
      if (!await openBrowser(address)) console.warn("Could not open the browser.");
    } catch {
      console.warn("Could not open the browser.");
    }
  }
  printBrowserHint(new URL(launch.url).origin);
}

function invokingDirectory() {
  try {
    const cwd = process.cwd();
    return cwd === realpathSync(homedir()) ? undefined : cwd;
  } catch {
    // A removed working directory cannot be selected in the app.
  }
}

async function waitForPairing(stateDir: string, projectRoot: string | undefined) {
  const deadline = performance.now() + 15_000;
  do {
    const pairing = await findPairing(stateDir, { projectRoot });
    if (pairing) return pairing;
    await Bun.sleep(50);
  } while (performance.now() < deadline);
}

async function openDiscoveredBrowser({ address, origin }: { address: string; origin: string }) {
  const opened = await openBrowser(address);
  printBrowserHint(origin);
  if (!opened) throw new Error("Could not open the browser");
}

async function prepareWeb() {
  if (await webBuildNeeded()) {
    const { buildWeb } = await import("../../web/build.ts");
    await buildWeb();
  }
}

async function webBuildNeeded(): Promise<boolean> {
  const index = Bun.file(join(webRoot, "index.html"));
  if (!await index.exists()) return true;

  const sourceFiles = ["index.html", "build.ts", "package.json"];
  const sources = new Bun.Glob("src/**/*");
  for await (const path of sources.scan({ cwd: webSource })) {
    sourceFiles.push(path);
  }
  for (const path of sourceFiles) {
    const input = Bun.file(join(webSource, path));
    if (await input.exists() && input.lastModified > index.lastModified) return true;
  }
  return false;
}

function printBrowserHint(origin: string) {
  console.log(`Lanehouse is running at ${origin}/lanehouse/. If your browser did not open, run \`lanehouse open\`.`);
}

function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof DesktopMigrationRequired ? 3 : 1;
}

if (import.meta.main) await main().catch(reportError);
