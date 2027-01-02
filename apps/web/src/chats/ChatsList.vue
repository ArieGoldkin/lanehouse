<script setup lang="ts">
import { computed, onBeforeUpdate, onUnmounted, onUpdated, reactive, ref, useId, watch } from "vue";
import type { ChatActivity, ChatProfile } from "@lanehouse/contracts";
import NewChatMenu, { type NewChatChoice } from "./NewChatMenu.vue";
import { ChevronLeft, ChevronRight, Command, House, Search } from "lucide-vue-next";
import { routeHref, sessionsRoute } from "../routes.ts";
import AgentMark from "./AgentMark.vue";
import BrandMark from "./BrandMark.vue";
import ChatRow from "./ChatRow.vue";
import { arrangeChats, chatAge, chatStatus, describeChatCounts, lanePhrase, matchesChat, sameChat, sameFields, type Chat, type ChatGroup, type ListedProject } from "./model.ts";
import { laneRowActions, type ChatAction, type ChatActionId, type ChatActionMenu } from "./chat-actions.ts";
import { shortcutAvailable } from "./keyboard.ts";
import { readPreference, writePreference } from "./preferences.ts";
import { groupMoves, guardClick, type RowGuard } from "./row-moves.ts";

const props = defineProps<{
  projects: ListedProject[];
  // How many chats need you, in every project.
  needs: number;
  atHome: boolean;
  hues: Map<string, number>;
  selected?: string;
  // The chats that are open on this page: one, or both sides of a split.
  opened: readonly string[];
  // The project whose own page is open.
  active?: string;
  guard: RowGuard;
  signedOutChats?: readonly (string | undefined)[];
  activity?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
  flyout: boolean;
  canCreate: boolean;
  openingChat: boolean;
  loading: boolean;
  actions: ChatActionMenu;
  profiles: readonly ChatProfile[];
  project?: string;
  // The projects + can start a lane in: each has a lead.
  laneProjects?: readonly { id: string; label: string }[];
  leadlessProject?: { id: string; label: string };
}>();
const emit = defineEmits<{
  create: [choice: NewChatChoice]; palette: [origin: HTMLButtonElement]; collapse: []; home: []; select: [id: string];
  openChat: [id: string]; peek: [id: string, origin: HTMLElement]; action: [id: string, action: ChatActionId];
}>();
const query = defineModel<string>("query", { required: true });
const newChatMenu = ref<InstanceType<typeof NewChatMenu>>();
const newChatButton = computed(() => newChatMenu.value?.button?.$el as HTMLButtonElement | undefined);
const paletteButton = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const listId = useId();
defineExpose({ newChatButton, paletteButton });

const searching = computed(() => !!query.value.trim());

// Each project folds on its own, and so do its other chats. Both start open and are remembered.
type Fold = "project" | "chats";
const folds = reactive(new Map<string, boolean>());
const foldKey = (fold: Fold, id: string) => `${fold}-closed:${id}`;
function folded(fold: Fold, id: string) {
  const key = foldKey(fold, id);
  return folds.get(key) ?? readPreference(key) === "true";
}
const folding = ref(0);
// A search opens every fold, so there is nothing to fold until it is cleared.
function toggle(fold: Fold, id: string) {
  if (searching.value) return;
  folding.value++;
  const closed = !folded(fold, id);
  folds.set(foldKey(fold, id), closed);
  writePreference(foldKey(fold, id), String(closed));
}

// Folded, Chats still shows what needs you, what you have not read and what is open.
const staysUnfolded = (chat: Chat) => chatStatus(chat).group === "needs" || chat.latestReply?.seen === false || props.opened.includes(chat.id);

// What a folded project shows: its most urgent chat, and how many are like it.
function summarize(chats: Chat[]) {
  const { groups } = arrangeChats(chats);
  const group = (["needs", "finished", "working"] as const).find((name) => groups[name].length);
  const first = group && groups[group][0];
  return first && { status: (group === "finished" ? "idle" : group) as ChatGroup, group, count: groups[group].length, text: `${first.title}: ${lanePhrase(first)}` };
}

