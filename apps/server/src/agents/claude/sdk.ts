import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { detachedGroupStopper } from "../../process-group.ts";
import type { AuthStatus, ClaudePort, QueryClose, QueryHandle } from "./port.ts";
import type { ClaudeProcesses } from "./process.ts";
import { claudeHome, settingsSetCompactWindow } from "./compact-settings.ts";
import { chatIsolation, excludedCommandsRefusal, ISOLATION_KEYS, mcpServerNames } from "./isolation.ts";
import { serverUrlEnvironment, TOKEN_FILE_ENV } from "../../lanes/identity.ts";

const AUTH_DEADLINE_MS = 2500;
const AUTH_BYTES = 8192;
const SDK_CLOSE_GRACE_MS = 2500;
const unavailable: AuthStatus = { state: "unavailable", label: "Sign-in status unavailable" };
export const CLAUDE_UNAVAILABLE = "Claude chat unavailable.";

// Shell and pairing commands do not load the SDK runtime.
type SdkQuery = QueryHandle & { return?(): Promise<IteratorResult<unknown>> };
type InstalledSdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "getSessionInfo" | "getSessionMessages"> & {
  query(input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): SdkQuery;
};
const sdkModule = () => require("@anthropic-ai/claude-agent-sdk") as InstalledSdk;

export class InstalledClaude implements ClaudePort {
  private sdk: InstalledSdk | null | undefined;
  private readonly environment: NodeJS.ProcessEnv;
  readonly history: ClaudePort["history"] = {
    info: (id, dir) => this.requireSdk().getSessionInfo(id, { dir }),
    messages: (id, dir, range) => this.requireSdk().getSessionMessages(id, { dir, ...range }),
  };

  constructor(
    private readonly processes: ClaudeProcesses,
    private readonly options: {
      loginShellPath?: string; environment?: NodeJS.ProcessEnv; loadSdk?: () => InstalledSdk;
      // The server's own address, once it listens: a chat's `lanehouse` CLI reaches it through LANEHOUSE_URL,
      // since the chat cannot read launch.json.
      serverUrl?: () => string | undefined;
      // Tests point this at a scratch folder; by default the system's managed folder is read (keys and names only).
      managedDir?: string;
    } = {},
  ) {
    this.environment = options.environment ?? process.env;
  }

  available() {
    if (this.sdk === undefined) {
      try {
        const sdk = (this.options.loadSdk ?? sdkModule)();
        this.sdk = typeof sdk.query === "function" && typeof sdk.getSessionInfo === "function"
          && typeof sdk.getSessionMessages === "function" ? sdk : null;
      } catch {
        this.sdk = null;
      }
    }
    return this.sdk !== null;
  }

  private requireSdk() {
    if (!this.available() || !this.sdk) throw new Error(CLAUDE_UNAVAILABLE);
    return this.sdk;
  }

  private resolveExecutable() {
    const binary = "claude";
    const loginPath = this.options.loginShellPath;
    const fromLogin = loginPath && Bun.which(binary, { PATH: loginPath });
    if (fromLogin) return { executable: fromLogin, path: loginPath };
    const serverPath = this.environment.PATH;
    const fromServer = serverPath && Bun.which(binary, { PATH: serverPath });
    if (fromServer) return { executable: fromServer, path: serverPath };
    const path = claudeSearchPath(homedir(), this.environment.HOME, [loginPath, serverPath].join(delimiter));
    const executable = Bun.which(binary, { PATH: path });
    if (executable) return { executable, path };
  }

  settingsSetCompactWindow(cwd: string, model: string | undefined) {
    // The same HOME and CLAUDE_CONFIG_DIR the CLI gets (authEnvironment), so the same user settings file.
    return settingsSetCompactWindow({ ...this.environment, HOME: this.environment.HOME ?? homedir() }, cwd, model);
  }

  // Claude Code's default plans folder for the HOME the chat CLI runs with. A custom plansDirectory
  // or CLAUDE_CONFIG_DIR is not followed: plan files are read only from here.
  plansDir() {
    const home = this.environment.HOME;
    return join(home && isAbsolute(home) ? home : homedir(), ".claude", "plans");
  }

  // Why a chat in cwd must not start, naming the settings file and key; undefined when it may.
  startRefusal(cwd: string) {
    return excludedCommandsRefusal(this.cliEnvironment(), cwd, this.options.managedDir);
  }

  private cliEnvironment() {
    return { ...this.environment, HOME: this.home() };
  }

  private home() {
    const home = this.environment.HOME;
    return home && isAbsolute(home) ? home : homedir();
  }

