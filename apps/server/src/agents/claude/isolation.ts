import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SECRET_PATHS, secretPaths } from "../secret-paths.ts";
import { claudeHome, isRecord, localSettingsDirectory, readSmallFile } from "./compact-settings.ts";

// Isolation of Claude chats.
// Every Claude chat Lanehouse starts gets these keys in its flag layer (`--settings`), which sits above user, project
// and local settings: Bash runs in Claude Code's sandbox with no unsandboxed rerun, the file tools stay inside the
// working folders, every Lanehouse state folder and the secret paths below are refused to both, and MCP is off.
// It is a fence against mistakes and injected instructions, not an OS boundary (docs/isolation.md lists what stays open).

// Credentials under HOME that a chat neither reads nor writes: one list with Codex chats (../secret-paths.ts).
export { SECRET_PATHS };

// Every folder in HOME whose name starts with this is Lanehouse state: other launches, backups, previews and a
// preview's browser profile.
const STATE_PREFIX = ".lanehouse";
// Where the CLI reads managed (company) files: managed-mcp.json, managed-settings.json and managed-settings.d/.
export const MANAGED_DIR = process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
// ~/.claude.json holds every project's history; read once per chat start, for its MCP server names only.
const USER_CONFIG_BYTES = 64 * 1024 * 1024;
const EXCLUDED_COMMANDS = "sandbox.excludedCommands";
const RULE_PATH = /^\/[\w./@+-]+$/u;

export type IsolationInput = {
  stateDir: string;
  // The HOME and Claude config folder the chat's CLI runs with.
  home: string;
  claudeHome: string;
  cwd: string;
  // This chat's own token file: Bash may read it (the `lanehouse` CLI does), the Read tool may not.
  tokenFile?: string;
  plansDir?: string;
  // The chat's project root as Lanehouse recorded it (the store, never a file the chat can edit): the only source of
  // the git common dir a linked worktree may write.
  projectRoot?: string;
  mcpServerNames: readonly string[];
};

export type ChatIsolation = {
  // Flag-layer settings: they replace any key of the same name the caller set.
  settings: Record<string, unknown>;
  disallowedTools: string[];
};

