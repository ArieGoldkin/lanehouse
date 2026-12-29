import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { RootSchema, validProjectFolderName, type ErrorCode } from "@lanehouse/contracts";
import { is } from "valibot";
import { gitSafeArgs, isInsideGitProject, spawnGit } from "./worktrees.ts";

export async function canonicalDirectory(path: string) {
  const canonical = await realpath(path);
  if (!is(RootSchema, canonical) || !(await stat(canonical)).isDirectory()) throw new Error("Invalid directory");
  return canonical;
}

type PathProblem = "name" | "parent" | "forbidden";

export async function projectDestination(path: string, allowed: (root: string) => boolean): Promise<
  { root: string; reason?: never } | { root?: never; reason: PathProblem }> {
  if (inGitMetadata(path)) return { reason: "forbidden" };
  const name = basename(path);
  if (!validProjectFolderName(name)) return { reason: "name" as const };
  try {
    const root = join(await canonicalDirectory(dirname(path)), name);
    if (!is(RootSchema, root)) return { reason: "name" as const };
    return !inGitMetadata(root) && allowed(root) ? { root } : { reason: "forbidden" as const };
  } catch {
    return { reason: "parent" as const };
  }
}

export async function missingProjectFolder(path: string, allowed: (root: string) => boolean) {
  const destination = await projectDestination(path, allowed);
  if (!destination.root) return { state: "unavailable", reason: destination.reason } as const;
  try {
    // lstat treats a dangling link as occupied too.
    await lstat(destination.root);
    return { state: "unavailable", reason: "occupied" } as const;
  } catch (error) {
    return fsCode(error) === "ENOENT"
      ? { state: "missing", root: destination.root,
        ...(isInsideGitProject(dirname(destination.root)) && { insideProject: true as const }) } as const
      : { state: "unavailable" } as const;
  }
}

function inGitMetadata(path: string) {
  return path.split("/").some((part) => part.toLowerCase() === ".git");
}

export const destinationError: Record<PathProblem, ErrorCode> = {
  name: "INVALID_COMMAND", parent: "PROJECT_FOLDER_FAILED", forbidden: "FORBIDDEN",
};

export async function createProjectDirectory(root: string): Promise<ErrorCode | undefined> {
  try {
    // One non-recursive mkdir is the only operation that claims a name, under the volume's own case rules.
    await mkdir(root, { mode: 0o700 });
  } catch (error) {
    return fsCode(error) === "EEXIST" ? "PROJECT_PATH_EXISTS" : "PROJECT_FOLDER_FAILED";
  }
  try {
    return await canonicalDirectory(root) === root ? undefined : "PROJECT_PATH_CHANGED";
  } catch {
    return "PROJECT_PATH_CHANGED";
  }
}

export async function initializeProjectGit(root: string, signal: AbortSignal) {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0" };
  const isolated = { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const run = (args: string[], config: Record<string, string> = isolated) =>
    spawnGit(root, [...gitSafeArgs(), "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
      config, 5_000, signal, undefined, "SIGKILL", 8_192);
  const ready = await run(["init", "--quiet", "--template=", "--initial-branch=main"]);
  if (ready.code !== 0) return false;
  // Consult the user's Git identity as the lane commit does. Only those two values are needed for the isolated write.
  const identity = async (key: string, fallback: string) => {
    const result = await run(["config", "--null", "--get", key], env);
    const value = result.stdout.replace(/\0$/u, "").trim();
    return result.code === 0 && value && !/[\x00-\x1f\x7f]/u.test(value) ? value : fallback;
  };
  const [name, email] = await Promise.all([identity("user.name", "Lanehouse"), identity("user.email", "lanehouse@localhost")]);
  const commit = await run(["-c", `user.name=${name}`, "-c", `user.email=${email}`,
    "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Start project"]);
  return commit.code === 0;
}

function fsCode(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
