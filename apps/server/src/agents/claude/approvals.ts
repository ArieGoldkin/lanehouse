import * as v from "valibot";
import { isIP } from "node:net";
import {
  CHAT_APPROVAL_FILE_BYTES, CHAT_APPROVAL_PAGE_UNITS, CHAT_APPROVAL_UNKNOWN_FIELDS, CHAT_APPROVAL_UNKNOWN_UNITS,
  ChatApprovalSummarySchema,
  type ChatApprovalPage, type ChatApprovalRequest, type ChatApprovalSummary, type ChatEntryApproval,
} from "../../../../../packages/contracts/src/index.ts";
import type { PlanFile } from "./plan-file.ts";

export const APPROVAL_BYTES = 8 * 1024;
export const APPROVAL_REFUSAL = {
  queueFull: "Tool declined because the approval queue is full.",
  turn: "Tool declined because this turn cannot take an approval.",
  invalidId: "Tool declined because its approval ID is invalid.",
  tooLarge: "This tool request is too large to approve here.",
  duplicate: "Tool declined because this approval was already requested.",
  unrecorded: "Tool declined because its approval could not be recorded.",
  ended: "The tool approval ended before the user answered.",
};
const FILE_UNITS = 128 * 1024;
const AGENT_DESCRIPTION_UNITS = 80;
export const TOOL_DECLINED = "The user declined this tool call.";
export const PLAN_EXIT_TOOL = "ExitPlanMode";
const NETWORK_TOOL = "SandboxNetworkAccess";

type BodyField = ChatApprovalPage["field"];
type FileBody = Partial<Record<Exclude<BodyField, "command">, string>> & { command?: Buffer };
type Review = Extract<ChatApprovalRequest, { reviewable: true }>;
type Fallback = Extract<ChatApprovalRequest, { reviewable: false }>;
type ApprovalContext = Pick<Review, "tool" | "reason" | "reasonTruncated" | "blockedPath" | "subagent" | "facts">;
type UnknownField = NonNullable<Review["unknownFields"]>[number];
type UnknownName = NonNullable<Fallback["unknownFields"]>[number];
type FallbackContext = ApprovalContext & Pick<Fallback, "unknownFields" | "moreUnknownFields">;
export type ApprovalBody = ApprovalContext & (
  Pick<Review, "reviewable" | "summary" | "actions" | "unknownFields" | "defaultToNo"> |
  Pick<Fallback, "reviewable" | "cause" | "excerpt" | "actions" | "unknownFields" | "moreUnknownFields">
);
type ReviewDetails = { summary: ChatApprovalSummary; file?: FileBody };
export type ReviewCause = Fallback["cause"];

// Keep tabs, LF and CRLF, and reject characters and mark runs that can obscure plain text.
const unsafe = /[^\P{Cc}\n\t\r]|\r(?!\n)|[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]|\p{M}{4,}/u;
const unsafeFieldCodePoint = /[\p{Co}\p{Cn}]/u;
// Mask emoji only for the file-body safety check. The original text is kept for review and approval.
const emojiElement = String.raw`(?:\p{Extended_Pictographic}|\p{Emoji_Modifier_Base})(?:\uFE0F|\p{Emoji_Modifier})?`;
const emojiSequences = new RegExp([
  emojiElement + String.raw`(?:\u200D` + emojiElement + ")+",
  // The three emoji subdivision flags: England (gbeng), Scotland (gbsct), Wales (gbwls).
  String.raw`\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}`,
  String.raw`[#*0-9]\uFE0F\u20E3|\p{Extended_Pictographic}\uFE0F`,
].join("|"), "gu");
const agentIdPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const optionalText = v.optional(v.string());
const optionalFlag = v.optional(v.boolean());
// The SDK supplies only an agent ID in this callback. Known presentation hints and
// permission suggestions are transport metadata. They never change the input or the decision.
const callbackMetadata = v.object({
  signal: v.optional(v.instance(AbortSignal)), toolUseID: optionalText, requestId: optionalText,
  decisionReason: optionalText, blockedPath: optionalText, agentID: v.optional(v.pipe(v.string(), v.regex(agentIdPattern))),
  title: optionalText, displayName: optionalText, description: optionalText, decisionReasonType: optionalText,
  defaultToNo: optionalFlag, suppressAlwaysAllowRule: optionalFlag,
  // Whether an app may answer this ask by itself. Lanehouse never does: a person always decides.
  serverPolicyAskOnly: optionalFlag,
  planFloorAskOnly: optionalFlag, askOnlyFalseCause: optionalText,
  protectedFile: optionalText, commandReason: optionalText, askRuleSource: optionalText, plugin: optionalText,
  decisionReasonCode: optionalText, managedRulesOnly: optionalFlag, requiresUserInteraction: optionalFlag,
  suggestions: v.optional(v.array(v.unknown())),
  matchedAskRule: v.optional(v.strictObject({ source: v.string(), toolName: v.string(), ruleContent: optionalText })),
});
const toolFields = {
  Bash: ["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"],
  Edit: ["file_path", "old_string", "new_string", "replace_all"],
  Write: ["file_path", "content"],
  WebFetch: ["url", "prompt", "offset"],
  [NETWORK_TOOL]: ["host", "port"],
  [PLAN_EXIT_TOOL]: ["plan", "planFilePath", "allowedPrompts"],
};

