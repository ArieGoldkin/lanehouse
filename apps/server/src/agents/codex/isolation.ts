import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ChatPermissionMode } from "../../../../../packages/contracts/src/index.ts";
import { secretPaths } from "../secret-paths.ts";

// What a Codex chat's app server is started with, so that Ask, Auto and Plan run in a Lanehouse
// permission profile. Measured on Codex 0.178:
// - A profile needs `default_permissions`, or the app server exits at start. A thread or turn then picks a profile by
//   id (`permissions`), which replaces the legacy `sandbox`/`sandboxPolicy` fields.
// - `:root` read, not `:minimal` (it cannot exec codex). A plain folder `deny` keeps the folder's files and listing
//   from Bash, but a more specific `:project_roots` entry re-opens the chat's own folder: a lane's worktree under
//   <stateDir>/worktrees stays writable while the rest of the state folder, other lanes' worktrees included, is
//   denied. A `/**` glob deny would also deny the lane's own folder, so none is used.
// - A trusted project's .codex/config.toml merges into a profile of the same id, and a more specific `read` there
//   re-opens a denied file. Each app server therefore gets profile ids no file can name in advance.
// - `-c` tables merge into the user's config, so `mcp_servers={}` removes nothing. Each server is turned off by name,
//   with a transport of its own kind for a name from a config file (a mismatched one stops Codex), and a stdio one for
//   a plugin's server (a config entry replaces it whole). A name Codex does not load is a harmless disabled entry.
// - `shell_environment_policy.inherit = "none"` with `include_only` leaves an empty env (include_only only filters);
//   `inherit = "all"` with `include_only` keeps exactly the listed names.

// The env names a Codex chat's commands keep, as a Claude chat's process gets them (claude/sdk.ts authEnvironment,
// PATH and its identity), plus LANEHOUSE_BIN and LANEHOUSE_URL, which a Codex chat is given instead of a PATH
// change. Nothing else of the server's env reaches a command.
export const CODEX_SHELL_ENV = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "CLAUDE_CONFIG_DIR", "PATH",
  "LANEHOUSE_AGENT_TOKEN_FILE", "LANEHOUSE_BIN", "LANEHOUSE_URL"] as const;

// Under CODEX_HOME, what a chat's commands never read: the ChatGPT sign-in, and other chats' transcripts and prompts.
// Codex writes these from its own process, outside the command sandbox.
export const CODEX_HOME_DENIED = ["auth.json", "sessions", "archived_sessions", "history.jsonl"] as const;

// Secrets under HOME a chat's commands never read, the same list a Claude chat denies.
export { SECRET_PATHS as CODEX_SECRET_PATHS } from "../secret-paths.ts";

// Codex's own built-in profile for Full access (outside isolation, never a lane's).
export const CODEX_FULL_ACCESS = ":danger-full-access";

export type CodexMcpServer = { name: string; transport: "stdio" | "http" };
// What an app server's isolation is made of: the paths its commands may not read or write, and the MCP servers it
// must not start. In the chat profile, `readOnly` keeps paths inside the chat's writable folder read only (its
// .mcp.json).
export type CodexIsolation = { denied: string[]; mcpServers: CodexMcpServer[]; readOnly?: string[] };
// One app server's profile ids: Ask and Auto (`chat`), and Plan (`plan`, read only).
export type CodexProfiles = { chat: string; plan: string };

export function codexProfiles(): CodexProfiles {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  return { chat: `lanehouse-${suffix}`, plan: `lanehouse-plan-${suffix}` };
}

// A chat mode's profile: Full access is Codex's own, outside the Lanehouse profile; Plan reads only; Ask, Auto and no
// mode get the chat profile.
export function codexProfileFor(mode: ChatPermissionMode | undefined, profiles: CodexProfiles): string {
  return mode === "bypass" ? CODEX_FULL_ACCESS : mode === "plan" ? profiles.plan : profiles.chat;
}

// The `codex app-server` options that set up both profiles, MCP off, no login shell and the env allowlist.
export function codexIsolationArgs(isolation: CodexIsolation, profiles: CodexProfiles): string[] {
  const denied = [...new Set(isolation.denied)].map((path) => `${tomlString(path)}="deny"`);
  const readOnly = (isolation.readOnly ?? []).map((path) => `${tomlString(path)}="read"`);
  // Codex applies the most specific entry: a read entry inside the chat's own folder stays read only.
  const chat = [`":root"="read"`, `":project_roots"={"."="write"}`, `":tmpdir"="write"`, `":slash_tmp"="write"`, ...readOnly, ...denied];
  const plan = [`":root"="read"`, ...denied];
  return [
    "-c", `default_permissions=${tomlString(profiles.chat)}`,
    "-c", `permissions.${profiles.chat}.filesystem={${chat.join(", ")}}`,
    "-c", `permissions.${profiles.chat}.network={enabled=false}`,
    "-c", `permissions.${profiles.plan}.filesystem={${plan.join(", ")}}`,
    "-c", `permissions.${profiles.plan}.network={enabled=false}`,
    "-c", "allow_login_shell=false",
    "-c", `shell_environment_policy.inherit="all"`,
    "-c", "shell_environment_policy.ignore_default_excludes=true",
    // A project or user file could turn this on, and it runs the shell profile for each command again.
    "-c", "shell_environment_policy.experimental_use_profile=false",
    "-c", `shell_environment_policy.include_only=[${CODEX_SHELL_ENV.map(tomlString).join(", ")}]`,
    ...isolation.mcpServers.flatMap(({ name, transport }) => ["-c", `mcp_servers.${name}={enabled=false, ${transport === "http"
      ? `url="http://127.0.0.1:9/lanehouse-off"` : `command="false"`}}`]),
    // The login shell's snapshot would run the profile scripts that allow_login_shell keeps out of each command, and
    // apps are ChatGPT connectors served over MCP.
    "--disable", "shell_snapshot", "--disable", "apps",
  ];
}

