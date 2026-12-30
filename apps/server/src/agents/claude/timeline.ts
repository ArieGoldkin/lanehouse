import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { safeParse } from "valibot";
import {
  CHAT_ACTIVITY_TOOL_UNITS, CHAT_PEEK_REPLY_UNITS, COMMAND_NAME, IdSchema, TimestampSchema, type ChatEntry, type ChatEntryQuestion,
  type ChatCompaction, type ChatEntryApproval, type ChatPeekReply, type ChatPeekSummary,
} from "../../../../../packages/contracts/src/index.ts";
import { reportOf } from "../../lanes/report-prompt.ts";
import { isWithinWorkspace } from "../../workspace.ts";
import type { ApprovalOutcome, Binding } from "../conversation-state.ts";
import {
  APPROVAL_REFUSAL, TOOL_DECLINED, agentToolDescription, approvalExcerpt, approvalRow, approvalToolName, isAgentTool, isReviewableApprovalTool,
} from "./approvals.ts";
import type { ClaudePort } from "./port.ts";
import type { DisplayMessage } from "./compact-history.ts";
import type { SavedStepOutput } from "../chat-core.ts";

const MAX_MESSAGES = 500;
const MAX_ENTRY_CHARS = 16_000;
// `text` is cut to 16k characters for display; `full` is the whole message, for reading a report at its end.
export type LastReply = {
  text: string; full: string; at?: string; turnId?: string; messageId?: string; position?: number;
  reported?: Pick<LastReply, "text" | "position">;
};
export type ReportReplyRef = { turnId: string; messageId?: string };
const MAX_LIVE_ENTRIES = 100;
const MAX_TOOL_PREVIEW = 1200;
export const PEEK_HISTORY_FILE_BYTES = 16 * 1024 * 1024;
const PEEK_HISTORY_MESSAGES = 4096;
export const QUESTION_TOOL = "AskUserQuestion";
const WAIT_ONLY_TOOLS = new Set([QUESTION_TOOL, "WaitForMcpServers"]);
export const BACKGROUND_WAKE = "Background work finished.";
export const MONITOR_WAKE = "A watched command reported something.";

export function backgroundTaskNotice(status: unknown, description: string | undefined) {
  const verb = status === "failed" || status === "stopped" ? status : "finished";
  if (description) return `Background task ${verb}: "${description}".`;
  return verb === "finished" ? BACKGROUND_WAKE : `Background task ${verb}.`;
}

// The text Lanehouse returns to Claude when the user declines; a saved error result with it was a decline.
export const DECLINED = "The user declined to answer these questions.";
export const INTERRUPTED_WITHOUT_PROMPT = "interrupted-without-prompt:";
export type HistoryAnchor = { offset: number; uuid: string; interruptMarker?: true };
type HistoryWindow = { start: number; end: number };
type ApprovalHistory = (toolUseIds: string[]) => ReadonlyMap<string, ApprovalOutcome>;
type LiveTools = { turnId: string; running: Map<string, string | undefined>; finished: Set<string> };
type Tool = NonNullable<ChatEntry["tool"]>;
type Failure = NonNullable<Tool["failure"]>;
const USER_DENIAL_OR_STOP = "The user doesn't want to proceed with this tool use.";
const COMMAND_ABORTED = "Command was aborted before completion";
const TOOL_PATH_FIELDS = ["file_path", "notebook_path", "path", "filename", "fileName"];

function inactiveApproval(approval: ChatEntryApproval | undefined) {
  return approval?.state === "denied" || approval?.state === "cancelled" || approval?.state === "ended";
}

function activityToolLabel(name: string | undefined) {
  if (!name) return;
  if (name === "Bash") return "Shell";
  const display = name.startsWith("mcp__") ? /^mcp__(.*?)__/u.exec(name)?.[1] : name;
  return label(display, CHAT_ACTIVITY_TOOL_UNITS);
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function internalSavedUser(item: SessionMessage) {
  if (item.type !== "user") return false;
  if (helperHandback(record(item).origin)) return true;
  const { isCompactSummary, isCompletedLocalCommand } = record(item);
  if (isCompactSummary === true) return true;
  if (isCompletedLocalCommand !== true) return false;
  const text = textContent(record(item.message).content);
  return claudePromptText(text) === text;
}

export function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => record(block).type === "text" && typeof record(block).text === "string")
    .map((block) => record(block).text as string).join("\n");
}

function claudePromptText(text: string): string {
  if (!/^<command-(?:name|message)>/u.test(text)) return text;

  const fields = new Map<string, string>();
  let end = 0;
  for (const match of text.matchAll(/<command-(name|message)>([^<>]*)<\/command-\1>\s*/guy)) {
    const [, field, value] = match;
    if (!field || value === undefined || fields.has(field)) return text;
    fields.set(field, value.trim());
    end = match.index + match[0].length;
  }

  const name = fields.get("name");
  if (!name?.startsWith("/") || !COMMAND_NAME.test(name.slice(1))) return text;
  const message = fields.get("message");
  if (message !== undefined && message !== name.slice(1)) return text;
  if (end === text.length) return name;

  // Claude writes the arguments verbatim, so a closing tag can also appear inside them.
  const args = /^<command-args>([\s\S]*)<\/command-args>\s*$/u.exec(text.slice(end))?.[1]?.trim();
  return args === undefined ? text : args ? `${name} ${args}` : name;
}

export function providerTimestamp(value: unknown) {
  const result = safeParse(TimestampSchema, value);
  return result.success ? result.output : undefined;
}

export function isInterruptPlaceholder(message: unknown, followsInterrupt = false) {
  const { model, content } = record(message);
  return (followsInterrupt || model === "<synthetic>") && textContent(content).trim() === "No response requested.";
}

export function isPeekFinal(frame: unknown) {
  const wrapper = record(frame);
  const message = record(wrapper.message);
  return wrapper.aborted !== true && wrapper.interruptedByShutdown !== true && !wrapper.error
    && message.aborted !== true && message.model !== "<synthetic>";
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 160;
}

function preview(value: unknown): string {
  if (value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return shorten(text, MAX_TOOL_PREVIEW);
}

function shorten(text: string, limit: number) {
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…" : text;
}

function toolSummary(name: string, fields: [string, unknown][]) {
  if (isAgentTool(name)) return agentToolDescription(fields.find(([key]) => key === "description")?.[1]);
  for (const key of ["command", "cmd", "script", "file_path", "notebook_path", "path", "filename", "fileName"]) {
    const value = fields.find(([field]) => field === key)?.[1];
    if (typeof value === "string" && value.trim()) {
      const shown = name === "Bash" || name === "Shell" ? stepText(value) : value;
      return shorten(shown.trim(), 400) || undefined;
    }
  }
  const items = fields.slice(0, 3).map(([key, value]) =>
    `${shorten(key, 40)}: ${shorten(preview(value).replace(/\s+/gu, " "), 80)}`);
  if (items.length) return items.join(" · ") + (fields.length > items.length ? " · …" : "");
}

export function stepText(value: string) {
  return value.replace(/\r\n?/gu, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\u3164]/gu, "");
}

export function stepTitle(value: unknown) {
  if (typeof value === "string") return label(stepText(value).replace(/\s+/gu, " "), 400);
}

