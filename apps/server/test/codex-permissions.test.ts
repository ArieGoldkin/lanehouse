import { expect, test } from "bun:test";
import { codexPermissions } from "../src/agents/codex/permissions.ts";
import { readStoredChatSettings, sdkPermissionMode } from "../src/agents/claude/settings.ts";

test("one table maps a chat mode to Codex's sandbox and approvals", () => {
  expect(codexPermissions(undefined)).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("default")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("acceptEdits")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("auto")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "auto_review" });
  expect(codexPermissions("plan")).toEqual({ sandbox: "read-only", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("bypass")).toEqual({ sandbox: "danger-full-access", approvalPolicy: "never", reviewer: "user" });
});

test("Full access is kept as saved, but never reaches Claude", () => {
  expect(readStoredChatSettings({ mode: "bypass" })).toEqual({ model: undefined, mode: "bypass" });
  expect(readStoredChatSettings({ mode: "nonsense" })).toEqual({ model: undefined, mode: "default" });
  expect(sdkPermissionMode("bypass")).toBe("default");
  expect(sdkPermissionMode("plan")).toBe("plan");
});

test("a trust part for a worktree Lanehouse made, escaped as a TOML basic string, left out over the argv cap", async () => {
  const { codexTrustArgs } = await import("../src/agents/codex/permissions.ts");
  expect(codexTrustArgs(undefined)).toEqual([]);
  expect(codexTrustArgs("/w/t")).toEqual(["-c", 'projects={"/w/t"={trust_level="trusted"}}']);
  expect(codexTrustArgs('/w/a"b\\c').at(-1)).toBe('projects={"/w/a\\"b\\\\c"={trust_level="trusted"}}');
  expect(codexTrustArgs("/w/a\x7fb").at(-1)).toBe('projects={"/w/a\\u007fb"={trust_level="trusted"}}');
  expect(codexTrustArgs(`/${"é".repeat(1100)}`)).toEqual([]);
});
