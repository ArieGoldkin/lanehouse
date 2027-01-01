<script setup lang="ts">
import { computed, nextTick, onUnmounted, reactive, ref, shallowRef, watch } from "vue";
import type { ReviewResult, ReviewViewMode, WorktreeChanges } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";
import { MAX_DRAFT, storeDraftText, type Draft } from "./conversation.ts";
import { appendReview, readReviewDraft, readReviewFile, reviewCaption, reviewDraftKey, sameReviewLine, storeReviewDraft,
  type ReviewAnchor, type ReviewComment, type ReviewFile, type ReviewLine } from "./diff.ts";

const props = defineProps<{
  runtime: Pick<ClientRuntime, "readReview">; worktreeId: string; chatId: string; lane: string; shared?: boolean; path?: string; pathKey?: string;
  refresh?: WorktreeChanges; live: boolean; draft?: Draft; draftAgentId?: string; canDraft?: boolean; pending?: "approval" | "question";
}>();
const emit = defineEmits<{ back: []; draft: []; pending: [] }>();
const mode = ref<ReviewViewMode>(props.shared ? "uncommitted" : "branch");
type Inventory = Extract<ReviewResult, { state: "list" }>;
const snapshot = shallowRef<Inventory>();
const opened = ref(0);
const phoneFile = ref(!!props.path);
const moved = ref(false);
const problem = ref("");
const files = reactive(new Map<number, ReviewFile>());
const waiting = new Set<number>();
const stack = ref<HTMLElement>();
const list = ref<HTMLElement>();
const back = ref<HTMLButtonElement>();
defineExpose({ focusStart: () => back.value?.focus({ preventScroll: true }) });

const notesKey = reviewDraftKey(props.chatId, props.worktreeId);
const saved = readReviewDraft(notesKey);
const comments = ref<ReviewComment[]>(saved.comments);
const editor = ref<ReviewComment | undefined>(saved.editor);
const storageError = ref(false);
watch([comments, editor], () => storeReviewDraft(notesKey, { comments: comments.value, editor: editor.value }), { deep: true, flush: "sync" });
const combined = computed(() => props.draft && appendReview(props.draft, comments.value));
const tooLong = computed(() => props.draft && comments.value.length && !appendReview({ text: props.draft.text }, comments.value));
const perFile = computed(() => {
  const groups = new Map<string, ReviewComment[]>();
  for (const comment of comments.value) {
    if (comment.view !== mode.value) continue;
    const key = comment.pathKey;
    const notes = groups.get(key) ?? [];
    notes.push(comment);
    groups.set(key, notes);
  }
  return groups;
});
type FileRow = Inventory["list"][number];
const sameFile = (note: ReviewComment, row: FileRow) => note.pathKey === row.pathKey;
const otherNotes = computed(() => comments.value.filter((note) => note.view !== mode.value ||
  !snapshot.value?.list.some((file) => sameFile(note, file))));

let revision = 0;
let readList: "replace" | "check" | undefined;
let running = false;
let disposed = false;
let openingPath = props.path ?? saved.editor?.path;
let openingKey = props.path ? props.pathKey : saved.editor?.pathKey;
const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries) => {
  for (const entry of entries) if (entry.isIntersecting) want(Number((entry.target as HTMLElement).dataset.reviewIndex));
}) : undefined;

function want(index: number) {
  if (!snapshot.value?.list[index] || files.has(index)) return;
  waiting.add(index);
  void read();
}

function requestList(replace: boolean) {
  if (replace) {
    revision++;
    waiting.clear();
    readList = "replace";
    problem.value = "";
  } else readList ??= snapshot.value ? "check" : "replace";
  void read();
}

// List checks and pages take turns. A visible patch belongs to the snapshot until the reader replaces it.
async function read() {
  if (running || disposed || !props.live) return;
  running = true;
  try {
    while (props.live && !disposed && (readList || waiting.size)) {
      const request = readList;
      const version = revision;
      readList = undefined;
      if (request) {
        const answer = await props.runtime.readReview(props.worktreeId, mode.value);
        if (version === revision && !disposed) acceptList(answer, request === "replace");
        continue;
      }
      const index = waiting.has(opened.value) ? opened.value : waiting.values().next().value!;
      waiting.delete(index);
      const current = snapshot.value;
      const file = current?.list[index];
      if (!current || !file || files.has(index)) continue;
      const answer = file.protected ? { state: "protected" as const } : await readReviewFile(async (offset) => {
        if (version !== revision || disposed) return;
        return props.runtime.readReview(props.worktreeId, mode.value, { inventory: current.inventory, index, offset });
      });
      if (version !== revision || disposed) continue;
      files.set(index, answer);
      if (answer.state === "stale") moved.value = true;
    }
  } finally { running = false; }
}

