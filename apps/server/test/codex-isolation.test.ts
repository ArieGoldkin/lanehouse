import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_FULL_ACCESS, CODEX_HOME_DENIED, CODEX_SECRET_PATHS, CODEX_SHELL_ENV, codexIsolation, codexIsolationArgs, codexMcpServers, codexProfileFor,
  codexProfiles } from "../src/agents/codex/isolation.ts";
import { SECRET_PATHS as CLAUDE_SECRET_PATHS } from "../src/agents/claude/isolation.ts";
import { codexChatOptions } from "../src/agents/codex/options.ts";

// The isolation a Codex chat's app server is started with. Pure: no codex runs here.
let dir: string;
let home: string;
let codexHome: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "lanehouse-codex-isolation-")));
  home = join(dir, "home");
  codexHome = join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const profiles = { chat: "lanehouse-0123456789abcdef", plan: "lanehouse-plan-0123456789abcdef" };

test("the app server options are the two profiles, MCP off by name, no login shell and the env allowlist", () => {
  const args = codexIsolationArgs({ denied: ["/h/.lanehouse-pilot", "/h/.ssh", "/h/.ssh"],
    mcpServers: [{ name: "node_repl", transport: "stdio" }, { name: "figma", transport: "http" }] }, profiles);
  expect(args).toEqual([
    "-c", `default_permissions="lanehouse-0123456789abcdef"`,
    "-c", `permissions.lanehouse-0123456789abcdef.filesystem={":root"="read", ":project_roots"={"."="write"}, ":tmpdir"="write", ` +
      `":slash_tmp"="write", "/h/.lanehouse-pilot"="deny", "/h/.ssh"="deny"}`,
    "-c", "permissions.lanehouse-0123456789abcdef.network={enabled=false}",
    "-c", `permissions.lanehouse-plan-0123456789abcdef.filesystem={":root"="read", "/h/.lanehouse-pilot"="deny", "/h/.ssh"="deny"}`,
    "-c", "permissions.lanehouse-plan-0123456789abcdef.network={enabled=false}",
    "-c", "allow_login_shell=false",
    "-c", `shell_environment_policy.inherit="all"`,
    "-c", "shell_environment_policy.ignore_default_excludes=true",
    // A project or user file cannot bring the shell profile back per command.
    "-c", "shell_environment_policy.experimental_use_profile=false",
    "-c", `shell_environment_policy.include_only=["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", ` +
      `"CLAUDE_CONFIG_DIR", "PATH", "LANEHOUSE_AGENT_TOKEN_FILE", "LANEHOUSE_BIN", "LANEHOUSE_URL"]`,
    "-c", "mcp_servers.node_repl={enabled=false, command=\"false\"}",
    "-c", "mcp_servers.figma={enabled=false, url=\"http://127.0.0.1:9/lanehouse-off\"}",
    "--disable", "shell_snapshot", "--disable", "apps",
  ]);
  // Never `:minimal` (it cannot exec codex), never a `/**` glob (it would deny a lane's own worktree), never
  // `inherit="none"` (with include_only it leaves an empty env).
  expect(args.join(" ")).not.toMatch(/:minimal|\/\*\*|inherit="none"|mcp_servers=\{\}/u);
});

test("one secret-path list for Claude and Codex chats, with every path either list had", () => {
  expect(CODEX_SECRET_PATHS).toBe(CLAUDE_SECRET_PATHS);
  for (const path of [".ssh", ".aws", ".config/gh", ".config/glab-cli", "Library/Application Support/glab-cli", ".netrc", ".gnupg",
    ".git-credentials", ".docker/config.json", ".kube", ".npmrc", ".pypirc", "Library/Keychains",
    ".codex/auth.json"]) expect<readonly string[]>(CODEX_SECRET_PATHS).toContain(path);
});

