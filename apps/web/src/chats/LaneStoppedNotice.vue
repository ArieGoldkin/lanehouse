<script setup lang="ts">
import { chatRoute, routeHref } from "../routes.ts";
import type { Chat } from "./model.ts";

defineProps<{ stopped: NonNullable<Chat["stoppedLanes"]> }>();
const emit = defineEmits<{ open: [id: string] }>();

function follow(event: MouseEvent, id: string) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  emit("open", id);
}
</script>

<template>
  <div class="stopped-lanes">
    <p v-for="lane in stopped.lanes.slice(0, 3)" :key="lane.sessionId">You stopped
      <a :href="routeHref(chatRoute(lane.sessionId))" @click="follow($event, lane.sessionId)">{{ lane.title }}</a>. This chat has not been told.</p>
    <a v-if="stopped.lanes.length > 3" :href="routeHref(stopped.more)">and {{ stopped.lanes.length - 3 }} more</a>
  </div>
</template>

<style scoped>
.stopped-lanes { color: var(--muted); font: var(--chats-text-label)/1.5 var(--sans); overflow-wrap: anywhere; }
a { display: inline-flex; align-items: center; max-width: 100%; color: var(--text); text-decoration: underline; }
@media (max-width: 700px) { a { min-height: 40px; min-width: 40px; } }
</style>
