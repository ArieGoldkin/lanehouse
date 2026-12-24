<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useId } from "vue";
import { FileText, X } from "lucide-vue-next";
import type { ChatStepOutputPage } from "@lanehouse/contracts";

const props = defineProps<{ title: string; read: (offset?: number, signal?: AbortSignal) => Promise<ChatStepOutputPage> }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();
const body = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const headingId = useId();
const text = ref("");
const previous = ref<number>();
const partial = ref<"provider" | "limit" | "missing">();
const totalBytes = ref<number>();
const loading = ref(false);
const failed = ref(false);
const received = ref(false);
const lifetime = new AbortController();
let frameSize: ResizeObserver | undefined;
onUnmounted(() => {
  lifetime.abort();
  frameSize?.disconnect();
});
const description = computed(() => {
  if (partial.value === "limit") return "Part of the output · Last 256 KiB";
  if (partial.value) return (partial.value === "missing" ? "Part of the output · Saved output unavailable" : "Part of the output")
    + (totalBytes.value ? " · " + totalBytes.value.toLocaleString() + " bytes reported" : "");
  return "Full output";
});

async function read(offset?: number) {
  if (loading.value) return;
  loading.value = true;
  failed.value = false;
  try {
    const page = await props.read(offset, lifetime.signal);
    if (lifetime.signal.aborted) return;
    if (page.state !== "ready") throw new Error("Output unavailable");
    text.value = page.text + text.value;
    partial.value = page.partial;
    totalBytes.value = page.totalBytes;
    previous.value = page.previous;
    received.value = true;
  } catch {
    if (!lifetime.signal.aborted) failed.value = true;
  } finally {
    loading.value = false;
  }
  await nextTick();
  if (body.value && offset === undefined) body.value.scrollTop = body.value.scrollHeight;
  if (offset !== undefined && previous.value === undefined) body.value?.focus({ preventScroll: true });
}

onMounted(() => {
  const panel = dialog.value;
  const pane = panel?.parentElement;
  if (!panel || !pane) return;
  // A modal lives in the top layer. Fit it to the conversation rather than the viewport.
  const fit = () => {
    const { top, right, width, height } = pane.getBoundingClientRect();
    const reserved = Number.parseFloat(getComputedStyle(pane).marginRight) || 0;
    panel.style.setProperty("--step-output-top", `${top}px`);
    panel.style.setProperty("--step-output-right", `${document.documentElement.clientWidth - right - reserved}px`);
    panel.style.setProperty("--step-output-width", `${width + reserved}px`);
    panel.style.setProperty("--step-output-height", `${height}px`);
  };
  fit();
  frameSize = new ResizeObserver(fit);
  frameSize.observe(pane);
  frameSize.observe(document.documentElement);
  panel.showModal();
  closeButton.value?.focus();
  void read();
});
</script>

<template>
  <dialog ref="dialog" class="step-output-panel" :aria-labelledby="headingId" @cancel.prevent="emit('close')">
    <header>
      <FileText :size="16" :stroke-width="1.75" aria-hidden="true" />
      <h3 :id="headingId">{{ title }}</h3>
      <button ref="closeButton" class="icon-button" type="button" aria-label="Close output" @click="emit('close')">
        <X :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </header>
    <div ref="body" class="step-output-body" tabindex="0" aria-label="Step output" :aria-busy="loading">
      <p v-if="loading && !received" role="status">Reading saved output…</p>
      <p v-if="failed" role="status">{{ received ? 'Earlier output is unavailable.' : 'Saved output is unavailable.' }}</p>
      <button v-if="previous !== undefined" class="chats-ghost" type="button" :disabled="loading" @click="read(previous)">Load earlier output</button>
      <pre v-if="received">{{ text }}</pre>
    </div>
    <footer v-if="received" role="status">{{ description }}</footer>
  </dialog>
</template>

<style scoped>
.step-output-panel {
  position: fixed;
  inset: var(--step-output-top) var(--step-output-right) auto auto;
  margin: 0;
  inline-size: min(410px, 38vw);
  max-inline-size: var(--step-output-width);
  block-size: var(--step-output-height);
  max-block-size: 100%;
  padding: 0;
  border: 0;
  border-inline-start: 1px solid var(--line);
  background: var(--bg);
  color: var(--text);
}
.step-output-panel[open] { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; }
.step-output-panel::backdrop { background: transparent; }
header, footer { display: flex; align-items: center; gap: 8px; padding: 8px 14px; }
header h3 { flex: 1; min-width: 0; margin: 0; font: 600 var(--chats-text-base) var(--sans); overflow-wrap: anywhere; }
header > svg { flex: none; }
header button { display: grid; place-items: center; margin-inline-start: auto; }
footer { min-height: 42px; border-top: 1px solid var(--line); font-size: var(--chats-text-small); }
.step-output-body { min-width: 0; overflow: auto; overscroll-behavior: contain; padding: 0 14px 14px; }
.step-output-body :is(pre, p) { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.step-output-body pre { font: var(--chats-text-small)/1.5 var(--mono); }
.step-output-body button { margin-block: 4px 8px; }
@media (max-width: 700px) {
  .step-output-panel { inline-size: 100%; border: 0; }
  header button, .step-output-body button { min-width: 40px; min-height: 40px; }
}
</style>
