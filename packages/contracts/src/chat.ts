import * as v from "valibot";
import { ChatPermissionModeSchema, ChatSettingsSchema, CursorNumberSchema, EffortLevelSchema, IdSchema, KeySchema, LabelSchema, RootSchema, SentEffortSchema, StatusSchema, TimestampSchema } from "./domain.ts";

export const CHAT_APPROVAL_FILE_BYTES = 256 * 1024;
export const CHAT_APPROVAL_PAGE_UNITS = 8192;
export const CHAT_APPROVAL_PAGE_BYTES = 26 * 1024;
export const CHAT_STEP_OUTPUT_BYTES = 256 * 1024;
export const CHAT_APPROVAL_REASON_UNITS = 2000;
export const CHAT_APPROVAL_UNKNOWN_FIELDS = 5;
export const CHAT_APPROVAL_UNKNOWN_UNITS = 512;
export const CHAT_PEEK_REPLY_UNITS = 280;
export const CHAT_PEEK_VIEW_BYTES = 3 * 1024;
export const CHAT_ACTIVITY_TOOL_UNITS = 24;
// Messages waiting for the next turn, per chat, kept over a restart.
export const CHAT_QUEUE_LIMIT = 10;
export const CHAT_RESTART_REPORT_LIMIT = 8;
export const CHAT_QUEUE_PREVIEW_UNITS = 200;
// "Start a lane" cards a lead drafted, per chat, held in server memory for one launch.
export const LANE_DRAFT_LIMIT = 8;
export const ChatTargetFields = { sessionId: IdSchema, agentId: IdSchema };
export const ChatGenerationFields = { ...ChatTargetFields, generation: IdSchema };
export const ChatWatchFields = { ...ChatTargetFields, watchId: IdSchema };
// A chat agent the + menu offers. `unavailable` is why it cannot start a chat here (shown greyed), when it cannot.
export const CHAT_MODEL_LIMIT = 32;
export const UNAVAILABLE_EFFORT_LIMIT = 8;
export const UNAVAILABLE_MODE_LIMIT = 8;
export const ChatModelSchema = v.strictObject({
  id: LabelSchema, label: LabelSchema, supportsAutoMode: v.optional(v.boolean()),
  // The effort levels the SDK reports for this model, in its order; absent when the model takes none.
  effortLevels: v.optional(v.pipe(v.array(EffortLevelSchema), v.minLength(1), v.maxLength(EffortLevelSchema.options.length),
    v.check((levels) => new Set(levels).size === levels.length))),
  unavailableEffortLevels: v.optional(v.pipe(v.array(LabelSchema), v.minLength(1), v.maxLength(UNAVAILABLE_EFFORT_LIMIT))),
});
export type ChatModel = v.InferOutput<typeof ChatModelSchema>;
// `models`: Codex's list, for the Start a lane card; absent until its first chat has read it.
export const ChatProfileSchema = v.strictObject({ id: KeySchema, label: LabelSchema, unavailable: v.optional(LabelSchema),
  nativePlan: v.optional(v.literal(true)),
  unavailableModes: v.optional(v.pipe(v.array(LabelSchema), v.minLength(1), v.maxLength(UNAVAILABLE_MODE_LIMIT))),
  models: v.optional(v.pipe(v.array(ChatModelSchema), v.maxLength(CHAT_MODEL_LIMIT))) });
