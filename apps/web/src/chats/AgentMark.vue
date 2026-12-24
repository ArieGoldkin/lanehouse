<script setup lang="ts">
import Lamp from "./Lamp.vue";
import type { ChatGroup } from "./model.ts";

// The one status mark of a sidebar row: a turning ring while the agent works, a check once a lane is done.
defineProps<{ status: ChatGroup; done?: boolean }>();
</script>

<template>
  <span class="agent-mark" :data-agent-mark="done ? 'done' : status" aria-hidden="true">
    <svg v-if="done" viewBox="0 0 14 14" width="16" height="16" fill="none">
      <circle cx="7" cy="7" r="7" class="mark-disc" />
      <path d="M4.2 7.3 6.2 9.2 9.9 5.1" pathLength="1" class="mark-check" />
    </svg>
    <i v-else-if="status === 'working'" class="mark-ring"></i>
    <Lamp v-else :status="status" dot />
  </span>
</template>

<style scoped>
.agent-mark { display: grid; flex: none; place-items: center; width: 16px; height: 16px; }
.agent-mark :deep(.status-dot) { width: 7px; height: 7px; }
.mark-ring {
  width: 15px; height: 15px; border-radius: var(--chats-radius-pill);
  background: conic-gradient(color-mix(in srgb, var(--blue) 28%, transparent) 20%, var(--blue) 65%);
  mask: radial-gradient(farthest-side, transparent calc(100% - 2.75px), #000 calc(100% - 2.25px));
  animation: mark-turn 0.9s linear infinite;
}
.mark-disc { fill: color-mix(in srgb, var(--green) 26%, transparent); }
.mark-check {
  stroke: var(--green); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round;
  stroke-dasharray: 1; animation: mark-draw 260ms ease-out both;
}
@keyframes mark-turn { to { transform: rotate(1turn); } }
@keyframes mark-draw { from { stroke-dashoffset: 1; } }
@media (prefers-reduced-motion: reduce) {
  .mark-ring, .mark-check { animation: none; }
}
</style>
