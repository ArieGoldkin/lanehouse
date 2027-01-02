<script setup lang="ts">
import { computed, ref } from "vue";
import { DialogContent, DialogOverlay, DialogTitle } from "reka-ui";
import type { ChatModel, ChatProfile } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";
import Dialog from "./ui/Dialog.vue";
import LaneStartCard from "./LaneStartCard.vue";
import type { LaneCard } from "./lane-cards.ts";
import type { ChatProject } from "./model.ts";

// A lane the user starts, from anywhere. The form is the one the lead's drafts use. Escape and a click
// outside only close the dialog: what was typed is there the next time. Cancel lets it go.
const props = defineProps<{ project: ChatProject; card: LaneCard; runtime: ClientRuntime; profiles: readonly ChatProfile[]; live: boolean;
  // The lead's own list, where its chat is open.
  leadModels?: readonly ChatModel[];
}>();
const emit = defineEmits<{ dismiss: []; starting: [started: Promise<string | undefined>] }>();
const form = ref<InstanceType<typeof LaneStartCard>>();
const leadRoot = computed(() => props.project.worktrees.find(({ id }) => id === props.project.leadChat?.worktreeId)?.root);
// A Claude lane's models: a Claude lead's own, else the newest list any Claude chat has.
const codexLead = computed(() => props.project.leadChat?.agents.some(({ profile }) => profile === "codex-chat"));
const models = computed(() => (codexLead.value ? undefined : props.leadModels) ?? props.profiles.find(({ id }) => id === "conversation")?.models);
</script>

<template>
  <Dialog open @update:open="(open) => { if (!open) emit('dismiss'); }">
    <!-- As in the palette: a click on the backdrop closes it, a text selection that ends there does not. -->
    <DialogOverlay class="new-lane-backdrop" @click.self="emit('dismiss')" />
    <DialogContent class="new-lane" :aria-describedby="undefined" @open-auto-focus.prevent="form?.focus()" @close-auto-focus.prevent @pointer-down-outside.prevent>
      <DialogTitle as="h2">New lane in {{ project.label }}</DialogTitle>
      <LaneStartCard ref="form" in-dialog :card="card" :runtime="runtime" :project-root="project.root" :lead-root="leadRoot"
        :worktrees="project.worktrees" :profiles="profiles" :models="models" :disabled="!live"
        @starting="emit('starting', $event)" @cancel="emit('dismiss')" />
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.new-lane-backdrop { position: fixed; inset: 0; z-index: 30; background: rgb(0 0 0 / 45%); }
.new-lane {
  position: fixed; inset: 0; z-index: 31; display: grid; gap: var(--chats-space-16); align-content: start; width: min(560px, calc(100% - 32px));
  height: fit-content; max-height: calc(100% - 32px); margin: auto; padding: 20px; overflow: auto; outline: none;
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-bubble); background: var(--float); color: var(--text); box-shadow: var(--float-shadow);
}
h2 { font: 600 17px/1.3 var(--sans); letter-spacing: -0.01em; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .new-lane {
    inset: auto 0 0; width: 100%; margin: 0; padding: 20px 16px max(20px, env(safe-area-inset-bottom)); border-radius: var(--chats-radius-bubble) var(--chats-radius-bubble) 0 0;
  }
  .new-lane :deep(button) { min-height: 40px; }
}
</style>
