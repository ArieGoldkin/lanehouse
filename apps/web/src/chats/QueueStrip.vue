<script setup lang="ts">
import { useId } from "vue";
import type { ChatQueue } from "../../../../packages/contracts/src/index.ts";

// Messages waiting for Claude's next turn: FIFO, paused after Stop, a failure or a restart. `editable`: the ones this page has the
// exact text of. `editWait`: why Edit has to wait. `moving`: a bubble that is added now rises; the ones a chat opens with
// do not.
defineProps<{ queue: ChatQueue; disabled: boolean; resuming: boolean; removing: ReadonlySet<string>; error?: string;
  editable: (id: string) => boolean; editWait?: string; moving: boolean }>();
const emit = defineEmits<{ remove: [id: string]; edit: [id: string]; resume: [] }>();
const waitId = useId();
</script>

<template>
  <section class="queue-strip" :data-paused="queue.paused ? '' : undefined"
    :aria-label="queue.paused ? 'Queued messages, paused' : 'Queued messages'">
    <div class="queue-head">
      <strong>{{ queue.paused ? 'Queue paused' : 'Queued' }} · {{ queue.items.length }}</strong>
      <template v-if="queue.paused">
        <span>Kept until you resume or remove them, even if Lanehouse restarts</span>
        <button class="chats-ghost queue-resume" type="button" :disabled="disabled || resuming" @click="emit('resume')">
          Resume queue
        </button>
      </template>
      <span v-else>Sent one at a time, after this reply</span>
    </div>
    <!-- Edit keeps its focus while it waits, so a screen reader can read why. -->
    <p v-if="editWait" :id="waitId" class="sr-only">{{ editWait }}</p>
    <p v-if="error" class="queue-error" role="status">{{ error }}</p>
    <TransitionGroup tag="ol" class="queue-list" name="chats-card" :css="moving" :appear="moving"
      @leave="(_: Element, done: () => void) => done()">
      <li v-for="(item, index) in queue.items" :key="item.id" class="queue-item" :data-queue-id="item.id">
        <span class="queue-text" :title="item.truncated ? item.preview : undefined">{{ item.preview }}</span>
        <span v-if="item.unconfirmed" class="queue-unconfirmed">May have been sent</span>
        <span class="queue-actions">
          <button v-if="editable(item.id)" class="chats-ghost" type="button" :aria-label="`Edit queued message ${index + 1}`"
            :disabled="disabled || removing.has(item.id)" :aria-disabled="!!editWait || undefined" :title="editWait"
            :aria-describedby="editWait && waitId" @click="editWait || emit('edit', item.id)">Edit</button>
          <button class="chats-ghost" type="button" :aria-label="`Remove queued message ${index + 1}`"
            :disabled="disabled || removing.has(item.id)" @click="emit('remove', item.id)">Remove</button>
        </span>
      </li>
    </TransitionGroup>
  </section>
</template>

<style scoped>
.queue-strip {
  box-sizing: border-box;
  width: min(calc(100% - 2 * var(--thread-gutter)), var(--chat-column));
  max-height: 35dvh;
  margin: 0 auto var(--chats-space-8);
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--chats-space-4);
  color: var(--muted);
  font: var(--chats-text-base)/1.5 var(--sans);
}
.queue-head {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 0 var(--chats-space-8);
  font: 500 var(--chats-text-small)/1.5 var(--sans);
}
.queue-head strong { font-weight: 600; }
.queue-strip[data-paused] .queue-head strong { color: var(--amber); }
.queue-head .queue-resume { border-color: var(--line); }
.queue-error { margin: 0; font-size: var(--chats-text-small); text-align: end; }
.queue-list {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--chats-space-8);
  width: 100%;
  min-height: 0;
  margin: 0;
  /* The list clips at its edge, which cut the last bubble's border. */
  padding: 0 0 1px;
  overflow: auto;
  overscroll-behavior: contain;
  list-style: none;
}
.queue-item {
  box-sizing: border-box;
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0 var(--chats-space-8);
  max-width: 82%;
  padding: var(--chats-space-4) var(--chats-space-8) var(--chats-space-4) var(--chats-space-16);
  border: 1px dashed var(--line-strong);
  border-radius: var(--chats-radius-bubble);
}
.queue-text {
  display: -webkit-box;
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.queue-actions { display: flex; flex: none; margin-inline-start: auto; }
.queue-unconfirmed { flex: none; color: var(--amber); font-size: var(--chats-text-small); }
@media (max-width: 700px) {
  .queue-item { max-width: 88%; }
  .queue-strip .chats-ghost { min-height: 40px; }
}
</style>
