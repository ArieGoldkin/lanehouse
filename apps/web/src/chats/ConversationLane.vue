<script setup lang="ts">
// A lane's card in a chat: where the lane started, and each report it sent. Only an open lane's opens it.
defineProps<{ kind: "Lane" | "Report from lane"; id: string; title: string; stage: string; line?: string; open: boolean; description?: string }>();
const emit = defineEmits<{ open: [] }>();
</script>

<template>
  <component :is="open ? 'button' : 'div'" class="conversation-lane" :type="open ? 'button' : undefined"
    :aria-label="open ? `${kind === 'Lane' ? 'Open lane' : kind} ${title} ${id}` : undefined" :aria-description="description"
    @click="open && emit('open')">
    <span class="conversation-lane-head">
      <span class="conversation-lane-kind">{{ kind }}</span>
      <span class="conversation-lane-title" :title="title">{{ title }}</span>
      <code>{{ id }}</code>
      <span class="lane-stage" :title="stage">{{ stage }}</span>
    </span>
    <span v-if="line" class="lane-line">{{ line }}</span>
  </component>
</template>

<style scoped>
/* It wraps at phone width; the stage word ellipsizes last. */
.conversation-lane {
  display: grid; gap: 3px; width: 100%; min-width: 0; padding: 6px 10px; text-align: start; color: var(--text);
  border: 1px solid var(--line); border-radius: var(--chats-radius-surface); font: var(--chats-text-label)/1.3 var(--sans);
}
button.conversation-lane { cursor: pointer; }
button.conversation-lane:hover, button.conversation-lane:focus-visible { background: var(--hover); }
.conversation-lane-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px var(--chats-space-8); min-width: 0; }
.conversation-lane-kind { color: var(--muted); font-size: var(--chats-text-small); }
.conversation-lane-head code, .lane-stage, .lane-line { color: var(--muted); font-family: var(--mono); font-size: var(--chats-text-small); }
.conversation-lane-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.lane-stage { max-width: 100%; margin-inline-start: auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lane-line { min-width: 0; overflow-wrap: anywhere; }
</style>
