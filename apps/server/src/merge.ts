import { GITHUB_ACCOUNT, greenChecks, type MergeRequest, type MergeResponse, type Worktree } from "../../../packages/contracts/src/index.ts";
import { mergeCheckout, PushRefusal } from "./push.ts";
import { commitId, githubChecks, githubCommit, record, type Raw } from "./request-checks.ts";
import { parseRequest, requestCli, type Answer, type Call } from "./request-hosts.ts";

type Checkout = NonNullable<Awaited<ReturnType<typeof mergeCheckout>>>;
type Preview = Extract<MergeResponse, { state: "preview" }>;
type Lane = { worktree: Worktree; root: string; turn: string };
type Context = { session: string; lane: () => Lane | undefined; gone: AbortSignal; stopping: AbortSignal; refresh: (web?: string) => void };
type Slot = { session: string; laneId: string; worktreeId: string; turn: string; shown: Preview; expires: number;
  address: string; branch: string; version: string; credential?: string };
type Operation = { lane: Lane; slot?: Slot; credential?: string; stop: AbortSignal };
const again = "Open the window again to confirm.";
const newHead = "The request has a new commit. Nothing was merged. " + again;
const refused = (detail: string, url?: string): MergeResponse => ({ state: "refused", detail, ...(url && { url }) });
const alreadyMerged = (oid: unknown, url: string) => refused(commitId(oid) ? "Already merged as " + oid.slice(0, 8) + "." : "Already merged.", url);
const unknown: MergeResponse = { state: "unknown" };
const clean = (value: unknown, credential: string, limit = 240) => typeof value === "string"
  ? value.replaceAll(credential, "[redacted]").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�").slice(0, limit) : "";
const canWrite = (permission: unknown) => ["WRITE", "MAINTAIN", "ADMIN"].includes(String(permission));
const query = "query LanehouseMerge($owner:String!,$repo:String!,$number:Int!){viewer{login}repository(owner:$owner,name:$repo,followRenames:false){" +
  "nameWithOwner viewerPermission viewerDefaultMergeMethod pullRequest(number:$number){number state isDraft isCrossRepository headRefName headRefOid " +
  "title baseRefName mergeable mergeStateStatus reviewDecision isMergeQueueEnabled stack{id} mergeCommit{oid} " +
  githubCommit.replace("{id oid", "{id oid messageHeadline") + "}}}";

async function read(call: Call, local: Checkout, number: number) {
  const [owner, repo] = new URL(local.web).pathname.slice(1).split("/");
  const response = await call(["graphql", "--method", "POST", "-f", "query=" + query,
    "-f", "owner=" + owner, "-f", "repo=" + repo, "-F", "number=" + number]);
  const data = record(record(response.body)?.data);
  const repository = record(data?.repository);
  const raw = record(repository?.pullRequest);
  const account = record(data?.viewer)?.login;
  const row = raw && parseRequest(raw, true, local.web);
  const repositoryMoved = typeof repository?.nameWithOwner !== "string" || repository.nameWithOwner.toLowerCase() !== (owner + "/" + repo).toLowerCase();
  const errors = record(response.body)?.errors;
  const denied = !repository && Array.isArray(errors) && errors.some((error) => ["NOT_FOUND", "FORBIDDEN"].includes(String(record(error)?.type)));
  return { raw, row: row?.number === number ? row : undefined, account: typeof account === "string" && GITHUB_ACCOUNT.test(account) ? account : "",
    method: typeof repository?.viewerDefaultMergeMethod === "string" ? repository.viewerDefaultMergeMethod.toLowerCase() : "",
    permission: repository?.viewerPermission, repositoryMoved, problem: denied ? "access" : response.problem ?? (errors ? "error" : undefined) };
}