// What a chat in `cwd` is isolated from, read from disk when its app server starts: each path in both spellings, as
// given and as its real path. `home` and `codexHome` are the app server's own (its env's HOME and CODEX_HOME).
export function codexIsolation(home: string, codexHome: string, stateDir: string, cwd: string): CodexIsolation {
  const lanehouse = entries(home).filter((name) => name.startsWith(".lanehouse")).map((name) => join(home, name));
  const paths = [stateDir, ...lanehouse, ...secretPaths(home),
    ...CODEX_HOME_DENIED.map((path) => join(codexHome, path))];
  const denied = [...new Set(paths.flatMap(spellings))].sort();
  // The CLI of a later Claude chat in this folder reads its .mcp.json.
  const readOnly = [...new Set([join(cwd, ".mcp.json"), join(real(cwd), ".mcp.json")])].filter((path) => !denied.includes(path));
  return { denied, mcpServers: codexMcpServers(codexHome, cwd), readOnly };
}

// Every MCP server name Codex could load for a chat in `cwd`: the system and user config files, each folder's
// .codex/config.toml from `cwd` up, and every installed plugin's server list. Names only; nothing else is kept. A name
// that cannot be turned off by name stops the chat's start: the error names the file, never the name.
export function codexMcpServers(codexHome: string, cwd: string): CodexMcpServer[] {
  const found = new Map<string, CodexMcpServer["transport"]>();
  const configs = ["/etc/codex/config.toml", join(codexHome, "config.toml"), ...ancestors(cwd).map((dir) => join(dir, ".codex", "config.toml"))];
  for (const file of configs) {
    for (const [name, server] of Object.entries(table(tomlFile(file)?.mcp_servers))) {
      found.set(checked(name, file), table(server).url !== undefined ? "http" : "stdio");
    }
  }
  for (const { name, file } of pluginServers(join(codexHome, "plugins", "cache"))) {
    if (!found.has(checked(name, file))) found.set(name, "stdio");
  }
  return [...found].sort(([a], [b]) => a.localeCompare(b)).map(([name, transport]) => ({ name, transport }));
}

// <cache>/<marketplace>/<plugin>/<version>/: the servers its manifest names (`mcpServers`, a file or a table), else .mcp.json.
function pluginServers(cache: string): { name: string; file: string }[] {
  const names: { name: string; file: string }[] = [];
  for (const marketplace of entries(cache)) {
    for (const plugin of entries(join(cache, marketplace))) {
      for (const version of entries(join(cache, marketplace, plugin))) {
        const root = join(cache, marketplace, plugin, version);
        const manifest = join(root, ".codex-plugin", "plugin.json");
        const listed = table(jsonFile(manifest)).mcpServers;
        const file = typeof listed === "string" ? join(root, listed) : listed !== undefined ? manifest : join(root, ".mcp.json");
        const servers = listed !== undefined && typeof listed !== "string" ? listed : jsonFile(file);
        const inner = table(servers).mcpServers;
        names.push(...Object.keys(table(inner ?? servers)).map((name) => ({ name, file })));
      }
    }
  }
  return names;
}

// Codex's own rule for a server name, which is also what a `-c mcp_servers.<name>` key can hold. Any other name is
// refused rather than skipped, so no server is left on.
function checked(name: string, file: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(name)) {
    throw new Error(`Lanehouse cannot turn off an MCP server named in ${file}: its name is not one Codex allows`);
  }
  return name;
}

function ancestors(dir: string): string[] {
  const all = [dir];
  for (let parent = dirname(dir); parent !== all.at(-1); parent = dirname(parent)) all.push(parent);
  return all;
}

function spellings(path: string): string[] {
  try {
    const real = realpathSync(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

// The real path; for a path that does not exist yet, its nearest existing parent's real path plus the rest.
function real(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(real(parent), basename(absolute));
  }
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function table(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// A config file that exists but cannot be read stops the chat's start: its MCP servers could not be turned off.
function tomlFile(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return;
  try {
    return table(Bun.TOML.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error(`Lanehouse could not read ${path} to turn off its MCP servers`);
  }
}

function jsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

// A JSON string is a TOML basic string once DEL, which JSON leaves raw and TOML forbids, is escaped (as in permissions.ts).
export function tomlString(value: string) {
  return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
}
