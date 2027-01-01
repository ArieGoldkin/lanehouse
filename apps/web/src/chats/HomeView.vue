<script setup lang="ts">
import RequestState from "./RequestState.vue";
import { computed, onUnmounted, watch } from "vue";
import { Check, ChevronLeft, CircleAlert, CircleHelp } from "lucide-vue-next";
import type { ChatActivity } from "@lanehouse/contracts";
import { chatRoute, listRoute, routeHref } from "../routes.ts";
import { arrangeChats, lanePhrase, pendingRequest, type Chat, type ArrangedGroup } from "./model.ts";
import { workingLabel } from "./working-activity.ts";
import Lamp from "./Lamp.vue";
import LaneStoppedNotice from "./LaneStoppedNotice.vue";
import { guardClick, type RowGuard } from "./row-moves.ts";

// The first screen. What needs you, from every project, then what works on its own, then what is done.
const props = defineProps<{
  chats: Chat[]; guard: RowGuard; available: boolean; activity: ReadonlyMap<string, ChatActivity>; readActivityNow: () => number;
  pushLabel?: (chat: Chat) => string | undefined;
}>();
const emit = defineEmits<{ open: [id: string]; answer: [chat: Chat]; list: []; push: [chat: Chat, origin: HTMLElement] }>();

const groups = computed(() => arrangeChats(props.chats).groups);
const headline = computed(() => {
  const { needs } = groups.value;
  if (!needs.length) return "Nothing needs you";
  const noun = needs.every(({ lane }) => lane) ? "lane" : "chat";
  return needs.length === 1 ? `1 ${noun} needs you` : `${needs.length} ${noun}s need you`;
});
const sections = computed(() => ([["needs", "Needs you"], ["working", "Working"], ["finished", "Finished"], ["idle", "Chats"]] as const)
  .map(([group, label]) => ({ group, label, chats: group === "idle" ? groups.value.idle.filter((chat) => chat.stoppedLanes) : groups.value[group] }))
  .filter(({ group, chats }) => group === "working" || chats.length));

// As in the sidebar: a click meant for the row that was here a moment ago does nothing.
// Nothing before the first chats: they do not move, they load.
const places = computed(() => props.chats.length ? sections.value.flatMap(({ group, chats }) => [group, ...chats.map(({ id }) => id)]) : []);
watch(places, (ids) => props.guard.update(ids, ""), { immediate: true, flush: "post" });
onUnmounted(() => props.guard.update([], ""));

function phrase(chat: Chat) {
  const activity = props.activity.get(chat.id);
  return lanePhrase(chat, activity && workingLabel(activity, props.readActivityNow(), "row"));
}

function icon(group: ArrangedGroup, chat: Chat) {
  return group === "finished" ? Check : pendingRequest(chat) ? CircleHelp : CircleAlert;
}

function follow(event: MouseEvent, go: () => void) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  go();
}
</script>

<template>
  <div class="home" data-home>
    <a class="phone-back" :href="routeHref(listRoute)" aria-label="Projects" title="Projects" @click="follow($event, () => emit('list'))">
      <ChevronLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
    </a>
    <slot v-if="!chats.length" name="empty" />
    <div v-else class="home-column" @click.capture="guardClick(guard, $event)">
      <h1>{{ headline }}</h1>
      <p v-if="groups.working.length" class="home-sub">{{ groups.working.length }} working on {{ groups.working.length === 1 ? "its" : "their" }} own.</p>
      <section v-for="section in sections" :key="section.group" :data-home-group="section.group" :aria-label="section.label">
        <h2>{{ section.label }}</h2>
        <p v-if="!section.chats.length" class="home-none">Nothing is running.</p>
        <ul v-else>
          <li v-for="chat in section.chats" :key="chat.id" :data-place="chat.id">
            <Lamp v-if="section.group === 'working'" class="home-mark" status="working" />
            <component :is="icon(section.group, chat)" v-else-if="section.group !== 'idle'" class="home-mark" :size="16" :stroke-width="1.75" aria-hidden="true" />
            <a class="home-open" :href="routeHref(chatRoute(chat.id))" @click="follow($event, () => emit('open', chat.id))">
              <span class="home-title">{{ chat.title }}</span>
              <span class="home-line"><span class="home-phrase">{{ phrase(chat) }}</span> · {{ chat.projectLabel }}</span>
            </a>
            <button v-if="pendingRequest(chat)" class="home-answer" type="button" :disabled="!available"
              :aria-label="`Answer ${chat.title}`" @click="emit('answer', chat)">Answer</button>
            <button v-else-if="pushLabel?.(chat)" class="home-answer" type="button" aria-haspopup="dialog"
              @click="emit('push', chat, $event.currentTarget as HTMLElement)">{{ pushLabel(chat) }}</button>
            <RequestState class="home-request" :lane-id="chat.lane?.id" />
            <LaneStoppedNotice v-if="chat.stoppedLanes" class="home-stops" :stopped="chat.stoppedLanes" @open="emit('open', $event)" />
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.home { display: flex; flex: 1 0 auto; flex-direction: column; min-width: 0; }
.home > .phone-back { align-self: start; margin: var(--chats-space-8) 0 0 var(--chats-space-8); }
.home-column { width: min(100%, 760px); margin-inline: auto; padding: var(--chats-space-24) var(--chats-space-24) 40px; }
h1 { font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
.home-sub, .home-none, .home-line { color: var(--muted); }
section { margin-block-start: 26px; }
h2 { padding-block-end: 6px; border-block-end: 1px solid var(--line-strong); color: var(--text-2); font: 600 var(--chats-text-label)/1.5 var(--sans); }
.home-none { padding: 11px 4px; font-size: var(--chats-text-label); }
li {
  display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: center; gap: 6px 10px;
  padding: 11px 4px; border-block-end: 1px solid var(--line);
}
.home-mark { justify-self: center; color: var(--amber); }
.home-mark[data-lamp-status="working"] { width: 14px; height: 14px; }
[data-home-group="finished"] .home-mark.lucide-check { color: var(--green); }
.home-open { grid-column: 2; display: grid; min-width: 0; border-radius: var(--chats-radius-control); }
.home-stops, .home-request { grid-column: 2; }
.home-title { font-weight: 600; overflow-wrap: anywhere; }
.home-open:hover .home-title { text-decoration: underline; text-underline-offset: 3px; }
.home-line { font-size: var(--chats-text-label); overflow-wrap: anywhere; }
.home-answer {
  min-height: 34px; padding: 0 13px; border: 1px solid var(--line-strong); border-radius: var(--chats-radius-surface);
  font: 500 var(--chats-text-label) var(--sans); cursor: pointer;
}
.home-answer:not(:disabled):hover { background: var(--hover); }
.home-answer:disabled { opacity: 0.55; cursor: default; }
@media (max-width: 700px) {
  .home-column { padding: var(--chats-space-12) var(--chats-space-16) 30px; }
  li { grid-template-columns: 20px minmax(0, 1fr); }
  .home-answer { grid-column: 2; justify-self: start; min-height: 40px; }
}
</style>
