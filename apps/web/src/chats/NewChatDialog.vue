<script setup lang="ts">
import { MessageSquare, Network } from "lucide-vue-next";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { cleanChatTitle, RootSchema, validProjectFolderName, type ChatPermissionMode, type ChatProfile, type ErrorCode } from "@lanehouse/contracts";
import { is } from "valibot";
import type { ChatWhere } from "./conversation.ts";
import type { GitProbe } from "../runtime.ts";
import { agentInstallLink } from "./agent-install.ts";
import { profileLabel } from "./model.ts";
import { chatModeChoices, modeDescription, projectChatMode, readPreference, writePreference } from "./preferences.ts";

const props = defineProps<{
  initialFolder: string;
  projectParent?: string;
  profiles?: readonly ChatProfile[];
  initialProfile?: string;
  // The name of the lead a folder's project already has. With one, the form offers a plain chat only.
  leadOf?(root: string): string | undefined;
  initialLead?: boolean;
  folders: readonly { root: string; label: string }[];
  folderWasDisclosed(root: string): boolean;
  canStart: boolean;
  busy: boolean;
  problem?: { message: string; code?: ErrorCode; field?: "name"; detail?: string; keptFolder?: string };
  readinessMessage?: string;
  probe?: (root: string, projectFolder?: true) => Promise<GitProbe | undefined>;
}>();
const emit = defineEmits<{ start: [root: string, name?: string, where?: ChatWhere, profile?: string, mode?: ChatPermissionMode, remember?: boolean, confirmedRoot?: string, lead?: boolean];
  dismiss: []; edit: [] }>();
// Only a Claude chat can lead for now, so Start a lead offers no other agent.
const agent = ref(props.initialLead ? "conversation" : props.initialProfile ?? props.profiles?.find(({ unavailable }) => !unavailable)?.id ?? "conversation");
const agentChosen = ref(props.initialLead || props.initialProfile !== undefined);
const agentReasonId = useId();
const agentChoices = computed(() => {
  const profiles = (props.profiles ?? []).filter(({ id }) => !props.initialLead || id === "conversation");
  if (!agentChosen.value || profiles.some(({ id }) => id === agent.value)) return profiles;
  const label = agent.value === "codex-chat" ? "Codex" : agent.value;
  return [...profiles, { id: agent.value, label, unavailable: "This agent is unavailable." }];
});
const agentUnavailable = computed(() => agentChoices.value.find(({ id }) => id === agent.value)?.unavailable);
watch(() => props.profiles, (profiles) => {
  if (agentChosen.value || profiles?.some(({ id, unavailable }) => id === agent.value && !unavailable)) return;
  const available = profiles?.find(({ unavailable }) => !unavailable);
  if (available) agent.value = available.id;
}, { immediate: true });
const dialog = ref<HTMLDialogElement>();
const folderInput = ref<HTMLInputElement>();
const nameInput = ref<HTMLInputElement>();
const folder = ref(props.initialFolder);
const name = ref("");
const parent = ref(props.projectParent ?? "");
const locationOpen = ref(!parent.value);
const project = props.projectParent !== undefined;
const folderName = computed(() => name.value.trim());
const validName = computed(() => validProjectFolderName(folderName.value));
const pathError = ref("");
const missingOffered = ref(false);
const access = ref<ChatPermissionMode>();
// A new project starts with a lead unless the user picks a single chat; a chat in an existing folder stays a single chat.
const wantsLead = ref(props.initialLead || project);
const checkingFolder = ref(false);
const probePending = ref(false);
let pressedBackdrop = false;
const PROBE_DELAY_MS = 250;
const savedVersion = "Lanehouse will save a first version so you can work in separate copies later.";
const taken = "Something already exists at this path. Choose a different name or location.";
const forbidden = "This folder is outside the permitted workspace. Choose a different location.";
const startInFolder = "In this folder";
const root = computed(() => {
  if (project) return validName.value && is(RootSchema, parent.value)
    ? `${parent.value.replace(/\/+$/u, "")}/${folderName.value}` : "";
  const path = folder.value;
  return path === props.initialFolder || props.folders.some((choice) => choice.root === path) ? path : path.trim();
});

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
function folderWhere(path: string): ChatWhere {
  return savedWhere()[path] === "new_worktree" ? "new_worktree" : "local";
}
// A lead works in the project's own folder; the saved choice is for New chat.
const where = ref<ChatWhere>(props.initialLead ? "local" : folderWhere(root.value));
const wherePicked = ref(false);
watch(root, (path) => { if (!wherePicked.value) where.value = folderWhere(path); });

