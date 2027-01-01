<script setup lang="ts">
import { computed, nextTick, ref, useId } from "vue";
import { Check, ChevronDown } from "lucide-vue-next";
import { DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuItemIndicator, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "reka-ui";
import { FULL_ACCESS_REVIEW_DESCRIPTION, type ChatModel, type ChatPermissionMode, type ChatProfile, type ChatSettings, type ChatView, type EffortLevel } from "@lanehouse/contracts";
import { CLAUDE_CODE_SETTING, effortHints, effortLabels, shownEffort, shownModel, unavailableEffortNote, unlistedModelName } from "./effort.ts";
import { focusCheckedMenuItem, guardMenuKeys } from "./keyboard.ts";
import { chatModeChoices, FULL_ACCESS_RISK, modeDescription } from "./preferences.ts";
import DropdownMenu from "./ui/DropdownMenu.vue";

// pending: a choice is saving. The items wait until the server confirms it, so the menu never shows a choice
// that was not sent, and the effort row is the confirmed model's.
const props = defineProps<{ models?: ChatModel[]; selectedModel?: ChatModel; settings?: ChatSettings; disabled: boolean;
  pending?: boolean; codex?: boolean; profile?: ChatProfile; ultracodeAvailable?: boolean; ultracodeRefused?: true;
  accessReview?: ChatView["accessReview"];
  // On Default, the model or effort Codex still runs because its own default is not known.
  stillRuns?: ChatView["stillRuns"] }>();
const emit = defineEmits<{ model: [string]; mode: [ChatPermissionMode]; effort: [EffortLevel | "default"]; ultracode: [boolean] }>();
const open = ref(false);
const effortHintId = useId();
const ultracodeHintId = useId();
const modeHintId = useId();
const modes = [...chatModeChoices.slice(1), chatModeChoices[0]];
const codexModes = modes.map(([id, label]) => [id, id === "default" ? "Ask" : label] as const);
const hint = (id: ChatPermissionMode) => id === "bypass" && props.accessReview
  ? `${FULL_ACCESS_REVIEW_DESCRIPTION[props.accessReview]} ${FULL_ACCESS_RISK}` : modeDescription(id, !!props.codex, props.profile?.nativePlan);
const model = computed(() => props.settings?.model ?? "default");
const selected = computed(() => shownModel(props.settings, props.selectedModel, props.models));
// A Codex chat's Default is Codex's own; a Claude chat's is Claude Code's own setting, named as such.
const defaultLabel = computed(() => props.codex ? "Default" : CLAUDE_CODE_SETTING);
const modelLabel = computed(() => model.value === "default" ? defaultLabel.value
  : selected.value?.label ?? (props.codex ? model.value : unlistedModelName(model.value)));
const triggerModel = computed(() => props.stillRuns?.model ? `${modelLabel.value} (still ${props.stillRuns.model})` : modelLabel.value);
const stillRunsNote = computed(() => {
  const { model: still, effort: level } = props.stillRuns ?? {};
  return [still && `Codex still runs ${still}: its default model is not known yet.`,
    level && `Effort is still ${effortLabels[level as EffortLevel] ?? level}: the model's default is not known yet.`].filter(Boolean).join(" ");
});
const mode = computed(() => props.settings?.mode === "auto" && !props.codex && !selected.value?.supportsAutoMode
  ? "default" : props.settings?.mode ?? "default");
const shownModes = computed((): readonly (readonly [ChatPermissionMode, string])[] => props.codex ? codexModes : modes);
const modeLabel = computed(() => shownModes.value.find(([id]) => id === mode.value)?.[1] ?? "Ask");
// Codex's own review (Auto) does not depend on the model.
const availableModes = computed(() => shownModes.value.filter(([id]) => id !== "auto" || props.codex || selected.value?.supportsAutoMode));
// The shortlist holds the newest models; a chat on an older one still lists it, so its effort row can be changed.
const modelChoices = computed(() => {
  const listed = props.models?.filter(({ id }) => id !== "default") ?? [];
  const chosen = model.value !== "default" && selected.value && !listed.some(({ id }) => id === model.value)
    ? [{ ...selected.value, id: model.value }] : [];
  return [{ id: "default", label: props.codex ? "Default (recommended)" : CLAUDE_CODE_SETTING }, ...chosen, ...listed];
});
const effortLevels = computed(() => selected.value?.effortLevels ?? []);
// A saved level the model does not take runs as Claude Code's own setting, so it shows as Default. A send
// carries this same value (shownEffort).
const effort = computed(() => shownEffort(props.settings, props.selectedModel, props.models));
const effortHint = computed(() => effortHints[effort.value]);
const unavailableEffort = computed(() => unavailableEffortNote(selected.value, props.codex ? "Codex" : "Claude"));
const effortChoices = computed(() => [
  { id: "default" as const, label: "Default" },
  ...effortLevels.value.map((id) => ({ id, label: effortLabels[id] })),
]);
const triggerLabel = computed(() =>
  [triggerModel.value, ...(effort.value === "default" ? [] : [effortLabels[effort.value]]), modeLabel.value].join(" · "));

// A choice applies at once and leaves the menu open, so model, effort and mode can be set in one visit.
// Preventing the select event keeps it open and focus on the chosen item; outside, Escape or the trigger close it.
function selectModel(event: Event, model: string) {
  event.preventDefault();
  emit("model", model);
}

function selectMode(event: Event, mode: ChatPermissionMode) {
  event.preventDefault();
  emit("mode", mode);
}

function selectEffort(event: Event, level: EffortLevel | "default") {
  event.preventDefault();
  emit("effort", level);
}

function turnOffUltracode(event: Event) {
  event.preventDefault();
  const menu = document.activeElement?.closest('[role="menu"]');
  // The action can disappear or be replaced. Move focus before saving changes the row.
  menu?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus({ preventScroll: true });
  emit("ultracode", false);
}

// Up and Down step through every menu item, as elsewhere; Left and Right also move along the effort row.
function moveInRow(event: KeyboardEvent, step: 1 | -1) {
  const item = event.currentTarget as HTMLElement;
  const row = [...(item.parentElement?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
  const next = row[(row.indexOf(item) + step + row.length) % row.length];
  if (!next) return;
  event.preventDefault();
  next.focus({ preventScroll: true });
}

function leaveWithTab() {
  void nextTick(() => { open.value = false; });
}
</script>

<template>
  <DropdownMenu v-model:open="open" :modal="false">
    <DropdownMenuTrigger type="button" class="chats-ghost model-mode-trigger" :disabled="disabled"
      :aria-label="`Model and mode: ${triggerLabel}`" @keydown.capture="guardMenuKeys">
      <span class="trigger-line">
        <span class="trigger-name"><span class="model-name">{{ triggerModel }}</span><span class="model-separator" aria-hidden="true">·</span></span>
        <span class="trigger-options">
          <template v-if="effort !== 'default'"><span>{{ effortLabels[effort] }}</span><span aria-hidden="true">·</span></template>
          <span>{{ modeLabel }}</span>
          <ChevronDown :size="12" :stroke-width="1.75" aria-hidden="true" />
        </span>
      </span>
    </DropdownMenuTrigger>
    <DropdownMenuContent class="chats-popover theme-menu model-mode-menu" :class="{ 'effort-menu': effortLevels.length }"
      side="top" :side-offset="4" align="end" loop
      :aria-labelledby="undefined" aria-label="Model and mode" @open-auto-focus="focusCheckedMenuItem"
      @keydown.capture="guardMenuKeys" @keydown.tab="leaveWithTab" @keydown.esc.stop.prevent="open = false">
      <DropdownMenuRadioGroup :model-value="model" aria-label="Model">
        <DropdownMenuLabel class="group-name">Model</DropdownMenuLabel>
        <template v-for="choice in modelChoices" :key="choice.id">
          <DropdownMenuRadioItem :value="choice.id" class="item" :disabled="pending" @select="selectModel($event, choice.id)">
            <span class="check" aria-hidden="true">
              <DropdownMenuItemIndicator><Check :size="12" :stroke-width="1.75" /></DropdownMenuItemIndicator>
            </span>
            <span class="model-name">{{ choice.label }}</span>
          </DropdownMenuRadioItem>
          <!-- The chosen model's effort levels, as a compact row under it; none when it takes none. -->
          <DropdownMenuRadioGroup v-if="choice.id === model && effortLevels.length" :model-value="effort"
            :aria-label="`Effort for ${modelLabel}`" :aria-describedby="effortHint ? effortHintId : undefined" class="effort-row">
            <DropdownMenuRadioItem v-for="level in effortChoices" :key="level.id" :value="level.id" class="effort-level" :disabled="pending"
              @select="selectEffort($event, level.id)" @keydown.left="moveInRow($event, -1)" @keydown.right="moveInRow($event, 1)">
              {{ level.label }}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <p v-if="choice.id === model && effortHint" :id="effortHintId" class="effort-note">{{ effortHint }}</p>
          <p v-if="choice.id === model && unavailableEffort" class="effort-note">{{ unavailableEffort }}</p>
        </template>
        <p v-if="!models?.length" class="group-name" role="status">
          {{ models === undefined ? "Loading models…" : "Models unavailable" }}
        </p>
      </DropdownMenuRadioGroup>
      <template v-if="!codex && (ultracodeAvailable || settings?.ultracode)">
        <DropdownMenuItem v-if="settings?.ultracode && (ultracodeRefused || ultracodeAvailable === false)"
          class="item ultracode-item" :disabled="pending" aria-label="Turn off Ultracode" :aria-describedby="ultracodeHintId"
          @select="turnOffUltracode">
          <span>Ultracode</span><span>Turn off</span>
        </DropdownMenuItem>
        <DropdownMenuCheckboxItem v-else class="item ultracode-item" :model-value="settings?.ultracode === true" :disabled="pending"
          aria-label="Ultracode" :aria-describedby="ultracodeHintId"
          @select.prevent="emit('ultracode', settings?.ultracode !== true)">
          <span>Ultracode</span>
          <span class="ultracode-switch" aria-hidden="true"></span>
        </DropdownMenuCheckboxItem>
        <p :id="ultracodeHintId" class="effort-note ultracode-note">Claude can run many helpers by itself for a big task. That can use much more of your limit.</p>
      </template>
      <DropdownMenuSeparator class="separator" />
      <DropdownMenuRadioGroup :model-value="mode" aria-label="Mode">
        <DropdownMenuLabel class="group-name">Mode</DropdownMenuLabel>
        <DropdownMenuRadioItem v-for="[id, label] in availableModes" :key="id" :value="id" class="item" :disabled="pending"
          :aria-label="label" :aria-describedby="`${modeHintId}-${id}`" @select="selectMode($event, id)">
          <span class="check" aria-hidden="true">
            <DropdownMenuItemIndicator><Check :size="12" :stroke-width="1.75" /></DropdownMenuItemIndicator>
          </span><span class="mode-two"><span>{{ label }}</span><small :id="`${modeHintId}-${id}`">{{ hint(id) }}</small></span>
        </DropdownMenuRadioItem>
        <DropdownMenuItem v-for="name in profile?.unavailableModes" :key="name" class="item" disabled :aria-label="name">
          <span class="check" aria-hidden="true"></span>
          <span class="mode-two"><span>{{ name }}</span><small>Unavailable in Lanehouse</small></span>
        </DropdownMenuItem>
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator class="separator" />
      <p v-if="stillRunsNote" class="group-name model-mode-note" role="status" data-still-runs>{{ stillRunsNote }}</p>
      <p class="group-name model-mode-note" aria-live="polite">
        {{ pending ? "Saving…" : "These settings apply to this chat only." }}
      </p>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<style scoped>
.chats-view .model-mode-trigger {
  flex: 0 1 auto; min-width: 0; max-width: min(100%, 320px); white-space: normal; text-align: end;
}
.model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-mode-trigger .model-name { overflow: visible; white-space: normal; overflow-wrap: anywhere; }
.trigger-name, .trigger-options { display: inline-flex; align-items: center; gap: var(--chats-space-4); }
.trigger-line { display: flex; justify-content: end; flex-wrap: wrap; min-width: 0; column-gap: var(--chats-space-12); overflow: clip; }
.trigger-name { position: relative; min-width: 0; }
.trigger-options { white-space: nowrap; }
/* Clip the dot at the right edge when the model has a line to itself. */
.model-separator { position: absolute; inset-inline-start: calc(100% + var(--chats-space-4)); inset-block-end: 0; }
.model-mode-note { margin: 0; padding-bottom: 6px; }
.mode-two { display: flex; flex-direction: column; gap: 1px; min-width: 0; padding-block: 5px; line-height: 1.3; overflow-wrap: anywhere; }
.mode-two small { color: var(--muted); font-weight: 400; font-size: var(--chats-text-meta); white-space: normal; }
/* The segmented row on the chats tokens. */
.effort-row {
  display: flex; flex-wrap: wrap; gap: 2px; width: fit-content; max-width: calc(100% - 28px); box-sizing: border-box;
  margin: 2px 0 6px 28px; padding: 2px; border-radius: var(--chats-radius-control); background: var(--hover);
}
.effort-level {
  box-sizing: border-box; min-width: 32px; padding: 6px 7px; border-radius: var(--chats-radius-control);
  color: var(--muted); font: 500 12px/1 var(--sans); text-align: center; white-space: nowrap; cursor: pointer;
}
.effort-note { margin: 2px 8px 6px 28px; color: var(--muted); font-size: var(--chats-text-meta); overflow-wrap: anywhere; }
@media (max-width: 700px) { .effort-level { padding-block: 11px; } }
.effort-level:hover { color: var(--text); }
.effort-level[aria-checked="true"] { background: var(--selected); color: var(--text); font-weight: 600; box-shadow: 0 0 0 1px var(--accent); }
.effort-level:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.effort-level[aria-checked="true"]:focus-visible { outline-color: var(--text); }
.ultracode-item { justify-content: space-between; }
.ultracode-note { margin-inline-start: 8px; }
.ultracode-switch {
  display: inline-flex; flex: none; align-items: center; width: 30px; height: 18px; padding: 2px;
  border: 1px solid var(--muted); border-radius: 999px;
}
.ultracode-switch::before {
  content: ""; width: 12px; height: 12px; border-radius: 50%; background: var(--muted);
}
.ultracode-item[aria-checked="true"] .ultracode-switch {
  justify-content: end; border-color: var(--accent);
}
.ultracode-item[aria-checked="true"] .ultracode-switch::before { background: var(--accent); }
/* Forced colors paint the knob like its track otherwise. */
@media (forced-colors: active) {
  .ultracode-switch::before, .ultracode-item[aria-checked="true"] .ultracode-switch::before { background: CanvasText; }
}
</style>