export function chatIsolation(input: IsolationInput): ChatIsolation {
  const cwd = real(input.cwd);
  const states = stateDirectories(input.stateDir, input.home);
  const secrets = secretPaths(input.home);
  // What the file tools and writes keep out: each state folder and secret path, or, where the chat works inside one,
  // everything in it beside the chat's own folder (a lane's <state>/worktrees/<name>).
  const fenced = unique([
    ...states.flatMap((state) => around(state, cwd, true)),
    ...secrets.flatMap((secret) => around(secret, cwd, false)),
  ]);
  // A lane's own worktree inside a denied state folder: Bash may read all of it, and nothing else of the state folder
  // (never the project's folder, which holds every sibling lane).
  const ownWorktrees = states.flatMap((state) => {
    const lane = laneFolder(real(state), cwd);
    return lane ? [join(real(state), "worktrees", ...lane)] : [];
  });
  const { common: commonDir, checkout, gitDir } = gitCommonDir(cwd, input.projectRoot);
  // For the folder's .mcp.json the CLI only asks, and in Auto mode its classifier let a chat write it.
  // Lanehouse still reads it (mcpServerNames), so only writes are refused: Edit and Write rules, and Bash's denyWrite.
  const mcpFiles = unique([join(resolve(input.cwd), ".mcp.json"), join(cwd, ".mcp.json")]);
  // A worktree's .git file chooses the git dir that every git command there uses (the user's,
  // and the git Claude Code runs itself); Bash and the file tools may not write it, in both spellings, also from a
  // subfolder. Lanehouse's own git never reads it (worktrees.ts pins the git dir).
  const dotGitFiles = checkout
    ? unique([join(checkout, ".git"), join(resolve(input.cwd, relative(cwd, checkout)), ".git")]) : [];
  const ownBin = join(input.stateDir, "bin");
  const token = input.tokenFile && isAbsolute(input.tokenFile) && within(real(input.tokenFile), real(input.stateDir))
    ? input.tokenFile : undefined;
  return {
    settings: {
      sandbox: {
        enabled: true, failIfUnavailable: true,
        // A dangerouslyDisableSandbox rerun is ignored: every Bash command runs sandboxed.
        allowUnsandboxedCommands: false,
        // Bash keeps today's asks in Ask mode.
        autoAllowBashIfSandboxed: false,
        allowAppleEvents: false, enableWeakerNetworkIsolation: false,
        filesystem: {
          disabled: false,
          // Whole folders: a state file written after the chat started is covered too.
          denyRead: unique([...states, ...secrets].flatMap(spellings)),
          allowRead: unique([...(token ? [token] : []), ownBin, ...ownWorktrees].flatMap(spellings)),
          // denyRead does not stop writes. Never a folder that holds the chat's own folder.
          denyWrite: unique([...fenced, ...mcpFiles, ...dotGitFiles, ...(commonDir ? gitWriteDenies(commonDir, gitDir) : [])]),
          // Commits from a linked worktree write into the main checkout's .git; gitWriteDenies keeps the rest out.
          ...(commonDir && { allowWrite: spellings(commonDir) }),
        },
        // Loopback stays open, so tests and dev servers can bind. What it leaves open: a chat can
        // reach every port on 127.0.0.1 (docs/isolation.md).
        network: { allowLocalBinding: true, allowAllUnixSockets: false },
      },
      permissions: {
        blockWritesOutsideWorkingDirectories: true,
        // The file tools read only inside the working folders and the exempt paths.
        blockFileToolReadsOutsideWorkingDirectories: true,
        workingDirectoriesExclude: fenced,
        blockReadsExemptPaths: unique([
          ...(input.plansDir ? [input.plansDir] : []),
          join(input.claudeHome, "plugins", "cache"), join(input.claudeHome, "plugins", "marketplaces"),
          join(input.claudeHome, "skills"), ...(commonDir ? [commonDir] : []),
        ].flatMap(spellings)),
        // Each excluded path also has Read deny rules, or a Grep or Glob rooted above it is refused.
        // A path a rule could misread (a space, brackets, a glob character) gets none: the exclude above still refuses
        // it, and a search rooted above it is refused too, which fails closed.
        deny: [
          ...fenced.filter((path) => RULE_PATH.test(path))
            .flatMap((path) => ["Read", "Edit"].flatMap((tool) => [`${tool}(/${path})`, `${tool}(/${path}/**)`])),
          // A folder a rule could misread gets none: Bash's denyWrite still holds, the file tools do not (docs/isolation.md).
          ...[...mcpFiles, ...dotGitFiles].filter((path) => RULE_PATH.test(path)).flatMap((path) => [`Edit(/${path})`, `Write(/${path})`]),
        ],
      },
      // Never --strict-mcp-config or --mcp-config (both exit 1 beside a managed-mcp.json). Every server is denied
      // by name, every remote one by URL, and project servers and claude.ai connectors are off.
      deniedMcpServers: [{ serverUrl: "*" }, ...input.mcpServerNames.map((serverName) => ({ serverName }))],
      enableAllProjectMcpServers: false,
      disableClaudeAiConnectors: true,
    },
    disallowedTools: ["mcp__*"],
  };
}

// The flag-layer keys isolation owns. A live settings change must not carry them: the CLI replaces a top-level key
// whole, so a later `permissions` would drop every deny rule.
export const ISOLATION_KEYS = ["sandbox", "permissions", "deniedMcpServers", "enableAllProjectMcpServers",
  "disableClaudeAiConnectors"] as const;

// The state folder plus every ~/.lanehouse* entry.
function stateDirectories(stateDir: string, home: string) {
  let names: string[] = [];
  try {
    names = readdirSync(home).filter((name) => name.startsWith(STATE_PREFIX));
  } catch {
    // An unreadable HOME lists none; the chat's own state folder is still denied.
  }
  return unique([resolve(stateDir), ...names.map((name) => join(home, name))]);
}

// What to keep out for `base` when the chat works in `cwd`: all of base, unless cwd is base or lies inside it. Then
// the chat's own folder must stay open, so only a lane's worktree folder (<state>/worktrees/<project>/<lane>) is let
// through and every other entry around it is listed: the rest of the state folder, every other project's folder and
// every sibling lane. Any other folder inside base lists all of base's entries (fail closed).
function around(base: string, cwd: string, lanes: boolean): string[] {
  const realBase = real(base);
  if (!within(cwd, realBase)) return spellings(base);
  const lane = lanes ? laneFolder(realBase, cwd) : undefined;
  const worktrees = join(realBase, "worktrees");
  const kept = lane
    ? [...entries(realBase, "worktrees"), ...entries(worktrees, lane[0]), ...entries(join(worktrees, lane[0]), lane[1])]
    : entries(realBase);
  // Each kept path also in the spelling the base was given in (/var against /private/var, a linked HOME).
  return kept.flatMap((path) => unique([...spellings(path), ...(base === realBase ? [] : [base + path.slice(realBase.length)])]));
}