const probed = ref<{ root: string; result?: GitProbe }>();
let probeTimer: ReturnType<typeof setTimeout> | undefined;
let probeSeq = 0;
let pending: Promise<GitProbe | undefined> | undefined;
function readProbe(path: string, seq: number) {
  clearTimeout(probeTimer);
  return pending ??= Promise.resolve(project ? props.probe?.(path, true) : props.probe?.(path)).catch(() => undefined).then((result) => {
    if (seq === probeSeq) {
      probed.value = { root: path, result };
      probePending.value = false;
      pending = undefined;
    }
    return result;
  });
}
function probeFolder(path: string) {
  clearTimeout(probeTimer);
  const seq = ++probeSeq;
  probed.value = undefined;
  pending = undefined;
  probePending.value = !!props.probe && is(RootSchema, path);
  if (probePending.value) probeTimer = setTimeout(() => { void readProbe(path, seq); }, PROBE_DELAY_MS);
}
watch(root, probeFolder, { immediate: true, flush: "sync" });
watch(() => props.problem, (problem) => {
  const code = problem?.code;
  const keptFolder = problem?.keptFolder;
  if (keptFolder) {
    missingOffered.value = false;
    if (!project && root.value !== keptFolder) {
      wherePicked.value ||= where.value === "new_worktree";
      folder.value = keptFolder;
      return;
    }
  }
  if (keptFolder || code === "PROJECT_PATH_CHANGED" || code === "PROJECT_PATH_EXISTS" ||
      (code === "NOT_FOUND" && probe.value?.state !== "missing")) probeFolder(root.value);
});
watch(() => props.canStart, (ready) => {
  if (ready && probed.value && !probed.value.result) probeFolder(root.value);
});
onBeforeUnmount(() => {
  clearTimeout(probeTimer);
  probeSeq++;
});
const probe = computed(() => probed.value?.root === root.value ? probed.value?.result : undefined);
const missingRoot = computed(() => probe.value?.state === "missing" ? probe.value.root : undefined);
const canonical = computed(() => probe.value?.state !== "missing" && probe.value?.root ||
  props.folders.find((choice) => choice.root === root.value)?.root);
// Start a lead names a project, so it must not open another one.
const movedTo = computed(() => props.initialLead && probe.value?.root !== props.initialFolder ? probe.value?.root : undefined);
const leadPlace = computed(() => props.folders.find((choice) => choice.root === props.initialFolder)?.label ?? props.initialFolder.split("/").at(-1));
const currentLead = computed(() => project ? undefined : props.leadOf?.(props.initialLead ? root.value : canonical.value || root.value));
const claude = computed(() => agent.value === "conversation");
const leadPossible = computed(() => !currentLead.value && claude.value && !agentUnavailable.value);
// Another window can give the project a lead while Start a lead is open: then the form starts a single chat.
const leadForm = computed(() => props.initialLead && !currentLead.value);
const asLead = computed(() => wantsLead.value && leadPossible.value);
const chosenAccess = computed(() => access.value ?? (canonical.value ? projectChatMode(canonical.value) : "bypass"));
const modeLabel = computed(() => chatModeChoices.find(([mode]) => mode === chosenAccess.value)?.[1]);
const modeNote = computed(() => modeDescription(chosenAccess.value, agent.value === "codex-chat",
  props.profiles?.find(({ id }) => id === agent.value)?.nativePlan));