const toolPreview = v.pipe(v.string(), v.maxLength(1200));
const historyCursor = v.strictObject({ revision: IdSchema, before: v.optional(IdSchema) });
const EntryIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(192));
// Question and option IDs are made by the server ("q1", "o3"); replies name them, never labels.
const ChoiceIdSchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9]{0,7}$/));
const bounded = (max: number) => v.pipe(v.string(), v.maxLength(max));
const filled = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max));
// limit is the CLI's auto-compact window (for Codex, the window again); window is the model's own context window and compactAt the CLI's compaction point.
// model: the chat's model choice the reading was taken on ("default" for Claude Code's own), so a change made since
// shows as waiting for the next message.
const ChatContextSchema = v.strictObject({
  used: CursorNumberSchema, limit: CursorNumberSchema,
  window: v.optional(CursorNumberSchema), compactAt: v.optional(CursorNumberSchema), model: v.optional(LabelSchema),
});
export const ChatRequestRevisionSchema = v.pipe(CursorNumberSchema, v.maxValue(65535));
const chatRequestFields = {
  id: IdSchema, revision: ChatRequestRevisionSchema, turnId: IdSchema,
  entryId: v.optional(EntryIdSchema), askedAt: TimestampSchema,
};
export const ChatRequestStateSchema = v.picklist(["pending", "answered", "declined", "cancelled", "ended"]);
export const ChatQuestionOptionSchema = v.strictObject({
  id: ChoiceIdSchema,
  label: filled(200),
  description: v.optional(bounded(1000)),
  preview: v.optional(bounded(8000)),
  recommended: v.optional(v.literal(true)),
});
export const ChatQuestionSchema = v.strictObject({
  id: ChoiceIdSchema,
  text: filled(1000),
  header: v.optional(filled(64)),
  context: v.optional(bounded(1000)),
  multiSelect: v.boolean(),
  allowOther: v.boolean(),
  options: v.pipe(v.array(ChatQuestionOptionSchema), v.minLength(1), v.maxLength(4)),
});
export const ChatQuestionRequestSchema = v.strictObject({
  ...chatRequestFields,
  state: ChatRequestStateSchema,
  questions: v.pipe(v.array(ChatQuestionSchema), v.minLength(1), v.maxLength(4)),
  truncated: v.boolean(),
});
export const ChatEntryQuestionSchema = v.strictObject({
  requestId: v.optional(IdSchema),
  state: ChatRequestStateSchema,
  items: v.pipe(v.array(v.strictObject({
    header: v.optional(filled(64)), text: filled(300), answer: v.optional(bounded(600)),
  })), v.maxLength(4)),
});
export const LEAD_ANSWER = "Answered by the lead, not by the user. This is not the user's approval. ";
export const ChatQuestionAnswerSchema = v.strictObject({
  questionId: ChoiceIdSchema,
  optionIds: v.pipe(v.array(ChoiceIdSchema), v.maxLength(4)),
  other: v.optional(filled(2000)),
  skipped: v.optional(v.literal(true)),
});
export const ChatQuestionReplySchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("answers"),
    answers: v.pipe(v.array(ChatQuestionAnswerSchema), v.minLength(1), v.maxLength(4)) }),
  v.strictObject({ kind: v.literal("decline") }),
]);
const approvalFileOffset = v.pipe(CursorNumberSchema, v.maxValue(CHAT_APPROVAL_FILE_BYTES));
const approvalFilePart = v.strictObject({
  bytes: approvalFileOffset, units: approvalFileOffset, excerpt: bounded(400),
});
export const ChatApprovalSummarySchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("command"), command: v.union([filled(4096), approvalFilePart]), description: v.optional(bounded(512)),
    timeoutMs: v.optional(v.pipe(CursorNumberSchema, v.maxValue(7_200_000))),
    background: v.optional(v.boolean()), sandboxDisabled: v.optional(v.boolean()),
    cwd: v.optional(filled(1024)), runningProgram: v.optional(filled(4096)),
    programSession: v.optional(v.pipe(v.string(), v.regex(/^\d{1,20}$/u))),
    permissions: v.optional(v.pipe(v.array(v.union([
      v.strictObject({ access: v.picklist(["read", "write"]), path: filled(1024) }),
      v.strictObject({ access: v.literal("network") }),
    ])), v.maxLength(64))) }),
  v.strictObject({ kind: v.literal("file_edit"), path: filled(1024), oldText: approvalFilePart,
    newText: approvalFilePart, replaceAll: v.optional(v.boolean()) }),
  v.strictObject({ kind: v.literal("file_write"), path: filled(1024), content: approvalFilePart }),
  v.strictObject({ kind: v.literal("url"), url: filled(4096), prompt: bounded(4096), offset: v.optional(CursorNumberSchema) }),
  v.strictObject({ kind: v.literal("network"), host: filled(253), port: v.optional(v.pipe(CursorNumberSchema, v.minValue(1), v.maxValue(65535))) }),
  v.strictObject({ kind: v.literal("plan"), plan: approvalFilePart }),
]);
const approvalFields = {
  ...chatRequestFields, state: v.literal("pending"), tool: filled(128),
  reason: v.optional(bounded(512)), reasonTruncated: v.optional(v.literal(true)), blockedPath: v.optional(filled(1024)),
  defaultToNo: v.optional(v.literal(true)),
  facts: v.optional(v.strictObject({
    planFloorAskOnly: v.optional(v.literal(true)),
    askOnlyFalseCause: v.optional(filled(512)),
    protectedFile: v.optional(filled(1024)),
    commandReason: v.optional(filled(512)),
    askRuleSource: v.optional(filled(512)),
    plugin: v.optional(filled(512)),
  })),
  subagent: v.optional(v.pipe(filled(128), v.regex(/^[a-zA-Z0-9_-]+$/u))),
};
const unknownApprovalField = {
  source: v.picklist(["metadata", "input"]),
  name: bounded(CHAT_APPROVAL_UNKNOWN_UNITS),
};
export const ChatApprovalRequestSchema = v.variant("reviewable", [
  v.strictObject({ ...approvalFields, reviewable: v.literal(true), summary: ChatApprovalSummarySchema,
    unknownFields: v.optional(v.pipe(v.array(v.strictObject({
      ...unknownApprovalField, value: filled(CHAT_APPROVAL_UNKNOWN_UNITS),
    })), v.maxLength(CHAT_APPROVAL_UNKNOWN_FIELDS))),
    actions: v.tuple([v.literal("allow_once"), v.literal("deny")]) }),
  v.strictObject({ ...approvalFields, reviewable: v.literal(false), cause: v.picklist(["unsupported_input", "too_large", "unsafe_characters",
    "working_folder", "extra_permissions", "stdin_program", "stdin_input", "network_context", "command_kind",
    "environment", "grant_root", "permissions_request", "unknown_field"]),
    unknownFields: v.optional(v.pipe(v.array(v.strictObject(unknownApprovalField)), v.maxLength(CHAT_APPROVAL_UNKNOWN_FIELDS))),
    moreUnknownFields: v.optional(v.literal(true)),
    excerpt: v.optional(filled(400)), actions: v.tuple([v.literal("deny")]) }),
]);
export const ChatApprovalDecisionSchema = v.picklist(["allow_once", "deny"]);
export const ChatEntryApprovalSchema = v.strictObject({
  requestId: v.optional(IdSchema), state: v.picklist(["pending", "allowed", "denied", "cancelled", "ended"]),
  tool: filled(128), summary: v.optional(bounded(400)), shortened: v.optional(v.literal(true)),
  // Decided by the agent's own automatic review (Codex Auto), not by the user.
  automatic: v.optional(v.literal(true)),
});
const approvalDetailFields = {
  generation: IdSchema, requestId: IdSchema, revision: ChatRequestRevisionSchema,
  field: v.picklist(["oldText", "newText", "content", "plan", "command"]), offset: approvalFileOffset,
};
export const ChatApprovalDetailFields = { watchId: IdSchema, ...approvalDetailFields };
export const ChatApprovalPageSchema = v.variant("state", [
  v.strictObject({ ...approvalDetailFields, state: v.literal("ready"),
    text: bounded(CHAT_APPROVAL_PAGE_UNITS), nextOffset: v.optional(approvalFileOffset) }),
  v.strictObject({ ...approvalDetailFields, state: v.literal("unavailable"),
    code: v.picklist(["STALE_REQUEST", "INVALID_COMMAND", "FORBIDDEN", "UNAVAILABLE"]) }),
]);
const stepOutputOffset = v.pipe(CursorNumberSchema, v.maxValue(CHAT_STEP_OUTPUT_BYTES));
export const ChatStepOutputFields = {
  watchId: IdSchema, requestId: IdSchema, entryId: EntryIdSchema, offset: v.optional(stepOutputOffset),
};
const stepOutputPageFields = { type: v.literal("chat.step.output.page"), ...ChatTargetFields, ...ChatStepOutputFields };
export const ChatStepOutputPageSchema = v.variant("state", [
  v.strictObject({ ...stepOutputPageFields, state: v.literal("ready"), text: bounded(CHAT_APPROVAL_PAGE_UNITS),
    previous: v.optional(stepOutputOffset), partial: v.optional(v.picklist(["provider", "limit", "missing"])),
    totalBytes: v.optional(CursorNumberSchema) }),
  v.strictObject({ ...stepOutputPageFields, state: v.literal("unavailable") }),
]);
export const ChatHelperFields = { watchId: IdSchema, requestId: IdSchema, id: v.optional(EntryIdSchema),
  version: v.optional(CursorNumberSchema), stop: v.optional(v.boolean()) };