export function isReviewableApprovalTool(tool: string): tool is keyof typeof toolFields {
  return Object.hasOwn(toolFields, tool);
}

export function approvalSubagent(agentID: unknown) {
  return typeof agentID === "string" && agentIdPattern.test(agentID) ? agentID : undefined;
}

export function approvalToolName(toolName: string) {
  return toolName.trim() && safeOptional(toolName, 128, true) ? toolName : "Tool";
}

export function approvalReview(toolName: string, input: Record<string, unknown>, metadata: Record<string, unknown>,
  planFile?: PlanFile): { body: ApprovalBody; file?: FileBody } {
  const tool = approvalToolName(toolName);
  const checked = v.safeParse(callbackMetadata, metadata);
  const { decisionReason: reason, blockedPath, agentID } = metadata;
  const subagent = approvalSubagent(agentID);
  const facts = checked.success ? approvalFacts(checked.output) : false;
  const fields = isReviewableApprovalTool(toolName) ? toolFields[toolName] : undefined;
  const unknown = unknownApprovalFields(metadata, fields ? input : {}, fields ?? [],
    toolName === PLAN_EXIT_TOOL && !hasInlinePlan(input));
  const details = tool !== toolName || !fields || unknown.blocked || facts === false || !safeOptional(reason, 512) ||
      (tool === PLAN_EXIT_TOOL && subagent !== undefined) ||
      // On a plan it only says that the user answers. Elsewhere it can stand for a warning that a card would hide.
      (metadata.requiresUserInteraction === true && tool !== PLAN_EXIT_TOOL && tool !== NETWORK_TOOL) ||
      !safeOptional(blockedPath, 1024, true) ? "unsupported_input" : review(toolName, input, planFile);
  const common = { tool, ...(typeof reason === "string" && reason && safeOptional(reason, 512) && { reason }),
    ...(typeof blockedPath === "string" && blockedPath && safeOptional(blockedPath, 1024, true) && { blockedPath }),
    ...(facts && { facts }),
    ...(subagent && { subagent }) };
  if (typeof details === "string") {
    return { body: fallback({ ...common, unknownFields: unknown.names,
      ...(unknown.more && { moreUnknownFields: true }) }, details, approvalExcerpt(input, tool)) };
  }
  const body: ApprovalBody = { ...common, reviewable: true, summary: details.summary, actions: ["allow_once", "deny"],
    ...(tool === NETWORK_TOOL && metadata.defaultToNo === true && { defaultToNo: true }),
    ...(unknown.fields.length && { unknownFields: unknown.fields }) };
  return { body, file: details.file };
}

function approvalFacts(metadata: v.InferOutput<typeof callbackMetadata>): ApprovalContext["facts"] | false {
  const { planFloorAskOnly, askOnlyFalseCause, protectedFile, commandReason, askRuleSource, plugin } = metadata;
  if (!safeOptional(protectedFile, 1024, true) ||
      ![askOnlyFalseCause, commandReason, askRuleSource, plugin].every((text) => safeOptional(text, 512))) return false;
  const facts = {
    ...(planFloorAskOnly && { planFloorAskOnly }),
    ...(askOnlyFalseCause && { askOnlyFalseCause }),
    ...(protectedFile && { protectedFile }),
    ...(commandReason && { commandReason }),
    ...(askRuleSource && { askRuleSource }),
    ...(plugin && { plugin }),
  };
  if (Object.keys(facts).length) return facts;
}