const sections = computed(() => props.projects.flatMap((project) => {
  const matching = (chats: Chat[]) => searching.value ? chats.filter((chat) => matchesChat(chat, query.value)) : chats;
  const { leadChat, chats } = project;
  const lead = matching(leadChat ? [leadChat] : [])[0];
  const lanes = arrangeChats(matching(project.lanes)).rows;
  const others = arrangeChats(matching(chats.filter((chat) => chat.id !== leadChat?.id && !chat.lane)));
  if (searching.value && !lead && !lanes.length && !others.rows.length) return [];
  const open = searching.value || !folded("project", project.id);
  // A project with no lead and no lanes lists its chats directly.
  const chatsFold = (!!leadChat || !!project.lanes.length) && !!others.rows.length;
  const chatsOpen = searching.value || !chatsFold || !folded("chats", project.id);
  return [{
    project, open, lead, chatsFold, chatsOpen, count: others.rows.length,
    lanes, others: chatsOpen ? others.rows : others.rows.filter(staysUnfolded),
    summary: open ? undefined : summarize(chats),
  }];
}));
// Everything in the list, top to bottom.
const shownRows = computed(() => sections.value.map((section) => ({ ...section,
  rows: section.open ? [...(section.lead ? [section.lead] : []), ...section.lanes, ...section.others] : [] })));
const places = computed(() => shownRows.value.flatMap(({ project, open, lead, lanes, others, chatsFold }) => [`project:${project.id}`,
  ...open ? [...(lead ? [lead] : []), ...lanes].map(({ id }) => id) : [], ...open && chatsFold ? [`chats:${project.id}`] : [],
  ...open ? others.map(({ id }) => id) : []]));
const view = computed(() => `${folding.value} ${query.value}`);

// A click meant for the row that was here a moment ago does nothing.
// What this page did itself is not a move: opening a chat, reading its reply, starting a chat here.
let openedBefore: readonly string[] = [];
let unreadBefore = new Set<string>();
let placesBefore = new Set<string>();
function ownMoves(ids: readonly string[]) {
  const { opened } = props;
  const unread = new Set(props.projects.flatMap(({ chats }) => chats.filter(({ latestReply }) => latestReply?.seen === false).map(({ id }) => id)));
  const own = [...opened.filter((id) => !openedBefore.includes(id) || (unreadBefore.has(id) && !unread.has(id))),
    ...openedBefore.filter((id) => !opened.includes(id)), ...(props.openingChat ? ids.filter((id) => !placesBefore.has(id)) : [])];
  openedBefore = opened;
  unreadBefore = unread;
  placesBefore = new Set(ids);
  return own;
}
watch([places, view], ([ids, shown]) => props.guard.update(ids, shown, ownMoves(ids)), { immediate: true, flush: "post" });
onUnmounted(() => props.guard.update([], ""));

// The browser drops the focus of an element that moves in the page: give it back to the same control. When only the control is
// gone the row itself takes it; when its row has left the list, the keyboard goes on from the next row, else the one before, else Home.
let focusedBefore: { control: HTMLElement; opener?: string; after: string[] } | undefined;
const rowElements = () => [...(panel.value?.querySelectorAll<HTMLElement>("[data-chat-row]") ?? [])];
onBeforeUpdate(() => {
  const control = document.activeElement;
  focusedBefore = undefined;
  if (!(control instanceof HTMLElement) || !panel.value?.contains(control)) return;
  const place = control.closest<HTMLElement>(".chat-item")?.dataset.place;
  const ids = place ? rowElements().map((row) => row.dataset.chatRow!) : [];
  const index = place ? ids.indexOf(place) : -1;
  // A menu leaves with its item, so the button that opened it stands for it then.
  const opener = control.closest('[role="menu"]')?.getAttribute("aria-labelledby") ?? undefined;
  focusedBefore = { control, opener, after: index < 0 ? [] : [...ids.slice(index), ...ids.slice(0, index).reverse()] };
});
onUpdated(() => {
  const { control, opener, after } = focusedBefore ?? {};
  focusedBefore = undefined;
  if (!control || !after || document.activeElement === control) return;
  if (control.isConnected) return control.focus({ preventScroll: true });
  if (document.activeElement && document.activeElement !== document.body) return;
  const button = opener && document.getElementById(opener);
  if (button) return button.focus({ preventScroll: true });
  const rows = new Map(rowElements().map((row) => [row.dataset.chatRow!, row]));
  const next = after.find((id) => rows.has(id));
  (next ? rows.get(next) : panel.value?.querySelector<HTMLElement>("[data-home-link]"))?.focus();
});

