<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { cleanChatTitle, type ChatPermissionMode, type ChatProfile, type ErrorCode } from "@lanehouse/contracts";
import type { ChatWhere } from "./conversation.ts";
import type { GitProbe } from "../runtime.ts";
import { chatModeChoices, FULL_ACCESS_DESCRIPTION, projectChatMode, readPreference, writePreference } from "./preferences.ts";

const props = defineProps<{
  initialFolder: string;
  // New worktree… in the + menu opens the dialog with it picked.
  initialWhere?: ChatWhere;
  // The chat agents offered, and the one the + menu picked; the dialog starts a chat with the chosen one.
  profiles?: readonly ChatProfile[];
  initialProfile?: string;
  folders: readonly { root: string; label: string }[];
  folderWasDisclosed(root: string): boolean;
  canStart: boolean;
  busy: boolean;
  problem?: { message: string; code?: ErrorCode; field?: "name"; detail?: string };
  readinessMessage?: string;
  // read-only git probe for the Where row. Without it the row offers no worktree check.
  probe?: (root: string) => Promise<GitProbe | undefined>;
}>();
const emit = defineEmits<{ start: [root: string, name?: string, where?: ChatWhere, profile?: string, mode?: ChatPermissionMode, remember?: boolean];
  dismiss: []; edit: [] }>();
const agent = ref(props.initialProfile ?? "conversation");
const dialog = ref<HTMLDialogElement>();
const folderInput = ref<HTMLInputElement>();
const nameInput = ref<HTMLInputElement>();
const folder = ref(props.initialFolder);
const name = ref("");
const pathError = ref("");
const access = ref<ChatPermissionMode>();
const checkingFolder = ref(false);
let pressedBackdrop = false;
const PROBE_DELAY_MS = 250;
const root = computed(() => {
  const path = folder.value;
  return path === props.initialFolder || props.folders.some((choice) => choice.root === path) ? path : path.trim();
});
const showTrustNotice = computed(() => !props.folderWasDisclosed(root.value));
const folderProblem = computed(() => pathError.value || (props.problem?.code === "NOT_FOUND" ||
  props.problem?.code === "FORBIDDEN" ? props.problem.message : undefined));
const nameInvalid = computed(() => props.problem?.field === "name");

