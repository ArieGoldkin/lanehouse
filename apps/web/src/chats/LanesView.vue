<script setup lang="ts">
import RequestState from "./RequestState.vue";
import { computed, ref, watch } from "vue";
import type { ChatActivity, ChatProfile } from "@lanehouse/contracts";
import AgentIcon from "./AgentIcon.vue";
import AgentMark from "./AgentMark.vue";
import ChatActionMenu from "./ChatActionMenu.vue";
import { arrangeChats, canRemoveWorktree, chatAge, chatStatus, laneDescription, laneDone, laneFromText, laneKind, lanePhrase, laneRowAction,
  type Chat, type ChatProject } from "./model.ts";
import { agentSettings } from "./effort.ts";
import { laneRowActions, type ChatActionId, type ChatActionMenu as ActionsForChat } from "./chat-actions.ts";
import { keepRowFocus } from "./keep-row-focus.ts";
import { guardClick, rowGuard } from "./row-moves.ts";
import { useChangesOf, type Changes } from "./use-changes.ts";
import { workingLabel } from "./working-activity.ts";

// The lead's Lanes view: every open lane of the project as a table, with the sidebar's order and phrases. In a narrow
// room, such as on a phone, the same rows are a list.
const props = defineProps<{
  project: ChatProject; profiles?: readonly ChatProfile[]; actions: ActionsForChat; live?: boolean; changes?: Changes;
  activity?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
  pushLabel?: (chat: Chat) => string | undefined;
}>();
const emit = defineEmits<{
  openChat: [id: string]; answer: [chat: Chat]; action: [id: string, action: ChatActionId]; removeWorktree: [laneId: string];
  push: [chat: Chat, origin: HTMLElement];
}>();

const rows = computed(() => arrangeChats(props.project.lanes).rows.map((chat) => {
  const lane = chat.lane!;
  const activity = props.activity?.get(chat.id);
  const phrase = lanePhrase(chat, activity && props.readActivityNow && workingLabel(activity, props.readActivityNow(), "row"));
  const actions = laneRowActions(props.actions, chat);
  const related = [started(chat), laneFromText(chat), chat.dirtyAtDone && "Files left uncommitted"].filter(Boolean).join(" · ");
  // A touch screen has no tooltip, so there, and in a narrow room, these stand in the row.
  const facts = [lane.role, lane.id.slice(0, 8), agentSettings(chat, props.profiles), chat.branch, `started ${since(lane.startedAt)}`].filter(Boolean);
  return { chat, lane, phrase, actions, related, facts,
    action: laneRowAction(chat, actions.some(({ id, disabledReason }) => id === "close" && !disabledReason)),
    tooltip: [chat.title, phrase, ...facts, related].filter(Boolean).join("\n"),
    description: [laneDescription(lane), ...facts.slice(1), related, chat.commit && `committed ${chat.commit}`].filter(Boolean).join(", ") };
}));
// What each lane changed. A lane that is not read yet shows nothing.
useChangesOf(() => props.changes, () => rows.value.map(({ chat }) => chat), () => !!props.live);
function changesOf(chat: Chat) {
  const answer = props.changes?.answers.get(chat.worktreeId);
  if (answer?.state !== "read") return { text: answer && (answer.state === "gone" ? "folder gone" : "not read") };
  const { files, added, deleted, elsewhere, unchecked } = answer;
  const note = [elsewhere && "not on its branch", unchecked && `${unchecked} not checked`].filter(Boolean).join(", ");
  return files ? { text: `${files} ${files === 1 ? "file" : "files"}`, added, deleted, note } : { text: note || "none" };
}
const ACTION_LABELS = { answer: "Answer", close: "Close…", open: "Open" };

function act({ chat, action }: (typeof rows.value)[number]) {
  if (action === "answer") emit("answer", chat);
  else if (action === "close") emit("action", chat.id, "close");
  else emit("openChat", chat.id);
}

// As in the sidebar: a click meant for the row that was here a moment ago does nothing, and a row that moves keeps the
// keyboard's focus.
const guard = rowGuard();
watch(() => [...rows.value.map(({ chat }) => chat.id), ...props.project.closedLanes.map(({ lane }) => `closed:${lane.id}`)], (ids) => guard.update(ids, ""), { immediate: true, flush: "post" });
const view = ref<HTMLElement>();
keepRowFocus(view);

