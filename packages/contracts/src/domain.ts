import * as v from "valibot";

export const IdSchema = v.pipe(v.string(), v.uuid());
export const CursorNumberSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const TimestampSchema = v.pipe(v.string(), v.isoTimestamp(), v.endsWith("Z"));
export const LABEL_MAX_LENGTH = 128;
export const LabelSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(LABEL_MAX_LENGTH), v.regex(/^[^\x00-\x1f\x7f]+$/u));
export const CONVERSATION_PLACEHOLDER_TITLE = "Claude chat";

export function cleanChatTitle(title: string) {
  // Keep ZWJ for joined emoji, but require a visible character to use the title.
  const cleaned = title.replace(/[\p{Cc}\p{Cs}[\p{Cf}--\u200d]\u2028\u2029]/gv, "").trim();
  // Some letters and symbols are blank, including Hangul fillers and Braille blank.
  const visible = /[[\p{L}\p{N}\p{S}\p{P}]--[\p{Default_Ignorable_Code_Point}\u2800]]/v;
  return visible.test(cleaned) ? cleaned : "";
}

export const KeySchema = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9_-]{0,63}$/));
export const RootSchema = v.pipe(v.string(), v.maxLength(1024), v.regex(/^\/[^\x00-\x1f\x7f]*$/u));

export function validProjectFolderName(name: string) {
  return /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ._-]*[\p{L}\p{M}\p{N}])?$/u.test(name) &&
    !/\p{Default_Ignorable_Code_Point}/u.test(name) && [...name].length <= 80 &&
    new TextEncoder().encode(name).length <= 240;
}
export const StatusValueSchema = v.picklist([
  "working", "waiting_approval", "waiting_question", "waiting", "ready", "exited", "unknown",
]);
export const StatusSchema = v.strictObject({
  value: StatusValueSchema,
  source: v.picklist(["terminal", "hook", "protocol", "lifecycle"]),
  observedAt: TimestampSchema,
  reason: v.optional(v.picklist(["holder_lost", "holder_unavailable", "start_unconfirmed", "stale", "failed"])),
});

export const ProjectSchema = v.strictObject({
  id: IdSchema, root: RootSchema,
  lead: v.optional(v.strictObject({ name: LabelSchema, sessionId: IdSchema })),
});
export const GitCommitSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/));
export const WorktreeStateSchema = v.picklist(["creating", "ready", "missing", "removed"]);
export const WorktreeSchema = v.strictObject({
  id: IdSchema, projectId: IdSchema, root: RootSchema, branch: v.optional(LabelSchema),
  // Set only on folders Lanehouse created. Rows without it are never removed by Lanehouse.
  origin: v.optional(v.literal("lanehouse")),
  // The git worktree top level; `root` is the chat folder, which is a subfolder for a subfolder project.
  checkout: v.optional(RootSchema),
  baseRef: v.optional(LabelSchema), baseCommit: v.optional(GitCommitSchema),
  createdAt: v.optional(TimestampSchema), state: v.optional(WorktreeStateSchema),
});
// `bypass` is the saved Full access selection for either agent.
export const ChatPermissionModeSchema = v.picklist(["default", "acceptEdits", "plan", "auto", "bypass"]);
// Claude Code's effort levels (SDK EffortLevel), also understood by Codex.
export const ClaudeEffortLevelSchema = v.picklist(["low", "medium", "high", "xhigh", "max"]);
export const EffortLevelSchema = v.picklist([...ClaudeEffortLevelSchema.options, "ultra", "persistent"]);
// An effort as a chat shows it: a level or the provider's own Default.
export const SentEffortSchema = v.union([EffortLevelSchema, v.literal("default")]);
export const ChatSettingsSchema = v.strictObject({
  model: v.optional(LabelSchema), mode: v.optional(ChatPermissionModeSchema), effort: v.optional(EffortLevelSchema),
  ultracode: v.optional(v.boolean()),
});
export const SessionSchema = v.strictObject({
  id: IdSchema, projectId: IdSchema, worktreeId: IdSchema, title: LabelSchema,
  createdAt: TimestampSchema, updatedAt: TimestampSchema, closedAt: v.optional(TimestampSchema),
  chatSettings: v.optional(ChatSettingsSchema),
  latestReply: v.optional(v.strictObject({
    agentId: IdSchema, turnId: IdSchema, seen: v.boolean(), revision: v.optional(CursorNumberSchema),
  })),
});
export const AgentSchema = v.strictObject({
  id: IdSchema, sessionId: IdSchema, worktreeId: IdSchema,
  role: KeySchema, profile: KeySchema,
  mode: v.picklist(["terminal", "protocol"]),
  capabilities: v.pipe(v.array(v.picklist(["terminal", "timeline", "typed_question", "typed_approval", "native_resume"])), v.maxLength(5)),
  status: StatusSchema, activeTurnId: v.optional(IdSchema),
});
const columns = v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(1000));
export const GridSchema = v.strictObject({ cols: columns, rows: columns });
export const ExitSchema = v.strictObject({
  observedAt: TimestampSchema,
  code: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(255))),
  signal: v.optional(v.pipe(v.string(), v.regex(/^SIG[A-Z0-9]{1,12}$/))),
  cleanupFailed: v.optional(v.boolean()),
  incomplete: v.optional(v.boolean()),
  reason: v.optional(v.picklist(["holder_lost", "unknown", "start_failed", "start_unconfirmed", "inventory_missing"])),
});
export const TerminalSchema = v.strictObject({
  id: IdSchema, holderEpoch: IdSchema, sessionId: IdSchema, worktreeId: IdSchema,
  agentId: v.optional(IdSchema), name: LabelSchema,
  spawnOrdinal: v.pipe(CursorNumberSchema, v.minValue(1)),
  lifecycle: v.picklist(["starting", "running", "stopping", "exited", "unknown"]),
  createdAt: TimestampSchema, grid: GridSchema, exit: v.optional(ExitSchema),
});
export const RequestSummarySchema = v.strictObject({
  id: IdSchema, agentId: IdSchema, turnId: v.optional(IdSchema), generation: IdSchema,
  revision: CursorNumberSchema, kind: v.picklist(["question", "approval"]),
  surface: v.picklist(["terminal", "typed"]),
  programInput: v.optional(v.literal(true)),
});
// A lane (since protocol 25), computed by the server from its chat and its saved report. It is never
// stored as a row of its own. The lane's chat keeps its session and agent rows; this row points at them.
export const LaneStateSchema = v.picklist([
  "starting", "working", "waiting_on_you", "reported", "ended_without_status", "stopped", "closed",
]);
const laneText = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max), v.regex(/^[^\x00-\x1f\x7f]+$/u));
export const LaneSchema = v.strictObject({
  id: IdSchema, sessionId: IdSchema, projectId: IdSchema, worktreeId: IdSchema,
  parentAgentId: v.optional(IdSchema),
  title: LabelSchema, role: KeySchema, provider: v.picklist(["claude", "terminal"]),
  state: LaneStateSchema,
  stoppedByUser: v.optional(v.literal(true)),
  // The report of the chat's current turn: the mapped kind, the STATUS word as the lane wrote it, and its line.
  report: v.optional(v.strictObject({
    kind: v.picklist(["DONE", "CHECKPOINT", "BLOCKED"]),
    word: laneText(32), line: laneText(240), resultPath: v.optional(laneText(1024)),
  })),
  startedAt: TimestampSchema, closedAt: v.optional(TimestampSchema),
});
export const EntityTypeSchema = v.picklist(["project", "worktree", "session", "agent", "terminal", "request", "lane"]);
export const EntitySchema = v.variant("entity", [
  v.strictObject({ entity: v.literal("project"), value: ProjectSchema }),
  v.strictObject({ entity: v.literal("worktree"), value: WorktreeSchema }),
  v.strictObject({ entity: v.literal("session"), value: SessionSchema }),
  v.strictObject({ entity: v.literal("agent"), value: AgentSchema }),
  v.strictObject({ entity: v.literal("terminal"), value: TerminalSchema }),
  v.strictObject({ entity: v.literal("request"), value: RequestSummarySchema }),
  v.strictObject({ entity: v.literal("lane"), value: LaneSchema }),
]);
export const ChangeSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("upsert"), row: EntitySchema }),
  v.strictObject({ kind: v.literal("remove"), entity: EntityTypeSchema, id: IdSchema }),
]);