test("a denied path is a TOML basic string, quotes, backslashes and DEL escaped", () => {
  const [, , , filesystem] = codexIsolationArgs({ denied: ['/h/a"b\\c\x7fd'], mcpServers: [] }, profiles);
  expect(filesystem).toContain(`"/h/a\\"b\\\\c\\u007fd"="deny"`);
});

test("Ask, Auto and no mode get the chat profile, Plan the read-only one, Full access Codex's own (outside isolation)", () => {
  expect(codexProfileFor(undefined, profiles)).toBe(profiles.chat);
  expect(codexProfileFor("default", profiles)).toBe(profiles.chat);
  expect(codexProfileFor("acceptEdits", profiles)).toBe(profiles.chat);
  expect(codexProfileFor("auto", profiles)).toBe(profiles.chat);
  expect(codexProfileFor("plan", profiles)).toBe(profiles.plan);
  expect(codexProfileFor("bypass", profiles)).toBe(CODEX_FULL_ACCESS);
  expect(CODEX_FULL_ACCESS).toBe(":danger-full-access");
});

test("each app server gets profile ids no project file can name in advance, each a bare TOML key", () => {
  const first = codexProfiles();
  const second = codexProfiles();
  expect(first.chat).toMatch(/^lanehouse-[0-9a-f]{16}$/u);
  expect(first.plan).toMatch(/^lanehouse-plan-[0-9a-f]{16}$/u);
  expect(first.plan.endsWith(first.chat.slice("lanehouse-".length))).toBe(true);
  expect(second.chat).not.toBe(first.chat);
});

test("the commands' env allowlist mirrors a Claude chat's (claude/sdk.ts authEnvironment) plus PATH and the identity", async () => {
  const source = await readFile(join(import.meta.dir, "../src/agents/claude/sdk.ts"), "utf8");
  const claude = /function authEnvironment[\s\S]*?const keys = \[([^\]]*)\]/u.exec(source)?.[1];
  expect(claude).toBeDefined();
  const keys = [...claude!.matchAll(/"([A-Z_]+)"/gu)].map(([, key]) => key);
  expect(keys.length).toBeGreaterThan(5);
  expect(CODEX_SHELL_ENV).toEqual(expect.arrayContaining([...keys, "PATH", "LANEHOUSE_AGENT_TOKEN_FILE"]));
  expect(CODEX_SHELL_ENV.filter((key) => !keys.includes(key))).toEqual(["PATH", "LANEHOUSE_AGENT_TOKEN_FILE", "LANEHOUSE_BIN", "LANEHOUSE_URL"]);
});

test("denied are the state folder, every ~/.lanehouse* entry, the secret paths, Codex's sign-in and other chats' transcripts, each also by real path", async () => {
  const stateDir = join(home, ".lanehouse-pilot");
  await mkdir(join(stateDir, "worktrees", "lane1"), { recursive: true });
  await mkdir(join(home, ".lanehouse"));
  await mkdir(join(home, ".lanehouse-pilot-browser"));
  await writeFile(join(home, ".lanehouse.backup-1"), "");
  await mkdir(join(home, ".config", "other"), { recursive: true });
  await mkdir(join(dir, "real-ssh"));
  await symlink(join(dir, "real-ssh"), join(home, ".ssh"));
  const cwd = join(stateDir, "worktrees", "lane1");
  const { denied } = codexIsolation(home, codexHome, stateDir, cwd);
  expect(denied).toEqual(expect.arrayContaining([stateDir, join(home, ".lanehouse"), join(home, ".lanehouse-pilot-browser"),
    join(home, ".lanehouse.backup-1"), join(home, ".ssh"), join(dir, "real-ssh"), join(codexHome, "auth.json"),
    // Other chats' transcripts and prompts.
    join(codexHome, "sessions"), join(codexHome, "archived_sessions"), join(codexHome, "history.jsonl"),
    ...CODEX_SECRET_PATHS.map((path) => join(home, path))]));
  for (const path of [".ssh", ".aws", ".config/gh", ".config/glab-cli", ".netrc", ".gnupg", ".docker/config.json", ".kube", ".npmrc",
    ".pypirc", ".git-credentials", "Library/Keychains"]) expect(denied).toContain(join(home, path));
  // The chat's own folder is never denied (the profile's :project_roots re-opens it), nor anything else under HOME.
  expect(denied).not.toContain(cwd);
  expect(denied).not.toContain(join(home, ".config", "other"));
  expect(denied).not.toContain(home);
  expect(new Set(denied).size).toBe(denied.length);
});

