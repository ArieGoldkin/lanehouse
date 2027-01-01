<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { Check, ChevronDown, CircleStop, Terminal, Wrench, X } from "lucide-vue-next";
import type { ChatHelpers } from "@lanehouse/contracts";
import Lamp from "./Lamp.vue";
import { helperTime } from "./helper-time.ts";

const props = defineProps<{ selection: { entryId?: string; codex?: boolean }; hiddenCommands?: number; read: (id?: string, version?: number, stop?: boolean) => Promise<ChatHelpers | undefined> }>();
const emit = defineEmits<{ close: [] }>();
const pane = ref<HTMLElement>();
const close = ref<HTMLButtonElement>();
const rows = ref<ChatHelpers["rows"]>([]);
const detail = ref<ChatHelpers["detail"]>();
const selected = ref(props.selection.entryId);
const truncated = ref(false);
const more = computed(() => truncated.value || props.hiddenCommands || 0);
const error = ref("");
const busy = ref(false);
type Row = ChatHelpers["rows"][number];
const running = (row: Row) => row.state === "Running" || row.state === "Stopping";
const exceptional = (state: Row["state"]) => state === "Stopping" || state === "Failed" || state === "Stopped" ? state : "";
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
const groups = computed(() => ({ active: grouped.value.filter(({ row }) => running(row)), ended: grouped.value.filter(({ row }) => !running(row)) }));
const fold = ref<boolean>();
const selectedEnded = computed(() => groups.value.ended.some(({ row }) => row.id === selected.value) || !!detail.value && !running(detail.value));
const showEnded = computed(() => selectedEnded.value || (fold.value ?? !groups.value.active.length));
const foldLabel = computed(() => {
  const failed = groups.value.ended.filter(({ row }) => row.state === "Failed").length;
  const stopped = groups.value.ended.filter(({ row }) => row.state === "Stopped").length;
  const ended = groups.value.ended.filter(({ row }) => row.state === "Ended").length;
  const finished = groups.value.ended.length - failed - stopped - ended;
  return [finished && `${finished} finished`, failed && `${failed} failed`, stopped && `${stopped} stopped`, ended && `${ended} ended`].filter(Boolean).join(", ");
});
function toggleEnded() {
  fold.value = !showEnded.value;
  if (!fold.value && selectedEnded.value) select(undefined);
}
const prompt = ref<HTMLElement>();
const full = ref(false);
const clipped = ref(false);
watch([prompt, () => detail.value?.prompt], ([box], _, cleanup) => {
  if (!box) return;
  const measure = new ResizeObserver(() => { if (!full.value) clipped.value = box.scrollHeight > box.clientHeight; });
  measure.observe(box);
  cleanup(() => measure.disconnect());
}, { flush: "post" });
const output = ref<HTMLElement>();
watch(() => [detail.value?.id, detail.value?.output] as const, async ([id], [before]) => {
  const box = output.value;
  const atEnd = id !== before || !box || box.scrollHeight - box.clientHeight - box.scrollTop <= 2;
  await nextTick();
  if (atEnd && output.value && detail.value?.id === id) output.value.scrollTop = output.value.scrollHeight;
});
const meta = computed(() => detail.value && [helperTime(detail.value.elapsed), exceptional(detail.value.state),
  detail.value.exitCode && `Exit code ${detail.value.exitCode}`, detail.value.resumed && "Ran more than once"].filter(Boolean).join(" · "));
