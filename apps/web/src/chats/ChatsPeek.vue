<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { Columns2, MessageSquare, X } from "lucide-vue-next";
import type { ChatActivity, ChatPeekView, ChatView } from "@lanehouse/contracts";
import AgentMark from "./AgentMark.vue";
import ApprovalText from "./ApprovalText.vue";
import { activeChatRequest, approvalSummary } from "./approvals.ts";
import { chatAge, chatAgent, chatStatus, laneDone, lanePhrase, type Chat } from "./model.ts";
import { plainMessage } from "./conversation.ts";
import { workingLabel } from "./working-activity.ts";

// A small card beside the chat's row, to read it without leaving yours. On a phone it fills the screen.
const props = defineProps<{
  chat: Chat; available: boolean; loading: boolean; welcomed: boolean;
  questionView?: ChatView; approvalView?: ChatView; summary?: ChatPeekView;
  activity?: ChatActivity; readActivityNow?: () => number; beside?: boolean;
}>();
const emit = defineEmits<{
  close: []; leave: []; open: []; openBeside: []; openQuestion: [agentId: string]; openApproval: [agentId: string];
}>();
const card = ref<HTMLElement>();
const close = ref<HTMLButtonElement>();
function focusClose() { close.value?.focus({ preventScroll: true }); }
defineExpose({ focusClose });

// Where the row is. The style keeps the card inside the window whatever this says.
const place = ref<Record<string, string>>({});
function press(event: PointerEvent) {
  const target = event.target as Element | null;
  if (card.value?.contains(target) || target?.closest?.("[data-peek-trigger]")) return;
  emit("leave");
}
onMounted(() => {
  const view = card.value?.parentElement?.getBoundingClientRect();
  const row = document.querySelector(`[data-chat-row="${props.chat.id}"]`)?.getBoundingClientRect();
  const list = (document.querySelector(".chats-view > .list") ?? document.querySelector(".chats-rail"))?.getBoundingClientRect();
  if (view && list) place.value = { "--peek-left": `${list.right - view.left}px`, ...(row && { "--peek-top": `${row.top - view.top - 8}px` }) };
  focusClose();
  window.addEventListener("pointerdown", press, true);
});
onUnmounted(() => window.removeEventListener("pointerdown", press, true));

const protocol = computed(() => props.chat.agents.some(({ mode }) => mode === "protocol"));
const readyQuestionView = computed(() => props.available && props.questionView?.state === "ready" ? props.questionView : undefined);
const firstQuestion = computed(() => {
  const current = activeChatRequest(readyQuestionView.value);
  if (current?.kind === "question") return current.request.questions[0]?.text;
});
const approval = computed(() => {
  const view = props.approvalView;
  if (!props.available || view?.sessionId !== props.chat.id) return;
  const current = activeChatRequest(view);
  if (current?.kind === "approval") return { request: current.request, agentId: view.agentId };
});
const approvalAgent = computed(() => {
  if (!props.welcomed) return;
  return approval.value?.agentId ?? props.chat.agents.find(({ mode, status }) =>
    mode === "protocol" && status.value === "waiting_approval")?.id;
});
const questionAgent = computed(() => {
  if (firstQuestion.value) return readyQuestionView.value?.agentId;
  return props.chat.agents.find(({ id, mode, status }) =>
    id !== readyQuestionView.value?.agentId && mode === "protocol" && status.value === "waiting_question")?.id;
});
const workingText = computed(() => props.activity && props.readActivityNow
  ? workingLabel(props.activity, props.readActivityNow(), "peek") : undefined);
// The room's view can know of a request before the roster does. Otherwise it is the phrase of the row and of Home.
const phrase = computed(() => props.loading ? "Loading status…" : !props.available ? "Status unavailable"
  : workingText.value ? workingText.value : approvalAgent.value ? "Asks for your approval"
  : questionAgent.value && !props.chat.lane?.askedLead ? "Asks you a question" : lanePhrase(props.chat));
const group = computed(() => !props.available ? "idle" : workingText.value ? "working"
  : approvalAgent.value || (questionAgent.value && !props.chat.lane?.askedLead) ? "needs" : chatStatus(props.chat).group);
const readySummary = computed(() => props.available && props.summary?.state === "ready" ? props.summary : undefined);
const lastReply = computed(() => readySummary.value?.reply);
const summaryStatus = computed(() => {
  if (!protocol.value) return "Conversation preview unavailable for terminal chats";
  if (!props.available) return;
  if (!props.summary || props.summary.state === "loading") return "Loading conversation summary…";
  if (props.summary.state === "unavailable") return "Conversation summary unavailable.";
  if (!props.summary.reply) return "No reply yet";
});
const lastActivity = computed(() => {
  const { updatedAt, agents, terminals } = props.chat;
  const times = [
    ...agents.map(({ status }) => status.observedAt),
    ...terminals.map(({ createdAt, exit }) => exit?.observedAt ?? createdAt),
    lastReply.value?.at,
  ];
  return times.reduce<string>((latest, at) => at && Date.parse(at) > Date.parse(latest) ? at : latest, updatedAt);
});
</script>

