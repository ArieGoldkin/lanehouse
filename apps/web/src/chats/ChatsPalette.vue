<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { ComboboxContent, ComboboxInput, ComboboxItem, ComboboxRoot, DialogClose,
  DialogContent, DialogOverlay, DialogTitle } from "reka-ui";
import Dialog from "./ui/Dialog.vue";
import ComboboxGroup from "./ui/ComboboxGroup.vue";
import { paletteSections, type PaletteEntry } from "./palette.ts";

const props = defineProps<{ entries: readonly PaletteEntry[] }>();
const emit = defineEmits<{ dismiss: []; choose: [entry: PaletteEntry, peek: boolean] }>();
const combo = ref<{
  highlightItem?: (value: string) => void;
  highlightedElement?: HTMLElement;
}>();
const query = ref("");
const active = ref<string>();
const sections = computed(() => paletteSections(props.entries, query.value));
const results = computed(() => sections.value.flatMap((section) => section.entries.filter((entry) => !entry.disabledReason)));
let followsRanking = true;

async function syncHighlight() {
  const focusedOption = document.activeElement?.closest(".command-option");
  const surface = focusedOption?.closest(".surface");
  // Wait for Reka to register the newly rendered options before highlighting by ID.
  await nextTick();
  if (!followsRanking && !results.value.some((entry) => entry.id === active.value)) followsRanking = true;
  const target = followsRanking ? results.value[0]?.id : active.value;
  if (!target) active.value = undefined;
  else if (target !== active.value || !combo.value?.highlightedElement?.isConnected) {
    combo.value?.highlightItem?.(target);
  }
  // Moving or removing a focused row can leave focus on the dialog or document.
  if (surface?.isConnected && !surface.contains(document.activeElement)) {
    const highlighted = combo.value?.highlightedElement;
    const next = highlighted?.isConnected ? highlighted : surface.querySelector<HTMLInputElement>(".command-search input");
    next?.focus({ preventScroll: true });
  }
}

watch(query, () => { followsRanking = true; });
watch(results, syncHighlight);

function selectFocusedResult(entry: PaletteEntry) {
  followsRanking = false;
  if (entry.id !== active.value) combo.value?.highlightItem?.(entry.id);
}

function keepHighlightOnPointerExit(event: PointerEvent) {
  // Reka's Listbox clears the active descendant when the pointer leaves its root.
  if (event.target === event.currentTarget) event.stopImmediatePropagation();
}

function openFocus(event: Event) {
  event.preventDefault();
  (event.target as HTMLElement).querySelector<HTMLInputElement>(".command-search input")?.focus({ preventScroll: true });
  void syncHighlight();
}

function escape(event: KeyboardEvent) {
  event.preventDefault();
  if (!event.isComposing && event.keyCode !== 229) emit("dismiss");
}

function modified(event: KeyboardEvent) {
  return event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
}

function preserveInputKeys(event: KeyboardEvent) {
  const arrow = event.key === "ArrowDown" || event.key === "ArrowUp";
  if (event.isComposing || event.keyCode === 229) {
    event.stopPropagation();
  } else if (event.key === "Enter" && (event.repeat || modified(event))) {
    event.preventDefault();
    event.stopPropagation();
  } else if (event.target instanceof HTMLInputElement && (
    event.key === "Home" || event.key === "End" || (modified(event) && arrow)
  )) {
    event.stopPropagation();
  } else if (arrow && !modified(event) && results.value.length > 1 &&
    (event.target as HTMLElement).matches("input, .command-option")) {
    followsRanking = false;
  }
}

function wrapTab(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const dialog = event.currentTarget as HTMLElement;
  const search = dialog.querySelector<HTMLInputElement>(".command-search input");
  const close = dialog.querySelector<HTMLButtonElement>(".command-close");
  const [from, to] = event.shiftKey ? [search, close] : [close, search];
  if (event.target !== from) return;
  // The nested combobox scope pauses the dialog's own Tab loop.
  event.preventDefault();
  to?.focus({ preventScroll: true });
}

function peek(event: KeyboardEvent, entry: PaletteEntry) {
  // Reka uses Space to select an option. Intercept it before its item handler so only Peek runs.
  event.stopImmediatePropagation();
  if (modified(event)) return;
  event.preventDefault();
  if (!event.repeat && entry.peek) emit("choose", entry, true);
}

function moveResult(event: KeyboardEvent, entry: PaletteEntry) {
  if (modified(event)) return;
  event.preventDefault();
  const entries = results.value;
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next = entries[(entries.indexOf(entry) + step + entries.length) % entries.length];
  if (!next) return;
  combo.value?.highlightItem?.(next.id);
  combo.value?.highlightedElement?.focus({ preventScroll: true });
}
</script>

