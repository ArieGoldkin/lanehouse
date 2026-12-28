<script setup lang="ts">
import { computed } from "vue";
import { ChevronRight, CircleHelp, CircleStop, FileText, Globe, LoaderCircle, Pencil, Search, ShieldX, Terminal, Wrench, X } from "lucide-vue-next";
import { LEAD_ANSWER, type ChatEntry } from "@lanehouse/contracts";

const props = defineProps<{ entry: ChatEntry; timeLabel?: string; open?: boolean; subagent?: boolean }>();
const emit = defineEmits<{ toggle: []; output: [entry: ChatEntry, origin: HTMLElement] }>();
const approvalStatus = { pending: "Waiting for approval", allowed: "Allowed", denied: "Denied", cancelled: "Cancelled", ended: "Ended" };
const toolStatus = { running: "Running", succeeded: "Succeeded", failed: "Failed", unknown: "Outcome unavailable", ended: "Ended" };
const questionStatus = { pending: "Waiting for answer", answered: "Answered", declined: "Declined", cancelled: "Cancelled", ended: "Ended" };
const toolIcons = new Map([
  ["file", FileText], ["read", FileText], ["fileread", FileText], ["readfile", FileText],
  ["file_read", FileText], ["read_file", FileText], ["file read", FileText], ["file-read", FileText],
  ["edit", Pencil], ["write", Pencil],
  ["shell", Terminal], ["bash", Terminal], ["terminal", Terminal],
  ["search", Search], ["grep", Search], ["glob", Search],
]);
// Until the user answers, the tool has not started, whatever the agent says.
const running = computed(() => props.entry.tool?.status === "running" && !props.entry.tool.failure &&
  (!props.entry.approval || props.entry.approval.state === "allowed"));
const failure = computed(() => !isAgentTool.value && !props.subagent ? props.entry.tool?.failure : undefined);
const approvalState = computed(() => {
  const state = props.entry.approval?.state;
  return state === "cancelled" && failure.value?.kind === "stopped" ? undefined : state;
});
const describedFailure = computed(() => failure.value?.kind === "stopped" ||
  (approvalState.value === "denied" && !props.subagent && /^(?:bash|shell|terminal|edit|write)$/iu.test(toolName.value ?? "")));
const outcomeMark = { exit: X, failed: X, hook: ShieldX, lanehouse: ShieldX, denied: ShieldX, refused: ShieldX, stopped: CircleStop };
const actionIcons = { run: Terminal, read: FileText, edit: Pencil, search: Search, web: Globe };
const icon = computed(() => failure.value ? outcomeMark[failure.value.kind] : running.value ? LoaderCircle :
  (props.entry.tool?.action && actionIcons[props.entry.tool.action]) ??
  toolIcons.get(props.entry.tool?.name.toLowerCase() ?? "") ?? Wrench);
const canReadOutput = computed(() => !!(props.entry.tool?.omittedLines || props.entry.tool?.partial));
const hasDetails = computed(() => !!(props.entry.text || props.entry.tool?.command || props.entry.tool?.output || canReadOutput.value));
const toolName = computed(() => props.entry.approval?.tool ?? props.entry.tool?.name);
const inputDecision = computed(() => toolName.value === "Program input" &&
  (approvalState.value === "allowed" || approvalState.value === "denied"));