// The result path is text with a Copy button: Lanehouse never opens the file. "Copied" belongs to the lane and the
// exact path that was copied, so a new result path reads Copy again.
const copied = ref<{ chatId: string; path: string }>();
async function copy(chat: Chat, path: string) {
  try {
    await navigator.clipboard.writeText(path);
    copied.value = { chatId: chat.id, path };
  } catch {
    copied.value = undefined;
  }
}
const isCopied = (chat: Chat, path: string) => copied.value?.chatId === chat.id && copied.value.path === path;

// The open lanes this lane started.
function started({ lanesStarted: count }: Chat) {
  return count ? `started ${count} ${count === 1 ? "lane" : "lanes"}` : "";
}
function since(stamp: string) {
  const age = chatAge(stamp);
  return age === "now" ? "just now" : `${age} ago`;
}
</script>

<template>
  <section ref="view" class="lanes-view" aria-label="Lanes" @click.capture="guardClick(guard, $event)">
    <p v-if="!project.lanes.length && !project.closedLanes.length" class="lanes-empty">No lanes yet.</p>
    <!-- The panel starts with a heading one level under the room's h2, and Closed sits at the same level. -->
    <h3 v-if="rows.length" class="lanes-heading">Open</h3>
    <!-- The roles are written out: a table that is laid out as a list loses its own. -->
    <table v-if="rows.length" class="lanes-table" role="table" aria-label="Open lanes">
      <thead role="rowgroup">
        <tr role="row">
          <th role="columnheader" scope="col">Lane</th><th role="columnheader" scope="col">Waits on</th>
          <th role="columnheader" scope="col" class="lane-changes">Changes</th>
          <th role="columnheader" scope="col">Agent</th><th role="columnheader" scope="col"><span class="sr-only">Action</span></th>
        </tr>
      </thead>
      <tbody role="rowgroup">
        <tr v-for="row in rows" :key="row.chat.id" role="row" :class="{ 'lane-child': row.chat.laneFrom && !row.chat.laneFrom.closed }"
          :data-place="row.chat.id" data-lane-row>
          <td role="cell" class="lane-name">
            <ChatActionMenu :title="row.chat.title" :actions="row.actions" context-only @choose="emit('action', row.chat.id, $event)">
              <button class="lane-open" type="button" :aria-label="`Open lane ${row.chat.title} ${row.lane.id.slice(0, 8)}`"
                :aria-description="row.description" :title="row.tooltip" @click="emit('openChat', row.chat.id)">
                <span class="lane-title">{{ row.chat.title }}</span>
              </button>
            </ChatActionMenu>
            <span v-if="row.related" class="lane-related">{{ row.related }}</span>
          </td>
          <td role="cell" class="lane-waits">
            <span class="lane-state"><AgentMark :status="chatStatus(row.chat).group" :done="chatStatus(row.chat).group === 'idle' && laneDone(row.lane)" /><span class="lane-phrase">{{ row.phrase }}</span></span>
            <RequestState :lane-id="row.lane.id" />
            <p v-if="row.chat.commit" class="lane-result" data-lane-commit><span>Committed</span> <code>{{ row.chat.commit }}</code></p>
            <p v-if="row.lane.report?.resultPath" class="lane-result">
              <span>Result</span> <code :title="row.lane.report.resultPath">{{ row.lane.report.resultPath }}</code>
              <button class="chats-ghost" type="button" :aria-label="`Copy the result path of lane ${row.lane.id.slice(0, 8)}`"
                @click="copy(row.chat, row.lane.report.resultPath)">{{ isCopied(row.chat, row.lane.report.resultPath) ? "Copied" : "Copy" }}</button>
            </p>
          </td>
          <td role="cell" class="lane-changes">
            <template v-for="(changed, i) in [changesOf(row.chat)]" :key="i">
              <span :class="{ 'lane-unchanged': changed.added === undefined }">{{ changed.text }}</span>
              <template v-if="changed.added !== undefined">{{ " " }}<span class="added">+{{ changed.added }}</span> <span class="deleted">−{{ changed.deleted }}</span></template>
              <span v-if="changed.note" class="lane-unchanged lane-note">{{ " " + changed.note }}</span>
            </template>
          </td>
          <td role="cell" class="lane-agent">
            <AgentIcon :agent="laneKind(row.lane)" /> {{ laneKind(row.lane) }}<span class="lane-facts">{{ row.facts.map((fact) => ` · ${fact}`).join("") }}</span>
          </td>
          <td role="cell" class="lane-actions">
            <div>
              <button class="lane-action" type="button" :disabled="row.action === 'answer' && !live"
                :aria-label="`${ACTION_LABELS[row.action]} ${row.chat.title}`" @click="act(row)">{{ ACTION_LABELS[row.action] }}</button>
              <button v-if="pushLabel?.(row.chat)" class="lane-action" type="button" aria-haspopup="dialog"
                @click="emit('push', row.chat, $event.currentTarget as HTMLElement)">{{ pushLabel(row.chat) }}</button>
              <ChatActionMenu :title="row.chat.title" :actions="row.actions" @choose="emit('action', row.chat.id, $event)" />
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <!-- The closed lanes the server still sends, newest first. Remove worktree is offered only where it can
         work (a folder Lanehouse made, there or found gone), and waits while an open chat uses the same folder. -->
    <template v-if="project.closedLanes.length">
      <h3 class="lanes-heading">Closed</h3>
      <ul class="closed-list">
        <li v-for="{ lane, worktree, inUse } in project.closedLanes" :key="lane.id" class="closed-lane" :data-place="`closed:${lane.id}`" data-closed-lane>
          <span class="lane-head">
            <span class="lane-title">{{ lane.title }}</span>
            <span class="lane-id">{{ lane.id.slice(0, 8) }}</span>
            <time v-if="lane.closedAt" :datetime="lane.closedAt">{{ chatAge(lane.closedAt) }}</time>
          </span>
          <RequestState :lane-id="lane.id" />
          <dl v-if="worktree" class="closed-facts">
            <dt>Branch</dt><dd><code class="closed-branch">{{ worktree.branch }}</code></dd>
            <dt>Folder</dt><dd><code class="closed-folder">{{ worktree.checkout ?? worktree.root }}</code></dd>
          </dl>
          <p v-if="worktree && canRemoveWorktree(worktree)" class="closed-actions">
            <button class="chats-ghost" type="button" data-remove-lane-worktree :disabled="inUse"
              :aria-describedby="inUse ? `in-use-${lane.id}` : undefined" @click="emit('removeWorktree', lane.id)">Remove worktree…</button>
            <span v-if="inUse" :id="`in-use-${lane.id}`" class="closed-in-use">In use by an open chat</span>
          </p>
        </li>
      </ul>
    </template>
  </section>
