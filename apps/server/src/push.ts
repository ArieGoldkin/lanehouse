import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Worktree } from "../../../packages/contracts/src/index.ts";
import { reviewSecretName } from "./agents/secret-paths.ts";
import { prepareStateDirectory } from "./state.ts";
import { gitForProject, gitForPush, gitForRequest, WorktreeError } from "./worktrees.ts";
import { isWithinWorkspace } from "./workspace.ts";

const LOCAL_MS = 10_000;
const REMOTE_MS = 30_000;
const PUSH_MS = 120_000;
const SHA = /^[a-f0-9]{40}$/u;
const LOGIN = /^(?:core\.(?:sshcommand|askpass)|ssh\.variant|credential\.(?:.+\.)?(helper|username|usehttppath))$/u;
const UNSAFE_CONFIG = /^(?:url\.|ssh\.|credential\.|remote\..+\.(?:pushurl|proxy|receivepack|mirror|push)$|http\.(?:.*\.)?(?:proxy\w*|.*headers?|ssl\w*|cookiefile|savecookies|followredirects|pinnedpubkey)$|push\.(?:default|followtags|pushoption|recursesubmodules|negotiate|gpgsign)$|filter\.lfs\.)/iu;
const PARTIAL = /^(?:extensions\.partialclone|remote\..+\.(?:promisor|partialclonefilter))$/iu;

export type PushPreview = {
  address: string; host: "github" | "gitlab"; branch: string; target: string; commit: string; title: string;
  baseCommit: string; fileList: { path: string; added: number; deleted: number }[];
  login?: { key: string; value: string; source: string }[]; loginPrimary?: number; loginMore?: number; loginVersion: string; recreate?: true;
  commits: number; files: number; added: number; deleted: number; credentials: string[]; incomplete: boolean; hook: boolean;
};
export type PushForm = { title: string; description: string; draft?: boolean };
export type PushResult = { state: "refused" | "no_access" | "moved" | "timed_out" | "unknown" | "pushed" | "not_pushed";
  detail?: string; url?: string; request?: number; copy?: boolean; opened?: boolean; stale?: true; review?: PushPreview };
export class PushRefusal extends Error {
  constructor(message: string, readonly hidden = false) { super(message); }
}
type PushOptions = { worktree: Worktree; projectRoot: string; stateDirectory: string; expected: PushPreview; form: PushForm;
  signal: AbortSignal; checkOnly?: boolean; updateOnly?: boolean; allowCreate?: boolean; existingRequest?: () => number | undefined;
  environment?: Record<string, string> };
type Git = ReturnType<typeof gitForPush>;
type GitResult = Awaited<ReturnType<Git["local"]>>;
type Setting = { scope: string; source: string; key: string; value: string; implicit?: true };

const escaped = (text: string, limit = 240) => [...text].slice(0, limit).join("").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�");
const privateRoot = (stateDirectory: string) => join(stateDirectory, "push-git");
const ref = (branch: string) => "refs/heads/" + branch;
const one = (value: string) => value.replace(/\n$/u, "");
const cleanLine = (text: string) => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();

function refuse(detail: string, hidden = false): never {
  throw new PushRefusal(detail, hidden);
}

export async function cleanupPushDirectories(stateDirectory: string) {
  const root = privateRoot(stateDirectory);
  await prepareStateDirectory(root);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^push-[a-z0-9]{6}$/iu.test(entry.name)) await rm(join(root, entry.name), { recursive: true });
  }
}