<template>
  <aside ref="card" class="chats-peek" aria-label="Peek" :style="place">
    <header class="peek-header">
      <h2 class="peek-title">{{ chat.title }}</h2>
      <button ref="close" class="peek-close" type="button" aria-label="Close Peek" @click="emit('close')">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </header>
    <p class="peek-status" role="status" :data-group="group">
      <AgentMark :status="group" :done="available && group === 'idle' && !!chat.lane && laneDone(chat.lane)" /><span :role="workingText ? 'timer' : undefined">{{ phrase }}</span>
    </p>
    <blockquote v-if="approval" class="peek-quote peek-approval">
      <strong><ApprovalText :text="approval.request.tool" inline /></strong>
      <p><ApprovalText :text="approvalSummary(approval.request).split(/[\r\n]/u, 1)[0] ?? ''" inline /></p>
    </blockquote>
    <blockquote v-else-if="firstQuestion" class="peek-quote peek-question"><p>{{ firstQuestion }}</p></blockquote>
    <p v-if="summaryStatus" class="peek-muted" role="status">{{ summaryStatus }}</p>
    <blockquote v-if="lastReply" class="peek-reply"><p>{{ plainMessage(lastReply.text) }}</p></blockquote>
    <p class="peek-muted">{{ [chat.projectLabel, chatAgent(chat)].filter(Boolean).join(" · ") }} ·
      <time :datetime="lastActivity" :title="`Last recorded activity: ${new Date(lastActivity).toLocaleString()}`">{{ chatAge(lastActivity) }}</time>
    </p>
    <div class="peek-actions">
      <button v-if="approvalAgent" class="peek-button primary" type="button" :disabled="!available" @click="emit('openApproval', approvalAgent)">
        <MessageSquare :size="14" :stroke-width="1.75" aria-hidden="true" />Open approval
      </button>
      <button v-else-if="questionAgent" class="peek-button primary" type="button" :disabled="!available" @click="emit('openQuestion', questionAgent)">
        <MessageSquare :size="14" :stroke-width="1.75" aria-hidden="true" />Open question
      </button>
      <button class="peek-button" type="button" @click="emit('open')">Open</button>
      <button v-if="beside" class="peek-button" :class="{ primary: !approvalAgent && !questionAgent }" type="button" @click="emit('openBeside')">
        <Columns2 :size="14" :stroke-width="1.75" aria-hidden="true" />Open beside
      </button>
    </div>
  </aside>
</template>

<style scoped>
.chats-peek {
  --peek-y: clamp(var(--chats-space-8), var(--peek-top, var(--chats-space-8)), max(var(--chats-space-8), 100% - 320px));
  position: absolute; z-index: 15; inset-block-start: var(--peek-y);
  inset-inline-start: max(var(--chats-space-8), min(var(--peek-left, 0px) + var(--chats-space-8), 100% - 400px - var(--chats-space-8)));
  display: grid; align-content: start; gap: var(--chats-space-8); width: min(400px, 100% - 2 * var(--chats-space-8));
  max-height: calc(100% - var(--peek-y) - var(--chats-space-8)); overflow: auto; overscroll-behavior: contain;
  padding: var(--chats-space-12) var(--chats-space-16) var(--chats-space-16);
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-bubble); background: var(--float); box-shadow: var(--float-shadow);
  color: var(--text); font-size: var(--chats-text-label); overflow-wrap: anywhere;
}
.peek-header { display: flex; align-items: flex-start; gap: var(--chats-space-8); }
.peek-title { flex: 1; min-width: 0; margin: 0; font-size: var(--chats-text-base); font-weight: 600; line-height: 1.4; }
.peek-status { display: flex; align-items: center; gap: 6px; color: var(--muted); font-weight: 500; }
.peek-status[data-group="needs"] { color: var(--amber); }
.peek-status[data-group="working"] { color: var(--blue); }
.peek-muted { color: var(--muted); font-size: var(--chats-text-small); }
.peek-quote {
  padding: var(--chats-space-8) var(--chats-space-12); border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface); background: var(--code); color: var(--text-soft);
}
.peek-approval :is(strong, p) { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.peek-approval :deep(.approval-text) { white-space: pre; }
.peek-question { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.peek-question p, .peek-reply p { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 5; }
.peek-reply { color: var(--muted); }
.peek-reply p { white-space: pre-line; }
.peek-actions { display: flex; flex-wrap: wrap; gap: var(--chats-space-8); margin-block-start: var(--chats-space-4); }
.peek-close, .peek-button {
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-surface); color: inherit; font: inherit; cursor: pointer;
}
.peek-close {
  display: grid; place-items: center; flex: none; width: var(--chats-compact-row-height); height: var(--chats-compact-row-height);
  margin: -4px -6px 0 0; border-color: transparent; color: var(--muted);
}
.peek-button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 0 13px; font-weight: 500;
}
.peek-button svg { flex: none; }
.peek-button.primary { border-color: transparent; background: var(--accent); color: var(--on-accent); }
.peek-close:hover, .peek-button:not(.primary):enabled:hover { background: var(--hover); color: var(--text); }
.chats-view .peek-button.primary:focus-visible { outline: 2px solid var(--accent-foreground); outline-offset: 2px; }
.peek-button:disabled { opacity: 0.55; cursor: default; }
@media (max-width: 900px) {
  .chats-peek { inset: 0; z-index: 30; width: 100%; max-height: none; border: 0; border-radius: 0; box-shadow: none; }
}
@media (max-width: 700px) {
  .peek-header { align-items: center; }
  .peek-close { width: 40px; height: 40px; margin: 0; }
  .peek-button { min-width: 40px; min-height: 40px; }
}
</style>
