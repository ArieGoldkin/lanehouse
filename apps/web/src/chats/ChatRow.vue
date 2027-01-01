<script setup lang="ts">
import { computed, inject, type ComputedRef } from "vue";
import { Eye, SquareTerminal } from "lucide-vue-next";
import type { ChatActivity, ChatProfile, RequestState as RequestReading } from "@lanehouse/contracts";
import { chatRoute, routeHref } from "../routes.ts";
import { chatAgent, chatStatus, laneDone, laneFromName, laneFromText, lanePhrase, requestReference, type Chat } from "./model.ts";
import AgentIcon from "./AgentIcon.vue";
import AgentMark from "./AgentMark.vue";
import ChatActionMenu from "./ChatActionMenu.vue";
import UnreadBadge from "./UnreadBadge.vue";
import LaneStoppedNotice from "./LaneStoppedNotice.vue";
import type { ChatAction, ChatActionId } from "./chat-actions.ts";
import { agentSettings } from "./effort.ts";
import { workingLabel } from "./working-activity.ts";

// The one row of the sidebar, for a lead, a lane or a chat. The name comes first, then one phrase.
const props = defineProps<{
  chat: Chat; selected: boolean; actions: readonly ChatAction[]; profiles?: readonly ChatProfile[];
  // How long ago the chat changed. The list says it, so the row renders again only when the word changes.
  age: string;
  // The lane that started this one is above it in the list.
  child?: boolean;
  // How many lanes the project of this lead has. Absent: the row is not a lead's.
  leads?: number;
  // The chat is signed out, so "Ready" would be wrong.
  signedOut?: boolean;
  activity?: ChatActivity; readActivityNow?: () => number;
}>();
const emit = defineEmits<{ open: []; openLane: [id: string]; peek: [origin: HTMLElement]; action: [action: ChatActionId] }>();

const agent = computed(() => chatAgent(props.chat));
// The agents with a mark of their own; everything else runs in a terminal.
const marked = computed(() => agent.value === "Claude" || agent.value === "Codex");
const group = computed(() => chatStatus(props.chat).group);
const unread = computed(() => props.chat.latestReply?.seen === false);
const phrase = computed(() => {
  if (props.signedOut && !props.chat.lane && !props.chat.queuePaused && !unread.value && chatStatus(props.chat).status === "ready") return;
  return lanePhrase(props.chat, props.activity && props.readActivityNow && workingLabel(props.activity, props.readActivityNow(), "row"));
});
const lanes = computed(() => props.leads ? `${props.leads} ${props.leads === 1 ? "lane" : "lanes"}` : undefined);
const branch = computed(() => props.chat.worktree && !props.chat.lane ? props.chat.branch : undefined);
// What stands after the phrase. It gives way first.
const extra = computed(() => {
  if (props.leads !== undefined) return lanes.value ?? "";
  return props.chat.laneFrom && !props.child ? laneFromName(props.chat.laneFrom) : "";
});
const settings = computed(() => agentSettings(props.chat, props.profiles));
// The agent, model and effort in words. "Claude Code's model" names its agent already.
const runsOn = computed(() => {
  const name = agent.value ?? "Terminal";
  return settings.value?.startsWith(name) ? [settings.value] : [name, settings.value].filter((word) => word !== undefined);
});
const laneRequests = inject<ComputedRef<ReadonlyMap<string, RequestReading> | undefined>>("laneRequests");
const answer = computed(() => props.chat.lane && laneRequests?.value?.get(props.chat.lane.id));
const request = computed(() => answer.value?.state === "read" ? answer.value.request : answer.value?.state === "unavailable" ? answer.value.last?.request : undefined);
const checks = computed(() => {
  const result = request.value?.checks;
  return result?.old || result?.incomplete && !result.failed ? undefined : result;
});
const attention = computed(() => checks.value?.failed ? `${checks.value.failed} failed` : checks.value?.running ? "running" : checks.value?.waiting ? "waiting" : "");
const requestTitle = computed(() => request.value && `${requestReference(request.value)} ${request.value.state}${attention.value ? ` · ${attention.value}` : ""}`);
const description = computed(() => {
  const { chat } = props;
  return [props.leads !== undefined && "Project lead", chat.lane && `Lane ${chat.lane.role} ${chat.lane.id.slice(0, 8)}`,
    laneFromText(chat), phrase.value, lanes.value, ...runsOn.value, requestTitle.value,
    request.value?.different && "Not the lane's current commit", answer.value?.state === "unavailable" && "Request status unavailable",
    chat.worktree && chat.branch && `worktree ${chat.branch}`, unread.value && "unread reply"].filter(Boolean).join(", ");
});
const tooltip = computed(() => [props.chat.title, props.chat.lane?.id.slice(0, 8), phrase.value,
  runsOn.value.join(" · "), laneFromText(props.chat), requestTitle.value, request.value?.different && "Not the lane's current commit",
  props.chat.worktree && props.chat.branch].filter(Boolean).join("\n"));

function onOpen(event: MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  emit("open");
}
</script>

