<script setup lang="ts">
import { computed } from "vue";
import { Folder, GitBranch } from "lucide-vue-next";
import type { ChatView } from "@lanehouse/contracts";
import { compactsAt, contextMeter } from "./context-meter.ts";

const props = defineProps<{ folder: string; branch?: string; worktree?: string; context?: ChatView["context"] }>();
const folderName = computed(() => props.folder.split("/").filter(Boolean).at(-1) ?? props.folder);
const percent = (used: number, total: number) => total ? Math.min(100, Math.max(0, used / total * 100)) : 0;
const used = computed(() => props.context ? percent(props.context.used, props.context.window ?? props.context.limit) : 0);
const marker = computed(() => {
  const { window, compactAt } = props.context ?? {};
  return window && compactAt !== undefined ? percent(compactAt, window) : undefined;
});
</script>

<template>
  <aside class="chat-details" aria-label="Chat details">
    <div class="details-section">
      <p class="path" :title="folder" :aria-label="folder"><Folder :size="15" aria-hidden="true" /><span>{{ folderName }}</span></p>
      <p v-if="branch || worktree" class="branch"><GitBranch :size="15" aria-hidden="true" />
        <span v-if="branch" data-chat-branch>{{ branch }}</span><span v-if="worktree" class="worktree">{{ worktree }}</span>
      </p>
    </div>
    <div v-if="context" class="details-section">
      <div class="context-reading" role="meter" aria-label="Context" :aria-valuenow="Math.round(used)"
        :aria-valuetext="[contextMeter(context), compactsAt(context)].filter(Boolean).join(', ')">
        <span>Context</span>
        <span class="track" aria-hidden="true"><i :style="{ width: used + '%' }" />
          <b v-if="marker !== undefined" :style="{ insetInlineStart: marker + '%' }" />
        </span>
        <span>{{ Math.round(used) }}%</span>
      </div>
      <p>{{ contextMeter(context).slice('Context '.length) }}<template v-if="compactsAt(context)"> · {{ compactsAt(context) }}</template></p>
    </div>
  </aside>
</template>

<style scoped>
.chat-details {
  width: min(var(--chat-details-width), calc(100% - 2 * var(--chats-space-12)));
  max-height: calc(100% - 2 * var(--chats-space-8)); overflow: auto;
  border: 1px solid var(--line); border-radius: var(--chats-radius-bubble);
  background: var(--panel); color: var(--muted);
  box-shadow: 0 8px 24px var(--shadow); font: var(--chats-text-small)/1.45 var(--sans);
}
.details-section { padding: var(--chats-space-12); }
.details-section + .details-section { border-block-start: 1px solid var(--line); }
.details-section p + p { margin-block-start: var(--chats-space-4); }
.path, .branch, .context-reading { display: flex; align-items: center; gap: var(--chats-space-8); }
:is(.path, .branch) svg { flex: none; }
.path span, .branch span { overflow-wrap: anywhere; min-width: 0; }
.worktree { flex: none; margin-inline-start: auto; white-space: nowrap; }
.context-reading { margin-block-end: var(--chats-space-4); font-variant-numeric: tabular-nums; }
.track { position: relative; flex: 1; height: 4px; border-radius: var(--chats-radius-pill); background: var(--hover); }
.track i { display: block; height: 100%; border-radius: inherit; background: var(--muted); }
.track b { position: absolute; inset-block: -3px; width: 1px; background: var(--text); }
</style>
