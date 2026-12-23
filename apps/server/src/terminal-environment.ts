import { spawn } from "node:child_process";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { accountLoginShell, loginShell } from "../../holder/src/login-shell.ts";
import { detachedGroupStopper } from "./process-group.ts";

export { accountLoginShell, loginShell } from "../../holder/src/login-shell.ts";

const systemPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const privateKeys = new Set([
  "LAUNCH_TOKEN", "LAUNCH_URL", "SESSION_TOKEN", "SESSION_SECRET", "SESSION_COOKIE",
  "PORT", "ELECTRON_RENDERER_PORT", "ELECTRON_RUN_AS_NODE", "TMUX", "TMUX_PANE", "STY", "WINDOW", "ZELLIJ",
  "TERM_PROGRAM", "TERM_PROGRAM_VERSION",
]);
const tooling = ["__MISE_DIFF", "FNM_MULTISHELL_PATH"] as const;
const preferences = ["SSH_AUTH_SOCK", "EDITOR", "VISUAL"] as const;
const locale = (name: string) => name === "LANG" || name.startsWith("LC_");
const absoluteEntries = (path = "") => [...new Set(path.split(":").filter(isAbsolute))];
const quoteShellArgument = (argument: string) => "'" + argument.replaceAll("'", "'\\''") + "'";
const LOGIN_SHELL_TIMEOUT = 5_000;
const LOGIN_SHELL_RETRY_TIMEOUT = 20_000;
const LOGIN_SHELL_OUTPUT_LIMIT = 128 * 1024;

type Account = { homedir: string; username: string; shell: string | null; privateNames?: readonly string[] };

export function terminalAccount(): Account {
  return { ...userInfo(), shell: accountLoginShell() };
}

export async function terminalEnvironment(
  inherited: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = console.warn,
  account: Account = terminalAccount(),
  workspaceRoot?: string,
  probe = loginEnvironment,
): Promise<{ environment: Record<string, string> & { SHELL: string }; pathFallback: boolean }> {
  const runnerPath = workspaceRoot ? withoutRunnerPath(inherited, workspaceRoot) : undefined;
  const marked = new Set(account.privateNames?.map((name) => name.toUpperCase()));
  const allowed = (name: string) => {
    const key = name.toUpperCase();
    return !key.startsWith("LANEHOUSE_") && !key.startsWith("HOLDER_") && !key.startsWith("VITE_") &&
      !key.startsWith("ZELLIJ_") && !privateKeys.has(key) && !marked.has(key) &&
      (runnerPath === undefined || (key !== "NODE" && !key.startsWith("NPM_")));
  };
  const values = Object.fromEntries(Object.entries(inherited).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && allowed(entry[0]),
  ));
  const shell = loginShell(account.shell, values.SHELL, warn);
  values.HOME ||= account.homedir;
  values.USER ||= account.username;
  values.LOGNAME ||= account.username;
  values.SHELL = shell;
  values.TMPDIR ||= tmpdir();
  const inheritedPath = absoluteEntries(runnerPath ?? values.PATH);
  values.PATH = (inheritedPath.length ? inheritedPath : systemPath).join(":");
  let login: Record<string, string> = {};
  let pathFallback = false;
  // The app icon puts its own Resources folder (bundled bun) first; that is still a GUI launch.
  const appResources = inherited.LANEHOUSE_APP_RESOURCES;
  if (inheritedPath.every((entry) => systemPath.includes(entry) || entry === appResources)) {
    login = await probe(shell, values, LOGIN_SHELL_TIMEOUT);
    let shellPath = absoluteEntries(login.PATH);
    if (!shellPath.length) {
      const retry = await probe(shell, values, LOGIN_SHELL_RETRY_TIMEOUT);
      shellPath = absoluteEntries(retry.PATH);
      if (shellPath.length) login = retry;
    }
    if (shellPath.length) {
      values.PATH = [...new Set([...shellPath, ...inheritedPath])].join(":");
      for (const key of tooling) if (login[key] && allowed(key)) values[key] = login[key];
    } else {
      pathFallback = true;
      warn("Could not read the login shell PATH. Using the available system PATH.");
    }
  }
  if (!Object.entries(values).some(([key, value]) => locale(key) && value)) {
    const settings = Object.entries(login).filter(([key, value]) => locale(key) && allowed(key) && value);
    Object.assign(values, settings.length ? Object.fromEntries(settings) : { LC_CTYPE: "en_US.UTF-8" });
  }
  for (const key of preferences) {
    if (allowed(key) && !values[key] && login[key]) values[key] = login[key];
    if (!values[key]) delete values[key];
  }
  const filtered = Object.fromEntries(Object.entries(values).filter(([key]) => allowed(key)));
  return { environment: { ...filtered, SHELL: shell, TERM_PROGRAM: "lanehouse" }, pathFallback };
}

function withoutRunnerPath(values: NodeJS.ProcessEnv, workspaceRoot: string) {
  if (values.npm_package_json !== join(workspaceRoot, "package.json")) return undefined;
  const runnerBins = new Set<string>();
  let path = resolve(workspaceRoot);
  for (;;) {
    runnerBins.add(join(path, "node_modules", ".bin"));
    if (dirname(path) === path) break;
    path = dirname(path);
  }
  const entries = (values.PATH ?? "").split(":");
  // Bun adds its executable shim and each ancestor's node_modules bin before the parent PATH.
  while (entries[0] && (runnerBins.has(entries[0]) || /^bun-node-[a-f0-9]+$/.test(basename(entries[0])))) entries.shift();
  return entries.join(":");
}

async function loginEnvironment(
  shell: string, inherited: Record<string, string>, timeout: number,
): Promise<Record<string, string>> {
  const marker = randomUUID();
  const names = JSON.stringify(["PATH", ...tooling, ...preferences, "LANG"]);
  const script = "const values = Object.fromEntries(Object.entries(process.env).filter(([key]) => " +
    names + ".includes(key) || key.startsWith('LC_'))); console.log(" +
    JSON.stringify(marker) + " + JSON.stringify(values));";
  const command = [process.execPath, "--no-env-file", "-e", script].map(quoteShellArgument).join(" ");
  try {
    const stdout = await readLoginShellOutput(shell, command, inherited, timeout);
    const start = stdout.lastIndexOf(marker);
    if (start < 0) return {};
    const line = stdout.slice(start + marker.length).split("\n")[0]!;
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && !entry[1].includes("\0")));
  } catch {
    return {};
  }
}

function readLoginShellOutput(shell: string, command: string, env: Record<string, string>, timeout: number) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(shell, ["-ilc", command], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stopGroup = detachedGroupStopper(child.pid, reject);
    const stop = () => {
      clearTimeout(deadline);
      stopGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve("");
    };
    const deadline = setTimeout(stop, timeout);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > LOGIN_SHELL_OUTPUT_LIMIT) stop();
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > LOGIN_SHELL_OUTPUT_LIMIT) stop();
    });
    child.once("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    // Stop children holding the pipes open, then let close deliver the buffered output.
    child.once("exit", stopGroup);
    child.once("close", (code) => {
      clearTimeout(deadline);
      resolve(code === 0 ? Buffer.concat(stdout).toString("utf8") : "");
    });
  });
}
