<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { RefreshCw } from "lucide-vue-next";
import type { ChatRetry } from "@lanehouse/contracts";

const props = defineProps<{ retry?: ChatRetry; codex?: boolean; limitResetAt?: number }>();
const now = ref(Date.now());
const announcement = ref<{ id: string; text: string }>();
const agent = computed(() => props.codex ? "Codex" : "Claude");
const reason = computed(() => {
  switch (props.retry?.reason) {
    case "overloaded": return agent.value + " is overloaded.";
    case "rate_limited": return agent.value + " is being rate limited.";
    case "connection": return agent.value + " lost its connection.";
    case "no_response": return agent.value + " received no response.";
    case "server_error": return agent.value + " encountered a server error.";
    default: return agent.value + " encountered a temporary error.";
  }
});
const count = computed(() => props.retry?.attempt ? `try ${props.retry.attempt} of ${props.retry.maxAttempts}` : "");
const seconds = computed(() => {
  const at = props.retry?.retryAtMs;
  if (at === undefined || (props.limitResetAt ?? 0) > now.value) return 0;
  return Math.max(0, Math.ceil((at - now.value) / 1000));
});

watch(() => [props.retry?.retryAtMs, props.limitResetAt], ([at], _, onCleanup) => {
  now.value = Date.now();
  if (at === undefined || at <= now.value) return;
  const timer = setInterval(() => {
    now.value = Date.now();
    if (now.value >= at) clearInterval(timer);
  }, 250);
  onCleanup(() => clearInterval(timer));
}, { immediate: true });
function announce(key: string | undefined) {
  announcement.value = key ? { id: key, text: [reason.value, "Trying again.", count.value].filter(Boolean).join(" ") } : undefined;
}
let firstAnnouncement = 0;
onMounted(() => { firstAnnouncement = requestAnimationFrame(() => announce(props.retry?.key)); });
onUnmounted(() => cancelAnimationFrame(firstAnnouncement));
watch(() => props.retry?.key, announce, { flush: "post" });
</script>

<template>
  <li>
    <span class="sr-only" aria-live="polite" aria-atomic="true" data-retry-announcement>
      <span v-if="announcement" :key="announcement.id">{{ announcement.text }}</span>
    </span>
    <p v-if="retry" class="chat-retry-line">
      <RefreshCw :size="14" aria-hidden="true" />
      <span>{{ reason }} {{ seconds ? `Trying again in ${seconds}s` : "Trying again…" }}</span>
      <span v-if="count" class="chat-retry-count">{{ count }}</span>
    </p>
  </li>
</template>

<style scoped>
.chat-retry-line {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px;
  margin: 0;
  color: var(--amber); font-size: var(--chats-text-small);
}
.chat-retry-line > svg { flex: none; }
.chat-retry-count { font-variant-numeric: tabular-nums; }
</style>