function acceptList(answer: ReviewResult | undefined, replace: boolean) {
  if (answer?.state !== "list") {
    if (replace) problem.value = answer?.state === "gone" ? "The folder is gone." : "Changes could not be read.";
    else if (answer?.state === "gone") moved.value = true;
    return;
  }
  if (!replace) {
    if (answer.inventory !== snapshot.value?.inventory) moved.value = true;
    return;
  }
  const previous = snapshot.value?.list[opened.value];
  const selected = openingPath ?? previous?.path;
  const key = openingKey ?? previous?.pathKey;
  const matches = answer.list.flatMap(({ path }, index) => path === selected ? [index] : []);
  const sameKey = key ? answer.list.findIndex(({ pathKey }) => pathKey === key) : -1;
  const selectedIndex = key ? sameKey : matches.length === 1 ? matches[0]! : -1;
  if (openingPath && selectedIndex < 0) phoneFile.value = false;
  openingPath = undefined;
  openingKey = undefined;
  opened.value = Math.max(selectedIndex, 0);
  moved.value = false;
  problem.value = "";
  files.clear();
  waiting.clear();
  snapshot.value = answer;
  want(opened.value);
  void nextTick(() => {
    observer?.disconnect();
    for (const section of stack.value?.querySelectorAll("[data-review-index]") ?? []) observer?.observe(section);
    if (opened.value || phoneFile.value) revealFile(opened.value);
  });
}

watch(() => props.live, (live) => { if (live) requestList(!snapshot.value); }, { immediate: true });
watch(() => props.refresh, () => requestList(false));
onUnmounted(() => { disposed = true; observer?.disconnect(); });

function selectMode(view: ReviewViewMode) {
  if (mode.value === view) return;
  mode.value = view;
  snapshot.value = undefined;
  requestList(true);
}
function revealFile(index: number, focus = false) {
  const section = stack.value?.querySelector<HTMLElement>(`[data-review-index="${index}"]`);
  section?.scrollIntoView({ block: "start", inline: "nearest" });
  if (focus) section?.querySelector<HTMLElement>("h3")?.focus({ preventScroll: true });
}
async function selectFile(index: number) {
  opened.value = index;
  phoneFile.value = true;
  want(index);
  await nextTick();
  revealFile(index, window.matchMedia("(max-width: 700px)").matches);
}
function nextFile(event: KeyboardEvent) {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  event.preventDefault();
  const next = opened.value + (event.key === "ArrowDown" ? 1 : -1);
  if (!snapshot.value?.list[next]) return;
  void selectFile(next);
  list.value?.querySelector<HTMLElement>(`[data-file-button="${next}"]`)?.focus();
}
async function fileList() {
  phoneFile.value = false;
  await nextTick();
  list.value?.querySelector<HTMLElement>(`[data-file-button="${opened.value}"]`)?.focus();
}
function rows(index: number) {
  const file = files.get(index);
  return file?.state === "ready" ? file.rows : [];
}
function fileHash(index: number) {
  const file = files.get(index);
  return file?.state === "ready" ? file.hash : undefined;
}
const notesFor = (file: FileRow) => perFile.value.get(file.pathKey);
const notesAt = (file: FileRow, index: number, line: ReviewLine) => notesFor(file)?.filter((note) => sameReviewLine(note, line, fileHash(index)));
const editingAt = (file: FileRow, index: number, line: ReviewLine) => editor.value?.view === mode.value && sameFile(editor.value, file)
  && sameReviewLine(editor.value, line, fileHash(index));
