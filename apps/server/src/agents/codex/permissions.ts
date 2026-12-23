import type { ChatPermissionMode, ChatSettings } from "../../../../../packages/contracts/src/index.ts";

// Codex's sandbox and approvals for a chat mode, one table for a Codex chat's or lane's turns (app-server
// fields) and its terminal (launch flags). Auto is Codex's automatic review in a workspace-write sandbox; Plan is read-only;
// Full access (`bypass`, Codex chats only) has no sandbox and no asks; Ask, Accept edits and no mode are
// workspace-write with on-request approvals.
export function codexPermissions(mode: ChatPermissionMode | undefined) {
  if (mode === "bypass") return { sandbox: "danger-full-access", approvalPolicy: "never", reviewer: "user" } as const;
  return {
    sandbox: mode === "plan" ? "read-only" : "workspace-write",
    approvalPolicy: "on-request",
    reviewer: mode === "auto" ? "auto_review" : "user",
  } as const;
}

// The same table as `codex` launch flags, for a Codex chat's or lane's terminal.
export function codexPermissionFlags(mode: ChatPermissionMode | undefined): string[] {
  if (mode === "bypass") return ["--dangerously-bypass-approvals-and-sandbox"];
  const { sandbox, approvalPolicy, reviewer } = codexPermissions(mode);
  // A thread keeps the reviewer of its last turn, so an Ask or Plan launch names it: without it, a chat that once ran
  // in Auto resumed with Codex answering its own asks.
  return reviewer === "auto_review" ? ["--approve-for-me"]
    : ["-s", sandbox, "-a", approvalPolicy, "-c", `approvals_reviewer="${reviewer}"`];
}

// Codex opens on its update prompt with "Update now" selected, where one stray Enter upgrades Codex for the whole Mac.
const NO_UPDATE_PROMPT = ["-c", "check_for_update_on_startup=false"];

// Open terminal resumes a Codex chat's thread in a terminal with the chat's own mode, model and effort.
export function codexResumeArgs(settings: Pick<ChatSettings, "mode"> & { model?: string; effort?: string } | undefined, threadId: string, trustedWorktree?: string): string[] {
  const model = settings?.model && settings.model !== "default" ? ["-m", settings.model] : [];
  const effort = settings?.effort ? ["-c", `model_reasoning_effort="${settings.effort}"`] : [];
  return ["resume", "--no-daemon", ...NO_UPDATE_PROMPT, ...codexPermissionFlags(settings?.mode), ...codexTrustArgs(trustedWorktree), ...model, ...effort,
    threadId];
}

// The holder refuses a launch part over 2048 UTF-8 bytes.
const CODEX_ARG_MAX = 2048;

// A worktree Lanehouse made is trusted for this run only, as an inline `projects` table (Codex 0.177 ignores a
// quoted dotted key). A JSON string is a TOML basic string once DEL, which JSON leaves raw and TOML forbids, is
// escaped too. A part over the cap is left out, and Codex asks. No worktree (another folder): no part.
export function codexTrustArgs(trustedWorktree: string | undefined): string[] {
  if (!trustedWorktree) return [];
  const trust = `projects={${JSON.stringify(trustedWorktree).replaceAll("\x7f", "\\u007f")}={trust_level="trusted"}}`;
  return Buffer.byteLength(trust, "utf8") <= CODEX_ARG_MAX ? ["-c", trust] : [];
}
