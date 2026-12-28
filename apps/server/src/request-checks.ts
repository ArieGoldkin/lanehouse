import { isRequestCheckLink, type LaneRequest } from "../../../packages/contracts/src/index.ts";
import type { Answer, Call, Request } from "./request-hosts.ts";
import { visibleName } from "./worktrees.ts";

type Checks = NonNullable<LaneRequest["checks"]>;
export type Raw = Record<string, unknown>;
export const record = (value: unknown): Raw | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : undefined;
export const commitId = (value: unknown): value is string => typeof value === "string" && /^[a-f\d]{40}$/u.test(value);
export type Pipeline = { id: number; sha: string; status: string; checks: Checks };

const states = {
  SUCCESS: "passed", FAILURE: "failed", FAILED: "failed", ERROR: "failed", TIMED_OUT: "failed", ACTION_REQUIRED: "failed", STARTUP_FAILURE: "failed",
  CANCELLED: "cancelled", CANCELED: "cancelled", STALE: "cancelled", SKIPPED: "ignored", NEUTRAL: "ignored",
  PENDING: "running", QUEUED: "running", EXPECTED: "running", IN_PROGRESS: "running", REQUESTED: "running",
  RUNNING: "running", CREATED: "running", PREPARING: "running", SCHEDULED: "running", CANCELING: "running",
  WAITING_FOR_RESOURCE: "running", WAITING_FOR_CALLBACK: "running", WAITING: "waiting", MANUAL: "waiting", BLOCKED: "waiting",
} as const;

function check(row: Raw, github: boolean, blocked: boolean) {
  const context = row.__typename === "StatusContext";
  const name = context ? row.context : row.name;
  const word = context ? row.state : github ? row.conclusion ?? row.status : typeof row.status === "string" ? row.status.toUpperCase() : undefined;
  if (typeof name !== "string" || !name || typeof word !== "string" || !Object.hasOwn(states, word)) return;
  const state = blocked && word === "CREATED" ? "waiting" : row.allow_failure === true && word === "FAILED" ? "ignored" : states[word as keyof typeof states];
  const suite = record(row.checkSuite);
  const workflow = record(suite?.workflowRun);
  const group = context ? "status" : github ? record(workflow?.workflow)?.id ?? suite?.id ?? "check" : row.stage;
  const date = row.startedAt ?? row.createdAt ?? row.completedAt;
  const started = typeof date === "string" ? Date.parse(date) || 0 : 0;
  const order = typeof row.id === "number" ? row.id :
    typeof workflow?.runNumber === "number" ? workflow.runNumber * 1000 + (typeof workflow.runAttempt === "number" ? workflow.runAttempt : 0) : started;
  return { name, state, order, identity: JSON.stringify([group, workflow?.event, name]), link: row.detailsUrl ?? row.targetUrl ?? row.web_url };
}

function summarize(rows: unknown[], url: string, github: boolean, blocked = false): Checks {
  const counts: Checks = { passed: 0, failed: 0, running: 0, waiting: 0, cancelled: 0, failures: [] };
  const latest = new Map<string, NonNullable<ReturnType<typeof check>>[]>();
  for (const row of rows) {
    const item = check(record(row) ?? {}, github, blocked);
    if (!item) { counts.incomplete = true; continue; }
    const previous = latest.get(item.identity);
    if (!previous || item.order > previous[0]!.order) latest.set(item.identity, [item]);
    else if (github && item.order === previous[0]!.order) previous.push(item);
  }
  for (const { name, state, link } of [...latest.values()].flat()) {
    if (state === "ignored") continue;
    counts[state]++;
    if (state === "failed" && counts.failures.length < 10) {
      const short = [...name];
      counts.failures.push({ name: visibleName(short.length > 80 ? short.slice(0, 79).join("") + "…" : name),
        ...(typeof link === "string" && isRequestCheckLink(link, url) && { url: link }) });
    }
  }
  return counts;
}

const present = (checks: Checks) => checks.incomplete || checks.passed || checks.failed || checks.running || checks.waiting || checks.cancelled ? checks : undefined;
function checkProblem({ problem, graphqlLimited, retryAt }: Awaited<ReturnType<Call>>): Answer | undefined {
  if (problem === "login") return { problem };
  if (problem === "limited" || graphqlLimited) return { problem: "limited", retryAt };
}

const rollup = (after = "") => `statusCheckRollup{contexts(first:50${after}){nodes{__typename ... on CheckRun{name status conclusion detailsUrl
  startedAt completedAt checkSuite{id workflowRun{event runNumber runAttempt workflow{id}}}} ... on StatusContext{context state targetUrl createdAt}}
  pageInfo{hasNextPage endCursor}}}`;
export const githubCommit = `commits(last:1){nodes{commit{id oid ${rollup()}}}}`;
type CommitChecks = { branch: string; request: Request; sha: string; id: unknown; rows: unknown[]; seen: Set<string> };

