<script setup lang="ts">
defineProps<{ unread: boolean }>();
</script>

<template>
  <span v-if="unread" class="unread-dot" role="img" aria-label="Unread reply"></span>
</template>

<style scoped>
.unread-dot {
  flex: none; width: 8px; height: 8px; border-radius: var(--chats-radius-pill); background: var(--accent);
}
</style>
