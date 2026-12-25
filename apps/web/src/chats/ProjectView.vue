<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { ChatActivity, ChatProfile } from "@lanehouse/contracts";
import ChatRow from "./ChatRow.vue";
import { arrangeChats, chatAge, type Chat, type ChatProject } from "./model.ts";
import { laneRowActions, type ChatActionId, type ChatActionMenu } from "./chat-actions.ts";
import { keepRowFocus } from "./keep-row-focus.ts";
import { guardClick, rowGuard } from "./row-moves.ts";

// A project's own page: its lead, its lanes and its other chats, as the sidebar's rows in the sidebar's order.
const props = defineProps<{
  project: ChatProject; profiles?: readonly ChatProfile[]; actions: ChatActionMenu;
  activity?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
}>();
const emit = defineEmits<{ openChat: [id: string]; peek: [id: string, origin: HTMLElement]; action: [id: string, action: ChatActionId] }>();

const lanes = computed(() => arrangeChats(props.project.lanes).rows);
const others = computed(() => arrangeChats(props.project.chats.filter((chat) => chat.id !== props.project.leadChat?.id && !chat.lane)).rows);
const view = ref<HTMLElement>();
const guard = rowGuard();
watch(() => [props.project.leadChat, ...lanes.value, ...others.value].flatMap((chat) => chat ? [chat.id] : []),
  (ids) => guard.update(ids, props.project.id), { immediate: true, flush: "post" });
keepRowFocus(view);

function rowProps(chat: Chat) {
  const { id } = chat;
  return {
    chat, selected: false, profiles: props.profiles, age: chatAge(chat.updatedAt),
    actions: chat.lane ? laneRowActions(props.actions, chat) : props.actions(chat),
    child: !!chat.laneFrom && lanes.value.some(({ lane }) => lane!.id === chat.laneFrom!.id),
    activity: props.activity?.get(id), readActivityNow: props.readActivityNow,
    onOpen: () => emit("openChat", id), onPeek: (origin: HTMLElement) => emit("peek", id, origin),
    onOpenLane: (laneId: string) => emit("openChat", laneId),
    // What you do to a chat here moves its row: that is no move by itself.
    onAction: (action: ChatActionId) => { guard.expect(id); emit("action", id, action); },
  };
}
</script>

<template>
  <section ref="view" class="project-view" :aria-label="`Chats of ${project.label}`" @click.capture="guardClick(guard, $event)">
    <p v-if="!project.leadChat" class="project-note">{{ project.chats.length ? "No lead in this project." : "No lead or sessions yet." }}</p>
    <ul v-if="project.leadChat || lanes.length" aria-label="Lead and lanes">
      <ChatRow v-if="project.leadChat" :key="project.leadChat.id" v-bind="rowProps(project.leadChat)" :leads="project.lanes.length" />
      <ChatRow v-for="chat in lanes" :key="chat.id" v-bind="rowProps(chat)" />
    </ul>
    <template v-if="others.length">
      <h3 v-if="project.leadChat || lanes.length">Chats</h3>
      <ul aria-label="Chats"><ChatRow v-for="chat in others" :key="chat.id" v-bind="rowProps(chat)" /></ul>
    </template>
    <slot />
  </section>
</template>

<style scoped>
.project-view {
  display: grid; gap: var(--chats-space-8); align-content: start; justify-content: center; grid-template-columns: minmax(0, var(--chat-column));
  flex: 1; min-height: 0; overflow: auto; padding: 12px var(--thread-gutter) 30px;
}
ul { display: grid; gap: 1px; margin: 0; padding: 0; list-style: none; }
h3 { margin: var(--chats-space-8) 0 0; padding-inline-start: 22px; color: var(--muted); font: 500 var(--chats-text-small)/1.5 var(--sans); }
.project-note { margin: 0; color: var(--muted); text-align: center; }
.project-view > :deep(button) { justify-self: center; }
</style>
