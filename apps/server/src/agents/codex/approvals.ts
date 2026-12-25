import { isAbsolute, resolve } from "node:path";
import { CHAT_APPROVAL_FILE_BYTES, type ChatApprovalSummary } from "../../../../../packages/contracts/src/index.ts";
import { approvalExcerpt, boundary, fallback, safeOptional, unknownApprovalFields, type ApprovalBody,
  type ReviewCause } from "../claude/approvals.ts";

export const COMMAND_APPROVAL = "item/commandExecution/requestApproval";
export const EDIT_APPROVAL = "item/fileChange/requestApproval";
export const PERMISSIONS_APPROVAL = "item/permissions/requestApproval";

type Fields = Record<string, unknown>;
type CommandSummary = Extract<ChatApprovalSummary, { kind: "command" }>;
type Grant = NonNullable<CommandSummary["permissions"]>[number];
// A null command keeps the identity of a launch whose command cannot fit on the card.
export type RunningProgram = { command: string | null; sessionId?: string };

const commonFields = ["itemId", "approvalId", "turnId", "threadId", "startedAtMs", "reason", "grantRoot"];
const commandFields = ["kind", "environmentId", "networkApprovalContext", "command", "cwd", "additionalPermissions",
  "commandActions", "proposedExecpolicyAmendment", "proposedNetworkPolicyAmendments", "availableDecisions"];
const wrapper = /^\/bin\/(?:zsh|bash|sh) -l?c /u;
const marker = /(?:^|\n)# [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/u;

