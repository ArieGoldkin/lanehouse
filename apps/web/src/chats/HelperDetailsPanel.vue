<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { Check, CircleStop, LoaderCircle, Wrench, X } from "lucide-vue-next";
import type { ChatHelpers } from "@lanehouse/contracts";

const props = defineProps<{ selection: { entryId?: string; codex?: boolean }; read: (id?: string, version?: number, stop?: boolean) => Promise<ChatHelpers | undefined> }>();
const emit = defineEmits<{ close: [] }>();
const pane = ref<HTMLElement>();
const close = ref<HTMLButtonElement>();
const rows = ref<ChatHelpers["rows"]>([]);
const detail = ref<ChatHelpers["detail"]>();
const selected = ref(props.selection.entryId);
const more = ref(false);
const error = ref("");
const busy = ref(false);
type Row = ChatHelpers["rows"][number];
const running = (row: Row) => row.state === "Running" || row.state === "Stopping";
const icons = { Running: LoaderCircle, Stopping: LoaderCircle, Finished: Check, Failed: X, Stopped: CircleStop, Ended: CircleStop };
const grouped = computed(() => {
  const used = new Set<string>();
  function branch(row: Row, depth = 0): { row: Row; name: string; depth: number }[] {
    if (used.has(row.id)) return [];
    used.add(row.id);
    const owner = depth === 0 && rows.value.find((other) => other.id === row.parent && running(other) !== running(row));
    return [{ row, name: owner ? `${row.name} · under ${owner.name}` : row.name, depth }, ...rows.value.filter((child) =>
      child.parent === row.id && running(child) === running(row)).flatMap((child) => branch(child, depth + 1))];
  }
  return rows.value.filter((row) => !rows.value.some((owner) => owner.id === row.parent && running(owner) === running(row))).flatMap((row) => branch(row))
    .concat(rows.value.flatMap((row) => branch(row)));
});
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
  const prior = detail.value;
  busy.value = true;
  const result = await props.read(id, prior?.id === id ? prior?.version : undefined, stop);
  busy.value = false;
  if (closed) return;
  if (id !== selected.value) { void refresh(); return; }
  if (!result) { error.value = stop ? "Could not stop this activity." : "Details are not available."; return; }
  rows.value = result.rows;
  more.value = !!result.more;
  error.value = result.stopFailed ? "Could not stop this activity." : "";
  if (result.detail) {
    const keep = prior?.id === result.detail.id && (stop || prior?.version === result.detail.version);
    detail.value = { ...(keep && prior), ...result.detail };
    selected.value = result.detail.id;
  } else if (!stop && prior?.version !== 0) {
    detail.value = undefined;
    if (id) error.value = "Details are not available.";
  }
}

function select(id?: string) {
  if (id === selected.value) return;
  selected.value = id;
  detail.value = undefined;
  error.value = "";
  readAt = -Infinity;
  void refresh();
}
watch(() => props.selection, ({ entryId }) => select(entryId));
onMounted(() => { close.value?.focus(); void refresh(); timer = setInterval(() => void refresh(), 3100); });
onUnmounted(() => { closed = true; clearInterval(timer); });
</script>

