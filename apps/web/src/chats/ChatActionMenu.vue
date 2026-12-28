<script setup lang="ts">
import { ref } from "vue";
import { Ellipsis } from "lucide-vue-next";
import {
  ContextMenuContent, ContextMenuItem, ContextMenuRoot, ContextMenuSeparator, ContextMenuTrigger,
  DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "reka-ui";
import DropdownMenu from "./ui/DropdownMenu.vue";
import type { ChatAction, ChatActionId } from "./chat-actions.ts";

const props = defineProps<{ title: string; actions: readonly ChatAction[]; contextOnly?: boolean; hidden?: boolean }>();
const emit = defineEmits<{ choose: [action: ChatActionId, origin?: HTMLElement] }>();
const dropdown = ref(false);
const context = ref(false);
const trigger = ref<HTMLButtonElement>();

function contextKey(event: KeyboardEvent) {
  if (!props.actions.length) return;
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  event.preventDefault();
  context.value = true;
}
</script>

<template>
  <!-- The row stays one element when its actions come and go, so it keeps the focus. -->
  <ContextMenuRoot v-if="$slots.default" v-model:open="context" :modal="false">
    <ContextMenuTrigger as-child :disabled="!actions.length" @keydown="contextKey">
      <slot />
    </ContextMenuTrigger>
    <ContextMenuContent class="chats-popover theme-menu chat-action-menu" :collision-padding="8" loop>
      <template v-for="action in actions" :key="action.id">
        <ContextMenuSeparator v-if="action.id === 'close' && actions.length > 1" class="separator" />
        <ContextMenuItem class="item" :disabled="!!action.disabledReason" @select="emit('choose', action.id)">
          <span>{{ action.label }}</span><small v-if="action.disabledReason">{{ action.disabledReason }}</small>
        </ContextMenuItem>
      </template>
    </ContextMenuContent>
  </ContextMenuRoot>
  <DropdownMenu v-if="!contextOnly && actions.length" v-model:open="dropdown" :modal="false">
    <DropdownMenuTrigger as-child><button v-show="!hidden" ref="trigger" class="chats-ghost chat-action-trigger" type="button" :aria-label="`Actions for ${title}`" :title="`Actions for ${title}`">
      <Ellipsis :size="16" :stroke-width="1.75" aria-hidden="true" />
    </button></DropdownMenuTrigger>
    <DropdownMenuContent class="chats-popover theme-menu chat-action-menu" align="end" :side-offset="4" :collision-padding="8" loop>
      <template v-for="action in actions" :key="action.id">
        <DropdownMenuSeparator v-if="action.id === 'close' && actions.length > 1" class="separator" />
        <DropdownMenuItem class="item" :disabled="!!action.disabledReason" @select="emit('choose', action.id, trigger)">
          <span>{{ action.label }}</span><small v-if="action.disabledReason">{{ action.disabledReason }}</small>
        </DropdownMenuItem>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.chats-ghost.chat-action-trigger {
  flex: none; display: grid; place-items: center; min-width: 28px; min-height: 28px; padding: 0;
}
.chats-view .chat-action-menu {
  z-index: 28; min-width: 150px; max-width: min(240px, calc(100vw - 16px)); padding: 4px;
}
.chat-action-menu .item { display: grid; align-content: center; gap: 2px; padding-block: 4px; }
.chat-action-menu .item[data-highlighted] { background: var(--hover); color: var(--text); }
.chat-action-menu .item[data-disabled] { color: var(--muted); cursor: default; background: transparent; }
.chat-action-menu small { font-size: var(--chats-text-meta); }
@media (max-width: 700px) {
  .chats-ghost.chat-action-trigger, .chat-action-menu .item { min-height: 40px; min-width: 40px; }
}
</style>