// The <project> and <lane> names of a lane worktree (worktrees.ts: <state>/worktrees/<project>/<lane>) that holds
// cwd, or undefined for any other folder in the state folder.
function laneFolder(realBase: string, cwd: string): [project: string, lane: string] | undefined {
  if (realBase === cwd) return;
  const [first, project, lane] = relative(realBase, cwd).split(sep);
  return first === "worktrees" && project && lane ? [project, lane] : undefined;
}

function entries(directory: string, except?: string) {
  try {
    return readdirSync(directory).filter((name) => name !== except).map((name) => join(directory, name));
  } catch {
    return [];
  }
}

// The git common dir a linked worktree commits into (<main>/.git), or a main checkout's .git above cwd, and for a
// worktree the folder that holds its .git file (`checkout`, whatever that file says).
// No common dir when .git sits in cwd, which is writable already.
// A .git FILE and the commondir it leads to are in folders a chat can write, so they never choose the folder: a
// worktree gets its common dir only when both lead exactly to the .git directory of the project Lanehouse recorded.
// Anything else gets nothing, and commits from there fail, which is the safe failure.
export function gitCommonDir(cwd: string, projectRoot?: string): { common?: string; checkout?: string; gitDir?: string } {
  for (let directory = cwd; ; directory = dirname(directory)) {
    const dotGit = join(directory, ".git");
    let kind: "file" | "dir" | undefined;
    try {
      const info = lstatSync(dotGit);
      kind = info.isFile() ? "file" : info.isDirectory() ? "dir" : undefined;
    } catch {
      kind = undefined;
    }
    if (kind === "dir") return directory === cwd ? {} : { common: real(dotGit) };
    if (kind === "file") {
      const checkout = directory;
      const expected = projectRoot && isAbsolute(projectRoot) ? projectGitDir(projectRoot) : undefined;
      const pointer = /^gitdir:\s*(.+)$/mu.exec(readSmallFile(dotGit) ?? "")?.[1]?.trim();
      if (!expected || !pointer) return { checkout };
      // git worktree add writes <common>/worktrees/<name>, whose commondir leads back to <common>.
      const gitDir = real(resolve(directory, pointer));
      if (dirname(gitDir) !== join(expected, "worktrees")) return { checkout };
      const common = (readSmallFile(join(gitDir, "commondir")) ?? "").trim();
      return common && real(resolve(gitDir, common)) === expected ? { common: expected, checkout, gitDir } : { checkout };
    }
    if (dirname(directory) === directory) return {};
  }
}

// A chat granted the main checkout's .git needs only objects, refs, logs, packed-refs and, in a lane,
// its own git dir. Everything else there that git reads as settings or another checkout's state is denied by name, so
// it does not rest only on what a Claude Code version refuses on its own (2.1.354 refused most of it; HEAD, index and
// info were open). The grant is still the whole .git minus these names: a new path, or one renamed away (2.1.354
// refuses renaming worktrees), is not covered. Denied: the shared config, config.worktree, commondir, hooks, info and
// modules (a submodule project's config), every other lane's git dir, and in a lane the
// main checkout's HEAD and index and its own git dir's commondir, gitdir and config.worktree. A chat in the main checkout
// commits with that HEAD and index, so they stay open there. A lane's git dir made after the chat started is not listed.
function gitWriteDenies(common: string, gitDir?: string) {
  const own = gitDir ? basename(gitDir) : undefined;
  return [
    ...["config", "config.worktree", "commondir", "hooks", "info", "modules", ...(own ? ["HEAD", "index"] : [])].map((name) => join(common, name)),
    ...entries(join(common, "worktrees"), own),
    ...(gitDir ? ["commondir", "gitdir", "config.worktree"].map((name) => join(gitDir, name)) : []),
  ].flatMap(spellings);
}

// The .git directory of the repository holding a recorded project root (the root itself, or a folder above it for a
// subfolder project). A link named .git is not one.
function projectGitDir(projectRoot: string) {
  for (let directory = real(projectRoot); ; directory = dirname(directory)) {
    try {
      if (lstatSync(join(directory, ".git")).isDirectory()) return real(join(directory, ".git"));
    } catch {
      // No .git here: look one folder up.
    }
    if (dirname(directory) === directory) return;
  }
}