const lineNumber = (line: ReviewLine) => line.line ?? line.old!;
function staleNotes(file: FileRow, index: number) {
  if (!files.has(index)) return [];
  return notesFor(file)?.filter((note) => !rows(index).some((line) => sameReviewLine(note, line, fileHash(index)))) ?? [];
}
let trigger: HTMLElement | undefined;
function startNote(file: FileRow, index: number, line: ReviewLine, event: MouseEvent) {
  const patchHash = fileHash(index);
  if (patchHash && !editor.value?.text.trim()) {
    const anchor: ReviewAnchor = { view: mode.value, path: file.path, pathKey: file.pathKey,
      side: line.line === undefined ? "old" : "new", number: lineNumber(line), quote: line.text,
      patchHash };
    editor.value = { ...anchor, text: "" };
    trigger = event.currentTarget as HTMLElement;
  }
  void nextTick(() => stack.value?.closest(".review")?.querySelector<HTMLTextAreaElement>(".review-editor textarea")?.focus());
}
function addNote() {
  if (!editor.value?.text.trim()) return;
  comments.value.push({ ...editor.value, text: editor.value.text.trim() });
  closeEditor();
}
function closeEditor() {
  editor.value = undefined;
  trigger?.focus({ preventScroll: true });
  trigger = undefined;
}
function sendToDraft() {
  const { draft, draftAgentId } = props;
  const text = draft && appendReview(draft, comments.value);
  if (!props.canDraft || !draft || !text) return;
  if (draftAgentId && !storeDraftText(draftAgentId, text)) { storageError.value = true; return; }
  draft.text = text;
  comments.value = [];
  emit("draft");
}
const editorIsAttached = computed(() => {
  if (!editor.value) return false;
  const note = editor.value;
  const index = snapshot.value?.list.findIndex((file) => sameFile(note, file)) ?? -1;
  const file = snapshot.value?.list[index];
  return !!file && (!files.has(index) || rows(index).some((line) => editingAt(file, index, line)));
});
</script>