// Decode one literal word of concatenated quotes and escapes. Active expansions, extra words, and shell syntax
// outside the quotes fail the match. Nothing is sent to a shell.
function quotedWord(text: string): string | undefined {
  if (text.length > CHAT_APPROVAL_FILE_BYTES) return;
  const part = /'([^']*)'|"((?:[^"\\$\x60!]|\\["\\$\x60\n])*)"|\\(['"\\$\x60])/gyu;
  const words: string[] = [];
  let end = 0;
  for (const match of text.matchAll(part)) {
    words.push(match[1] ?? match[2]?.replace(/\\(["\\$\x60]|\n)/gu, (_, escape) => escape === "\n" ? "" : escape) ?? match[3]!);
    end = match.index + match[0].length;
  }
  if (end && end === text.length) return words.join("");
}

export function displayedCommand(command: string, actions: unknown) {
  const prefix = wrapper.exec(command)?.[0];
  if (!prefix || !Array.isArray(actions) || actions.length !== 1) return command;
  const script = quotedWord(command.slice(prefix.length));
  if (!script || script !== actions[0]?.command) return command;
  const last = marker.exec(script);
  if (!last || last.index + last[0].length !== script.length) return script;
  const before = script.slice(0, last.index + Number(last[0].startsWith("\n")));
  // Leave the marker visible when it could be in quoted data, a here-document or a line continuation.
  const complete = /^(?:[^"'\\\x60]|\\[^\n]|'[^']*'|"(?:[^"\\]|\\[^\n])*")*$/u;
  return before.trim() && !/<<|\$\(|\\\n/u.test(before) && complete.test(before) ? before : script;
}

function strictFields(value: unknown, keys: readonly string[]): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
}

function pathText(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && safeOptional(value, 1024, true);
}

function grantPath(value: unknown): value is string {
  return pathText(value) && !value.split("/").includes("..");
}

function pathSet(value: unknown): Set<string> | false {
  if (value == null) return new Set();
  return Array.isArray(value) && value.length <= 64 && value.every(grantPath) ? new Set(value) : false;
}

function grants(profile: unknown): Grant[] | false {
  if (profile == null) return [];
  if (!strictFields(profile, ["fileSystem", "network"])) return false;
  const { fileSystem, network } = profile;
  if (network != null && (!strictFields(network, ["enabled"]) || !Object.hasOwn(network, "enabled") ||
      (network.enabled != null && typeof network.enabled !== "boolean"))) return false;
  const permissions: Grant[] = [];
  if (fileSystem != null) {
    if (!strictFields(fileSystem, ["read", "write", "entries"])) return false;
    const { read, write, entries } = fileSystem;
    const legacy = { read: pathSet(read), write: pathSet(write) };
    const recorded = { read: new Set<string>(), write: new Set<string>() };
    if (entries != null) {
      if (!Array.isArray(entries) || entries.length > 64) return false;
      for (const entry of entries) {
        if (!strictFields(entry, ["path", "access"]) || (entry.access !== "read" && entry.access !== "write") ||
            !strictFields(entry.path, ["type", "path"]) || entry.path.type !== "path" || !grantPath(entry.path.path)) return false;
        recorded[entry.access].add(entry.path.path);
      }
    }
    for (const access of ["read", "write"] as const) {
      const legacyPaths = legacy[access];
      if (!legacyPaths) return false;
      const paths = entries == null ? legacyPaths : recorded[access];
      if (entries != null && Object.hasOwn(fileSystem, access) &&
          (paths.size !== legacyPaths.size || [...paths].some((path) => !legacyPaths.has(path)))) return false;
      for (const path of paths) permissions.push({ access, path });
    }
  }
  if (network?.enabled === true) permissions.push({ access: "network" });
  return permissions.length <= 64 ? permissions : false;
}

export function commandDetails(event: Fields, chatFolder: string, program?: RunningProgram) {
  const { kind, command, cwd, networkApprovalContext, environmentId, additionalPermissions } = event;
  const permissions = grants(additionalPermissions);
  const cause: ReviewCause | undefined = networkApprovalContext != null ? "network_context"
    : environmentId != null && environmentId !== "local" ? "environment"
    : kind != null && kind !== "command" && kind !== "writeStdin" ? "command_kind"
    : cwd != null && !pathText(cwd) ? "working_folder"
    : permissions === false ? "extra_permissions" : undefined;
  if (cause) return { cause };
  const folder = typeof cwd === "string" && (resolve(cwd) !== resolve(chatFolder) || cwd.split("/").includes("..")) ? cwd : undefined;
  const scope = { ...(folder && { cwd: folder }), ...(permissions && permissions.length && { permissions }) };
  if (kind !== "writeStdin") {
    return { scope, command: typeof command === "string" ? displayedCommand(command, event.commandActions) : command };
  }
  const prefix = typeof command === "string" ? /^write_stdin --session-id ([0-9]{1,20}) /u.exec(command) : null;
  const word = prefix && typeof command === "string" ? command.slice(prefix[0].length) : "";
  const input = word && !/[^A-Za-z0-9_@%+=:,./-]/u.test(word) ? word : quotedWord(word);
  if (input === undefined) return { cause: "stdin_input" as const };
  const quoted = JSON.stringify(input);
  if (!program || (program.sessionId !== undefined && prefix?.[1] !== program.sessionId)) {
    return { cause: "stdin_program" as const, command: quoted };
  }
  if (program.command === null) return { cause: "too_large" as const, command: quoted };
  if (!safeOptional(program.command, 4096)) return { cause: "stdin_program" as const, command: quoted };
  return { scope: { ...scope, runningProgram: program.command, programSession: prefix?.[1] }, command: quoted };
}

export function requestReview(method: string, event: Fields, body: ApprovalBody, cause?: ReviewCause): ApprovalBody {
  const keys = method === COMMAND_APPROVAL ? [...commonFields, ...commandFields] : commonFields;
  const unknown = unknownApprovalFields(event, {}, [], false, (name) => keys.includes(name));
  const raw = typeof event.reason === "string" ? event.reason : "";
  const preview = raw.slice(0, raw[511] === "\r" && raw[512] === "\n" ? 511 : boundary(raw, 512));
  const reason = preview && safeOptional(preview, 512) ? preview : undefined;
  const common = { reason, ...(raw.length > 512 && { reasonTruncated: true as const }) };
  const blocked = (event.grantRoot != null ? "grant_root" : undefined) ?? cause ??
    (unknown.blocked ? "unknown_field" : undefined) ??
    (event.reason != null && (typeof event.reason !== "string" || !!preview && !reason) ? "unsupported_input" : undefined);
  if (blocked || !body.reviewable) {
    const excerpt = event.kind === "writeStdin" ? undefined : (!body.reviewable && body.excerpt) ||
      approvalExcerpt({ command: event.command }, "Bash");
    return fallback({ ...body, ...common, unknownFields: unknown.names, ...(unknown.more && { moreUnknownFields: true }) },
      blocked ?? (!body.reviewable ? body.cause : "unsupported_input"), excerpt);
  }
  return { ...body, ...common, ...(unknown.fields.length && { unknownFields: unknown.fields }) };
}
