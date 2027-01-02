import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { serverUrlEnvironment } from "../../lanes/identity.ts";
import { codexSupport, type CodexSupport } from "./version.ts";

// What Codex commands inherit from the app server, including only their own Lanehouse identity.
export const CODEX_SHELL_ENV = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "CLAUDE_CONFIG_DIR", "PATH",
  "LANEHOUSE_AGENT_TOKEN_FILE", "LANEHOUSE_BIN", "LANEHOUSE_URL"] as const;

export const CODEX_SHELL_ARGS = [
  "-c", "allow_login_shell=false",
  "-c", 'shell_environment_policy.inherit="all"',
  "-c", "shell_environment_policy.ignore_default_excludes=true",
  "-c", "shell_environment_policy.experimental_use_profile=false",
  "-c", `shell_environment_policy.include_only=[${CODEX_SHELL_ENV.map((name) => JSON.stringify(name)).join(", ")}]`,
  "--disable", "shell_snapshot",
];

// How the server runs Codex chats: `codex` as a terminal finds it, an env with the chat's identity (none for the peek
// reader), and why Codex cannot run a chat when it cannot. The version check runs at most once a minute.
const CHECK_MS = 60_000;

export function codexChatOptions(stateDir: string, baseEnv: Record<string, string | undefined>,
  identity: (agentId: string) => Record<string, string>, serverUrl?: () => string | undefined) {
  const home = baseEnv.HOME;
  const localBin = join(home && isAbsolute(home) ? home : homedir(), ".local", "bin");
  const searchPath = [baseEnv.PATH, localBin].filter(Boolean).join(delimiter);
  let command: string | undefined;
  let support: CodexSupport | undefined;
  let checkedAt = 0;
  // The check running now, if any.
  let checking: Promise<void> | undefined;
  const check = () => {
    if (checking || Date.now() - checkedAt < CHECK_MS) return;
    // Search PATH and the usual per-user install location while Codex is missing.
    command ??= Bun.which("codex", { PATH: searchPath }) ?? undefined;
    if (!command) return;
    checking = codexSupport(command, stateDir).then((result) => { support = result; }, () => {}).finally(() => {
      checking = undefined;
      checkedAt = Date.now();
    });
  };
  check();
  // The server's own settings never reach a chat: only the identity it is given.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !key.startsWith("LANEHOUSE_")) env[key] = value;
  }
  return {
    get command() { return command ?? "codex"; },
    terminalStop: () => support?.state === "supported" && support.terminalStop === true,
    nativePlan: () => support?.state === "supported" && support.nativePlan === true,
    modeList: () => support?.state === "supported" && support.modeList === true,
    canLead: () => support?.state === "supported" && support.lead,
    takesNotices: () => support?.state === "supported" && !support.missingForLead.includes("thread/inject_items"),
    // A chat's CLI finds this server through LANEHOUSE_URL, as a Claude chat's does (one helper, identity.ts).
    env: (agentId?: string) => ({ ...env, ...(agentId ? { ...identity(agentId), ...serverUrlEnvironment(serverUrl?.()) } : {}) }),
    unavailable(): string | undefined {
      check();
      if (!command) return "Codex not found";
      if (support?.state === "missing") return "Could not check Codex";
      if (!support) return "Checking Codex…";
      return support.state === "unsupported" ? `Codex ${support.version} not supported yet` : undefined;
    },
  };
}