const helperRow = { id: EntryIdSchema, name: bounded(128), kind: v.picklist(["helper", "command"]), parent: v.optional(EntryIdSchema),
  state: v.picklist(["Running", "Stopping", "Finished", "Failed", "Stopped", "Ended"]), elapsed: v.optional(CursorNumberSchema) };
export const ChatHelpersSchema = v.strictObject({ type: v.literal("chat.helpers.result"), ...ChatWatchFields,
  requestId: IdSchema, rows: v.pipe(v.array(v.strictObject(helperRow)), v.maxLength(40)), more: v.optional(v.boolean()),
  stopFailed: v.optional(v.boolean()), detail: v.optional(v.strictObject({ ...helperRow, version: v.optional(CursorNumberSchema), resumed: v.optional(v.boolean()),
    prompt: v.optional(bounded(2000)), result: v.optional(bounded(2000)), output: v.optional(bounded(8192)),
    canStop: v.optional(v.boolean()), exitCode: v.optional(v.pipe(v.number(), v.safeInteger())),
    steps: v.optional(v.pipe(v.array(bounded(2000)), v.maxLength(40))), earlier: v.optional(CursorNumberSchema), moreSteps: v.optional(v.boolean()) })) });
export type ChatHelpers = v.InferOutput<typeof ChatHelpersSchema>;
const ChatCompactionSchema = v.strictObject({
  beforeTokens: v.optional(CursorNumberSchema),
  afterTokens: v.optional(CursorNumberSchema),
});

