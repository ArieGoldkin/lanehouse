import type { ChatApprovalPage, ChatApprovalRequest, ChatView } from "@lanehouse/contracts";

export const approvalWaitingElsewhere = "Waiting for approval in another window.";

export function activeChatRequest(view: ChatView | undefined) {
  if (view?.state !== "ready" || !view.activeRequestId) return;
  const approval = view.approvals?.find(({ id }) => id === view.activeRequestId);
  if (approval) return { kind: "approval" as const, request: approval };
  const question = view.requests?.find(({ id, state }) => id === view.activeRequestId && state === "pending");
  if (question) return { kind: "question" as const, request: question };
}

export function approvalSummary(request: ChatApprovalRequest) {
  if (!request.reviewable) return request.excerpt ?? approvalCause(request.cause);
  const { summary } = request;
  switch (summary.kind) {
    case "command": return typeof summary.command === "string" ? summary.command : summary.command.excerpt;
    case "url": return summary.url;
    case "network": return summary.port === undefined ? summary.host : `${summary.host} (port ${summary.port})`;
    case "plan": return summary.plan.excerpt || "Proposed plan";
    default: return summary.path;
  }
}

const approvalCauses = {
  too_large: "The request is too long to review here.",
  unsafe_characters: "The request contains characters that cannot be shown here.",
  unsupported_input: "This tool or its input cannot be reviewed here.",
  working_folder: "The working folder cannot be reviewed here.",
  extra_permissions: "These extra permissions cannot be shown in full.",
  stdin_program: "The running program could not be identified.",
  stdin_input: "The full program input could not be shown.",
  network_context: "This network request cannot be reviewed here.",
  command_kind: "This command request type cannot be reviewed here.",
  environment: "This request targets an environment that cannot be reviewed here.",
  grant_root: "This request asks for write access that can last beyond this edit.",
  permissions_request: "This permissions request cannot be reviewed here.",
  unknown_field: "A new request field could not be shown in full.",
};

export function approvalCause(cause: Extract<ChatApprovalRequest, { reviewable: false }>["cause"]) {
  return approvalCauses[cause];
}

export type ApprovalField = ChatApprovalPage["field"];
type FilePart = { excerpt: string; units: number; bytes: number };

export function approvalParts(request: ChatApprovalRequest): { field: ApprovalField; part: FilePart }[] {
  if (!request.reviewable) return [];
  const { summary } = request;
  if (summary.kind === "command" && typeof summary.command !== "string") return [{ field: "command", part: summary.command }];
  if (summary.kind === "plan") return [{ field: "plan", part: summary.plan }];
  if (summary.kind === "file_write") return [{ field: "content", part: summary.content }];
  if (summary.kind === "file_edit") return [
    { field: "oldText", part: summary.oldText },
    { field: "newText", part: summary.newText },
  ];
  return [];
}

const ambiguous = /[\u2800\uFFFC\uFFFD\p{Zs}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u;
const unmarkedWhitespace = new Set([" ", "\n", "\t", "\r\n"]);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emoji = /^\p{RGI_Emoji}$/v;

export function approvalTextParts(text: string, fileBody: boolean) {
  const parts: { text: string; marker?: string }[] = [];
  let plain = "";
  for (const { segment } of graphemes.segment(text)) {
    if (unmarkedWhitespace.has(segment) || (fileBody && emoji.test(segment)) || !ambiguous.test(segment)) {
      plain += segment;
      continue;
    }
    for (const character of segment) {
      if (unmarkedWhitespace.has(character) || !ambiguous.test(character)) {
        plain += character;
        continue;
      }
      if (plain) parts.push({ text: plain });
      plain = "";
      const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
      parts.push({ text: character, marker: "U+" + code });
    }
  }
  if (plain) parts.push({ text: plain });
  return parts;
}
