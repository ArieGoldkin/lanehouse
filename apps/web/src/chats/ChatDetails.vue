<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ChevronRight, Folder, GitBranch } from "lucide-vue-next";
import { statusDescription, type ChatActivity, type ChatView, type Lane } from "@lanehouse/contracts";
import AgentMark from "./AgentMark.vue";
import { compactsAt, contextMeter } from "./context-meter.ts";
import { keepRowFocus } from "./keep-row-focus.ts";
import { laneMark, laneWord } from "./lane-rows.ts";
import { arrangeChats, laneDone, laneStage, type Chat } from "./model.ts";
import { workingTime } from "./working-activity.ts";

const props = defineProps<{
  folder: string; branch?: string; worktree?: string; context?: ChatView["context"]; lanes?: Chat[];
  activities?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
}>();
const emit = defineEmits<{ openLane: [lane: Lane] }>();
const card = ref<HTMLElement>();
keepRowFocus(card);
const foldedOpen = ref(false);
const groups = computed(() => arrangeChats(props.lanes ?? []).groups);
const heading = computed(() => {
  const { needs, working } = groups.value;
  return needs.length ? `${needs.length} ${needs.length === 1 ? "needs" : "need"} you` : working.length ? `${working.length} working` : "";
});
const foldLabel = computed(() => {
  const counts = new Map<string, number>();
  for (const chat of groups.value.finished) {
    const word = laneWord(laneStage(chat.lane!));
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].map(([word, count]) => `${count} ${word}`).join(" · ");
});
const rows = computed(() => {
  const { needs, working, finished } = groups.value;
  const row = (chat: Chat, folded = false) => {
    const lane = chat.lane!;
    const stage = laneStage(lane);
    const word = chat.queuePaused && laneDone(lane) ? "queue paused" : stage;
    const activity = lane.state === "working" ? props.activities?.get(chat.id) : undefined;
    const line = (lane.report && statusDescription(lane.report.line)) || activity?.tool;
    const time = activity && props.readActivityNow && workingTime(activity.startedAt, props.readActivityNow(), true);
    return { lane, folded, label: [`Lane ${lane.title}`, word, word !== stage && stage, line, time].filter(Boolean).join(", "),
      stage, text: time || laneWord(word), mark: laneMark(word, lane.state), line };
  };
  const fold = finished.length > 1;
  return [...needs.concat(working).map((chat) => row(chat)), ...(fold ? [null] : []), ...finished.map((chat) => row(chat, fold))];
});
watch(() => groups.value.finished, (finished) => {
  const focused = document.activeElement?.getAttribute("data-details-lane");
  if (finished.length > 1 && focused && finished.some(({ lane }) => lane?.id === focused)) foldedOpen.value = true;
});
const folderName = computed(() => props.folder.split("/").filter(Boolean).at(-1) ?? props.folder);
const percent = (used: number, total: number) => total ? Math.min(100, Math.max(0, used / total * 100)) : 0;
const used = computed(() => props.context ? percent(props.context.used, props.context.window ?? props.context.limit) : 0);
const marker = computed(() => {
  const { window, compactAt } = props.context ?? {};
  return window && compactAt !== undefined ? percent(compactAt, window) : undefined;
});
</script>

