import type { ChatPermissionMode } from "../../../../../packages/contracts/src/index.ts";

// Codex's sandbox and approvals for a chat mode, one table for a Codex chat's or lane's turns (app-server
// fields). Auto is Codex's automatic review in a workspace-write sandbox; Plan is read-only;
// Full access (`bypass`) has no sandbox and no asks; Ask, Accept edits and no mode are
// workspace-write with on-request approvals.
export function codexPermissions(mode: ChatPermissionMode | undefined) {
  if (mode === "bypass") return { sandbox: "danger-full-access", approvalPolicy: "never", reviewer: "user" } as const;
  return {
    sandbox: mode === "plan" ? "read-only" : "workspace-write",
    approvalPolicy: "on-request",
    reviewer: mode === "auto" ? "auto_review" : "user",
  } as const;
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