export type Project = v.InferOutput<typeof ProjectSchema>;
export type Worktree = v.InferOutput<typeof WorktreeSchema>;
export type Session = v.InferOutput<typeof SessionSchema>;
export type ChatSettings = v.InferOutput<typeof ChatSettingsSchema>;
export type ChatPermissionMode = v.InferOutput<typeof ChatPermissionModeSchema>;
export type EffortLevel = v.InferOutput<typeof EffortLevelSchema>;
export type SentEffort = v.InferOutput<typeof SentEffortSchema>;
// The model and level every new Claude chat and lane starts on, chosen by Lanehouse
// itself, not by Claude Code's settings. "opus" is the CLI's own id for Opus 5.5 (supportedModels, CLI 2.1.353),
// which measures a 1M window. A chat keeps whatever it saves later; Claude Code's own setting stays a choice.
export const CLAUDE_CHAT_DEFAULT = { model: "opus", effort: "medium" } as const satisfies ChatSettings;
// The default pair is known to go together, so it is trusted while no model list can confirm the level.
export function isClaudeChatDefault(settings: Pick<ChatSettings, "model" | "effort"> | undefined) {
  return settings?.model === CLAUDE_CHAT_DEFAULT.model && settings.effort === CLAUDE_CHAT_DEFAULT.effort;
}
export type Agent = v.InferOutput<typeof AgentSchema>;
export type Status = v.InferOutput<typeof StatusSchema>;
export type Terminal = v.InferOutput<typeof TerminalSchema>;
export type Grid = v.InferOutput<typeof GridSchema>;
export type Exit = v.InferOutput<typeof ExitSchema>;
export type Lane = v.InferOutput<typeof LaneSchema>;
export type LaneStateValue = v.InferOutput<typeof LaneStateSchema>;
export type Entity = v.InferOutput<typeof EntitySchema>;
export type Change = v.InferOutput<typeof ChangeSchema>;

/** A folder Lanehouse created that is there, or was found gone: the close dialog offers to remove it, and a closed lane
 * names it as its worktree. */
export function canRemoveWorktree(row: Worktree | undefined) {
  return row?.origin === "lanehouse" && (row.state === "ready" || row.state === "missing");
}