export function stepCommand(value: unknown, max: number, shortened = false) {
  if (typeof value !== "string") return;
  const text = stepText(value);
  return (shortened && text.length <= max ? shorten(text + "…", max) : shorten(text, max)) || undefined;
}

export function stepPath(value: unknown, cwd?: string) {
  // This is a display label. Keep the provider path for all approval and file operations.
  return stepTitle(typeof value === "string" && cwd && isAbsolute(value) && isWithinWorkspace(cwd, value)
    ? relative(cwd, value) || "." : value);
}

function describeTool(name: string, input: Record<string, unknown>, path?: string): Partial<Tool> {
  const query = stepTitle(input.pattern ?? input.query);
  const description = stepTitle(input.description);
  switch (name) {
    case "Bash": case "Shell": return { action: "run", description: description ?? stepTitle(input.command),
      command: stepCommand(input.command, 400) };
    case "Read": return { action: "read", description: description ?? (path && stepTitle("Read " + path)) };
    case "Edit": case "MultiEdit": case "Write": case "NotebookEdit":
      return { action: "edit", description: description ?? (path && stepTitle((name === "Write" ? "Write " : "Edit ") + path)) };
    case "Grep": case "Glob":
      return { action: "search", description: description ?? (query && stepTitle("Search for " + query)) };
    case "WebSearch": case "WebFetch":
      return { action: "web", description: description ?? (query && stepTitle("Search for " + query)) };
    default: return { description };
  }
}

export function helperStep(name: string, input: unknown, cwd: string) {
  const fields = record(input);
  const path = TOOL_PATH_FIELDS.find((key) => fields[key] != null);
  if (isAgentTool(name)) return agentToolDescription(fields.description) ?? "Helper";
  const label = describeTool(name, fields, path ? stepPath(fields[path], cwd) : undefined).description ?? stepTitle(name);
  if ((name === "Bash" || name === "Shell") && typeof fields.command === "string" && fields.command !== label) {
    return label ? `${label}\n${fields.command}` : fields.command;
  }
  return label;
}