// A row that changed group fades in at its new place with a brief tint, once; the first load marks nothing.
const seenGroups = new Map<string, ChatGroup>();
const moved = reactive(new Set<string>());
watch(shownRows, (current) => {
  // A list hidden by layout (the phone list while a chat is open) marks nothing, so rows do not all tint on return.
  const listShown = !panel.value || panel.value.getClientRects().length > 0;
  const shown = new Set(listShown ? current.flatMap(({ rows }) => rows.map(({ id }) => id)) : []);
  const groups = props.projects.flatMap(({ chats }) => chats.map((chat) => [chat.id, chatStatus(chat).group] as const));
  for (const id of groupMoves(seenGroups, groups, (_, id) => !shown.has(id))) moved.add(id);
  // A mark whose row is no longer shown would replay when it comes back: drop it.
  for (const id of moved) if (!shown.has(id)) moved.delete(id);
}, { immediate: true });
function settled(event: AnimationEvent, id: string) {
  if (event.animationName === "chats-moved-tint") moved.delete(id);
}

function onKey(event: KeyboardEvent) {
  if (!shortcutAvailable(event) || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const { key: pressed } = event;
  const rows = rowElements();
  const index = rows.indexOf(event.target as HTMLElement);
  if (pressed === "j" || pressed === "k") {
    if (!rows.length) return;
    event.preventDefault();
    const step = pressed === "j" ? 1 : -1;
    const current = index < 0 && step < 0 ? 0 : index;
    rows[(current + step + rows.length) % rows.length]?.focus();
  } else if (index >= 0 && pressed === " " && !event.repeat) {
    event.preventDefault();
    const row = rows[index];
    if (row?.dataset.chatRow) emit("peek", row.dataset.chatRow, row);
  }
}

function goHome(event: MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  emit("home");
}

// What a row gets stays the same object until it says something new, so an update renders only the rows it is about.
type Kept = { chat: Chat; actions: readonly ChatAction[]; handlers: Record<string, unknown> };
const kept = new Map<string, Kept>();
function keep(chat: Chat): Kept {
  const actions = chat.lane ? laneRowActions(props.actions, chat) : props.actions(chat);
  const known = kept.get(chat.id);
  if (known) {
    if (!sameChat(known.chat, chat)) known.chat = chat;
    if (!sameFields(known.actions, actions, (a, b) => sameFields(a as ChatAction, b as ChatAction))) known.actions = actions;
    return known;
  }
  const { id } = chat;
  const row: Kept = { chat, actions, handlers: {
    onOpen: () => emit("openChat", id), onPeek: (origin: HTMLElement) => emit("peek", id, origin),
    onOpenLane: (laneId: string) => emit("openChat", laneId),
    onAction: (action: ChatActionId) => emit("action", id, action), onAnimationend: (event: AnimationEvent) => settled(event, id),
  } };
  kept.set(id, row);
  return row;
}
watch(() => props.projects, (projects) => {
  const there = new Set(projects.flatMap(({ chats }) => chats.map(({ id }) => id)));
  for (const id of kept.keys()) if (!there.has(id)) kept.delete(id);
});

function rowProps(chat: Chat, lanes: readonly Chat[] = []) {
  const row = keep(chat);
  return {
    chat: row.chat, actions: row.actions, ...row.handlers, selected: props.selected === chat.id, profiles: props.profiles,
    age: chatAge(chat.updatedAt), child: !!chat.laneFrom && lanes.some(({ lane }) => lane!.id === chat.laneFrom!.id),
    signedOut: props.signedOutChats?.includes(chat.id), activity: props.activity?.get(chat.id), readActivityNow: props.readActivityNow,
    "data-moved": moved.has(chat.id) ? "" : undefined,
  };
}
</script>

<template>
  <aside ref="panel" class="list" :class="{ 'list-flyout': flyout }" aria-label="Projects and chats" @keydown="onKey" @click.capture="guardClick(guard, $event)">
    <div class="brand">
      <a class="wordmark" :href="routeHref(sessionsRoute)" @click="goHome"><BrandMark />Lanehouse</a>
      <NewChatMenu ref="newChatMenu" :project="project" :lane-projects="laneProjects" :leadless-project="leadlessProject" :profiles="profiles" :disabled="!canCreate || openingChat"
        @choose="(choice) => emit('create', choice)" />
      <button ref="paletteButton" class="icon-button palette-trigger" type="button" aria-label="Command palette"
        title="Command palette" aria-keyshortcuts="Control+K Meta+K"
        @click="emit('palette', $event.currentTarget as HTMLButtonElement)">
        <Command :size="15" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button class="icon-button collapse-rail" type="button" aria-label="Collapse projects" title="Collapse projects"
        @click="emit('collapse')">
        <ChevronLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
    <a class="home-link" :href="routeHref(sessionsRoute)" data-home-link aria-label="Home" :aria-description="needs ? `${needs} need you` : 'Nothing needs you'"
      :aria-current="atHome ? 'page' : undefined" @click="goHome">
      <House :size="16" :stroke-width="1.75" aria-hidden="true" /><span>Home</span>
      <span v-if="needs" class="needs" data-needs-count aria-hidden="true">{{ needs }}</span>
    </a>
    <label class="chat-search">
      <Search :size="15" :stroke-width="1.75" aria-hidden="true" />
      <input v-model="query" type="search" placeholder="Search chats" aria-label="Search chats" autocomplete="off"
        @keydown.esc="!$event.isComposing && (query = '')">
    </label>
    <slot />
    <div v-if="loading" class="loading-rows" role="status" aria-label="Loading chats"><i></i><i></i><i></i></div>
    <p v-else-if="!sections.length" class="list-empty">{{ searching ? "No matching chats." : "No chats yet." }}</p>
    <nav v-else aria-label="Projects">
      <section v-for="{ project, open, lead, lanes, others, chatsFold, chatsOpen, count, summary } in sections" :key="project.id"
        class="project" :data-project="project.id" :aria-label="project.label">
        <h2 :data-place="`project:${project.id}`">
          <button class="project-fold" type="button" :aria-label="`Lanes and chats of ${project.label}`" :title="open ? 'Fold' : 'Unfold'"
            :aria-expanded="open" :aria-disabled="searching || undefined" :aria-controls="`${listId}-${project.id}`" @click="toggle('project', project.id)">
            <ChevronRight class="fold-mark" :size="13" :stroke-width="1.75" aria-hidden="true" />
          </button>
          <button class="project-link" type="button" :title="summary ? `${project.root}\n${summary.text}` : project.root" :aria-label="project.label"
            :aria-current="active === project.id ? 'page' : undefined" :aria-describedby="`${listId}-counts-${project.id}`"
            :style="{ '--project-hue': `var(--project-${hues.get(project.id) ?? 1})` }" @click="emit('select', project.id)">
            <i class="project-mark" aria-hidden="true"></i><span class="project-name">{{ project.label }}</span>
            <span v-if="summary" class="project-summary" :data-summary="summary.group" aria-hidden="true">
              <AgentMark :status="summary.status" :done="summary.group === 'finished'" />{{ summary.count }}
            </span>
            <span :id="`${listId}-counts-${project.id}`" class="sr-only">{{ describeChatCounts(project.counts) }}{{ summary ? `. ${summary.text}` : "" }}</span>
          </button>
        </h2>
        <div :id="`${listId}-${project.id}`" :hidden="!open">
          <template v-if="open">
            <ul v-if="lead || lanes.length" :aria-label="`${project.label} lead and lanes`">
              <ChatRow v-if="lead" :key="lead.id" v-bind="rowProps(lead)" :leads="project.lanes.length" />
              <ChatRow v-for="chat in lanes" :key="chat.id" v-bind="rowProps(chat, lanes)" />
            </ul>
            <h3 v-if="chatsFold" :data-place="`chats:${project.id}`">
              <button class="chats-fold" type="button" :aria-expanded="chatsOpen" :aria-disabled="searching || undefined" :aria-controls="`${listId}-chats-${project.id}`"
                @click="toggle('chats', project.id)">
                <ChevronRight class="fold-mark" :size="13" :stroke-width="1.75" aria-hidden="true" />Chats <span>{{ count }}</span>
              </button>
            </h3>
            <ul :id="`${listId}-chats-${project.id}`" :aria-label="`${project.label} chats`" :hidden="!others.length">
              <ChatRow v-for="chat in others" :key="chat.id" v-bind="rowProps(chat)" />
            </ul>
          </template>
        </div>
      </section>
    </nav>
    <footer class="settings"><slot name="settings" /></footer>
  </aside>
</template>

<style scoped>
.list {
  grid-column: 1; grid-row: 1; display: flex; flex-direction: column; min-height: 0; min-width: 0;
  overflow: auto; padding: var(--chats-space-12) var(--chats-space-8);
  background: var(--sidebar); border-inline-end: 1px solid var(--line);
}
.list-flyout {
  --list-width: 272px;
  position: absolute; z-index: 12; inset-block: 0; inset-inline-start: 0; width: var(--list-width);
  box-shadow: 0 0 20px var(--shadow);
}
.brand {
  display: flex; flex: none; align-items: center; gap: var(--chats-space-4);
  height: var(--chats-room-header-height); margin-block-start: calc(-1 * var(--chats-space-12));
  padding: 0 0 0 var(--chats-space-8);
}
.brand .wordmark { flex: 1; min-width: 0; }
.brand :deep(.icon-button) { display: grid; place-items: center; flex: none; }
.brand :deep(.icon-button):disabled { opacity: 0.55; cursor: default; }
.home-link {
  display: flex; flex: none; align-items: center; gap: var(--chats-space-8); min-height: 34px; margin-block-end: var(--chats-space-8);
  padding: 0 var(--chats-space-8); border: 1px solid transparent; border-radius: var(--chats-radius-surface);
  color: var(--text); font: var(--chats-text-label) var(--sans); transition: background var(--d-s) var(--ease);
}
.home-link:hover { background: var(--hover); }
.home-link[aria-current] { border-color: var(--selected-line); background: var(--selected); font-weight: 600; }
.home-link .needs { margin-inline-start: auto; color: var(--amber); font-weight: 500; font-variant-numeric: tabular-nums; }
.chat-search {
  display: flex; flex: none; align-items: center; gap: var(--chats-space-8);
  min-height: 32px; margin-block-end: var(--chats-space-8); padding: 0 var(--chats-space-12);
  border: 1px solid var(--field); border-radius: var(--chats-radius-surface); background: var(--panel); color: var(--muted);
}
.chat-search:focus-within { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.chat-search input { flex: 1; min-width: 0; color: var(--text); font: var(--chats-text-label) var(--sans); }
.chat-search input::placeholder { color: var(--muted); opacity: 1; }
.chat-search input:focus-visible { outline: none; }
.list-empty { padding: 6px var(--chats-space-8); color: var(--muted); font-size: var(--chats-text-small); }
nav { padding-block-end: var(--chats-space-12); }
.project { padding-block-start: var(--chats-space-8); }
:is(h2, h3) { margin: 0; }
h2 { display: flex; }
ul { display: grid; margin: 0; padding: 0; list-style: none; }
ul[hidden] { display: none; }
.project-fold, .project-link, .chats-fold {
  display: flex; align-items: center; gap: 6px; width: 100%; min-height: 28px; padding: 0 var(--chats-space-8);
  border-radius: var(--chats-radius-control); color: var(--text-2); font: 600 var(--chats-text-label)/1.3 var(--sans);
  text-align: start; cursor: pointer; transition: background var(--d-s) var(--ease), color var(--d-s) var(--ease);
}
.project-fold { flex: none; justify-content: center; width: 24px; padding: 0; }
.project-link { flex: 1; min-width: 0; padding-inline-start: var(--chats-space-4); }
.project-link[aria-current] { background: var(--selected); color: var(--text); box-shadow: inset 0 0 0 1px var(--selected-line); }
[aria-disabled] { cursor: default; }
.chats-fold { padding-inline-start: 22px; font-size: var(--chats-text-small); }
:is(.project-fold, .project-link, .chats-fold):not([aria-disabled], [aria-current]):hover { background: var(--hover); color: var(--text); }
.fold-mark { flex: none; transition: transform var(--d-s) var(--ease-out); }
[aria-expanded="true"] > .fold-mark { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .fold-mark, .home-link, .project-fold, .project-link, .chats-fold { transition: none; } }
.project-mark { flex: none; width: 8px; height: 8px; border-radius: var(--chats-radius-swatch); background: var(--project-hue); }
.project-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.project-summary {
  display: inline-flex; align-items: center; gap: var(--chats-space-4); flex: none; font-size: var(--chats-text-small); font-variant-numeric: tabular-nums;
}
[data-summary="needs"] { color: var(--amber); }
[data-summary="working"] { color: var(--blue); }
[data-summary="finished"] { color: var(--green); }
.settings {
  position: sticky; bottom: calc(-1 * var(--chats-space-12)); display: flex; flex: none;
  align-items: center; margin-block-start: auto; background: var(--sidebar);
}
.loading-rows { display: grid; gap: 6px; margin: var(--chats-space-8) 0; }
.loading-rows i { height: 38px; border-radius: var(--chats-radius-surface); background: var(--hover); }
@media (max-width: 900px) {
  .brand { padding-inline: var(--chats-space-8); }
  .brand .collapse-rail { display: none; }
}
@media (max-width: 700px) {
  .brand :deep(.icon-button), .brand .wordmark, .home-link, .project-fold, .project-link, .chats-fold, .chat-search input,
  .settings :deep(.settings-gear) { min-width: 40px; min-height: 40px; }
}
</style>