</template>

<style scoped>
.lanes-view {
  display: grid; gap: var(--chats-space-8); align-content: start; justify-content: center; grid-template-columns: minmax(0, 980px);
  min-height: 0; overflow: auto; padding: 12px 24px 30px; container-type: inline-size;
}
.lanes-empty { margin: 0; color: var(--muted); }
.lanes-heading { margin: 0; color: var(--muted); font: 600 11px/1.25 var(--sans); }
.lanes-table { width: 100%; border-collapse: collapse; font: var(--chats-text-label)/1.4 var(--sans); }
th { padding: 6px 10px; border-block-end: 1px solid var(--line); color: var(--muted); font-weight: 500; text-align: start; }
td { height: 53px; padding: 9px 10px; border-block-end: 1px solid var(--line); vertical-align: middle; }
/* The lane's name covers its row, so a click anywhere opens it; the row's other controls stand above that. */
[data-lane-row] { position: relative; }
[data-lane-row]:is(:hover, :has(:focus-visible)) td { background: var(--hover); }
.lane-name { width: 32%; }
/* A lane another lane started is one step in, under it. */
.lane-child .lane-name { padding-inline-start: 38px; }
.lane-open { max-width: 100%; color: var(--text); font: 500 var(--chats-text-label)/1.4 var(--sans); text-align: start; cursor: pointer; }
.lane-open::after { content: ""; position: absolute; inset: 0; }
.lane-title, .lane-phrase, .lane-related { overflow-wrap: anywhere; }
.lane-related { display: block; color: var(--muted); font-size: var(--chats-text-small); }
.lane-state { display: flex; align-items: flex-start; gap: var(--chats-space-8); }
.lane-state :deep(.agent-mark) { margin-block-start: 1px; }
.lane-waits :deep(.request-state) { display: block; margin-inline-start: 24px; }
.lane-changes { white-space: nowrap; }
td.lane-changes { font: var(--chats-text-small) var(--mono); }
.added { color: var(--green); }
.deleted { color: var(--red); }
.lane-unchanged { color: var(--muted); }
.lane-note { display: block; }
.lane-agent { color: var(--muted); white-space: nowrap; }
.lane-agent :deep(.agent-icon) { vertical-align: -2px; }
.lane-facts { display: none; }
.lane-actions > div { display: flex; align-items: center; justify-content: flex-end; gap: var(--chats-space-4); }
.lane-action, .lane-result :is(code, button), .lane-actions :deep(.chat-action-trigger),
.lane-waits :deep(.request-state a) { position: relative; z-index: 1; }
.lane-action {
  min-height: 34px; padding: 0 13px; border: 1px solid var(--line-strong); border-radius: var(--chats-radius-surface);
  background: var(--bg); font: 500 var(--chats-text-label) var(--sans); white-space: nowrap; cursor: pointer;
}
.lane-action:not(:disabled):hover { background: var(--active); }
.lane-action:disabled { opacity: 0.55; cursor: default; }
.lane-result { display: flex; align-items: center; gap: var(--chats-space-8); min-width: 0; margin: 2px 0 0 24px; font-size: var(--chats-text-small); }
.lane-result > span { flex: none; color: var(--muted); }
.lane-result code { min-width: 0; color: var(--muted); font-family: var(--mono); font-size: var(--chats-text-small); overflow-wrap: anywhere; }
.lane-result button { flex: none; }