function githubPage(item: CommitChecks, commit: Raw | undefined) {
  const contexts = record(record(commit?.statusCheckRollup)?.contexts);
  const page = record(contexts?.pageInfo);
  if (commit?.oid !== item.sha || !Array.isArray(contexts?.nodes) || typeof page?.hasNextPage !== "boolean") return;
  item.rows.push(...contexts.nodes);
  if (!page.hasNextPage) {
    const checks = present(summarize(item.rows, item.request.url, true));
    if (checks) Object.assign(item.request, { checks, checksSha: item.sha });
    return;
  }
  const cursor = page.endCursor;
  if (typeof item.id !== "string" || !item.id || typeof cursor !== "string" || !cursor || cursor.length > 512 || item.seen.has(cursor)) return;
  item.seen.add(cursor);
  return { item, id: item.id, cursor };
}

export async function githubChecks(call: Call, selected: Map<string, Raw>, answers: Map<string, Answer>) {
  let pending = [...selected].flatMap(([branch, commit]) => {
    const request = answers.get(branch)?.request;
    if (!request || !commitId(commit.oid)) return [];
    return githubPage({ branch, request, sha: commit.oid, id: commit.id, rows: [], seen: new Set() }, commit) ?? [];
  });
  while (pending.length) {
    const declarations = pending.map((_, i) => `$id${i}:ID!,$cursor${i}:String!`).join(",");
    const fields = pending.map((_, i) => `p${i}:node(id:$id${i}){... on Commit{oid ${rollup(`,after:$cursor${i}`)}}}`).join(" ");
    const variables = pending.flatMap(({ id, cursor }, i) => ["-f", `id${i}=${id}`, "-f", `cursor${i}=${cursor}`]);
    const response = await call(["graphql", "--method", "POST", "-f", `query=query(${declarations}){${fields}}`, ...variables]);
    const problem = checkProblem(response);
    if (problem) {
      for (const { item } of pending) answers.set(item.branch, problem);
      return;
    }
    if (response.problem) return;
    const data = record(record(response.body)?.data);
    pending = pending.flatMap(({ item }, i) => githubPage(item, record(data?.["p" + i])) ?? []);
  }
}

export async function gitlabChecks(call: Call, project: string, request: Request, previous?: Pipeline, raw?: Raw): Promise<Answer> {
  const get = (endpoint: string) => call(["--method", "GET", project + endpoint]);
  const detail = raw ? undefined : await get("/merge_requests/" + request.number);
  const detailProblem = detail && checkProblem(detail);
  if (detailProblem) return detailProblem;
  const pipeline = record((raw ?? record(detail?.body))?.head_pipeline);
  const { id, sha, status } = pipeline ?? {};
  if (detail?.problem || detail?.code || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      !commitId(sha) || typeof status !== "string") return { request };
  if (previous?.id === id && previous.sha === sha && previous.status === status && !previous.checks.running && !previous.checks.incomplete &&
      ["success", "failed", "canceled", "skipped", "manual", "blocked"].includes(status)) {
    const checks = present(previous.checks);
    return { request: checks ? { ...request, checks, checksSha: sha } : request, pipeline: previous };
  }
  const rows: unknown[] = [];
  for (let page = 1;;) {
    const jobs = await get(`/pipelines/${id}/jobs?per_page=100&page=${page}`);
    const jobsProblem = checkProblem(jobs);
    if (jobsProblem) return jobsProblem;
    if (jobs.problem || jobs.code || !Array.isArray(jobs.body)) return { request };
    if (raw && (jobs.status !== 200 || jobs.body.some((value) => {
      const job = record(value), run = record(job?.pipeline);
      return (job?.web_url !== undefined && (typeof job.web_url !== "string" || !isRequestCheckLink(job.web_url, request.url))) ||
        (run?.id !== undefined && run.id !== id) || (run?.sha !== undefined && run.sha !== sha) ||
        (run?.project_id !== undefined && run.project_id !== raw.target_project_id);
    }))) return { request };
    rows.push(...jobs.body);
    if (!jobs.next) break;
    const next = /^\d+$/u.test(jobs.next) ? Number(jobs.next) : 0;
    if (!Number.isSafeInteger(next) || next <= page) return { request };
    page = next;
  }
  const checks = summarize(rows, request.url, false, status === "manual" || status === "blocked");
  const word = status.toUpperCase();
  const state = Object.hasOwn(states, word) ? states[word as keyof typeof states] : undefined;
  if (pipeline?.source === "external" && status === "success" && rows.length === 0) checks.passed = 1;
  if (state === "failed" && !checks.failed) {
    const link = pipeline?.web_url;
    checks.failed = 1;
    checks.failures.push({ name: "Pipeline", ...(typeof link === "string" && isRequestCheckLink(link, request.url) && { url: link }) });
  }
  if (state === "running" || state === "waiting" || state === "cancelled") checks[state] ||= 1;
  if (!raw && state !== "running" && state !== "waiting") checks.running = 0;
  if (state === "ignored") checks.passed = 0;
  if (!state) checks.incomplete = true;
  const summary = present(checks);
  return { request: summary ? { ...request, checks: summary, checksSha: sha } : request,
    pipeline: { id, sha, status, checks } };
}