// The last Where choice is remembered per folder, in this browser only.
function savedWhere(): Record<string, ChatWhere> {
  try {
    const saved = JSON.parse(readPreference("where") ?? "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch { return {}; }
}
function rememberWhere(path: string, choice: ChatWhere) {
  const saved = savedWhere();
  delete saved[path];
  if (choice === "new_worktree") saved[path] = choice;
  writePreference("where", JSON.stringify(Object.fromEntries(Object.entries(saved).slice(-50))));
}
const where = ref<ChatWhere>(props.initialWhere ?? (savedWhere()[root.value] === "new_worktree" ? "new_worktree" : "local"));
// A choice made for this chat, here or by New worktree… in the + menu, stays when the folder changes; a folder's saved
// choice applies only until then.
const wherePicked = ref(props.initialWhere !== undefined);
watch(root, (path) => { if (!wherePicked.value) where.value = savedWhere()[path] === "new_worktree" ? "new_worktree" : "local"; });
// The probe answer for the folder shown now; a slow answer for an earlier folder is ignored.
const probed = ref<{ root: string; result: GitProbe }>();
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let probeSeq = 0;
function probeFolder(path: string) {
  clearTimeout(probeTimer);
  const seq = ++probeSeq;
  if (!props.probe || !path.startsWith("/")) return;
  probeTimer = setTimeout(() => {
    void props.probe?.(path).then((result) => {
      if (seq === probeSeq && result) probed.value = { root: path, result };
    }).catch(() => undefined);
  }, PROBE_DELAY_MS);
}
watch(root, probeFolder, { immediate: true });
onBeforeUnmount(() => clearTimeout(probeTimer));
const probe = computed(() => probed.value?.root === root.value ? probed.value.result : undefined);
const canonical = computed(() => probe.value?.root ?? props.folders.find((choice) => choice.root === root.value)?.root);
const chosenAccess = computed(() => access.value ?? (canonical.value ? projectChatMode(canonical.value, agent.value === "codex-chat") : "bypass"));
const notRepo = computed(() => probe.value?.state === "not_repo");
const baseLine = computed(() => {
  const found = probe.value;
  if (found?.state === "repo") return `from ${found.ref === "HEAD" ? "detached HEAD" : found.ref} @ ${found.commit}`;
});
const startLabel = computed(() => checkingFolder.value ? "Checking folder…"
  : props.busy && where.value === "new_worktree" && !notRepo.value ? "Creating worktree…" : "Start chat");

onMounted(() => {
  dialog.value?.showModal();
  (props.initialFolder ? nameInput.value : folderInput.value)?.focus({ preventScroll: true });
});

function focusFolder() { folderInput.value?.focus({ preventScroll: true }); }
function focusName() { nameInput.value?.focus({ preventScroll: true }); }
defineExpose({ focusFolder, focusName });

function isBackdrop(event: MouseEvent) {
  if (!dialog.value || event.target !== dialog.value) return false;
  // A drag can retarget its click to the dialog even when the pointer is inside.
  const { left, right, top, bottom } = dialog.value.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}

function notePointerDown(event: PointerEvent) {
  pressedBackdrop = isBackdrop(event);
}

function dismissFromBackdrop(event: MouseEvent) {
  const dismiss = pressedBackdrop && isBackdrop(event);
  pressedBackdrop = false;
  if (dismiss) emit("dismiss");
}

function editFolder() {
  pathError.value = "";
  emit("edit");
}

async function submit() {
  if (!props.canStart || checkingFolder.value) return;
  if (!root.value.startsWith("/")) {
    pathError.value = "Enter an absolute project folder path.";
    focusFolder();
    return;
  }
  const typed = root.value;
  const shown = chosenAccess.value;
  if (!canonical.value && !probe.value && !access.value && props.probe) {
    clearTimeout(probeTimer);
    checkingFolder.value = true;
    const result = await props.probe(typed).catch(() => undefined).finally(() => { checkingFolder.value = false; });
    if (typed !== root.value || !dialog.value?.isConnected || !props.canStart) return;
    if (result) probed.value = { root: typed, result };
    if (chosenAccess.value !== shown) {
      dialog.value.querySelector<HTMLElement>("#new-chat-mode")?.focus();
      return;
    }
  }
  // A folder that is not a git repository only offers Local; its remembered choice is kept for later.
  if (!notRepo.value) rememberWhere(typed, where.value);
  emit("start", canonical.value ?? typed, cleanChatTitle(name.value) || undefined, notRepo.value ? "local" : where.value,
    agent.value, chosenAccess.value, !!access.value);
}

function wrapTab(event: KeyboardEvent) {
  const controls = dialog.value?.querySelectorAll<HTMLElement>("input, select, summary, button:not(:disabled)");
  if (!controls?.length) return;
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (event.shiftKey ? event.target === first : event.target === last) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
</script>

<template>
  <dialog ref="dialog" class="new-chat-dialog" aria-labelledby="new-chat-heading" @keydown.tab="wrapTab"
    @cancel.prevent="emit('dismiss')" @pointerdown="notePointerDown" @pointercancel="pressedBackdrop = false"
    @click="dismissFromBackdrop">
    <form :aria-busy="busy" @submit.prevent="submit">
      <h2 id="new-chat-heading">New chat</h2>
      <div class="field">
        <label for="new-chat-folder">Folder</label>
        <input id="new-chat-folder" ref="folderInput" v-model="folder" list="new-chat-folders"
          maxlength="1024" placeholder="/path/to/project" autocomplete="off" spellcheck="false" :readonly="busy"
          :aria-invalid="folderProblem ? true : undefined" :aria-describedby="folderProblem ? 'new-chat-folder-error' : undefined"
          @input="editFolder">
        <datalist id="new-chat-folders">
          <option v-for="choice in folders" :key="choice.root" :value="choice.root" :label="choice.label" />
        </datalist>
        <p v-if="folderProblem" id="new-chat-folder-error" role="alert">{{ folderProblem }}</p>
      </div>
      <div class="field">
        <label for="new-chat-name">Name</label>
        <input id="new-chat-name" ref="nameInput" v-model="name" maxlength="128"
          placeholder="Optional" autocomplete="off" :readonly="busy"
          :aria-invalid="nameInvalid || undefined" :aria-describedby="nameInvalid ? 'new-chat-error' : undefined"
          @input="nameInvalid && emit('edit')">
      </div>
      <fieldset v-if="(profiles?.length ?? 0) > 1" class="field where" :disabled="busy">
        <legend>Agent</legend>
        <div class="where-choices">
          <label v-for="profile in profiles" :key="profile.id"><input v-model="agent" type="radio" name="new-chat-agent"
            :value="profile.id" :disabled="!!profile.unavailable"> {{ profile.id === "conversation" ? "Claude Code" : profile.label }}</label>
        </div>
      </fieldset>
      <div class="field">
        <label for="new-chat-mode">Mode</label>
        <select id="new-chat-mode" :value="chosenAccess" :disabled="busy"
          @change="access = ($event.target as HTMLSelectElement).value as ChatPermissionMode">
          <option v-for="[id, label] in chatModeChoices" :key="id" :value="id"
            :disabled="agent === 'codex-chat' && id === 'acceptEdits'">{{ label }}</option>
        </select>
        <p v-if="chosenAccess === 'bypass'" class="muted">{{ FULL_ACCESS_DESCRIPTION }}</p>
      </div>
      <fieldset class="field where" :disabled="busy">
        <legend>Where</legend>
        <p v-if="notRepo" class="where-local" data-where-not-repo>Local · not a git repository</p>
        <div v-else class="where-choices">
          <label><input v-model="where" type="radio" name="new-chat-where" value="local" @click="wherePicked = true"> Local</label>
          <label><input v-model="where" type="radio" name="new-chat-where" value="new_worktree" @click="wherePicked = true"> New worktree</label>
        </div>
        <p v-if="!notRepo && where === 'new_worktree'" class="muted" data-where-base>{{ baseLine ?? "A new branch from the folder's current commit, in its own folder." }}</p>
      </fieldset>
      <p v-if="showTrustNotice" id="new-chat-trust" class="muted">Conversation profiles can run project settings and hooks. Use them in projects you trust.</p>
      <p v-if="readinessMessage" class="muted" role="status">{{ readinessMessage }}</p>
      <p v-if="problem && !folderProblem" id="new-chat-error" role="alert">{{ problem.message }}</p>
      <details v-if="problem?.code"><summary>Technical details</summary><code>{{ problem.code }}</code><p v-if="problem.detail" class="detail">{{ problem.detail }}</p></details>
      <div class="actions">
        <button class="solid" type="submit" :disabled="!canStart || checkingFolder"
          :aria-describedby="showTrustNotice ? 'new-chat-trust' : undefined">{{ startLabel }}</button>
        <button class="chats-ghost" type="button" @click="emit('dismiss')">Cancel</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.new-chat-dialog {
  position: fixed;
  inset: 0;
  width: min(420px, calc(100% - 32px));
  max-height: calc(100% - 32px);
  margin: auto;
  padding: 0;
  border: 1px solid var(--line-strong);
  border-radius: var(--chats-radius-bubble);
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 22px 70px var(--shadow);
}

.new-chat-dialog::backdrop { background: rgb(0 0 0 / 45%); }
form { display: grid; gap: 14px; padding: 20px; }
h2 { margin: 0; font-size: 20px; }
.field { display: grid; gap: 5px; min-width: 0; }
label { font-size: 13px; font-weight: 600; }
.where { margin: 0; padding: 0; border: 0; }
.where legend { margin-bottom: 5px; padding: 0; font-size: 13px; font-weight: 600; }
.where-local { min-height: 32px; display: flex; align-items: center; }
.where-choices { display: flex; flex-wrap: wrap; gap: 4px 16px; }
.where-choices label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; font-weight: 400; }
.where-choices input { width: auto; min-height: 0; }
.detail { margin-top: 4px; overflow-wrap: anywhere; font-family: var(--mono); }
input {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--line-strong);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  color: var(--text);
}
p, a, details { margin: 0; font-size: 13px; }
a { justify-self: start; }
.actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.actions button { min-height: 44px; }
.actions button:disabled { opacity: .55; cursor: default; }

@media (max-width: 600px) {
  .new-chat-dialog {
    inset: auto 0 0;
    width: 100%;
    max-width: 100%;
    margin: 0;
    border-radius: var(--chats-radius-bubble) var(--chats-radius-bubble) 0 0;
  }
  form { padding-bottom: max(20px, env(safe-area-inset-bottom)); }
}
</style>