  // The isolated launch uses flag-layer settings, no MCP, and refusals for what would undo it.
  // A catalog or model probe (no tools) gets the same settings; only a chat that can run tools is refused for
  // sandbox.excludedCommands, as the runtime refuses it before it gets here.
  private isolate(options: Options, projectRoot?: string): Pick<Options, "settings" | "disallowedTools" | "strictMcpConfig" | "sandbox"> {
    // With no cwd the CLI runs in this process's folder, so that is the folder to isolate.
    const cwd = options.cwd ?? process.cwd();
    if (!isAbsolute(cwd)) throw new Error("Lanehouse runs a Claude chat only in an absolute folder");
    if (options.permissionMode === "bypassPermissions" || options.allowDangerouslySkipPermissions) {
      throw new Error("Lanehouse runs no Claude chat outside its isolation");
    }
    // --mcp-config and --strict-mcp-config both exit 1 beside a managed-mcp.json, and MCP is off anyway.
    if (options.strictMcpConfig || Object.keys(options.mcpServers ?? {}).length > 0) {
      throw new Error("Lanehouse Claude chats run with no MCP servers");
    }
    if (options.settings !== undefined && (typeof options.settings !== "object" || options.settings === null)) {
      throw new Error("Lanehouse passes Claude chat settings as an object");
    }
    const probe = Array.isArray(options.tools) && options.tools.length === 0;
    const refusal = probe ? undefined : this.startRefusal(cwd);
    if (refusal) throw new Error(refusal);
    const environment = this.cliEnvironment();
    const token = options.env?.[TOKEN_FILE_ENV];
    const isolation = chatIsolation({
      stateDir: this.processes.stateDir, home: environment.HOME, claudeHome: claudeHome(environment)!, cwd,
      ...(token && isAbsolute(token) && { tokenFile: token }), plansDir: this.plansDir(), projectRoot,
      mcpServerNames: mcpServerNames(environment, cwd, this.options.managedDir),
    });
    return {
      settings: { ...options.settings, ...isolation.settings },
      disallowedTools: [...new Set([...options.disallowedTools ?? [], ...isolation.disallowedTools])],
      strictMcpConfig: false,
      // The SDK's own sandbox option would be merged under these settings; the settings carry it whole instead.
      sandbox: undefined,
    };
  }

  private serverUrl(env: Options["env"]) {
    return serverUrlEnvironment(env?.[TOKEN_FILE_ENV] ? this.options.serverUrl?.() : undefined);
  }

  terminalResume(id: string) {
    const location = this.resolveExecutable();
    if (location) return {
      argv: [location.executable, "--resume", id],
      env: { ...authEnvironment(this.environment), PATH: location.path },
    };
  }

  query({ prompt, options, owner, exited, projectRoot, fullAccess }: Parameters<ClaudePort["query"]>[0]): QueryHandle {
    const sdk = this.requireSdk();
    const location = this.resolveExecutable();
    if (!location) throw new Error("Claude CLI unavailable");
    let spawned: ReturnType<ClaudeProcesses["spawn"]> | undefined;
    let closing: Promise<QueryClose> | undefined;
    if (fullAccess && (!options.allowDangerouslySkipPermissions ||
        !options.cwd || !isAbsolute(options.cwd) || options.persistSession === false)) {
      throw new Error("Invalid Full access launch");
    }
    const isolation = fullAccess ? undefined : this.isolate(options, projectRoot);
    // The installed SDK implements getSettings but this version omits it from Query's declaration.
    const query: SdkQuery & Pick<QueryHandle, "getSettings"> = sdk.query({
      prompt,
      options: {
        ...options,
        ...isolation,
        pathToClaudeCodeExecutable: location.executable,
        // CTK_CONTRACT=off: Lanehouse gives its chats their contract, so a plugin that adds its own at the session's
        // start leaves it out when it reads this. A plain value: without such a plugin nothing reads it.
        // The agent's identity (lanes/identity.ts): its token file, and the `lanehouse` folder first on PATH.
        env: { ...authEnvironment(this.environment), PATH: agentPath(options.env, location.path),
          CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CTK_CONTRACT: "off", ...agentToken(options.env), ...this.serverUrl(options.env),
          ...(options.persistSession === false && { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }) },
        spawnClaudeCodeProcess: (config) => {
          if (closing) throw new Error("Claude query is closing");
          return (spawned = this.processes.spawn(config, owner.agentId, exited, options.stderr)).child;
        },
      },
    });
    return {
      [Symbol.asyncIterator]: () => query[Symbol.asyncIterator](),
      initializationResult: query.initializationResult && (() => query.initializationResult!()),
      supportedModels: query.supportedModels?.bind(query),
      getSettings: query.getSettings?.bind(query),
      setModel: (model) => query.setModel(model),
      setPermissionMode: (mode) => {
        if (!fullAccess && mode === "bypassPermissions") {
          return Promise.reject(new Error("Changing access requires a new Claude process"));
        }
        return query.setPermissionMode(mode);
      },
      // A live change never carries an isolation key: the CLI would replace it whole (isolation.ts).
      applyFlagSettings: (settings) => {
        const owned = ISOLATION_KEYS.filter((key) => Object.hasOwn(settings, key));
        if (owned.length) return Promise.reject(new Error(`Lanehouse keeps ${owned.join(", ")} fixed for a running chat`));
        return query.applyFlagSettings(settings);
      },
      accountInfo: () => query.accountInfo(),
      interrupt: () => query.interrupt(),
      getContextUsage: (options) => query.getContextUsage(options),
      close: () => closing ??= Promise.resolve().then(() => closeQuery(query, spawned)),
    };
  }

