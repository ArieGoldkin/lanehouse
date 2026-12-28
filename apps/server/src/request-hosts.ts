import { readdir } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { GITHUB_ACCOUNT, type LaneRequest, type RequestState } from "../../../packages/contracts/src/index.ts";
import { spawnGit } from "./worktrees.ts";
import { prepareStateDirectory } from "./state.ts";
import { commitId, githubChecks, githubCommit, gitlabChecks, record, type Pipeline, type Raw } from "./request-checks.ts";

type Problem = Extract<RequestState, { state: "unavailable" }>["reason"];
export type Request = Omit<LaneRequest, "different"> & { sha: string; checksSha?: string };
type Candidate = Request & { commit?: Raw };
export type Answer = { request?: Request; problem?: Problem; account?: string; retryAt?: number; pipeline?: Pipeline };
export type Destination = { host: "github" | "gitlab"; web: string };
const unknown = "Merge state not known yet";
const githubWords = { DIRTY: "Conflicts", BLOCKED: "Blocked", BEHIND: "Branch is behind", UNSTABLE: "Checks have not passed" } as const;
const gitlabWords = { mergeable: "Can merge", conflict: "Conflicts", ci_still_running: "Waiting for checks", ci_must_pass: "Checks have not passed",
  status_checks_must_pass: "Checks have not passed", not_approved: "Needs approval", need_rebase: "Branch is behind",
  blocked_status: "Blocked", merge_request_blocked: "Blocked", discussions_not_resolved: "Blocked",
  security_policy_violations: "Blocked", requested_changes: "Blocked", locked_paths: "Blocked",
  jira_association_missing: "Blocked", locked_lfs_files: "Blocked" } as const;

export function parseRequest(row: Raw, github: boolean, web: string): Candidate | undefined {
  const number = github ? row.number : row.iid;
  const sha = github ? row.headRefOid : row.sha;
  const draft = github ? row.isDraft : row.draft;
  const state = typeof row.state === "string" && row.state.toUpperCase();
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
      !commitId(sha) || typeof draft !== "boolean") return;
  const status = state === "MERGED" ? "Merged" : state === "CLOSED" ? "Closed" :
    state === (github ? "OPEN" : "OPENED") ? draft ? "Draft" : "Open" : undefined;
  if (!status) return;
  const mergeStatus = row.mergeStateStatus;
  const merge = !github ? gitlabWords[row.detailed_merge_status as keyof typeof gitlabWords] ?? unknown :
    mergeStatus === "UNKNOWN" || (row.mergeable !== "MERGEABLE" && row.mergeable !== "CONFLICTING") ? unknown :
    row.mergeable === "CONFLICTING" ? "Conflicts" :
    (mergeStatus === "CLEAN" || mergeStatus === "HAS_HOOKS") && row.mergeable === "MERGEABLE" ? "Can merge" :
    githubWords[mergeStatus as keyof typeof githubWords] ?? unknown;
  const commits = record(row.commits)?.nodes;
  const commit = github && Array.isArray(commits) ? record(record(commits[0])?.commit) : undefined;
  return { number, sha, state: status, url: web + (github ? "/pull/" : "/-/merge_requests/") + number,
    merge: status === "Open" ? typeof merge === "string" ? merge : unknown : undefined, ...(commit && { commit }) };
}

const isOpen = (item: Request) => item.state === "Open" || item.state === "Draft";
function choose(nodes: unknown[], github: boolean, web: string, branch: string) {
  const candidates: Candidate[] = [];
  for (const node of nodes) {
    const row = record(node);
    if (row && !github && row.source_project_id == null) continue;
    if (!row || (github ? typeof row.isCrossRepository !== "boolean" : !Number.isSafeInteger(row.source_project_id) ||
        !Number.isSafeInteger(row.target_project_id) || !Number.isSafeInteger(row.project_id) || typeof row.source_branch !== "string")) return;
    if (github ? row.isCrossRepository : row.source_branch !== branch || row.source_project_id !== row.target_project_id ||
        row.target_project_id !== row.project_id) continue;
    const item = parseRequest(row, github, web);
    if (!item) return;
    candidates.push(item);
  }
  return { open: candidates.find(isOpen), newest: candidates[0] };
}

