import * as v from "valibot";
import {
  ChangeSchema, ChatPermissionModeSchema, SentEffortSchema, cleanChatTitle, CursorNumberSchema, EntitySchema, ExitSchema, GridSchema,
  GitCommitSchema, IdSchema, KeySchema, LABEL_MAX_LENGTH, LabelSchema, RootSchema, TimestampSchema,
} from "./domain.ts";
import {
  CHAT_APPROVAL_REASON_UNITS, ChatActivityFrameSchema, ChatApprovalDecisionSchema, ChatApprovalDetailFields,
  ChatGenerationFields, ChatPageSchema, ChatTargetFields, ChatPeekViewSchema, ChatProfileSchema, ChatQuestionReplySchema,
  ChatRequestRevisionSchema, ChatViewSchema, ChatWatchFields, LaneCardFields,
  ChatHelperFields, ChatHelpersSchema, ChatStepOutputFields, ChatStepOutputPageSchema,
} from "./chat.ts";

import { ChatCommandPageSchema } from "./slash-commands.ts";

export const SUBPROTOCOL = "lanehouse.v1";
// Bump when the browser and server need a different shared wire contract.
// 31: the activity frame also carries what else the server only has in memory about a chat, such as a lane's commit.
// 32: worktree.changes, what a chat's folder changed.
// 33: unknown approval fields and CLI compatibility notices.
// 34: worktree.review, a paged read of one changed file.
// 36: chat and lane access modes at creation, and network approval destinations.
// 37: browser-only worktree push and request links.
// 53: browser-only confirmation of a GitHub pull request merge.
// 54: helper details expose terminal Stop and command exit status.
// 55: GitLab merge methods and login source in the shared browser preview.
// 56: chats interrupted by a server restart wait for the user before resuming.
// 57: model lists and chat settings support Codex Ultra and Persistent, and model lists show unfamiliar effort names.
// 58: signed-in project folder creation and folder readiness.
// 59: Claude chat Ultracode setting and availability.
// 60: chat profiles report native Codex Plan support.
export const PROTOCOL_VERSION = 61;
export const DICTATION_PATH = "/api/dictation";
export const DICTATION_CHUNK_BYTES = 1280;
export const DICTATION_SECONDS = 600;
export const DictationFrameSchema = v.union([
  v.strictObject({ ready: v.literal(true) }), v.strictObject({ done: v.literal(true) }),
  v.strictObject({ failed: v.literal(true) }), v.strictObject({ limit: v.literal(true) }),
  v.strictObject({ text: v.pipe(v.string(), v.maxLength(16000)) }),
]);
export const CONTROL_FRAME_BYTES = 64 * 1024;
export const TERMINAL_FRAME_BYTES = 16 * 1024;
export const CursorSchema = v.strictObject({ streamId: IdSchema, afterSeq: CursorNumberSchema });
const revision = v.pipe(CursorNumberSchema, v.maxValue(65535));
const requestId = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,64}$/));
const subscriptionId = v.pipe(CursorNumberSchema, v.minValue(1), v.maxValue(0xffff_ffff));
const holderTarget = { holderEpoch: IdSchema, terminalId: IdSchema };
const agentTarget = { agentId: IdSchema, generation: IdSchema };
const terminalTarget = { ...holderTarget, subscriptionId };
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(16000));
const input = v.pipe(v.string(), v.minLength(4), v.maxLength(21848),
  v.regex(/^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$/));
const commandBase = {
  type: v.literal("command"), requestId, commandId: IdSchema, serverLaunchId: v.optional(IdSchema),
};
export const CommandCorrelationSchema = v.object({ requestId, commandId: IdSchema });
const terminalOpen = {
  sessionId: IdSchema, name: v.optional(LabelSchema), grid: GridSchema,
};
const sessionOpen = v.pipe(
  v.strictObject({
    projectRoot: RootSchema, worktreeRoot: v.optional(RootSchema), title: v.optional(v.string()), profile: v.optional(KeySchema),
    mode: v.optional(ChatPermissionModeSchema),
    workspace: v.optional(v.variant("kind", [
      v.strictObject({ kind: v.literal("local") }),
      v.strictObject({ kind: v.literal("new_worktree") }),
      v.strictObject({ kind: v.literal("new_project"), confirmedRoot: RootSchema }),
    ])),
  }),
  v.transform((args) => args.profile === "conversation" && args.title !== undefined
    ? { ...args, title: cleanChatTitle(args.title) || undefined }
    : args),
  v.check(({ title }) => title === undefined || v.is(LabelSchema, title)),
  v.check(({ mode, profile }) => mode === undefined || profile === "conversation" || profile === "codex-chat"),
  v.check(({ worktreeRoot, workspace }) => worktreeRoot === undefined || !workspace || workspace.kind === "local"),
  v.check(({ profile, workspace }) => workspace?.kind !== "new_project" || profile === "conversation" || profile === "codex-chat"),
);