test("a tool's tokens in ~/.config are denied, also at a link's target; an unreadable ~/.config stops nothing", async () => {
  await mkdir(join(home, ".config", "any-tool", "tokens"), { recursive: true });
  await mkdir(join(home, ".config", "linked-tool"));
  await mkdir(join(dir, "elsewhere"));
  await symlink(join(dir, "elsewhere"), join(home, ".config", "linked-tool", "tokens"));
  await mkdir(join(home, ".config", "plain-tool"));
  const denied = () => codexIsolation(home, codexHome, join(home, ".lanehouse"), dir).denied;
  expect(denied()).toEqual(expect.arrayContaining([join(home, ".config", "any-tool", "tokens"),
    join(home, ".config", "linked-tool", "tokens"), join(dir, "elsewhere")]));
  expect(denied().filter((path) => path.includes("plain-tool"))).toEqual([]);
  await chmod(join(home, ".config"), 0o000);
  try {
    expect(denied()).toContain(join(home, ".ssh"));
  } finally {
    await chmod(join(home, ".config"), 0o700);
  }
});

test("the chat profile keeps the folder's .mcp.json read only; Plan reads only anyway", () => {
  const args = codexIsolationArgs({ denied: ["/h/.ssh"], mcpServers: [], readOnly: ["/w/.mcp.json"] }, profiles);
  expect(args[3]).toBe(`permissions.${profiles.chat}.filesystem={":root"="read", ":project_roots"={"."="write"}, ":tmpdir"="write", `
    + `":slash_tmp"="write", "/w/.mcp.json"="read", "/h/.ssh"="deny"}`);
  expect(args[7]).toBe(`permissions.${profiles.plan}.filesystem={":root"="read", "/h/.ssh"="deny"}`);
});

test("a Codex chat's folder keeps its .mcp.json read only, in both spellings", async () => {
  const real = join(dir, "work");
  await mkdir(real);
  const link = join(dir, "work-link");
  await symlink(real, link);
  const { readOnly } = codexIsolation(home, codexHome, join(home, ".lanehouse-pilot"), link);
  expect(readOnly).toEqual([join(link, ".mcp.json"), join(real, ".mcp.json")]);
});

test("MCP servers are found by name in the user, project and plugin config, a config file's own transport kept", async () => {
  await writeFile(join(codexHome, "config.toml"), [
    "[mcp_servers.node_repl]", 'command = "/x/node_repl"', "",
    "[mcp_servers.remote]", 'url = "https://example.invalid/mcp"', "",
    '[plugins."kit@tools"]', "enabled = true",
  ].join("\n"));
  const project = join(dir, "project");
  const cwd = join(project, "sub");
  await mkdir(join(project, ".codex"), { recursive: true });
  await mkdir(cwd);
  await writeFile(join(project, ".codex", "config.toml"), '[mcp_servers.proj]\nurl = "http://127.0.0.1:1/p"\n');
  const plugin = join(codexHome, "plugins", "cache", "tools", "kit", "2.7.5");
  await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
  await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "kit", mcpServers: "./servers.json" }));
  await writeFile(join(plugin, "servers.json"), JSON.stringify({ mcpServers: { stitch: { command: "x" }, remote: { url: "y" } } }));
  const bundled = join(codexHome, "plugins", "cache", "openai-bundled", "unified-computer-use", "26.1");
  await mkdir(bundled, { recursive: true });
  await writeFile(join(bundled, ".mcp.json"), JSON.stringify({ cua_repl: { command: "x" } }));
  expect(codexMcpServers(codexHome, cwd)).toEqual([
    { name: "cua_repl", transport: "stdio" },
    { name: "node_repl", transport: "stdio" },
    { name: "proj", transport: "http" },
    { name: "remote", transport: "http" },
    { name: "stitch", transport: "stdio" },
  ]);
});

