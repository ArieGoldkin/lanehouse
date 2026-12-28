<script setup lang="ts">
import { computed } from "vue";
import Lamp from "./Lamp.vue";
import type { Lane } from "@lanehouse/contracts";

const props = defineProps<{
  cut: boolean; reports?: readonly string[]; lanes?: readonly Lane[];
  question: boolean; fresh: boolean; disabled: boolean; dismissDisabled: boolean;
  pending: false | "continue" | "dismiss"; error: string;
}>();
const emit = defineEmits<{ action: [action: "continue" | "dismiss"] }>();

const detail = computed(() => {
  if (props.fresh) return "Your next message goes on from here.";
  if (props.question) return "Answer the question to go on.";
  if (!props.reports) return "Helpers and commands it had running have ended.";
  const [first, second] = [...new Set(props.reports)]
    .map((id) => props.lanes?.find((lane) => lane.id === id)?.title).filter(Boolean);
  if (!first) return "A lane's report";
  const more = new Set(props.reports).size - (second ? 2 : 1);
  const names = second ? `${first}${more ? ", " : " and "}${second}` : first;
  return `${second ? "Reports" : "A report"} of ${names}${more ? ` and ${more} more` : ""}`;
});
</script>

<template>
  <div class="restart-notice">
    <div class="restart-copy">
      <Lamp status="needs" />
      <div>
        <div role="status">
          <strong>{{ cut ? "Cut off by a restart" : "Waiting since a restart" }}</strong>
          <p>{{ detail }}</p>
        </div>
        <p v-if="error" class="restart-error" role="alert">{{ error }}</p>
      </div>
    </div>
    <div v-if="cut || (!question && !fresh)" class="restart-actions">
      <button v-if="!question && !fresh" type="button" class="solid" :disabled="disabled || !!pending" @click="emit('action', 'continue')">
        {{ pending === "continue" ? "Continuing…" : "Continue" }}
      </button>
      <button v-if="cut" type="button" class="chats-ghost" :disabled="dismissDisabled || !!pending" @click="emit('action', 'dismiss')">Dismiss</button>
    </div>
  </div>
</template>

<style scoped>
.restart-notice {
  display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--chats-space-8) var(--chats-space-12);
  box-sizing: border-box; padding: var(--chats-space-8) var(--chats-space-12);
  border: 1px solid var(--line); border-radius: var(--chats-radius-surface); background: var(--panel);
}
.restart-copy { display: flex; flex: 1 1 230px; min-width: 0; gap: var(--chats-space-8); overflow-wrap: anywhere; }
.restart-copy i { flex: none; margin-block-start: 6px; }
.restart-copy strong { font-weight: 600; }
.restart-copy p { margin: 0; color: var(--muted); font-size: var(--chats-text-small); }
.restart-copy .restart-error { margin-block-start: var(--chats-space-4); color: var(--red); }
.restart-actions { display: flex; gap: var(--chats-space-4); margin-inline-start: auto; }
.restart-actions .solid { min-height: 28px; font-size: var(--chats-text-small); }
.restart-actions .solid:disabled { opacity: 0.55; cursor: default; }
@media (any-pointer: coarse) {
  .restart-actions :is(.solid, .chats-ghost) { min-height: 40px; }
}
</style>
