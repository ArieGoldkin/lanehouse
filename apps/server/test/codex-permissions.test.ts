import { expect, test } from "bun:test";
import { codexPermissions } from "../src/agents/codex/permissions.ts";
import { readStoredChatSettings, sdkPermissionMode } from "../src/agents/claude/settings.ts";
import { codexPermissionFlags } from "../src/agents/codex/permissions.ts";

test("one table maps a chat mode to Codex's sandbox and approvals", () => {
  expect(codexPermissions(undefined)).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("default")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("acceptEdits")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("auto")).toEqual({ sandbox: "workspace-write", approvalPolicy: "on-request", reviewer: "auto_review" });
  expect(codexPermissions("plan")).toEqual({ sandbox: "read-only", approvalPolicy: "on-request", reviewer: "user" });
  expect(codexPermissions("bypass")).toEqual({ sandbox: "danger-full-access", approvalPolicy: "never", reviewer: "user" });
});

test("the same table as codex flags, Full access included", () => {
  expect(codexPermissionFlags("auto")).toEqual(["--approve-for-me"]);
  expect(codexPermissionFlags("plan")).toEqual(["-s", "read-only", "-a", "on-request", "-c", 'approvals_reviewer="user"']);
  expect(codexPermissionFlags(undefined)).toEqual(["-s", "workspace-write", "-a", "on-request", "-c", 'approvals_reviewer="user"']);
  expect(codexPermissionFlags("bypass")).toEqual(["--dangerously-bypass-approvals-and-sandbox"]);
});

test("Full access is kept as saved, but never reaches Claude", () => {
  expect(readStoredChatSettings({ mode: "bypass" })).toEqual({ model: undefined, mode: "bypass" });
  expect(readStoredChatSettings({ mode: "nonsense" })).toEqual({ model: undefined, mode: "default" });
  expect(sdkPermissionMode("bypass")).toBe("default");
  expect(sdkPermissionMode("plan")).toBe("plan");
});

test("Open terminal resumes a Codex chat with its own mode, model and effort, Full access included", async () => {
  const { codexResumeArgs } = await import("../src/agents/codex/permissions.ts");
  expect(codexResumeArgs(undefined, "t1")).toEqual(["resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "-s", "workspace-write", "-a", "on-request", "-c", 'approvals_reviewer="user"', "t1"]);
  expect(codexResumeArgs({ mode: "auto", model: "gpt-a", effort: "high" }, "t1"))
    .toEqual(["resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "--approve-for-me", "-m", "gpt-a", "-c", "model_reasoning_effort=\"high\"", "t1"]);
  expect(codexResumeArgs({ mode: "bypass", model: "default" }, "t1"))
    .toEqual(["resume", "--no-daemon", "-c", "check_for_update_on_startup=false", "--dangerously-bypass-approvals-and-sandbox", "t1"]);
});

test("a trust part for a worktree Lanehouse made, escaped as a TOML basic string, left out over the argv cap", async () => {
  const { codexTrustArgs } = await import("../src/agents/codex/permissions.ts");
  expect(codexTrustArgs(undefined)).toEqual([]);
  expect(codexTrustArgs("/w/t")).toEqual(["-c", 'projects={"/w/t"={trust_level="trusted"}}']);
  expect(codexTrustArgs('/w/a"b\\c').at(-1)).toBe('projects={"/w/a\\"b\\\\c"={trust_level="trusted"}}');
  expect(codexTrustArgs("/w/a\x7fb").at(-1)).toBe('projects={"/w/a\\u007fb"={trust_level="trusted"}}');
  expect(codexTrustArgs(`/${"é".repeat(1100)}`)).toEqual([]);
});