function blocked(raw: Raw, row: NonNullable<Awaited<ReturnType<typeof read>>["row"]>) {
  if (row.state === "Draft") return "This request is a draft.";
  if (raw.isMergeQueueEnabled === true) return "This branch uses a merge queue. Add the request on GitHub.";
  if (raw.stack != null) return "This request is in a stack. Open it on GitHub.";
  if (raw.mergeStateStatus === "HAS_HOOKS") return "This request must be merged on GitHub.";
  if (raw.mergeStateStatus === "UNSTABLE") return "Not all checks have passed.";
  if (raw.mergeStateStatus === "UNKNOWN" || (raw.mergeStateStatus === "CLEAN" && raw.mergeable === "UNKNOWN")) {
    return "GitHub is still checking this request. Try again in a moment.";
  }
  if (raw.isMergeQueueEnabled !== false || raw.stack !== null || raw.mergeStateStatus !== "CLEAN" || raw.mergeable !== "MERGEABLE") {
    const reason = raw.reviewDecision === "REVIEW_REQUIRED" ? "Needs approval" :
      raw.reviewDecision === "CHANGES_REQUESTED" ? "Changes requested" : row.merge;
    return "GitHub blocks this merge" + (reason && !["Can merge", "Merge state not known yet"].includes(reason) ? ": " + reason : "") + ".";
  }
}

async function submit(endpoint: string, shown: Preview, call: Call, credential: string, stop: AbortSignal): Promise<MergeResponse> {
  const gate = await call([endpoint, "--method", "PUT", "-f", "sha=" + shown.commit, "-f", "merge_method=" + shown.method,
    "-f", "merge_action=direct_merge", "-F", "bypass_rules=false"]);
  if (gate.status === 404) return refused("GitHub merge-async is unavailable. Open the request on GitHub.", shown.url);
  if (gate.problem === "limited") return refused("GitHub is limiting requests. Try again later.", shown.url);
  if (gate.problem === "login") return refused("Sign in to GitHub with gh auth login.", shown.url);
  const body = record(gate.body);
  if (gate.status >= 400 && gate.status < 500 && gate.status !== 409) {
    const reason = clean(record(body?.details)?.message, credential) || clean(body?.message, credential);
    if (gate.status === 400 && reason === "Pull request head branch was modified.") return refused(newHead, shown.url);
    return refused("GitHub blocks this merge" + (reason ? ": " + reason : "."), shown.url);
  }
  const details = record(body?.details);
  if (gate.status === 200 && body?.status === "merged") return alreadyMerged(details?.sha, shown.url);
  if (gate.status === 200 && body?.status === "enqueued") return refused("Check the merge queue on GitHub.", shown.url);
  const uuid = details?.uuid ?? body?.uuid;
  if (gate.status !== 202 || typeof uuid !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(uuid)) return unknown;
  while (!stop.aborted) {
    const poll = await call([endpoint + "/" + uuid, "--method", "GET"]);
    if (poll.problem === "limited") return unknown;
    const result = record(poll.body);
    const detail = record(result?.details);
    if (poll.status === 200 && result?.status === "merged" && commitId(detail?.sha)) return { state: "merged", commit: detail.sha };
    if (poll.status === 200 && result?.status === "failed") {
      const reason = clean(detail?.message, credential);
      return refused("GitHub blocks this merge" + (reason ? ": " + reason : "."), shown.url);
    }
    if (poll.status === 200 && result?.status === "enqueued") return refused("Check the merge queue on GitHub.", shown.url);
    await Bun.sleep(1000);
  }
  return unknown;
}

export class RequestMerges {
  private readonly slots = new Map<string, Slot>();
  private readonly merging = new Set<string>();

  expire(hasSession: (session: string) => boolean) {
    for (const [id, slot] of this.slots) if (slot.expires <= performance.now() || !hasSession(slot.session)) this.slots.delete(id);
  }

  async run(frame: MergeRequest, context: Context, directory: string, env: NodeJS.ProcessEnv): Promise<MergeResponse> {
    const slot = frame.action === "preview" ? undefined : this.slots.get(frame.previewId);
    if (frame.action !== "preview" && (!slot || slot.session !== context.session || slot.laneId !== frame.laneId ||
        slot.worktreeId !== frame.worktreeId || slot.expires <= performance.now() || slot.shown.commit !== frame.commit ||
        slot.shown.number !== frame.number || (frame.action === "confirm") !== !!slot.credential)) {
      return frame.action === "check" ? { state: "unknown", lost: true } : refused(again);
    }
    const lane = context.lane();
    if (!lane) return frame.action === "check" ? unknown : refused("The page signed out or the lane worked again. " + again);
    if (slot && frame.action === "confirm" && slot.turn !== lane.turn) return refused("The lane worked again. " + again);
    const key = frame.action === "confirm" && slot?.shown.url.toLowerCase();
    if (key && this.merging.has(key)) return refused("A merge is already running for this request.", slot?.shown.url);
    const credential = slot?.credential;
    if (slot && frame.action === "confirm") delete slot.credential;
    const stop = AbortSignal.any([context.gone, context.stopping, AbortSignal.timeout(45_000)]);
    if (key) this.merging.add(key);
    let result: MergeResponse | undefined;
    try {
      result = await this.resolve(frame, context, { lane, slot, credential, stop }, directory, env);
      return result;
    } catch (error) {
      if (frame.action === "check") return unknown;
      const detail = error instanceof PushRefusal ? error.message : "Could not safely verify the request or its Git login.";
      return refused(credential ? clean(detail, credential, 512) : detail.slice(0, 512));
    }
    finally {
      if (key) { this.merging.delete(key); context.refresh(result?.state === "merged" && slot ? "https://" + slot.shown.repository : undefined); }
    }
  }

