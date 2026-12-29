import { CLAUDE_CHAT_DEFAULT, UNAVAILABLE_EFFORT_OVERFLOW, isClaudeChatDefault, type ChatModel, type ChatProfile, type ChatSettings, type EffortLevel, type SentEffort } from "@lanehouse/contracts";
import type { Chat } from "./model.ts";

// A Claude chat's "Default" is Claude Code's own model setting, which Lanehouse does not read; it is named
// as such, so it never reads as Lanehouse's default (Opus at medium).
export const CLAUDE_CODE_SETTING = "Claude Code's setting";
export const CLAUDE_CODE_MODEL = "Claude Code's model";
// A Codex chat with no chosen model runs Codex's own default.
export const CODEX_MODEL = "Codex default";

// Short labels. Which levels show comes from the provider, per model.
export const effortLabels: Record<EffortLevel, string> = {
  low: "Low", medium: "Medium", high: "High", xhigh: "X-high", max: "Max", ultra: "Ultra", persistent: "Persistent",
};
export const effortHints: Partial<Record<SentEffort, string>> = {
  ultra: "Thinks the most, and hands parts of the work to helpers by itself.",
  persistent: "Keeps working on long tasks.",
};

export function unavailableEffortNote(model: ChatModel | undefined, provider: string) {
  const names = model?.unavailableEffortLevels;
  if (names?.length) {
    const listed = names.map((name) => name === UNAVAILABLE_EFFORT_OVERFLOW ? "other levels" : `“${name}”`).join(", ");
    return `${provider} also offers ${listed}, which this version of Lanehouse cannot use yet.`;
  }
}

// A chat's model and effort in a list, in the menu's words. Its profile's list only names the model; without it the id shows.
// Nothing for a terminal, whose model Lanehouse does not know.
export function agentSettings({ agents, chatSettings }: Pick<Chat, "agents" | "chatSettings">, profiles?: readonly ChatProfile[]) {
  const profile = agents.find(({ mode }) => mode === "protocol")?.profile;
  if (!profile) return;
  const models = profiles?.find(({ id }) => id === profile)?.models;
  const id = chatSettings?.model ?? "default";
  const own = profile === "codex-chat" ? CODEX_MODEL : CLAUDE_CODE_MODEL;
  const model = id === "default" ? own : shownModel(chatSettings, undefined, models)?.label ?? unlistedModelName(id);
  return chatSettings?.effort ? `${model} · ${effortLabels[chatSettings.effort]}` : model;
}

// The model the menu shows as chosen: the server's resolved row, else the listed row with the saved id.
export function shownModel(settings: ChatSettings | undefined, selectedModel?: ChatModel, models?: readonly ChatModel[]) {
  const id = settings?.model ?? "default";
  return selectedModel ?? models?.find((model) => model.id === id);
}

// A chosen model's name before its list has loaded: Lanehouse's default says "Opus", any other its id.
export function unlistedModelName(id: string) {
  return id === CLAUDE_CHAT_DEFAULT.model ? "Opus" : id;
}

// The effort the menu shows, and so the one a send carries: the saved level when the shown model lists it,
// else Default (Claude Code's own setting). The server delivers a prompt at exactly this level or refuses it.
// While no model list has loaded, Lanehouse's own default pair (Opus at medium) shows and is sent as it is:
// the server trusts that pair, so a fresh project's first message goes at medium.
export function shownEffort(settings: ChatSettings | undefined, selectedModel?: ChatModel, models?: readonly ChatModel[]): SentEffort {
  const level = settings?.effort;
  if (level && !selectedModel && !models?.length && isClaudeChatDefault(settings)) return level;
  return level && shownModel(settings, selectedModel, models)?.effortLevels?.includes(level) ? level : "default";
}
