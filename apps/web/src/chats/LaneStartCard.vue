<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from "vue";
import { ChevronDown, CircleAlert } from "lucide-vue-next";
import type { ChatModel, ChatPermissionMode, ChatProfile, Worktree } from "@lanehouse/contracts";
import type { ClientRuntime, GitProbe } from "../runtime.ts";
import { CLAUDE_CODE_SETTING, effortHints, effortLabels, unavailableEffortNote } from "./effort.ts";
import { cancelCard, cardDefaults, startCard, type LaneCard } from "./lane-cards.ts";
import { chatModeChoices, modeDescription } from "./preferences.ts";

// The lead fills this card in its thread, or the user fills it in the New lane
// dialog, which has the title and the frame.
const props = defineProps<{
  card: LaneCard; runtime: ClientRuntime; projectRoot: string; leadRoot?: string; worktrees: readonly Worktree[];
  profiles: readonly ChatProfile[]; models?: readonly ChatModel[]; disabled: boolean;
  inDialog?: boolean;
}>();
const emit = defineEmits<{ starting: [started: Promise<string | undefined>]; cancel: [] }>();
const ids = useId();
const task = ref<HTMLTextAreaElement>();
const problem = ref<HTMLElement>();
const probe = ref<GitProbe>();
const base = computed(() => probe.value?.state === "repo" ? probe.value : undefined);
const notRepo = computed(() => probe.value?.state === "not_repo");
// The existing worktrees the card offers: the project's, newest first, else the lead's own folder; and always the one
// the draft names or the user picked. That one stays when a newer worktree appears.
const others = computed(() => props.worktrees.map(({ root }) => root).filter((root) => root !== props.leadRoot));
const existing = computed(() => props.card.worktree !== "new" ? props.card.worktree : props.card.folder ?? others.value[0] ?? "here");
const worktreeChoices = computed(() => others.value.includes(existing.value) ? others.value : [existing.value, ...others.value]);
function worktreeName(root: string) {
  const path = root === "here" ? props.leadRoot ?? props.projectRoot : root;
  return path.split("/").filter(Boolean).at(-1) ?? path;
}
function pickWorktree(root: string) {
  props.card.worktree = root;
  props.card.folder = root;
  props.card.leadChanged = false;
}
const codexProfile = computed(() => props.profiles.find(({ id }) => id === "codex-chat"));
const codexMissing = computed(() => codexProfile.value ? codexProfile.value.unavailable : "Codex not found");
// Each agent's own list, Default first. A drafted model or effort the list does not have still shows: Start lane says
// why it is refused.
const models = computed(() => (props.card.agent === "codex" ? codexProfile.value?.models : props.models) ?? []);
const modelChoices = computed(() => {
  const listed = models.value.filter(({ id }) => id !== "default");
  const { model } = props.card;
  const own = props.card.agent === "codex" ? "Default" : CLAUDE_CODE_SETTING;
  return [{ id: "default", label: own }, ...(model === "default" || listed.some(({ id }) => id === model) ? [] : [{ id: model, label: model }]), ...listed];
});
const selectedModel = computed(() => models.value.find(({ id }) => id === props.card.model));
// Claude runs Auto only on a model that takes it, else Ask, so the card shows Ask. Unknown until the models are listed.
const noAuto = computed(() => props.card.agent !== "codex" && !!selectedModel.value && !selectedModel.value.supportsAutoMode);
const mode = computed(() => props.card.mode === "auto" && noAuto.value ? "default" : props.card.mode);
function pickMode(event: Event) {
  props.card.mode = (event.target as HTMLSelectElement).value as ChatPermissionMode;
  props.card.modePicked = true;
}
const reportedLevels = computed(() => selectedModel.value?.effortLevels ?? []);
const effortHint = computed(() => effortHints[props.card.effort]);
const unavailableEffort = computed(() => unavailableEffortNote(selectedModel.value, props.card.agent === "codex" ? "Codex" : "Claude"));
const effortChoices = computed(() => {
  const levels = reportedLevels.value;
  const { effort } = props.card;
  return effort === "default" || levels.includes(effort) ? levels : [effort, ...levels];
});
function modelPicked() {
  if (props.card.effort !== "default" && !reportedLevels.value.includes(props.card.effort)) props.card.effort = "default";
}
function agentPicked() {
  Object.assign(props.card, cardDefaults(props.card.agent));
}
const canStart = computed(() => !props.disabled && !props.card.starting && !!props.card.task.trim());

