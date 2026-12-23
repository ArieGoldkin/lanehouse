<script setup lang="ts">
// The mark of the agent a chat runs on. An agent with no mark shows its name.
defineProps<{ agent: string }>();
</script>

<template>
  <i v-if="agent === 'Claude' || agent === 'Codex'" class="agent-icon" :class="agent.toLowerCase()" :data-agent-icon="agent" aria-hidden="true" />
  <span v-else class="agent-icon-name" aria-hidden="true">{{ agent }}</span>
</template>

<style scoped>
.agent-icon { flex: none; display: inline-block; width: 13px; height: 13px; background: currentColor; mask: var(--mark) center / contain no-repeat; }
.claude { --mark: url("./claude.svg"); background: #d97757; }
.codex { --mark: url("./codex.svg"); }
.agent-icon-name { flex: none; }
</style>
