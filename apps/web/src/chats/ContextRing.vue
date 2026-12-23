<script setup lang="ts">
import { computed, ref } from "vue";
import type { ChatView } from "@lanehouse/contracts";
import { contextMeter } from "./context-meter.ts";

// How full the model's context is. A click shows the details, above the composer.
const props = defineProps<{ context?: ChatView["context"]; details: readonly string[] }>();
const reading = computed(() => props.context ? contextMeter(props.context) : "Chat details");
const used = computed(() => {
  if (!props.context) return 0;
  const { used, limit, window = limit } = props.context;
  return window ? Math.min(100, Math.round(used / window * 1_000) / 10) : 0;
});
const root = ref<HTMLDetailsElement>();
function close() { if (root.value) root.value.open = false; }
function leave(event: FocusEvent) { if (!root.value?.contains(event.relatedTarget as Node | null)) close(); }
</script>

<template>
  <details ref="root" class="conversation-usage" @focusout="leave" @keydown.esc.stop="close">
    <summary :title="reading">
      <svg viewBox="0 0 18 18" fill="none" stroke-width="2.4" aria-hidden="true">
        <circle class="context-track" cx="9" cy="9" r="7" />
        <circle v-if="used" class="context-used" cx="9" cy="9" r="7" pathLength="100" :stroke-dasharray="`${used} 100`" stroke-linecap="round" />
      </svg>
      <span class="sr-only">{{ reading }}</span>
    </summary>
    <div class="context-details" tabindex="-1">
      <p v-if="context">{{ reading }}</p>
      <ul><li v-for="detail in details" :key="detail">{{ detail }}</li></ul>
    </div>
  </details>
</template>

<style scoped>
.conversation-usage { color: var(--muted); font-size: var(--chats-text-small); font-variant-numeric: tabular-nums; }
.conversation-usage summary {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  min-height: 32px;
  border-radius: var(--chats-radius-surface);
  list-style: none;
  cursor: pointer;
}
.conversation-usage summary::-webkit-details-marker { display: none; }
.conversation-usage summary:hover { background: var(--hover); color: var(--text); }
.conversation-usage summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.conversation-usage svg { flex: none; width: 18px; height: 18px; transform: rotate(-90deg); }
.context-track { stroke: var(--line-strong); }
.context-used { stroke: currentColor; }
/* Placed by the composer, not the ring, so it fits on a phone. */
.context-details {
  position: absolute;
  z-index: 5;
  box-sizing: border-box;
  inset-inline-end: 0;
  bottom: calc(100% + var(--chats-space-8));
  display: grid;
  gap: var(--chats-space-4);
  width: max-content;
  max-width: min(320px, 100%);
  margin: 0;
  padding: var(--chats-space-8) var(--chats-space-12);
  border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  box-shadow: 0 12px 32px var(--shadow);
  overflow-wrap: anywhere;
}
.context-details:focus { outline: none; }
.context-details p { margin: 0; color: var(--text); }
.context-details ul { display: grid; gap: var(--chats-space-4); margin: 0; padding: 0; list-style: none; }
@media (max-width: 700px) {
  .conversation-usage summary { min-width: 40px; min-height: 40px; }
}
</style>