const recoverFolder = computed(() => !movedTo.value && (missingOffered.value || props.problem?.code === "NOT_FOUND") ? missingRoot.value : undefined);
const showTrustNotice = computed(() => !props.folderWasDisclosed(canonical.value || root.value));
const copyAvailable = computed(() => probe.value?.state === "repo");
const copyBlocked = computed(() => where.value === "new_worktree" && !copyAvailable.value && !probePending.value && !missingRoot.value);
const copyNote = computed(() => copyAvailable.value ? "A separate copy lets you try changes without changing this folder."
  : probePending.value ? "Checking whether you can use a separate copy…"
  : !root.value ? ""
  : probe.value?.state === "not_repo" || missingRoot.value ? "Separate copies need a Git project with a saved version."
  : "Lanehouse couldn’t check whether this folder supports a separate copy.");
const probeDetail = computed(() => {
  const found = probe.value;
  if (found?.state === "repo") return `Worktree from ${found.ref === "HEAD" ? "detached HEAD" : found.ref} @ ${found.commit}`;
  if (found?.state === "not_repo" && found.reason === "no_commit") return "The repository has no commit.";
  if (found?.state === "not_repo" && found.reason === "untracked") return "The current commit does not contain this subfolder.";
});
const projectProblem = computed(() => {
  if (!project || missingRoot.value) return;
  if (name.value && !validName.value) return "Use up to 80 letters, numbers, spaces, dots, dashes or underscores. Start and end with a letter or number.";
  if (parent.value && !is(RootSchema, parent.value)) return "Enter an absolute parent folder path.";
  if (probe.value?.state === "repo" || probe.value?.state === "not_repo" || probe.value?.root) return taken;
  if (probe.value?.state !== "unavailable") return root.value && probed.value && !probePending.value && !missingRoot.value
    ? "Lanehouse couldn’t check this folder. Check the location and try again." : undefined;
  if (probe.value.reason === "forbidden") return forbidden;
  if (probe.value.reason === "parent") return "Choose an existing parent folder.";
  if (probe.value.reason === "occupied") return taken;
  return "Lanehouse couldn’t check this folder. Check the location and try again.";
});
const folderProblem = computed(() => {
  if (pathError.value) return pathError.value;
  if (movedTo.value) return `This project’s folder now leads to ${movedTo.value}. To work there, open that folder with New chat.`;
  if (recoverFolder.value && (!props.problem?.code || props.problem.code === "NOT_FOUND")) return "This folder doesn’t exist. Create it and start a chat here?";
  if (props.problem?.code === "NOT_FOUND" || props.problem?.code === "FORBIDDEN") return props.problem.message;
});
const nameInvalid = computed(() => props.problem?.field === "name" || (project && !!name.value && !validName.value));
const startLabel = computed(() => project ? asLead.value ? "Start project with a lead" : "Start project"
  : checkingFolder.value ? "Checking folder…" : props.busy && where.value === "new_worktree" ? "Creating separate copy…" : asLead.value ? "Start lead" : "Start chat");
const canSubmit = computed(() => props.canStart && !agentUnavailable.value && !checkingFolder.value && (!project || !!missingRoot.value) &&
  !copyBlocked.value && !(probePending.value && wherePicked.value && where.value === "new_worktree"));

onMounted(() => {
  dialog.value?.showModal();
  (project || props.initialFolder ? nameInput.value : folderInput.value)?.focus({ preventScroll: true });
});

// Start a lead has no folder field: its name field takes the focus.
function focusFolder() { (folderInput.value ?? nameInput.value)?.focus({ preventScroll: true }); }
function focusName() { nameInput.value?.focus({ preventScroll: true }); }
defineExpose({ focusFolder, focusName });

function isBackdrop(event: MouseEvent) {
  if (!dialog.value || event.target !== dialog.value) return false;
  const { left, right, top, bottom } = dialog.value.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}

function notePointerDown(event: PointerEvent) { pressedBackdrop = isBackdrop(event); }

function dismissFromBackdrop(event: MouseEvent) {
  const dismiss = pressedBackdrop && isBackdrop(event);
  pressedBackdrop = false;
  if (dismiss) emit("dismiss");
}

function editFolder() {
  pathError.value = "";
  missingOffered.value = false;
  emit("edit");
}

function createFolder(confirmedRoot: string) {
  emit("start", root.value, project ? folderName.value : cleanChatTitle(name.value) || undefined,
    "local", agent.value, chosenAccess.value, !!access.value, confirmedRoot, asLead.value);
}