export const ChatEntrySchema = v.pipe(v.strictObject({
  id: EntryIdSchema,
  role: v.picklist(["user", "assistant", "notice", "tool", "session_boundary"]),
  text: v.pipe(v.string(), v.maxLength(16000)),
  at: v.optional(TimestampSchema),
  streaming: v.boolean(),
  turnId: v.optional(IdSchema),
  helper: v.optional(v.literal(true)),
  tool: v.optional(v.strictObject({
    name: LabelSchema,
    status: v.picklist(["running", "succeeded", "failed", "unknown", "ended"]),
    inputSummary: v.optional(v.pipe(v.string(), v.maxLength(400))),
    output: v.optional(toolPreview),
    description: v.optional(filled(400)),
    command: v.optional(filled(1200)),
    action: v.optional(v.picklist(["run", "read", "edit", "search", "web"])),
    fileCount: v.optional(v.pipe(CursorNumberSchema, v.minValue(1))),
    failure: v.optional(v.strictObject({
      kind: v.picklist(["exit", "hook", "lanehouse", "denied", "refused", "stopped", "failed"]), reason: filled(320),
    })),
    omittedLines: v.optional(CursorNumberSchema),
    partial: v.optional(v.literal(true)),
    totalBytes: v.optional(CursorNumberSchema),
  })),
  question: v.optional(ChatEntryQuestionSchema),
  approval: v.optional(ChatEntryApprovalSchema),
  compaction: v.optional(ChatCompactionSchema),
  // This message is a lane's automatic report, which Lanehouse wrote. `lane` is the first 8 characters of its id.
  report: v.optional(v.strictObject({ lane: v.pipe(v.string(), v.regex(/^[0-9a-f]{8}$/u)),
    title: v.pipe(v.string(), v.maxLength(120)), word: filled(240), line: v.pipe(v.string(), v.maxLength(240)), question: v.optional(v.literal(true)) })),
}), v.check(({ compaction, role, streaming }) => !compaction || role === "notice" && !streaming));
// New segments namespace timeline rows. Prompt command IDs remain the receipt identity.
export function chatPromptCommandId(id: string) {
  return id.replace(/^\d+:/u, "");
}