onMounted(async () => {
  probe.value = await props.runtime.probeGit(props.projectRoot);
});
// A project that is not a git repository has no worktree to make.
watch(() => notRepo.value && props.card.worktree === "new", (impossible) => {
  if (impossible) props.card.worktree = existing.value;
});
const changed = computed(() => props.card.leadChanged && (notRepo.value
  ? `The project's lead changed, so the folder is the new lead's now: ${worktreeName(existing.value)}.`
  : "The project's lead changed, so this is a New worktree now. It was the old lead's folder."));
// On a phone the reason can land below the thread's edge.
watch(() => props.card.problem, () => problem.value?.scrollIntoView?.({ block: "nearest" }), { flush: "post" });
function start() {
  if (canStart.value) emit("starting", startCard(props.runtime, props.card));
}
function cancel() {
  void cancelCard(props.runtime, props.card);
  emit("cancel");
}
defineExpose({ focus: () => task.value?.focus() });
</script>

<template>
  <form class="lane-card" :class="{ 'in-dialog': inDialog }" :aria-labelledby="inDialog ? undefined : `${ids}-title`" :aria-busy="card.starting" @submit.prevent="start">
    <h3 v-if="!inDialog" :id="`${ids}-title`">Start a lane</h3>
    <label class="lane-card-label" :for="`${ids}-name`">Name</label>
    <input :id="`${ids}-name`" v-model="card.name" class="lane-card-field" type="text" maxlength="80" autocomplete="off"
      placeholder="Optional, two to four words" :readonly="card.starting" />
    <label class="lane-card-label" :for="`${ids}-task`">Task</label>
    <textarea :id="`${ids}-task`" ref="task" v-model="card.task" class="lane-card-field" rows="3" maxlength="16000" :readonly="card.starting" />
    <div class="lane-card-choices">
      <div role="radiogroup" :aria-labelledby="`${ids}-worktree`" :aria-describedby="changed ? `${ids}-changed` : undefined">
        <span :id="`${ids}-worktree`" class="lane-card-label">Worktree</span>
        <label class="lane-card-option" :class="{ off: notRepo }">
          <input v-model="card.worktree" type="radio" :name="`${ids}-worktree`" value="new" :disabled="card.starting || notRepo" @change="card.leadChanged = false">
          <span v-if="base">New, from {{ base.ref === "HEAD" ? "detached HEAD" : base.ref }} at <code>{{ base.commit }}</code></span>
          <span v-else>New</span>
          <small v-if="notRepo">not a git repository</small>
        </label>
        <label class="lane-card-option">
          <input v-model="card.worktree" type="radio" :name="`${ids}-worktree`" :value="existing" :disabled="card.starting" @change="pickWorktree(existing)">
          <template v-if="worktreeChoices.length > 1">
            <span>Existing:</span>
            <span class="lane-card-select">
              <select aria-label="Existing worktree" :value="existing" :disabled="card.starting" @click="pickWorktree(existing)"
                @change="pickWorktree(($event.target as HTMLSelectElement).value)">
                <option v-for="root in worktreeChoices" :key="root" :value="root">{{ worktreeName(root) }}</option>
              </select>
              <ChevronDown :size="14" :stroke-width="1.75" aria-hidden="true" />
            </span>
          </template>
          <span v-else>Existing: {{ worktreeName(existing) }}</span>
        </label>
        <p v-if="changed" :id="`${ids}-changed`" class="lane-card-changed" role="status">{{ changed }}</p>
      </div>
      <div role="radiogroup" :aria-labelledby="`${ids}-agent`">
        <span :id="`${ids}-agent`" class="lane-card-label">Agent kind</span>
        <label class="lane-card-option">
          <input v-model="card.agent" type="radio" :name="`${ids}-agent`" value="claude" :disabled="card.starting" @change="agentPicked">
          <span>Claude</span>
        </label>
        <label class="lane-card-option" :class="{ off: codexMissing }">
          <input v-model="card.agent" type="radio" :name="`${ids}-agent`" value="codex" :disabled="card.starting || !!codexMissing" @change="agentPicked">
          <span>Codex</span>
          <small v-if="codexMissing">{{ codexMissing }}</small>
        </label>
      </div>
    </div>
    <div class="lane-card-settings">
      <div>
        <span class="lane-card-label" aria-hidden="true">Model</span>
        <span class="lane-card-select lane-card-field">
          <select v-model="card.model" aria-label="Model" :disabled="card.starting" @change="modelPicked">
            <option v-for="{ id, label } in modelChoices" :key="id" :value="id">{{ label }}</option>
          </select>
          <ChevronDown :size="14" :stroke-width="1.75" aria-hidden="true" />
        </span>
      </div>
      <div>
        <span class="lane-card-label" aria-hidden="true">Effort</span>
        <span class="lane-card-select lane-card-field">
          <select v-model="card.effort" aria-label="Effort" :disabled="card.starting"
            :aria-describedby="effortHint ? `${ids}-effort-note` : undefined">
            <option value="default">Default</option>
            <option v-for="level in effortChoices" :key="level" :value="level" :disabled="!reportedLevels.includes(level)">{{ effortLabels[level] }}</option>
          </select>
          <ChevronDown :size="14" :stroke-width="1.75" aria-hidden="true" />
        </span>
      </div>
      <p v-if="effortHint" :id="`${ids}-effort-note`" class="lane-card-effort-note">{{ effortHint }}</p>
      <p v-if="unavailableEffort" class="lane-card-effort-note">{{ unavailableEffort }}</p>
      <div class="lane-card-mode">
        <span class="lane-card-label" aria-hidden="true">Mode</span>
        <span class="lane-card-select lane-card-field">
          <select :value="mode" aria-label="Mode" :disabled="card.starting" :aria-describedby="`${ids}-mode-note`" @change="pickMode">
            <option v-for="[id, label] in chatModeChoices" :key="id" :value="id"
              :disabled="id === 'auto' && noAuto">{{ label }}</option>
          </select>
          <ChevronDown :size="14" :stroke-width="1.75" aria-hidden="true" />
        </span>
      </div>
    </div>
    <p v-if="mode" :id="`${ids}-mode-note`" class="lane-card-note">{{ modeDescription(mode, card.agent === "codex", codexProfile?.nativePlan) }}</p>
    <div class="lane-card-actions">
      <span class="lane-card-note">{{ card.draftId ? "The lead fills this in; you can edit it. " : "" }}The lane gets only this task.</span>
      <button class="chats-ghost" type="button" :disabled="card.starting || (disabled && !!card.draftId)" @click="cancel">Cancel</button>
      <button class="solid" type="submit" :disabled="!canStart">{{ card.starting ? "Starting…" : "Start lane" }}</button>
    </div>
    <p v-if="card.problem" ref="problem" class="lane-card-problem" role="alert">
      <CircleAlert :size="14" :stroke-width="1.75" aria-hidden="true" /><span>{{ card.problem }}</span>
    </p>
  </form>