  private async resolve(frame: MergeRequest, context: Context, operation: Operation, directory: string, env: NodeJS.ProcessEnv): Promise<MergeResponse> {
    const { lane, slot, credential, stop } = operation;
    const checkout = () => mergeCheckout(lane.worktree, lane.root, directory, env, stop);
    const local = await checkout();
    if (!local) return frame.action === "check" ? unknown : refused("Could not verify the lane's GitHub request.");
    const url = local.web + "/pull/" + frame.number;
    const unreadable = (detail: string) => frame.action === "check" ? unknown : refused(detail, url);
    if (slot && (slot.address !== local.address || slot.branch !== local.branch)) {
      return frame.action === "check" ? unknown : refused("The Git address or branch changed. " + again, slot.shown.url);
    }
    if (slot && frame.action === "confirm" && slot.version !== local.version) return refused("The Git login changed. " + again, url);
    const cli = requestCli(local, directory, { ...env, PATH: local.path }, local.safe);
    if (!cli) return unreadable("Install gh and sign in to GitHub.");
    await cli.prepare();
    let identity = slot && credential ? slot.shown.login : "project";
    let value = credential ?? await local.fill();
    const call: Call = (args) => cli.call(args, stop, value);
    let answer = value ? await read(call, local, frame.number) : undefined;
    if (!credential && (!answer || answer.problem === "access" || answer.problem === "login" ||
        (!answer.problem && !canWrite(answer.permission)))) {
      identity = "gh";
      value = await cli.token(stop);
      answer = value ? await read(call, local, frame.number) : undefined;
    }
    if (value && url.includes(value)) return refused("Could not safely show the merge destination.");
    if (!value || !answer || answer.problem === "login") return unreadable("Sign in to GitHub with gh auth login.");
    if (answer.problem === "limited") return unreadable("GitHub is limiting requests. Try again later.");
    const { raw, row, account } = answer;
    if (!account || account.includes(value)) return unreadable("Could not verify the GitHub account.");
    if (answer.problem || !raw || !row) return unreadable("Could not read the request on GitHub.");
    if (answer.repositoryMoved) return unreadable("Could not verify the GitHub repository address.");
    if (row.state === "Merged" || row.state === "Closed") {
      if (frame.action === "check") context.refresh(row.state === "Merged" ? local.web : undefined);
      if (row.state === "Closed") return refused("This request is closed.", url);
      const oid = record(raw.mergeCommit)?.oid;
      if (frame.action === "check" && slot && row.sha === slot.shown.commit &&
          raw.baseRefName === slot.shown.target && commitId(oid)) return { state: "merged", commit: oid };
      return alreadyMerged(oid, url);
    }
    if (slot && frame.action === "confirm" && slot.shown.commit !== local.commit) return refused("The lane's commit is not the request's commit. Push it first.", url);
    if (slot && slot.shown.commit !== row.sha) return refused(newHead, url);
    if (frame.action === "check") return row.state === "Open" ? { state: "open" } : unknown;
    return this.ready(frame, context, operation, { local, answer, call, checkout, value, identity, cli });
  }