export const ChatAuthSchema = v.strictObject({
  state: v.picklist(["signed_in", "signed_out", "unavailable"]),
  label: LabelSchema,
  hint: v.optional(v.pipe(v.string(), v.maxLength(256))),
});
export const ChatTurnOutcomeSchema = v.picklist(["running", "completed", "failed", "cancelled"]);
export const ChatUsageSchema = v.strictObject({
  input: v.optional(CursorNumberSchema),
  output: v.optional(CursorNumberSchema),
  cacheRead: v.optional(CursorNumberSchema),
  cacheWrite: v.optional(CursorNumberSchema),
});
// The room's queue: FIFO, paused after Stop or a failure until Resume. Each row shows the start of its text.
export const ChatQueueSchema = v.strictObject({
  paused: v.optional(v.literal(true)),
  items: v.pipe(v.array(v.strictObject({
    id: IdSchema, preview: filled(CHAT_QUEUE_PREVIEW_UNITS), truncated: v.optional(v.literal(true)),
    // It was sent and ended with no sign that Claude got it: it may have been sent; Resume sends it again.
    unconfirmed: v.optional(v.literal(true)),
  })), v.minLength(1), v.maxLength(CHAT_QUEUE_LIMIT)),
});
// What a "Start a lane" card holds. `here` is the lead's own folder; a path is an existing worktree of the project.
export const LaneCardFields = {
  mode: v.optional(ChatPermissionModeSchema),
  // What the user sees the lane as. Absent: the first words of its task.
  name: v.optional(filled(80)),
  role: KeySchema, agent: v.picklist(["claude", "codex"]),
  worktree: v.union([v.literal("new"), v.literal("here"), RootSchema]), task: filled(16000),
  // Absent: the new chat's own default (a Claude lane: Lanehouse's, Opus at medium). "default": Claude Code's or Codex's
  // own setting.
  model: v.optional(filled(200)), effort: v.optional(SentEffortSchema),
};
export const LaneDraftSchema = v.strictObject({ id: IdSchema, ...LaneCardFields });
export type LaneDraft = v.InferOutput<typeof LaneDraftSchema>;
export type ChatQueue = v.InferOutput<typeof ChatQueueSchema>;
export const FULL_ACCESS_REVIEW_DESCRIPTION = {
  policy: "Runs as you: your logins, tools and network. Claude reviews risky steps itself, because your organization turned off running without checks.",
  settings: "Runs as you: your logins, tools and network. Claude reviews risky steps itself, because your settings turned off running without checks.",
} as const;

export const CHAT_MAX_EPOCH_MS = 253402300799999;
const chatEpochMs = v.pipe(CursorNumberSchema, v.maxValue(CHAT_MAX_EPOCH_MS));
const chatRetryCount = v.pipe(CursorNumberSchema, v.minValue(1), v.maxValue(10_000));
const ChatRetrySchema = v.pipe(v.strictObject({
  turnId: IdSchema,
  key: IdSchema,
  reason: v.picklist(["overloaded", "rate_limited", "no_response", "connection", "server_error", "temporary"]),
  retryAtMs: v.optional(chatEpochMs),
  attempt: v.optional(chatRetryCount),
  maxAttempts: v.optional(chatRetryCount),
}), v.check(({ attempt, maxAttempts }) => attempt === undefined
  ? maxAttempts === undefined : maxAttempts !== undefined && attempt <= maxAttempts));

const ChatUsageLimitSchema = v.strictObject({
  kind: v.picklist(["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_overage_included",
    "overage", "workspace_usage", "workspace_credits", "usage"]),
  resetsAtMs: v.optional(chatEpochMs),
});

