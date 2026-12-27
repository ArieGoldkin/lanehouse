<script setup lang="ts">
import { onMounted, onUnmounted, ref, useId, watch } from "vue";
import type { ChatHelpers } from "@lanehouse/contracts";

const props = defineProps<{ entryId?: string; read: (id?: string, version?: number, stop?: boolean) => Promise<ChatHelpers | undefined> }>();
const emit = defineEmits<{ close: [] }>();
const pane = ref<HTMLElement>();
const close = ref<HTMLButtonElement>();
const label = useId();
const rows = ref<ChatHelpers["rows"]>([]);
const detail = ref<ChatHelpers["detail"]>();
const selected = ref(props.entryId);
const more = ref(false);
const error = ref("");
const busy = ref(false);
let timer: ReturnType<typeof setInterval>;
let readAt = -Infinity;
let closed = false;

async function refresh(stop = false) {
  if (busy.value || document.visibilityState !== "visible" || !pane.value?.getClientRects().length) return;
  const now = performance.now();
  if (!stop && now - readAt < 3000) return;
  if (!stop) readAt = now;
  else close.value?.focus();
  const id = selected.value;
  busy.value = true;
  const result = await props.read(id, detail.value?.id === id ? detail.value?.version : undefined, stop);
  busy.value = false;
  if (closed || id !== selected.value) return;
  if (!result) { error.value = stop ? "Could not stop this activity." : "Details are not available."; return; }
  rows.value = result.rows;
  more.value = !!result.more;
  error.value = result.stopFailed ? "Could not stop this activity." : "";
  if (result.detail) {
    const prior = detail.value?.id === result.detail.id && detail.value.version === result.detail.version ? detail.value : undefined;
    detail.value = { ...prior, ...result.detail };
    selected.value = result.detail.id;
  } else if (detail.value?.version !== 0) detail.value = undefined;
}

function select(id?: string) {
  if (id === selected.value) return;
  selected.value = id;
  detail.value = undefined;
  error.value = "";
  void refresh();
}
watch(() => props.entryId, select);
onMounted(() => { close.value?.focus(); void refresh(); timer = setInterval(() => void refresh(), 3100); });
onUnmounted(() => { closed = true; clearInterval(timer); });
</script>

<template>
  <aside ref="pane" class="helper-details-panel" :aria-labelledby="label" @keydown.esc.stop="emit('close')">
    <header><h3 :id="label">Helper details</h3><button ref="close" class="chats-ghost" type="button"
      aria-label="Close helper details" @click="emit('close')">Close</button></header>
    <p v-if="error" role="status">{{ error }}</p>
    <ul v-if="rows.length" class="helper-list" aria-label="Helpers and commands">
      <li v-for="row in rows" :key="row.id"><button class="chats-ghost" type="button" :aria-pressed="selected === row.id" @click="select(row.id)">
        {{ row.name }} · {{ row.kind }} · {{ row.state }}</button></li>
    </ul>
    <p v-if="more">Showing the newest 40 helpers and commands.</p>
    <p v-if="!busy && !rows.length && !selected">No helpers or commands yet.</p>
    <p v-if="selected && !detail" role="status">{{ busy ? 'Reading details…' : 'Details are not available.' }}</p>
    <section v-if="detail" :aria-label="detail.name">
      <header><h4>{{ detail.name }}</h4><button v-if="detail.state === 'Running'" class="chats-ghost" type="button"
        :aria-label="`Stop ${detail.name}`" :disabled="busy" @click="refresh(true)">Stop</button></header>
      <p><span>{{ detail.state }}</span> · {{ detail.elapsed === undefined ? 'Duration not available' : `${Math.floor(detail.elapsed / 1000)} s` }}</p>
      <strong>{{ detail.kind === 'helper' ? 'Asked' : 'Command' }}</strong>
      <pre>{{ detail.prompt ?? 'Not available' }}</pre>
      <template v-if="detail.kind === 'helper'">
        <strong>Steps</strong><p v-if="detail.earlier">{{ detail.earlier }} earlier steps not shown</p>
        <ol v-if="detail.steps?.length"><li v-for="(step, index) in detail.steps" :key="index">{{ step }}</li></ol>
        <p v-else>Steps not available</p>
        <strong>Result</strong><pre>{{ detail.result ?? 'Not available' }}</pre>
      </template>
      <template v-else><strong>Output</strong><pre>{{ detail.output ?? 'Claude did not send the output' }}</pre></template>
    </section>
  </aside>
</template>

<style scoped>
.helper-details-panel { position: absolute; inset: 0; z-index: 5; min-width: 0; overflow: auto; overscroll-behavior: contain;
  padding: 12px; background: var(--bg); color: var(--text); border-inline-start: 1px solid var(--line); overflow-wrap: anywhere; }
header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
h3, h4, p, pre { margin: 0 0 6px; }
pre { white-space: pre-wrap; }
.helper-list { list-style: none; padding: 0; }
button { text-align: start; min-height: 32px; white-space: normal; }
button[aria-pressed="true"] { color: var(--text); font-weight: 650; }
@media (min-width: 901px) { .helper-details-panel { inset-inline: 100% auto; width: min(400px, 35vw); } }
@media (max-width: 700px) { button { min-height: 40px; } }
</style>