function confirmMissing(event: MouseEvent) {
  if (event.detail <= 1 && canSubmit.value && recoverFolder.value) createFolder(recoverFolder.value);
}

function useThisFolder() {
  where.value = "local";
  wherePicked.value = true;
  void nextTick(() => dialog.value?.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus());
}

async function submit() {
  if (!canSubmit.value || recoverFolder.value) return;
  if (project && missingRoot.value) return createFolder(missingRoot.value);
  if (!is(RootSchema, root.value)) {
    pathError.value = "Enter an absolute project folder path.";
    focusFolder();
    return;
  }
  const typed = root.value;
  const shown = chosenAccess.value;
  const chosenAgent = agent.value;
  if (props.probe && !probed.value && (props.initialLead || !canonical.value || where.value === "new_worktree")) {
    const seq = probeSeq;
    checkingFolder.value = true;
    await readProbe(typed, seq).finally(() => { checkingFolder.value = false; });
    if (seq !== probeSeq || typed !== root.value || !dialog.value?.isConnected || !props.canStart ||
      agent.value !== chosenAgent || agentUnavailable.value) return;
    if (chosenAccess.value !== shown) {
      dialog.value.querySelector<HTMLElement>("#new-chat-mode")?.focus();
      return;
    }
  }
  if (movedTo.value) return focusFolder();
  if (missingRoot.value) {
    missingOffered.value = true;
    focusFolder();
    return;
  }
  const reason = probe.value?.state === "unavailable" ? probe.value.reason : undefined;
  if (reason === "forbidden" || reason === "parent") {
    pathError.value = reason === "forbidden" ? forbidden : "Choose an existing parent folder.";
    focusFolder();
    return;
  }
  if (where.value === "new_worktree" && !copyAvailable.value) return;
  if (!props.initialLead && (copyAvailable.value || wherePicked.value)) rememberWhere(typed, where.value);
  emit("start", canonical.value || typed, cleanChatTitle(name.value) || undefined, where.value, agent.value, chosenAccess.value, !!access.value, undefined, asLead.value);
}