<template>
  <li class="chat-item" :class="{ 'lane-child': child, 'lead-item': leads !== undefined }" :data-place="chat.id">
    <ChatActionMenu :title="chat.title" :actions="actions" @choose="emit('action', $event)">
      <a class="chat-row" :href="routeHref(chatRoute(chat.id))" :data-chat-row="chat.id" :data-group="group" :title="tooltip"
        :aria-label="chat.title" :aria-description="description" :aria-current="selected ? 'page' : undefined" @click="onOpen">
        <AgentMark :status="group" :done="group === 'idle' && !!chat.lane && laneDone(chat.lane)" />
        <span class="row-title">{{ chat.title }}</span>
        <span class="row-end"><UnreadBadge :unread="unread" /><span v-if="leads !== undefined" class="row-lead" aria-hidden="true">Lead</span>
          <time v-else :datetime="chat.updatedAt">{{ age }}</time></span>
        <span class="row-line"><AgentIcon v-if="marked" class="row-agent" :agent="agent!" /><SquareTerminal v-else class="row-agent"
          :size="13" :stroke-width="1.75" data-agent-icon="Terminal" aria-hidden="true" /><span v-if="phrase" class="row-phrase">{{ phrase }}</span><span v-if="extra" class="row-extra">{{ extra }}</span><code
          v-if="branch" class="row-extra" data-chat-branch>{{ branch }}</code>
          <span v-if="request" data-lane-request>{{ requestReference(request) }}<span v-if="attention" :style="{ color: checks?.failed ? 'var(--red)' : undefined }"> · {{ attention }}</span>{{ attention ? "" : ` ${request.state}` }}</span>
          <span v-if="answer?.state === 'unavailable'" role="img" aria-label="Request status unavailable" title="Request status unavailable"> ·</span></span>
      </a>
    </ChatActionMenu>
    <button class="icon-button row-peek" type="button" :aria-label="`Peek at ${chat.title}`" title="Peek" data-peek-trigger
      @click="emit('peek', $event.currentTarget as HTMLElement)">
      <Eye :size="16" :stroke-width="1.75" aria-hidden="true" />
    </button>
    <LaneStoppedNotice v-if="chat.stoppedLanes" class="row-stops" :stopped="chat.stoppedLanes" @open="emit('openLane', $event)" />
  </li>
</template>

<style scoped>
/* The space to the next row belongs to this one, so the highlight does not blink on the way down the list. */
.chat-item { position: relative; padding-block-end: 1px; list-style: none; }
.row-stops { padding: 0 var(--chats-space-8) 6px 32px; }
.chat-row {
  display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 1px var(--chats-space-8);
  min-width: 0; padding: 7px var(--chats-space-8) 7px 22px; border: 1px solid transparent; border-radius: var(--chats-radius-surface);
  color: var(--text); font: var(--chats-text-label)/1.35 var(--sans);
  transition: background var(--d-s) var(--ease);
}
.lead-item .chat-row { padding-inline-start: var(--chats-space-8); }
/* A lane another lane started is one step in, under it. */
.lane-child .chat-row { padding-inline-start: 38px; }
.chat-item:is(:hover, :has(:focus-visible)) .chat-row:not([aria-current]) { background: var(--hover); }
.chat-row[aria-current] { border-color: var(--selected-line); background: var(--selected); }
.chat-row[aria-current] .row-title { font-weight: 600; }
.row-title, .row-line { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-item:not(.lead-item) .chat-row:not([data-group="needs"], [aria-current]) .row-title { color: var(--text-2); }
.row-end { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: var(--chats-text-small); transition: opacity var(--d-s) var(--ease); }
time { font-variant-numeric: tabular-nums; }
.row-line { grid-column: 2 / 4; display: flex; align-items: center; gap: 0.35em; min-height: 1.35em; color: var(--muted); font-size: var(--chats-text-small); }
.row-line:has([data-lane-request]) { flex-wrap: wrap; row-gap: 0; white-space: normal; overflow-wrap: anywhere; }
.row-agent { flex: none; margin-inline-end: 2px; }
.row-phrase { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.row-extra { flex: 0 99 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: inherit; }
code.row-extra { font-family: var(--mono); }
.row-phrase + .row-extra::before, .row-extra + .row-extra::before { content: "· "; }

/* Peek and the chat's menu take the place of the age: under the pointer, with the keyboard, and while the menu is open. */
.chat-item :is(.row-peek, :deep(.chat-action-trigger)) {
  position: absolute; inset-block-start: 5px; inset-inline-end: 5px; display: grid; place-items: center;
  width: 28px; min-width: 28px; height: 28px; min-height: 28px; padding: 0; border-radius: var(--chats-radius-control);
  background: transparent; color: var(--muted); opacity: 0; transform: translateX(4px); cursor: pointer;
  transition: opacity var(--d-s) var(--ease), transform var(--d-s) var(--ease-out), background var(--d-s) var(--ease);
}
.chat-item :deep(.chat-action-trigger) { inset-inline-end: 35px; }
.chat-item:hover :is(.row-peek, :deep(.chat-action-trigger)):hover { background: var(--message); color: var(--text); }
.chat-item:is(:hover, :has(:focus-visible, [data-state="open"])) :is(.row-peek, :deep(.chat-action-trigger)) { opacity: 1; transform: none; }
.chat-item:is(:hover, :has(:focus-visible, [data-state="open"])) .row-end { opacity: 0; }
.chat-item:is(:hover, :has(:focus-visible, [data-state="open"])) .row-title { padding-inline-end: 28px; }
/* Fingers have no hover: both are always there, beside the text. */
@media (max-width: 700px), (hover: none) {
  .chat-row, .chat-item .chat-row { min-height: 52px; padding-inline-end: calc(2 * 40px + var(--chats-space-8)); }
  .chat-item :is(.row-peek, :deep(.chat-action-trigger)) {
    inset-block-start: 6px; width: 40px; min-width: 40px; height: 40px; min-height: 40px; opacity: 1; transform: none;
  }
  .chat-item :deep(.chat-action-trigger) { inset-inline-end: 45px; }
  .chat-item:is(:hover, :has(:focus-visible, [data-state="open"])) .row-end { opacity: 1; }
  .chat-item:is(:hover, :has(:focus-visible, [data-state="open"])) .row-title { padding-inline-end: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .chat-row, .row-end, .chat-item :is(.row-peek, :deep(.chat-action-trigger)) { transition: none; }
}
</style>
