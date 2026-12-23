<script setup lang="ts">
import type { ChatEntry } from "@lanehouse/contracts";

defineProps<{ entry: ChatEntry; timeLabel?: string }>();
</script>

<template>
  <article class="conversation-message user-message" aria-label="You">
    <p class="conversation-prompt">{{ entry.text }}</p>
    <slot />
    <footer v-if="entry.streaming || entry.at" class="user-meta">
      <!-- The timestamp keeps its space while hidden, so Pending comes last and ends at the bubble's edge. -->
      <time v-if="entry.at" :datetime="entry.at">{{ timeLabel }}</time>
      <span v-if="entry.streaming" class="message-pending">Pending</span>
    </footer>
  </article>
</template>

<style scoped>
.user-message { display: flex; flex-direction: column; align-items: flex-end; }
.conversation-prompt {
  max-width: 100%;
  padding: var(--chats-space-8) var(--chats-space-16);
  border-radius: var(--chats-radius-bubble);
  background: var(--message);
  font-size: var(--chats-text-base);
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.user-meta {
  display: flex;
  gap: var(--chats-space-8);
  margin: var(--chats-space-4) var(--chats-space-4) 0;
  color: var(--muted);
  font-size: var(--chats-text-meta);
  font-variant-numeric: tabular-nums;
}
.user-meta time { opacity: 0; transition: opacity var(--d-s) var(--ease); }
.user-message:is(:hover, :focus-within) time { opacity: 1; }
@media (hover: none) { .user-meta time { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .user-meta time { transition: none; } }
</style>