function decode(result: Awaited<ReturnType<typeof spawnGit>>) {
  const response = /^HTTP\/\S+ (\d{3})(?:[ \t]|\r?$)/mu.exec(result.stdout);
  const payload = result.stdout.slice(response?.index ?? 0);
  const split = /\r?\n\r?\n/u.exec(payload);
  const head = response && split ? payload.slice(0, split.index) : "";
  const status = Number(response?.[1]);
  const header = (name: string) => new RegExp("^" + name + ":[ \\t]*([^\\r\\n]*)", "imu").exec(head)?.[1]?.trim();
  let body: unknown;
  try { body = JSON.parse(response && split ? payload.slice(split.index + split[0].length) : payload); } catch {}
  const message = result.stderr + (typeof record(body)?.message === "string" ? record(body)?.message : "");
  const time = header("retry-after");
  const remaining = header("x-ratelimit-remaining");
  const reset = (remaining ?? header("ratelimit-remaining")) === "0"
    ? Number(header("x-ratelimit-reset") ?? header("ratelimit-reset")) * 1000 : NaN;
  const retryAt = time ? /^\d+$/u.test(time) ? Date.now() + Number(time) * 1000 : Date.parse(time) : reset;
  const errors = record(body)?.errors;
  const graphqlErrors = Array.isArray(errors) ? errors.map(record) : [];
  const secondary = /secondary rate limit/iu.test(message) || graphqlErrors.some((error) => typeof error?.message === "string" && /secondary rate limit/iu.test(error.message));
  const graphqlLimited = secondary || (remaining === "0" && graphqlErrors.length > 0) || graphqlErrors.some((error) =>
    error?.type === "RATE_LIMITED" || error?.type === "RATE_LIMIT" || error?.code === "graphql_rate_limit" ||
    record(error?.extensions)?.code === "graphql_rate_limit");
  const noGraphqlData = status === 200 && !graphqlLimited && graphqlErrors.length > 0 && record(body)?.data == null;
  const noStatus = !Number.isFinite(status);
  const problem: Problem | undefined = status === 429 || graphqlLimited || status === 403 && (Number.isFinite(retryAt) || /rate limit/iu.test(message)) ? "limited" :
    status === 401 || noStatus && (result.code === 4 || /not (?:logged in|authenticated)|unauthenticated|no account|auth login|no token/iu.test(message)) ? "login" :
    status === 403 || status === 404 ? "access" :
    noStatus && (/connect|timed out|resolve host|network|no such host/iu.test(message) || result.timedOut) ? "offline" :
    status >= 400 || result.tooLarge || !body || noGraphqlData ? "error" : undefined;
  return { body, status, problem, graphqlLimited, retryAt: Number.isFinite(retryAt) && Math.abs(retryAt) <= 8.64e15 ? retryAt : secondary ? Date.now() + 60_000 : undefined,
    next: header("x-next-page"), code: result.code, retryWithoutChecks: result.tooLarge || status === 502 || status === 504 || noGraphqlData };
}

export type Call = (argv: string[]) => Promise<ReturnType<typeof decode>>;
async function githubRequests(call: Call, web: string, path: string, branches: string[], answers: Map<string, Answer>) {
  const [owner, repo] = path.split("/");
  const selected = new Map<string, Raw>();
  let pending = branches.map((branch) => ({ branch, cursor: undefined as string | undefined, newest: undefined as Candidate | undefined }));
  while (pending.length) {
    const declarations = pending.map((_, i) => `$b${i}:String!,$c${i}:String`).join(",");
    const fields = pending.map((_, i) => `b${i}:pullRequests(headRefName:$b${i},after:$c${i},first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number state isDraft headRefOid isCrossRepository mergeable mergeStateStatus ${githubCommit}}pageInfo{hasNextPage endCursor}}`).join(" ");
    const variables = pending.flatMap(({ branch, cursor }, i) => ["-f", `b${i}=${branch}`, ...(cursor ? ["-f", `c${i}=${cursor}`] : [])]);
    const query = `query=query($owner:String!,$repo:String!,${declarations}){viewer{login}repository(owner:$owner,name:$repo){${fields}}}`;
    const fetchPage = (fieldQuery: string) => call(["graphql", "--method", "POST", "-f", fieldQuery, "-f", "owner=" + owner, "-f", "repo=" + repo, ...variables]);
    let response = await fetchPage(query);
    if (response.retryWithoutChecks && response.problem === "error" && !response.graphqlLimited) response = await fetchPage(query.replaceAll(" " + githubCommit, ""));
    const data = record(record(response.body)?.data);
    const login = record(data?.viewer)?.login;
    const account = typeof login === "string" && GITHUB_ACCOUNT.test(login) ? login : undefined;
    const next: typeof pending = [];
    pending.forEach(({ branch, cursor, newest }, i) => {
      const page = record(record(data?.repository)?.["b" + i]);
      const info = record(page?.pageInfo);
      if (!response.problem && !response.graphqlLimited && Array.isArray(page?.nodes) && typeof info?.hasNextPage === "boolean") {
        const found = choose(page.nodes, true, web, branch);
        if (found && (found.open || !info.hasNextPage)) {
          const choice = found.open ?? newest ?? found.newest;
          if (!choice) return void answers.set(branch, { request: undefined });
          const { commit, ...request } = choice;
          if (found.open && commit) selected.set(branch, commit);
          return void answers.set(branch, { request });
        }
        if (found && typeof info.endCursor === "string" && info.endCursor && info.endCursor !== cursor && info.endCursor.length <= 512)
          return void next.push({ branch, cursor: info.endCursor, newest: newest ?? found.newest });
      }
      answers.set(branch, { problem: response.problem ?? (response.graphqlLimited ? "limited" : data?.repository === null ? "access" : "error"),
        account, retryAt: response.retryAt });
    });
    pending = next;
  }
  if (![...answers.values()].some(({ problem }) => problem === "limited" || problem === "login")) await githubChecks(call, selected, answers);
}