  async auth(cwd: string): Promise<AuthStatus> {
    if (!this.available()) return { state: "unavailable", label: CLAUDE_UNAVAILABLE };
    const location = this.resolveExecutable();
    if (!location) return { state: "unavailable", label: "Claude CLI unavailable" };
    return this.probeAuth(cwd, location);
  }

  async terminalLaunch(cwd: string, environment?: NodeJS.ProcessEnv) {
    const inherited = environment?.PATH ?? this.options.loginShellPath ?? this.environment.PATH ?? "";
    const path = claudeSearchPath(cwd, (environment ?? this.environment).HOME, inherited);
    const executable = Bun.which("claude", { PATH: path });
    if (!executable) return;
    const location = { executable, path };
    const status = await this.probeAuth(cwd, location, environment);
    if (status.state === "signed_in") return location;
  }

  private async probeAuth(cwd: string, location: { executable: string; path: string }, environment = this.environment): Promise<AuthStatus> {
    try {
      const deadline = AbortSignal.timeout(AUTH_DEADLINE_MS);
      const child = Bun.spawn([location.executable, "auth", "status"], {
        cwd, env: { ...authEnvironment(environment), PATH: location.path }, detached: true,
        stdin: "ignore", stdout: "pipe", stderr: "ignore",
      });
      const reader = child.stdout.getReader();
      let stopError: unknown;
      const stopGroup = detachedGroupStopper(child.pid, (error) => { stopError = error; });
      const stopProbe = () => {
        // A helper can keep the pipe and the process group alive after the CLI exits.
        stopGroup();
        void reader.cancel().catch(() => {});
      };
      deadline.addEventListener("abort", stopProbe, { once: true });
      let output = "";
      try {
        const decoder = new TextDecoder();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          output += decoder.decode(chunk.value, { stream: true });
          if (Buffer.byteLength(output) > AUTH_BYTES) return unavailable;
        }
        output += decoder.decode();
        await child.exited;
        stopGroup.disarm();
      } finally {
        deadline.removeEventListener("abort", stopProbe);
        stopProbe();
        if (stopError) throw stopError;
        await child.exited;
      }
      return deadline.aborted ? unavailable : authStatus(JSON.parse(output));
    } catch {
      return unavailable;
    }
  }
}

function claudeSearchPath(cwd: string, home: string | undefined, path: string) {
  return [...new Set([...path.split(delimiter).filter(isAbsolute), resolve(cwd, home || cwd, ".local/bin")])].join(delimiter);
}

async function closeQuery(query: SdkQuery, spawned: ReturnType<ClaudeProcesses["spawn"]> | undefined): Promise<QueryClose> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<"forced">((resolve) => {
    timer = setTimeout(() => resolve("forced"), SDK_CLOSE_GRACE_MS);
  });
  let outcome: QueryClose = undefined;
  try {
    // SDK close() starts cleanup without awaiting it. Returning the query waits for cleanup.
    const sdkClose = query.return ? query.return().then(() => undefined) : query.close();
    outcome = await Promise.race([sdkClose, grace]);
  } catch (error) {
    if (!spawned) throw error;
  } finally {
    clearTimeout(timer);
  }
  // The SDK may wait on the child. The launch owner can reap it independently.
  await spawned?.close();
  return outcome;
}

function authEnvironment(environment: NodeJS.ProcessEnv) {
  const keys = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "CLAUDE_CONFIG_DIR"] as const;
  return Object.fromEntries(keys.filter((key) => environment[key] !== undefined).map((key) => [key, environment[key]]));
}

function authStatus(value: unknown): AuthStatus {
  const info = value as { loggedIn?: unknown; subscriptionType?: unknown } & Record<string, unknown> | null;
  if (info?.loggedIn === false) return {
    state: "signed_out", label: "Claude signed out",
    hint: "Run claude auth login in a terminal, then retry.",
  };
  if (info?.loggedIn !== true) return unavailable;
  const subscription = info.subscriptionType;
  const plan = typeof subscription === "string" && /^[a-z][a-z0-9 -]{0,48}$/i.test(subscription) &&
    subscription.trim().toLowerCase() !== "unknown"
    ? "Claude " + subscription.replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    : undefined;
  return { state: "signed_in", label: plan ?? "Claude signed in", account: accountId(info) };
}

// An opaque id of the signed-in account: a hash, so the store never holds the email or organization.
function accountId(info: Record<string, unknown>) {
  const fields = ["apiProvider", "authMethod", "orgId", "email"].map((key) => typeof info[key] === "string" ? info[key] : "");
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

function agentPath(env: Options["env"], path: string) {
  const bin = env?.LANEHOUSE_BIN;
  return bin && isAbsolute(bin) ? [bin, ...path.split(delimiter).filter((entry) => entry && entry !== bin)].join(delimiter) : path;
}

function agentToken(env: Options["env"]) {
  const file = env?.LANEHOUSE_AGENT_TOKEN_FILE;
  return file && isAbsolute(file) ? { LANEHOUSE_AGENT_TOKEN_FILE: file } : {};
}
