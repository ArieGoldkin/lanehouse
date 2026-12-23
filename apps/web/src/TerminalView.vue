<script lang="ts">
export const shellStartFailureMessage = "Could not start the shell. Check your login shell and project folder, then open a new shell.";
</script>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, shallowRef, useId, watch } from "vue";
import { Terminal as TerminalIcon } from "lucide-vue-next";
import type { Terminal } from "@lanehouse/contracts";
import type { TerminalFeed, TerminalViewState } from "./terminal-feed.ts";
import { createTerminalSurface, type CreateSurface, type Surface } from "./terminal-surface.ts";

const props = defineProps<{
  terminal: Terminal;
  controls: Pick<TerminalFeed, "select" | "input" | "setGrid" | "retry" | "resumeInput">;
  live: boolean;
  room?: boolean;
  suppressAutofocus?: boolean;
  createSurface?: CreateSurface;
}>();
const emit = defineEmits<{ leaveFocus: [] }>();
const host = shallowRef<HTMLElement>();
const retryButton = shallowRef<HTMLButtonElement>();
const keyboardHelpId = useId();
const state = shallowRef<TerminalViewState>({ mode: "attaching", truncated: false });
const controllable = computed(() => props.live && state.value.mode === "control" && props.terminal.lifecycle === "running");
const writable = computed(() => controllable.value && !state.value.inputPaused);
const startFailed = computed(() => props.terminal.exit?.reason === "start_failed");
const canRetry = computed(() => props.live && props.terminal.lifecycle === "running" && !startFailed.value && state.value.mode === "unavailable");
const labels: Record<TerminalViewState["mode"], string> = {
  attaching: "Opening terminal…",
  replaying: "Replaying output…",
  "read-only": "Read-only · Another viewer has control",
  control: "You have control",
  disconnected: "Waiting for connection…",
  unavailable: "Terminal output is unavailable",
  exited: "Terminal exited",
};
const label = computed(() => {
  if (startFailed.value) return shellStartFailureMessage;
  if (!props.live) return labels.disconnected;
  if (props.terminal.lifecycle === "exited" && (state.value.mode === "read-only" || state.value.mode === "control")) {
    return labels.exited;
  }
  return labels[state.value.mode];
});
const lifecycleLabels: Record<Terminal["lifecycle"], string> = {
  starting: "Starting", running: "Running", stopping: "Stopping", exited: "Exited", unknown: "Unavailable",
};

let surface: Surface | undefined;
let unbind: (() => void) | undefined;
// ChatRoom keeps a few terminal views alive across a room switch: away, a view keeps its surface but leaves the feed.
let away = false;

function focus() {
  if (retryButton.value) retryButton.value.focus();
  else surface?.focus();
}

function retry() {
  props.controls.retry();
  surface?.focus();
}

function resumeInput() {
  props.controls.resumeInput();
  surface?.focus();
}

onMounted(() => {
  if (!host.value) return;
  surface = (props.createSurface ?? createTerminalSurface)(host.value, {
    input: (bytes) => { if (!away && writable.value) props.controls.input(bytes); },
    grid: (grid) => { if (!away) props.controls.setGrid(grid); },
    keyboardHelpId,
    leaveFocus: () => emit("leaveFocus"),
    room: props.room,
  });
  bind();
  if (!props.suppressAutofocus) surface.focus();
});

function bind() {
  if (away || unbind || !surface || props.terminal.lifecycle === "starting" || props.terminal.lifecycle === "unknown") return;
  unbind = props.controls.select({
    target: { terminalId: props.terminal.id, holderEpoch: props.terminal.holderEpoch },
    surface,
    update: (value) => { state.value = value; },
  });
}

watch([() => props.controls, () => props.terminal.lifecycle], ([controls], [previous]) => {
  if (controls !== previous) {
    unbind?.();
    unbind = undefined;
  }
  bind();
});

watch(writable, (enabled) => surface?.setWritable(enabled), { flush: "sync" });

onDeactivated(() => {
  away = true;
  unbind?.();
  unbind = undefined;
});

onActivated(() => {
  if (!away) return;
  away = false;
  surface?.refreshTheme();
  bind();
  if (!props.suppressAutofocus) surface?.focus();
});

onBeforeUnmount(() => {
  unbind?.();
  surface?.dispose();
});

defineExpose({ focus });
</script>

<template>
  <section class="terminal-view" :class="{ 'room-terminal-view': room }" :aria-label="terminal.name">
    <div class="terminal-detail" :class="{ 'terminal-strip': room }">
      <template v-if="room">
        <TerminalIcon :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="terminal-name">{{ terminal.name }}</span>
        <span>{{ lifecycleLabels[terminal.lifecycle] }}</span>
      </template>
      <p role="status">{{ label }}</p>
      <button v-if="canRetry" ref="retryButton" type="button" class="text-button" @click="retry">
        Try again
      </button>
      <div v-if="room && $slots.actions" class="terminal-strip-actions"><slot name="actions" /></div>
    </div>
    <p :id="keyboardHelpId" class="terminal-notice">Press Shift+Escape to leave the terminal.</p>
    <p v-if="state.truncated" class="terminal-notice">History is incomplete. Some earlier output is unavailable.</p>
    <div v-if="state.inputPaused" class="terminal-notice">
      <p role="alert">Input could not be confirmed. Queued input was discarded. Check the terminal before resuming.</p>
      <button v-if="controllable" type="button" class="text-button" @click="resumeInput">Resume input</button>
    </div>
    <p v-if="state.error" class="terminal-notice" role="alert">{{ state.error }}</p>
    <div class="terminal-scroll">
      <div ref="host" class="terminal-host"></div>
    </div>
  </section>
</template>

<style scoped>
.room-terminal-view { border: 0; border-radius: 0; background: var(--bg); }
.terminal-strip {
  min-height: var(--chats-compact-row-height);
  padding: 0 var(--chats-space-24);
  border: 0;
  font-size: var(--chats-text-small);
  gap: var(--chats-space-4) var(--chats-space-8);
}
.terminal-name { min-width: 0; color: var(--text); font-weight: 500; overflow-wrap: anywhere; }
.terminal-strip > svg { flex: none; }
.terminal-strip-actions { display: flex; flex-wrap: wrap; margin-inline-start: auto; gap: var(--chats-space-4); }
.room-terminal-view .terminal-notice {
  padding: var(--chats-space-4) var(--chats-space-24);
  border: 0;
  font-size: var(--chats-text-small);
}
.room-terminal-view .terminal-scroll {
  margin: 0;
  background: light-dark(var(--code), var(--bg));
}
.room-terminal-view .terminal-host { inset: var(--chats-space-8) var(--chats-space-16); }
@media (max-width: 900px) {
  .terminal-strip, .room-terminal-view .terminal-notice { padding-inline: var(--chats-space-16); }
}
</style>
