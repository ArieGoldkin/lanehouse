<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { ChevronUp } from "lucide-vue-next";
import type { ChatHelpers, ChatTasks } from "@lanehouse/contracts";
import Lamp from "./Lamp.vue";
import { helperTime } from "./helper-time.ts";
import { guardClick, rowGuard } from "./row-moves.ts";

const props = defineProps<{ tasks: ChatTasks; enabled: boolean; panelOpen?: boolean;
  rows?: (ChatHelpers & { hiddenCommands: number }) | null; read: () => Promise<ChatHelpers | undefined> }>();
const emit = defineEmits<{ details: [origin: HTMLElement, id?: string]; focusComposer: [] }>();
const head = ref<HTMLButtonElement>();
const list = ref<HTMLUListElement>();
const open = ref(false);
const loaded = ref(false);
const guard = rowGuard();
const count = computed(() => [[props.tasks.helpers, "helper"], [props.tasks.commands, "command"]]
  .flatMap(([n, kind]) => n ? [`${n} ${kind}${n === 1 ? "" : "s"}`] : []).join(" and "));
const extra = computed(() => props.tasks.helpers + props.tasks.commands - props.tasks.names.length);
const active = computed(() => {
  const rows = (loaded.value || props.panelOpen ? props.rows?.rows : undefined)
    ?.filter(({ state }) => state === "Running" || state === "Stopping") ?? [];
  const seen = new Set<string>();
  function branch(row: (typeof rows)[number]): typeof rows {
    if (seen.has(row.id)) return [];
    seen.add(row.id);
    return [row, ...rows.filter(({ parent }) => parent === row.id).flatMap(branch)];
  }
  const roots = rows.filter(({ parent }) => !rows.some(({ id }) => id === parent));
  return roots.flatMap(branch).concat(rows.flatMap(branch));
});
watch(() => active.value.map(({ id }) => id), (ids, before) => {
  guard.update(ids, "tray");
  const focused = list.value?.contains(document.activeElement) && (document.activeElement as HTMLElement).dataset.place;
  if (focused && !ids.includes(focused)) head.value?.focus({ preventScroll: true });
  const deck = list.value;
  if (deck && ids.length > before.length) deck.removeAttribute("style");
  if (deck && ids.length && ids.length < before.length) {
    deck.style.height = `${deck.clientHeight}px`;
    deck.style.setProperty("--tray-tail", `${Math.max(0, deck.scrollTop + deck.clientHeight - 40 * ids.length)}px`);
  }
});
watch(() => props.enabled, (enabled) => {
  if (!enabled && list.value?.contains(document.activeElement)) head.value?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  if (head.value === document.activeElement || list.value?.contains(document.activeElement)) emit("focusComposer");
});
watch(() => props.panelOpen && props.rows !== undefined, (available) => { if (open.value && available) loaded.value = true; });
watch(open, async (expanded, _, cleanup) => {
  if (!expanded) return;
  loaded.value = !!props.panelOpen && props.rows !== undefined;
  await nextTick();
  if (!open.value || !list.value) return;
  if (list.value.clientHeight < 40) {
    open.value = false;
    if (head.value && props.enabled && !props.panelOpen) emit("details", head.value);
    return;
  }
  let current = true;
  let readAt = -Infinity;
  async function refresh() {
    const now = performance.now();
    if (!props.enabled || props.panelOpen || document.visibilityState !== "visible" ||
        !list.value?.getClientRects().length || now - readAt < 3000) return;
    readAt = Infinity;
    await props.read();
    readAt = now;
    if (current && !props.panelOpen) loaded.value = true;
  }
  void refresh();
  const timer = setInterval(refresh, 3100);
  document.addEventListener("visibilitychange", refresh);
  cleanup(() => { current = false; clearInterval(timer); document.removeEventListener("visibilitychange", refresh); });
}, { flush: "post" });

</script>

<template>
  <div class="helper-tray">
    <span class="sr-only" role="status">{{ count }} running</span>
    <button ref="head" class="chats-ghost helper-head" type="button" :aria-label="enabled ? `${count} running` : count"
      :aria-expanded="open" @click="open = !open">
      <Lamp :status="enabled ? 'working' : 'idle'" />
      <strong>{{ count }}</strong><span class="helper-names">{{ open ? '' : tasks.names.join(', ') }}</span><small v-if="!open && extra > 0">and {{ extra }} more</small>
      <ChevronUp :size="16" aria-hidden="true" />
    </button>
    <ul v-if="open" ref="list" class="helper-tray-list" aria-label="Running helpers and commands"
      @click.capture="guardClick(guard, $event)">
      <template v-if="active.length || (loaded || panelOpen) && rows?.hiddenCommands">
        <li v-for="row in active" :key="row.id"><button class="chats-ghost" type="button" :data-place="row.id"
          :disabled="!enabled" @click="emit('details', $event.currentTarget as HTMLElement, row.id)">
          <span class="helper-names" :title="row.name">{{ row.name }}</span>
          <small v-if="row.state === 'Stopping'">Stopping</small>
          <small v-if="row.elapsed !== undefined" class="helper-time" aria-hidden="true">{{ helperTime(row.elapsed) }}</small>
        </button></li>
        <li v-if="(loaded || panelOpen) && rows?.hiddenCommands" class="helper-preview">and {{ rows.hiddenCommands }} more, started by helpers</li>
      </template>
      <template v-else><li v-for="(name, index) in tasks.names" :key="index" class="helper-preview" :title="name">{{ name }}</li>
        <li v-if="extra > 0" class="helper-preview">and {{ extra }} more</li></template>
      <li v-if="(panelOpen || loaded) && rows === null" class="helper-preview"><span role="status">Details are not available.</span></li>
    </ul>
  </div>
</template>

<style scoped>
.helper-tray {
  display: flex; flex-direction: column; flex: 0 1000 auto; min-height: 41px;
  width: min(calc(100% - 2 * var(--thread-gutter) - 2 * var(--chats-space-12)), calc(var(--chat-column) - 2 * var(--chats-space-12)));
  margin-inline: auto; border: 1px solid var(--input); border-bottom: 0;
  border-radius: var(--chats-radius-control) var(--chats-radius-control) 0 0; background: var(--glass);
  font-size: var(--chats-text-small);
}
.helper-tray button, .helper-preview {
  display: flex; align-items: center; width: 100%; min-width: 0; min-height: 40px;
  gap: var(--chats-space-8); padding-inline: var(--chats-space-12); text-align: start;
}
.helper-head[aria-expanded="true"] svg:last-child { transform: rotate(180deg); }
.helper-names { flex: 1; min-width: 0; }
.helper-names, .helper-preview { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.helper-names, .helper-preview, small { color: var(--muted); }
.helper-preview { line-height: 40px; }
.helper-tray-list { overflow: auto; overscroll-behavior: contain; max-height: min(200px, 26dvh); margin: 0; padding: 0; list-style: none; }
.helper-tray-list::after { content: ""; display: block; height: var(--tray-tail, 0px); }
.helper-time { font-variant-numeric: tabular-nums; }
</style>