test("a server name Codex does not allow stops the start, naming the file but never the name", async () => {
  const userConfig = join(codexHome, "config.toml");
  await writeFile(userConfig, '[mcp_servers."bad name"]\ncommand = "x"\n');
  expect(() => codexMcpServers(codexHome, dir))
    .toThrow(`Lanehouse cannot turn off an MCP server named in ${userConfig}: its name is not one Codex allows`);
  await writeFile(userConfig, "[mcp_servers.fine]\ncommand = \"x\"\n");
  const plugin = join(codexHome, "plugins", "cache", "tools", "odd", "1.0");
  await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
  await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({ mcpServers: { "x.y": { command: "x" } } }));
  let message = "";
  try {
    codexMcpServers(codexHome, dir);
  } catch (error) {
    message = error instanceof Error ? error.message : "";
  }
  expect(message).toBe(`Lanehouse cannot turn off an MCP server named in ${join(plugin, ".codex-plugin", "plugin.json")}: its name is not one Codex allows`);
  expect(message).not.toContain("x.y");
});

test("a config file that cannot be read stops the start rather than leave its MCP servers on", async () => {
  await writeFile(join(codexHome, "config.toml"), "[mcp_servers.node_repl\ncommand = ");
  expect(() => codexMcpServers(codexHome, dir)).toThrow(`Lanehouse could not read ${join(codexHome, "config.toml")}`);
  expect(codexMcpServers(join(dir, "no-codex-home"), dir)).toEqual([]);
});

test("codexChatOptions isolates with the app server's own HOME and CODEX_HOME", async () => {
  const stateDir = join(home, ".lanehouse-test");
  await mkdir(stateDir, { recursive: true });
  const otherCodex = join(dir, "codex-home");
  await mkdir(otherCodex);
  await writeFile(join(otherCodex, "config.toml"), "[mcp_servers.mine]\ncommand = \"x\"\n");
  // No codex on this PATH: nothing is run.
  const options = codexChatOptions(stateDir, { HOME: home, PATH: join(dir, "empty-bin"), CODEX_HOME: otherCodex }, () => ({}));
  const isolation = options.isolation(dir);
  expect(isolation.denied).toEqual(expect.arrayContaining([stateDir, join(home, ".ssh"), join(otherCodex, "auth.json")]));
  expect(isolation.mcpServers).toEqual([{ name: "mine", transport: "stdio" }]);
  const defaults = codexChatOptions(stateDir, { HOME: home, PATH: join(dir, "empty-bin") }, () => ({})).isolation(dir);
  expect(defaults.denied).toEqual(expect.arrayContaining(CODEX_HOME_DENIED.map((path) => join(home, ".codex", path))));
});

test("a Codex chat's env has LANEHOUSE_URL once the server listens; the peek reader (no agent) and the server's own copy do not", () => {
  let url: string | undefined;
  const options = codexChatOptions(join(dir, "state"), { HOME: home, PATH: join(dir, "empty-bin"), LANEHOUSE_URL: "http://old/" },
    (agentId) => ({ LANEHOUSE_AGENT_TOKEN_FILE: `/t/${agentId}` }), () => url);
  expect(options.env("a1").LANEHOUSE_URL).toBeUndefined();
  url = "http://127.0.0.1:47280/";
  expect(options.env("a1")).toMatchObject({ LANEHOUSE_URL: url, LANEHOUSE_AGENT_TOKEN_FILE: "/t/a1" });
  expect(options.env().LANEHOUSE_URL).toBeUndefined();
});
