<script setup lang="ts">
import { computed } from "vue";
import { Shrink } from "lucide-vue-next";
import type { ChatEntry } from "@lanehouse/contracts";

const props = defineProps<{ entry: ChatEntry }>();
const format = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const words = computed(() => props.entry.text.split(" · ", 2));
const counts = computed(() => {
  const { beforeTokens, afterTokens } = props.entry.compaction ?? {};
  const number = (value: number) => format.format(value).toLowerCase();
  if (beforeTokens !== undefined && afterTokens !== undefined) return `${number(beforeTokens)} → ${number(afterTokens)} tokens`;
  if (beforeTokens !== undefined) return `${number(beforeTokens)} tokens before`;
  if (afterTokens !== undefined) return `${number(afterTokens)} tokens after`;
});
</script>

<template>
  <p class="chat-compaction-line">
    <Shrink :size="14" aria-hidden="true" />
    <span>{{ words[0] }}</span>
    <span v-if="counts">{{ counts }}</span>
    <span v-if="words[1]">· {{ words[1] }}</span>
  </p>
</template>

<style scoped>
.chat-compaction-line {
  display: flex; flex-wrap: wrap; justify-content: center; align-items: center; gap: 4px 7px; margin: 0;
  color: var(--muted); font-size: var(--chats-text-small);
}
.chat-compaction-line > svg { flex: none; }
</style>