export const CommandSchema = v.variant("op", [
  v.strictObject({ ...commandBase, op: v.literal("session.open"), args: sessionOpen }),
  v.strictObject({ ...commandBase, op: v.literal("session.close"), args: v.strictObject({ sessionId: IdSchema }) }),
  // Removes a folder Lanehouse created. `force` is sent only after the second confirm (WORKTREE_DIRTY).
  // Close sends `sessionId`, the chat it was opened for: the server refuses unless that chat is still open on this row.
  v.strictObject({ ...commandBase, op: v.literal("worktree.remove"), args: v.strictObject({
    worktreeId: IdSchema, force: v.optional(v.literal(true)), sessionId: v.optional(IdSchema),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("project.set_lead"), args: v.strictObject({
    projectId: IdSchema, sessionId: v.nullable(IdSchema), expectedSessionId: v.nullable(IdSchema),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("terminal.open"), args: v.strictObject({
    ...terminalOpen, signIn: v.optional(v.literal(true)),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("agent.start"), args: v.strictObject({
    ...terminalOpen, role: KeySchema, profile: v.optional(KeySchema),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("terminal.stop"), args: v.strictObject(holderTarget) }),
  v.strictObject({ ...commandBase, op: v.literal("agent.stop"), args: v.strictObject(agentTarget) }),
  v.strictObject({ ...commandBase, op: v.literal("terminal.input"), args: v.strictObject({
    ...terminalTarget, bytes: input,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("terminal.resize"), args: v.strictObject({
    ...terminalTarget, grid: GridSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("agent.send"), args: v.strictObject({
    ...agentTarget, subscriptionId, text,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.send"), args: v.strictObject({
    ...ChatGenerationFields, text, approvals: v.optional(v.literal(true)), freshIntentId: v.optional(IdSchema),
    // The effort the menu showed when the prompt was sent: the server delivers it at exactly this level or refuses it.
    effort: SentEffortSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.restart"), args: v.strictObject({
    ...ChatGenerationFields, id: IdSchema, action: v.picklist(["continue", "dismiss"]),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.configure"), args: v.union([
    v.strictObject({ ...ChatGenerationFields, model: LabelSchema }),
    v.strictObject({ ...ChatGenerationFields, mode: ChatPermissionModeSchema }),
    v.strictObject({ ...ChatGenerationFields, effort: SentEffortSchema }),
    v.strictObject({ ...ChatGenerationFields, ultracode: v.boolean() }),
  ]) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.set_read"), args: v.strictObject({
    sessionId: IdSchema, turnId: IdSchema, seen: v.boolean(), revision: CursorNumberSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.fresh_context"), args: v.variant("action", [
    v.strictObject({ ...ChatGenerationFields, action: v.literal("arm") }),
    v.strictObject({ ...ChatGenerationFields, action: v.literal("cancel"), freshIntentId: IdSchema }),
  ]) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.interrupt"), args: v.strictObject({
    ...ChatGenerationFields, turnId: IdSchema, force: v.optional(v.boolean()),
  }) }),
  // Queue a message for the next turn while Claude works; Remove one; Resume after Stop or a failure.
  v.strictObject({ ...commandBase, op: v.literal("chat.queue"), args: v.strictObject({
    ...ChatGenerationFields, text, approvals: v.optional(v.literal(true)),
    // The effort the chat showed when the message was queued; it is sent at exactly that level or refused.
    effort: SentEffortSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.queue_remove"), args: v.strictObject({
    ...ChatTargetFields, itemId: IdSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.queue_resume"), args: v.strictObject({
    // The head the user saw: a Resume for a queue that has changed since is refused.
    ...ChatTargetFields, itemId: IdSchema,
    // The effort the chat shows when Resume is pressed; the head is sent at it. An automatic
    // advance after a reply keeps the level the item was queued with.
    effort: SentEffortSchema,
  }) }),
  // 27: Start lane on a card, and Cancel on a card the lead drafted. `draftId` is absent on a card opened by hand.
  v.strictObject({ ...commandBase, op: v.literal("lane.start"), args: v.strictObject({
    leadSessionId: IdSchema, draftId: v.optional(IdSchema), ...LaneCardFields,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("lane.draft_discard"), args: v.strictObject({
    leadSessionId: IdSchema, draftId: IdSchema,
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("chat.retry_legacy_terminal"), args: v.strictObject(ChatTargetFields) }),
  v.strictObject({ ...commandBase, op: v.literal("question.answer"), args: v.strictObject({
    ...ChatGenerationFields, requestId: IdSchema, revision: ChatRequestRevisionSchema, reply: ChatQuestionReplySchema,
    // A recovered question's answers go out as a new prompt, at this level; a live answer ignores it.
    effort: v.optional(SentEffortSchema),
  }) }),
  v.strictObject({ ...commandBase, op: v.literal("approval.decide"), args: v.union([
    v.strictObject({ ...ChatGenerationFields, requestId: IdSchema, revision, decision: ChatApprovalDecisionSchema,
      reason: v.optional(v.pipe(v.string(), v.maxLength(CHAT_APPROVAL_REASON_UNITS))) }),
    v.strictObject({ ...agentTarget, requestId: IdSchema, revision, decision: KeySchema }),
  ]) }),
]);

export const CHANGED_FILES_LIMIT = 200;
export const REVIEW_LINES_LIMIT = 2_000;
const reviewMode = v.picklist(["branch", "uncommitted"]);
const reviewHash = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u));
const reviewPathKey = v.pipe(v.string(), v.regex(/^[0-9a-f]{24}$/u));
const reviewFile = v.strictObject({ inventory: reviewHash,
  index: v.pipe(CursorNumberSchema, v.maxValue(CHANGED_FILES_LIMIT - 1)),
  offset: v.pipe(CursorNumberSchema, v.maxValue(REVIEW_LINES_LIMIT + 1)) });
export type ReviewViewMode = v.InferOutput<typeof reviewMode>;
export type ReviewSelection = v.InferOutput<typeof reviewFile>;

const pushText = (limit: number) => v.pipe(v.string(), v.maxLength(limit), v.regex(/^[^\0]*$/u));
const pushBase = { type: v.literal("worktree.push"), requestId: IdSchema,
  projectId: IdSchema, worktreeId: IdSchema, laneId: IdSchema };
const pushExpected = { previewId: IdSchema, commit: GitCommitSchema, target: pushText(255) };
const pushForm = v.strictObject({ title: pushText(256), description: pushText(16_000), draft: v.optional(v.boolean()) });
const pushRequest = v.variant("action", [
  v.strictObject({ ...pushBase, action: v.literal("preview"), target: v.optional(pushText(255)), details: v.optional(v.literal(true)) }),
  v.strictObject({ ...pushBase, ...pushExpected, action: v.literal("confirm"), form: pushForm }),
  v.strictObject({ ...pushBase, ...pushExpected, action: v.literal("check"), form: v.optional(pushForm) }),
]);
const mergeNumber = v.pipe(CursorNumberSchema, v.minValue(1), v.maxValue(0x7fff_ffff));
const mergeCommit = v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/u));
const mergeBase = { ...pushBase, type: v.literal("worktree.merge"), number: mergeNumber };
const mergeRequest = v.variant("action", [
  v.strictObject({ ...mergeBase, action: v.literal("preview") }),
  v.strictObject({ ...mergeBase, action: v.picklist(["confirm", "check"]), previewId: IdSchema, commit: mergeCommit }),
]);

export const ClientMessageSchema = v.variant("type", [
  v.strictObject({ type: v.literal("dictation.prepare") }),
  v.strictObject({ type: v.literal("hello"), version: revision, cursor: v.optional(CursorSchema) }),
  v.strictObject({ type: v.literal("ping") }),
  v.strictObject({ type: v.literal("state.ack"), streamId: IdSchema, seq: CursorNumberSchema }),
  v.strictObject({ type: v.literal("state.snapshot.ack"), snapshotId: IdSchema, part: CursorNumberSchema }),
  v.strictObject({ type: v.literal("terminal.attach"), ...holderTarget, afterSeq: v.optional(CursorNumberSchema),
    access: v.picklist(["observe", "control"]) }),
  v.strictObject({ type: v.literal("terminal.ack"), subscriptionId, seq: CursorNumberSchema }),
  v.strictObject({ type: v.literal("terminal.detach"), subscriptionId }),
  v.strictObject({ type: v.literal("command.status"), requestId, commandId: IdSchema }),
  v.strictObject({ type: v.literal("chat.watch"), ...ChatWatchFields }),
  v.strictObject({ type: v.literal("chat.commands.request"), watchId: IdSchema, refresh: v.optional(v.literal(true)) }),
  v.strictObject({ type: v.literal("chat.unwatch"), watchId: IdSchema }),
  v.strictObject({ type: v.literal("chat.peek.watch"), ...ChatWatchFields }),
  v.strictObject({ type: v.literal("chat.peek.unwatch"), watchId: IdSchema }),
  v.strictObject({ type: v.literal("chat.history"), watchId: IdSchema, before: IdSchema }),
  v.strictObject({ type: v.literal("chat.approval.detail"), ...ChatApprovalDetailFields }),
  v.strictObject({ type: v.literal("chat.step.output"), ...ChatStepOutputFields }),
  v.strictObject({ type: v.literal("chat.helpers"), ...ChatHelperFields }),
  // Read-only: worktree readiness for an existing folder, or the destination for a new project.
  v.strictObject({ type: v.literal("git.probe"), probeId: IdSchema, projectRoot: RootSchema, projectFolder: v.optional(v.literal(true)) }),
  // Read-only: what did the chats in this folder change? The page names the row, never a path.
  v.strictObject({ type: v.literal("worktree.changes"), readId: IdSchema, worktreeId: IdSchema }),
  v.strictObject({ type: v.literal("worktree.review"), readId: IdSchema, worktreeId: IdSchema, view: reviewMode, file: v.optional(reviewFile) }),
  pushRequest,
  mergeRequest,
  v.strictObject({ type: v.literal("worktree.requests.refresh"), laneId: v.optional(IdSchema) }),
  v.strictObject({ type: v.literal("worktree.push.cancel"), previewId: IdSchema }),
  CommandSchema,
]);

export const ErrorCodeSchema = v.picklist([
  "INVALID_MESSAGE", "INVALID_COMMAND", "INVALID_CURSOR", "UNSUPPORTED_VERSION", "NOT_READY",
  "COMMAND_ID_EXPIRED", "COMMAND_ID_CONFLICT", "COMMAND_NOT_FOUND", "WRONG_LAUNCH",
  "NOT_FOUND", "UNSUPPORTED_OPERATION", "UNAVAILABLE", "OUTCOME_UNKNOWN", "FORBIDDEN",
  "CAPACITY", "SESSION_BUSY", "HOLDER_CHANGED", "STALE_SUBSCRIPTION", "READ_ONLY", "INTERNAL",
  "TERMINAL_SERVICE_UNAVAILABLE", "SIGN_IN_REQUIRED", "STALE_REQUEST", "QUESTION_ANSWERED", "CHAT_CLEAR_UNAVAILABLE", "CHAT_COMMAND_TERMINAL",
  "STALE_FRESH_INTENT", "CHAT_CLEAR_ARGUMENTS", "WORKTREE_FAILED", "WORKTREE_DIRTY",
  "PROJECT_PATH_EXISTS", "PROJECT_PATH_CHANGED", "PROJECT_FOLDER_FAILED", "PROJECT_SETUP_FAILED",
]);
const HolderStartupReasonSchema = v.picklist(["incompatible", "socket_directory", "state_permissions", "timeout", "unknown"]);
export type HolderStartupReason = v.InferOutput<typeof HolderStartupReasonSchema>;

export const ReceiptSchema = v.strictObject({
  status: v.picklist(["accepted", "applied", "rejected", "outcome_unknown"]),
  code: v.optional(ErrorCodeSchema),
  holderStartupReason: v.optional(HolderStartupReasonSchema),
  // A short git message for WORKTREE_FAILED, shown under Technical details.
  detail: v.optional(v.pipe(v.string(), v.maxLength(240), v.regex(/^[^\x00-\x1f\x7f]*$/u))),
  result: v.optional(v.strictObject({
    sessionId: v.optional(IdSchema), terminalId: v.optional(IdSchema), agentId: v.optional(IdSchema),
    turnId: v.optional(IdSchema), entryId: v.optional(IdSchema), worktreeId: v.optional(IdSchema),
    projectRoot: v.optional(RootSchema),
  })),
});
export const CommandAckSchema = v.strictObject({
  type: v.literal("command.ack"), requestId, commandId: IdSchema, ...ReceiptSchema.entries,
});

// The answer to git.probe. `ref` is the branch, or "HEAD" when detached; `commit` is the short SHA.
export const GitProbeResultSchema = v.variant("state", [
  v.strictObject({ type: v.literal("git.probe.result"), probeId: IdSchema, state: v.literal("repo"),
    ref: LabelSchema, commit: v.pipe(v.string(), v.regex(/^[0-9a-f]{7,64}$/)), root: v.optional(RootSchema) }),
  v.strictObject({ type: v.literal("git.probe.result"), probeId: IdSchema, state: v.literal("missing"), root: RootSchema,
    insideProject: v.optional(v.literal(true)) }),
  v.strictObject({ type: v.literal("git.probe.result"), probeId: IdSchema, state: v.picklist(["not_repo", "unavailable"]),
    root: v.optional(RootSchema),
    reason: v.optional(v.picklist(["forbidden", "name", "occupied", "parent", "no_commit", "untracked"])) }),
]);

// The answer to worktree.changes. Names are cut and made visible by the server (visibleName), so a page shows them as they are.
export const CHANGED_PATH_UNITS = 240;
const visibleText = (max: number) => v.pipe(v.string(), v.maxLength(max), v.regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u));
export const ChangedFileSchema = v.strictObject({
  // An escape such as \u{200B} is longer than the character it stands for.
  path: visibleText(CHANGED_PATH_UNITS * 10),
  change: v.picklist(["changed", "new", "deleted", "renamed", "conflict", "unchecked"]),
  // A filter of the git config applies and the file was touched. Lanehouse runs no filter to read, so it cannot tell
  // whether the file differs from its commit. `change` is then what the commits say, or "unchecked" when they say nothing.
  unchecked: v.optional(v.literal(true)),
  binary: v.optional(v.literal(true)),
  // Lines; absent for a binary file and for a new file Lanehouse did not count.
  added: v.optional(CursorNumberSchema), deleted: v.optional(CursorNumberSchema),
  uncommitted: v.optional(v.literal(true)),
});
const changesBase = { type: v.literal("worktree.changes.result"), readId: IdSchema };
export const WorktreeChangesSchema = v.variant("state", [
  v.strictObject({ ...changesBase, state: v.literal("read"),
    // Where the branch and its base last met. Absent for a folder Lanehouse did not make: only uncommitted files then.
    base: v.optional(v.strictObject({ ref: v.optional(visibleText(LABEL_MAX_LENGTH * 10)), commit: v.pipe(v.string(), v.regex(/^[0-9a-f]{7,64}$/)) })),
    // More than one chat has used the folder.
    shared: v.optional(v.literal(true)),
    // The folder is on another branch than its own, or, with no name, on none.
    elsewhere: v.optional(v.strictObject({ branch: v.optional(visibleText(2400)) })),
    // Files with the change "unchecked"; they are not in `files`.
    unchecked: v.optional(CursorNumberSchema),
    // Every changed file, also the ones `list` leaves out. `uncounted`: new files whose lines are not in `added`.
    files: CursorNumberSchema, uncommitted: CursorNumberSchema, uncounted: v.optional(CursorNumberSchema),
    added: CursorNumberSchema, deleted: CursorNumberSchema,
    pathKeys: v.optional(v.pipe(v.array(reviewPathKey), v.maxLength(CHANGED_FILES_LIMIT))),
    list: v.pipe(v.array(ChangedFileSchema), v.maxLength(CHANGED_FILES_LIMIT)) }),
  v.strictObject({ ...changesBase, state: v.literal("gone") }),
  v.strictObject({ ...changesBase, state: v.literal("unavailable"), detail: v.optional(visibleText(2400)) }),
]);

const CliCompatibilityNoticeSchema = v.strictObject({
  id: visibleText(700),
  message: visibleText(700),
});
export type CliCompatibilityNotice = v.InferOutput<typeof CliCompatibilityNoticeSchema>;

const reviewBase = { type: v.literal("worktree.review.result"), readId: IdSchema };
const WorktreeReviewSchema = v.variant("state", [
  v.strictObject({ ...reviewBase, state: v.literal("list"), inventory: reviewHash,
    more: v.optional(v.literal(true)), list: v.pipe(v.array(v.strictObject({ ...ChangedFileSchema.entries,
      pathKey: reviewPathKey, protected: v.optional(v.literal(true)) })),
      v.maxLength(CHANGED_FILES_LIMIT)) }),
  v.strictObject({ ...reviewBase, state: v.literal("patch"), hash: reviewHash,
    lines: v.pipe(v.array(v.pipe(v.string(), v.maxLength(12_010), v.regex(/^(?:\t|[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}])*$/u))),
      v.maxLength(REVIEW_LINES_LIMIT)), next: v.optional(CursorNumberSchema), previousPath: v.optional(ChangedFileSchema.entries.path) }),
  v.strictObject({ ...reviewBase, state: v.literal("binary"), previousPath: v.optional(ChangedFileSchema.entries.path) }),
  v.strictObject({ ...reviewBase, state: v.picklist(["gone", "unavailable", "stale", "protected", "too_large"]) }),
]);

const pushOutcome = v.strictObject({
  state: v.picklist(["refused", "no_access", "moved", "timed_out", "unknown", "pushed", "not_pushed"]),
  detail: v.optional(pushText(512)), url: v.optional(pushText(6000)), request: v.optional(CursorNumberSchema),
  copy: v.optional(v.boolean()), opened: v.optional(v.boolean()), hidden: v.optional(v.literal(true)), stale: v.optional(v.literal(true)),
});
const requestLink = { number: v.pipe(CursorNumberSchema, v.minValue(1)),
  url: v.pipe(pushText(2048), v.regex(/^https:\/\/[a-z0-9.-]+(?::\d+)?\/[a-z0-9_.%/-]+$/iu)) };
const mergeWord = v.picklist(["Can merge", "Conflicts", "Waiting for checks", "Checks have not passed", "Needs approval",
  "Blocked", "Branch is behind", "Merge state not known yet"]);
export function isRequestCheckLink(link: string, request: string) {
  if (link.length > 2048 || !/^https:\/\//iu.test(link) || /[\\\s\p{Cc}\p{Cf}]/u.test(link)) return false;
  const url = URL.parse(link);
  return !!url && !url.username && !url.password && url.origin === URL.parse(request)?.origin;
}
const checks = v.strictObject({ passed: CursorNumberSchema, failed: CursorNumberSchema, running: CursorNumberSchema,
  waiting: CursorNumberSchema, cancelled: CursorNumberSchema, old: v.optional(v.literal(true)), incomplete: v.optional(v.literal(true)),
  failures: v.pipe(v.array(v.strictObject({ name: visibleText(800), url: v.optional(visibleText(2048)) })), v.maxLength(10)) });
const laneRequest = v.pipe(v.strictObject({ ...requestLink, state: v.picklist(["Open", "Draft", "Merged", "Closed"]),
  merge: v.optional(mergeWord), different: v.optional(v.literal(true)), checks: v.optional(checks) }),
v.check(({ url, checks }) => checks?.failures.every((failure) => failure.url === undefined || isRequestCheckLink(failure.url, url)) ?? true));
const requestRead = { checkedAt: TimestampSchema, request: v.optional(laneRequest) };
export const GITHUB_ACCOUNT = /^[\w.-]{1,64}$/u;
const requestState = v.variant("state", [
  v.strictObject({ state: v.literal("read"), ...requestRead }),
  v.strictObject({ state: v.literal("unavailable"), reason: v.picklist(["missing", "login", "access", "offline", "error", "limited"]),
    host: v.pipe(pushText(255), v.regex(/^[a-z0-9.-]+(?::\d+)?$/u)), account: v.optional(v.pipe(v.string(), v.regex(GITHUB_ACCOUNT))),
    retryAt: v.optional(TimestampSchema), last: v.optional(v.strictObject(requestRead)) }),
  v.strictObject({ state: v.literal("hidden") }),
]);
export type RequestState = v.InferOutput<typeof requestState>;
export type LaneRequest = v.InferOutput<typeof laneRequest>;
const pushResponse = v.union([
  v.strictObject({ state: v.literal("preview"), previewId: IdSchema, host: v.picklist(["github", "gitlab"]), address: pushText(2048),
    branch: pushText(255), target: pushText(255), commit: GitCommitSchema, title: pushText(256), description: pushText(16_000),
    commits: CursorNumberSchema, files: CursorNumberSchema, added: CursorNumberSchema, deleted: CursorNumberSchema,
    fileList: v.pipe(v.array(v.strictObject({ path: pushText(512), added: CursorNumberSchema, deleted: CursorNumberSchema })), v.maxLength(10)),
    login: v.optional(v.array(v.strictObject({ key: pushText(65536), value: pushText(65536), source: pushText(65536) }))),
    loginPrimary: v.optional(CursorNumberSchema), loginMore: v.optional(CursorNumberSchema),
    loginVersion: v.optional(pushText(64)),
    credentials: v.pipe(v.array(pushText(512)), v.maxLength(32)), incomplete: v.boolean(), hook: v.boolean(),
    update: v.optional(CursorNumberSchema), previous: v.optional(pushOutcome), notice: v.optional(pushText(512)), recreate: v.optional(v.literal(true)),
    existingRequest: v.optional(v.strictObject(requestLink)) }),
  v.strictObject({ state: v.literal("waiting") }),
  pushOutcome,
]);
const pushResultFrame = v.strictObject({ type: v.literal("worktree.push.result"), requestId: IdSchema, result: pushResponse });
export type PushRequest = v.InferOutput<typeof pushRequest>;
export type PushForm = v.InferOutput<typeof pushForm>;
export type PushOutcome = v.InferOutput<typeof pushOutcome>;
export type PushResponse = v.InferOutput<typeof pushResponse>;
const mergeResponse = v.union([
  v.strictObject({ state: v.literal("preview"), previewId: IdSchema, number: mergeNumber, url: requestLink.url,
    repository: pushText(1024), title: pushText(256), target: pushText(255), commit: mergeCommit, subject: pushText(256),
    passed: CursorNumberSchema, method: v.picklist(["merge", "squash", "rebase", "merge-squash", "semi-linear", "semi-linear-squash", "ff", "ff-squash"]),
    account: v.pipe(v.string(), v.regex(GITHUB_ACCOUNT)), login: v.picklist(["project", "gh", "glab"]), otherPushLogin: v.boolean(), changesRequested: v.optional(v.literal(true)) }),
  v.strictObject({ state: v.literal("refused"), detail: pushText(512), url: v.optional(requestLink.url) }),
  v.strictObject({ state: v.literal("merged"), commit: mergeCommit }),
  v.strictObject({ state: v.literal("unknown"), lost: v.optional(v.literal(true)) }),
  v.strictObject({ state: v.literal("open") }),
]);
export type MergeRequest = v.InferOutput<typeof mergeRequest>;
export type MergeResponse = v.InferOutput<typeof mergeResponse>;
export function greenChecks(checks?: LaneRequest["checks"]) {
  return !!checks && checks.passed > 0 && !checks.failed && !checks.running && !checks.waiting &&
    !checks.cancelled && !checks.incomplete && !checks.old;
}

export const ServerMessageSchema = v.variant("type", [
  v.strictObject({ type: v.literal("welcome"), version: revision, serverLaunchId: IdSchema,
    chatProfiles: v.pipe(v.array(ChatProfileSchema), v.maxLength(16)), projectHome: v.optional(RootSchema) }),
  v.strictObject({ type: v.literal("dictation.available") }),
  // 26: the + menu's agents again, when they change after the welcome (a Codex check ends).
  v.strictObject({ type: v.literal("chat.profiles"), chatProfiles: v.pipe(v.array(ChatProfileSchema), v.maxLength(16)) }),
  v.strictObject({ type: v.literal("cli.compatibility"),
    notices: v.pipe(v.array(CliCompatibilityNoticeSchema), v.maxLength(12)) }),
  v.strictObject({ type: v.literal("pong") }),
  v.strictObject({ type: v.literal("error"), code: ErrorCodeSchema }),
  v.strictObject({ type: v.literal("state.ready"), cursor: CursorSchema }),
  v.strictObject({ type: v.literal("state.reset"), reason: v.picklist(["pruned", "ahead", "stream_changed", "replay_limit"]) }),
  v.strictObject({ type: v.literal("state.snapshot.begin"), snapshotId: IdSchema, cursor: CursorSchema }),
  v.strictObject({ type: v.literal("state.snapshot.part"), snapshotId: IdSchema, part: CursorNumberSchema,
    rows: v.array(EntitySchema) }),
  v.strictObject({ type: v.literal("state.snapshot.end"), snapshotId: IdSchema, parts: CursorNumberSchema }),
  v.strictObject({ type: v.literal("state.change"), seq: CursorNumberSchema, changes: v.array(ChangeSchema) }),
  v.strictObject({ type: v.literal("terminal.attached"), ...holderTarget, subscriptionId, grid: GridSchema,
    firstAvailableSeq: CursorNumberSchema, afterSeq: CursorNumberSchema, throughSeq: CursorNumberSchema,
    reset: v.boolean(), truncated: v.boolean() }),
  v.strictObject({ type: v.literal("terminal.live"), subscriptionId, throughSeq: CursorNumberSchema, control: v.boolean() }),
  v.strictObject({ type: v.literal("terminal.control"), subscriptionId, control: v.boolean() }),
  v.strictObject({ type: v.literal("terminal.resize"), subscriptionId, seq: CursorNumberSchema, grid: GridSchema }),
  v.strictObject({ type: v.literal("terminal.exit"), subscriptionId, seq: CursorNumberSchema, exit: ExitSchema }),
  v.strictObject({ type: v.literal("terminal.resync"), subscriptionId,
    reason: v.picklist(["gap", "slow", "holder_lost", "unavailable"]) }),
  GitProbeResultSchema,
  WorktreeChangesSchema,
  WorktreeReviewSchema,
  v.strictObject({ type: v.literal("worktree.request.state"), laneId: IdSchema, result: requestState }),
  pushResultFrame,
  v.strictObject({ type: v.literal("worktree.merge.result"), requestId: IdSchema, result: mergeResponse }),
  ChatViewSchema,
  ChatPageSchema,
  ChatStepOutputPageSchema,
  ChatHelpersSchema,
  ChatPeekViewSchema,
  ChatActivityFrameSchema,
  ChatCommandPageSchema,
  CommandAckSchema,
]);

export type Cursor = v.InferOutput<typeof CursorSchema>;
export type ClientMessage = v.InferOutput<typeof ClientMessageSchema>;
export type ServerMessage = v.InferOutput<typeof ServerMessageSchema>;
type ChangesResult = v.InferOutput<typeof WorktreeChangesSchema>;
export type WorktreeChanges = ChangesResult extends infer Each ? Each extends ChangesResult ? Omit<Each, "type" | "readId"> : never : never;
type ReviewFrame = v.InferOutput<typeof WorktreeReviewSchema>;
export type ReviewResult = ReviewFrame extends infer Each ? Each extends ReviewFrame ? Omit<Each, "type" | "readId"> : never : never;
export type ChangedFile = v.InferOutput<typeof ChangedFileSchema>;
export type Command = v.InferOutput<typeof CommandSchema>;
export type CommandAck = v.InferOutput<typeof CommandAckSchema>;
export type Receipt = v.InferOutput<typeof ReceiptSchema>;
export type ErrorCode = v.InferOutput<typeof ErrorCodeSchema>;

const TERMINAL_HEADER_BYTES = 12;
function validateOutput(subscription: number, seq: number, byteLength: number) {
  if (!Number.isInteger(subscription) || subscription < 1 || subscription > 0xffff_ffff ||
      !Number.isSafeInteger(seq) || seq < 1 || byteLength < 1 || byteLength > TERMINAL_FRAME_BYTES) {
    throw new RangeError("Invalid terminal output frame");
  }
}

export function encodeTerminalOutput(subscriptionId: number, seq: number, bytes: Uint8Array): Uint8Array {
  validateOutput(subscriptionId, seq, bytes.byteLength);
  const frame = new Uint8Array(TERMINAL_HEADER_BYTES + bytes.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, subscriptionId);
  view.setBigUint64(4, BigInt(seq));
  frame.set(bytes, TERMINAL_HEADER_BYTES);
  return frame;
}

export function decodeTerminalOutput(frame: Uint8Array) {
  if (frame.byteLength < TERMINAL_HEADER_BYTES) throw new RangeError("Incomplete terminal output frame");
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const subscriptionId = view.getUint32(0);
  const seq = Number(view.getBigUint64(4));
  const bytes = frame.subarray(TERMINAL_HEADER_BYTES);
  validateOutput(subscriptionId, seq, bytes.byteLength);
  return { subscriptionId, seq, bytes };
}
