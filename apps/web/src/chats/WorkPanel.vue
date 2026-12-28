<script setup lang="ts">
import RequestState from "./RequestState.vue";
import { computed, ref } from "vue";
import { X } from "lucide-vue-next";
import type { ChangedFile } from "@lanehouse/contracts";
import type { Chat } from "./model.ts";
import { useChangesOf, type Changes } from "./use-changes.ts";
import { readReviewDraft, reviewDraftKey } from "./diff.ts";

// The work panel beside a lane's chat; on a phone it has the chat's place. It is there at once, and git
// fills it in. File names come from the lane: they are plain text here, already made visible by the server.
// `named`: in a split, which of the two chats this is about.
const props = defineProps<{ chat: Chat; changes: Changes; live: boolean; named?: boolean; pushLabel?: string; mergeNumber?: number; merging?: boolean }>();
const emit = defineEmits<{ close: []; review: [path?: string, index?: number, pathKey?: string]; push: [chat: Chat, origin: HTMLElement];
  merge: [chat: Chat, origin: HTMLElement] }>();
const panel = ref<HTMLElement>();
const headingElement = ref<HTMLElement>();
const reviewButton = ref<HTMLButtonElement>();
function focusReview(path?: string, index?: number) {
  const file = path === undefined ? undefined :
    [...panel.value?.querySelectorAll<HTMLButtonElement>("button.path") ?? []].find((button) => button.title === path &&
      (index === undefined || button.dataset.index === String(index)));
  (file ?? reviewButton.value)?.focus({ preventScroll: true });
}
defineExpose({ holdsFocus: () => !!panel.value?.contains(document.activeElement), focusReview,
  focusHeading: () => headingElement.value?.focus({ preventScroll: true }) });

const read = useChangesOf(() => props.changes, () => [props.chat], () => props.live, true);
function focusIn(event: FocusEvent) {
  if (!panel.value?.contains(event.relatedTarget as Node | null)) read();
}

const reading = computed(() => props.changes.reading.value === props.chat.worktreeId);
const answer = computed(() => props.changes.answers.get(props.chat.worktreeId));
const data = computed(() => answer.value?.state === "read" ? answer.value : undefined);
const kept = computed(() => readReviewDraft(reviewDraftKey(props.chat.id, props.chat.worktreeId)).comments.length);
const plural = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
const since = computed(() => {
  const base = data.value?.base;
  return base && (base.ref ? `since ${base.ref} (${base.commit})` : `since ${base.commit}`);
});
const committed = computed(() => {
  if (!data.value?.base) return "not committed";
  const { uncommitted, unchecked, list } = data.value;
  if (!uncommitted && (unchecked || list.some((file) => file.unchecked))) return "none known to be uncommitted";
  return uncommitted ? `${plural(uncommitted)} not committed` : "all committed";
});
const left = computed(() => data.value ? data.value.files + (data.value.unchecked ?? 0) - data.value.list.length : 0);
const doubtful = (file: ChangedFile) => !!file.unchecked || file.change === "unchecked";
// Why a folder with no changes may still belong to a lane with work: its branch is not the one looked at.
const elsewhere = computed(() => {
  const at = data.value?.elsewhere;
  const own = props.chat.lane ? "lane’s own" : "chat’s own";
  return at && (at.branch ? `The folder is on branch ${at.branch}. Commits on the ${own} branch do not show here.`
    : `The folder is on no branch. Commits on the ${own} branch do not show here.`);
});
const heading = computed(() => {
  if (!data.value) return "";
  const { files, unchecked } = data.value;
  if (files) return `${plural(files)} changed`;
  if (unchecked) return `${plural(unchecked)} not checked`;
  return elsewhere.value ? "Nothing changed where the folder is now" : "No changes";
});
const groups = computed(() => {
  const list = data.value?.list ?? [];
  return [{ label: "Not committed", files: list.filter(({ uncommitted }) => uncommitted) },
    { label: "Not checked (filter)", files: list.filter((file) => !file.uncommitted && doubtful(file)) },
    { label: "Committed", files: list.filter((file) => !file.uncommitted && !doubtful(file)) }].filter(({ files }) => files.length);
});
// What the counts do not say. A count of zero is left out, so a file with neither, such as a new mode, always has a word.
const word = (file: ChangedFile) => [file.change !== "changed" && file.change !== "unchecked" && file.change, file.binary && "binary"].filter(Boolean).join(", ")
  || (file.added || file.deleted || file.change === "unchecked" ? "" : file.change);
</script>