export function fallback(
  common: FallbackContext, cause: ReviewCause, excerpt?: string,
): Extract<ApprovalBody, { reviewable: false }> {
  const { tool, reason, reasonTruncated, blockedPath, subagent, facts, unknownFields, moreUnknownFields } = common;
  return { tool, reason, blockedPath, ...(subagent && { subagent }), reviewable: false, cause,
    ...(reasonTruncated && { reasonTruncated }),
    ...(facts && { facts }),
    ...(unknownFields?.length && { unknownFields: unknownFields.map(({ source, name }) => ({ source, name })) }),
    ...(moreUnknownFields && { moreUnknownFields }),
    ...(excerpt && { excerpt }), actions: ["deny"] };
}

export function approvalForBudget(body: ApprovalBody, fits: (body: ApprovalBody) => boolean, excerpt?: string) {
  if (fits(body)) return body;
  const cause = body.reviewable ? "too_large" : body.cause;
  const full = fallback(body, cause, excerpt);
  if (fits(full)) return full;
  const names = full.unknownFields ?? [];
  for (let count = names.length; count >= 0; count--) {
    const compact = fallback({ tool: full.tool, unknownFields: names.slice(0, count),
      ...((full.moreUnknownFields || count < names.length) && { moreUnknownFields: true }) }, cause);
    if (fits(compact)) return compact;
  }
  const minimal = fallback({ tool: full.tool }, cause);
  if (fits(minimal)) return minimal;
}

export function approvalDenial(body: ApprovalBody, planFeedback?: string) {
  if (body.reviewable) return planFeedback ? `${TOOL_DECLINED} ${planFeedback}` : TOOL_DECLINED;
  const reason = body.cause === "too_large" ? "The request is too long to review."
    : body.cause === "unsafe_characters" ? "The request contains characters that cannot be shown."
    : "The tool or its input could not be reviewed.";
  const advice = body.tool === "Bash" && (body.cause === "too_large" || body.cause === "unsafe_characters")
    ? " Use smaller steps or write the text to a file with your file tool." : "";
  return `${TOOL_DECLINED} ${reason}${advice}`;
}

export function unknownApprovalFields(metadata: Record<string, unknown>, input: Record<string, unknown>,
  knownInput: readonly string[], filePlan: boolean, knownMetadata = (name: string) => Object.hasOwn(callbackMetadata.entries, name)) {
  const fields: UnknownField[] = [];
  const names: UnknownName[] = [];
  const blockedNames: UnknownName[] = [];
  let count = 0;
  const limit = CHAT_APPROVAL_UNKNOWN_FIELDS;
  function collect(source: UnknownName["source"], data: Record<string, unknown>, known: (name: string) => boolean) {
    for (const name of Object.keys(data)) {
      if (known(name)) continue;
      count++;
      if (!safeOptional(name, CHAT_APPROVAL_UNKNOWN_UNITS, true)) continue;
      const label = { source, name };
      const value = count <= limit && !(filePlan && source === "input") ? reviewJSON(data[name]) : undefined;
      if (value !== undefined) fields.push({ ...label, value });
      const list = value === undefined ? blockedNames : names;
      if (list.length < limit) list.push(label);
    }
  }
  collect("metadata", metadata, knownMetadata);
  collect("input", input, (name) => knownInput.includes(name));
  const shown = [...blockedNames, ...names].slice(0, limit);
  return { fields, names: shown, blocked: count !== fields.length, more: count > shown.length };
}

// Validate strings before JSON escaping and bound the displayed text while walking the SDK's JSON data.
function reviewJSON(value: unknown): string | undefined {
  const max = CHAT_APPROVAL_UNKNOWN_UNITS;
  const invalid = new Error("Unreviewable field");
  let text = "";
  function append(part: string) {
    if (text.length + part.length > max) throw invalid;
    text += part;
  }
  function walk(part: unknown) {
    if (typeof part === "string" && safeOptional(part, max)) append(JSON.stringify(part));
    else if (part === null || typeof part === "boolean" ||
        (typeof part === "number" && Number.isFinite(part) && !Object.is(part, -0))) append(JSON.stringify(part));
    else if (Array.isArray(part)) {
      if (part.length > max || Object.keys(part).length !== part.length) throw invalid;
      append("[");
      for (let i = 0; i < part.length; i++) {
        if (i) append(",");
        walk(part[i]);
      }
      append("]");
    } else if (part && typeof part === "object" &&
        (Object.getPrototypeOf(part) === Object.prototype || Object.getPrototypeOf(part) === null)) {
      append("{");
      const entries = Object.entries(part);
      for (const [index, [key, child]] of entries.entries()) {
        if (index) append(",");
        if (!safeOptional(key, max)) throw invalid;
        append(JSON.stringify(key) + ":");
        walk(child);
      }
      append("}");
    } else throw invalid;
  }
  try {
    walk(value);
    return text;
  } catch {
    return undefined;
  }
}

