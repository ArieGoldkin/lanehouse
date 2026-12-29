import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { type FileHandle, mkdir, open, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CHANGED_FILES_LIMIT, CHANGED_PATH_UNITS, LABEL_MAX_LENGTH, REVIEW_LINES_LIMIT, type ChangedFile, type ErrorCode, type ReviewResult, type ReviewSelection, type ReviewViewMode, type Worktree, type WorktreeChanges } from "../../../packages/contracts/src/index.ts";
import { reviewEnvName, reviewSecretName } from "./agents/secret-paths.ts";
import { detachedGroupStopper } from "./process-group.ts";
import type { StateStore } from "./store.ts";
import { isWithinWorkspace } from "./workspace.ts";

const GIT_MS = 10_000;
const ADD_MS = 300_000;
const SLUG_MAX = 24;
const DETAIL_MAX = 240;
const OUTPUT_AFTER_EXIT_MS = 2_000;
// Lanehouse's own git runs no hook and no fsmonitor command of the repository, whatever its config or a
// chat wrote: these run outside every sandbox. `git worktree add` therefore skips the project's post-checkout hook.
// `hooksPath` is a test seam only (worktrees.test.ts uses a hook to make git fail or wait at a chosen step); nothing
// outside the tests sets it, and no environment variable or setting reaches it.
// `around` runs just before and just after the git process itself, to stand in for a lane changing files
// while git runs.
export const gitHooksForTests: {
  hooksPath?: string; around?: (args: readonly string[], when: "before" | "after") => void | Promise<void>;
} = {};
export function gitSafeArgs() {
  // --no-optional-locks: a status never writes the index, so nothing a chat planted there is written through.
  return ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${gitHooksForTests.hooksPath ?? "/dev/null"}`];
}

export class WorktreeError extends Error {
  // `ran`: git had already run when Lanehouse refused its result. `removed`: the worktree is gone anyway.
  constructor(readonly code: Extract<ErrorCode, "UNSUPPORTED_OPERATION" | "WORKTREE_FAILED" | "WORKTREE_DIRTY">, readonly detail?: string,
    readonly ran = false, readonly removed = false) {
    super(code);
  }
}

export type CreatedWorktree = { worktree: Worktree; created: boolean };
type Git = { code: number; stdout: string; stderr: string; tooLarge?: true; timedOut?: true };
type ClaimFolder = (folder: string) => (() => void) | undefined;

/** Branch slug from the chat name: lower-case words joined by dashes, at most 24 characters. */
export function worktreeSlug(name: string | undefined) {
  const slug = (name ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, SLUG_MAX).replace(/-+$/, "");
  return slug || "chat";
}

/** The row id is derived from the command ID, so a retry of the same command finds the same row. */
export function worktreeIdFor(commandId: string) {
  const hex = digest("worktree\0" + commandId.toLowerCase());
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Creates a new git worktree for a chat. The row is written as `creating` before git runs, so a
 * restart can adopt the folder or undo only what this command made.
 */
export async function createWorktree(store: StateStore, request: {
  projectRoot: string; worktreesRoot: string; commandId: string; name?: string;
  // Aborted by shutdown. Rollback after our own abort may force; see rollbackWorktree.
  signal?: AbortSignal;
  claimFolder?: ClaimFolder;
}): Promise<CreatedWorktree> {
  const { projectRoot, commandId } = request;
  const reads = newReads();
  const id = worktreeIdFor(commandId);
  const prior = store.get("worktree", id);
  // A row left by an earlier run of this command ID is only reused for the same project and chat name.
  if (prior && (store.get("project", prior.projectId)?.root !== projectRoot ||
      !prior.branch?.startsWith(`lanehouse/${worktreeSlug(request.name)}-`))) {
    throw new WorktreeError("WORKTREE_FAILED", "This command ID already made a worktree for a different chat.");
  }
  if (prior?.state === "ready") return { worktree: prior, created: false };
  if (prior?.state === "creating") {
    const settled = await settleCreating(store, prior, projectRoot, request.claimFolder);
    if (settled) return { worktree: settled, created: true };
  }
  // A row that could not be settled keeps its folder known; never overwrite it with a new attempt.
  if (store.get("worktree", id)) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `An earlier attempt left a worktree that Lanehouse could not check or remove: ${prior?.checkout ?? id}`));
  }

  const top = await git(reads, projectRoot, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new WorktreeError("UNSUPPORTED_OPERATION");
  const prefix = await repoPrefix(reads, projectRoot);
  // A subfolder must be tracked, or it would not exist inside the new worktree.
  if (prefix && !await trackedGitFolder(reads, projectRoot)) {
    throw new WorktreeError("WORKTREE_FAILED", "The project folder is not tracked by git, so a worktree would not contain it.");
  }
  const base = await readBase(reads, projectRoot);
  if (!base) {
    throw new WorktreeError("WORKTREE_FAILED", "The repository has no commit to start from.");
  }
  const { baseCommit, baseRef } = base;
  if (baseRef.length > LABEL_MAX_LENGTH) {
    throw new WorktreeError("WORKTREE_FAILED",
      `The current branch name is too long (over ${LABEL_MAX_LENGTH} characters) to start a worktree from. Choose Local, or switch to a shorter branch.`);
  }
  const common = await git(reads, projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common.code !== 0) throw new WorktreeError("UNSUPPORTED_OPERATION");
  const commonDir = await realpath(common.stdout.trim());
  const repo = basename(commonDir) === ".git" ? basename(dirname(commonDir)) : basename(commonDir).replace(/\.git$/, "");

  const slug = worktreeSlug(request.name);
  await mkdir(request.worktreesRoot, { recursive: true, mode: 0o700 });
  const parent = join(await realpath(request.worktreesRoot), repo || "repo");
  // The folder is named after the branch's last part, so the two always end in the same suffix. When either
  // is taken, both move on to the same -2, -3 and so on.
  const first = `${slug}-${digest("branch\0" + commandId.toLowerCase()).slice(0, 6)}`;
  let name = first;
  for (let n = 2; await branchExists(reads, projectRoot, `lanehouse/${name}`) || existsSync(join(parent, name)); n++) name = `${first}-${n}`;
  const branch = `lanehouse/${name}`;
  const checkout = join(parent, name);

  const worktree: Worktree = {
    id, projectId: "", root: prefix ? join(checkout, prefix) : checkout, checkout, branch,
    origin: "lanehouse", baseRef, baseCommit, createdAt: new Date().toISOString(), state: "creating",
  };
  store.write(() => {
    worktree.projectId = store.ensureProject(projectRoot).id;
    store.put({ entity: "worktree", value: worktree });
  });
  const added = await mkdir(parent, { recursive: true, mode: 0o700 })
    .then(() => git(reads, projectRoot, ["worktree", "add", "-b", branch, "--", checkout, baseCommit], ADD_MS, request.signal))
    .catch((error) => ({ code: -1, stdout: "", stderr: error instanceof WorktreeError ? error.detail ?? "" : "" }));
  if (added.code !== 0) {
    // A rollback that meets the same refusal fails too; the first error stays, with what is left.
    const removed = await rollbackWorktree(store, worktree, projectRoot,
      { aborted: request.signal?.aborted === true, claimFolder: request.claimFolder, reads }).catch(() => undefined);
    if (removed === undefined) {
      throw new WorktreeError("WORKTREE_FAILED", shortDetail(
        `${added.stderr} Kept: branch ${branch} and its folder. Fix that, then restart Lanehouse.`));
    }
    const detail = removed ? undefined : keptWorktreeDetail(checkout, added.stderr);
    throw new WorktreeError("WORKTREE_FAILED", detail || shortDetail(added.stderr) || "git worktree add failed");
  }
  const ready: Worktree = { ...worktree, state: "ready" };
  store.write(() => store.put({ entity: "worktree", value: ready }));
  return { worktree: ready, created: true };
}

/**
 * Undo only what this command created. The folder is removed only when git lists it as this branch's
 * worktree, and the branch is deleted only while it still points at the base commit.
 *
 * After our own shutdown abort, a half-made checkout with only missing tracked files can be removed with force.
 * A partial file could also be a later edit, so a modified file always keeps the checkout.
 */
export async function rollbackWorktree(store: StateStore, worktree: Worktree, projectRoot: string,
  { aborted = false, claimFolder, reads = newReads() }: { aborted?: boolean; claimFolder?: ClaimFolder; reads?: ConfigReads } = {}) {
  const { checkout, branch } = worktree;
  if (worktree.origin !== "lanehouse" || !checkout || !branch) return false;
  const inUse = store.openSessionsIn(checkout).length > 0 || store.activeTerminals().some(({ worktreeId }) => {
    const root = store.get("worktree", worktreeId)?.root;
    return root !== undefined && isWithinWorkspace(checkout, root);
  });
  const release = inUse ? undefined : claimFolder?.(checkout);
  try {
    const listed = await listWorktrees(reads, projectRoot);
    const entry = listed?.find(({ path }) => path === checkout);
    const registered = entry?.branch === `refs/heads/${branch}`;
    const presence = folderPresence(checkout);
    if (inUse || (claimFolder && !release) || !listed || presence === "unknown" || (entry && !registered)) {
      return keepWorktree(store, worktree, registered);
    }
    if (presence === "present" && !entry) return false;
    if (entry) {
      let force = false;
      if (presence === "present") {
        const status = await checkoutGit(reads, projectRoot, checkout,
          ["status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=dirty"]);
        if (status.code !== 0) return keepWorktree(store, worktree, registered);
        // A submodule or a nested repository is never removed without the user.
        if ((await repositoriesInside(reads, projectRoot, checkout, status.stdout)).length) return keepWorktree(store, worktree, registered);
        if (status.stdout) {
          force = aborted && status.stdout.split("\0").filter(Boolean).every((line) => line.startsWith(" D "))
            && (await branchTip(reads, projectRoot, branch)) === worktree.baseCommit && await canForcePartialCheckout(reads, projectRoot, checkout);
          if (!force) return keepWorktree(store, worktree, registered);
        }
      }
      const removed = await removeRegistered(reads, projectRoot, checkout, force);
      if (removed.code !== 0 || folderPresence(checkout) !== "gone") {
        const stillListed = (await listWorktrees(reads, projectRoot))?.some((row) => row.path === checkout && row.branch === entry.branch);
        return keepWorktree(store, worktree, stillListed === true);
      }
    }
    if (worktree.baseCommit && await branchTip(reads, projectRoot, branch) === worktree.baseCommit) {
      await git(reads, projectRoot, ["branch", "-D", branch]);
    }
    if (folderPresence(checkout) !== "gone") return false;
    store.write(() => store.removeWorktree(worktree.id));
    return true;
  } finally {
    release?.();
  }
}

async function canForcePartialCheckout(reads: ConfigReads, projectRoot: string, checkout: string) {
  // Git status can omit ignored submodule files and changes to entries marked assume-unchanged or skip-worktree.
  const index = await checkoutGit(reads, projectRoot, checkout, ["ls-files", "-v", "--stage", "-z"]);
  return index.code === 0 && index.stdout.split("\0").filter(Boolean).every((line) => /^H (100644|100755|120000) /u.test(line));
}

function keepWorktree(store: StateStore, worktree: Worktree, registered: boolean) {
  const current = store.get("worktree", worktree.id);
  if (registered && current?.state === "creating" && worktree.checkout && folderPresence(worktree.checkout) === "present") {
    store.write(() => store.put({ entity: "worktree", value: { ...current, state: "ready" } }));
  }
  return false;
}

/** After a restart: adopt a row left `creating` when git has its worktree, otherwise roll it back. */
export async function recoverWorktrees(store: StateStore, claimFolder?: ClaimFolder) {
  for (const worktree of store.creatingWorktrees()) {
    const project = store.get("project", worktree.projectId);
    if (project) await settleCreating(store, worktree, project.root, claimFolder).catch(() => undefined);
  }
}

async function settleCreating(store: StateStore, worktree: Worktree, projectRoot: string, claimFolder?: ClaimFolder) {
  const reads = newReads();
  const listed = await listWorktrees(reads, projectRoot);
  if (!listed) return;
  const entry = listed.find(({ path }) => path === worktree.checkout);
  if (entry && entry.branch === `refs/heads/${worktree.branch}` && worktree.checkout && folderPresence(worktree.checkout) === "present") {
    const ready: Worktree = { ...worktree, state: "ready" };
    store.write(() => store.put({ entity: "worktree", value: ready }));
    return ready;
  }
  await rollbackWorktree(store, worktree, projectRoot, { claimFolder, reads });
}

export type GitProbe = { state: "repo"; ref: string; commit: string }
  | { state: "not_repo" | "unavailable"; reason?: "no_commit" | "untracked" };

/**
 * Read-only: what a New worktree in this folder would start from. The dialog shows it as
 * "from <ref> @ <short sha>". It changes no git state.
 */
export async function probeGit(projectRoot: string, signal?: AbortSignal): Promise<GitProbe> {
  const deadline = AbortSignal.timeout(GIT_MS);
  // A repository Lanehouse refuses (a link in its git folder) is unavailable, never an error.
  return readProbe(newReads({ stop: signal ? AbortSignal.any([signal, deadline]) : deadline }), projectRoot).catch(() => ({ state: "unavailable" }));
}

async function readProbe(reads: ConfigReads, projectRoot: string): Promise<GitProbe> {
  const top = await git(reads, projectRoot, ["rev-parse", "--show-toplevel"]).catch(() => undefined);
  if (!top) return { state: "unavailable" };
  if (top.code !== 0) return /not a git repository/i.test(top.stderr) ? { state: "not_repo" } : { state: "unavailable" };
  const base = await readBase(reads, projectRoot);
  if (!base) return { state: "not_repo", reason: "no_commit" };
  if (base.baseRef.length > LABEL_MAX_LENGTH) return { state: "unavailable" };
  if (await repoPrefix(reads, projectRoot) && !await trackedGitFolder(reads, projectRoot)) {
    return { state: "not_repo", reason: "untracked" };
  }
  return { state: "repo", ref: base.baseRef, commit: base.baseCommit.slice(0, 7) };
}

async function repoPrefix(reads: ConfigReads, root: string) {
  const prefix = await git(reads, root, ["rev-parse", "--show-prefix"]);
  if (prefix.code !== 0) throw new WorktreeError("WORKTREE_FAILED");
  return prefix.stdout.trimEnd().replace(/\/+$/u, "");
}

async function trackedGitFolder(reads: ConfigReads, root: string) {
  return (await git(reads, root, ["rev-parse", "--verify", "--quiet", "HEAD:./"])).code === 0;
}

/**
 * Removes the folder of a worktree Lanehouse created, with plain `git worktree remove`.
 * A dirty folder is refused with WORKTREE_DIRTY unless `force` (the second confirm). The branch is never touched.
 * A folder that is already gone only has git's stale entry for this one path cleared; `git worktree prune` is
 * never run.
 */
export async function removeWorktreeFolder(worktree: Worktree, projectRoot: string, force: boolean, signal?: AbortSignal) {
  const reads = newReads();
  const removal = await checkWorktreeRemoval(worktree, projectRoot, force, signal, reads);
  if (!removal) return;
  const { checkout, force: allowForce, timeout } = removal;
  const removed = await removeRegistered(reads, projectRoot, checkout, allowForce, timeout, signal).catch((error: unknown) => {
    // Refused after git ran, with the folder and git's record of it gone: the removal worked.
    if (!(error instanceof WorktreeError) || !error.ran || folderPresence(checkout) !== "gone" || registeredFor(projectRoot, checkout)) throw error;
    const cause = error.detail ? error.detail.charAt(0).toLowerCase() + error.detail.slice(1) : "git reported a problem.";
    throw new WorktreeError(error.code, shortDetail(`The worktree was removed, but ${cause} Delete what it names.`), true, true);
  });
  if (removed.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(removed.stderr) || "git worktree remove failed");
}

// git worktree remove, from the project root. Its own status runs in the lane with the lane's git dir,
// so that git dir's config.worktree is checked for this call too (a folder already gone runs no status).
async function removeRegistered(reads: ConfigReads, projectRoot: string, checkout: string, force: boolean, timeout = GIT_MS, signal?: AbortSignal) {
  const lane = folderPresence(checkout) === "gone" ? undefined : worktreeRepo(projectRoot, checkout).gitDir;
  return git(reads, projectRoot, ["worktree", "remove", ...(force ? ["--force"] : []), "--", checkout], timeout, signal, repoOf(projectRoot), lane);
}

// Whether any registered git dir still names this checkout.
function registeredFor(projectRoot: string, checkout: string) {
  const common = repoOf(projectRoot)?.common;
  const dotGit = resolve(checkout, ".git");
  return common !== undefined && laneGitDirs(common).some((gitDir) => {
    const recorded = readText(join(gitDir, "gitdir"))?.trim();
    return recorded !== undefined && resolve(gitDir, recorded) === dotGit;
  });
}

/**
 * Folders a tool (a plugin's session hooks) fills for its own session when an agent starts in a worktree. Matched
 * as path prefixes against untracked entries only, so a tracked or modified file under `.claude/` still counts as
 * dirty. Lanehouse never writes to .gitignore or the shared info/exclude to hide them: worktrees share that file.
 */
const TOOL_OWNED_PATHS = [".claude/context/", ".claude/continuity/"];
const byTool = ({ code, path }: { code: string; path: string }) =>
  code === "??" && TOOL_OWNED_PATHS.some((prefix) => path.startsWith(prefix));

function scratchDirectories(checkout: string) {
  const directoryOrMissing = (path: string) => lstatSync(join(checkout, path), { throwIfNoEntry: false })?.isDirectory() !== false;
  // Check each parent first and strip the trailing slash so lstat inspects a link itself.
  return TOOL_OWNED_PATHS.filter((path) => directoryOrMissing(dirname(path)) && directoryOrMissing(path.slice(0, -1)));
}

/** Read-only checks for explicit removal, also used before a lead stops a lane. */
export async function checkWorktreeRemoval(worktree: Worktree, projectRoot: string, force = false, signal?: AbortSignal, reads = newReads()) {
  const { checkout, branch } = worktree;
  if (worktree.origin !== "lanehouse" || !checkout || !branch) throw new WorktreeError("UNSUPPORTED_OPERATION");
  const listed = await listWorktrees(reads, projectRoot);
  if (!listed) throw new WorktreeError("WORKTREE_FAILED", "Lanehouse could not read the repository's worktree list.");
  const entry = listed.find(({ path }) => path === checkout);
  if (entry && entry.branch !== `refs/heads/${branch}`) {
    throw new WorktreeError("WORKTREE_FAILED", "Git lists this folder on another branch, so Lanehouse left it alone.");
  }
  const present = folderPresence(checkout);
  if (present === "unknown") throw new WorktreeError("WORKTREE_FAILED", "Lanehouse could not check the folder, so it left it alone.");
  if (present === "gone") {
    // Nothing is left to lose; this only clears git's record of this one path. Plain remove, never --force:
    // if a folder appears at the path before git runs, git refuses instead of deleting it.
    return entry ? { checkout, force: false, timeout: GIT_MS } : undefined;
  }
  if (!entry) throw new WorktreeError("WORKTREE_FAILED", "Git does not list this folder as a worktree, so Lanehouse left it alone.");
  if (!force) {
    // Name every untracked file and submodule change, whatever status.showUntrackedFiles or
    // diff.ignoreSubmodules say, so a user config never makes a dirty folder look clean.
    // Submodules are compared by commit only (`dirty`), so git never runs inside one; any submodule or
    // nested repository counts as a change below, and the user decides.
    const status = await checkoutGit(reads, projectRoot, checkout,
      ["status", "--porcelain", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=dirty"], GIT_MS, signal);
    if (status.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(status.stderr) || "git status failed");
    const entries = statusEntries(status.stdout).filter(({ code }) => code !== "!!");
    const repositories = await repositoriesInside(reads, projectRoot, checkout, status.stdout, GIT_MS, signal);
    const paths = [...new Set([...entries.filter((entry) => !byTool(entry))
      .map(({ path }) => path), ...repositories])];
    if (paths.length) throw new WorktreeError("WORKTREE_DIRTY", dirtyDetail(paths));
    // Only untracked files under the tool-owned folders are left. They are deleted with the folder, including anything an
    // agent itself wrote there: those folders are treated as session scratch, not work.
    if (entries.length) return { checkout, force: true, timeout: ADD_MS };
  }
  return { checkout, force, timeout: ADD_MS };
}

// `committed`: checked by reading the branch after. `refused`: checked, no commit. `unsure`: Lanehouse cannot tell.
// `files` is how many files the commit changes, `added` how many it adds, `names` the first added ones, escaped.
export type LaneCommit = { state: "committed"; commit: string; branch: string; files: number; added: number; deleted: number; names: string[] }
  | { state: "clean" } | { state: "refused" | "unsure"; reason: string };

/**
 * Commits a Codex lane's work to its branch, which the lane cannot do itself (its sandbox
 * denies `.git`). Only in a worktree Lanehouse made, on the lane's own branch, and only through checkoutGit, so it
 * gets the pinned git dir and common dir, no hook, no fsmonitor and the link refusal. A submodule or nested
 * repository makes no commit (Lanehouse never runs git inside one). The commit is never signed: the server has no terminal
 * for a signing prompt. It uses the user's git identity, as a Claude lane's own commit does.
 */
// `owned`: false when the lane did not start in this worktree; only a clean tree is then not a refusal.
// `beforeUpdate`: the caller's own check, run just before the branch moves; a reason it returns refuses.
export type CommitChecks = { owned?: boolean; beforeUpdate?: () => string | undefined };
export const NOT_OWNED = "the lane did not start in a worktree Lanehouse made for it (--here or --worktree); any work there is not the lane's to commit.";

export async function commitLane(worktree: Worktree, projectRoot: string, message: string, checks: CommitChecks = {}): Promise<LaneCommit> {
  let result: LaneCommit;
  const step = { committing: false, updated: false };
  try {
    result = await commitLaneOrRefuse(worktree, projectRoot, message, step, checks);
  } catch (error) {
    const reason = error instanceof WorktreeError ? error.detail ?? error.code : "git did not run";
    // A refusal once `git commit` ran, or an error past it, leaves the commit unknown; before it, none was made.
    const maybe = step.updated || (step.committing && (!(error instanceof WorktreeError) || error.ran));
    result = { state: maybe ? "unsure" : "refused", reason };
  }
  // The reason can quote a file name from git's output; it goes into the lead's report with no format,
  // bidi or line-separator character left raw.
  return "reason" in result ? { state: result.state, reason: visibleName(result.reason) } : result;
}

// The commit's git calls run no automatic gc or maintenance, so no command from the config runs through them.
const NO_MAINTENANCE = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];
// A merge, cherry-pick, revert, rebase or bisect in progress, by the files git keeps in the lane's git dir.
const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"];
// Files git writes in the lane's git dir during add and the branch update.
const WRITTEN = ["index", "HEAD", "COMMIT_EDITMSG", "ORIG_HEAD", join("logs", "HEAD")];
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

async function commitLaneOrRefuse(worktree: Worktree, projectRoot: string, message: string, step: { committing: boolean; updated: boolean }, checks: CommitChecks): Promise<LaneCommit> {
  let reads = newReads();
  const refuse = (reason: string) => ({ state: "refused", reason: shortDetail(reason) }) as const;
  const { checkout, branch } = worktree;
  if (worktree.origin !== "lanehouse" || !checkout || !branch) return refuse("the lane is not in a worktree Lanehouse made; Lanehouse commits nothing there.");
  if (folderPresence(checkout) !== "present") return refuse("the lane's worktree folder is missing.");
  const repo = worktreeRepo(projectRoot, checkout);
  const ref = `refs/heads/${branch}`;
  const run = (args: string[], timeout = GIT_MS) => checkoutGit(reads, projectRoot, checkout, [...NO_MAINTENANCE, ...args], timeout);
  // Checked before git add and again before the branch moves: HEAD on the lane's branch, nothing in progress, no link.
  const unsafe = async () => {
    const head = await run(["symbolic-ref", "--quiet", "HEAD"]);
    if (head.code !== 0 || head.stdout.trim() !== ref) return `HEAD is not on the lane's branch ${branch}.`;
    const busy = IN_PROGRESS.find((name) => existsSync(join(repo.gitDir, name)));
    if (busy) return `a merge, cherry-pick, revert, rebase or bisect is in progress in the worktree (${busy}).`;
    const written = WRITTEN.find((name) => {
      const info = lstatSync(join(repo.gitDir, name), { throwIfNoEntry: false });
      return info && (info.isSymbolicLink() || info.nlink > 1);
    });
    if (written) return `${written} in the lane's git folder is a link or has another hard link.`;
    const objects = objectsLink(repo.common);
    if (objects) return `the repository's objects folder holds a link (${relative(repo.common, objects)}).`;
  };
  const first = await unsafe();
  if (first) return refuse(first);
  const status = await run(["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (status.code !== 0) return refuse(`git status failed: ${shortDetail(status.stderr)}`);
  const entries = statusEntries(status.stdout).filter((entry) => !byTool(entry));
  const unmerged = entries.filter(({ code }) => UNMERGED.has(code)).map(({ path }) => path);
  if (unmerged.length) return refuse(`the worktree has unmerged paths (${unmerged.slice(0, 3).map(visibleName).join(", ")}).`);
  // Nothing to commit is no refusal, whatever else the folder holds or whoever owns it.
  if (!entries.length) return { state: "clean" };
  if (checks.owned === false) return refuse(NOT_OWNED);
  // A nested repository in a folder git already tracks is not listed as a folder of its own, only its files.
  const above = entries.flatMap(({ path }) => {
    const parts = path.replace(/\/$/u, "").split("/");
    return parts.slice(1).map((_, i) => `${parts.slice(0, i + 1).join("/")}/`).filter((folder) => holdsGit(join(checkout, folder)));
  });
  const repositories = [...new Set([...await repositoriesInside(reads, projectRoot, checkout, status.stdout), ...above])];
  if (repositories.length) {
    const named = repositories.slice(0, 3).map(visibleName).join(", ") + (repositories.length > 3 ? ` and ${repositories.length - 3} more` : "");
    return refuse(`the worktree holds a submodule or nested repository (${named}); commit it yourself.`);
  }
  const old = await run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (old.code !== 0) return refuse(`Lanehouse could not read the branch ${branch}.`);
  const parent = old.stdout.trim();
  const scratchExclusions = scratchDirectories(checkout).map((path) => `:(exclude,top,literal)${path}`);
  const added = await run(["add", "-A", "--", ".", ...scratchExclusions], ADD_MS);
  if (added.code !== 0) return refuse(`git add failed: ${shortDetail(added.stderr) || "no reason given"}`);
  // Read again: one read would otherwise serve up to 5 minutes, and a hook added to the config meanwhile would run.
  reads = newReads();
  const second = await unsafe();
  if (second) return refuse(`${second} It changed while Lanehouse added the files.`);
  // Stage tracked edits and deletions in the same folders, even if a hook creates more scratch while git runs.
  const tracked = scratchDirectories(checkout).filter((prefix) => entries.some(({ path }) => path.startsWith(prefix)));
  if (tracked.length) {
    const updated = await run(["add", "-u", "--", ...tracked], ADD_MS);
    if (updated.code !== 0) return refuse(`git add failed: ${shortDetail(updated.stderr) || "no reason given"}`);
    reads = newReads();
  }
  const tree = await run(["write-tree"]);
  if (tree.code !== 0) return refuse(`git write-tree failed: ${shortDetail(tree.stderr) || "no reason given"}`);
  // A change gone before git add leaves the parent's tree; no empty commit.
  const parentTree = await run(["rev-parse", "--verify", "--quiet", `${parent}^{tree}`]);
  if (parentTree.code === 0 && parentTree.stdout.trim() === tree.stdout.trim()) return { state: "clean" };
  // commit-tree and update-ref with the expected old value write only the lane's own branch, so a HEAD switched
  // meanwhile cannot take the commit. The message has no NUL or control character, so the argument always passes.
  const made = await run(["commit-tree", "--no-gpg-sign", "-p", parent, "-m", visibleName(message), tree.stdout.trim()]);
  if (made.code !== 0) return refuse(`git commit-tree failed: ${shortDetail(made.stderr) || "no reason given"}`);
  const commit = made.stdout.trim();
  // Checked again just before the branch moves, with the caller's own check.
  const third = await unsafe() ?? checks.beforeUpdate?.();
  if (third) return refuse(third);
  step.committing = true;
  // --no-deref, so a branch file turned into a link to another branch moves nothing else.
  const moved = await run(["update-ref", "--no-deref", "-m", "lanehouse: commit the lane's work", ref, commit, parent]);
  step.updated = true;
  // Whatever git said, the branch tells what happened.
  const now = await run(["rev-parse", "--verify", "--quiet", ref]);
  const at = now.code === 0 ? now.stdout.trim() : undefined;
  if (at === parent) return refuse(`git update-ref failed: ${shortDetail(moved.stderr) || "no reason given"}`);
  if (at !== commit) return { state: "unsure", reason: `the branch ${branch} is at ${at ? at.slice(0, 12) : "an unreadable commit"} after the update.` };
  // Checked: the commit is on the branch. What follows only describes it, so a failure here is not "unsure".
  const changes = await run(["diff-tree", "-r", "-z", "--no-renames", "--name-status", parent, commit]).catch(() => undefined);
  const fields = changes?.code === 0 ? changes.stdout.split("\0").filter(Boolean) : [];
  const pairs = fields.flatMap((field, i) => (i % 2 === 0 ? [{ code: field, path: fields[i + 1] ?? "" }] : []));
  const newFiles = pairs.filter(({ code }) => code === "A").map(({ path }) => path);
  const deleted = pairs.filter(({ code }) => code === "D").length;
  const short = await run(["rev-parse", "--short", commit]).catch(() => undefined);
  return { state: "committed", commit: short?.code === 0 ? short.stdout.trim() : commit.slice(0, 12), branch,
    files: pairs.length, added: newFiles.length, deleted, names: newFiles.slice(0, 3).map(visibleName) };
}

// Git writes new objects through a linked objects folder or a linked fan-out folder in it.
function objectsLink(common: string) {
  const objects = join(common, "objects");
  if (lstatSync(objects, { throwIfNoEntry: false })?.isSymbolicLink()) return objects;
  let names: string[] = [];
  try {
    names = readdirSync(objects);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(objects, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
    if (name === "info" || name === "pack") {
      for (const inner of readdirSync(path, { withFileTypes: true })) if (inner.isSymbolicLink()) return join(path, inner.name);
    }
  }
}

/**
 * What a lane left behind, read with Lanehouse's own git: its head commit, its committed diff against the base
 * Lanehouse made the worktree from, and clean or dirty. Never throws: a lane it cannot read gives one `git:` line.
 */
export async function laneEvidence(worktree: Worktree | undefined, projectRoot: string): Promise<string[]> {
  const { checkout, baseCommit, baseRef, branch } = worktree ?? {};
  if (worktree?.origin !== "lanehouse" || !checkout || !baseCommit) return ["git: not shown; the lane is not in a worktree Lanehouse made."];
  const presence = folderPresence(checkout);
  if (presence === "gone") return [`git: the worktree folder is gone (${checkout}).`];
  if (presence !== "present") return [`git: Lanehouse could not open the worktree folder (${checkout}).`];
  const reads = newReads({});
  const run = (args: string[], input?: string) => checkoutGit(reads, projectRoot, checkout, [...NO_MAINTENANCE, ...args], GIT_MS, undefined, input);
  try {
    const head = await run(["log", "-1", "--no-show-signature", "--format=%h%x00%s", "HEAD"]);
    // --untracked-files itself, so status.showUntrackedFiles cannot hide a file; =all counts files, not folders.
    const status = await run(["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty"]);
    const failed = [head, status].find((result) => result.code !== 0);
    if (failed) return [`git: Lanehouse could not read the worktree: ${visibleName(shortDetail(failed.stderr) || "git failed")}`];
    const [sha, subject = ""] = head.stdout.trim().split("\0");
    // Where HEAD is, when it is not on the lane's branch.
    const elsewhere = await headElsewhere(run, branch);
    const where = !elsewhere ? "" : elsewhere.branch ? ` (HEAD is on ${elsewhere.branch}, not ${branch})` : ` (HEAD is detached, not on ${branch})`;
    const from = await comparePoint(run, baseRef, baseCommit);
    const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--shortstat", from, "HEAD", "--"]);
    const since = `since ${baseRef ? `${visibleName(baseRef)} ` : ""}(${from.slice(0, sha!.length)})`;
    // A base that is gone hides the diff line only.
    // Git's own reason, since a failed diff is not always a missing base (a timeout, for example).
    const diffLine = diff.code === 0 ? `diff: ${diff.stdout.trim() || "none"} ${since}`
      : `diff: Lanehouse could not compare with the base commit ${from.slice(0, 12)}: ${visibleName(shortDetail(diff.stderr) || "no reason given")}`;
    const entries = statusEntries(status.stdout);
    const { listed, unchecked } = await settleFilters(run, reads, checkout, entries.filter((entry) => !byTool(entry)));
    const paths = listed.map(({ path }) => path);
    const tree = [...(paths.length ? [`dirty, ${dirtyDetail(paths)}`] : unchecked.size ? [] : ["clean"]),
      ...(unchecked.size ? [`${unchecked.size} ${unchecked.size === 1 ? "file" : "files"} not checked (filter)`] : [])].join("; ");
    const busy = IN_PROGRESS.find((name) => existsSync(join(worktreeRepo(projectRoot, checkout).gitDir, name)));
    const kind = busy && { MERGE_HEAD: "a merge", CHERRY_PICK_HEAD: "a cherry-pick", REVERT_HEAD: "a revert", BISECT_LOG: "a bisect" }[busy];
    return [`head: ${sha} ${visibleName([...subject].slice(0, 72).join(""))}${where}`, diffLine,
      `tree: ${tree}${busy ? `; ${kind ?? "a rebase"} is in progress` : ""}`,
      ...(entries.some(byTool) ? [`scratch: untracked files under ${TOOL_OWNED_PATHS.join(" or ")} left out.`] : [])];
  } catch (error) {
    const reason = error instanceof WorktreeError ? error.detail ?? error.code : "git did not run";
    return [`git: Lanehouse could not read the worktree: ${visibleName(reason)}`];
  }
}

// Where the lane's base branch and HEAD meet now, so main merged in or rebased onto is not counted; the commit the
// worktree was made from when that branch is gone.
async function comparePoint(run: (args: string[]) => Promise<Git>, baseRef: string | undefined, baseCommit: string) {
  const baseTip = baseRef && baseRef !== "HEAD" ? await run(["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}^{commit}`]) : undefined;
  const meet = baseTip?.code === 0 ? await run(["merge-base", baseTip.stdout.trim(), "HEAD"]) : undefined;
  return meet?.code === 0 ? meet.stdout.trim() : baseCommit;
}

// The branch HEAD is on when that is not the lane's own, or none when it is detached.
async function headElsewhere(run: (args: string[]) => Promise<Git>, branch: string | undefined): Promise<{ branch?: string } | undefined> {
  if (!branch) return;
  const symbolic = await run(["symbolic-ref", "--quiet", "HEAD"]);
  if (symbolic.code !== 0) return {};
  const on = symbolic.stdout.trim();
  if (on !== `refs/heads/${branch}`) return { branch: shownText(on.replace(/^refs\/heads\//u, "")) };
}

type Listed = ReturnType<typeof statusEntries>;

/**
 * A read runs no filter, so git compares the bytes in the folder with the stored ones, and calls every
 * file that a filter changes modified, once it looks inside. It also looks inside files nobody touched: those written in
 * the same moment as the index. Here each such file is settled without its filter. When its times, size and number are to
 * the nanosecond what git noted when it wrote the file, it is untouched, and leaves the list. Otherwise it is `unchecked`:
 * it may be changed or not. What git says of its index, against HEAD, needs no filter and stays.
 */
async function settleFilters(run: (args: string[], input?: string) => Promise<Git>, reads: ConfigReads, top: string, entries: Listed) {
  const unchecked = new Set<string>();
  const settled = new Set<string>();
  const filters = new Set((await Promise.all(reads.values())).flatMap((read) => read.filters));
  const modified = entries.filter(({ code }) => code[1] === "M").map(({ path }) => path);
  if (!filters.size || !modified.length) return { listed: entries, unchecked, settled };
  // Neither command runs anything the repository names. `-C`: names count from the repository's top.
  const attributes = await run(["-C", top, "check-attr", "-z", "--stdin", "filter"], modified.map((path) => `${path}\0`).join(""));
  if (attributes.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(attributes.stderr) || "git check-attr failed");
  const fields = attributes.stdout.split("\0");
  // A filter works on files only, not on a submodule whose name it fits.
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (filters.has(fields[i + 2]!) && lstatSync(join(top, fields[i]!), { throwIfNoEntry: false })?.isFile()) settled.add(fields[i]!);
  }
  if (!settled.size) return { listed: entries, unchecked, settled };
  const noted = await run(["-C", top, "ls-files", "--debug", "-z"]);
  const untouched = noted.code === 0 ? untouchedFiles(noted.stdout, top, settled) : new Set<string>();
  const listed = entries.flatMap((entry) => {
    if (entry.code[1] !== "M" || !settled.has(entry.path)) return [entry];
    if (!untouched.has(entry.path)) unchecked.add(entry.path);
    return entry.code[0] === " " ? [] : [{ ...entry, code: `${entry.code[0]} ` }];
  });
  return { listed, unchecked, settled };
}

// `git ls-files --debug -z`: a path, a NUL, then the lines of what the index notes, with the next path right after them. Git
// does not promise this form: a file whose lines are not found in it only stays unchecked.
const NOTED = /^ {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n {2}dev: \d+\tino: (\d+)\n {2}uid: \d+\tgid: \d+\n {2}size: (\d+)\tflags: [0-9a-f]+\n/u;
function untouchedFiles(output: string, top: string, paths: ReadonlySet<string>) {
  const untouched = new Set<string>();
  // The first field is only a name, whatever it looks like.
  const [first = "", ...rest] = output.split("\0");
  let path = first;
  for (const field of rest) {
    const note = NOTED.exec(field);
    if (note && paths.has(path)) {
      const [ctime, ctimeNs, mtime, mtimeNs, ino, size] = note.slice(1).map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint];
      const file = lstatSync(join(top, path), { bigint: true, throwIfNoEntry: false });
      // The index keeps the low 32 bits of a file's number and size.
      if (file?.isFile() && file.ctimeNs === ctime * 1_000_000_000n + ctimeNs && file.mtimeNs === mtime * 1_000_000_000n + mtimeNs &&
          BigInt.asUintN(32, file.ino) === ino && BigInt.asUintN(32, file.size) === size) untouched.add(path);
    }
    path = note ? field.slice(note[0].length) : field;
  }
  return untouched;
}

// Room for the rest of the frame under CONTROL_FRAME_BYTES, whatever the names hold.
const CHANGES_LIST_BYTES = 48 * 1024;
const NEW_FILE_BYTES = 1024 * 1024;
// Lines are counted on the server's one thread, at every read.
const NEW_FILES_BYTES = 20 * 1024 * 1024;
type Change = Omit<ChangedFile, "path">;
const REVIEW_BYTES = 200_000;
type ChangesOptions = { signal?: AbortSignal; limit?: number; shared?: boolean };
type Review = { view: ReviewViewMode; file?: ReviewSelection };

export async function readReview(worktree: Worktree, projectRoot: string, view: ReviewViewMode, file?: ReviewSelection, signal?: AbortSignal): Promise<ReviewResult> {
  const result = await readChanges(worktree, projectRoot, { signal, review: { view, file } });
  return result.state === "unavailable" ? { state: "unavailable" } : result;
}

/**
 * What a chat's folder changed, for the page. In a worktree Lanehouse made: everything since its branch
 * and its base last met, committed or not. In any other folder there is no such point, so only what is not committed, and
 * only under that folder. Never throws. `signal`: the page is gone. `limit`: for the whole read.
 */
export function readChanges(worktree: Worktree, projectRoot: string, options: ChangesOptions & { review: Review }): Promise<ReviewResult>;
export function readChanges(worktree: Worktree, projectRoot: string, options?: ChangesOptions): Promise<WorktreeChanges>;
export async function readChanges(worktree: Worktree, projectRoot: string,
  { signal, limit = GIT_MS, shared, review }: ChangesOptions & { review?: Review } = {}): Promise<WorktreeChanges | ReviewResult> {
  const own = worktree.origin === "lanehouse" && worktree.checkout && worktree.baseCommit ? { checkout: worktree.checkout, baseCommit: worktree.baseCommit } : undefined;
  const folder = own?.checkout ?? worktree.root;
  const presence = folderPresence(folder);
  if (presence === "gone") return { state: "gone" };
  if (presence !== "present") return { state: "unavailable", detail: "Lanehouse could not open the folder." };
  const deadline = AbortSignal.timeout(limit);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const reads = newReads({ stop });
  let named: string[] = [];
  const run = async (args: string[], input?: string, outputLimit?: number) => {
    stop.throwIfAborted();
    const result = await (own ? checkoutGit(reads, projectRoot, folder, [...NO_MAINTENANCE, ...args], GIT_MS, undefined, input, outputLimit)
      : git(reads, folder, [...named, ...NO_MAINTENANCE, ...args], GIT_MS, undefined, repoOf(folder), undefined, input, outputLimit));
    stop.throwIfAborted();
    return result;
  };
  const must = async (args: string[]) => {
    const result = await run(args);
    if (result.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(result.stderr) || "git failed");
    return result.stdout;
  };
  try {
    // Git names files from the repository's top, which is above a project in a subfolder.
    const found = own ? { code: 0, stdout: folder, stderr: "" } : await run(["rev-parse", "--show-toplevel"]);
    if (/not a git repository/iu.test(found.stderr)) return { state: "unavailable", detail: "This folder is not in a git repository." };
    if (found.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(found.stderr) || "git failed");
    const top = found.stdout.replace(/\n$/u, "");
    if (!own) {
      if ((await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).code !== 0) return { state: "unavailable", detail: "This repository has no commit yet." };
      // The very folder readConfig looked in: found through a link, git could take in a conditional include, and a filter
      // with it, that readConfig did not see.
      const repo = repoOf(folder);
      if (!repo) throw new WorktreeError("WORKTREE_FAILED", "Lanehouse could not find the git folder.");
      named = ["--git-dir", repo.gitDir, "--work-tree", top];
    }
    const from = own && review?.view !== "uncommitted" ? await comparePoint(run, worktree.baseRef, own.baseCommit)
      : review ? (await must(["rev-parse", "--verify", "HEAD^{commit}"])).trim() : "HEAD";
    const elsewhere = own && await headElsewhere(run, worktree.branch);
    const here = own ? [] : ["."];
    const counts = ["--raw", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=dirty"];
    const status = await must(["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=dirty", "--find-renames", "--", ...here]);
    const entries = diffEntries(await must(["diff", ...counts, from, "--", ...here]));
    const { listed, unchecked, settled } = await settleFilters(run, reads, top, statusEntries(status).filter((entry) => !byTool(entry)));
    // That diff looked into the folder's files. Where that says nothing, for a file with a filter or a picture that was only
    // touched, the index tells.
    const doubted = [...settled, ...unsurePaths(entries, listed)];
    if (doubted.length) takeFromIndex(entries, diffEntries(await must(["diff", "--cached", ...counts, from, "--", ...here])), doubted);
    const { changes, added } = mergeChanges(entries, listed, unchecked);
    const place = ({ uncommitted, unchecked: doubt, change }: Change) => uncommitted ? 0 : doubt || change === "unchecked" ? 1 : 2;
    const sorted = [...changes].sort(([a, one], [b, other]) => place(one) - place(other) || (a < b ? -1 : 1));
    const first = sorted.slice(0, CHANGED_FILES_LIMIT);
    let uncounted = added.size;
    const room = { bytes: NEW_FILES_BYTES };
    for (const [path, change] of first) {
      if (!added.has(path)) continue;
      stop.throwIfAborted();
      const lines = await newFileLines(top, path, room);
      if (lines === undefined) continue;
      uncounted--;
      if (lines === "binary") change.binary = true;
      else Object.assign(change, { added: lines, deleted: 0 });
    }
    const sum = (key: "added" | "deleted") => sorted.reduce((total, [, change]) => total + (change[key] ?? 0), 0);
    const unknown = sorted.filter(([, { change }]) => change === "unchecked").length;
    const list = fitList(first);
    if (review) return await readReviewFile({ review, top, from, sorted, list, entries, listed, added, doubted, run });
    const pathKeys = new Set(list.map(({ path }) => path)).size < list.length
      ? first.slice(0, list.length).map(([path]) => reviewPathKey(path)) : undefined;
    return { state: "read", ...(own && { base: { ...(worktree.baseRef && worktree.baseRef !== "HEAD" && { ref: visibleName(worktree.baseRef) }), commit: from.slice(0, 7) } }),
      ...(shared && { shared: true as const }), ...(elsewhere && { elsewhere }), ...(unknown && { unchecked: unknown }), files: sorted.length - unknown, uncommitted: sorted.filter(([, { uncommitted }]) => uncommitted).length,
      ...(uncounted && { uncounted }), ...(pathKeys && { pathKeys }), added: sum("added"), deleted: sum("deleted"), list };
  } catch (error) {
    if (deadline.aborted) return { state: "unavailable", detail: "Git took too long." };
    const reason = error instanceof WorktreeError ? error.detail ?? error.code : "Git did not run.";
    return { state: "unavailable", detail: shownText(reason) };
  }
}

type ReviewRead = {
  review: Review; top: string; from: string;
  sorted: [string, Change][]; list: ChangedFile[]; entries: ReturnType<typeof diffEntries>;
  listed: Listed; added: Set<string>; doubted: string[];
  run: (args: string[], input?: string, outputLimit?: number) => Promise<Git>;
};
const reviewPathKey = (path: string) => digest(path).slice(0, 24);

async function readReviewFile({ review, top, from, sorted, list, entries, listed, added, doubted, run }: ReviewRead): Promise<ReviewResult> {
  const paths = sorted.slice(0, list.length).map(([path]) => path);
  const oldNames = new Map(listed.map(({ path, from }) => [path, from]));
  const rows = list.map((row, index) => {
    const path = paths[index]!;
    return { ...row, pathKey: reviewPathKey(path),
      ...([path, entries.get(path)?.from, oldNames.get(path)].some((name) => name && reviewSecretName(name)) && { protected: true as const }) };
  });
  const inventory = digest(JSON.stringify([review.view, from, rows, paths.map((path) => [path, entries.get(path)?.from, oldNames.get(path)])]));
  const file = review.file;
  if (!file) return { state: "list", inventory, list: rows, ...(sorted.length > rows.length && { more: true }) };
  const row = rows[file.index];
  if (!row || inventory !== file.inventory) return { state: "stale" };
  if (row.protected) return { state: "protected" };
  const path = paths[file.index]!;
  const entry = entries.get(path);
  const previous = row.change === "renamed" ? entry?.from ?? oldNames.get(path) : undefined;
  const metadata = previous ? { previousPath: changedPathName(previous) } : {};
  const names = [...new Set([path, entry?.from].filter((name): name is string => name !== undefined))];
  const untracked = added.has(path);
  const safety = () => names.map((name) => reviewFileState(top, name, untracked));
  const before = safety();
  if (entry?.special || row.unchecked || row.change === "unchecked" || before.includes("unavailable")) return { state: "unavailable" };
  if (row.binary) return { state: "binary", ...metadata };
  if (before.includes("too_large")) return { state: "too_large" };
  if (untracked) return reviewUntracked(top, path, file.offset);
  const patch = await run(["-c", "diff.suppressBlankEmpty=false", "diff", "--patch", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative",
    "--ignore-submodules=dirty", ...(doubted.includes(path) ? ["--cached"] : []), from, "--",
    ...names.map((name) => ":(top,literal)" + name)], undefined, REVIEW_BYTES);
  if (safety().includes("unavailable") || (patch.code !== 0 && !patch.tooLarge)) return { state: "unavailable" };
  if (patch.tooLarge) return { state: "too_large" };
  const page = reviewPatch(patch.stdout, file.offset);
  return page.state === "patch" || page.state === "binary" ? { ...page, ...metadata } : page;
}

// Missing paths are valid for deletions; existing components must be ordinary directories and a regular file.
function reviewFileState(top: string, path: string, sizeLimit = false) {
  let name = top;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    if (!part || part === "." || part === ".." || part.includes("\uFFFD")) return "unavailable";
    name = join(name, part);
    const stat = lstatSync(name, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return "unavailable";
    if (sizeLimit && stat.isFile() && stat.size > REVIEW_BYTES) return "too_large";
  }
  return "regular";
}

async function reviewUntracked(top: string, path: string, offset: number): Promise<ReviewResult> {
  const bytes = await readNewFile(top, path, { bytes: REVIEW_BYTES }, REVIEW_BYTES);
  if (!bytes || reviewFileState(top, path) !== "regular") return { state: "unavailable" };
  if (bytes.subarray(0, 8000).includes(0)) return { state: "binary" };
  const lines = patchLines(bytes.toString());
  if (!lines.length) return reviewPatch("", offset);
  if (lines.length > REVIEW_LINES_LIMIT) return { state: "too_large" };
  const marker = bytes.at(-1) === 10 ? [] : ["\\ No newline at end of file"];
  return reviewPatch(["@@ -0,0 +1," + lines.length + " @@", ...lines.map((line) => "+" + line), ...marker].join("\n"), offset);
}

function patchLines(text: string) {
  return text ? text.replace(/\n$/u, "").split("\n") : [];
}

function reviewPatch(patch: string, offset: number): ReviewResult {
  const raw = patchLines(patch);
  if (raw.length > REVIEW_LINES_LIMIT + (raw.at(-1) === "\\ No newline at end of file" ? 2 : 1)) return { state: "too_large" };
  if (patch.includes("\0") || raw.some((line) => line.startsWith("Binary files "))) return { state: "binary" };
  if (offset > raw.length) return { state: "stale" };
  const lines: string[] = [];
  let used = 0;
  for (const line of raw.slice(offset)) {
    const chars = [...line];
    const visible = chars.slice(0, 1_200).join("").replace(/(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, visibleName)
      + (chars.length > 1_200 ? "…" : "");
    const bytes = Buffer.byteLength(JSON.stringify(visible)) + 1;
    if (lines.length >= REVIEW_LINES_LIMIT || used + bytes > CHANGES_LIST_BYTES) break;
    used += bytes;
    lines.push(visible);
  }
  const next = offset + lines.length;
  return { state: "patch", hash: digest(patch), lines, ...(next < raw.length && { next }) };
}

// Puts what the index says of these files in place of what the folder says. Each of the two may see a move the other does
// not, so a file's old name is told once: by the move, or as a deleted file.
function takeFromIndex(entries: ReturnType<typeof diffEntries>, index: ReturnType<typeof diffEntries>, paths: readonly string[]) {
  const olds = new Set<string>();
  for (const path of paths) {
    const old = entries.get(path)?.from;
    if (old !== undefined) olds.add(old);
    const entry = index.get(path);
    if (entry) entries.set(path, entry);
    else entries.delete(path);
  }
  const moved = new Set([...entries.values()].map(({ from }) => from));
  for (const path of paths) {
    const old = entries.get(path)?.from;
    if (old !== undefined && entries.get(old)?.change === "deleted") entries.delete(old);
  }
  for (const old of olds) if (!moved.has(old) && !entries.has(old)) entries.set(old, index.get(old) ?? { change: "deleted", counted: true });
}

// `added`: the new files git does not count, since they are not in its index.
function mergeChanges(diff: ReturnType<typeof diffEntries>, status: Listed, unchecked: ReadonlySet<string>) {
  const changes = new Map<string, Change>();
  const added = new Set<string>();
  const uncommitted = new Set(status.map(({ path }) => path));
  for (const [path, { counted, unread: _unread, from: _from, special: _special, ...change }] of diff) {
    // Only its times differ: git lists it, and counts nothing.
    if (counted || uncommitted.has(path)) changes.set(path, change);
  }
  for (const { code, path, from } of status) {
    // Against the base git may see a new and a deleted file where against HEAD it sees a move: neither is committed.
    const old = from !== undefined && changes.get(from);
    if (old) changes.set(from, { ...old, uncommitted: true });
    if (code === "??") {
      // Taken out of the index, and still in the folder: not new.
      const known = diff.has(path);
      if (!known) added.add(path);
      changes.set(path, { change: known ? "changed" : "new", uncommitted: true });
      continue;
    }
    // Not in the diff: the folder has it as the base does, over a commit that changed it, or, deleted again, not at all.
    const change = changes.get(path) ?? { change: code.includes("D") ? "deleted" : "changed", added: 0, deleted: 0 };
    changes.set(path, { ...change, ...(UNMERGED.has(code) && { change: "conflict" }), uncommitted: true });
  }
  for (const path of unchecked) {
    const known = changes.get(path);
    changes.set(path, known ? { ...known, unchecked: true } : { change: "unchecked" });
  }
  return { changes, added };
}

// Git counts no lines for a binary file, so of one status does not list it cannot say that only its times differ.
// Exported for a test of its speed.
export function unsurePaths(entries: ReadonlyMap<string, Change & { unread?: boolean }>, listed: Listed) {
  const known = new Set(listed.map(({ path }) => path));
  return [...entries].filter(([path, { binary, unread }]) => binary && unread && !known.has(path)).map(([path]) => path);
}

const KINDS: Record<string, ChangedFile["change"]> = { A: "new", C: "new", D: "deleted", R: "renamed", U: "conflict" };

// `git diff --raw --numstat -z`: first a ":<modes> <ids> <letter>" field and its path for every file, or two paths for a
// rename; an id of zeros is a file git did not read, since its times differ from the index. Then "<added>\t<deleted>\t<path>", where a rename has an empty path and two more fields. A binary file has "-".
function diffEntries(output: string) {
  const fields = output.split("\0");
  const entries = new Map<string, Change & { counted?: true; unread?: boolean; from?: string; special?: true }>();
  let i = 0;
  while (fields[i]?.startsWith(":")) {
    const [oldMode, newMode, , id, kind] = fields[i]!.slice(1).split(" ");
    const letter = kind![0]!;
    const path = fields[i + ("RC".includes(letter) ? 2 : 1)]!;
    const from = letter === "R" ? fields[i + 1] : undefined;
    // An unmerged file comes twice.
    const special = [oldMode, newMode].some((mode) => mode === "120000" || mode === "160000");
    if (entries.get(path)?.change !== "conflict") entries.set(path, { change: KINDS[letter] ?? "changed", unread: /^0+$/u.test(id!),
      ...(from && { from }), ...(special && { special: true }) });
    i += "RC".includes(letter) ? 3 : 2;
  }
  while (fields[i]) {
    const [added, deleted, ...rest] = fields[i]!.split("\t");
    const renamed = rest.join("\t") === "";
    const path = renamed ? fields[i + 2]! : rest.join("\t");
    const entry = entries.get(path);
    if (entry) entries.set(path, { ...entry, counted: true, ...(added === "-" ? { binary: true as const } : { added: Number(added), deleted: Number(deleted) }) });
    i += renamed ? 3 : 1;
  }
  return entries;
}

// Names cut to their end, where the file's own name is, then made visible, so an escape is never split.
function changedPathName(path: string) {
  const characters = [...path];
  return visibleName(characters.length > CHANGED_PATH_UNITS ? "…" + characters.slice(1 - CHANGED_PATH_UNITS).join("") : path);
}

function fitList(changes: readonly (readonly [string, Change])[]) {
  const list: ChangedFile[] = [];
  let bytes = 0;
  for (const [path, change] of changes) {
    const row = { path: changedPathName(path), ...change };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > CHANGES_LIST_BYTES) break;
    list.push(row);
  }
  return list;
}

/**
 * The lines of a new file, which git counts only once it is in the index. A lane writes this folder while Lanehouse reads
 * it, so what was opened is checked, not the name: a regular file, at most 1 MB, reached through no link that leads out
 * of the folder. Opening never waits for a pipe. An env file (.env*, anything in such a folder, *.env) is never opened.
 * Otherwise undefined.
 */
export async function newFileLines(top: string, path: string, room = { bytes: NEW_FILES_BYTES }): Promise<number | "binary" | undefined> {
  if (reviewEnvName(path)) return;
  const text = await readNewFile(top, path, room, NEW_FILE_BYTES);
  if (!text) return;
  if (text.subarray(0, 8000).includes(0)) return "binary";
  let lines = text.length && text.at(-1) !== 10 ? 1 : 0;
  for (let at = text.indexOf(10); at >= 0; at = text.indexOf(10, at + 1)) lines++;
  return lines;
}

async function readNewFile(top: string, path: string, room: { bytes: number }, limit: number) {
  let file: FileHandle | undefined;
  try {
    const name = join(top, path);
    if (!lstatSync(name, { throwIfNoEntry: false })?.isFile()) return;
    file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await file.stat();
    if (!opened.isFile() || opened.size > Math.min(limit, room.bytes)) return;
    const folder = await realpath(dirname(name));
    const there = lstatSync(join(folder, basename(name)));
    if (!isWithinWorkspace(await realpath(top), folder) || there.ino !== opened.ino || there.dev !== opened.dev) return;
    room.bytes -= opened.size;
    const bytes = Buffer.alloc(opened.size);
    const { bytesRead } = await file.read(bytes, 0, opened.size, 0);
    return bytes.subarray(0, bytesRead);
  } catch {
    return;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** A stat only, no git. Moves Lanehouse's own rows between `ready` and `missing`; returns the rows it changed. */
export function checkWorktreeFolders(store: StateStore, ids?: readonly string[]) {
  const changed: Worktree[] = [];
  const rows = ids ? ids.map((id) => store.get("worktree", id)).filter((row) => !!row) : store.ownedWorktrees();
  for (const row of rows) {
    if (row.origin !== "lanehouse" || !row.checkout || (row.state !== "ready" && row.state !== "missing")) continue;
    const present = folderPresence(row.checkout);
    // Only a folder that is really gone is missing; a stat that fails otherwise changes nothing.
    if (present === "unknown") continue;
    const state = present === "present" ? "ready" : "missing";
    if (state !== row.state) changed.push({ ...row, state });
  }
  if (changed.length) store.write(() => { for (const value of changed) store.put({ entity: "worktree", value }); });
  return changed;
}

/** ENOENT alone means gone; EACCES, ENOTDIR or any other error is unknown, never gone. */
function folderPresence(path: string): "present" | "gone" | "unknown" {
  try {
    return lstatSync(path).isDirectory() ? "present" : "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "unknown";
  }
}

export function keptWorktreeDetail(checkout: string | undefined, cause = "") {
  if (checkout && folderPresence(checkout) !== "gone") return shortDetail(`Worktree kept at ${checkout}. ${cause}`);
}

async function readBase(reads: ConfigReads, projectRoot: string) {
  const head = await git(reads, projectRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const baseCommit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseCommit)) return;
  const symbolic = await git(reads, projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const baseRef = symbolic.code === 0 && symbolic.stdout.trim() ? symbolic.stdout.trim() : "HEAD";
  return { baseCommit, baseRef };
}

async function branchTip(reads: ConfigReads, cwd: string, branch: string) {
  const tip = await git(reads, cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return tip.code === 0 ? tip.stdout.trim() : undefined;
}

async function listWorktrees(reads: ConfigReads, cwd: string) {
  const result = await git(reads, cwd, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) return;
  const entries: { path: string; branch?: string }[] = [];
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) entries.push({ path: line.slice(9) });
    else if (line.startsWith("branch ") && entries.length) entries.at(-1)!.branch = line.slice(7);
  }
  return entries;
}

async function branchExists(reads: ConfigReads, cwd: string, branch: string) {
  return (await git(reads, cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

type Repo = { gitDir: string; common: string };

export function isInsideGitProject(folder: string) {
  return repoOf(folder) !== undefined;
}

// The git dir and common dir of the repository holding `folder`, read from its .git, or undefined outside one.
function repoOf(folder: string): (Repo & { top: string }) | undefined {
  for (let directory = resolve(folder); ; directory = dirname(directory)) {
    const dotGit = join(directory, ".git");
    try {
      const info = lstatSync(dotGit);
      if (info.isDirectory()) return { gitDir: real(dotGit), common: real(dotGit), top: directory };
      // A .git that is a link to the repository's git folder is that folder; a link to anything else
      // ends the search here, so a repository above is never used instead.
      if (info.isSymbolicLink()) return statSync(dotGit, { throwIfNoEntry: false })?.isDirectory() ? { gitDir: real(dotGit), common: real(dotGit), top: directory } : undefined;
      if (info.isFile()) {
        const pointer = /^gitdir:\s*(.+)$/mu.exec(readText(dotGit) ?? "")?.[1]?.trim();
        if (!pointer) return;
        const gitDir = real(resolve(directory, pointer));
        const commonDir = readText(join(gitDir, "commondir"))?.trim();
        return { gitDir, common: commonDir ? real(resolve(gitDir, commonDir)) : gitDir, top: directory };
      }
    } catch {
      // No .git here: look one folder up.
    }
    if (dirname(directory) === directory) return;
  }
}

// A lane's checkout runs Lanehouse's git with the git dir the main
// checkout registered for it (<common>/worktrees/<name>, whose gitdir file names <checkout>/.git), never the one the
// checkout's own .git file names: a chat can write the checkout.
// A Claude lane can also write every file under <common>/worktrees (its Bash may write the whole common dir), so
// what is read there is checked too, and anything unexpected leaves the worktree alone:
// - exactly one registered git dir may name the checkout (another lane can rewrite a sibling's gitdir file);
// - its commondir must lead back to the project's common dir (a rewritten commondir would make git read a config the
//   chat wrote, with its filters), and Lanehouse's git also gets that common dir pinned (GIT_COMMON_DIR);
// - its config.worktree, like every other one, is checked in git() below.
function worktreeRepo(projectRoot: string, checkout: string): Repo {
  const common = repoOf(projectRoot)?.common;
  const dotGit = real(join(checkout, ".git"));
  let names: string[] = [];
  try {
    names = common ? readdirSync(join(common, "worktrees")) : [];
  } catch {
    // No worktrees folder: nothing registered.
  }
  const matches = names.filter((name) => {
    const recorded = readText(join(common!, "worktrees", name, "gitdir"))?.trim();
    return recorded && real(resolve(common!, "worktrees", name, recorded)) === dotGit;
  });
  if (!common || matches.length !== 1) {
    throw new WorktreeError("WORKTREE_FAILED", "Lanehouse could not find the git folder the repository registered for this worktree, so it left it alone.");
  }
  const gitDir = join(common, "worktrees", matches[0]!);
  const commonDir = readText(join(gitDir, "commondir"))?.trim();
  if (!commonDir || real(resolve(gitDir, commonDir)) !== common) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `Lanehouse ran no git command in this worktree: its commondir leads elsewhere (${gitDir}). Remove that, then try again.`));
  }
  return { gitDir, common };
}

// A chat may write refs and reflogs (a commit needs them), and with them links. A ref or reflog git
// follows through a link writes outside every sandbox (a planted logs/HEAD link appended a commit subject to a shell
// rc file; a linked logs/refs/heads/lanehouse folder had worktree add -b make files outside). The first link found under
// refs/ or logs/, in the common dir or the worktree's own git dir; the walk never follows one.
function linkInRepo(repo: Repo): string | undefined {
  const walk = (path: string): string | undefined => {
    let info;
    try {
      info = lstatSync(path);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) return path;
    if (!info.isDirectory()) return;
    let names: string[] = [];
    try {
      names = readdirSync(path);
    } catch (error) {
      // Git deletes empty folders under refs itself; one gone since lstat is not a link.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      return path;
    }
    for (const name of names) {
      const found = walk(join(path, name));
      if (found) return found;
    }
  };
  // Git also writes through a linked worktrees folder, a linked worktrees/<id> and a linked
  // packed-refs, and a root call (worktree remove, branch -D) touches every lane's own refs and logs.
  const roots = new Set([repo.common, repo.gitDir]);
  for (const path of [join(repo.common, "worktrees"), join(repo.common, "packed-refs"), ...laneGitDirs(repo.common)]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return path;
  }
  for (const gitDir of laneGitDirs(repo.common)) roots.add(gitDir);
  for (const root of roots) {
    for (const folder of ["refs", "logs"]) {
      const found = walk(join(root, folder));
      if (found) return found;
    }
  }
}

export const linkInRepoForTests = linkInRepo;

// Every registered lane git dir (<common>/worktrees/<id>), unresolved.
function laneGitDirs(common: string) {
  try {
    return readdirSync(join(common, "worktrees")).map((name) => join(common, "worktrees", name));
  } catch {
    return [];
  }
}

// A lane checkout's git command, run with its registered git dir and the project's common dir. A checkout whose
// registered git dir is missing or changed fails (worktreeRepo).
async function checkoutGit(reads: ConfigReads, projectRoot: string, checkout: string, args: string[], timeout = GIT_MS, abort?: AbortSignal, input?: string, outputLimit?: number) {
  const repo = worktreeRepo(projectRoot, checkout);
  return git(reads, checkout, ["--git-dir", repo.gitDir, "--work-tree", checkout, ...args], timeout, abort, repo, undefined, input, outputLimit);
}

export const gitForPush = (projectRoot: string, checkout: string, source: NodeJS.ProcessEnv, signal?: AbortSignal) =>
  gitForCheckout(worktreeRepo(projectRoot, checkout), projectRoot, checkout, source, signal);

export function gitForProject(projectRoot: string, source: NodeJS.ProcessEnv, signal: AbortSignal) {
  const checkout = real(projectRoot);
  const repo = repoOf(checkout);
  return repo?.top === checkout ? gitForCheckout(repo, checkout, checkout, source, signal) : undefined;
}

export function gitForRequest(projectRoot: string, folder: string, source: NodeJS.ProcessEnv, signal: AbortSignal) {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
  const repo = repoOf(real(folder));
  if (!repo || repo.gitDir === repoOf(real(projectRoot))?.gitDir) return;
  try { return gitForCheckout(repo, projectRoot, repo.top, source, signal).local; }
  catch (error) { if (!(error instanceof WorktreeError)) throw error; }
}

function gitForCheckout(repo: Repo, projectRoot: string, checkout: string, source: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const check = () => {
    if (existsSync(join(repo.common, "commondir")) || linkInRepo(repo) || objectsLink(repo.common)) {
      throw new WorktreeError("WORKTREE_FAILED", "The registered worktree or object directory has an unsafe structure.");
    }
  };
  check();
  const env = {
    PATH: (source.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter) || "/usr/bin:/bin",
    HOME: source.HOME ?? "", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS_REQUIRE: "never",
    GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C",
    ...(source.XDG_CONFIG_HOME && { XDG_CONFIG_HOME: source.XDG_CONFIG_HOME }),
  };
  const localEnv = { ...env, GIT_COMMON_DIR: repo.common, GIT_ALLOW_PROTOCOL: "" };
  const args = [...gitSafeArgs(), ...NO_MAINTENANCE, "-c", "core.commitGraph=false"];
  return {
    hooksPath: join(repo.common, "hooks", "pre-push"),
    projectConfig: join(repo.common, "config"),
    projectRoot: real(projectRoot), checkout, home: source.HOME ?? "",
    local: (argv: string[], keepPrefix = false) => spawnGit(checkout, [...args, "--git-dir", repo.gitDir, "--work-tree", checkout, ...argv],
      localEnv, GIT_MS, signal, undefined, "SIGKILL", 256 * 1024, keepPrefix ? { detached: false, keepPrefix } : undefined),
    configs: () => checkWorktreeConfigs(repo, localEnv, undefined, { stop: signal }),
    remote: (directory: string, argv: string[], timeout: number, allowNetwork = true, input?: string) => {
      check();
      return spawnGit(directory, [...args, "--git-dir", directory, ...argv], {
        ...env, GIT_ALLOW_PROTOCOL: allowNetwork ? "ssh:https" : "",
        ...((allowNetwork || input !== undefined) && { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(repo.common, "objects")),
        ...(allowNetwork && source.SSH_AUTH_SOCK && { SSH_AUTH_SOCK: source.SSH_AUTH_SOCK }),
        ...(allowNetwork && source.GH_CONFIG_DIR !== undefined && { GH_CONFIG_DIR: source.GH_CONFIG_DIR }),
      }, timeout, signal, input, "SIGKILL", 2 * 1024 * 1024, { detached: allowNetwork || input !== undefined, keepPrefix: true });
    },
  };
}

// The submodules in a checkout's index (mode 160000) and the nested repositories git status lists
// (a folder entry holding a .git), by path.
async function repositoriesInside(reads: ConfigReads, projectRoot: string, checkout: string, status: string, timeout = GIT_MS, abort?: AbortSignal) {
  const index = await checkoutGit(reads, projectRoot, checkout, ["ls-files", "--stage", "-z"], timeout, abort);
  if (index.code !== 0) throw new WorktreeError("WORKTREE_FAILED", shortDetail(index.stderr) || "git ls-files failed");
  const submodules = index.stdout.split("\0").filter((line) => line.startsWith("160000 ")).map((line) => line.slice(line.indexOf("\t") + 1));
  const nested = statusEntries(status).map(({ path }) => path).filter((path) => {
    if (!path.endsWith("/")) return false;
    try {
      lstatSync(join(checkout, path, ".git"));
      return true;
    } catch {
      return false;
    }
  });
  return [...submodules, ...nested];
}

function holdsGit(folder: string) {
  try {
    lstatSync(join(folder, ".git"));
    return true;
  } catch {
    return false;
  }
}

// A lane can write next to these files, so one can be a pipe: only a regular file is read, and opening never waits.
function readText(path: string) {
  let file: number | undefined;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    return fstatSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function real(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

async function git(reads: ConfigReads, cwd: string, args: string[], timeout = GIT_MS, abort?: AbortSignal, repo: Repo | undefined = repoOf(cwd), laneGitDir?: string, input?: string, outputLimit?: number): Promise<Git> {
  // Git reads a commondir file in any git dir, the main checkout's .git included, and a Claude lane may
  // write that .git. One there makes every git command in the main checkout read a config the lane chose (its filters
  // run on checkout and status). Lanehouse refuses, so you hear of it, and pins the common dir it worked out itself for
  // every call (GIT_COMMON_DIR, which `git worktree remove` passes on to the status it runs itself).
  if (repo && existsSync(join(repo.common, "commondir"))) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `Lanehouse ran no git command: the repository's git folder holds a commondir file (${join(repo.common, "commondir")}). Remove it, then try again.`));
  }
  const { only } = reads;
  // A read fetches nothing: in a partial clone git would run the remote's command and write what it got.
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", GIT_TERMINAL_PROMPT: "0", ...(repo && { GIT_COMMON_DIR: repo.common }),
    ...(only && { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }) };
  const key = repo?.common ?? resolve(cwd);
  let read = reads.get(key);
  if (!read) {
    read = readConfig(cwd, repo, env, only);
    reads.set(key, read);
  }
  const { hooks, filters, worktreeConfig } = await read;
  await gitHooksForTests.around?.(args, "before");
  const configs = repo && worktreeConfig ? await checkWorktreeConfigs(repo, env, laneGitDir, only) : [];
  const hooksOff = hooks.flatMap((name) => ["-c", `hook.${name}.enabled=false`]);
  const readOnly = only ? ["-c", "diff.autoRefreshIndex=false",
    ...filters.flatMap((name) => ["-c", `filter.${name}.clean=`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`])] : [];
  // Links are checked last, just before git starts, and again once it has exited. A link swapped in
  // and out while git runs is reported as a failure; that detects the swap, it cannot prevent it (docs/isolation.md).
  const link = repo && linkInRepo(repo);
  if (link) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `Lanehouse found a symbolic link in the repository's git folder (${link}), so it ran no git command there.`));
  }
  const result = await spawnGit(cwd, [...gitSafeArgs(), ...hooksOff, ...readOnly, ...args], env, timeout, only?.stop ?? abort, input, only && "SIGKILL", outputLimit);
  await gitHooksForTests.around?.(args, "after");
  const linkAfter = repo && linkInRepo(repo);
  if (linkAfter) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `A symbolic link appeared in ${relative(dirname(repo.common), linkAfter)} while git ran; git may have written outside the repository.`), true);
  }
  // Git reads config.worktree itself, after this check, and no option stops it (measured on git 2.54:
  // -c extensions.worktreeConfig=false is ignored). A file that changed while git ran means this call may have run with
  // keys Lanehouse never saw, so its result is not used. A file gone afterwards is fine because worktree remove
  // deletes the lane's git dir with it.
  const changed = configs.find(({ path, text }) => {
    const now = readText(path);
    return now !== undefined && now !== text;
  });
  if (changed) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(
      `Lanehouse stopped: ${changed.path} changed while its git ran. Check that file, then try again.`), true);
  }
  return result;
}

// While the repository turns on extensions.worktreeConfig (as `git
// sparse-checkout set` does), git reads the main checkout's config.worktree and the one in the git dir the call uses, and
// a Claude lane may write those files. Only those two are read, each once; their keys come from that text (git config
// --file -, which follows no include). Accepted: the sparse checkout and sparse index keys git writes there, plus
// core.bare and core.worktree, which git moves into the main one when it turns the extension on. Any other key stops
// Lanehouse's git, by name. The user's other worktrees are not read: no call reads them, except git worktree remove,
// whose status reads the removed lane's (removeRegistered passes it).
const WORKTREE_CONFIG_KEYS = new Set(["core.sparsecheckout", "core.sparsecheckoutcone", "index.sparse"]);
const MAIN_WORKTREE_CONFIG_KEYS = new Set([...WORKTREE_CONFIG_KEYS, "core.bare", "core.worktree"]);
async function checkWorktreeConfigs(repo: Repo, env: Record<string, string>, laneGitDir?: string, only?: ReadOnly) {
  const read = [...new Set([repo.common, repo.gitDir, ...(laneGitDir ? [laneGitDir] : [])])].map((dir) => ({
    path: join(dir, "config.worktree"), text: readText(join(dir, "config.worktree")),
    accepted: dir === repo.common ? MAIN_WORKTREE_CONFIG_KEYS : WORKTREE_CONFIG_KEYS,
  }));
  for (const { path, text, accepted } of read) {
    // One that is there and cannot be read, such as a pipe, would still give git its keys.
    if (text === undefined && !lstatSync(path, { throwIfNoEntry: false })) continue;
    const listed = text === undefined ? undefined : await spawnGit(repo.common, ["config", "--file", "-", "--list", "--name-only", "-z"], env, GIT_MS, only?.stop, text, only && "SIGKILL");
    const keys = listed?.code === 0 ? listed.stdout.split("\0").filter(Boolean) : undefined;
    const other = keys ? [...new Set(keys.filter((key) => !accepted.has(key.toLowerCase())))] : ["(unreadable)"];
    if (other.length) {
      throw new WorktreeError("WORKTREE_FAILED", shortDetail(
        `Lanehouse ran no git command: ${other.slice(0, 3).join(", ")} in ${path}. Only sparse checkout settings may be there; remove the rest, then try again.`));
    }
  }
  return read;
}

// What one Lanehouse operation (a create, a removal check, a removal, a probe, a rollback) read
// from git's config, once per repository (common dir): the hook names and extensions.worktreeConfig. A lane's git dir
// adds only its config.worktree to that, and any hook key there is refused by the per-call check. Each operation makes
// its own and passes it down; nothing outlives the operation. The config.worktree and link checks still run on every
// git call.
// Reading it on every call doubled the git processes and made worktree-heavy tests time out under load.
// `only`: this operation only reads, for `lane read` and the page's Changes. Git's own read commands are
// not enough for that (measured on git 2.54): `git status` runs the repository's filters on a touched file, and `git diff`
// rewrites the index even with --no-optional-locks. So its calls turn every filter off by name and leave the index alone.
// A create, a removal and a lane's commit keep the filters: with Git LFS they would store or compare the wrong bytes.
// `stop` ends the operation's git processes, by SIGKILL: they hold no lock.
type ReadOnly = { stop?: AbortSignal };
type ConfigReads = Map<string, ReturnType<typeof readConfig>> & { only?: ReadOnly };
const newReads = (only?: ReadOnly): ConfigReads => Object.assign(new Map(), only && { only });

// Git 2.54 also runs hooks a config defines (hook.<name>.command), and core.hooksPath does not stop them.
// One git config call (it runs no command) gives their names, from every config this call reads, each turned off for
// the call, and whether extensions.worktreeConfig is on (any scope; git itself reads it only from the repository's).
// A name that is not UTF-8 cannot be passed back exactly, so it stops the call. A hook in a config that
// only a conditional include brings in where the call itself works (a new lane's branch or folder) is not listed.
async function readConfig(cwd: string, repo: Repo | undefined, env: Record<string, string>, only?: ReadOnly): Promise<{ hooks: string[]; filters: string[]; worktreeConfig: boolean }> {
  const listed = await spawnGit(cwd, [...gitSafeArgs(), ...(repo ? ["--git-dir", repo.gitDir] : []),
    "config", "-z", "--get-regexp", "^(hook\\.|filter\\.|extensions\\.worktreeconfig$)"], env, GIT_MS, only?.stop, undefined, only && "SIGKILL");
  if (listed.code !== 0 && listed.code !== 1) {
    throw new WorktreeError("WORKTREE_FAILED", shortDetail(listed.stderr) || "git config failed");
  }
  const entries = listed.stdout.split("\0").filter(Boolean).map((entry) => {
    const end = entry.indexOf("\n");
    return end < 0 ? { key: entry, value: undefined } : { key: entry.slice(0, end), value: entry.slice(end + 1) };
  });
  const worktreeConfig = entries.some(({ key, value }) => key.toLowerCase() === "extensions.worktreeconfig"
    && !/^(false|no|off|0)$/iu.test(value ?? "true"));
  const names = (section: "hook" | "filter") => [...new Set(entries.filter(({ key }) => key.toLowerCase().startsWith(`${section}.`) && key.lastIndexOf(".") > section.length)
    .map(({ key }) => key.slice(section.length + 1, key.lastIndexOf("."))))];
  const hooks = names("hook");
  const filters = names("filter");
  const unsafe = ([["hook", hooks], ["filter", only ? filters : []]] as const).find(([, all]) => all.some((name) => /[=\n\uFFFD]/u.test(name)));
  if (unsafe) {
    throw new WorktreeError("WORKTREE_FAILED", `Lanehouse ran no git command: a ${unsafe[0]} name in the repository's config holds =, a line break or a byte that is not UTF-8.`);
  }
  return { hooks, filters, worktreeConfig };
}

// Argv only, a stripped environment and a deadline, the same way as the git common dir probe.
export async function spawnGit(cwd: string, argv: string[], env: Record<string, string>, timeout: number, abort?: AbortSignal, input?: string,
  killSignal?: NodeJS.Signals, outputLimit?: number, options?: { detached: boolean; keepPrefix: boolean; command?: string }): Promise<Git> {
  const deadline = AbortSignal.timeout(timeout);
  const signal = abort ? AbortSignal.any([deadline, abort]) : deadline;
  if (options?.detached) signal.throwIfAborted();
  const child = Bun.spawn([options?.command ?? "git", ...argv], {
    cwd, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe",
    signal: options?.detached ? undefined : signal, detached: options?.detached, env, killSignal,
  });
  const stopGroup = options?.detached ? detachedGroupStopper(child.pid, () => child.kill("SIGKILL")) : undefined;
  if (stopGroup) {
    signal.addEventListener("abort", stopGroup, { once: true });
    if (signal.aborted) stopGroup();
  }
  const overflow: Pick<Git, "tooLarge"> = {};
  const stopOutput = () => { overflow.tooLarge = true; if (stopGroup) stopGroup(); else child.kill("SIGKILL"); };
  const output = outputLimit === undefined
    ? Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    : Promise.all([limitedGitOutput(child.stdout, outputLimit, stopOutput, options?.command || options?.keepPrefix ? Infinity : REVIEW_LINES_LIMIT + 1, options?.keepPrefix),
      limitedGitOutput(child.stderr, 8_192, stopOutput)]);
  const code = await child.exited;
  if (stopGroup) {
    signal.removeEventListener("abort", stopGroup);
    stopGroup.disarm();
  }
  // A hook that git started can outlive a killed git and keep its pipes open; stop reading soon after git exits.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const [stdout, stderr] = await Promise.race([
    output, new Promise<[string, string]>((resolve) => { timer = setTimeout(() => resolve(["", ""]), OUTPUT_AFTER_EXIT_MS); }),
  ]).finally(() => clearTimeout(timer));
  return { code, stdout, stderr, ...overflow, ...(options && deadline.aborted && { timedOut: true as const }) };
}

async function limitedGitOutput(stream: ReadableStream<Uint8Array>, limit: number, stop: () => void, lineLimit = Infinity, keepPrefix = false) {
  const output = Buffer.alloc(limit);
  let used = 0;
  let lines = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return output.toString("utf8", 0, used);
      for (const byte of value) if (byte === 10) lines++;
      if (used + value.byteLength > limit || lines > lineLimit) {
        stop();
        if (!keepPrefix) return "";
        output.set(value.subarray(0, limit - used), used);
        return output.toString("utf8");
      }
      output.set(value, used);
      used += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// The second confirm says where the changes are, by top-level file or folder in git's order: the first three,
// each cut to 48 characters, then a count. A folder another tool wrote, such as its local settings, is still a
// change: it can hold notes the user keeps, so it is named, never skipped.
// `git status --porcelain -z` entries are "XY path", NUL-ended, never quoted; a rename or copy, in the
// index column (X) or the worktree column (Y), is followed by one more field, its source path, which is skipped. A
// literal " -> " in a name stays part of the name.
function statusEntries(output: string) {
  const fields = output.split("\0");
  const entries: { code: string; path: string; from?: string }[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const source = /[RC]/u.test(code) ? fields[++i] : undefined;
    entries.push({ code, path: entry.slice(3), ...(code.includes("R") && source && { from: source }) });
  }
  return entries;
}

function dirtyDetail(paths: string[]) {
  const places: string[] = [];
  for (const path of paths) {
    const slash = path.indexOf("/");
    const place = slash === -1 ? path : path.slice(0, slash + 1);
    if (!places.includes(place)) places.push(place);
  }
  // Each place is cut to 47 characters and an ellipsis first, then made visible, so an escape
  // is never split. A backslash becomes \\ and each control or format character (\p{Cc}, \p{Cf}: C0 and C1
  // controls, bidi controls, zero-width marks) an escape such as \u{200B}, so names that differ only there stay
  // distinct, a literal "\u{200B}" differs from the character, and nothing can reorder or hide text in the confirm.
  // Measured and cut by characters, not UTF-16 units, so a surrogate pair is never split.
  const named = places.slice(0, 3).map((place) => {
    const characters = [...place];
    return visibleName(characters.length > 48 ? `${characters.slice(0, 47).join("")}…` : place);
  }).join(", ");
  const more = places.length > 3 ? ` and ${places.length - 3} more` : "";
  const count = `${paths.length} changed or untracked ${paths.length === 1 ? "file" : "files"}`;
  return `${count} (${named}${more})`.slice(0, DETAIL_MAX);
}

// For the wire: cut first, since a character made visible is up to ten long, and the page refuses a longer text.
const shownText = (text: string) => visibleName([...text].slice(0, DETAIL_MAX).join(""));

export function visibleName(place: string) {
  return place.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character === "\\" ? "\\\\" : `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

function shortDetail(stderr: string) {
  const line = stderr.split("\n").map((text) => text.trim()).find(Boolean) ?? "";
  return line.replace(/[\x00-\x1f\x7f]/g, "").slice(0, DETAIL_MAX);
}

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