export function stepPreview(value: string): Pick<Tool, "output" | "omittedLines"> {
  const text = stepText(value);
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  let line = end;
  for (let count = 0; count < 3; count++) line = line > 0 ? text.lastIndexOf("\n", line - 1) : -1;
  let start = Math.max(line + 1, text.length - MAX_TOOL_PREVIEW, 0);
  if (start === 0) return { output: text, omittedLines: undefined };
  if (/^[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start++;
  const prefix = text.slice(0, start);
  return { output: text.slice(start), omittedLines: (prefix.match(/\n/gu)?.length ?? 0) + (prefix.endsWith("\n") ? 0 : 1) };
}

function diagnostic(output: string, preferError = false, partial = false) {
  const lines = stepText(output).split("\n").map((line) => line.trim()).filter(Boolean);
  if (partial) lines.pop(); // Claude can cut the retained text mid-line.
  return (preferError ? lines.findLast((line) => /(?:^|\b)(?:error|fatal|failed|exception|not found)\b/iu.test(line)) : undefined)
    ?? (partial ? undefined : lines.at(-1));
}

export function stepFailure(kind: Failure["kind"], reason: string): Failure {
  return { kind, reason: limit(stepTitle(reason) ?? "The step failed.", 320) };
}

export function exitFailure(code: number, output: string, partial = false) {
  const reason = diagnostic(output, true, partial);
  return stepFailure("exit", "Exit code " + code + (reason ? ": " + reason : ""));
}

function hookMessage(text: string, name: string) {
  const header = "PreToolUse:" + name + " hook error: ";
  if (!text.startsWith(header)) return;
  const limit = 4096;
  const body = text.slice(header.length, header.length + limit + 1);
  const newline = body.search(/[\r\n]/u);
  const line = body.slice(0, newline < 0 ? limit : newline).trim();
  if (!line.startsWith("[")) return line || "The hook blocked this step.";
  const end = newline < 0 && body.length > limit ? -1 : line.lastIndexOf("]: ");
  return (end < 0 ? "" : line.slice(end + 3).trim()) || "The hook blocked this step.";
}

const outputTruncated = (text: string) => /\[\d+ (?:characters|lines) truncated\]/u.test(text);

function interruptedResult(text: string | undefined) {
  return [USER_DENIAL_OR_STOP, COMMAND_ABORTED, APPROVAL_REFUSAL.ended].find((prefix) => text?.startsWith(prefix));
}

function isToolNotice(text: string) {
  return !!interruptedResult(text) || text.trim() === TOOL_DECLINED;
}

// The wrapper belongs to the provider; it is not command output. Only a marked tail is presented as the end.
export function spilledOutput(content: string, result: Record<string, unknown> = {}) {
  if (!content.startsWith("<persisted-output>") && typeof result.persistedOutputPath !== "string") return;
  const size = result.persistedOutputSize;
  const header = content.split("\n").find((line) => line.includes("Output too large ("));
  const amount = header && /Output too large \(([\d.]+)\s*([KMGT]?B)\)/u.exec(header);
  const reported = amount ? Math.round(Number(amount[1]) * 1024 ** ["B", "KB", "MB", "GB", "TB"].indexOf(amount[2]!)) : undefined;
  const exactBytes = typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : undefined;
  const totalBytes = exactBytes ?? (Number.isSafeInteger(reported) ? reported : undefined);
  const excerpt = /(?:^|\n)Preview \((?:first [^)\n]+|start and end)\):[ \t]*\n([\s\S]*?)(?:\n<\/persisted-output>|$)/u.exec(content)?.[1];
  const stdout = typeof result.stdout === "string" ? result.stdout : undefined;
  const tail = stdout && result.stdoutHoldsOutputEnd === true
    ? stdout.split("\n[… output cut here; the full output was saved to a file …]\n").at(-1)
    : excerpt?.split(/\n\[… [\d.]+ [KMGT]?B omitted …\]\n/u).at(1);
  return { totalBytes, exactBytes, excerpt: stdout ?? excerpt, tail };
}

function toolError(tool: Tool, text: string, hook: string | undefined, meta: Record<string, unknown>, partial: boolean) {
  if (tool.failure) return tool.failure;
  if (hook !== undefined || meta.refused_by === "hook") {
    return stepFailure("hook", "Your own hook refused this: " + (hook ?? diagnostic(text) ?? "The hook blocked this step."));
  }
  const interrupted = interruptedResult(text);
  if (interrupted) return stepFailure("failed", interrupted);
  if (Object.values(APPROVAL_REFUSAL).includes(text.trim())) {
    return stepFailure("lanehouse", "Lanehouse refused this: " + text.trim());
  }
  const exit = tool.name === "Bash" && /^Exit code (\d+)(?:\r?\n|$)/u.exec(text);
  if (exit) return exitFailure(Number(exit[1]), text.slice(exit[0].length), partial);
  if (meta.refused_by === "rule" || meta.refused_by === "auto_mode") {
    return stepFailure("refused", diagnostic(text) ?? "The step was refused.");
  }
  return stepFailure("failed", diagnostic(text) ?? "The step failed.");
}

export type KeptNotice = { entry: ChatEntry; after?: string };

export class Timeline {
  private readonly entries = new Map<string, ChatEntry>();
  private liveTools?: LiveTools;
  private readonly models = new Map<string, Map<number, { final: boolean; text?: string }>>();
  private current?: string;
  // The uncut text blocks of the last assistant message that had text: a lane's report line can sit past the 16k
  // characters an entry keeps.
  private fullText?: { id: string; blocks: Map<number, string> };
  private readonly seen = new Set<string>();
  private readonly sources = new Map<string, HistoryAnchor>();
  private readonly historyHelpers = new Map<string, { name?: string; turnId?: string }>();
  private readonly wakeIds = new Map<string, string>();
  historyHead?: HistoryAnchor;
  historySource?: HistoryAnchor;
  latestReply?: ChatPeekReply;
  readonly savedHelpers = new Map<string, { id?: string; name: string; outcome: string; prompt?: string; result?: string; resumed?: boolean }>();
  peekHistoryReason?: "HISTORY_LIMIT" | "HISTORY_UNAVAILABLE";
  truncated = false;
  hasEarlierRows = false;
  hasSavedHistory = false;
  model?: string;
  approvalTurn?: string;

  constructor(private readonly now: () => number, private readonly approvals?: ReadonlyMap<string, ApprovalOutcome>,
    private readonly cwd?: string, private readonly historyWindow?: HistoryWindow) {}

  get rows() { return [...this.entries.values()]; }
  hasRow(id: string) { return this.entries.has(id); }
  origin(id: string) {
    const source = this.sources.get(id);
    if (source || !id.startsWith(INTERRUPTED_WITHOUT_PROMPT)) return source;
    const marker = this.sources.get(`interrupted:${id.slice(INTERRUPTED_WITHOUT_PROMPT.length)}`);
    return marker?.interruptMarker ? marker : undefined;
  }

  runningToolLabel(turnId: string) {
    if (this.liveTools?.turnId !== turnId) return;
    let latest: string | undefined;
    for (const name of this.liveTools.running.values()) latest = name;
    return latest;
  }

  private trackTool(id: string, name: string, turnId: string | undefined, finished: boolean) {
    if (!turnId || this.historySource) return;
    const cleanedName = label(name.replace(/[\p{Cf}\u3164]/gu, ""), name.length);
    if (cleanedName && WAIT_ONLY_TOOLS.has(cleanedName)) return;
    if (this.liveTools?.turnId !== turnId) {
      this.liveTools = { turnId, running: new Map(), finished: new Set() };
    }
    const tools = this.liveTools;
    if (finished) {
      tools.running.delete(id);
      tools.finished.add(id);
    } else if (!tools.finished.has(id) && !tools.running.has(id)) {
      tools.running.set(id, activityToolLabel(cleanedName));
    }
  }

  user(id: string, text: string, turnId?: string, at?: string, streaming = false) {
    if (!identifier(id) || !text) return;
    const report = reportOf(id, text);
    this.put({ id, role: "user", text, at, turnId, streaming, ...(report && { report }) });
  }

  providerUser(id: string, text: string, turnId?: string, at?: string, move = false) {
    if (move) this.movePendingPrompt(id);
    this.user(id, claudePromptText(text), turnId, at);
  }

  movePendingPrompt(id: string) {
    const prompt = this.entries.get(id);
    if (prompt?.role !== "user" || !prompt.streaming) return;
    this.entries.delete(id);
    this.entries.set(id, prompt);
  }

  settlePrompt(id: string, delivered: boolean) {
    const entry = this.entries.get(id);
    if (entry?.role !== "user" || !entry.streaming) return;
    if (delivered) this.put({ ...entry, streaming: false });
    else this.entries.delete(id);
  }

  notice(text: string, turnId?: string, before?: string): ChatEntry {
    const entry: ChatEntry = { id: crypto.randomUUID(), role: "notice", text, turnId, at: this.timestamp(), streaming: false };
    this.put(entry);
    if (before && this.entries.has(before)) {
      const rows = this.rows;
      this.entries.clear();
      for (const row of rows) {
        if (row.id === before) this.entries.set(entry.id, entry);
        if (row.id !== entry.id) this.entries.set(row.id, row);
      }
    }
    return entry;
  }

  wakeNotice(id: string, text: string, turnId: string | undefined, at = this.timestamp()) {
    this.put({ id, role: "notice", text, turnId, at, helper: this.entries.get(id)?.helper, streaming: false });
  }

  helperNotice(id: string, text: string, turnId?: string, at?: string) {
    const prior = this.entries.get(id);
    if (prior?.helper && prior.text === text) return false;
    this.put({ id, text, role: "notice", helper: true, turnId: prior?.turnId ?? turnId, at: prior?.at ?? at ?? this.timestamp(), streaming: false });
    return true;
  }

  compact(nativeId: unknown, compaction: ChatCompaction, turnId?: string, at = this.timestamp(), olderReadable = false) {
    if (typeof nativeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(nativeId)) return;
    const id = "compact:" + nativeId;
    if (this.entries.has(id)) return;
    const text = olderReadable ? "Conversation compacted · older messages stay readable here" : "Conversation compacted";
    this.put({ id, role: "notice", text, compaction, turnId, at, streaming: false });
  }

  wakeAlias(key: string, id?: string) {
    if (id) this.wakeIds.set(key, id);
    const alias = this.wakeIds.get(key);
    return alias && this.entries.has(alias) ? alias : undefined;
  }

  retagWake(oldTurn: string, newTurn: string) {
    if (this.liveTools?.turnId === oldTurn) this.liveTools.turnId = newTurn;
    for (const entry of this.entries.values()) {
      if (entry.turnId === oldTurn && entry.role !== "user") this.put({ ...entry, turnId: newTurn });
    }
  }

  // A notice that outlives a reading of the history, and the row it goes back under: the last reply or tool row, since
  // Codex gives a prompt and a notice another id each time.
  keptNotice(text: string): KeptNotice {
    const after = this.rows.findLast(({ role }) => role === "assistant" || role === "tool")?.id;
    return { entry: this.notice(text), after };
  }

  // Puts them back, in their order, once the history was read again. Not one whose row is not in the history read.
  restore(kept: readonly KeptNotice[]) {
    const missing = kept.filter(({ entry }) => !this.entries.has(entry.id));
    if (!missing.length) return;
    const rows = this.rows;
    this.entries.clear();
    for (const row of rows) {
      this.entries.set(row.id, row);
      for (const { entry, after } of missing) if (after === row.id) this.entries.set(entry.id, entry);
    }
  }

  interrupted(turnId: string, placement: "after-prompt" | "standalone" = "after-prompt") {
    const prefix = placement === "after-prompt" ? "interrupted:" : INTERRUPTED_WITHOUT_PROMPT;
    this.put({
      id: `${prefix}${turnId}`, role: "notice", turnId, streaming: false,
      text: "This reply was interrupted. The assistant may have already taken actions.",
    });
  }

  partial(frame: Record<string, unknown>, turnId: string) {
    if (!this.once(frame.uuid)) return;
    const event = record(frame.event);
    const message = record(event.message);
    const id = message.id;
    if (event.type === "message_start" && identifier(id)) {
      this.current = id;
      this.blocks(id);
      this.observeModel(message.model);
      return;
    }
    const index = event.index;
    if (!this.current || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > 1024) return;
    const blocks = this.blocks(this.current);
    if (blocks.get(index)?.final) return;
    if (event.type === "content_block_start") {
      const block = record(event.content_block);
      const text = block.type === "text" ? textContent(block.text) : undefined;
      blocks.set(index, { final: false, text });
      this.toolUse(block, turnId, undefined, this.timestamp());
      if (text) this.assistant(this.current, index, text, true, turnId, undefined, this.timestamp());
    } else if (event.type === "content_block_delta") {
      const delta = record(event.delta);
      if (delta.type !== "text_delta" || typeof delta.text !== "string") return;
      const text = this.bound((blocks.get(index)?.text ?? "") + delta.text);
      blocks.set(index, { final: false, text });
      this.assistant(this.current, index, text, true, turnId, undefined, this.timestamp());
    }
  }

  final(message: unknown, uuid?: unknown, turnId?: string, at?: string, receivedAt?: string, peekEligible = true) {
    if (!this.once(uuid)) return;
    const { id, content, model } = record(message);
    if (!identifier(id) || !Array.isArray(content)) return;
    this.observeModel(model);
    const blocks = this.blocks(id);
    const complete = content.length > 1 && [...blocks.keys()].every((index) => index < content.length);
    let after = -1;
    for (const [index, value] of content.entries()) {
      const block = record(value);
      const text = block.type === "text" && typeof block.text === "string" ? block.text : undefined;
      const slot = complete ? index : this.finalSlot(blocks, text, after);
      after = slot;
      blocks.set(slot, { final: true, text: text === undefined ? undefined : this.bound(text) });
      this.toolUse(block, turnId, at, receivedAt);
      if (text !== undefined && this.acceptsRow(`${id}:${slot}`)) {
        if (this.fullText?.id !== id) this.fullText = { id, blocks: new Map() };
        this.fullText.blocks.set(slot, text);
        if (peekEligible) this.latestReply = peekReply(text, at) ?? this.latestReply;
        this.assistant(id, slot, text, false, turnId, at, receivedAt);
      }
    }
  }

  results(content: unknown, frame: Record<string, unknown> = {}) {
    if (!Array.isArray(content)) return;
    const results = content.filter((value) => record(value).type === "tool_result");
    const detail = results.length === 1 ? record(frame.tool_use_result ?? frame.toolUseResult) : {};
    const metadata = Array.isArray(frame.tool_result_meta) ? frame.tool_result_meta.map(record) : [];
    for (const value of results) {
      const block = record(value);
      if (block.type !== "tool_result" || !identifier(block.tool_use_id)) continue;
      const id = `tool:${block.tool_use_id}`;
      const tools = this.liveTools;
      // A result may arrive after its display row has been evicted.
      if (tools?.running.delete(id)) tools.finished.add(id);
      const prior = this.entries.get(id);
      const failed = block.is_error === true;
      const saved = this.historyHelpers.get(id);
      this.historyHelpers.delete(id);
      const agent = isAgentTool(prior?.tool?.name ?? "");
      const key = `helper:${block.tool_use_id}`;
      if ((agent || saved) && detail.status === "completed" && (prior || this.acceptsRow(key))) {
        const name = helperText(prior?.tool?.inputSummary ?? saved?.name) ?? "Helper";
        this.savedHelpers.set(key, { id: label(detail.agentId), name, outcome: failed ? "failed" : "completed",
          prompt: typeof detail.prompt === "string" ? detail.prompt : undefined, result: textContent(detail.content) });
        this.helperNotice(key, helperResult(name, failed ? "failed" : "completed",
          helperText(textContent(detail.content))), prior?.turnId ?? saved?.turnId, providerTimestamp(frame.timestamp));
      }
      if (!prior?.tool) continue;
      const output = textContent(block.content) || preview(block.content);
      const meta = metadata.find(({ id }) => id === block.tool_use_id) ?? {};
      const hook = failed ? hookMessage(output, prior.tool.name)
        ?? (meta.refused_by === "hook" ? "The hook blocked this step." : undefined) : undefined;
      const spill = hook === undefined ? spilledOutput(output, detail) : undefined;
      const legacy = agent || !!prior.question;
      const notice = !legacy && failed && isToolNotice(output);
      const partial = !legacy && !notice && (!!spill || outputTruncated(hook ?? output));
      const answers = new Map(Object.entries(prior.question && !failed ? record(detail.answers) : {}).slice(0, 4).flatMap(([question, answer]) =>
        typeof answer === "string" ? questionItems({ questions: [{ question }] }).map(({ text }) => [text, limit(answer, 600)] as const) : []));
      const presented = legacy ? { output: preview(output) }
        : notice ? { output: undefined, omittedLines: undefined, partial: undefined, totalBytes: undefined }
        : spill ? { output: spill.tail && stepPreview(spill.tail).output, omittedLines: undefined }
        : stepPreview(hook ?? output);
      const failure = failed && !legacy ? toolError(prior.tool, spill ? "" : output, hook, meta, partial) : prior.tool.failure;
      this.put({
        ...prior, streaming: false, tool: { ...prior.tool, ...presented, failure,
          ...(partial && { partial: true, omittedLines: undefined, totalBytes: spill?.totalBytes }), status: failed ? "failed" : "succeeded" },
        ...(prior.question && { question: { ...prior.question,
          state: !failed ? "answered" : output.trim() === DECLINED ? "declined" : "cancelled",
          ...(!failed && answers.size && { items: prior.question.items.map((item) => ({ ...item, answer: item.answer ?? answers.get(item.text) })) }) } }),
      });
    }
  }

  private toolUse(block: Record<string, unknown>, turnId?: string, at?: string, receivedAt?: string) {
    if (block.type !== "tool_use" || !identifier(block.id) || typeof block.name !== "string" || !block.name) return;
    const id = `tool:${block.id}`;
    // A helper completion notice belongs to the result, even when the call isn't on that page.
    if (this.historySource && isAgentTool(block.name)) {
      this.historyHelpers.set(id, { name: agentToolDescription(record(block.input).description), turnId });
    }
    if (!this.acceptsRow(id)) return;
    const prior = this.entries.get(id);
    const input = block.input;
    const fields: [string, unknown][] = input && typeof input === "object" && !Array.isArray(input)
      ? Object.entries(input) : input == null || input === "" ? [] : [["input", input]];
    const outcome = this.approvals?.get(block.id);
    const optedIn = turnId !== undefined && this.approvalTurn === turnId && isReviewableApprovalTool(block.name);
    const name = outcome || optedIn ? approvalToolName(block.name)
      : label(block.name.replace(/[\p{Cf}\u3164]/gu, "")) ?? "Tool";
    const tool: NonNullable<ChatEntry["tool"]> = prior?.tool ?? { name, status: "running" };
    const items = block.name === QUESTION_TOOL && input !== undefined ? questionItems(input) : undefined;
    const question = prior?.question;
    const approval = prior?.approval ?? (outcome && approvalRow(tool.name, record(input), outcome === "pending" ? "ended" : outcome));
    this.trackTool(id, block.name, turnId, tool.status !== "running" || inactiveApproval(approval));
    const summaryOnly = approval || optedIn;
    const params = record(input);
    const pathField = TOOL_PATH_FIELDS.find((key) => params[key] != null);
    const path = pathField && stepPath(params[pathField], this.cwd);
    const described = input !== undefined && !isAgentTool(name) ? describeTool(block.name, params, path) : {};
    const readPathShown = block.name === "Read" && path && described.description === stepTitle("Read " + path);
    const readFields = readPathShown ? fields.filter(([key]) => key !== pathField && key !== "description") : undefined;
    const previewInput = readFields ? (readFields.length ? Object.fromEntries(readFields) : undefined)
      : fields.length ? input : undefined;
    this.put({
      id, role: "tool", turnId, at,
      text: summaryOnly ? "" : input === undefined ? prior?.text ?? "" : preview(previewInput),
      streaming: prior?.streaming ?? true,
      tool: { ...tool, ...described,
        ...(approval?.state === "denied" && !isAgentTool(name) && { failure: stepFailure("denied", "You denied this on the approval card.") }),
        inputSummary: approval ? approval.summary : input === undefined ? tool.inputSummary
        : summaryOnly ? approvalExcerpt(record(input)) : toolSummary(name, fields) },
      approval,
      question: items?.length && !question?.items.some(({ answer }) => answer !== undefined)
        ? { state: "pending", ...question, items }
        : question ?? (items && { state: "pending", items }),
    }, receivedAt);
  }

  // An agent's reply as plain text rather than SDK frames: one assistant entry per message id.
  reply(id: string, text: string, streaming: boolean, turnId?: string, at?: string) {
    if (!identifier(id)) return;
    if (!streaming) {
      this.fullText = { id, blocks: new Map([[0, text]]) };
      this.latestReply = peekReply(text, at) ?? this.latestReply;
    }
    this.assistant(id, 0, text, streaming, turnId, at, this.timestamp());
  }

  // Plans render as Markdown but never supply the last reply, the peek or a lane's STATUS.
  plan(id: string, text: string, turnId?: string, at?: string) {
    if (identifier(id) && text.trim()) this.assistant("plan:" + id, 0, "**Proposed plan**\n\n" + text, false, turnId, at, this.timestamp());
  }

  // A tool row as plain fields rather than SDK blocks. Its approval or question, if any, stays.
  toolRow(id: string, name: string, inputSummary: string | undefined, status: NonNullable<ChatEntry["tool"]>["status"],
    output?: string, turnId?: string, at?: string, detail?: Partial<Tool>) {
    if (!identifier(id)) return;
    const prior = this.entries.get(id);
    this.trackTool(id, name, turnId, status !== "running");
    this.put({
      ...prior, id, role: "tool", turnId: turnId ?? prior?.turnId, at: at ?? prior?.at, text: prior?.text ?? "",
      streaming: status === "running",
      tool: { ...prior?.tool, name, status, ...(inputSummary !== undefined && { inputSummary: limit(inputSummary, 400) }),
        ...(output !== undefined && stepPreview(output)),
        ...detail, ...(prior?.approval && { command: undefined }),
        ...(prior?.tool?.failure && prior.tool.failure.kind !== "failed" && detail?.failure?.kind !== "stopped" && { failure: prior.tool.failure }) },
    }, this.timestamp());
  }

  approval(id: string, approval: ChatEntryApproval, turnId: string, decisionOnly = false) {
    const prior = this.entries.get(id);
    const outcome = decisionOnly && (approval.state === "allowed" ? "succeeded" : approval.state === "denied" ? "failed" : undefined);
    this.trackTool(id, approval.tool, turnId, !!outcome || inactiveApproval(approval));
    this.put({
      id, role: "tool", turnId, text: "", at: prior?.at ?? this.timestamp(), streaming: !outcome && (prior?.streaming ?? true),
      tool: { status: "running", ...prior?.tool, ...(outcome && { status: outcome }), name: approval.tool, inputSummary: approval.summary,
        command: approval.tool === "Bash" ? prior?.tool?.command ?? stepCommand(approval.summary, 400, approval.shortened) : undefined,
        ...(approval.state === "denied" && !isAgentTool(approval.tool) && { failure: approval.automatic ? stepFailure("refused", "The agent's review refused this.")
          : stepFailure("denied", "You denied this on the approval card.") }) },
      approval,
    });
  }

  refuseTool(id: string, reason: string, turnId?: string, name?: string) {
    if (!this.entries.has(id) && turnId && name) this.toolRow(id, name, undefined, "failed", undefined, turnId);
    const row = this.entries.get(id);
    if (!row?.tool || row.approval) return;
    this.put({ ...row, streaming: false, tool: { ...row.tool, status: "failed",
      failure: stepFailure("lanehouse", "Lanehouse refused this: " + reason) } });
    this.trackTool(id, row.tool.name, row.turnId, true);
  }

  stopTools(turnId: string, unfinishedSteps?: ReadonlySet<string>, userStop = true) {
    for (const row of this.entries.values()) {
      if (row.turnId !== turnId || !row.tool || row.question || isAgentTool(row.tool.name)) continue;
      const unfinished = unfinishedSteps?.has(row.id)
        ?? (row.tool.status === "running" || !!interruptedResult(row.tool.failure?.reason));
      if (!unfinished || row.tool.status === "succeeded") continue;
      if (row.tool.failure && row.tool.failure.kind !== "failed") continue;
      this.put({ ...row, streaming: false, tool: { ...row.tool, status: "failed",
        failure: stepFailure("stopped", userStop ? "You stopped this step." : "The step was interrupted.") } });
    }
  }

  // A live ask from Claude, linked to its tool row by the tool-use ID.
  ask(id: string, question: ChatEntryQuestion, turnId: string) {
    const prior = this.entries.get(id);
    this.put({
      id, role: "tool", turnId, text: prior?.text ?? "", at: prior?.at ?? this.timestamp(), streaming: prior?.streaming ?? true,
      tool: prior?.tool ?? { name: QUESTION_TOOL, status: "running" },
      question: { ...question, items: question.items.length ? question.items : prior?.question?.items ?? [] },
    });
  }

  private observeModel(value: unknown) {
    const model = label(value);
    if (model && model !== "<synthetic>") this.model = model;
  }

  settle(turnId: string | undefined) {
    if (this.liveTools?.turnId === turnId) this.liveTools = undefined;
    for (const entry of this.entries.values()) {
      if (entry.turnId !== turnId || !entry.streaming) continue;
      this.put({ ...entry, streaming: false, tool: entry.tool && { ...entry.tool, status: "unknown" },
        // An ask that never got a result: unanswered when the turn ended, or its answer was not saved.
        ...(entry.question?.state === "pending" && { question: { ...entry.question, state: "ended" } }) });
    }
    this.models.clear();
    this.seen.clear();
    this.current = undefined;
  }

  private finalSlot(blocks: Map<number, { final: boolean; text?: string }>, text: string | undefined, after: number) {
    const pending = [...blocks].filter(([i, block]) => i > after && !block.final).sort(([a], [b]) => a - b);
    const matching = pending.find(([, block]) => block.text !== undefined && text?.startsWith(block.text));
    return (matching ?? pending.find(([, block]) => (text === undefined) === (block.text === undefined)))?.[0]
      ?? Math.max(after, ...blocks.keys()) + 1;
  }

  private blocks(id: string) {
    let blocks = this.models.get(id);
    if (!blocks) {
      if (this.models.size >= MAX_LIVE_ENTRIES) this.models.delete(this.models.keys().next().value!);
      this.models.set(id, blocks = new Map());
    }
    return blocks;
  }

  private once(id: unknown) {
    if (!identifier(id)) return true;
    if (this.seen.has(id)) return false;
    if (this.seen.size >= 2048) this.seen.delete(this.seen.values().next().value!);
    this.seen.add(id);
    return true;
  }

  private assistant(id: string, index: number, text: string, streaming: boolean, turnId?: string, at?: string, receivedAt?: string) {
    this.put({ id: `${id}:${index}`, role: "assistant", text, streaming, turnId, at }, receivedAt);
  }

  // Replay surrounding records for block counts and final outcomes of rows on this page.
  private acceptsRow(id: string) {
    const offset = this.historySource?.offset;
    return !this.historyWindow || offset === undefined || this.entries.has(id) ||
      offset >= this.historyWindow.start && offset < this.historyWindow.end;
  }

  private put(entry: ChatEntry, receivedAt?: string) {
    if (!this.acceptsRow(entry.id)) return;
    const prior = this.entries.get(entry.id);
    this.entries.set(entry.id, { ...entry, at: entry.at ?? prior?.at ?? receivedAt, text: this.bound(entry.text) });
    if (!prior && this.historySource) this.sources.set(entry.id, this.historySource);
    if (this.entries.size > MAX_LIVE_ENTRIES) {
      const first = this.entries.keys().next().value!;
      this.entries.delete(first);
      this.sources.delete(first);
      for (const [key, id] of this.wakeIds) if (id === first) this.wakeIds.delete(key);
      this.hasEarlierRows = this.truncated = true;
    }
  }

  private bound(text: string) {
    if (text.length > MAX_ENTRY_CHARS) this.truncated = true;
    return text.slice(0, MAX_ENTRY_CHARS);
  }

  timestamp() { return new Date(this.now()).toISOString(); }

  // The last assistant message after the last user message: its text blocks joined ("" when it has none), and the
  // turn it belongs to, so a caller can tell a reply of the current turn from one of an earlier turn whose later
  // history is missing. Undefined when neither is known.
  lastReply(onlyTurn?: string, onlyMessage?: string): LastReply | undefined {
    const entries = [...this.entries.values()];
    const parts: string[] = [];
    let message: string | undefined;
    let at: string | undefined;
    let turnId: string | undefined;
    let position: number | undefined;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (onlyTurn && entry.turnId !== onlyTurn) continue;
      if (entry.role === "user" && !onlyMessage) {
        turnId ??= entry.turnId;
        break;
      }
      if (entry.role !== "assistant" || entry.streaming || entry.id.startsWith("plan:")) continue;
      const id = entry.id.slice(0, entry.id.lastIndexOf(":"));
      if (onlyMessage && id !== onlyMessage) continue;
      if (message !== undefined && id !== message) break;
      message = id;
      position ??= index;
      at ??= entry.at;
      turnId ??= entry.turnId;
      parts.unshift(entry.text);
    }
    const text = parts.join("\n\n").trim();
    const whole = message !== undefined && this.fullText?.id === message
      ? [...this.fullText.blocks].sort(([a], [b]) => a - b).map(([, part]) => part).join("\n\n").trim() : text;
    return text || turnId ? { text: text.slice(0, MAX_ENTRY_CHARS), full: whole, at, turnId, messageId: message, position } : undefined;
  }
}