  private async ready(frame: MergeRequest, context: Context, { lane, slot }: Operation,
    options: { local: Checkout; answer: Awaited<ReturnType<typeof read>>; call: Call; checkout: () => Promise<Checkout | undefined>;
    value: string; identity: Preview["login"]; cli: NonNullable<ReturnType<typeof requestCli>> }): Promise<MergeResponse> {
    const { local, answer: { raw, row, account, method, permission }, call, checkout, value, identity, cli } = options;
    if (!raw || !row) return refused("Could not verify the GitHub request.");
    const url = row.url;
    if (row.sha !== local.commit) return refused("The lane's commit is not the request's commit. Push it first.", url);
    if (raw.isCrossRepository !== false || raw.headRefName !== local.branch) return refused("GitHub blocks this merge: the source branch could not be verified.", url);
    if (!canWrite(permission)) return refused(account + " may not merge here.", url);
    const reason = blocked(raw, row);
    if (reason) return refused(reason, url);
    const answers = new Map<string, Answer>([["request", { request: row }]]);
    await githubChecks(call, new Map(row.commit ? [["request", row.commit]] : []), answers);
    if (answers.get("request")?.problem === "limited") return refused("GitHub is limiting requests. Try again later.", url);
    if (!row.checks) return refused("This request has no confirmed checks. Merge it on GitHub.", url);
    if (row.checksSha !== row.sha || !greenChecks(row.checks)) return refused("Not all checks have passed.", url);
    const target = clean(raw.baseRefName, value, 255);
    if (!target || target !== raw.baseRefName || (method !== "merge" && method !== "squash" && method !== "rebase")) {
      return refused("Could not verify the target branch or merge method.", url);
    }
    const current = context.lane();
    if (!current) return refused("The page signed out or the lane worked again. " + again, url);
    if (current.turn !== lane.turn) return refused("The lane worked again. " + again, url);
    const changesRequested = raw.reviewDecision === "CHANGES_REQUESTED" || undefined;
    if (frame.action === "preview") {
      const shown: Preview = { state: "preview", previewId: crypto.randomUUID(), number: frame.number, url,
        repository: new URL(local.web).host + new URL(local.web).pathname, title: clean(raw.title, value), subject: clean(row.commit?.messageHeadline, value),
        target, method, account, commit: row.sha, passed: row.checks.passed, login: identity, otherPushLogin: local.own && identity === "gh",
        ...(changesRequested && { changesRequested }) };
      if (JSON.stringify(shown).includes(value)) return refused("Could not safely show the merge preview.");
      if (this.slots.size >= 64) this.slots.delete(this.slots.keys().next().value!);
      this.slots.set(shown.previewId, { shown, session: context.session, laneId: frame.laneId, worktreeId: frame.worktreeId,
        turn: lane.turn, expires: performance.now() + 300_000, address: local.address, branch: local.branch, version: local.version, credential: value });
      return shown;
    }
    if (!slot) return refused(again);
    const changed = target !== slot.shown.target ? "target branch" : method !== slot.shown.method ? "merge method" :
      account !== slot.shown.account ? "account" : changesRequested !== slot.shown.changesRequested ? "review decision" : undefined;
    if (changed) return refused("The " + changed + " changed. Nothing was merged. " + again, url);
    const latest = await checkout();
    if (!latest || latest.commit !== local.commit || latest.address !== local.address || latest.branch !== local.branch || latest.version !== local.version) {
      return refused("The lane's commit, Git address or login changed. " + again, url);
    }
    const finalLane = context.lane();
    if (finalLane?.turn !== slot.turn || finalLane.root !== lane.root || finalLane.worktree.root !== lane.worktree.root ||
        finalLane.worktree.checkout !== lane.worktree.checkout) return refused("The page signed out or the lane worked again. " + again, url);
    if (slot.expires <= performance.now()) return refused(again, url);
    slot.expires = performance.now() + 360_000; // Keep the read-only receipt through polling and the user's follow-up.
    for (const [id, other] of this.slots) {
      if (other.credential && other.shown.url.toLowerCase() === slot.shown.url.toLowerCase()) this.slots.delete(id);
    }
    const endpoint = "repos" + new URL(local.web).pathname + "/pulls/" + frame.number + "/merge-async";
    const polling = AbortSignal.any([context.stopping, AbortSignal.timeout(60_000)]);
    try {
      return await submit(endpoint, slot.shown, (args) => cli.call([...args, "-H", "X-GitHub-Api-Version: 2026-03-10"], polling, value), value, polling);
    } catch { return unknown; }
  }
}