watch(rows, () => {
  const focused = document.activeElement as HTMLElement | null;
  if (!focused?.dataset.helperRow || !pane.value?.contains(focused)) return;
  const id = CSS.escape(focused.dataset.helperRow);
  void nextTick(() => {
    if (document.activeElement !== document.body) return;
    (pane.value?.querySelector<HTMLElement>(`[data-helper-row="${id}"]`) ?? pane.value?.querySelector<HTMLElement>(".helper-fold") ?? close.value)?.focus({ preventScroll: true });
  });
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
  const result = await props.read(id ?? (fold.value !== undefined ? "rows" : undefined), prior?.id === id ? prior?.version : undefined, stop);
  busy.value = false;
  if (closed) return;
  if (id !== selected.value) { void refresh(); return; }
  if (!result) { error.value = stop ? "Could not stop this activity." : "Details are not available."; return; }
  rows.value = result.rows;
  truncated.value = !!result.more;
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
  full.value = false;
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
    <header><h2>Helpers</h2><button ref="close" class="icon-button" type="button"
      aria-label="Close helper details" @click="emit('close')"><X :size="16" :stroke-width="1.75" aria-hidden="true" /></button></header>
    <div class="work-body">
    <p v-if="error" role="status">{{ error }}</p>
    <ul v-if="rows.length" class="helper-list" aria-label="Helpers and commands">
      <template v-for="(items, group) in groups" :key="group">
        <li v-if="group === 'ended' && items.length" class="helper-divider"><button class="chats-ghost helper-fold" type="button"
          :aria-expanded="showEnded" @click="toggleEnded"><ChevronDown :size="12" aria-hidden="true" />{{ foldLabel }}</button></li>
        <li v-for="{ row, name, depth } in group === 'active' || showEnded ? items : []" :key="row.id"
          :style="{ paddingInlineStart: `${Math.min(depth, 4) * 12}px` }">
          <button class="chats-ghost" type="button" :aria-label="`${name} · ${row.kind} · ${row.state}`" :aria-pressed="selected === row.id"
            :data-helper-row="row.id" :data-state="row.state" :data-ended="group === 'ended' || undefined" @click="select(row.id)">
            <Lamp v-if="running(row)" status="working" />
            <component v-else :is="row.state === 'Finished' ? Check : row.state === 'Failed' ? X : CircleStop" :size="12" aria-hidden="true" />
            <Terminal v-if="row.kind === 'command'" :size="12" aria-hidden="true" />
            <span class="helper-name" :title="name">{{ name }}</span><small v-if="exceptional(row.state)">{{ exceptional(row.state) }}</small>
            <small v-if="row.elapsed !== undefined" class="helper-time">{{ helperTime(row.elapsed) }}</small>
          </button></li>
        <li v-if="more && group === (more === true ? 'ended' : 'active')" class="helper-meta">{{ more === true ? "Showing the first 40 helpers and commands." : `and ${more} more, started by helpers` }}</li>
      </template>
    </ul>
    <p v-if="!busy && !rows.length && !selected">{{ typeof more === "number" && more > 0 ? `and ${more} more, started by helpers` : "No helpers or commands yet." }}</p>
    <p v-if="selected && !detail && !error" role="status">Reading details…</p>
    <section v-if="detail" :aria-label="detail.name">
      <div class="helper-heading"><h3 class="helper-name" :title="detail.name">{{ detail.name }}</h3><button v-if="detail.state === 'Running' && detail.canStop !== false" class="chats-ghost" type="button"
        :aria-label="`Stop ${detail.name}`" :disabled="busy" @click="refresh(true)">Stop</button></div>
      <p v-if="meta" class="helper-meta helper-time">{{ meta }}</p>
      <template v-if="detail.prompt"><h4>{{ detail.kind === 'helper' ? 'Asked' : 'Command' }}</h4>
        <component ref="prompt" :is="detail.kind === 'helper' ? 'p' : 'pre'" :class="{ 'helper-preview': !full }">{{ detail.prompt }}</component>
        <button v-if="clipped || full" class="chats-ghost helper-more" type="button" :aria-expanded="full"
          @click="full = !full">{{ full ? 'Show less' : 'Show all' }}</button></template>
      <template v-if="detail.steps?.length || detail.earlier || detail.moreSteps"><h4>Steps</h4>
        <p v-if="detail.earlier">{{ detail.earlier }} earlier steps not shown</p><p v-if="detail.moreSteps">Earlier steps are not shown</p>
        <ol v-if="detail.steps?.length" class="helper-steps" aria-label="Steps"><li v-for="(step, index) in detail.steps" :key="index">
          <Wrench :size="14" aria-hidden="true" /><span>{{ step }}</span></li></ol></template>
      <template v-if="detail.result"><h4>{{ running(detail) ? 'Last message' : 'Result' }}</h4><p>{{ detail.result }}</p></template>
      <template v-if="detail.output"><h4>Output</h4><pre :key="detail.id" ref="output" class="helper-output" tabindex="0" role="region" aria-label="Output">{{ detail.output }}</pre></template>
    </section>
    </div>
  </aside>
</template>

<style scoped>
.helper-list, .helper-steps { list-style: none; padding: 0; margin: 0; }
.helper-list button { display: flex; width: 100%; min-width: 0; min-height: 32px; justify-content: start; gap: var(--chats-space-8); text-align: start; }
.helper-list button[aria-pressed="true"] { background: var(--selected); box-shadow: inset 0 0 0 1px var(--selected-line); color: var(--text); }
.helper-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.helper-list [data-lamp-status="working"] { margin-inline: 1.5px; }
.helper-list small, .helper-list svg, .helper-steps svg { color: var(--muted); flex: none; }
.helper-list [data-ended] .helper-name { color: var(--muted); }
.helper-divider { border-block-start: 1px solid var(--line); margin-block-start: var(--chats-space-4); }
.helper-list .helper-fold { color: var(--muted); font-size: var(--chats-text-small); }
.helper-fold[aria-expanded="false"] svg { transform: rotate(-90deg); }
.helper-time { font-variant-numeric: tabular-nums; }
.helper-meta, h4 { color: var(--muted); font-size: var(--chats-text-small); }
h4 { margin-block: var(--chats-space-8) var(--chats-space-4); font-weight: 500; }
section { margin-block-start: var(--chats-space-12); padding-block-start: var(--chats-space-8); border-block-start: 1px solid var(--line); }
.helper-heading, .helper-steps li { display: flex; align-items: baseline; gap: var(--chats-space-8); min-height: 28px; }
.helper-preview { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
pre.helper-preview { -webkit-line-clamp: 3; padding-block: 0; border-block: var(--chats-space-8) solid var(--bg); }
pre { background: var(--bg); border-radius: var(--chats-radius-control); padding: var(--chats-space-8); font: var(--chats-text-small)/1.5 var(--mono); }
.helper-output { max-height: min(16rem, 40dvh); overflow: auto; overscroll-behavior: contain; }
p, pre, .helper-steps span { white-space: pre-wrap; overflow-wrap: anywhere; }
p, pre { margin-block: var(--chats-space-4) var(--chats-space-8); }
@media (max-width: 700px), (pointer: coarse) {
  .helper-list button, .helper-more { min-height: 40px; }
}
</style>