const isAgentTool = computed(() => toolName.value === "Agent" || toolName.value === "Task");
const agentSummary = computed(() => props.entry.approval ? props.entry.approval.summary : props.entry.tool?.inputSummary);
const title = computed(() => props.entry.tool?.description
  ?? (!props.entry.approval && props.entry.tool?.command ? props.entry.tool.inputSummary || toolName.value : toolName.value));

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
    <p v-if="entry.question.state === 'answered' && entry.tool?.output?.includes(LEAD_ANSWER)
      && !entry.question.items.some(({ answer }) => answer !== undefined)">{{ entry.tool.output }}</p>
  </div>
  <component v-else :is="hasDetails ? 'details' : 'div'" class="conversation-tool"
    :class="{ 'step-row': !isAgentTool && !subagent }" :data-outcome="failure?.kind" :open="hasDetails ? open : undefined">
    <component :is="hasDetails ? 'summary' : 'div'" class="tool-summary"
      :aria-expanded="hasDetails ? open : undefined" @click="toggle">
      <component :is="icon" :size="16" :stroke-width="1.75" class="tool-icon"
        :class="{ 'tool-running': running }" aria-hidden="true" />
      <span class="tool-description">
        <strong>{{ running && entry.tool?.description ? "Running · " : "" }}{{ title }}</strong>
        <template v-if="isAgentTool">{{ agentSummary ? " · " + agentSummary : "" }}</template>
        <code v-else-if="!entry.tool?.description && !entry.tool?.command && agentSummary !== undefined">{{ agentSummary }}</code>
        <small v-if="subagent">Requested by a subagent.</small>
        <span v-if="failure" class="step-reason">{{ failure.reason }}</span>
      </span>
      <span v-if="approvalState" class="tool-status" :data-approval-state="approvalState">{{ approvalStatus[approvalState] }}{{ entry.approval?.automatic ? " · reviewed automatically" : "" }}</span>
      <span v-if="entry.tool && !inputDecision && (running || entry.tool.status !== 'running') && !(describedFailure && entry.tool.status === 'failed')" class="tool-status"
        :class="{ 'sr-only': !entry.approval && !isAgentTool && !subagent && entry.tool.status !== 'ended' }"
        :data-tool-status="entry.tool.status">{{ toolStatus[entry.tool.status] }}</span>
      <time v-if="entry.at" :datetime="entry.at" :title="timeLabel"
        :class="{ 'sr-only': !entry.approval && !isAgentTool && !subagent }">{{ timeLabel }}</time>
      <ChevronRight v-if="hasDetails" class="tool-chevron" :size="14" :stroke-width="1.75" aria-hidden="true" />
    </component>
    <div v-if="hasDetails" class="step-details">
      <code v-if="entry.tool?.command" class="step-command">$ {{ entry.tool.command }}</code>
      <pre v-else-if="entry.text">{{ entry.text }}</pre>
      <button v-if="canReadOutput" class="step-output-link" type="button" @click="emit('output', entry, $event.currentTarget as HTMLElement)">
        <template v-if="entry.tool?.omittedLines && !entry.tool.partial">{{ entry.tool.omittedLines.toLocaleString() }} {{ entry.tool.omittedLines === 1 ? 'line' : 'lines' }} above · </template>
        <template v-if="entry.tool?.partial">Part of the output · Open saved output</template><template v-else>Open full output</template>
      </button>
      <pre v-if="entry.tool?.output">{{ entry.tool.output }}</pre>
    </div>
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
.step-row { color: var(--muted); font-size: var(--chats-text-base); }
.step-row .tool-summary { align-items: flex-start; line-height: 22px; padding-block: 1px; border-radius: 6px; }
.step-row .tool-summary > svg { margin-block-start: 3px; }
summary.tool-summary { cursor: pointer; }
.tool-summary::-webkit-details-marker { display: none; }
summary.tool-summary:is(:hover, :focus-visible) { color: var(--text); }
.tool-description { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.tool-description strong { font-weight: 500; }
.tool-description small { display: block; color: var(--muted); }
.step-reason { display: block; overflow: hidden; text-overflow: ellipsis; font-size: var(--chats-text-label); line-height: 19px; }
:is([data-outcome="exit"], [data-outcome="failed"]) :is(.step-reason, .tool-icon) { color: var(--red); }
:is([data-outcome="hook"], [data-outcome="lanehouse"], [data-outcome="denied"], [data-outcome="refused"])
  :is(.step-reason, .tool-icon) { color: var(--amber); }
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
.step-details {
  margin: var(--chats-space-4) 0 var(--chats-space-8) 26px;
  padding: 10px 12px;
  border-radius: var(--chats-radius-surface);
  background: var(--code);
  color: var(--text-soft);
  font: var(--chats-text-small)/1.55 var(--mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.step-command { color: var(--text); font: inherit; display: block; }
.step-details pre { margin: 0; font: inherit; white-space: inherit; }
.step-details > * + pre { margin-block-start: 6px; }
.step-output-link { display: block; padding: 4px 0; color: var(--link); font: var(--chats-text-small) var(--sans); text-align: start; }
.step-output-link:is(:hover, :focus-visible) { text-decoration: underline; }
@media (max-width: 700px) {
  time { display: none; }
  .tool-summary, .step-output-link { min-height: 40px; }
  .step-row .tool-summary { align-items: center; }
  .step-row .tool-summary > svg { margin-block-start: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .tool-running { animation: none; }
  time, .tool-chevron { transition: none; }
}
</style>
