import { GITHUB_ACCOUNT, isRequestCheckLink, type MergeResponse } from "../../../packages/contracts/src/index.ts";
import { commitId, record, type Raw } from "./request-checks.ts";
import { parseRequest, type Call } from "./request-hosts.ts";

type Preview = Extract<MergeResponse, { state: "preview" }>;
const methods = { merge: ["merge", "merge-squash"], rebase_merge: ["semi-linear", "semi-linear-squash"], ff: ["ff", "ff-squash"] } as const;
const get = (call: Call, path: string) => call(["--method", "GET", path]);
const sameWeb = (value: unknown, web: string) => typeof value === "string" && value.toLowerCase() === web.toLowerCase();
const belongs = (raw: Raw | undefined, id: number, iid: number, url: string) => raw?.iid === iid &&
  raw.source_project_id === id && raw.target_project_id === id && (raw.project_id === undefined || raw.project_id === id) &&
  (raw.web_url === undefined || sameWeb(raw.web_url, url));

export async function gitlabAccount(call: Call, web: string) {
  const result = await get(call, "user");
  const { username: name, web_url: url } = record(result.body) ?? {};
  return { problem: result.problem, account: !result.code && result.status === 200 && typeof name === "string" && GITHUB_ACCOUNT.test(name) &&
    (url === undefined || typeof url === "string" && isRequestCheckLink(url, web)) ? name : "" };
}

export async function readGitLab(call: Call, web: string, iid: number) {
  const project = await get(call, "projects/" + encodeURIComponent(new URL(web).pathname.slice(1)));
  const settings = record(project.body);
  const projectId = Number.isSafeInteger(settings?.id) && Number(settings?.id) > 0 ? Number(settings?.id) : undefined;
  const mr = projectId && sameWeb(settings?.web_url, web) && !project.code && project.status === 200
    ? await get(call, "projects/" + projectId + "/merge_requests/" + iid) : undefined;
  const raw = record(mr?.body);
  const pipeline = record(raw?.head_pipeline);
  const repositoryMoved = !mr || !belongs(raw, projectId!, iid, web + "/-/merge_requests/" + iid) || (pipeline?.project_id !== undefined && pipeline.project_id !== projectId) ||
    (pipeline?.web_url !== undefined && (typeof pipeline.web_url !== "string" || !isRequestCheckLink(pipeline.web_url, web)));
  const user = await gitlabAccount(call, web);
  const name = settings?.merge_method;
  const squash = raw?.squash_on_merge;
  const method = typeof name === "string" && Object.hasOwn(methods, name) && typeof squash === "boolean" ? methods[name as keyof typeof methods][+squash]! : "";
  return { raw, row: raw && parseRequest(raw, false, web), account: user.account, method, projectId,
    train: settings?.merge_trains_enabled === true, permission: record(raw?.user)?.can_merge === true ? "WRITE" : undefined,
    repositoryMoved, problem: project.problem ?? mr?.problem ?? user.problem ?? (mr && (mr.code || mr.status !== 200) ? "error" as const : undefined) };
}

const refusals: Record<string, string> = { draft_status: "This request is a draft.", conflict: "The request has conflicts.",
  not_approved: "The request needs approval.", discussions_not_resolved: "The request has unresolved discussions.",
  ci_still_running: "The pipeline is still running.", ci_must_pass: "Not all checks have passed.",
  status_checks_must_pass: "Not all checks have passed.", need_rebase: "The request needs a rebase.", requested_changes: "Changes requested." };
export const gitlabActorMatches = (raw: Raw, account: string) => (record(raw.merge_user)?.username ?? account) === account;
export const gitlabCommit = (raw: Raw, method?: Preview["method"]) => commitId(raw.merge_commit_sha) ? raw.merge_commit_sha :
  raw.squash_commit_sha ?? (raw.merge_commit_sha == null && method === "ff" ? raw.sha : undefined);
export function gitlabBlock(raw: Raw, train = false, account?: string) {
  if (raw.state === "merged") { const sha = gitlabCommit(raw); return commitId(sha) ? "Already merged as " + sha.slice(0, 8) + "." : "Already merged."; }
  if (raw.state === "closed") return "This request is closed.";
  if (raw.draft === true) return refusals.draft_status;
  if (train || raw.merge_when_pipeline_succeeds === true) return "Use GitLab to manage this request's merge train or auto-merge.";
  if (account && record(raw.user)?.can_merge !== true) return account + " may not merge here.";
  const word = raw.detailed_merge_status;
  if (word === "mergeable") return;
  if (["approvals_syncing", "checking", "preparing", "unchecked"].includes(String(word))) return "GitLab is still checking this request. Try again in a moment.";
  return typeof word === "string" && Object.hasOwn(refusals, word) ? refusals[word] : "GitLab blocks this merge.";
}

export async function submitGitLab(call: Call, project: number, shown: Preview, branch: string, newHead: string): Promise<MergeResponse> {
  const path = "projects/" + project + "/merge_requests/" + shown.number;
  const accepted = await call(["--method", "PUT", path + "/merge", "-f", "sha=" + shown.commit, "-F", "squash=" + shown.method.endsWith("-squash")]);
  const refused = (detail: string): MergeResponse => ({ state: "refused", detail, url: shown.url });
  const message = record(accepted.body)?.message;
  if (accepted.status === 409 && typeof message === "string" && /^SHA does not match HEAD of source branch(?:: [a-f0-9]{40})?$/u.test(message)) return refused(newHead);
  if (accepted.status === 405 || accepted.status === 409) {
    const response = await get(call, path);
    const raw = record(response.body);
    if (response.status !== 200 || response.code || raw?.source_branch !== branch || !belongs(raw, project, shown.number, shown.url)) return refused("GitLab blocks this merge.");
    return refused(raw.state === "opened" && commitId(raw.sha) && raw.sha !== shown.commit ? newHead : gitlabBlock(raw, false, shown.account) ?? "GitLab blocks this merge.");
  }
  if (accepted.status === 401 || accepted.status === 403) return refused(shown.account + " may not merge here.");
  if (accepted.status >= 400 && accepted.status < 500) return refused(accepted.problem === "limited" ? "GitLab is limiting requests. Try again later." : "GitLab blocks this merge.");
  const raw = record(accepted.body);
  if (accepted.status === 200 && !accepted.code && raw?.state === "merged" && raw.sha === shown.commit && raw.target_branch === shown.target &&
      raw.source_branch === branch && belongs(raw, project, shown.number, shown.url) && gitlabActorMatches(raw, shown.account)) {
    const commit = gitlabCommit(raw, shown.method);
    if (commitId(commit)) return { state: "merged", commit };
  }
  return { state: "unknown" };
}
