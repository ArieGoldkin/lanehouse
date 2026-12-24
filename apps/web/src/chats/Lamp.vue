<script setup lang="ts">
import type { ChatGroup } from "./model.ts";

defineProps<{ status: "ready" | "connecting" | "offline" | ChatGroup; dot?: boolean }>();
</script>

<template>
  <i :key="status" class="shell-lamp" :class="{ 'status-dot': dot }" :data-lamp-status="status" aria-hidden="true"></i>
</template>

<style scoped>
[data-lamp-status="needs"] {
  width: 7px; height: 7px; border-color: var(--amber); border-radius: var(--chats-radius-swatch);
  background: var(--amber); transform: rotate(45deg);
}
[data-lamp-status="working"] {
  width: 9px; height: 9px; border: 1.5px solid var(--blue); border-block-start-color: transparent;
  animation: lamp-spin 1.1s linear infinite;
}
.status-dot[data-lamp-status="working"] {
  width: 6px; height: 6px; border-color: var(--blue); background: var(--blue); animation: none;
}
.status-dot[data-lamp-status="needs"] { width: 6px; height: 6px; }
@keyframes lamp-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  [data-lamp-status="working"] { animation: none; }
}
</style>