// The names of every MCP server the CLI could start, read as names only: managed-mcp.json, the user's
// ~/.claude.json (top level and per project), each installed plugin's servers, and the project's .mcp.json.
export function mcpServerNames(environment: NodeJS.ProcessEnv, cwd: string, managedDir = MANAGED_DIR): string[] {
  const names = new Set<string>();
  const add = (source: unknown, prefix?: string) => {
    if (!isRecord(source)) return;
    for (const name of Object.keys(source)) {
      if (!name.trim() || name.length > 256) continue;
      names.add(name);
      if (prefix) names.add(`plugin:${prefix}:${name}`);
    }
  };
  const servers = (file: string, maxBytes?: number) => {
    const parsed = parse(file, maxBytes);
    return isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
  };
  add(servers(join(managedDir, "managed-mcp.json")));
  add(servers(join(resolve(cwd), ".mcp.json")));
  const home = environment.HOME?.trim();
  const config = environment.CLAUDE_CONFIG_DIR?.trim();
  const userFile = config ? join(resolve(config), ".claude.json") : home ? join(home, ".claude.json") : undefined;
  const user = userFile && parse(userFile, USER_CONFIG_BYTES);
  if (isRecord(user)) {
    add(user.mcpServers);
    if (isRecord(user.projects)) for (const project of Object.values(user.projects)) {
      if (isRecord(project)) add(project.mcpServers);
    }
  }
  const claude = claudeHome(environment);
  const installed = claude && parse(join(claude, "plugins", "installed_plugins.json"));
  if (isRecord(installed) && isRecord(installed.plugins)) {
    for (const [id, installs] of Object.entries(installed.plugins)) {
      const plugin = id.split("@")[0] ?? id;
      for (const install of Array.isArray(installs) ? installs : [installs]) {
        const path = isRecord(install) && typeof install.installPath === "string" && isAbsolute(install.installPath)
          ? install.installPath : undefined;
        if (!path) continue;
        const file = parse(join(path, ".mcp.json"));
        add(isRecord(file) && isRecord(file.mcpServers) ? file.mcpServers : file, plugin);
        const manifest = parse(join(path, ".claude-plugin", "plugin.json"));
        const declared = isRecord(manifest) ? manifest.mcpServers : undefined;
        for (const entry of Array.isArray(declared) ? declared : [declared]) {
          if (isRecord(entry)) add(isRecord(entry.mcpServers) ? entry.mcpServers : entry, plugin);
          else if (typeof entry === "string") add(servers(resolve(path, entry)) ?? parse(resolve(path, entry)), plugin);
        }
      }
    }
  }
  return [...names].sort();
}

// A chat does not start while a managed, user, project or local settings file has
// sandbox.excludedCommands.
// Those commands would run outside the sandbox, and an array set there cannot be cleared from the flag layer. The
// answer names the file and the key only, never a value.
export function excludedCommandsRefusal(environment: NodeJS.ProcessEnv, cwd: string, managedDir = MANAGED_DIR): string | undefined {
  for (const file of [...managedSettingsFiles(managedDir), ...settingsFiles(environment, cwd)]) {
    const parsed = parse(file);
    const sandbox = isRecord(parsed) ? parsed.sandbox : undefined;
    if (!isRecord(sandbox) || !Object.hasOwn(sandbox, "excludedCommands")) continue;
    const value = sandbox.excludedCommands;
    if (Array.isArray(value) && value.length === 0) continue;
    return `Lanehouse will not run this chat: ${file} sets ${EXCLUDED_COMMANDS}, which would run those commands outside `
      + `the chat's sandbox. Remove ${EXCLUDED_COMMANDS} from that file, then send again. Your draft was kept.`;
  }
}

// The settings files the CLI may load for a chat in cwd: user (settings.json and settings.local.json), project and
// local, in cwd and at the repository root (the main checkout for a worktree).
function settingsFiles(environment: NodeJS.ProcessEnv, cwd: string) {
  const home = claudeHome(environment);
  const project = resolve(cwd);
  const root = localSettingsDirectory(project, environment.HOME);
  return unique([
    ...(home ? [join(home, "settings.json"), join(home, "settings.local.json")] : []),
    ...[project, root].flatMap((folder) => [join(folder, ".claude", "settings.json"), join(folder, ".claude", "settings.local.json")]),
  ]);
}

// Managed settings: managed-settings.json and each .json drop-in in managed-settings.d.
function managedSettingsFiles(managedDir: string) {
  const dropIns = join(managedDir, "managed-settings.d");
  let names: string[] = [];
  try {
    names = readdirSync(dropIns).filter((name) => name.endsWith(".json")).sort();
  } catch {
    // No drop-in folder.
  }
  return [join(managedDir, "managed-settings.json"), ...names.map((name) => join(dropIns, name))];
}

function parse(file: string, maxBytes?: number): unknown {
  try {
    return JSON.parse(readSmallFile(file, maxBytes) ?? "");
  } catch {
    return undefined;
  }
}

// A path as given and as its links resolve (sandbox rules and deny rules match each spelling as written).
function spellings(path: string) {
  return unique([path, real(path)]);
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

function within(path: string, folder: string) {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

function unique(paths: readonly string[]) {
  return [...new Set(paths)];
}
