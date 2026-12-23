<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { createWordFade } from "./fade-words.ts";

const props = defineProps<{ html?: string; streaming?: boolean }>();
const root = ref<HTMLElement>();
const fade = createWordFade();
// What a reply shows when it first appears is not new: a chat that opens and older messages do not fade.
onMounted(() => { if (props.streaming) fade.update(root.value!); });
// The last update of a reply also ends its streaming. Expanding a finished reply does not fade.
watch([() => props.html, () => props.streaming], ([html, streaming], [before, wasStreaming]) => {
  if (html !== before && (streaming || wasStreaming)) fade.update(root.value!);
}, { flush: "post" });
onBeforeUnmount(fade.stop);
</script>

<template>
  <div ref="root" class="conversation-markdown" v-html="html"></div>
</template>

<style scoped>
.conversation-markdown { color: var(--text-soft); line-height: 1.65; overflow-wrap: anywhere; }
.conversation-markdown :deep(> * + *) { margin-block-start: var(--chats-space-8); }
.conversation-markdown :deep(ul) { list-style: disc; padding-inline-start: var(--chats-space-24); }
.conversation-markdown :deep(ol) { list-style: decimal; padding-inline-start: var(--chats-space-24); }
.conversation-markdown :deep(:is(h1, h2, h3, h4)) { font-weight: 600; font-size: var(--chats-space-16); }
.conversation-markdown :deep(a) { color: var(--link); text-decoration: underline; }
.conversation-markdown :deep(pre) {
  padding: var(--chats-space-12);
  border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface);
  overflow-x: auto;
  background: var(--code);
  color: var(--text);
  font: var(--chats-text-small)/1.45 var(--mono);
  white-space: pre;
}
.conversation-markdown :deep(:not(pre) > code) {
  padding: 1px var(--chats-space-4);
  border-radius: var(--chats-radius-code);
  background: var(--code);
  font: 0.88em var(--mono);
}
/* A wide table scrolls on its own, never the page. */
.conversation-markdown :deep(table) { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; line-height: 1.5; }
.conversation-markdown :deep(:is(th, td)) {
  padding: var(--chats-space-8) var(--chats-space-12);
  border-block-end: 1px solid var(--line);
  text-align: start;
  vertical-align: top;
  overflow-wrap: normal;
}
.conversation-markdown :deep(th) { color: var(--text); font-weight: 600; }
.conversation-markdown :deep(:is(th, td):first-child) { padding-inline-start: 0; }
.conversation-markdown :deep(blockquote) {
  border-inline-start: 3px solid var(--line-strong);
  padding-inline-start: var(--chats-space-12);
}
/* New words of a streaming reply; 420 ms is also FADE_MS in fade-words.ts. */
.conversation-markdown :deep(.fade-words) { animation: chats-fade 420ms var(--ease-out) both; }
</style>
