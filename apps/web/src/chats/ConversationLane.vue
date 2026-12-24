<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { ChevronDown } from "lucide-vue-next";
import { CHAT_PEEK_REPLY_UNITS, statusToken, type Lane } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";
import AgentMark from "./AgentMark.vue";
import { laneMark, laneWord } from "./lane-rows.ts";

const props = defineProps<{
  title: string; stage: string; line?: string; open: boolean; description?: string;
  state?: Lane["state"] | "started"; report?: boolean; expanded?: boolean; replyLane?: Lane; runtime?: ClientRuntime;
}>();
const emit = defineEmits<{ open: []; toggle: [origin: HTMLElement]; revealReply: [card: HTMLElement] }>();
const card = ref<HTMLElement>();
const bodyId = useId();
const mark = computed(() => laneMark(props.stage, props.state));
const label = computed(() => [`${props.report ? "Report from lane" : "Open lane"} ${props.title}`, props.stage, props.line].filter(Boolean).join(", "));
const reply = ref<string | null>();
watch([() => props.expanded, () => props.replyLane?.id], ([expanded], _, cleanup) => {
  reply.value = undefined;
  const lane = props.replyLane;
  if (!expanded || !lane || !props.runtime) return;
  const cancel = props.runtime.readPeekReply({ sessionId: lane.sessionId, agentId: lane.id }, (text) => {
    if (!props.expanded || props.replyLane?.id !== lane.id) return;
    const shown = replyExcerpt(text);
    if (shown && card.value) emit("revealReply", card.value);
    reply.value = shown;
  });
  cleanup(cancel);
}, { immediate: true });

function replyExcerpt(text?: string) {
  if (text === undefined || text === "") return text ?? null;
  const lines = text.split(/\r?\n/u);
  const lastStatus = lines.findLastIndex((line) => !!statusToken(line));
  if (lastStatus === -1) {
    // Peek clips at 280 code units, or one earlier to keep a surrogate pair intact.
    return text.length >= CHAT_PEEK_REPLY_UNITS && text.endsWith("…") ? text : null;
  }
  const status = statusToken(lines[lastStatus])!;
  if (status.word !== props.stage || status.rest.trim().replace(/\s+/gu, " ") !== (props.line ?? "")) return null;
  lines.splice(lastStatus, 1);
  return lines.join("\n").trim();
}
</script>

<template>
  <div ref="card" class="conversation-lane">
    <component :is="report || open ? 'button' : 'div'" class="conversation-lane-row" :type="report || open ? 'button' : undefined"
      :aria-label="report || open ? label : undefined" :aria-description="description"
      :aria-expanded="report ? !!expanded : undefined" :aria-controls="report ? bodyId : undefined"
      @click="report ? emit('toggle', $event.currentTarget) : open && emit('open')">
      <AgentMark v-if="!mark.icon" status="working" />
      <component v-else :is="mark.icon" :size="15" :stroke-width="1.75" :style="{ color: mark.color }" aria-hidden="true" />
      <strong :title="title">{{ title }}</strong>
      <span v-if="line" class="lane-line">{{ line }}</span>
      <span class="lane-stage" :title="stage" :style="{ color: mark.color }">{{ laneWord(stage) }}</span>
      <ChevronDown v-if="report" :size="14" :style="{ rotate: expanded ? '180deg' : undefined }" aria-hidden="true" />
    </component>
    <div v-if="report" v-show="expanded" :id="bodyId" class="conversation-lane-body">
      <p v-if="expanded && !reply">{{ [laneWord(stage), line].filter(Boolean).join(" ") }}</p>
      <template v-if="expanded && replyLane">
        <p v-if="reply" class="lane-reply">{{ reply }}</p>
        <p v-else class="lane-reply" role="status">{{ reply === undefined ? "Loading lane reply…" : reply === "" ? "The lane has no reply." : "Lane reply unavailable." }}</p>
      </template>
      <button v-if="expanded && open" type="button" class="chats-ghost" @click="emit('open')">Open lane</button>
    </div>
  </div>
</template>

<style scoped>
.conversation-lane {
  width: 100%; min-width: 0; border: 1px solid var(--line); border-radius: var(--chats-radius-surface);
  background: var(--panel); color: var(--text); font: var(--chats-text-label)/1.4 var(--sans);
}
.conversation-lane-row {
  display: flex; align-items: center; gap: var(--chats-space-8); min-width: 0; width: 100%; min-height: 40px;
  padding: 6px 12px; text-align: start; border-radius: inherit;
}
button.conversation-lane-row { cursor: pointer; }
button.conversation-lane-row:is(:hover, :focus-visible) { background: var(--hover); }
button.conversation-lane-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.conversation-lane-row > svg { flex: none; }
.conversation-lane-row :is(strong, span) { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conversation-lane-row strong { font-weight: 600; max-width: 48%; }
.lane-line { flex: 1; }
.lane-stage { max-width: 38%; margin-inline-start: auto; font-size: var(--chats-text-small); }
.conversation-lane-body { padding: 2px 12px 12px 35px; }
.conversation-lane-body p { white-space: pre-wrap; overflow-wrap: anywhere; }
.conversation-lane-body button { margin-block-start: 4px; }
@media (max-width: 700px) { .conversation-lane-body button { min-height: 40px; } }
</style>