export async function readHistory(
  port: ClaudePort, binding: Binding, cwd: string, now: () => number,
  interrupted: (commandIds: string[]) => ReadonlyMap<string, string>,
  approvals?: ApprovalHistory, plainStop?: (turnId: string) => boolean,
) {
  const info = await locateHistory(port, binding, cwd);
  const saved = info ? await displayMessages(port, binding.nativeId, cwd, info.cwd!) : "missing";
  const messages = Array.isArray(saved) ? saved : [];
  const start = Math.max(0, messages.length - MAX_MESSAGES);
  const timeline = projectHistory(messages, 0, binding, now, interrupted, true, approvals, undefined, plainStop, cwd,
    { start, end: messages.length });
  const peek = savedPeek(messages, binding);
  timeline.latestReply = peek.state === "ready" ? peek.reply : undefined;
  if (peek.state === "unavailable") timeline.peekHistoryReason = "HISTORY_LIMIT";
  if (saved === "missing" && binding.commandId) timeline.peekHistoryReason = "HISTORY_UNAVAILABLE";
  timeline.hasSavedHistory = messages.some((item) => {
    if (!belongsToHistory(item, binding.nativeId) || record(item).isSynthetic === true || internalSavedUser(item)) return false;
    const text = textContent(record(item.message).content).trim();
    if (item.type === "user") return !!text && !interruptMarker(text);
    return item.type === "assistant" && !!text && isPeekFinal(item) && !isInterruptPlaceholder(item.message);
  });
  timeline.hasEarlierRows ||= start > 0;
  timeline.truncated ||= timeline.hasEarlierRows;
  const head = messages.at(-1);
  if (head) timeline.historyHead = { offset: messages.length - 1, uuid: head.uuid };
  return timeline;
}