<template>
  <aside ref="panel" class="work-panel" aria-label="Changes" @focusin="focusIn">
    <header>
      <h2 ref="headingElement" tabindex="-1">Changes<span v-if="named"> in {{ chat.title }}</span></h2>
      <button class="icon-button" type="button" aria-label="Close changes" @click="emit('close')">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </header>
    <div :key="chat.worktreeId" class="work-body">
      <RequestState :lane-id="chat.lane?.id" panel />
      <p v-if="!answer" class="quiet" role="status">{{ live ? "Reading changes…" : "Waiting for the connection…" }}</p>
      <h3 v-else-if="answer.state === 'gone'">The {{ chat.lane ? "lane’s" : "chat’s" }} folder is gone</h3>
      <template v-else-if="answer.state === 'unavailable'">
        <h3>Changes could not be read</h3>
        <p v-if="answer.detail" class="quiet">{{ answer.detail }}</p>
        <button class="chats-ghost again" type="button" :disabled="!live" :aria-disabled="reading || undefined"
          @click="reading || read()">{{ reading ? "Reading…" : "Try again" }}</button>
      </template>
      <template v-else-if="data">
        <h3>{{ heading }}</h3>
        <p v-if="elsewhere" class="notice">{{ elsewhere }}</p>
        <p v-if="data.files" class="quiet" data-changes-summary>
          <span class="added">+{{ data.added }}</span> <span class="deleted">−{{ data.deleted }}</span>{{ since ? ` ${since}` : "" }}, {{ committed }}
        </p>
        <p v-else-if="since" class="quiet">{{ since }}</p>
        <p v-if="data.uncounted" class="quiet">Lines in {{ data.uncounted }} new {{ data.uncounted === 1 ? "file" : "files" }} are not counted.</p>
        <p v-if="!data.base" class="quiet">Lanehouse did not make this folder, so only what is not committed shows here.</p>
        <p v-if="data.shared" class="quiet">Other chats use this folder too, so some changes may not be from this one.</p>
        <p v-if="data.list.some(doubtful)" class="quiet">A filter from your git settings applies to some touched files. Lanehouse runs no filter to read, so it cannot say whether they changed.</p>
      </template>
      <button v-if="data?.list.length || kept" ref="reviewButton" class="chats-ghost again" type="button" :disabled="!live"
        @click="emit('review')">Review changes{{ kept ? " · " + kept + (kept === 1 ? " comment" : " comments") : "" }}</button>
      <button v-if="mergeNumber" class="chats-ghost again" type="button" aria-haspopup="dialog" :disabled="merging"
        @click="emit('merge', chat, $event.currentTarget as HTMLElement)">Merge…</button>
      <button v-if="pushLabel" class="chats-ghost again" type="button" aria-haspopup="dialog"
        @click="emit('push', chat, $event.currentTarget as HTMLElement)">{{ pushLabel }}</button>
      <template v-if="data">
        <section v-for="group in groups" :key="group.label" :aria-label="group.label">
          <h4>{{ group.label }}</h4>
          <ul>
            <li v-for="(file, i) in group.files" :key="i">
              <!-- A long name is cut at its start: its end says which file it is. -->
              <button type="button" class="path" dir="rtl" :title="file.path" :disabled="!live" :data-index="data.list.indexOf(file)"
                @click="emit('review', file.path, data.list.indexOf(file), data.pathKeys?.[data.list.indexOf(file)])"><bdi dir="ltr">{{ file.path }}</bdi></button>
              <span v-if="word(file)" class="word">{{ word(file) }}</span>
              <span v-if="file.added || file.deleted" class="counts"><span v-if="file.added" class="added">+{{ file.added }}</span>{{ file.added && file.deleted ? " " : "" }}<span v-if="file.deleted" class="deleted">−{{ file.deleted }}</span></span>
            </li>
          </ul>
        </section>
        <p v-if="left" class="quiet more">and {{ left }} more {{ left === 1 ? "file" : "files" }}</p>
      </template>
    </div>
  </aside>
</template>

<style scoped>
:global(.work-panel) {
  display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0;
  border-inline-start: 1px solid var(--line); background: var(--panel); font: var(--chats-text-label)/1.45 var(--sans);
}
:global(.work-panel > header) {
  display: flex; flex: none; align-items: center; justify-content: space-between; min-height: var(--chats-room-header-height);
  padding: 0 var(--chats-space-8) 0 var(--chats-space-16); border-block-end: 1px solid var(--line);
}
:global(.work-panel > header > h2) { min-width: 0; overflow: hidden; font-size: var(--chats-text-label); font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
h2 span { color: var(--muted); }
:global(.work-panel > header > .icon-button) { display: grid; place-items: center; }
:global(.work-panel > .work-body) { flex: 1; min-height: 0; padding: 14px var(--chats-space-16) var(--chats-space-24); overflow: hidden auto; }
h3 { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; line-height: 1.35; }
.quiet { margin-block-start: 3px; color: var(--muted); overflow-wrap: anywhere; }
.notice { margin-block-start: 6px; color: var(--amber); overflow-wrap: anywhere; }
.more { margin-block-start: var(--chats-space-8); }
.chats-view .again { margin-block-start: var(--chats-space-8); border-color: var(--line-strong); }
section { margin-block-start: var(--chats-space-12); }
h4 { margin-block-end: 2px; color: var(--muted); font-size: var(--chats-text-meta); font-weight: 600; }
ul { margin: 0; padding: 0; list-style: none; }
li { display: flex; align-items: baseline; gap: var(--chats-space-8); min-width: 0; padding-block: 6px; }
.path { flex: 1; min-width: 0; overflow: hidden; text-align: left; text-overflow: ellipsis; white-space: nowrap; padding: 0; }
.path:hover { text-decoration: underline; }
.word { flex: none; color: var(--muted); font-size: var(--chats-text-small); }
.counts { flex: none; font: var(--chats-text-small) var(--mono); }
.added { color: var(--green); }
.deleted { color: var(--red); }
@media (max-width: 900px) {
  :global(.work-panel) { border: 0; }
  /* A touch screen has no tooltip, so a name shows in full. */
  .path { overflow-wrap: anywhere; white-space: normal; }
}
@media (max-width: 700px) {
  :global(.chats-view .work-panel button) { min-width: 40px; min-height: 40px; }
}
</style>
