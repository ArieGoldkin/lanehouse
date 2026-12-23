<script setup lang="ts">
import { computed } from "vue";
import { approvalTextParts } from "./approvals.ts";

const props = defineProps<{ text: string; fileBody?: boolean; label?: string; inline?: boolean }>();
const parts = computed(() => approvalTextParts(props.text, props.fileBody === true));
</script>

<template>
  <component :is="inline ? 'span' : 'code'" class="approval-text" :aria-label="label" :tabindex="inline ? undefined : 0"
    ><template v-for="(part, index) in parts" :key="index"><mark v-if="part.marker" class="approval-character"
      :title="part.marker" :data-character="part.text">{{ part.marker }}</mark><template v-else>{{ part.text }}</template></template></component>
</template>

<style scoped>
.approval-text {
  min-width: 0;
  white-space: break-spaces;
  overflow-wrap: anywhere;
  unicode-bidi: isolate;
}
code.approval-text {
  display: block;
  max-block-size: 11em;
  overflow: auto;
  padding: var(--chats-space-8);
  border-radius: var(--chats-radius-control);
  background: var(--code);
  font: var(--chats-text-small) var(--mono);
}
.approval-character {
  padding-inline: 0.15em;
  border-radius: var(--chats-radius-code);
  background: var(--hover);
  color: var(--amber);
}
</style>