<template>
  <section class="review" aria-label="Review" @keydown.esc.stop.prevent="emit('back')">
    <header class="review-head">
      <button ref="back" type="button" class="chats-ghost" @click="emit('back')">‹ Chat</button>
      <h2>{{ lane }}</h2>
      <div class="review-modes" role="group" aria-label="Which changes">
        <button v-if="!shared" type="button" class="chats-ghost" :aria-pressed="mode === 'branch'" @click="selectMode('branch')">Whole branch</button>
        <button type="button" class="chats-ghost" :aria-pressed="mode === 'uncommitted'" @click="selectMode('uncommitted')">Not committed</button>
      </div>
    </header>
    <div v-if="moved || pending || problem" class="review-status" role="status">
      <button v-if="pending" class="chats-ghost" type="button" @click="emit('pending')">{{ pending === 'approval' ? "Approval needed" : "Question waiting" }} · Open chat</button>
      <span v-if="moved">Changes moved on</span>
      <span v-if="problem">{{ problem }}</span>
      <button v-if="moved || problem" type="button" class="chats-ghost" :disabled="!live" @click="requestList(true)">Read again</button>
    </div>
    <p v-if="!snapshot && !problem" class="review-empty" role="status">{{ live ? "Reading changes…" : "Waiting for the connection…" }}</p>
    <div v-if="snapshot || otherNotes.length || editor" class="review-body"
      :class="{ 'show-file': phoneFile || !snapshot?.list.length, 'no-files': !snapshot?.list.length }">
      <nav v-if="snapshot?.list.length" ref="list" class="review-files" aria-label="Files" @keydown="nextFile">
        <button v-for="(file, index) in snapshot.list" :key="index" type="button" class="chats-ghost" :title="file.path"
          :aria-current="opened === index ? 'true' : undefined" :data-file-button="index" @click="selectFile(index)">
          <span class="file-name" dir="rtl"><bdi>{{ file.path.split('/').at(-1) }}</bdi></span>
          <span v-if="file.protected" class="muted">not shown</span>
          <span v-else class="counts"><span v-if="file.added !== undefined" class="green">+{{ file.added }}</span>
            <span v-if="file.deleted !== undefined" class="red">−{{ file.deleted }}</span></span>
        </button>
        <p v-if="snapshot.more" class="muted">More files in Changes.</p>
      </nav>
      <div ref="stack" class="review-stack" aria-label="Diff">
        <button v-if="snapshot?.list.length" type="button" class="chats-ghost phone-files" @click="fileList">‹ Files</button>
        <p v-if="snapshot && !snapshot.list.length" class="review-empty">No changes.</p>
        <section v-for="(file, index) in snapshot?.list" :key="index" class="review-file" :data-review-index="index">
          <h3 tabindex="-1">
            <bdi>{{ file.path }}</bdi>
            <span v-if="!file.protected" class="counts"><span v-if="file.added !== undefined" class="green">+{{ file.added }}</span>
              <span v-if="file.deleted !== undefined" class="red">−{{ file.deleted }}</span></span>
          </h3>
          <p v-if="reviewCaption(file, files.get(index))" class="file-caption">{{ reviewCaption(file, files.get(index)) }}</p>
          <template v-for="(line, offset) in rows(index)" :key="offset">
            <div class="review-line" :class="line.kind">
              <span class="number">{{ line.line ?? line.old }}</span>
              <button v-if="line.line !== undefined || line.old !== undefined" type="button" class="line-plus"
                :aria-label="`Comment on line ${lineNumber(line)}`" @click="startNote(file, index, line, $event)">+</button>
              <span v-else aria-hidden="true"></span>
              <code>{{ line.text }}</code>
            </div>
            <div v-for="note in notesAt(file, index, line)" :key="comments.indexOf(note)" class="review-note">
              <b>You</b> · not sent yet<p>{{ note.text }}</p>
            </div>
            <div v-if="editor && editingAt(file, index, line)" class="review-note review-editor">
              <textarea v-model="editor.text" aria-label="Your comment" placeholder="What should change here?" rows="2" />
              <button type="button" class="solid" :disabled="!editor.text.trim()" @click="addNote">Add comment</button>
              <button type="button" class="chats-ghost" @click="closeEditor">Cancel</button>
            </div>
          </template>
          <div v-for="note in staleNotes(file, index)" :key="comments.indexOf(note)" class="review-note">
            <b>You</b> · not sent yet · File changed
            <p><code>{{ note.quote }}</code></p><p>{{ note.text }}</p>
          </div>
        </section>
        <div v-for="note in otherNotes" :key="comments.indexOf(note)" class="review-note detached">
          <bdi>{{ note.path }}</bdi> · not sent yet · {{ note.view !== mode ? "Other view" : "File changed" }}
          <p><code>{{ note.quote }}</code></p><p>{{ note.text }}</p>
        </div>
        <div v-if="editor && !editorIsAttached" class="review-note review-editor detached">
          <bdi>{{ editor.path }}</bdi> · {{ editor.view !== mode ? "Other view" : "File changed" }}
          <textarea v-model="editor.text" aria-label="Your comment" rows="2" />
          <button type="button" class="solid" :disabled="!editor.text.trim()" @click="addNote">Add comment</button>
          <button type="button" class="chats-ghost" @click="closeEditor">Cancel</button>
        </div>
      </div>
    </div>
    <footer v-if="comments.length" class="review-send">
      <span>{{ comments.length }} {{ comments.length === 1 ? "comment" : "comments" }}</span>
      <span v-if="tooLong" role="status">This draft would exceed the {{ MAX_DRAFT.toLocaleString('en-US') }}-character message limit.</span>
      <span v-else-if="storageError" role="status">The message draft could not be saved.</span>
      <span v-else-if="!canDraft || !combined" role="status">The message box is unavailable.</span>
      <button type="button" class="chats-ghost" @click="comments = []; storageError = false">Discard</button>
      <button type="button" class="solid" :disabled="!canDraft || !combined" @click="sendToDraft">Send to {{ lane }}</button>
    </footer>
  </section>
</template>

<style scoped>
.review { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; background: var(--bg); }
:global(.chat-split > .review) { grid-row: header / -1; }
.review-head, .review-status, .review-send { display: flex; flex: none; align-items: center; flex-wrap: wrap; gap: var(--chats-space-8);
  padding: var(--chats-space-8) var(--chats-space-16); border-bottom: 1px solid var(--line); }
