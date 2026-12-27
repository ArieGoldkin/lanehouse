<script lang="ts">
import { onUnmounted, ref } from "vue";

export type ComposerMode = "empty" | "send" | "stop" | "queue" | "stopping" | "force";
const HOLD_MS = 500;

// For half a second after hold(), a press or an Enter was meant for the state before, and is ignored.
export function useHold() {
  const held = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onUnmounted(() => clearTimeout(timer));
  return { held, hold() {
    held.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => { held.value = false; }, HOLD_MS);
  } };
}
</script>

<script setup lang="ts">
import { computed, watch } from "vue";
import { ArrowUp, ArrowUpFromLine, Square } from "lucide-vue-next";

// The composer's one button. It keeps its place, and what it does follows the chat. `turn`: the running reply it stops.
const props = defineProps<{ mode: ComposerMode; turn?: string; disabled: boolean; dictating?: boolean }>();
const emit = defineEmits<{ press: []; heldSend: [] }>();
const NAMES: Record<ComposerMode, string> = {
  empty: "Send, nothing written yet", send: "Send", stop: "Stop", queue: "Queue message", stopping: "Stopping", force: "Stop chat",
};
const name = computed(() => props.dictating ? `Finish dictation and ${props.mode === "queue" ? "queue" : "send"}` : NAMES[props.mode]);
const icon = computed(() => props.mode === "queue" ? "queue" : props.mode === "empty" || props.mode === "send" ? "send" : "stop");

// A press aimed at the state before must not do what the new one does. An empty box did nothing, so Send starts at once.
// A queued message can start its reply in the same moment as the last one ends, with the mode still Stop.
const { held, hold } = useHold();
watch([() => props.mode, () => props.turn], ([mode, turn], [before, previous]) => {
  if (before !== "empty" || mode !== "send" || turn !== previous) hold();
}, { flush: "sync" });

let start: { mode: ComposerMode; turn?: string; keyboard: boolean } | undefined;
function startPress(event: Event) {
  if (event instanceof KeyboardEvent && event.repeat) return event.preventDefault();
  start = { mode: props.mode, turn: props.turn, keyboard: event.type === "keydown" };
}
function cancelPress() { start = undefined; }
function press(event: MouseEvent) {
  const started = start?.keyboard === (event.detail === 0) ? start : undefined;
  cancelPress();
  const changed = started && (started.mode !== props.mode || started.turn !== props.turn);
  if (changed || (held.value && props.mode !== "send")) {
    if (props.mode === "send") emit("heldSend");
    return;
  }
  emit("press");
}
</script>

<template>
  <button class="composer-button" type="button" :data-mode="mode" :aria-label="name" :title="name"
    :disabled="disabled" :aria-disabled="held && mode !== 'send' || undefined"
    @pointerdown="startPress" @pointercancel="cancelPress" @keydown.space="startPress" @keydown.enter="startPress"
    @blur="cancelPress" @click="press">
    <span class="composer-icons" aria-hidden="true">
      <ArrowUp :size="18" :stroke-width="1.75" :data-shown="icon === 'send' || undefined" />
      <Square :size="12" :stroke-width="1.75" fill="currentColor" :data-shown="icon === 'stop' || undefined" />
      <ArrowUpFromLine :size="18" :stroke-width="1.75" :data-shown="icon === 'queue' || undefined" />
    </span>
    <span v-if="mode === 'force'">Stop chat</span>
    <svg v-if="mode === 'stop' || mode === 'queue'" class="composer-ring" viewBox="0 0 44 44" fill="none" aria-hidden="true">
      <circle cx="22" cy="22" r="20.5" stroke="currentColor" stroke-width="2" stroke-dasharray="34 95" stroke-linecap="round" />
    </svg>
  </button>
</template>

<style scoped>
.composer-button {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: var(--chats-space-4);
  min-width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: var(--chats-radius-pill);
  background: var(--code);
  color: var(--muted);
  font: 500 var(--chats-text-label) var(--sans);
  cursor: pointer;
  transition: background var(--d-m) var(--ease-out), color var(--d-m), transform var(--d-s) var(--ease-out);
}
.composer-button:is([data-mode="send"], [data-mode="queue"]):not(:disabled) { background: var(--accent); color: var(--on-accent); }
.composer-button:is([data-mode="stop"], [data-mode="stopping"], [data-mode="force"]) { background: var(--text); color: var(--bg); }
.composer-button[data-mode="force"] { padding-inline: var(--chats-space-12); }
.composer-button:disabled { cursor: default; }
.composer-button[data-mode="stopping"], .composer-button[data-mode="stop"]:disabled, .composer-button[data-mode="force"]:disabled { opacity: 0.55; }
.composer-button:not(:disabled):hover { filter: brightness(1.12); }
.composer-button:not(:disabled):active { transform: scale(0.92); }
.chats-view .composer-button:focus-visible { outline-offset: 3px; }
.composer-icons { position: relative; width: 18px; height: 18px; }
.composer-icons svg {
  position: absolute;
  inset: 0;
  margin: auto;
  opacity: 0;
  transform: scale(0.6);
  transition: opacity var(--d-m), transform var(--d-m) var(--ease-out);
}
.composer-icons svg[data-shown] { opacity: 1; transform: none; }
.composer-ring { position: absolute; inset: -4px; color: var(--blue); pointer-events: none; animation: composer-ring 1.4s linear infinite; }
@keyframes composer-ring { to { transform: rotate(1turn); } }
@media (max-width: 700px) {
  .composer-button { min-width: 40px; height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  .composer-button { transition: background var(--d-s), color var(--d-s); }
  .composer-button:not(:disabled):active, .composer-icons svg { transform: none; }
  .composer-icons svg { transition: opacity var(--d-s); }
  .composer-ring { animation: none; }
}
</style>
