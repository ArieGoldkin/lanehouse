<script setup lang="ts">
import { Check, Copy } from "lucide-vue-next";
import type { ChatEntry } from "@lanehouse/contracts";
import ConversationMarkdown from "./ConversationMarkdown.vue";

defineProps<{ entry: ChatEntry; html?: string; timeLabel?: string; copied: boolean }>();
defineEmits<{ copy: [] }>();
</script>

<template>
  <article class="conversation-message assistant-message" aria-label="Assistant">
    <ConversationMarkdown :html="html" :streaming="entry.streaming" />
    <slot />
    <footer v-if="entry.at || !entry.streaming" class="assistant-meta">
      <button v-if="!entry.streaming" class="chats-ghost copy-message" type="button"
        :aria-label="copied ? 'Copied' : 'Copy Markdown'" :title="copied ? 'Copied' : 'Copy Markdown'" @click="$emit('copy')">
        <component :is="copied ? Check : Copy" :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <time v-if="entry.at" :datetime="entry.at">{{ timeLabel }}</time>
    </footer>
  </article>
</template>

<style scoped>
.assistant-meta {
  display: flex;
  align-items: center;
  gap: var(--chats-space-8);
  margin-top: var(--chats-space-4);
  color: var(--muted);
  font-size: var(--chats-text-meta);
  font-variant-numeric: tabular-nums;
  opacity: 0;
  transition: opacity var(--d-s) var(--ease);
}
.assistant-message:is(:hover, :focus-within) .assistant-meta { opacity: 1; }
.assistant-message .copy-message { padding: 0; }
@media (hover: none) { .assistant-meta { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .assistant-meta { transition: none; } }
</style>
