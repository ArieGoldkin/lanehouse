<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { ChatUsageLimit } from "@lanehouse/contracts";

const props = defineProps<{ limit?: ChatUsageLimit; codex?: boolean }>();
const labels: Record<ChatUsageLimit["kind"], string> = {
  five_hour: "5-hour limit", seven_day: "7-day limit", seven_day_opus: "7-day Opus limit",
  seven_day_sonnet: "7-day Sonnet limit", seven_day_overage_included: "7-day limit with overage",
  overage: "overage limit", workspace_usage: "workspace usage limit", workspace_credits: "workspace credit limit",
  usage: "usage limit",
};
const now = ref(Date.now());
watch(() => props.limit?.resetsAtMs, (at, _, onCleanup) => {
  now.value = Date.now();
  if (at === undefined) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function check(resetAt: number) {
    now.value = Date.now();
    const remaining = resetAt - now.value;
    if (remaining <= 0) return;
    const midnight = new Date(now.value);
    midnight.setHours(24, 0, 0, 0);
    timer = setTimeout(() => check(resetAt), Math.min(remaining, midnight.getTime() - now.value));
  }
  check(at);
  onCleanup(() => clearTimeout(timer));
}, { immediate: true });

const title = computed(() => {
  if (!props.limit || (props.limit.resetsAtMs ?? Infinity) <= now.value) return;
  return `${props.codex ? "Codex" : "Claude"}’s ${labels[props.limit.kind]} is reached.`;
});
const reset = computed(() => {
  const at = props.limit?.resetsAtMs;
  if (at === undefined) return;
  const local = new Date(at);
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(local);
  const today = new Date(now.value);
  if (local.toDateString() === today.toDateString()) return `It opens again at ${time}.`;
  const day = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric",
    ...(local.getFullYear() !== today.getFullYear() && { year: "numeric" }) }).format(local);
  return `It opens again on ${day} at ${time}.`;
});
</script>

<template>
  <p v-if="title" class="chat-usage-limit" role="status">
    <strong>{{ title }}</strong>
    <span v-if="reset">{{ reset }}</span>
  </p>
</template>

<style scoped>
.chat-usage-limit {
  width: min(calc(100% - 2 * var(--thread-gutter)), var(--chat-column));
  margin: 0 auto 8px; padding: 10px 16px; box-sizing: border-box;
  border: 1px solid color-mix(in srgb, var(--amber) 56%, var(--bg));
  border-radius: var(--chats-radius-surface);
  background: color-mix(in srgb, var(--amber) 8%, var(--bg));
  color: var(--muted); font-size: var(--chats-text-small);
}
.chat-usage-limit strong { margin-inline-end: 8px; color: var(--text); font-weight: 600; }
</style>
