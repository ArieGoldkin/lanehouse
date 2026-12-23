<script setup lang="ts">
import { useId } from "vue";
import { House, PanelLeftOpen } from "lucide-vue-next";
import Lamp from "./Lamp.vue";
import { routeHref, sessionsRoute } from "../routes.ts";
import { describeChatCounts, type ListedProject } from "./model.ts";

defineProps<{ projects: ListedProject[]; needs: number; atHome: boolean; hues: Map<string, number>; active?: string; folded: boolean; flyout: boolean }>();
const emit = defineEmits<{ toggle: []; home: []; select: [id: string] }>();
const railId = useId();

function goHome(event: MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  emit("home");
}
</script>

<template>
  <nav class="chats-rail" aria-label="Project rail">
    <button class="icon-button rail-expand" type="button" :aria-label="folded ? 'Toggle project flyout' : 'Expand projects'"
      :title="folded ? 'Toggle project flyout' : 'Expand projects'" :aria-expanded="flyout" @click="emit('toggle')">
      <PanelLeftOpen :size="16" :stroke-width="1.75" aria-hidden="true" />
    </button>
    <a class="rail-project rail-home" :href="routeHref(sessionsRoute)" data-home-link aria-label="Home" title="Home"
      :aria-description="needs ? `${needs} need you` : 'Nothing needs you'" :aria-current="atHome ? 'page' : undefined" @click="goHome">
      <House :size="16" :stroke-width="1.75" aria-hidden="true" />
      <span v-if="needs" class="rail-needs" data-needs-count aria-hidden="true">{{ needs }}</span>
    </a>
    <button v-for="project in projects" :key="project.id" class="rail-project" type="button"
      :aria-label="project.label" :aria-describedby="`${railId}-counts-${project.id}`"
      :title="`${project.root} · ${describeChatCounts(project.counts)}`"
      :aria-current="active === project.id ? 'page' : undefined"
      :style="{ '--project-hue': `var(--project-${hues.get(project.id) ?? 1})` }"
      @click="emit('select', project.id)">
      <span class="rail-marks" aria-hidden="true">
        <Lamp :status="project.counts.needs ? 'needs' : project.counts.working ? 'working' : 'idle'" dot />
        <span class="rail-running">{{ project.counts.working }}</span>
      </span>
      <span :id="`${railId}-counts-${project.id}`" class="sr-only">{{ describeChatCounts(project.counts) }}</span>
    </button>
  </nav>
</template>

<style scoped>
.chats-rail {
  grid-column: 1; grid-row: 1; min-height: 0; overflow: auto;
  padding: var(--chats-space-8) var(--chats-space-4); border-inline-end: 1px solid var(--line);
  background: var(--sidebar);
}
.rail-project, .rail-expand {
  position: relative; display: grid; place-items: center; width: 100%; min-height: 36px;
  border: 1px solid transparent; border-radius: var(--chats-radius-surface); color: var(--muted); cursor: pointer;
}
.rail-project:hover, .rail-expand:hover { background: var(--hover); }
.rail-project[aria-current] { background: var(--active); border-color: var(--line); }
.rail-project::before {
  content: ""; position: absolute; inset-inline-start: var(--chats-space-4); height: var(--chats-space-12);
  width: 2px; border-radius: var(--chats-radius-swatch); background: var(--project-hue);
}
.rail-home::before { content: none; }
.rail-needs { color: var(--amber); font-size: var(--chats-text-meta); font-weight: 500; line-height: 1.3; font-variant-numeric: tabular-nums; }
.rail-marks { display: flex; flex-direction: column; align-items: center; gap: 3px; }
.rail-running { font-size: var(--chats-text-meta); line-height: var(--chats-text-base); font-variant-numeric: tabular-nums; }
</style>
