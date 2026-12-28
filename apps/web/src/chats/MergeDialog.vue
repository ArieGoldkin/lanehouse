<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue";
import type { MergeResponse } from "@lanehouse/contracts";
import { GUARD_MS } from "./row-moves.ts";

const props = defineProps<{ initial: MergeResponse; live: boolean; run: (action: "confirm" | "check") => Promise<MergeResponse | undefined> }>();
const emit = defineEmits<{ dismiss: [action?: "review" | "close-lane" | "discard" | "heading"] }>();
const dialog = ref<HTMLDialogElement>();
const heading = ref<HTMLElement>();
const result = shallowRef(props.initial);
const preview = props.initial.state === "preview" ? props.initial : undefined;
const running = ref<"confirm" | "check">();
let openedAt = 0;
const methodWords = { merge: "Create a merge commit", squash: "Squash into one commit", rebase: "Rebase and merge",
  "merge-squash": "Squash and create a merge commit", "semi-linear": "Create a semi-linear merge commit",
  "semi-linear-squash": "Squash and create a semi-linear merge commit", ff: "Fast-forward", "ff-squash": "Squash and fast-forward" };
const host = (props.initial.state === "refused" ? props.initial.url : preview?.url)?.includes("/-/merge_requests/") ? "GitLab" : "GitHub";
const status = computed(() => {
  if (running.value) return running.value === "confirm" ? "Merging…" : "Checking request…";
  const outcome = result.value;
  switch (outcome.state) {
    case "merged": return "Merged into " + preview?.target + " as " + outcome.commit.slice(0, 8) + ".";
    case "unknown": return outcome.lost ? "The merge result is not known here. Check the request on " + host + "." : "Not known if it was merged";
    case "open": return "Not merged yet. Open a new window to confirm again.";
    case "refused": return outcome.detail;
    default: return "";
  }
});
onMounted(() => {
  if (document.querySelector("dialog[open], [role=dialog], [role=alertdialog]")) return emit("dismiss", "discard");
  dialog.value?.showModal();
  openedAt = performance.now();
  heading.value?.focus({ preventScroll: true });
});

function ignoreRepeat(event: KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
}
async function act(action: "confirm" | "check") {
  if (running.value || !props.live || result.value.state !== (action === "confirm" ? "preview" : "unknown")) return;
  running.value = action;
  try { result.value = await props.run(action) ?? { state: "unknown" }; }
  finally { running.value = undefined; }
}
function confirm(event: MouseEvent) {
  if (!event.detail || performance.now() - openedAt >= GUARD_MS) void act("confirm");
}
const close = () => emit("dismiss", result.value.state === "merged" ? "heading" : undefined);
</script>

<template>
  <dialog ref="dialog" class="merge-dialog" aria-labelledby="merge-title" @cancel.prevent="close" @keydown="ignoreRepeat">
    <h2 id="merge-title" ref="heading" tabindex="-1">{{ host === "GitLab" ? "Merge request" : "Merge pull request" }}</h2>
    <dl v-if="preview">
      <dt>Request</dt><dd><a :href="preview.url" target="_blank" rel="noopener noreferrer">{{ host === "GitLab" ? "!" : "#" }}{{ preview.number }} {{ preview.title }}</a></dd>
      <dt>Repository</dt><dd>{{ preview.repository }}</dd>
      <dt>Into</dt><dd>{{ preview.target }}</dd>
      <dt>Commit</dt><dd><code :title="preview.commit">{{ preview.commit.slice(0, 8) }}</code> {{ preview.subject }}</dd>
      <dt>Checks</dt><dd>{{ preview.passed }} passed</dd>
      <template v-if="preview.changesRequested"><dt>Review</dt><dd>Changes requested</dd></template>
      <dt>Method</dt><dd>{{ methodWords[preview.method] }}</dd>
      <dt>Account</dt><dd><bdi dir="ltr">{{ preview.account }}</bdi>, {{ preview.login === "project" ? "from this project's own login" : "from " + preview.login }}
        <small v-if="preview.otherPushLogin">Pushes use this project's own login. The merge uses this account.</small></dd>
    </dl>
    <div role="status"><p v-if="status">{{ status }}</p></div>
    <a v-if="result.state === 'refused' && result.url" :href="result.url" target="_blank" rel="noopener noreferrer">Open request on {{ host }}</a>
    <a v-if="result.state === 'unknown' && result.lost && preview" :href="preview.url" target="_blank" rel="noopener noreferrer">Open request on {{ host }}</a>
    <footer>
      <button v-if="preview" type="button" class="chats-ghost" @click="emit('dismiss', 'review')">Review changes</button>
      <button type="button" class="chats-ghost" @click="close">{{ result.state === "preview" && !running ? "Cancel" : "Close" }}</button>
      <button v-if="preview && result.state === 'preview' && !running" type="button" class="solid" :disabled="!live"
        @click="confirm">Merge into {{ preview.target }}</button>
      <button v-if="result.state === 'unknown' && !result.lost && !running" type="button" class="chats-ghost" :disabled="!live"
        @click="act('check')">Check request</button>
      <button v-if="result.state === 'merged'" type="button" class="solid" :disabled="!live" @click="emit('dismiss', 'close-lane')">Close lane…</button>
    </footer>
  </dialog>
</template>

<style scoped>
.merge-dialog { position: fixed; inset: 0; width: min(560px, calc(100% - 24px)); max-height: calc(100% - 24px); margin: auto;
  padding: var(--chats-space-16); overflow: auto; overflow-wrap: anywhere; color: var(--text); background: var(--panel);
  border: 1px solid var(--line-strong); border-radius: var(--chats-radius-control); }
.merge-dialog::backdrop { background: rgb(0 0 0 / 45%); }
h2 { font-size: 18px; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; margin: 12px 0; }
dt, small { color: var(--muted); }
small { display: block; }
a { text-decoration: underline; }
footer { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; margin-top: 12px; }
footer button { min-height: 36px; max-width: 100%; white-space: normal; }
</style>