function wrapTab(event: KeyboardEvent) {
  const controls = [...(dialog.value?.querySelectorAll<HTMLElement>("input:not(:disabled), select:not(:disabled), summary, button:not(:disabled)") ?? [])]
    .filter((control) => control.getClientRects().length);
  if (!controls.length) return;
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
      <div class="form-fields">
        <h2 id="new-chat-heading">{{ project ? "New project" : leadForm ? `Start a lead in ${leadPlace}` : "New chat" }}</h2>
        <p v-if="leadForm" class="muted">You give it the goal. It starts other agents for the parts, answers their questions and checks their work.</p>
        <div v-if="!project && !initialLead" class="field">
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
          <label for="new-chat-name">{{ project ? "Project name" : "Name" }}</label>
          <input id="new-chat-name" ref="nameInput" v-model="name" :maxlength="project ? 160 : 128"
            :placeholder="project ? 'Garden Notes' : leadForm ? 'Lead' : 'Optional'" autocomplete="off" :readonly="busy"
            :aria-invalid="nameInvalid || undefined" :aria-describedby="nameInvalid ? 'new-chat-error' : undefined"
            @input="(project || nameInvalid) && emit('edit')">
        </div>
        <template v-if="project">
          <div v-if="missingRoot" class="field">
            <label for="new-project-path">Folder to create</label>
            <output id="new-project-path" class="folder-path">{{ missingRoot }}</output>
          </div>
          <details :open="locationOpen" @toggle="locationOpen = ($event.target as HTMLDetailsElement).open">
            <summary>Change location</summary>
            <div class="field location">
              <label for="new-project-parent">Parent folder</label>
              <input id="new-project-parent" v-model="parent" maxlength="1024" autocomplete="off" spellcheck="false" :readonly="busy" @input="editFolder">
            </div>
          </details>
        </template>
        <div v-else-if="recoverFolder" class="field">
          <label for="new-chat-create-path">Folder to create</label>
          <output id="new-chat-create-path" class="folder-path">{{ recoverFolder }}</output>
        </div>
        <p v-if="project || recoverFolder" class="muted">{{ savedVersion }}</p>
        <p v-if="(project || recoverFolder) && probe?.state === 'missing' && probe.insideProject" class="muted">
          This place is inside another project. That project will not include the new files.
        </p>
        <fieldset v-if="agentChoices.length > 1 || agentUnavailable" class="field where" :disabled="busy">
          <legend>Agent</legend>
          <div class="where-choices">
            <div v-for="profile in agentChoices" :key="profile.id" class="agent-choice">
              <label><input v-model="agent" type="radio" name="new-chat-agent" :value="profile.id"
                @click="agentChosen = true" @change="agentChosen = true"
                :disabled="!!profile.unavailable" :aria-describedby="profile.unavailable ? `${agentReasonId}-${profile.id}` : undefined">
                {{ profileLabel(profile) }}</label>
              <p v-if="profile.unavailable" :id="`${agentReasonId}-${profile.id}`" class="muted">{{ profile.unavailable }}</p>
              <a v-if="agentInstallLink(profile)" :href="agentInstallLink(profile)" target="_blank" rel="noreferrer">
                Install {{ profileLabel(profile) }}
              </a>
            </div>
          </div>
        </fieldset>
        <p v-if="leadForm && agentUnavailable" class="muted">Only a Claude chat can lead for now.</p>
        <p v-if="currentLead" class="muted">{{ currentLead }} leads this project. To add a lane, ask it or choose New lane.</p>
        <fieldset v-else-if="!initialLead" class="field work" :disabled="busy">
          <legend>How do you want to work?</legend>
          <label class="work-card" :class="{ chosen: asLead, off: !leadPossible }">
            <input type="radio" name="new-chat-work" :value="true" :checked="asLead" :disabled="!leadPossible"
              aria-describedby="work-lead-note" @change="wantsLead = true">
            <Network :size="18" :stroke-width="1.75" aria-hidden="true" />
            <span class="work-copy"><span class="work-title">With a lead</span>
              <span id="work-lead-note" class="work-note">{{ leadPossible ? "You give one chat the goal. It starts other agents for the parts, answers their questions and checks their work."
                : "Only a Claude chat can lead for now." }}</span></span>
          </label>
          <label class="work-card" :class="{ chosen: !asLead }">
            <input type="radio" name="new-chat-work" :value="false" :checked="!asLead" aria-describedby="work-chat-note" @change="wantsLead = false">
            <MessageSquare :size="18" :stroke-width="1.75" aria-hidden="true" />
            <span class="work-copy"><span class="work-title">Single chat</span>
              <span id="work-chat-note" class="work-note">One agent works with you directly.{{ claude ? " You can make it the lead later." : "" }}</span></span>
          </label>
        </fieldset>
        <div v-if="!project" class="field">
          <label for="new-chat-mode">Mode</label>
          <select id="new-chat-mode" :value="chosenAccess" :disabled="busy" aria-describedby="new-chat-mode-note"
            @change="access = ($event.target as HTMLSelectElement).value as ChatPermissionMode">
            <option v-for="[id, label] in chatModeChoices" :key="id" :value="id">{{ label }}</option>
          </select>
          <p id="new-chat-mode-note" class="muted">{{ modeNote }}</p>
        </div>
        <p v-else class="muted">{{ modeLabel }}. {{ modeNote }}</p>
        <fieldset v-if="!project && !initialLead && !recoverFolder" class="field where" :disabled="busy">
          <legend>Where</legend>
          <div v-if="copyAvailable" class="where-choices">
            <label><input v-model="where" type="radio" name="new-chat-where" value="local" @click="wherePicked = true"> {{ startInFolder }}</label>
            <label><input v-model="where" type="radio" name="new-chat-where" value="new_worktree" @click="wherePicked = true"> In a separate copy</label>
          </div>
          <template v-else-if="where === 'new_worktree'">
            <p>A separate copy is selected.</p>
            <button class="chats-ghost where-switch" type="button" @click="useThisFolder">Use this folder</button>
          </template>
          <p v-else>{{ startInFolder }}</p>
          <p v-if="copyNote" class="muted" aria-live="polite" data-where-note>{{ copyNote }}</p>
        </fieldset>
        <p v-if="showTrustNotice" id="new-chat-trust" class="muted">Conversation profiles can run project settings and hooks. Use them in projects you trust.</p>
        <p v-if="readinessMessage" class="muted" role="status">{{ readinessMessage }}</p>
        <p v-if="initialLead && folderProblem" id="new-chat-folder-error" role="alert">{{ folderProblem }}</p>
        <p v-else-if="(problem && !folderProblem) || projectProblem" id="new-chat-error" role="alert">{{ problem?.message || projectProblem }}</p>
        <details v-if="problem?.code || (!project && probeDetail)">
          <summary>Technical details</summary>
          <code v-if="problem?.code">{{ problem.code }}</code>
          <p v-if="problem?.detail" class="detail">{{ problem.detail }}</p>
          <p v-if="!project && probeDetail" class="detail" data-where-base>{{ probeDetail }}</p>
        </details>
      </div>
      <div class="actions">
        <button v-if="recoverFolder" key="create-folder" class="solid" type="button" :disabled="!canSubmit"
          :aria-describedby="showTrustNotice ? 'new-chat-trust' : undefined" @click="confirmMissing">Create folder and start chat</button>
        <button v-else key="start-chat" class="solid" type="submit" :disabled="!canSubmit"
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
  margin: auto;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--line-strong);
  border-radius: var(--chats-radius-bubble);
  background: var(--float);
  color: var(--text);
  box-shadow: var(--float-shadow);
}

