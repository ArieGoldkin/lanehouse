<script setup lang="ts">
import { ComboboxGroup, ComboboxLabel } from "reka-ui";

defineProps<{ heading: string }>();
</script>

<template>
  <ComboboxGroup data-slot="combobox-group">
    <ComboboxLabel class="command-heading">{{ heading }}</ComboboxLabel>
    <slot />
  </ComboboxGroup>
</template>

<style scoped>
.command-heading { padding: 6px 10px; color: var(--muted); font-size: 11px; }
</style>
