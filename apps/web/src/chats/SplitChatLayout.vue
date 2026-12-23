<script setup lang="ts">
import PanelGrip from "./PanelGrip.vue";
import { defaultSplitRatio, firstChatMinimum, splitDividerWidth, type RoomSlot } from "./split-layout.ts";

const props = defineProps<{ split: boolean; primarySlot: RoomSlot; width: number; firstWidth: number; maxFirstWidth: number; onePane: boolean }>();
const emit = defineEmits<{ resize: [ratio: number] }>();
const slots = [0, 1] as const;

function resize(width: number) {
  emit("resize", width / (props.width - splitDividerWidth));
}
</script>

<template>
  <PanelGrip v-if="split && !onePane" class="chat-split-divider" label="Resize the two chats"
    :value="firstWidth" :min="firstChatMinimum" :max="maxFirstWidth"
    :initial="Math.round((width - splitDividerWidth) * defaultSplitRatio)" @resize="resize" />
  <!-- Keep the rooms in their slots so opening a split does not detach focus or scroll containers. -->
  <template v-for="slot in slots" :key="slot">
    <slot v-if="split || primarySlot === slot" :index="slot" />
  </template>
</template>

<style>
.chats-view .main.chat-split {
  --thread-gutter: var(--chats-space-16);
  display: grid;
  grid-template-columns: minmax(0, var(--first-chat-width, 55fr)) var(--chats-space-8) minmax(0, 45fr);
  grid-template-rows: [alert] auto [header] auto [lead] auto [handoff] auto [terminal-picker] auto [terminal-note] auto [body] minmax(0, 1fr);
}
.chat-split > [data-chat-pane="0"] { grid-column: 1; }
.chat-split > [data-chat-pane="1"] { grid-column: 3; }
.chats-view .main.chat-split.one-chat-pane { grid-template-columns: minmax(0, 1fr); }
.chat-split.one-chat-pane > [data-chat-pane] { grid-column: 1; }
.chat-split > .action-error { grid-area: alert / 1 / span 1 / -1; }
.chat-split > .room-header {
  grid-row: header;
  flex-wrap: nowrap;
  padding-inline: var(--chats-space-16);
}
.chat-split > .room-header .room-identity {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, max-content);
  flex: 0 1 auto;
  overflow: hidden;
}
.chat-split > .room-header .room-identity:has(.room-lane-kind) {
  grid-template-columns: minmax(0, 1fr) auto minmax(0, max-content) auto;
}
.chat-split > .room-header .room-breadcrumb { max-width: 100%; }
.chat-split > .room-header .header-actions { flex: none; flex-wrap: nowrap; margin-inline-start: auto; }
.chat-split > .room-header .room-status { white-space: nowrap; }
.chat-split > .lead-room-switch { grid-row: lead; }
.chat-split > .conversation-handoff { grid-row: handoff; }
.chat-split > .terminal-choices { grid-row: terminal-picker; }
.chat-split > .codex-asks { grid-row: terminal-note; }
.chat-split > :is(.conversation, .room-terminal, .room-empty, .lanes-view) { grid-row: body; }
.chats-view .panel-grip.chat-split-divider {
  grid-column: 2;
  grid-row: header / -1;
  width: 100%;
  display: grid;
  place-items: center;
  background: var(--sidebar);
  border-inline: 1px solid var(--line);
}
.chat-split-divider::after {
  content: "";
  width: 2px;
  height: 28px;
  border-radius: 2px;
  background: var(--line-strong);
}
.chats-view .panel-grip.chat-split-divider:is(:hover, :focus-visible, :active) { background: var(--hover); }
.chat-split-divider:focus-visible::after { background: var(--accent); }
.chat-split > .room-header[data-chat-focus] { box-shadow: inset 0 2px 0 var(--accent); }
.chat-split > .room-header:not([data-chat-focus]) h2 { color: var(--muted); }
.chat-split > .room-header:not([data-chat-focus]) .close-pane { visibility: hidden; }
.chat-split > .room-header .room-action-label { display: none; }
</style>