.new-chat-dialog::backdrop { background: rgb(0 0 0 / 45%); }
form { display: grid; grid-template-rows: minmax(0, 1fr) auto; max-height: calc(100dvh - 34px); }
.form-fields { display: grid; align-content: start; gap: 14px; padding: 20px; overflow: auto; }
h2 { margin: 0; font-size: 20px; font-weight: 600; }
.field { display: grid; gap: 5px; min-width: 0; }
label { font-size: 13px; font-weight: 600; }
.where { margin: 0; padding: 0; border: 0; }
.where legend { margin-bottom: 5px; padding: 0; font-size: 13px; font-weight: 600; }
.work { gap: 8px; margin: 0; padding: 0; border: 0; }
.work legend { margin-bottom: 7px; padding: 0; font-size: 13px; font-weight: 600; }
.work-card {
  position: relative; display: grid; grid-template-columns: 18px minmax(0, 1fr); gap: 10px; padding: 11px 12px;
  border: 1px solid var(--field); border-radius: var(--chats-radius-surface); cursor: pointer;
}
.work-card:hover:not(.off, .chosen) { background: var(--hover); }
.work-card.chosen { border-color: var(--selected-line); background: var(--selected); }
.work-card.chosen :is(svg, .work-note) { color: var(--text-soft); }
.work-card.off { border-style: dashed; cursor: default; }
.work-card.off :is(svg, .work-title) { color: var(--muted); }
.work-card.off .work-note { color: var(--text-soft); }
.work-card:has(> input:focus-visible) { outline: 2px solid var(--accent-foreground); outline-offset: 2px; }
.work-card input { position: absolute; width: 1px; min-height: 0; height: 1px; margin: 0; padding: 0; border: 0; opacity: 0; }
.work-copy { display: grid; gap: 2px; }
.work-note { color: var(--muted); font-weight: 400; line-height: 1.45; }
.folder-path { overflow-wrap: anywhere; font: 13px/1.5 var(--mono); }
.location { margin-top: 6px; }
summary { cursor: pointer; width: fit-content; }
.where-choices { display: flex; flex-wrap: wrap; gap: 4px 16px; }
.where-choices label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; font-weight: 400; }
.where-choices input { width: auto; min-height: 0; }
.agent-choice { display: grid; align-content: start; }
.agent-choice a { color: var(--accent-foreground); }
.where-switch { justify-self: start; min-height: 44px; }
.detail { margin-top: 4px; overflow-wrap: anywhere; font-family: var(--mono); }
input, select {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 8px 10px;
  border: 1px solid var(--field);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  color: var(--text);
}
p, a, details { margin: 0; font-size: 13px; }
a { justify-self: start; }
.actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 0 20px max(20px, env(safe-area-inset-bottom)); background: var(--float); }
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
}
</style>