<template>
  <aside ref="pane" class="work-panel" aria-label="Helper details">
    <header><h2>Helper details</h2><button ref="close" class="icon-button" type="button"
      aria-label="Close helper details" @click="emit('close')"><X :size="16" :stroke-width="1.75" aria-hidden="true" /></button></header>
    <div class="work-body">
    <p v-if="error" role="status">{{ error }}</p>
    <ul v-if="rows.length" class="helper-list" aria-label="Helpers and commands">
      <li v-for="{ row, name, depth } in grouped" :key="row.id" :style="{ paddingInlineStart: `${Math.min(depth, 4) * 12}px` }">
        <button class="chats-ghost" type="button" :aria-label="`${name} · ${row.kind} · ${row.state}`" :aria-pressed="selected === row.id"
          :data-state="row.state" @click="select(row.id)"><component :is="icons[row.state]" :size="16" aria-hidden="true" />
          <span class="helper-name" :title="name">{{ name }}</span><small>{{ row.kind === 'command' ? 'Command · ' : '' }}{{ row.state }}</small></button></li>
    </ul>
    <p v-if="more">Showing the first 40 helpers and commands.</p>
    <p v-if="!busy && !rows.length && !selected">No helpers or commands yet.</p>
    <p v-if="selected && !detail && !error" role="status">Reading details…</p>
    <section v-if="detail" :aria-label="detail.name">
      <div class="helper-heading"><h3 class="helper-name" :title="detail.name">{{ detail.name }}</h3><button v-if="detail.state === 'Running' && detail.canStop !== false" class="chats-ghost" type="button"
        :aria-label="`Stop ${detail.name}`" :disabled="busy" @click="refresh(true)">Stop</button></div>
      <p><span>{{ detail.state }}</span><template v-if="detail.elapsed !== undefined"> · {{ Math.floor(detail.elapsed / 1000) }} s</template>
        <template v-else-if="!selection.codex"> · Duration not available</template></p>
      <template v-if="detail.prompt || !selection.codex"><strong>{{ detail.kind === 'helper' ? 'Asked' : 'Command' }}</strong>
        <component :is="detail.kind === 'helper' ? 'p' : 'pre'">{{ detail.prompt ?? 'Not available' }}</component></template>
      <template v-if="detail.kind === 'helper'">
        <p v-if="detail.resumed">This helper ran more than once. The steps cover all its runs.</p>
        <strong v-if="detail.steps?.length || !selection.codex">Steps</strong><p v-if="detail.earlier">{{ detail.earlier }} earlier steps not shown</p>
        <p v-if="detail.moreSteps">Earlier steps are not shown</p>
        <ol v-if="detail.steps?.length" class="helper-steps" aria-label="Steps"><li v-for="(step, index) in detail.steps" :key="index">
          <Wrench :size="16" aria-hidden="true" /><span>{{ step }}</span></li></ol>
        <p v-else-if="!selection.codex">{{ running(detail) ? 'No steps yet' : 'Steps not available' }}</p>
        <p v-else-if="!detail.prompt && !detail.result">Codex did not provide helper details.</p>
        <template v-if="selection.codex ? detail.result : !running(detail)"><strong>{{ running(detail) ? 'Last message' : 'Result' }}</strong>
          <p>{{ detail.result ?? 'Not available' }}</p></template>
      </template>
      <template v-else><p v-if="detail.state !== 'Stopped' && detail.exitCode !== undefined">Exit code {{ detail.exitCode }}</p>
        <strong>Output</strong><pre>{{ detail.output || (selection.codex ? 'Codex did not send the output' : 'Claude did not send the output') }}</pre></template>
    </section>
    </div>
  </aside>
</template>

<style scoped>
.helper-list, .helper-steps { list-style: none; padding: 0; }
.helper-list button { display: flex; width: 100%; min-width: 0; justify-content: start; text-align: start; }
.helper-list button[aria-pressed="true"] { background: var(--active); color: var(--text); }
.helper-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.helper-list small, .helper-steps svg { color: var(--muted); flex: none; }
[data-state="Running"] svg, [data-state="Stopping"] svg { color: var(--accent); }
[data-state="Finished"] svg { color: var(--green); }
[data-state="Failed"] svg { color: var(--red); }
[data-state="Stopped"] svg { color: var(--amber); }
section { margin-block-start: 16px; padding-block-start: 12px; border-block-start: 1px solid var(--line); }
.helper-heading, .helper-steps li { display: flex; align-items: center; gap: var(--chats-space-8); min-height: 30px; }
p, pre, .helper-steps span { white-space: pre-wrap; overflow-wrap: anywhere; }
p, pre, ol { margin-block: 3px 9px; }
</style>
