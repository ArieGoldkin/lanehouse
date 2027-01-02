import type { ChatProfile } from "@lanehouse/contracts";

export function agentInstallLink(profile: ChatProfile): string | undefined {
  if (profile.id === "conversation" && profile.unavailable === "Claude Code not found") {
    return "https://code.claude.com/docs/en/quickstart#step-1-install-claude-code";
  }
  if (profile.id === "codex-chat" && profile.unavailable === "Codex not found") {
    return "https://learn.chatgpt.com/docs/codex/cli";
  }
}

/** The link's text names the program to install, not the agent as profileLabel does. */
export const agentInstallLabel = (profile: ChatProfile) => "Install " + (profile.id === "conversation" ? "Claude Code" : profile.label);
