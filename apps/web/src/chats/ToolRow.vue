<script setup lang="ts">
import { computed } from "vue";
import { ChevronRight, CircleHelp, FileText, LoaderCircle, Pencil, Search, Terminal, Wrench } from "lucide-vue-next";
import type { ChatEntry } from "@lanehouse/contracts";

const props = defineProps<{ entry: ChatEntry; timeLabel?: string; open?: boolean; subagent?: boolean }>();
const emit = defineEmits<{ toggle: [] }>();
const approvalStatus = { pending: "Waiting for approval", allowed: "Allowed", denied: "Denied", cancelled: "Cancelled", ended: "Ended" };
const toolStatus = { running: "Running", succeeded: "Succeeded", failed: "Failed", unknown: "Outcome unavailable" };
const questionStatus = { pending: "Waiting for answer", answered: "Answered", declined: "Declined", cancelled: "Cancelled", ended: "Ended" };
const toolIcons = new Map([
  ["file", FileText], ["read", FileText], ["fileread", FileText], ["readfile", FileText],
  ["file_read", FileText], ["read_file", FileText], ["file read", FileText], ["file-read", FileText],
  ["edit", Pencil], ["write", Pencil],
  ["shell", Terminal], ["bash", Terminal], ["terminal", Terminal],
  ["search", Search], ["grep", Search], ["glob", Search],
]);
// Until the user answers, the tool has not started, whatever the agent says.
const running = computed(() => props.entry.tool?.status === "running" && props.entry.approval?.state !== "pending");
const icon = computed(() => running.value ? LoaderCircle :
  toolIcons.get(props.entry.tool?.name.toLowerCase() ?? "") ?? Wrench);
const hasDetails = computed(() => !!(props.entry.text || props.entry.tool?.output));
const toolName = computed(() => props.entry.approval?.tool ?? props.entry.tool?.name);
const isAgentTool = computed(() => toolName.value === "Agent" || toolName.value === "Task");
const agentSummary = computed(() => props.entry.approval ? props.entry.approval.summary : props.entry.tool?.inputSummary);

function toggle(event: MouseEvent) {
  if (!hasDetails.value || props.open === undefined) return;
  event.preventDefault();
  emit("toggle");
}
</script>

<template>
  <div v-if="entry.question" class="conversation-tool question-record">
    <div class="tool-summary">
      <CircleHelp class="tool-icon" :size="16" :stroke-width="1.75" aria-hidden="true" />
      <strong class="tool-description">AskUserQuestion</strong>
      <span class="tool-status">{{ questionStatus[entry.question.state] }}</span>
      <time v-if="entry.at" :datetime="entry.at" :title="timeLabel">{{ timeLabel }}</time>
    </div>
    <dl v-if="entry.question.items.length">
      <div v-for="(item, index) in entry.question.items" :key="index">
        <dt><strong v-if="item.header">{{ item.header }} · </strong>{{ item.text }}</dt>
        <dd v-if="item.answer !== undefined">{{ item.answer }}</dd>
      </div>
    </dl>
  </div>
  <component v-else :is="hasDetails ? 'details' : 'div'" class="conversation-tool" :open="hasDetails ? open : undefined">
    <component :is="hasDetails ? 'summary' : 'div'" class="tool-summary"
      :aria-expanded="hasDetails ? open : undefined" @click="toggle">
      <component :is="icon" :size="16" :stroke-width="1.75" class="tool-icon"
        :class="{ 'tool-running': running }" aria-hidden="true" />
      <span class="tool-description">
        <strong>{{ toolName }}</strong>
        <template v-if="isAgentTool">{{ agentSummary ? " · " + agentSummary : "" }}</template>
        <code v-else-if="entry.approval?.summary !== undefined || entry.tool?.inputSummary">{{ entry.approval?.summary ?? entry.tool?.inputSummary }}</code>
        <small v-if="subagent">Requested by a subagent.</small>
      </span>
      <span v-if="entry.approval" class="tool-status" :data-approval-state="entry.approval.state">{{ approvalStatus[entry.approval.state] }}{{ entry.approval.automatic ? " · reviewed automatically" : "" }}</span>
      <span v-if="entry.tool && (running || entry.tool.status !== 'running')" class="tool-status" :data-tool-status="entry.tool.status">{{ toolStatus[entry.tool.status] }}</span>
      <time v-if="entry.at" :datetime="entry.at" :title="timeLabel">{{ timeLabel }}</time>
      <ChevronRight v-if="hasDetails" class="tool-chevron" :size="14" :stroke-width="1.75" aria-hidden="true" />
    </component>
    <pre v-if="entry.text">{{ entry.text }}</pre>
    <pre v-if="entry.tool?.output">{{ entry.tool.output }}</pre>
  </component>
</template>

<style scoped>
.conversation-tool { min-width: 0; }
.question-record {
  padding: var(--chats-space-8) var(--chats-space-12);
  border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface);
  color: var(--muted);
  font-size: var(--chats-text-label);
}
.question-record dl { display: grid; gap: var(--chats-space-4); margin: var(--chats-space-4) 0 0; }
.question-record :is(dt, dd) { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-record dd { color: var(--text); }
.tool-summary { display: flex; align-items: center; gap: var(--chats-space-8); min-height: 24px; }
summary.tool-summary { cursor: pointer; }
.tool-summary::-webkit-details-marker { display: none; }
summary.tool-summary:is(:hover, :focus-visible) { color: var(--text); }
.tool-description { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.tool-description strong { font-weight: 500; }
.tool-description small { display: block; color: var(--muted); }
.tool-description code { margin-inline-start: var(--chats-space-8); color: var(--text-soft); font: var(--chats-text-small) var(--mono); }
.tool-icon, .tool-chevron { flex: none; }
.tool-running { animation: tool-spin 1.1s linear infinite; }
@keyframes tool-spin { to { transform: rotate(1turn); } }
.tool-chevron { transition: transform var(--d-s) var(--ease); }
.conversation-tool[open] .tool-chevron { transform: rotate(90deg); }
.tool-status, time { flex: none; font-size: var(--chats-text-meta); }
[data-approval-state="pending"] { color: var(--amber); }
[data-tool-status="running"] { color: var(--blue); }
[data-tool-status="succeeded"] { color: var(--green); }
[data-tool-status="failed"] { color: var(--red); }
time { opacity: 0; transition: opacity var(--d-s) var(--ease); }
.conversation-tool:is(:hover, :focus-within) time { opacity: 1; }
.conversation-tool pre {
  margin: var(--chats-space-4) 0 var(--chats-space-8);
  padding: var(--chats-space-8);
  border-radius: var(--chats-radius-surface);
  background: var(--code);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
@media (max-width: 700px) {
  time { display: none; }
  .tool-summary { gap: var(--chats-space-4); }
}
@media (prefers-reduced-motion: reduce) {
  .tool-running { animation: none; }
  time, .tool-chevron { transition: none; }
}
</style>
