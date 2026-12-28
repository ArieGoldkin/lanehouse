<script setup lang="ts">
import { computed } from "vue";
import type { ChatTasks } from "@lanehouse/contracts";

const { tasks, details } = defineProps<{ tasks?: ChatTasks; details?: boolean }>();
const emit = defineEmits<{ details: [origin: HTMLElement] }>();
const counts = computed(() => tasks && [
  tasks.helpers && `${tasks.helpers} helper${tasks.helpers === 1 ? "" : "s"}`,
  tasks.commands && `${tasks.commands} command${tasks.commands === 1 ? "" : "s"}`,
].filter(Boolean).join(" and ") + " running");
</script>

<template>
  <p class="helper-activity">
    <span v-if="counts" role="status">{{ counts }}</span><span v-if="tasks?.names.length" class="helper-names"> · {{ tasks.names.join(", ") }}</span>
    <button v-show="details" type="button" class="chats-ghost" @click="emit('details', $event.currentTarget as HTMLElement)">Details</button>
  </p>
</template>

<style scoped>
.helper-activity {
  display: flex;
  width: min(100%, var(--chat-column));
  min-width: 0;
  margin: 0 auto;
  padding-inline: var(--thread-gutter);
  box-sizing: border-box;
  white-space: nowrap;
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.helper-names { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.helper-activity button { margin-inline-start: 6px; }
</style>