export async function displayMessages(port: ClaudePort, id: string, cwd: string, savedCwd: string, allowSdkFallback = true) {
  const compacted = await port.history.compacted?.(id, await realpath(savedCwd));
  return compacted ?? (allowSdkFallback ? port.history.messages(id, cwd) : []);
}

async function readSavedMessages(port: ClaudePort, binding: Binding, cwd: string, maxBytes = Infinity) {
  const info = await locateHistory(port, binding, cwd);
  if (!info) return "missing" as const;
  if (maxBytes !== Infinity && (info.fileSize === undefined || info.fileSize > maxBytes)) return "limit" as const;
  // The SDK reconstructs the full chain even for offset reads.
  return port.history.messages(binding.nativeId, cwd);
}

export async function readHelperReport(port: ClaudePort, binding: Binding, cwd: string, id: string) {
  const messages = await readSavedMessages(port, binding, cwd);
  if (Array.isArray(messages)) return projectHistory(messages.slice(-MAX_MESSAGES), 0, binding, Date.now, () => new Map()).savedHelpers.get(id)?.result;
}

export async function readSavedHelper(port: ClaudePort, binding: Binding, cwd: string, id: string) {
  const info = await locateHistory(port, binding, cwd);
  if (!info?.cwd || !info.fileSize || info.fileSize > PEEK_HISTORY_FILE_BYTES) return;
  const messages = await displayMessages(port, binding.nativeId, cwd, info.cwd);
  return projectHistory(messages, 0, binding, Date.now, () => new Map()).savedHelpers.get(id);
}

