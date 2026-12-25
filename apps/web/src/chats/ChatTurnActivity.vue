<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { turnElapsedSeconds, useWorkingClock, type TurnActivityPhase } from "./working-activity.ts";

const props = defineProps<{ phase?: TurnActivityPhase; startedAt?: string; tool?: string; localSending: boolean }>();
const WORKING_VERBS = ["Pondering…", "Brewing…", "Untangling…", "Mulling…"];
const VERB_SECONDS = 4;
const reducedMotion = ref(false);
let motion: MediaQueryList | undefined;
function readMotion() { reducedMotion.value = motion?.matches ?? false; }
onMounted(() => {
  motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  readMotion();
  motion.addEventListener("change", readMotion);
});
onUnmounted(() => motion?.removeEventListener("change", readMotion));

const now = useWorkingClock(() => !!props.phase && !!props.startedAt);
const elapsed = computed(() => props.startedAt ? turnElapsedSeconds(props.startedAt, now.value) : undefined);
const clock = computed(() => {
  const seconds = elapsed.value;
  if (seconds === undefined) return;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
});
const status = computed(() => {
  switch (props.phase) {
    case "sending": return "Sending…";
    case "tool": return "Running a tool";
    case "writing": return "Writing reply…";
    case "waiting": return "Waiting…";
    case "input": return "Waiting for you";
    case "working": return "Working";
  }
});
const workingVerb = computed(() => {
  const index = reducedMotion.value ? 0 : Math.floor((elapsed.value ?? 0) / VERB_SECONDS) % WORKING_VERBS.length;
  return WORKING_VERBS[index];
});
const toolLabel = computed(() => props.phase === "tool" && props.tool ? `Running ${props.tool}…` : undefined);
const separateLabel = computed(() => props.phase === "working" || !!toolLabel.value);
</script>

<template>
  <div class="turn-status">
    <div class="turn-activity" :data-turn-activity="phase ? '' : undefined">
      <span v-if="phase" class="turn-glyph" :class="{ 'turn-glyph-spinning': phase !== 'waiting' && phase !== 'input' }" aria-hidden="true">✳</span>
      <span class="turn-label" :class="{ 'sr-only': separateLabel }" role="status"
        :title="separateLabel ? undefined : status" :data-feedback="localSending ? 'sending' : undefined">{{ status }}</span>
      <span v-if="phase === 'working'" class="turn-label" :title="workingVerb" aria-hidden="true">{{ workingVerb }}</span>
      <span v-else-if="toolLabel" class="turn-label" :title="toolLabel">{{ toolLabel }}</span>
      <template v-if="phase && clock">
        <span aria-hidden="true">·</span>
        <time :datetime="`PT${elapsed}S`" :aria-label="`${elapsed} seconds elapsed`">{{ clock }}</time>
      </template>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.turn-status { min-width: 0; }
.turn-activity {
  display: flex;
  align-items: center;
  gap: var(--chats-space-4);
  min-width: 0;
  color: var(--muted);
  font-size: var(--chats-text-meta);
  white-space: nowrap;
}
.turn-glyph { flex: none; color: var(--accent); line-height: 1; }
.turn-glyph-spinning { animation: turn-spin 1s steps(12) infinite; }
.turn-label { overflow: hidden; text-overflow: ellipsis; }
time { flex: none; font-variant-numeric: tabular-nums; }
@media (max-width: 700px) {
  .turn-activity :slotted(.turn-stop) { min-width: 40px; min-height: 40px; }
}
@keyframes turn-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .turn-glyph-spinning { animation: none; }
}
</style>
