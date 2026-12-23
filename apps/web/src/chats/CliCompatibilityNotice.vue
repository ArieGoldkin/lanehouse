<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { TriangleAlert } from "lucide-vue-next";
import type { CliCompatibilityNotice } from "@lanehouse/contracts";
import { readPreference, writePreference } from "./preferences.ts";

const props = defineProps<{ notices?: readonly CliCompatibilityNotice[] }>();
const preference = "cli-compatibility-dismissed:";
const dismissedHere = ref(new Set<string>());
const storageRevision = ref(0);
const refreshDismissals = () => { storageRevision.value++; };
onMounted(() => window.addEventListener("storage", refreshDismissals));
onUnmounted(() => window.removeEventListener("storage", refreshDismissals));

const current = computed(() => {
  void storageRevision.value;
  return props.notices?.find(({ id }) => !dismissedHere.value.has(id) && readPreference(preference + id) !== "true");
});

function dismiss(id: string) {
  dismissedHere.value.add(id);
  writePreference(preference + id, "true");
}
</script>

<template>
  <div v-if="current" class="launch-notice cli-compatibility-notice">
    <TriangleAlert :size="16" :stroke-width="1.75" aria-hidden="true" />
    <p role="status">{{ current.message }}</p>
    <button type="button" class="text-button shell-ghost" @click="dismiss(current.id)">Dismiss</button>
  </div>
</template>

<style scoped>
p { overflow-wrap: anywhere; unicode-bidi: isolate; }
</style>