export const ChatViewSchema = v.strictObject({
  accessReview: v.optional(v.picklist(["policy", "settings"])),
  type: v.literal("chat.view"),
  ...ChatWatchFields,
  generation: IdSchema,
  revision: CursorNumberSchema,
  state: v.picklist(["loading", "ready", "error"]),
  status: StatusSchema,
  auth: v.optional(ChatAuthSchema),
  helperDetails: v.optional(v.literal(true)),
  restart: v.optional(v.strictObject({ cut: v.optional(IdSchema), reports: v.optional(IdSchema),
    reportLanes: v.optional(v.pipe(v.array(IdSchema), v.maxLength(CHAT_RESTART_REPORT_LIMIT))) })),
  entries: v.pipe(v.array(ChatEntrySchema), v.maxLength(100)),
  truncated: v.boolean(),
  // `delivered`: Claude has this running turn's prompt (echo, stream or reply), so a message can wait behind it.
  turn: v.optional(v.strictObject({
    id: IdSchema, outcome: ChatTurnOutcomeSchema, usage: v.optional(ChatUsageSchema), delivered: v.optional(v.literal(true)),
  })),
  retry: v.optional(ChatRetrySchema),
  usageLimit: v.optional(ChatUsageLimitSchema),
  model: v.optional(v.strictObject({ configured: v.optional(LabelSchema), actual: v.optional(LabelSchema) })),
  settings: v.optional(ChatSettingsSchema),
  availableModels: v.optional(v.pipe(v.array(ChatModelSchema), v.maxLength(CHAT_MODEL_LIMIT))),
  selectedModel: v.optional(ChatModelSchema),
  ultracodeAvailable: v.optional(v.boolean()),
  ultracodeRefused: v.optional(v.literal(true)),
  // A Codex chat on Default whose thread still runs a model or effort named earlier, because Codex's own default is
  // not known. `model` is its label.
  stillRuns: v.optional(v.strictObject({ model: v.optional(LabelSchema), effort: v.optional(LabelSchema) })),
  context: v.optional(ChatContextSchema),
  legacyTerminal: v.optional(v.picklist(["blocked", "restored"])),
  freshIntentId: v.optional(IdSchema),
  canRecoverFresh: v.optional(v.literal(true)),
  // 26: an error view whose saved chat failed to load; a send tries the load again.
  canRetry: v.optional(v.literal(true)),
  interrupt: v.optional(v.picklist(["available", "stopping", "unconfirmed"])),
  queue: v.optional(ChatQueueSchema),
  // 27: the project lead's drafted lanes, oldest first.
  laneDrafts: v.optional(v.pipe(v.array(LaneDraftSchema), v.minLength(1), v.maxLength(LANE_DRAFT_LIMIT))),
  history: v.optional(historyCursor),
  requests: v.optional(v.pipe(v.array(ChatQuestionRequestSchema), v.maxLength(4))),
  approvals: v.optional(v.pipe(v.array(ChatApprovalRequestSchema), v.maxLength(4))),
  activeRequestId: v.optional(IdSchema),
  message: v.optional(v.pipe(v.string(), v.maxLength(256))),
});

export const ChatPageSchema = v.strictObject({
  type: v.literal("chat.page"), ...ChatWatchFields, before: IdSchema, history: historyCursor,
  entries: v.pipe(v.array(ChatEntrySchema), v.maxLength(100)), gap: v.boolean(),
  approvalDetail: v.optional(ChatApprovalPageSchema),
});

const peekFields = {
  type: v.literal("chat.peek.view"), ...ChatWatchFields, generation: IdSchema, revision: CursorNumberSchema,
};
export const ChatPeekReplySchema = v.strictObject({
  text: filled(CHAT_PEEK_REPLY_UNITS + 1), at: v.optional(TimestampSchema),
});
export const ChatPeekViewSchema = v.variant("state", [
  v.strictObject({ ...peekFields, state: v.literal("loading") }),
  v.strictObject({
    ...peekFields, state: v.literal("ready"), reply: v.optional(ChatPeekReplySchema),
    context: v.optional(ChatContextSchema),
  }),
  v.strictObject({
    ...peekFields, state: v.literal("unavailable"), reason: v.picklist([
      "TARGET_UNAVAILABLE", "HISTORY_UNAVAILABLE", "HISTORY_TIMEOUT", "HISTORY_LIMIT", "CAPACITY", "VIEW_LIMIT",
    ]),
  }),
]);
export type ChatPeekView = v.InferOutput<typeof ChatPeekViewSchema>;
export type ChatPeekReply = v.InferOutput<typeof ChatPeekReplySchema>;
type WithoutPeekFields<T> = T extends ChatPeekView ? Omit<T, keyof typeof peekFields> : never;
export type ChatPeekSummary = WithoutPeekFields<ChatPeekView>;