<template>
  <Dialog open @update:open="(open) => { if (!open) emit('dismiss'); }">
    <DialogOverlay class="command-backdrop" @click.self="emit('dismiss')" />
    <DialogContent class="command-palette" :aria-describedby="undefined"
      @open-auto-focus="openFocus" @close-auto-focus.prevent @escape-key-down="escape" @pointer-down-outside.prevent
      @keydown.capture="preserveInputKeys" @keydown.tab="wrapTab" @keydown.esc.stop="escape">
      <DialogTitle class="sr-only">Command palette</DialogTitle>
      <ComboboxRoot ref="combo" class="surface" open ignore-filter loop :highlight-on-hover="false"
        @pointerleave.capture="keepHighlightOnPointerExit"
        @highlight="active = typeof $event?.value === 'string' ? $event.value : undefined">
        <div class="command-search">
          <span aria-hidden="true">⌕</span>
          <ComboboxInput v-model="query" aria-label="Search commands" placeholder="Search chats and actions" spellcheck="false" />
        </div>
        <ComboboxContent class="command-results" aria-label="Command results" @escape-key-down="escape">
          <ComboboxGroup v-for="section in sections" :key="section.label" class="command-section" :heading="section.label">
            <ComboboxItem v-for="entry in section.entries" :key="entry.id" :value="entry.id" :disabled="!!entry.disabledReason" as-child
              @select.prevent="emit('choose', entry, false)">
              <div class="command-option" :tabindex="active === entry.id ? 0 : -1" :aria-selected="active === entry.id"
                :aria-keyshortcuts="entry.peek ? 'Enter Space' : 'Enter'" @keydown.space.capture="peek($event, entry)"
                @focus="selectFocusedResult(entry)" @keydown.up.down="moveResult($event, entry)">
                <i v-if="entry.target.kind !== 'action'" class="command-dot" aria-hidden="true"
                  :style="entry.hue ? { background: `var(--project-${entry.hue})` } : undefined" />
                <span class="command-label">{{ entry.label }}</span>
                <span v-if="entry.detail" class="command-detail">{{ entry.detail }}</span>
                <span v-if="entry.disabledReason" class="command-reason">{{ entry.disabledReason }}</span>
              </div>
            </ComboboxItem>
          </ComboboxGroup>
        </ComboboxContent>
        <p v-if="!sections.length" class="no-results" role="status">No matching commands.</p>
        <footer class="command-keys">
          <span><kbd>↑</kbd> <kbd>↓</kbd> move</span>
          <span><kbd>Enter</kbd> open</span>
          <span><kbd>Tab</kbd> then <kbd>Space</kbd> peek</span>
        </footer>
        <DialogClose class="command-close" aria-label="Close command palette">
          <span aria-hidden="true">×</span>
        </DialogClose>
      </ComboboxRoot>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.command-palette { position: fixed; z-index: 31; outline: none; inset: 12vh 0 auto; width: 620px; max-width: calc(100% - 2em - 6px); max-height: 78vh; margin: 0 auto; padding: 0; border: 1px solid var(--line-strong); border-radius: var(--chats-radius-bubble); background: var(--float); color: var(--text); box-shadow: var(--float-shadow); }
.command-backdrop { position: fixed; inset: 0; z-index: 30; background: rgb(0 0 0 / 45%); }
.surface { position: relative; display: flex; flex-direction: column; max-height: 76vh; }
.command-search { display: flex; align-items: center; gap: 10px; padding: 12px 46px 12px 16px; border-bottom: 1px solid var(--line); color: var(--muted); }
.command-search svg { flex: none; }
.command-search input { width: 100%; min-width: 0; padding: 4px 6px; border: 0; border-radius: var(--chats-radius-surface); outline: none; background: none; color: var(--text); font: 15px/1.4 var(--sans); }
.command-search input::placeholder { color: var(--muted); }
.command-results { overflow-y: auto; padding: 6px 8px; }
.command-section + .command-section { margin-block-start: 4px; }
.command-option { display: flex; align-items: baseline; gap: 8px; padding: 8px 10px; border-radius: var(--chats-radius-surface); cursor: pointer; }
.command-option:hover { background: var(--hover); }
.command-option[data-highlighted] { background: var(--selected); box-shadow: inset 0 0 0 1px var(--selected-line); }
.command-option[data-disabled] { cursor: default; color: var(--muted); background: transparent; flex-wrap: wrap; }
.command-reason { flex-basis: 100%; font-size: var(--chats-text-meta); }
.command-option:focus-visible, .command-close:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px; }
.command-option[data-highlighted]:focus-visible { outline-color: var(--text); outline-offset: -3px; }
.command-dot { align-self: center; flex: none; width: 8px; height: 8px; border-radius: var(--chats-radius-swatch); background: var(--blue); }
.command-label, .command-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.command-label { font-size: 13px; font-weight: 500; }
.command-detail { flex: 1; color: var(--muted); font-size: 12px; }
.command-close { position: absolute; inset: 10px 10px auto auto; display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: var(--chats-radius-control); background: none; color: var(--muted); cursor: pointer; }
.command-close:hover { background: var(--hover); color: var(--text); }
.no-results { margin: 8px 16px 16px; color: var(--muted); font-size: 13px; }
.command-keys { display: flex; flex-wrap: wrap; gap: 6px 14px; padding: 8px 14px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; }
kbd { padding: 1px 4px; border: 1px solid var(--line-strong); border-radius: var(--chats-radius-code); font: inherit; }
@media (max-width: 700px) {
  .command-option { min-height: 40px; }
  .command-close { inset: 6px 6px auto auto; width: 40px; height: 40px; }
}
</style>