async function gitlabRequests(call: Call, web: string, path: string, branches: string[], answers: Map<string, Answer>, previous?: ReadonlyMap<string, Pipeline>) {
  const project = `projects/${encodeURIComponent(path)}`;
  let failure: Answer | undefined;
  for (const branch of branches) {
    let newest: Request | undefined;
    for (let page = 1; !failure;) {
      const endpoint = `${project}/merge_requests?scope=all&source_branch=${encodeURIComponent(branch)}&order_by=created_at&sort=desc&per_page=30&page=${page}`;
      const { problem, body, retryAt, next, code } = await call(["--method", "GET", endpoint]);
      if (problem || code || !Array.isArray(body)) { failure = { problem: problem ?? "error", retryAt }; break; }
      const found = choose(body, false, web, branch);
      if (!found) { answers.set(branch, { problem: "error" }); break; }
      newest ??= found.newest;
      const following = next && /^\d+$/u.test(next) ? Number(next) : 0;
      if (found.open || !Number.isSafeInteger(following) || following <= page) { answers.set(branch, { request: found.open ?? newest }); break; }
      page = following;
    }
    if (failure) answers.set(branch, failure);
  }
  if (failure) return;
  // Optional checks must not use the time needed to read the other requests.
  for (const [branch, { request }] of answers) if (request && isOpen(request)) {
    const checked = await gitlabChecks(call, project, request, previous?.get(branch));
    answers.set(branch, checked);
    if (checked.problem) break;
  }
}

export function requestCli({ host, web }: Destination, directory: string, source: NodeJS.ProcessEnv, safe?: (command: string) => boolean) {
  const url = new URL(web);
  const env = { HOME: source.HOME ?? "", USER: source.USER ?? "", PATH: (source.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter),
    GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GLAB_NO_PROMPT: "1", GLAB_CHECK_UPDATE: "false" };
  const command = env.PATH && Bun.which(host === "github" ? "gh" : "glab", { PATH: env.PATH });
  if (!command || safe?.(command) === false) return;
  const cwd = join(directory, "request-cli");
  const invoke = (argv: string[], signal: AbortSignal, credential?: string) => spawnGit(cwd, argv,
    { ...env, ...(credential && (host === "github" ? { GH_TOKEN: credential } : { GITLAB_TOKEN: credential, GITLAB_HOST: url.host })) }, 15_000, signal, undefined, "SIGKILL", 512 * 1024,
    { detached: true, keepPrefix: false, command });
  return {
    call: async (argv: string[], signal: AbortSignal, credential?: string) =>
      decode(await invoke(["api", "--hostname", url.host, "--include", ...argv], signal, credential)),
    async token(signal: AbortSignal) {
      const result = await invoke(["auth", "token", "--hostname", "github.com"], signal);
      const value = result.stdout.trim();
      return result.code === 0 && !result.tooLarge && /^[\w-]{8,512}$/u.test(value) ? value : undefined;
    },
    async prepare() {
      await prepareStateDirectory(cwd);
      if ((await readdir(cwd)).length) throw new Error("Request CLI directory is not empty");
    },
  };
}

export async function readRequests(destination: Destination, branches: string[], directory: string, source: NodeJS.ProcessEnv, signal: AbortSignal,
  previous?: ReadonlyMap<string, Pipeline>) {
  const { host, web } = destination;
  const cli = requestCli(destination, directory, source);
  if (!cli) return new Map<string, Answer>(branches.map((branch) => [branch, { problem: "missing" }]));
  const stop = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  const call: Call = (argv) => cli.call(argv, stop);
  const answers = new Map<string, Answer>();
  try {
    await cli.prepare();
    await (host === "github" ? githubRequests : gitlabRequests)(call, web, new URL(web).pathname.slice(1), branches, answers, previous);
  } catch {
    for (const branch of branches) if (!answers.has(branch)) answers.set(branch, { problem: "error" });
  }
  return answers;
}