</template>

<style scoped>
.lane-card {
  display: flex; flex-direction: column; gap: var(--chats-space-12); padding: var(--chats-space-16);
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-surface); background: var(--panel); color: var(--text);
  font: var(--chats-text-label)/1.45 var(--sans);
}
.lane-card.in-dialog { padding: 0; border: 0; }
.lane-card h3 { margin: 0; overflow-wrap: anywhere; font: 600 14px/1.3 var(--sans); }
.lane-card-label { font: 500 var(--chats-text-small) var(--sans); color: var(--muted); }
.lane-card-field {
  box-sizing: border-box; width: 100%; padding: 8px 10px; resize: none; color: var(--text); background: var(--bg);
  border: 1px solid var(--field); border-radius: var(--chats-radius-control); font: var(--chats-text-label)/1.5 var(--sans);
}
.lane-card-field:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.lane-card-choices, .lane-card-settings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--chats-space-16); }
.lane-card-mode { grid-column: 1 / -1; }
.lane-card-effort-note { grid-column: 1 / -1; margin: -8px 0 0; color: var(--muted); font-size: var(--chats-text-small); overflow-wrap: anywhere; }
.lane-card-choices > div, .lane-card-settings > div { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
/* The select covers its whole field, so a click on the arrow opens it too. */
.lane-card-select { position: relative; display: flex; align-items: center; flex: 1 1 auto; min-width: 0; }
.lane-card-select select {
  flex: 1 1 auto; min-width: 0; margin: 0; padding: 0 22px 0 0; border: 0; outline: 0; appearance: none; cursor: pointer;
  color: inherit; background: transparent; font: inherit; text-overflow: ellipsis;
}
.lane-card-select select:disabled { cursor: default; opacity: 1; }
.lane-card-select svg { position: absolute; inset-inline-end: 0; color: var(--muted); pointer-events: none; }
.lane-card-select option { color: var(--text); background: var(--panel); }
.lane-card-select.lane-card-field { min-height: 38px; padding: 0; }
.lane-card-field select { align-self: stretch; padding: 8px 32px 8px 10px; }
.lane-card-field svg { inset-inline-end: 10px; }
.lane-card-select.lane-card-field:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: -2px; }
.lane-card-option {
  position: relative; display: flex; align-items: center; gap: var(--chats-space-8); padding: 8px 10px; cursor: pointer;
  border: 1px solid var(--line); border-radius: var(--chats-radius-control); background: var(--bg);
  font: var(--chats-text-label) var(--sans);
}
.lane-card-option input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: inherit; }
.lane-card-option span { min-width: 0; overflow-wrap: anywhere; }
.lane-card-option > span:has(+ .lane-card-select) { flex: none; }
.lane-card-option code { font: 12px var(--mono); }
.lane-card-option small { margin-inline-start: auto; font-size: var(--chats-text-meta); }
.lane-card-option:has(> input:checked) {
  border-color: var(--selected-line); background: var(--selected);
}
.lane-card-option:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: -2px; }
.lane-card-option:has(> input:checked):has(:focus-visible) { outline-color: var(--text); outline-offset: -3px; }
.lane-card-option:has(:disabled) { cursor: default; }
.lane-card-option.off { color: var(--muted); }
.lane-card-changed { margin: 0; color: var(--amber); font: var(--chats-text-small)/1.45 var(--sans); overflow-wrap: anywhere; }
.lane-card-actions { display: flex; align-items: center; gap: var(--chats-space-8); flex-wrap: wrap; }
.lane-card-actions .solid:disabled { opacity: .45; cursor: default; }
.lane-card-note { margin-inline-end: auto; font: var(--chats-text-small)/1.45 var(--sans); color: var(--muted); }
.lane-card-problem { display: flex; align-items: center; gap: var(--chats-space-8); margin: 0; color: var(--red); line-height: 1.4; overflow-wrap: anywhere; }
.lane-card-problem svg { flex: none; }
@media (max-width: 700px) {
  .lane-card-choices, .lane-card-settings { gap: var(--chats-space-12); }
  .lane-card-choices { grid-template-columns: minmax(0, 1fr); }
}
</style>