async function scratch(stateDirectory: string, address: string) {
  const root = privateRoot(stateDirectory);
  await prepareStateDirectory(root);
  const directory = await mkdtemp(join(root, "push-"));
  try {
    for (const child of ["objects", "refs"]) await mkdir(join(directory, child), { mode: 0o700 });
    await writeFile(join(directory, "HEAD"), "ref: refs/heads/unused\n", { mode: 0o600 });
    await writeFile(join(directory, "config"), '[core]\n\tbare = true\n[remote "origin"]\n\turl = ' + address + "\n", { mode: 0o600 });
    return directory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const quote = (value: string) => '"' + value.replace(/["\\\n\t\x08]/gu, (char) =>
  "\\" + ({ "\n": "n", "\t": "t", "\b": "b" }[char] ?? char)) + '"';

async function installSettings(directory: string, { login, transport }: ReturnType<typeof selectSettings>) {
  let text = "[credential]\n\thelper = \"\"\n";
  for (const { key, value, implicit } of [...transport, ...login]) {
    const parts = key.split(".");
    const section = parts.shift();
    const option = parts.pop();
    const scope = parts.length ? " " + quote(parts.join(".")) : "";
    text += "[" + section + scope + "]\n\t" + option + (implicit ? "" : " = " + quote(value)) + "\n";
  }
  await writeFile(join(directory, "config"), text, { flag: "a", mode: 0o600 });
}

function destination(address: string, hideUnsafe = false): { host: PushPreview["host"]; web: string } {
  if (address.length > 1_024 || /[\s\\%?#\p{Cc}\p{Cf}]/u.test(address)) refuse("The Git origin is not a supported SSH or HTTPS address.", true);
  const scp = address.includes("://") ? null : /^((?:[a-z0-9_.-]+@)?[a-z0-9.-]+):([^:]+)$/iu.exec(address);
  const authority = scp?.[1] ?? /^[a-z]+:\/\/([^/]+)/u.exec(address)?.[1];
  if (authority && /[^\x00-\x7f]/u.test(authority)) refuse("The Git hostname must use ASCII.", true);
  const url = URL.parse(scp ? "ssh://" + scp[1] + "/" + scp[2]!.replace(/^\//u, "") : address);
  if (!url || !["ssh:", "https:"].includes(url.protocol)) refuse("The Git origin must use SSH or HTTPS.", true);
  if (url.password || (url.protocol === "https:" && url.username)) refuse("The Git origin must use SSH or HTTPS without an embedded HTTPS login.", hideUnsafe);
  const rawPath = (scp ? scp[2]! : address.slice(address.indexOf("://") + 3).replace(/^[^/]+/u, "")).replace(/^\//u, "");
  const parts = rawPath.replace(/\.git\/?$/u, "").replace(/\/$/u, "").split("/");
  if (parts.length < 2 || parts.some((part) => !/^[a-z0-9_.][a-z0-9_.-]*$/iu.test(part) || part === "." || part === "..")) {
    refuse("The Git origin does not name a supported project path.", true);
  }
  const hostname = url.hostname.toLowerCase();
  if ((!scp && !address.startsWith(url.protocol + "//")) || !/^[a-z0-9][a-z0-9.-]*$/u.test(hostname) ||
      (url.username && !/^[a-z0-9_.][a-z0-9_.-]*$/iu.test(url.username))) refuse("The Git origin is not a supported SSH or HTTPS address.", true);
  const host = hostname === "github.com" && parts.length === 2 ? "github" : hostname.includes("gitlab") ? "gitlab" : undefined;
  if (!host) refuse("This Git host is not supported for opening requests.", true);
  return { host, web: "https://" + (url.protocol === "https:" ? url.host : hostname) + "/" + parts.map(encodeURIComponent).join("/") };
}

export function pushDestinationKey(address: string) {
  return destination(address).web;
}

function configLabel(key: string) {
  // URL and HTTP keys can embed a login inside their subsection, even with --name-only.
  return /:\/\/|@/u.test(key) ? key.split(".")[0] + ".*." + key.slice(key.lastIndexOf(".") + 1) : escaped(key, 120);
}

async function inspect(git: Git, merge = false) {
  let hook = existsSync(git.hooksPath);
  let usesWorktreeConfig = false;
  const settings = parseSettings(await git.local(["config", "--includes", "--show-scope", "--show-origin", "--null", "--name-only", "--list"]));
  for (const { scope, source, key } of settings) {
    const name = key.toLowerCase();
    if (scope !== "command" && /^(?:core\.hookspath|hook\.)/u.test(name)) hook = true;
    if (!["local", "worktree"].includes(scope)) continue;
    if (!merge && PARTIAL.test(name)) refuse("A partial Git repository cannot be pushed from Lanehouse.");
    if (scope === "worktree" && LOGIN.test(key)) refuse("Git login setting " + configLabel(key) + " in " + escaped(source) + " is outside trusted config.");
    if ((!merge || /^(?:url|credential)\./u.test(name)) && !LOGIN.test(key) && UNSAFE_CONFIG.test(name)) {
      refuse("Git setting " + configLabel(key) + " in " + escaped(source) + (merge ? " prevents a safe merge." : " prevents a safe push."));
    }
    if (name === "extensions.worktreeconfig") usesWorktreeConfig = true;
  }
  if (usesWorktreeConfig) await git.configs().catch(() => refuse("The repository's worktree configuration changed or has unsupported settings."));
  return hook;
}

async function requireFullRepo(git: Git) {
  const format = await git.local(["rev-parse", "--is-shallow-repository", "--show-object-format"]);
  if (format.code !== 0 || format.stdout !== "false\nsha1\n") refuse("Lanehouse can push only a full SHA-1 Git repository. Shallow, partial and SHA-256 repositories are not supported.");
}

async function current(git: Git, branch: string) {
  const result = await git.local(["symbolic-ref", "--quiet", "HEAD"]);
  if (result.code !== 0 || one(result.stdout) !== ref(branch)) refuse("The checkout no longer names the lane's recorded branch.");
  const tip = await git.local(["rev-parse", "--verify", "--quiet", ref(branch) + "^{commit}"]);
  const commit = one(tip.stdout);
  if (tip.code !== 0 || !SHA.test(commit)) refuse("Could not read the lane's recorded commit.");
  return commit;
}

async function addressOf(git: Pick<Git, "local">, readOnly = false, hideUnsafe = false) {
  const raw = await git.local(["config", "--null", "--get-all", "remote.origin.url"]);
  const values = raw.stdout.split("\0");
  if (raw.code === 1 && raw.stdout === "") refuse("The repository has no origin address.", true);
  if (raw.code !== 0 || raw.tooLarge || values.length !== 2 || values[1] !== "" || !values[0]) refuse("The repository must have one origin address.", hideUnsafe && raw.code === 0);
  if (/^https?:\/\/[^/]*@/iu.test(values[0])) refuse("The Git origin must use SSH or HTTPS without an embedded HTTPS login.", hideUnsafe);
  const effective = await git.local(["remote", "get-url", ...(readOnly ? [] : ["--push"]), "--all", "origin"]);
  const address = one(effective.stdout);
  if (effective.code !== 0 || effective.tooLarge || !address) refuse("Could not safely resolve the repository's origin address.");
  return { address, ...destination(address, hideUnsafe) };
}

function localGit(worktree: Worktree, projectRoot: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal) {
  if (worktree.origin !== "lanehouse" || worktree.state !== "ready" || !worktree.checkout || !worktree.branch || worktree.branch.length > 255) {
    refuse("Only a branch recorded in its Lanehouse worktree can be pushed.");
  }
  try {
    return { git: gitForPush(projectRoot, worktree.checkout, environment, signal), branch: worktree.branch };
  } catch (error) {
    if (!(error instanceof WorktreeError)) throw error;
    return refuse("Could not safely locate the lane's registered Git directory.");
  }
}

async function targetOf(git: Git, fallback: string | undefined, choice: string | undefined) {
  const tracked = choice ? undefined : await git.local(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const target = choice ?? (/^refs\/remotes\/origin\/(.+)\n$/u.exec(tracked?.stdout ?? "")?.[1] || fallback);
  if (!target || target.length > 255 || target === "HEAD" || (await git.local(["check-ref-format", ref(target)])).code !== 0) {
    refuse("The target branch is not known locally.");
  }
  for (const candidate of ["refs/remotes/origin/" + target, ref(target)]) {
    const found = await git.local(["rev-parse", "--verify", "--quiet", candidate + "^{commit}"]);
    if (found.code === 0 && SHA.test(one(found.stdout))) return { target, tip: one(found.stdout) };
  }
  return refuse("The target branch is not known locally.");
}

async function requireNoLfs(git: Git, commit: string, range?: string) {
  const attribute = "^[[:blank:]]*[^#[:blank:]].*[[:blank:]]filter=lfs([[:space:]]|$)";
  const paths = ["--", ".gitattributes", ":(glob)**/.gitattributes"];
  const now = await git.local(["grep", "-I", "-q", "-E", "--no-textconv", "-e", attribute, commit, ...paths]);
  if (now.code === 0) refuse("The pushed commit uses Git LFS, which requires a pre-push hook.");
  if (now.code !== 1) refuse("Could not safely check the committed Git attributes.");
  if (!range) return;
  const history = await git.local(["log", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--submodule=short",
    "--full-history", "-m", "-1", "--format=%H", "-G" + attribute, range, ...paths]);
  if (history.code !== 0 || history.tooLarge) refuse("Could not safely check the Git attributes in the outgoing commits.");
  if (history.stdout) refuse("A commit in the outgoing range uses Git LFS, which requires a pre-push hook.");
}

async function summary(git: Git, tip: string, commit: string, compareTargetTree = false) {
  const range = tip + ".." + commit;
  const trees = compareTargetTree && (await git.local(["merge-base", tip, commit])).code === 1 ? [tip, commit] : [tip + "..." + commit];
  const results = await Promise.all([
    git.local(["show", "-s", "--no-show-signature", "--format=%s", commit, "--"]),
    git.local(["rev-list", "--count", range, "--"]),
    git.local(["diff", "--no-ext-diff", "--no-textconv", "--submodule=short", "--numstat", "-z", "--no-renames", ...trees, "--"]),
    git.local(["log", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--submodule=short", "--full-history", "-m", "--format=", "--name-only", "--no-renames", "-z", range, "--"], true),
  ]);
  const [subject, count, diff, names] = results as [GitResult, GitResult, GitResult, GitResult];
  if ([subject, count, diff].some((result) => result.code !== 0 || result.tooLarge)) refuse("Could not count the local changes against the target branch.");
  const paths = diff.stdout.split("\0").filter(Boolean);
  const fileList: PushPreview["fileList"] = [];
  let added = 0;
  let deleted = 0;
  for (const path of paths) {
    const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/u.exec(path);
    if (!fields) refuse("Could not read the changed filenames.");
    const entry = { path: escaped(fields[3]!, 240), added: Number(fields[1]) || 0, deleted: Number(fields[2]) || 0 };
    added += entry.added;
    deleted += entry.deleted;
    if (fileList.length < 10) fileList.push(entry);
  }
  const completeNames = names.stdout.split("\0");
  completeNames.pop();
  const credentials = [...new Set(completeNames.filter(reviewSecretName))];
  return { baseCommit: tip, title: escaped(one(subject.stdout)), commits: Number(one(count.stdout)), files: paths.length, fileList, added, deleted,
    credentials: credentials.slice(0, 12).map((name) => escaped(name, 160)), incomplete: !!names.tooLarge || names.code !== 0 || credentials.length > 12 };
}

export async function readPushPreview(worktree: Worktree, projectRoot: string, stateDirectory: string, choice?: string,
  signal?: AbortSignal, environment: NodeJS.ProcessEnv = process.env): Promise<PushPreview> {
  const { git, branch } = localGit(worktree, projectRoot, environment, signal);
  const { address, host } = await addressOf(git);
  const hook = await inspect(git);
  const { login: approved } = selectSettings(git, await readGitSettings(git), address, stateDirectory);
  const directory = await scratch(stateDirectory, address);
  const outside = await git.remote(directory, settingsArgs, LOCAL_MS, false).then(parseSettings)
    .finally(() => rm(directory, { recursive: true, force: true }));
  const login = describeLogin(approved, winningSshCommand(outside.filter(({ key }) => applicableLogin(key, address))), address);
  await requireFullRepo(git);
  const commit = await current(git, branch);
  const { target, tip } = await targetOf(git, worktree.baseRef, choice);
  if (branch === target) refuse("The lane branch is also the target branch.");
  await requireNoLfs(git, commit, tip + ".." + commit);
  return { address, host, branch, target, commit, hook, ...login, loginVersion: loginVersion(approved), ...await summary(git, tip, commit) };
}

export async function countPushCommits(worktree: Worktree, projectRoot: string, since: string, commit: string, signal: AbortSignal) {
  if (!SHA.test(since) || !SHA.test(commit)) return undefined;
  const { git } = localGit(worktree, projectRoot, process.env, signal);
  if ((await git.local(["merge-base", "--is-ancestor", since, commit])).code !== 0) return undefined;
  const { code, stdout } = await git.local(["rev-list", "--count", since + ".." + commit, "--"]);
  return code === 0 && /^\d+\n$/u.test(stdout) ? Number(one(stdout)) : undefined;
}

export async function requestTarget(worktree: Worktree, root: string, environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  const owned = worktree.origin === "lanehouse" ? localGit(worktree, root, environment, signal) : undefined;
  const local = owned?.git.local ?? gitForRequest(root, worktree.root, environment, signal);
  if (!local) return;
  const checkout = owned ? undefined : await requestCheckout(local);
  if (!owned && !checkout) return;
  const { host, web } = await addressOf({ local }, true, !owned);
  if (host === "github" && new URL(web).host !== "github.com") return;
  if (checkout) return { host, web, ...checkout };
  const branch = owned!.branch;
  const tip = await local(["rev-parse", "--verify", "--quiet", ref(branch) + "^{commit}"]);
  const commit = one(tip.stdout);
  if (tip.code !== 0 || !SHA.test(commit)) refuse("Could not read the lane's recorded commit.");
  return { host, web, branch, commit };
}

export async function mergeCheckout(worktree: Worktree, root: string, directory: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const writable = [root, worktree.root, worktree.checkout ?? worktree.root, join(directory, "worktrees"), tmpdir(), "/tmp"];
  const safe = (path: string) => {
    const real = realpathSync(path);
    return writable.every((base) => !isWithinWorkspace(base, path) &&
      !isWithinWorkspace(existsSync(base) ? realpathSync(base) : base, real));
  };
  const path = (env.PATH ?? "").split(delimiter).filter((entry) => {
    if (!isAbsolute(entry) || !existsSync(entry) || !safe(entry)) return false;
    const git = join(entry, "git");
    return !existsSync(git) || safe(git);
  }).join(delimiter);
  env = { ...env, PATH: path };
  const owned = worktree.origin === "lanehouse" ? localGit(worktree, root, env, signal) : undefined;
  const local = owned?.git.local ?? gitForRequest(root, worktree.root, env, signal);
  const head = owned ? { branch: owned.branch, commit: await current(owned.git, owned.branch) } : local && await requestCheckout(local);
  if (!local || !head) return;
  const origin = await addressOf({ local }, true);
  if (origin.host === "github" && new URL(origin.web).host !== "github.com") return;
  const git = owned?.git ?? gitForProject(root, env, signal);
  if (git) await inspect(git, true);
  const login = git ? selectSettings(git, (await readGitSettings(git)).filter(({ key }) => LOGIN.test(key)), origin.address, directory).login : [];
  const own = login.some(({ scope }) => scope === "local");
  const fill = async () => {
    if (!git || !own || !origin.address.startsWith("https://")) return;
    if (!owned) {
      const registered = await addressOf(git, true).catch(() => undefined);
      if (!registered || URL.parse(registered.address)?.origin !== new URL(origin.address).origin) return;
    }
    for (const { key, value } of login) {
      if (!key.endsWith(".helper") || !value) continue;
      const name = value.replace(/^!/u, "").trim().split(/\s/u)[0]!;
      const executable = Bun.which(value.startsWith("!") || isAbsolute(name) ? name : "git-credential-" + name, { PATH: path });
      if (executable && !safe(executable)) refuse("The Git credential helper is in a lane-writable folder.");
    }
    return fillMergeLogin(git, directory, origin.address, login);
  };
  const subject = async () => (await local(["log", "-1", "--no-show-signature", "--format=%s", head.commit])).stdout.trim();
  return { ...origin, ...head, own, path, safe, version: loginVersion(login), fill, subject };
}

async function fillMergeLogin(git: Git, directory: string, address: string, login: Setting[]) {
  const scratchDir = await scratch(directory, address);
  try {
    await installSettings(scratchDir, { login: login.filter(({ key }) => key.startsWith("credential.")), transport: [] });
    const request = ["url", address].join("=") + "\n\n";
    const result = await git.remote(scratchDir, ["-c", "credential.interactive=false", "credential", "fill"], LOCAL_MS, false, request);
    if (result.code || result.tooLarge) return;
    const field = ["password", ""].join("=");
    const value = result.stdout.split("\n").find((line) => line.startsWith(field))?.slice(field.length);
    if (value && /^[\w.-]{8,512}$/u.test(value)) return value;
  } finally { await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined); }
}

async function requestCheckout(local: Git["local"]) {
  const head = await local(["for-each-ref", "--count=1", "--sort=-HEAD", "--format=%(HEAD)%09%(refname:lstrip=2)%09%(objectname)", "refs/heads"]);
  if (head.code === 128 && head.stderr.startsWith("fatal: not a git repository")) return;
  if (head.code !== 0 || head.tooLarge) refuse("Could not read the checked out branch.");
  const [mark, branch, commit] = one(head.stdout).split("\t");
  if (mark !== "*" || !branch || !commit || !SHA.test(commit)) return;
  const origin = await local(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (origin.tooLarge || (origin.code !== 0 && origin.code !== 1)) refuse("Could not read the default branch.");
  const defaultBranch = /^refs\/remotes\/origin\/(.+)\n$/u.exec(origin.stdout)?.[1];
  if (defaultBranch ? branch !== defaultBranch : branch !== "main" && branch !== "master") return { branch, commit };
}

type RemoteState = { tip?: string; request?: number; target: string };

function remoteState(result: GitResult, preview: PushPreview): RemoteState {
  const lines = result.stdout.split("\n");
  if (lines.at(-1) !== "") lines.pop(); // A cut last record cannot identify a ref.
  const advertised: Record<string, string> = Object.create(null);
  const requests = new Map<number, string>();
  const lane = ref(preview.branch);
  const target = ref(preview.target);
  const pattern = preview.host === "github" ? /^refs\/pull\/([1-9]\d{0,8})\/head$/u : /^refs\/merge-requests\/([1-9]\d{0,8})\/head$/u;
  for (const line of lines) {
    const [value, name] = line.split("\t", 2);
    if (name === "HEAD" && value?.startsWith("ref: refs/heads/")) {
      if (advertised.default && advertised.default !== value.slice(5)) refuse("The host advertised conflicting default branches.");
      advertised.default = value.slice(5);
    }
    if (!value || !name || !SHA.test(value)) continue;
    if (name === lane || name === target) {
      if (advertised[name] && advertised[name] !== value) refuse("The host advertised conflicting branch tips.");
      advertised[name] = value;
    }
    const request = pattern.exec(name)?.[1];
    if (request && !result.tooLarge) requests.set(Number(request), value);
  }
  if (!advertised.default || !advertised[target]) refuse("The host did not confirm the default and target branches.");
  if (advertised.default === lane) refuse("The lane branch is the host's default branch.");
  const tip = advertised[lane];
  if (!tip && result.tooLarge) refuse("The ref list was cut before the lane branch could be confirmed.");
  const matched = [...requests].filter(([, oid]) => oid === tip);
  return { tip, target: advertised[target], request: matched.length === 1 ? matched[0]![0] : undefined };
}

function pushed(preview: PushPreview, form: PushForm, request?: number, opened?: boolean, allowCreate = true): PushResult {
  const { web, host } = destination(preview.address);
  if (request) return { state: "pushed", request, url: web + (host === "github" ? "/pull/" : "/-/merge_requests/") + request,
    ...(opened && { opened }) };
  if (!allowCreate) return { state: "pushed" };
  if (host === "gitlab") {
    const query = new URLSearchParams({ "merge_request[source_branch]": preview.branch, "merge_request[target_branch]": preview.target });
    return { state: "pushed", url: web + "/-/merge_requests/new?" + query };
  }
  const query = new URLSearchParams({ expand: "1", title: form.title, body: form.description });
  const compare = web + "/compare/" + encodeURIComponent(preview.target) + "..." + encodeURIComponent(preview.branch) + "?";
  const copy = compare.length + query.toString().length > 6000;
  if (copy) query.delete("body");
  return { state: "pushed", url: compare + query, ...(copy && { copy }) };
}

function optionsForNewRequest(preview: PushPreview, form: PushForm) {
  const plain = (value: string) => {
    // The host can decode literal backslash-newline escapes in push options.
    const line = cleanLine(value.replace(/\p{Cf}/gu, "")).replace(/\\[nr]/gu, " ").trim();
    return line.startsWith("/") ? "Text: " + line : line;
  };
  return ["--push-option=merge_request.create", "--push-option=merge_request.target=" + preview.target,
    "--push-option=merge_request.title=" + plain(form.title), "--push-option=merge_request.description=" + plain(form.description),
    ...(form.draft ? ["--push-option=merge_request.draft"] : [])];
}

const settingsArgs = ["config", "--includes", "--show-scope", "--show-origin", "--null", "--get-regexp",
  "^(core\\.(sshcommand|askpass)$|(ssh|credential|http)\\.)"];
const readGitSettings = async (git: Git) => parseSettings(await git.local(settingsArgs));
const loginValues = (entries: Setting[]) => JSON.stringify(entries.map(({ key, value }) => [key, value]));
const loginSalt = crypto.randomUUID();
const loginVersion = (entries: Setting[]) => new Bun.CryptoHasher("sha256").update(loginSalt).update(JSON.stringify(entries)).digest("hex");
const visibleSetting = (value: string) => value.replace(/[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
  (char) => char === "\\" ? "\\\\" : "\\u{" + char.codePointAt(0)!.toString(16) + "}");
const secretSetting = /(?:[a-z]+:\/\/[^\s/@]+:[^\s/@]+@|\b(?:token|password|secret|api[-_]?key|authorization)(?:[=:]|\s+)\s*\S+|\bBearer\s+\S+|\b(?:gh[pousr]_|github_pat_|glpat-)[\w-]{8,})/iu;

function describeLogin(approved: Setting[], personal: Setting[], address: string) {
  if (!approved.some(({ scope }) => scope === "local") && loginValues(approved) === loginValues(personal)) return {};
  const helper = ({ key }: Setting) => key.startsWith("credential.") && key.endsWith(".helper");
  const reset = approved.findLastIndex((entry) => helper(entry) && !entry.value && !entry.implicit);
  const firstHelper = approved.findIndex((entry, index) => index > reset && helper(entry) && !!entry.value);
  const primary = address.startsWith("https://")
    ? firstHelper < 0 ? approved.findLastIndex(({ key }) => key === "core.askpass") : firstHelper
    : approved.findIndex(({ key }) => key === "core.sshcommand");

  // Matching credential helpers share one ordered list, even across URL scopes.
  const group = (entry: Setting) => helper(entry) ? "credential.helper" : entry.key;
  const personalByKey = new Map<string, Setting[]>();
  for (const entry of personal) {
    const key = group(entry);
    const values = personalByKey.get(key);
    if (values) values.push(entry);
    else personalByKey.set(key, [entry]);
  }
  let more = 0;
  const login = approved.map((entry, index) => {
    const { key, value, source } = entry;
    const own = personalByKey.get(group(entry))?.shift();
    if (index !== primary && (own?.key !== key || own?.value !== value)) more++;
    return { key: visibleSetting(key), value: visibleSetting(value), source: visibleSetting(source) };
  });
  return { login, loginPrimary: primary < 0 ? undefined : primary, loginMore: more || undefined };
}

function parseSettings(result: GitResult) {
  if (result.code === 1 && !result.stdout && !result.tooLarge) return [];
  const fields = result.stdout.split("\0");
  if (result.code !== 0 || result.tooLarge || fields.pop() !== "" || fields.length % 3 || result.stdout.includes("�")) {
    refuse("Could not read the Git settings for this push.");
  }
  const entries: Setting[] = [];
  for (let i = 0; i < fields.length; i += 3) {
    const record = fields[i + 2]!;
    const split = record.indexOf("\n");
    const key = split === -1 ? record : record.slice(0, split);
    entries.push({ scope: fields[i]!, source: fields[i + 1]!.replace(/^file:/u, ""), key,
      ...(split < 0 && { implicit: true as const }), value: split < 0 ? key.endsWith(".usehttppath") ? "true" : "" : record.slice(split + 1) });
  }
  return entries;
}

function applicableLogin(key: string, address: string) {
  if (!LOGIN.test(key)) return false;
  if (!key.startsWith("credential.")) return key === "core.askpass" || !address.startsWith("https://");
  if (!address.startsWith("https://")) return false;
  const scope = key.slice("credential.".length, key.lastIndexOf("."));
  if (!scope) return true;
  const rule = URL.parse(scope.includes("://") ? scope : "https://" + scope);
  const url = new URL(address);
  const labels = url.hostname.split(".");
  return !!rule && rule.protocol === url.protocol && rule.port === url.port && !rule.username && !rule.password &&
    rule.hostname.split(".").length === labels.length &&
    rule.hostname.split(".").every((part, i) => part === "*" || part === labels[i]) &&
    (rule.pathname === url.pathname || url.pathname.startsWith(rule.pathname.replace(/\/$/u, "") + "/"));
}

function winningSshCommand(entries: Setting[]) {
  const winner = entries.findLast(({ key }) => key === "core.sshcommand");
  return entries.filter((entry) => entry.key !== "core.sshcommand" || entry === winner);
}

function selectSettings(git: Git, entries: Setting[], address: string, directory: string) {
  const temp = [tmpdir(), "/tmp"];
  const writable = [git.projectRoot, dirname(dirname(git.projectConfig)), git.checkout, join(directory, "worktrees"),
    ...temp, ...temp.map((path) => realpathSync(path))];
  const lanePath = (path: string) => writable.some((root) => isWithinWorkspace(root, path));
  const selected = entries.filter(({ scope, source, key, value }) => {
    const login = LOGIN.test(key);
    if (!login && scope !== "global" && scope !== "system") return false;
    const label = (login ? "Git login setting " : "Git transport setting ") + configLabel(key) + " in " + escaped(source);
    if (login || key.startsWith("http.")) {
      const path = resolve(git.checkout, source);
      const info = lstatSync(path, { throwIfNoEntry: false });
      const actual = info && realpathSync(path);
      const main = scope === "local" && path === git.projectConfig && actual === path && info?.isFile() && info.nlink === 1;
      // Some Git builds expose a compiled-in system helper with an absolute origin and unknown scope.
      const file = info?.isSymbolicLink() && actual ? lstatSync(actual) : info;
      const personal = (scope === "unknown" && isAbsolute(source)) ||
        ((scope === "global" || scope === "system") && file?.isFile() && file.nlink === 1);
      if (!main && (!personal || lanePath(path) || (actual && lanePath(actual)))) refuse(label + " is outside trusted config.");
    }
    const applicable = !login || applicableLogin(key, address);
    if (secretSetting.test(key) || (applicable && secretSetting.test(value))) {
      refuse(label + " appears to contain a secret.");
    }
    if (!applicable) return false;
    if (login && /\.(?:helper|sshcommand|askpass)$/u.test(key) && value) {
      const words = value.replace(/^!/u, "").trim().split(/\s+/u);
      const pathArgs = [
        ...value.matchAll(/(?:^|[ \t])--(?:file|config|key|identity)(?:[ \t]+|=)([^ \t]+)/gu),
        ...(key === "core.sshcommand" ? value.matchAll(/(?:^|[ \t])-[FEiIS][ \t]*([^ \t]+)/gu) : []),
        ...(key === "core.sshcommand" ? value.matchAll(/(?:^|[ \t])-o[ \t]*(?:identityfile|identityagent|certificatefile|userknownhostsfile|globalknownhostsfile|controlpath)=([^ \t]+)/giu) : []),
      ];
      if (pathArgs.some(([, path]) => !path?.startsWith("/") && !path?.startsWith("~/")) ||
          /[\r\n\x00;|&<>$()\x60"'\\*?\[\]]/u.test(value) ||
          words.some((word) => {
            const part = word.replace(/^[^=]+=+/u, "");
            if (!part.includes("/")) return false;
            if (part[0] !== "/" && !part.startsWith("~/")) return true;
            const absolute = resolve(part.startsWith("~/") ? git.home + part.slice(1) : part);
            let parent = absolute;
            while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
            return lanePath(absolute) || lanePath(resolve(realpathSync(parent), relative(parent, absolute)));
          })) refuse(label + " uses shell syntax or a relative or lane-writable path.");
    }
    return true;
  });
  return { login: winningSshCommand(selected.filter(({ key }) => LOGIN.test(key))), transport: selected.filter(({ key }) => !LOGIN.test(key)) };
}

function failed(result: GitResult, mightHaveSent = false): PushResult {
  const error = result.stderr;
  if (result.timedOut) return { state: "timed_out", detail: "Git took too long." };
  if (/non-fast-forward|fetch first|cannot lock ref|stale info/iu.test(error + result.stdout)) return { state: "moved" };
  if (/permission denied|authentication failed|could not read username|access denied|repository not found|returned error: (?:401|403)/iu.test(error)) {
    return { state: "no_access" };
  }
  return { state: mightHaveSent ? "unknown" : "refused", detail: "Git could not confirm the remote branch." };
}

function newRequest(preview: PushPreview, output: string) {
  if (preview.host !== "gitlab") return undefined;
  const prefix = destination(preview.address).web + "/-/merge_requests/";
  for (const line of output.split("\n")) {
    const address = /^\s*remote:\s+(https:\/\/\S+)\s*$/u.exec(line)?.[1];
    const number = address?.startsWith(prefix) && /^[1-9]\d{0,8}$/u.test(address.slice(prefix.length)) ? Number(address.slice(prefix.length)) : undefined;
    if (number) return number;
  }
}

async function confirm(git: Git, directory: string, options: PushOptions): Promise<PushResult> {
  const { expected, form, signal, checkOnly, updateOnly } = options;
  const requests = expected.host === "github" ? "refs/pull/*/head" : "refs/merge-requests/*/head";
  const networkFlags = expected.address.startsWith("https://")
    ? ["-c", "http." + expected.address + ".followRedirects=false"] : [];
  const listing = await git.remote(directory, [...networkFlags, "ls-remote", "--symref", "--", expected.address,
    "HEAD", ref(expected.branch), ref(expected.target), requests], REMOTE_MS);
  if (signal.aborted) return { state: "unknown" };
  if (listing.timedOut || (listing.code !== 0 && !listing.tooLarge)) return failed(listing);
  const prior = remoteState(listing, expected);
  const mayCreate = () => options.allowCreate !== false && !options.existingRequest?.();
  if (prior.tip === expected.commit) return pushed(expected, form, prior.request, false, mayCreate());
  if (prior.tip && (await git.remote(directory, ["merge-base", "--is-ancestor", prior.tip, expected.commit], LOCAL_MS, false)).code !== 0) {
    return { state: "moved" };
  }
  if (!prior.tip && updateOnly) {
    return { state: checkOnly ? "not_pushed" : "refused", stale: true, detail: "The host deleted this branch. Review the full details to create it again.",
      review: { ...expected, recreate: true } };
  }
  if (prior.tip && expected.recreate) return { state: "refused", detail: "The branch exists again. Open the push window to review it." };
  if (checkOnly) return { state: "not_pushed" };
  const target = await git.local(["cat-file", "-t", prior.target]);
  if (target.code !== 0 || target.stdout !== "commit\n") {
    refuse("The target moved or was not fetched. Fetch it in your terminal, then open the push window again.");
  }
  if (expected.baseCommit !== prior.target &&
      (await git.local(["merge-base", "--is-ancestor", expected.baseCommit, prior.target])).code !== 0) {
    await requireNoLfs(git, expected.commit, prior.target + ".." + expected.commit);
    return { state: "refused", detail: "The target moved. Review the recounted changes and confirm again.",
      review: { ...expected, ...await summary(git, prior.target, expected.commit, true) } };
  }
  const now = await addressOf(git);
  if (await current(git, expected.branch) !== expected.commit || now.address !== expected.address) {
    refuse("The commit or Git address changed. Open the push dialog again.");
  }
  const allowCreate = mayCreate();
  const create = !prior.tip && expected.host === "gitlab" && allowCreate;
  const result = await git.remote(directory, [...networkFlags, "-c", "push.pushOption=", "-c", "push.negotiate=false",
    "push", "--porcelain", "--no-verify", "--no-mirror", "--no-follow-tags", "--no-signed", "--recurse-submodules=no",
    // A creation review cannot authorize an update if the branch appears after the listing.
    ...(expected.recreate ? ["--force-with-lease=" + ref(expected.branch) + ":"] : []),
    ...(create ? optionsForNewRequest(expected, form) : []), "--", expected.address, expected.commit + ":" + ref(expected.branch)], PUSH_MS).catch(() => undefined);
  if (!result || signal.aborted || result.tooLarge) return { state: "unknown" };
  if (result.code !== 0) return failed(result, true);
  const opened = create ? newRequest(expected, result.stderr) : undefined;
  return pushed(expected, form, opened ?? prior.request, !!opened, allowCreate && mayCreate());
}

export async function runPush(options: PushOptions): Promise<PushResult> {
  const { worktree, projectRoot, stateDirectory, expected, signal, environment = process.env } = options;
  let directory: string | undefined;
  try {
    const { git, branch } = localGit(worktree, projectRoot, environment, signal);
    await inspect(git);
    const settings = await readGitSettings(git);
    await requireFullRepo(git);
    const commit = await current(git, branch);
    const origin = await addressOf(git);
    if (branch !== expected.branch || commit !== expected.commit || origin.address !== expected.address || branch === expected.target) {
      refuse("The commit, branch or Git address changed. Open the push dialog again.");
    }
    await requireNoLfs(git, commit);
    const approved = selectSettings(git, settings, origin.address, stateDirectory);
    if (loginVersion(approved.login) !== expected.loginVersion) refuse("The Git login settings changed. Open the push window again.");
    directory = await scratch(stateDirectory, expected.address);
    await installSettings(directory, approved);
    return await confirm(git, directory, options);
  } catch (error) {
    if (signal.aborted) return { state: "unknown" };
    return { state: "refused", detail: error instanceof PushRefusal ? error.message : "Could not start the guarded Git operation." };
  } finally {
    // A leftover scratch directory is revisited at startup, but cannot change the send's outcome.
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