export function hasInlinePlan(input: Record<string, unknown>) {
  return typeof input.plan === "string" && !!input.plan.trim();
}

function review(tool: string, input: Record<string, unknown>, planFile?: PlanFile): ReviewDetails | ReviewCause {
  if (tool === NETWORK_TOOL) {
    const { host, port } = input;
    const parsed = v.safeParse(ChatApprovalSummarySchema, { kind: "network", host, port });
    if (Object.keys(input).some((key) => key !== "host" && key !== "port") || !parsed.success ||
        typeof host !== "string" || !networkHost(host)) return "unsupported_input";
    return { summary: parsed.output };
  }
  if (tool === PLAN_EXIT_TOOL) {
    const { planFilePath, allowedPrompts } = input;
    // Claude Code can send no plan text and keep the plan in its plan file; the runtime reads it safely.
    const inline = hasInlinePlan(input);
    if (input.plan !== undefined && typeof input.plan !== "string") return "unsupported_input";
    if (!inline && planFile === "too_large") return "too_large";
    const plan = inline ? input.plan : planFile !== "too_large" ? planFile?.plan : undefined;
    if (typeof plan !== "string" || !plan.trim() || !safeOptional(planFilePath, 1024, true) ||
        // allowedPrompts is passed back as asked, so a plan card is shown only when it grants nothing.
        (allowedPrompts !== undefined && (!Array.isArray(allowedPrompts) || allowedPrompts.length > 0))) {
      return "unsupported_input";
    }
    const invalid = fileInvalid([plan]);
    if (invalid) return invalid;
    return { summary: { kind: "plan", plan: filePart(plan) }, file: { plan } };
  }

  if (tool === "Bash") {
    const { command, description, timeout, run_in_background, dangerouslyDisableSandbox } = input;
    if (typeof command !== "string") return "unsupported_input";
    if (command.length > CHAT_APPROVAL_FILE_BYTES || Buffer.byteLength(command) > CHAT_APPROVAL_FILE_BYTES) return "too_large";
    if (!safeOptional(command, CHAT_APPROVAL_FILE_BYTES)) return "unsafe_characters";
    if (!command.trim() || !safeOptional(description, 512)) return "unsupported_input";
    // Page commands that would take more than half the card budget when sent inline.
    const inline = Buffer.byteLength(JSON.stringify(command)) <= APPROVAL_BYTES / 2;
    const checked = v.safeParse(ChatApprovalSummarySchema, { kind: "command",
      command: inline ? command : filePart(command), description, timeoutMs: timeout,
      background: run_in_background, sandboxDisabled: dangerouslyDisableSandbox });
    if (!checked.success) return "unsupported_input";
    // Retain one UTF-8 copy so a command fills the same memory budget as a file, even with mixed text.
    return { summary: checked.output, ...(!inline && { file: { command: Buffer.from(command) } }) };
  }
  if (tool === "WebFetch") {
    const { url, prompt, offset } = input;
    if ([url, prompt].some((value) => typeof value === "string" && value.length > 4096)) return "too_large";
    const checked = v.safeParse(ChatApprovalSummarySchema, { kind: "url", url, prompt, offset });
    if (!checked.success || typeof url !== "string" || !httpUrl(url) ||
        ![url, prompt].every((value) => safeOptional(value, 4096))) return "unsupported_input";
    return { summary: checked.output };
  }

  const { file_path: path, old_string: oldText, new_string: newText, replace_all: replaceAll, content } = input;
  if (typeof path !== "string" || !path.startsWith("/") || !safeOptional(path, 1024, true)) return "unsupported_input";
  if (tool === "Write") {
    if (typeof content !== "string") return "unsupported_input";
    const invalid = fileInvalid([content]);
    if (invalid) return invalid;
    return { summary: { kind: "file_write", path, content: filePart(content) }, file: { content } };
  }
  if (typeof oldText !== "string" || typeof newText !== "string" ||
      (replaceAll !== undefined && typeof replaceAll !== "boolean")) return "unsupported_input";
  const invalid = fileInvalid([oldText, newText]);
  if (invalid) return invalid;
  return { summary: { kind: "file_edit", path, oldText: filePart(oldText), newText: filePart(newText), replaceAll },
    file: { oldText, newText } };
}