<template>
  <aside ref="card" class="chat-details" aria-label="Chat details">
    <section v-if="rows.length" class="details-section details-lanes" aria-label="Lanes">
      <div class="details-lanes-head">
        <h3>Lanes</h3><span v-if="heading" :class="{ 'needs-you': groups.needs.length }">{{ heading }}</span>
      </div>
      <template v-for="row in rows" :key="row?.lane.id ?? 'finished'">
        <button v-if="row" v-show="!row.folded || foldedOpen" class="details-lane" type="button"
          :aria-label="row.label" :data-details-lane="row.lane.id" @click="emit('openLane', row.lane)">
          <AgentMark v-if="!row.mark.icon" status="working" />
          <component v-else :is="row.mark.icon" :size="14" :stroke-width="1.75" :style="{ color: row.mark.color }" aria-hidden="true" />
          <span class="details-lane-name">{{ row.lane.title }}</span>
          <span class="details-lane-stage" :title="row.stage" :style="{ color: row.mark.color }">{{ row.text }}</span>
          <span v-if="row.line" class="details-lane-line">{{ row.line }}</span>
        </button>
        <button v-else class="details-fold" type="button" :aria-expanded="foldedOpen" @click="foldedOpen = !foldedOpen">
          <ChevronRight :size="14" :style="{ rotate: foldedOpen ? '90deg' : undefined }" aria-hidden="true" />
          <span>{{ foldLabel }}</span>
        </button>
      </template>
    </section>
    <div class="details-section">
      <p class="path" :title="folder" :aria-label="folder"><Folder :size="15" aria-hidden="true" /><span>{{ folderName }}</span></p>
      <p v-if="branch || worktree" class="branch"><GitBranch :size="15" aria-hidden="true" />
        <span v-if="branch" data-chat-branch>{{ branch }}</span><span v-if="worktree" class="worktree">{{ worktree }}</span>
      </p>
    </div>
    <div v-if="context" class="details-section">
      <div class="context-reading" role="meter" aria-label="Context" :aria-valuenow="Math.round(used)"
        :aria-valuetext="[contextMeter(context), compactsAt(context)].filter(Boolean).join(', ')">
        <span>Context</span>
        <span class="track" aria-hidden="true"><i :style="{ width: used + '%' }" />
          <b v-if="marker !== undefined" :style="{ insetInlineStart: marker + '%' }" />
        </span>
        <span>{{ Math.round(used) }}%</span>
      </div>
      <p>{{ contextMeter(context).slice('Context '.length) }}<template v-if="compactsAt(context)"> · {{ compactsAt(context) }}</template></p>
    </div>
  </aside>
</template>

<style scoped>
.chat-details {
  width: min(var(--chat-details-width), calc(100% - 2 * var(--chats-space-12)));
  max-height: calc(100% - 2 * var(--chats-space-8)); overflow: auto;
  border: 1px solid var(--line); border-radius: var(--chats-radius-bubble);
  background: var(--panel); color: var(--muted);
  box-shadow: 0 8px 24px var(--shadow); font: var(--chats-text-small)/1.45 var(--sans);
}
.details-section { padding: var(--chats-space-12); }
.details-lanes-head, .details-fold { display: flex; align-items: center; gap: 6px; }
.details-lanes-head { justify-content: space-between; margin-block-end: 4px; }
.details-lanes-head h3 { font: inherit; margin: 0; }
.needs-you { color: var(--amber); }
.details-lane, .details-fold {
  width: 100%; min-height: 32px; padding: 4px 0; border-radius: var(--chats-radius-control);
  text-align: start; cursor: pointer;
}
.details-lane { display: grid; grid-template-columns: 14px minmax(0, 1fr) fit-content(36%); align-items: center; column-gap: 8px; }
.details-lane-name { color: var(--text); font-weight: 500; }
.details-lane-stage, .details-lane-line { font-variant-numeric: tabular-nums; }
.details-lane-stage { text-align: end; }
.details-lane-line { grid-column: 2 / 3; }
.details-lane span, .details-fold span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:is(.details-lane, .details-fold):is(:hover, :focus-visible) { background: var(--hover); }
:is(.details-lane, .details-fold):focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 700px) {
  .chat-details:has(.details-lanes) { width: min(320px, calc(100% - 2 * var(--chats-space-12))); }
  .details-lane, .details-fold { min-height: 40px; }
}
.details-section + .details-section { border-block-start: 1px solid var(--line); }
.details-section p + p { margin-block-start: var(--chats-space-4); }
.path, .branch, .context-reading { display: flex; align-items: center; gap: var(--chats-space-8); }
:is(.path, .branch) svg { flex: none; }
.path span, .branch span { overflow-wrap: anywhere; min-width: 0; }
.worktree { flex: none; margin-inline-start: auto; white-space: nowrap; }
.context-reading { margin-block-end: var(--chats-space-4); font-variant-numeric: tabular-nums; }
.track { position: relative; flex: 1; height: 4px; border-radius: var(--chats-radius-pill); background: var(--hover); }
.track i { display: block; height: 100%; border-radius: inherit; background: var(--muted); }
.track b { position: absolute; inset-block: -3px; width: 1px; background: var(--text); }
</style>