.review-head h2 { flex: 1; min-width: 0; font-size: var(--chats-text-title); overflow-wrap: anywhere; }
.review-modes { display: flex; gap: var(--chats-space-4); border: 1px solid var(--line); border-radius: var(--chats-radius-control); }
.review-modes > [aria-pressed="true"] { border-color: var(--selected-line); background: var(--selected); color: var(--text); font-weight: 600; }
.review-files > [aria-current="true"] { border-color: var(--selected-line); background: var(--selected); color: var(--text); }
.review-status, .review-empty, .file-caption, .muted, .review-send { color: var(--muted); font-size: var(--chats-text-small); }
.review-empty { margin: var(--chats-space-16); }
.review-body { display: grid; grid-template-columns: minmax(8rem, 23%) minmax(0, 1fr); flex: 1; min-height: 0; }
.review-body.no-files { grid-template-columns: minmax(0, 1fr); }
.review-files, .review-stack { min-height: 0; min-width: 0; overflow: auto; }
.review-files { display: flex; flex-direction: column; gap: var(--chats-space-4); padding: var(--chats-space-8); border-inline-end: 1px solid var(--line); }
.review-files button { display: flex; flex: none; justify-content: space-between; align-items: center; gap: var(--chats-space-4); text-align: start; }
.file-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.counts { display: inline-flex; gap: var(--chats-space-8); font: var(--chats-text-small) var(--mono); white-space: nowrap; }
.green { color: var(--green); }
.red { color: var(--red); }
.review-file h3 { display: flex; align-items: baseline; justify-content: space-between; gap: var(--chats-space-8); margin: 0;
  padding: var(--chats-space-8) var(--chats-space-12); border-block: 1px solid var(--line); background: var(--panel); font: var(--chats-text-small) var(--mono); overflow-wrap: anywhere; }
.file-caption { padding: var(--chats-space-8) var(--chats-space-12); min-height: 2.5rem; }
.review-line { display: grid; grid-template-columns: 3em 2em minmax(0, 1fr); align-items: start; font: var(--chats-text-small)/1.7 var(--mono); }
.review-line .number { text-align: end; color: var(--muted); }
.review-line code { min-width: 0; padding-inline-end: var(--chats-space-8); white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; unicode-bidi: isolate; }
.review-line code, .review-note code { tab-size: 4; }
.review-line.hunk, .review-line.notice { color: var(--muted); background: var(--panel); }
.review-line.added { background: color-mix(in srgb, var(--green) 16%, var(--bg)); }
.review-line.deleted { background: color-mix(in srgb, var(--red) 16%, var(--bg)); }
.line-plus { opacity: 0; justify-self: center; line-height: 1.25; padding: 0 var(--chats-space-4); border-radius: var(--chats-radius-control); background: var(--accent); color: var(--on-accent); }
.review-line:hover .line-plus, .line-plus:focus-visible { opacity: 1; }
.review-line .line-plus:focus-visible { outline: 2px solid var(--accent-foreground); outline-offset: 1px; }
.review-note { margin: var(--chats-space-4) var(--chats-space-12) var(--chats-space-4) 3.75rem; padding: var(--chats-space-8);
  border: 1px solid var(--line); border-radius: var(--chats-radius-control); background: var(--panel); color: var(--muted); font-size: var(--chats-text-small); overflow-wrap: anywhere; }
.review-note p { margin: var(--chats-space-4) 0 0; color: var(--text); white-space: pre-wrap; }
.review-editor textarea { display: block; width: 100%; min-height: 3rem; margin-bottom: var(--chats-space-4); padding: var(--chats-space-4);
  border: 1px solid var(--field); border-radius: var(--chats-radius-control); color: var(--text); background: var(--bg); resize: vertical; }
.review-note.detached { margin-inline: var(--chats-space-12); }
.review-send { justify-content: end; border-top: 1px solid var(--line); border-bottom: 0; }
.review-send > span:first-child { margin-inline-end: auto; }
.review .phone-files { display: none; }
@media (hover: none) { .line-plus { opacity: 1; } }
@media (max-width: 700px) {
  .review-body { display: flex; flex-direction: column; }
  .review-files, .review-stack { flex: 1; }
  .review-modes { max-width: 100%; }
  .review-body:not(.show-file) .review-stack, .review-body.show-file .review-files { display: none; }
  .review .phone-files { display: inline-flex; position: sticky; top: 0; z-index: 1; background: var(--panel); }
  .review-file { scroll-margin-top: 2rem; }
  .review-note { margin-inline-start: var(--chats-space-12); }
  .line-plus { opacity: 1; }
}
</style>