function networkHost(host: string) {
  if (!/^[0-9A-Za-z.:-]+$/u.test(host)) return false;
  if (isIP(host)) return true;
  const labels = host.split(".");
  // Display ASCII names literally. Exclude IDN lookalikes and ambiguous numeric IPv4 spellings.
  return /^[a-z]/iu.test(labels.at(-1)!) && labels.every((name) =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(name) && !/^xn--|^0x[0-9a-f]+$/iu.test(name));
}

export function safeOptional(value: unknown, max: number, singleLine = false) {
  return value === undefined || (typeof value === "string" && value.length <= max &&
    !unsafe.test(value) && !unsafeFieldCodePoint.test(value) && (!singleLine || !/[\t\n\r]/u.test(value)));
}

function httpUrl(text: string) {
  if (!/^https?:\/\//iu.test(text) || /\s/u.test(text)) return false;
  try { return !!new URL(text).hostname; } catch { return false; }
}

function fileInvalid(parts: string[]): ReviewCause | undefined {
  // Across four asks and eight live children, paged data is bounded by 8 MiB
  // at two bytes per UTF-16 unit. The SDK has already parsed the incoming strings.
  if (parts.reduce((size, part) => size + part.length, 0) > FILE_UNITS ||
      parts.reduce((size, part) => size + Buffer.byteLength(part), 0) > CHAT_APPROVAL_FILE_BYTES) return "too_large";
  if (parts.some((part) => unsafe.test(part) && unsafe.test(part.replace(emojiSequences, "⭐")))) return "unsupported_input";
}

// Only for display when approval does not send the reviewed text back to the agent.
// Match accepted emoji first so their joiners and selectors stay intact.
const reviewTokens = new RegExp(`(${emojiSequences.source})|${unsafe.source}`, "gu");
export function visibleReviewText(text: string) {
  if (fileInvalid([text]) !== "unsupported_input") return text;
  return text.replace(reviewTokens, (match, emoji) => emoji ?? Array.from(match, (char) =>
    `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`).join(""));
}

function filePart(text: string) {
  return { bytes: Buffer.byteLength(text), units: text.length, excerpt: text.slice(0, boundary(text, 400)) };
}

export function boundary(text: string, offset: number) {
  const char = text.charCodeAt(offset);
  return char >= 0xdc00 && char <= 0xdfff ? offset - 1 : offset;
}

function approvalPreview(tool: string, input: Record<string, unknown>) {
  if (tool === "Bash") return input.command;
  if (tool === "Edit" || tool === "Write") return input.file_path;
  if (tool === "WebFetch") return input.url;
  if (tool === NETWORK_TOOL && typeof input.host === "string" && networkHost(input.host)) {
    const { host, port } = input;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return host;
    return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  }
  if (tool === PLAN_EXIT_TOOL) return;
  return [input.command, input.file_path, input.url].find((value) => typeof value === "string");
}

export function approvalExcerpt(input: Record<string, unknown>, tool = "") {
  const candidate = approvalPreview(tool, input);
  if (typeof candidate !== "string" || !candidate.length) return;
  const excerpt = candidate.slice(0, boundary(candidate, 400));
  if (safeOptional(excerpt, 400)) return excerpt;
}

export function isAgentTool(tool: string) {
  return tool === "Agent" || tool === "Task";
}

export function agentToolDescription(value: unknown) {
  if (typeof value !== "string") return;
  const description = value.trim().replace(/\s+/gu, " ");
  if (!description) return;
  if (description.length <= AGENT_DESCRIPTION_UNITS) return description;
  return description.slice(0, boundary(description, AGENT_DESCRIPTION_UNITS - 1)) + "…";
}

export function approvalRow(tool: string, input: Record<string, unknown>, state: ChatEntryApproval["state"]): ChatEntryApproval {
  if (isAgentTool(tool)) {
    const summary = agentToolDescription(input.description);
    return { tool, state, ...(summary && safeOptional(summary, AGENT_DESCRIPTION_UNITS, true) && { summary }) };
  }
  const candidate = approvalPreview(tool, input);
  const summary = approvalExcerpt(input, tool);
  return { tool, state, ...(summary !== undefined && { summary }),
    ...(typeof candidate === "string" && candidate.length !== summary?.length && { shortened: true as const }) };
}

export function approvalPageText(file: FileBody | undefined, field: BodyField, offset: number) {
  const value = field === "command" ? file?.command?.toString("utf8") : file?.[field];
  if (value === undefined || offset > value.length || boundary(value, offset) !== offset) return;
  const end = boundary(value, Math.min(value.length, offset + CHAT_APPROVAL_PAGE_UNITS));
  return { text: value.slice(offset, end), ...(end < value.length && { nextOffset: end }) };
}
