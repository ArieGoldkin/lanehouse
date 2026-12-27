// Runtime-only control frames are handled below the installed SDK message inventory.
const shown = (reason: string) => ({ shown: true, reason });
const omitted = (reason: string) => ({ shown: false, reason });

export const claudeMessageInventory = {
  assistant: shown("Replies and tool steps from the main conversation."),
  auth_status: omitted("The chat uses its own sign-in check."),
  conversation_reset: shown("The existing conversation reset notice."),
  prompt_suggestion: omitted("The composer does not surface provider suggestions."),
  rate_limit_event: shown("An explicitly reached usage limit."),
  result: shown("Turn completion, failure or interruption."),
  stream_event: shown("Incremental main-conversation replies and tool activity."),
  "system/api_retry": shown("A retry in the active turn."),
  "system/background_tasks_changed": shown("Running background helpers and commands."),
  "system/commands_changed": shown("Updates the command menu."),
  "system/compact_boundary": shown("A conversation history boundary."),
  "system/control_request_progress": omitted("Side requests are outside the main conversation."),
  "system/elicitation_complete": omitted("Resolves provider interaction outside this timeline."),
  "system/files_persisted": omitted("Internal file persistence acknowledgement."),
  "system/hook_progress": omitted("Internal hook activity."),
  "system/hook_response": omitted("Internal hook output can contain sensitive data."),
  "system/hook_started": omitted("Internal hook activity."),
  "system/informational": shown("A prompt refusal can supply the reason for its existing notice."),
  "system/init": shown("Sets chat and command-menu state without adding a transcript row."),
  "system/local_command_output": omitted("Arbitrary local command output is outside the chat event display."),
  "system/memory_recall": omitted("Internal context activity."),
  "system/mirror_error": omitted("Internal transcript mirror diagnostics."),
  "system/model_refusal_fallback": omitted("The chat receives the resulting assistant response and model."),
  "system/model_refusal_no_fallback": omitted("Completion or failure comes through the result."),
  "system/notification": omitted("No separate notification surface for provider diagnostics."),
  "system/permission_denied": omitted("The existing approval and tool result flows show permission outcomes."),
  "system/plugin_install": omitted("Plugin management is outside the chat timeline."),
  "system/session_state_changed": shown("Updates working and waiting activity."),
  "system/session_writes_lost": omitted("Internal transcript persistence diagnostics."),
  "system/status": shown("Updates the chat permission mode."),
  "system/task_notification": shown("A helper result in the conversation."),
  "system/task_progress": shown("The current helper label."),
  "system/task_started": shown("Running helpers and commands."),
  "system/task_updated": shown("Helper and command activity, moves and terminal outcomes."),
  "system/thinking_tokens": omitted("Internal token activity is outside the timeline."),
  "system/worker_shutting_down": omitted("The existing process lifecycle handles exit."),
  tool_progress: omitted("The existing tool rows describe progress."),
  tool_use_summary: omitted("Tool steps already have their own rows."),
  user: shown("Main-conversation prompts and tool results."),
} as const;

export function knownClaudeMessage({ type, subtype }: Record<string, unknown>) {
  if (typeof type !== "string") return false;
  if (type === "command_lifecycle") return true;
  const key = type === "system" && typeof subtype === "string" ? "system/" + subtype : type;
  return Object.hasOwn(claudeMessageInventory, key);
}
