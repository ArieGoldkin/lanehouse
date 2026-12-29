<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { ArrowUp, TriangleAlert } from "lucide-vue-next";
import type { CliCompatibilityNotice } from "@lanehouse/contracts";
import { readPreference, writePreference } from "./preferences.ts";

const props = defineProps<{ notices?: readonly CliCompatibilityNotice[]; release?: { version: string; url: string } | null }>();
const preference = "cli-compatibility-dismissed:";
const dismissedHere = ref(new Set<string>());
const storageRevision = ref(0);
const refreshDismissals = () => { storageRevision.value++; };
onMounted(() => window.addEventListener("storage", refreshDismissals));
onUnmounted(() => window.removeEventListener("storage", refreshDismissals));

const visible = computed(() => {
  void storageRevision.value;
  const shown = (id: string) => !dismissedHere.value.has(id) && readPreference(preference + id) !== "true";
  const current = props.notices?.find(({ id }) => shown(id));
  const release = props.release;
  const id = `release:${release?.version}`;
  return [...current ? [{ ...current, url: undefined }] : [],
    ...release && shown(id) ? [{ id, message: `Lanehouse ${release.version} is ready.`, url: release.url }] : []];
});

function dismiss(id: string) {
  dismissedHere.value.add(id);
  writePreference(preference + id, "true");
}
</script>

<template>
  <div v-for="current in visible" :key="current.id" class="launch-notice cli-compatibility-notice">
    <ArrowUp v-if="current.url" class="release-icon" :size="16" :stroke-width="1.75" aria-hidden="true" />
    <TriangleAlert v-else :size="16" :stroke-width="1.75" aria-hidden="true" />
    <p role="status">{{ current.message }} <template v-if="current.url"><a :href="current.url" target="_blank" rel="noreferrer">What’s new</a>
      · <code>lanehouse update</code></template></p>
    <button type="button" class="text-button shell-ghost" @click="dismiss(current.id)">Dismiss</button>
  </div>
</template>

<style scoped>
p { overflow-wrap: anywhere; unicode-bidi: isolate; }
.release-icon { color: var(--muted); }
a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
</style>
