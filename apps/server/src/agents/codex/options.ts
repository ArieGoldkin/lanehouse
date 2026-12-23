import { homedir } from "node:os";
import { join } from "node:path";
import { serverUrlEnvironment } from "../../lanes/identity.ts";
import { codexIsolation } from "./isolation.ts";
import { codexSupport, type CodexSupport } from "./version.ts";

// How the server runs Codex chats: `codex` as a terminal finds it, an env with the chat's identity (none for the peek
// reader), and why Codex cannot run a chat when it cannot. The version check runs at most once a minute.
const CHECK_MS = 60_000;

export function codexChatOptions(stateDir: string, baseEnv: Record<string, string | undefined>,
  identity: (agentId: string) => Record<string, string>, serverUrl?: () => string | undefined) {
  const command = Bun.which("codex", { PATH: baseEnv.PATH ?? "" }) ?? undefined;
  let support: CodexSupport | undefined;
  let checkedAt = 0;
  // The check running now, if any.
  let checking: Promise<void> | undefined;
  const check = () => {
    if (!command || checking || Date.now() - checkedAt < CHECK_MS) return;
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
    command: command ?? "codex",
    // A chat's CLI finds this server through LANEHOUSE_URL, as a Claude chat's does (one helper, identity.ts).
    env: (agentId?: string) => ({ ...env, ...(agentId ? { ...identity(agentId), ...serverUrlEnvironment(serverUrl?.()) } : {}) }),
    // What a chat in `cwd` is isolated from, read when its app server starts. HOME and CODEX_HOME are the
    // ones the app server runs with.
    isolation: (cwd: string) => {
      const home = env.HOME ?? homedir();
      return codexIsolation(home, env.CODEX_HOME ?? join(home, ".codex"), stateDir, cwd);
    },
    unavailable(): string | undefined {
      check();
      if (!command || support?.state === "missing") return "Codex not found";
      if (!support) return "Checking Codex…";
      return support.state === "unsupported" ? `Codex ${support.version} not supported yet` : undefined;
    },
  };
}