export async function readPeekHistory(port: ClaudePort, binding: Binding, cwd: string): Promise<ChatPeekSummary> {
  const messages = await readSavedMessages(port, binding, cwd, PEEK_HISTORY_FILE_BYTES);
  if (messages === "limit") return { state: "unavailable", reason: "HISTORY_LIMIT" };
  if (messages === "missing") return binding.commandId
    ? { state: "unavailable", reason: "HISTORY_UNAVAILABLE" } : { state: "ready" };
  return savedPeek(messages, binding);
}

export async function readStepResult(port: ClaudePort, binding: Binding, cwd: string,
  toolUseId: string): Promise<SavedStepOutput | undefined> {
  const info = await locateHistory(port, binding, cwd);
  if (!info?.cwd || !info.fileSize) return;
  const messages = await displayMessages(port, binding.nativeId, cwd, info.cwd, info.fileSize <= PEEK_HISTORY_FILE_BYTES);
  let toolName: string | undefined;
  for (const item of messages) {
    if (!belongsToHistory(item, binding.nativeId)) continue;
    const { content } = record(item.message);
    if (!Array.isArray(content)) continue;
    if (item.type === "assistant") {
      const call = content.map(record).find((block) => block.type === "tool_use" && block.id === toolUseId);
      if (typeof call?.name === "string") toolName = call.name;
      continue;
    }
    if (item.type !== "user") continue;
    const result = content.map(record).find((block) => block.type === "tool_result" && block.tool_use_id === toolUseId);
    if (!result) continue;
    const text = textContent(result.content);
    if (result.is_error === true) {
      if (isToolNotice(text)) return;
      const hook = toolName ? hookMessage(text, toolName) : undefined;
      if (hook !== undefined) return { text: hook, ...(outputTruncated(hook) && { partial: "provider" as const }) };
      if (!toolName && text.startsWith("PreToolUse:")) return;
    }
    const spill = spilledOutput(text);
    if (spill) {
      const saved = await port.history.spilledStep?.({ sessionId: binding.nativeId, cwd: await realpath(info.cwd), messageId: item.uuid, toolUseId });
      if (saved) return saved;
      if (spill.excerpt !== undefined) return { text: spill.excerpt, partial: "missing", totalBytes: spill.totalBytes };
      return;
    }
    return text ? { text, ...(outputTruncated(text) && { partial: "provider" as const }) } : undefined;
  }
}