.closed-list { display: grid; gap: var(--chats-space-8); margin: 0; padding: 0; list-style: none; }
.closed-lane { display: grid; gap: 4px; min-width: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--chats-radius-surface); }
.lane-head { display: flex; flex-wrap: wrap; align-items: center; gap: 2px var(--chats-space-8); min-width: 0; }
.lane-head .lane-title { font-weight: 500; }
.lane-id { color: var(--muted); font: var(--chats-text-small) var(--mono); }
.lane-head time { margin-inline-start: auto; color: var(--muted); font-size: var(--chats-text-small); }
.closed-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px var(--chats-space-8); margin: 0; font-size: var(--chats-text-small); }
.closed-facts dt { color: var(--muted); }
.closed-facts dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
.closed-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--chats-space-8); margin: 0; }
.closed-in-use { color: var(--muted); font-size: var(--chats-text-small); }

/* A touch screen has no tooltip, also where it is wide enough for the table. 900 px: the app's phone layout. */
@media (max-width: 900px), (hover: none) {
  .lane-agent { overflow-wrap: anywhere; white-space: normal; }
  .lane-facts { display: inline; }
}
/* A phone, or a narrow side of a split: each row is a block of its name, what it waits on, and its facts. */
@container (max-width: 640px) {
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .lanes-table, tbody { display: block; }
  [data-lane-row] {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px var(--chats-space-8); padding: 11px 4px; border-block-end: 1px solid var(--line);
  }
  [data-lane-row]:is(:hover, :has(:focus-visible)) { background: var(--hover); }
  [data-lane-row] td, .lane-child .lane-name { display: block; width: auto; min-width: 0; height: auto; padding: 0; border: 0; }
  .lane-name, .lane-waits, .lane-agent { grid-column: 1; }
  [data-lane-row] td.lane-changes { display: none; }
  .lane-actions { grid-area: 1 / 2 / span 3; align-self: center; }
  .lane-actions > div:has([aria-haspopup="dialog"]) { max-width: 10rem; flex-wrap: wrap; }
  [data-lane-row].lane-child { margin-inline-start: 28px; }
  .lane-agent { font-size: var(--chats-text-small); overflow-wrap: anywhere; white-space: normal; }
  .lane-facts { display: inline; }
}
@media (max-width: 700px) {
  .lanes-view { padding: 10px 16px 24px; }
  .lane-action, .lane-result button, .closed-actions button { min-height: 40px; }
}
</style>
