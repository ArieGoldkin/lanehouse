<script setup lang="ts">
defineProps<{ unread: boolean }>();
</script>

<template>
  <span v-if="unread" class="unread-dot" role="img" aria-label="Unread reply"></span>
</template>

<style scoped>
.unread-dot {
  flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent);
}
</style>