function peekReply(text: string, at?: string): ChatPeekReply | undefined {
  const trimmed = text.trim();
  if (!trimmed) return;
  const excerpt = trimmed.length > CHAT_PEEK_REPLY_UNITS ? limit(trimmed, CHAT_PEEK_REPLY_UNITS) + "…" : trimmed;
  return { text: excerpt, at };
}

function savedPeek(messages: SessionMessage[], binding: Binding): ChatPeekSummary {
  const start = Math.max(0, messages.length - PEEK_HISTORY_MESSAGES);
  let followsInterrupt = start > 0;
  let reply: ChatPeekReply | undefined;
  for (let index = start; index < messages.length; index++) {
    const item = messages[index]!;
    if (!belongsToHistory(item, binding.nativeId) || internalSavedUser(item)) continue;
    const message = record(item.message);
    if (item.type === "user") {
      const text = textContent(message.content);
      if (item.uuid !== binding.commandId && interruptMarker(text)) followsInterrupt = true;
      else if (text && record(item).isSynthetic !== true) followsInterrupt = false;
      continue;
    }
    if (item.type !== "assistant" || isInterruptPlaceholder(message, followsInterrupt) || !isPeekFinal(item)) continue;
    followsInterrupt = false;
    if (!identifier(message.id) || !Array.isArray(message.content)) continue;
    const at = providerTimestamp(record(item).timestamp);
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
      const block = record(message.content[blockIndex]);
      if (block.type !== "text" || typeof block.text !== "string") continue;
      const candidate = peekReply(block.text, at);
      if (!candidate) continue;
      reply = candidate;
      break;
    }
  }
  return start > 0 && !reply ? { state: "unavailable", reason: "HISTORY_LIMIT" } : { state: "ready", reply };
}

function interruptMarker(text: string) {
  return /^\[Request interrupted by user(?: for tool use)?\]$/u.test(text.trim());
}

export function projectHistory(
  messages: DisplayMessage[], start: number, binding: Binding, now: () => number,
  interrupted: (commandIds: string[]) => ReadonlyMap<string, string>, standalone = true, approvals?: ApprovalHistory,
  wakeAlias?: (key: string) => string | undefined, plainStop?: (turnId: string) => boolean, cwd?: string,
  window?: HistoryWindow,
) {
  const toolUseIds: string[] = [];
  if (approvals) {
    for (const item of window ? messages.slice(window.start - start, window.end - start) : messages) {
      if (item.type !== "assistant" || !belongsToHistory(item, binding.nativeId)) continue;
      const { content } = record(item.message);
      if (!Array.isArray(content)) continue;
      for (const value of content) {
        const block = record(value);
        if (block.type === "tool_use" && identifier(block.id)) toolUseIds.push(block.id);
      }
    }
  }
  const timeline = new Timeline(now, toolUseIds.length ? approvals?.(toolUseIds) : undefined, cwd, window);
  const cancelled = interrupted(messages.filter((item) => item.type === "user" && !internalSavedUser(item)).map((item) => item.uuid));
  let matchedCurrent = false;
  let historyTurn: string | undefined;
  let turnSource: HistoryAnchor | undefined;
  let needsInterruptNotice = false;
  let followsInterrupt = false;
  let wake: { source: HistoryAnchor; at?: string; key?: string; text: string; id?: string } | undefined;
  const lastWake = standalone && binding.commandId === null
    ? messages.findLastIndex((item) => !internalSavedUser(item) && wakeOrigin(item) && !record(item).isQueuedCommand) : -1;
  const interruptedNotice = () => {
    if (!historyTurn) return;
    // Without a saved marker, the cancelled prompt is the anchor.
    const source = timeline.historySource;
    timeline.historySource = turnSource ?? source;
    timeline.interrupted(historyTurn);
    timeline.historySource = source;
  };
  const endTurn = () => {
    if (historyTurn && needsInterruptNotice) timeline.stopTools(historyTurn, undefined, false);
    timeline.settle(historyTurn);
    if (needsInterruptNotice) interruptedNotice();
  };
  const handbacks = new Map<string, string>();
  const helperResults = new Map<string, NonNullable<ReturnType<typeof savedHelper>>>();
  const helperRuns = new Map<string, NonNullable<ReturnType<typeof savedHelper>>>();
  for (const [index, item] of messages.entries()) {
    if (!belongsToHistory(item, binding.nativeId)) continue;
    const handback = item.type === "user" ? helperHandback(record(item).origin) : undefined;
    if (handback?.full) handbacks.set(handback.id, handback.full);
    if (handback || internalSavedUser(item)) continue;
    const source = { offset: start + index, uuid: item.uuid };
    const message = record(item.message);
    const at = providerTimestamp(record(item).timestamp);
    if (item.type === "system" && item.compaction) {
      timeline.historySource = source;
      timeline.compact(item.uuid, item.compaction, historyTurn, at, item.olderReadable);
    } else if (item.type === "user") {
      timeline.historySource = source;
      timeline.results(message.content, record(item));
      const text = textContent(message.content);
      const origin = wakeOrigin(item);
      if (origin) {
        const key = label(origin.runId);
        const helper = helperResults.get(key ?? item.uuid) ?? savedHelper(text, handbacks);
        if (helper) helperResults.set(key ?? item.uuid, helper);
        const helperId = helper && (key ? `helper:${key}` : item.uuid);
        if (helper && helperId) {
          timeline.historySource = source;
          timeline.helperNotice(helperId, helper.text, historyTurn, at);
          const earlier = helper.id && helperRuns.get(helper.id);
          if (earlier && earlier !== helper) earlier.resumed = helper.resumed = true;
          if (helper.id) helperRuns.set(helper.id, helper);
          timeline.savedHelpers.set(helperId, helper);
        }
        if (record(item).isQueuedCommand) continue;
        if (wake && !wake.id && !helperId) {
          wake.text = BACKGROUND_WAKE;
          if (lastWake === index) historyTurn = binding.turnId ?? historyTurn;
          continue;
        }
        endTurn();
        const summary = /^<summary>Background command "([^"\r\n]+)" (completed|failed|stopped)\b/mu.exec(text);
        wake = { source, at, key, id: helperId, text: summary ? backgroundTaskNotice(summary[2], label(summary[1]))
          : key ? BACKGROUND_WAKE : MONITOR_WAKE };
        historyTurn = (index === lastWake ? binding.turnId : undefined) ?? item.uuid;
        turnSource = source;
        matchedCurrent ||= historyTurn === binding.turnId;
        needsInterruptNotice = followsInterrupt = false;
        continue;
      }
      const turnId = cancelled.get(item.uuid);
      if (!turnId && item.uuid !== binding.commandId && interruptMarker(text)) {
        timeline.historySource = { ...source, interruptMarker: true };
        if (historyTurn) {
          timeline.stopTools(historyTurn, undefined, !plainStop?.(historyTurn));
          timeline.interrupted(historyTurn);
        }
        else if (safeParse(IdSchema, item.uuid).success) timeline.interrupted(item.uuid, "standalone");
        needsInterruptNotice = false;
        followsInterrupt = true;
        continue;
      }
      if (!text || record(item).isSynthetic === true) continue;
      if (wake?.id && record(item).isQueuedCommand) {
        const absorbed = turnId ?? (item.uuid === binding.commandId ? binding.turnId : undefined);
        if (absorbed && historyTurn) {
          timeline.retagWake(historyTurn, absorbed);
          historyTurn = absorbed;
          turnSource = source;
          matchedCurrent ||= absorbed === binding.turnId;
          needsInterruptNotice = !!turnId;
        }
        timeline.historySource = source;
        timeline.providerUser(item.uuid, text, historyTurn, at);
        continue;
      }
      endTurn();
      wake = undefined;
      timeline.historySource = source;
      historyTurn = turnId ?? (item.uuid === binding.commandId ? binding.turnId ?? undefined
        : safeParse(IdSchema, item.uuid).success ? item.uuid : undefined);
      turnSource = source;
      timeline.providerUser(item.uuid, text, historyTurn, at);
      needsInterruptNotice = !!turnId;
      matchedCurrent ||= !!turnId && turnId === binding.turnId;
      followsInterrupt = false;
    } else if (item.type === "assistant" && !isInterruptPlaceholder(message, followsInterrupt)) {
      if (wake && !wake.id) {
        timeline.historySource = wake.source;
        const key = wake.key ?? label(message.id);
        wake.id = (key && wakeAlias?.(key)) || wake.source.uuid;
        timeline.wakeNotice(wake.id, wake.text, historyTurn, wake.at);
        matchedCurrent ||= historyTurn === binding.turnId;
      }
      timeline.historySource = source;
      timeline.final(message, item.uuid, historyTurn, at, undefined, isPeekFinal(item));
      followsInterrupt = false;
    }
  }
  endTurn();
  timeline.historySource = undefined;
  if (standalone && binding.outcome === "cancelled" && binding.turnId && !matchedCurrent) {
    timeline.interrupted(binding.turnId, "standalone");
  }
  return timeline;
}