const ChatActivitySchema = v.strictObject({
  agentId: IdSchema,
  turnId: IdSchema,
  startedAt: TimestampSchema,
  tool: v.optional(filled(CHAT_ACTIVITY_TOOL_UNITS)),
});
const ChatTasksSchema = v.strictObject({
  agentId: IdSchema,
  helpers: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  commands: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  names: v.pipe(v.array(v.pipe(filled(128), v.regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u))), v.maxLength(4)),
});
export type ChatTasks = v.InferOutput<typeof ChatTasksSchema>;

export const ChatActivityFrameSchema = v.strictObject({
  type: v.literal("chat.activity"),
  active: v.array(ChatActivitySchema),
  tasks: v.optional(v.array(ChatTasksSchema)),
  // 31: the last commit Lanehouse made for each open lane, short. In server memory, so a restart forgets it.
  commits: v.optional(v.array(v.strictObject({ agentId: IdSchema, commit: v.pipe(v.string(), v.regex(/^[0-9a-f]{4,64}$/)) }))),
  dirty: v.optional(v.array(IdSchema)),
  // 31: the chats whose queue is paused with messages in it.
  paused: v.optional(v.array(IdSchema)),
  restartCuts: v.optional(v.array(IdSchema)),
  restartReports: v.optional(v.array(IdSchema)),
  leadAsks: v.optional(v.array(v.strictObject({
    agentId: IdSchema, requestId: IdSchema, held: v.optional(v.literal(true)),
    pass: v.optional(v.strictObject({ reason: filled(500), suggestion: filled(500) })),
  }))),
});
export type ChatActivity = v.InferOutput<typeof ChatActivitySchema>;
export type ChatActivityFrame = v.InferOutput<typeof ChatActivityFrameSchema>;

export type ChatEntry = v.InferOutput<typeof ChatEntrySchema>;
export type ChatCompaction = v.InferOutput<typeof ChatCompactionSchema>;
export type ChatRetry = v.InferOutput<typeof ChatRetrySchema>;
export type ChatUsageLimit = v.InferOutput<typeof ChatUsageLimitSchema>;
export type ChatView = v.InferOutput<typeof ChatViewSchema>;
export type ChatProfile = v.InferOutput<typeof ChatProfileSchema>;
export type ChatAuth = v.InferOutput<typeof ChatAuthSchema>;
export type ChatTurnOutcome = v.InferOutput<typeof ChatTurnOutcomeSchema>;
export type ChatUsage = v.InferOutput<typeof ChatUsageSchema>;
export type ChatPage = v.InferOutput<typeof ChatPageSchema>;
export type ChatStepOutputPage = v.InferOutput<typeof ChatStepOutputPageSchema>;
export type ChatQuestion = v.InferOutput<typeof ChatQuestionSchema>;
export type ChatQuestionRequest = v.InferOutput<typeof ChatQuestionRequestSchema>;
export type ChatEntryQuestion = v.InferOutput<typeof ChatEntryQuestionSchema>;
export type ChatQuestionReply = v.InferOutput<typeof ChatQuestionReplySchema>;
export type ChatRequestState = v.InferOutput<typeof ChatRequestStateSchema>;
export type ChatApprovalSummary = v.InferOutput<typeof ChatApprovalSummarySchema>;
export type ChatApprovalRequest = v.InferOutput<typeof ChatApprovalRequestSchema>;
export type ChatApprovalPage = v.InferOutput<typeof ChatApprovalPageSchema>;
export type ChatEntryApproval = v.InferOutput<typeof ChatEntryApprovalSchema>;
