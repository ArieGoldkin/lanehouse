import type { ChatPermissionMode } from "../../../../../packages/contracts/src/index.ts";

// Ask and Plan use read-only in the app server.
// Auto uses workspace-write with automatic review. Accept edits uses workspace-write with user approvals.
export function codexPermissions(mode: ChatPermissionMode | undefined) {
  if (mode === "bypass") return { sandbox: "danger-full-access", approvalPolicy: "never", reviewer: "user" } as const;
  return {
    sandbox: mode === "auto" || mode === "acceptEdits" ? "workspace-write" : "read-only",
    approvalPolicy: "on-request",
    reviewer: mode === "auto" ? "auto_review" : "user",
  } as const;
}

// A turn names the same built-in policy as its thread, in the app server's turn format.
export function codexSandboxPolicy(sandbox: ReturnType<typeof codexPermissions>["sandbox"]) {
  switch (sandbox) {
    case "danger-full-access": return { type: "dangerFullAccess" } as const;
    case "read-only": return { type: "readOnly", networkAccess: false } as const;
    case "workspace-write": return { type: "workspaceWrite", writableRoots: [], networkAccess: false,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false } as const;
  }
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
