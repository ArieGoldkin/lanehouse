<script setup lang="ts">
// The Lanehouse mark, small version: a house split into one pane per lead.
// Decorative only: the visible "Lanehouse" text next to it carries the name.
withDefaults(defineProps<{ size?: number }>(), { size: 16 });
</script>

<template>
  <svg class="brand-mark" viewBox="56 52 400 404" :width="size" :height="size" aria-hidden="true" focusable="false">
    <path d="M84 212 L256 84 L428 212 V400 a32 32 0 0 1 -32 32 H116 a32 32 0 0 1 -32 -32 Z"
      fill="none" stroke="currentColor" stroke-width="40" stroke-linejoin="round" />
    <line x1="256" y1="236" x2="256" y2="410" stroke="currentColor" stroke-width="32" stroke-linecap="round" />
    <rect class="lead lead-1" x="124" y="322" width="96" height="52" rx="20" />
    <rect class="lead lead-2" x="292" y="322" width="96" height="52" rx="20" />
  </svg>
</template>

<style scoped>
.brand-mark { flex: none; display: block; }
/* Fixed brand colours, not the palette accent: the mark looks the same in every palette. */
.lead-1 { fill: light-dark(#2a4fd1, #3f66e8); }
.lead-2 { fill: light-dark(#09837c, #4bc7be); }
</style>