function savedHelper(text: string, handbacks: Map<string, string>) {
  const summary = /^<summary>(?:Background agent|Agent|Subagent) "([^"\r\n]+)" (?:was )?(completed|finished|failed|stopped)(?: by (?:user|Claude))?\b([^<]*)/imu.exec(text);
  const name = helperText(summary?.[1]);
  if (!name || !summary) return;
  const id = label(/<task-id>([^<]+)<\/task-id>/u.exec(text)?.[1]);
  const report = id && handbacks.get(id);
  if (id) handbacks.delete(id);
  const result = /<result>\s*([\s\S]*?)<\/result>/u.exec(text)?.[1] ?? summary[3]?.replace(/^\s*[:–—-]\s*/u, "");
  const outcome = summary[2]!.toLowerCase();
  const shown = helperResult(name, outcome, helperText(report || result));
  return { id: id || undefined, name, outcome, result: helperResult(name, outcome, (report || result)?.trim()) !== helperResult(name, outcome) ? report || result : undefined,
    text: shown, resumed: false };
}

function wakeOrigin(item: SessionMessage) {
  const origin = record(record(item).origin);
  return item.type === "user" && origin.kind === "task-notification" ? origin : undefined;
}

// The compact record of an ask for its tool row, from the tool input alone.
export function questionItems(input: unknown): ChatEntryQuestion["items"] {
  const list = record(input).questions;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 4).flatMap((value) => {
    const item = record(value);
    const text = typeof item.question === "string" ? shorten(item.question.replace(/[^\P{Cc}\n\t]/gu, ""), 300) : "";
    const header = label(item.header, 64);
    return text.trim() ? [{ ...(header && { header }), text }] : [];
  });
}

export function helperText(value: unknown) {
  return typeof value === "string" ? label(value.split(/[\r\n\p{Zl}\p{Zp}]/u, 1)[0]!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")) : undefined;
}

export function helperHandback(value: unknown) {
  const origin = record(value);
  const id = origin.kind === "peer" && label(origin.senderTaskId);
  if (id && (origin.handback === true || typeof origin.handbackReportText === "string")) {
    return { id, text: helperText(origin.handbackReportText), full: typeof origin.handbackReportText === "string" ? origin.handbackReportText.slice(0, 2001) : undefined };
  }
}

export function helperResult(name: string, status: string, summary?: string) {
  const outcome = status === "failed" ? "Failed" : status === "killed" || status === "stopped" ? "Stopped" : "Finished";
  const useful = summary && summary.toLowerCase() !== name.toLowerCase()
    && !/^(?:this agent['’]s|the) report was delivered\b/iu.test(summary);
  return `${name} · ${outcome}${useful ? ` · ${summary}` : ""}`;
}

export function label(value: unknown, max = 128) {
  if (typeof value !== "string") return;
  return limit(value.replace(/[\x00-\x1f\x7f]/gu, "").trim(), max) || undefined;
}

export function limit(text: string, max: number, cut?: { value: boolean }) {
  if (text.length <= max) return text;
  if (cut) cut.value = true;
  let out = "";
  for (const char of text) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

export async function hasSavedEcho(port: ClaudePort, binding: Binding, cwd: string) {
  if (!binding.commandId || !await locateHistory(port, binding, cwd)) return false;
  const messages = await port.history.messages(binding.nativeId, cwd);
  return messages.some((item) => item.uuid === binding.commandId && item.type === "user"
    && belongsToHistory(item, binding.nativeId) && !!textContent(record(item.message).content));
}

function belongsToHistory(item: SessionMessage, nativeId: string) {
  return item.session_id === nativeId && !item.parent_tool_use_id && !item.parent_agent_id;
}

export class MissingHistoryError extends Error {}

export async function locateHistory(port: ClaudePort, binding: Binding, cwd: string) {
  const info = await port.history.info(binding.nativeId, cwd);
  if (!info) {
    if (binding.delivered) throw new MissingHistoryError("Saved conversation unavailable.");
    return;
  }
  if (info.sessionId !== binding.nativeId || !info.cwd || !isAbsolute(info.cwd) ||
      !isWithinWorkspace(cwd, await realpath(info.cwd))) {
    throw new Error("Saved conversation belongs to a different workspace.");
  }
  return info;
}
