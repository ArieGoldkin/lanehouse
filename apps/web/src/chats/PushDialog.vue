<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from "vue";
import type { PushForm, PushOutcome, PushResponse } from "@lanehouse/contracts";
import { requestReference } from "./model.ts";

const props = defineProps<{ preview?: Extract<PushResponse, { state: "preview" }>; refusal?: string; live: boolean;
  existing?: { number: number; url: string };
  run: (action: "confirm" | "check", form: PushForm, waiting: () => void) => Promise<PushOutcome | undefined>; cancel: () => void }>();
const emit = defineEmits<{ dismiss: []; review: [] }>();
const dialog = ref<HTMLDialogElement>();
const heading = ref<HTMLHeadingElement>();
const title = ref(props.preview?.title ?? "");
const description = ref(props.preview?.description ?? "");
const draft = ref(true);
const copied = ref(false);
const working = ref(false);
const waiting = ref(false);
const outcome = shallowRef(props.preview?.previous?.url || props.preview?.existingRequest ? props.preview.previous : undefined);
const github = computed(() => props.preview?.host === "github");
const update = computed(() => props.preview?.update !== undefined);
const existing = computed(() => props.existing ?? props.preview?.existingRequest);
const form = computed(() => props.preview && !props.preview.existingRequest && !props.preview.previous?.url && !update.value && outcome.value?.state !== "pushed");
const remaining = computed(() => props.preview ? props.preview.files - props.preview.fileList.length : 0);
const loginCommand = computed(() => props.preview?.login?.[props.preview.loginPrimary ?? -1]?.value);
const uncertain = computed(() => outcome.value?.state === "unknown" || outcome.value?.state === "timed_out");
const linkText = computed(() => outcome.value?.request ? `Request ${outcome.value.request}` :
  github.value ? "Open pull request on GitHub" : "Open merge request");
const messages: Record<PushOutcome["state"], string> = {
  pushed: "Pushed.", not_pushed: "The host does not have this commit.", refused: "Push refused.",
  moved: "Someone else pushed to this branch.", no_access: "The host refused access. Check your Git login. To run Git commands in the chat, switch it to Full access.",
  timed_out: "The push timed out. It is not known if it was pushed.",
  unknown: "It is not known if it was pushed.",
};

onMounted(() => {
  dialog.value?.showModal();
  heading.value?.focus({ preventScroll: true });
});

function ignoreRepeat(event: KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
}

async function act(action: "confirm" | "check") {
  if (working.value || !props.live || !props.preview) return;
  working.value = true;
  waiting.value = false;
  outcome.value = await props.run(action, { title: title.value, description: description.value, ...(!github.value && { draft: draft.value }) },
    () => { waiting.value = true; }) ?? { state: "unknown" };
  working.value = false;
}

function close() {
  if (working.value) props.cancel();
  else emit("dismiss");
}

async function copy() {
  try { await navigator.clipboard.writeText(description.value); copied.value = true; } catch { copied.value = false; }
}
</script>

<template>
  <dialog ref="dialog" class="push-dialog" aria-labelledby="push-title" @cancel.prevent="close" @keydown="ignoreRepeat">
    <form @submit.prevent>
      <h2 id="push-title" ref="heading" tabindex="-1" autofocus>{{ !preview ? "Push refused" : preview.recreate ? "Create the branch again" : update ?
        `Push ${preview.update} new ${preview.update === 1 ? "commit" : "commits"}` : existing ? "Push branch" : github ? "Open a pull request" : "Open a merge request" }}</h2>
      <div class="push-body">
        <p v-if="!preview" role="status">{{ refusal }}</p>
        <template v-else>
          <dl>
            <dt>To</dt><dd><code>{{ preview.address }}</code></dd>
            <dt>Branch</dt><dd><code>{{ preview.branch }}</code></dd>
            <dt>Into</dt><dd><code>{{ preview.target }}</code></dd>
            <dt>Commit</dt><dd><code :title="preview.commit" aria-hidden="true">{{ preview.commit.slice(0, 8) }}</code>
              <span class="sr-only">{{ preview.commit }}</span> {{ preview.title }}</dd>
            <dt>Changes</dt><dd>{{ preview.commits }} {{ preview.commits === 1 ? "commit" : "commits" }}, {{ preview.files }}
              {{ preview.files === 1 ? "file" : "files" }} (+{{ preview.added }} −{{ preview.deleted }})</dd>
            <template v-if="preview.login?.length">
              <dt>Login</dt><dd class="push-login">
                <div><span>This project uses its own login</span> <code v-if="loginCommand">{{ loginCommand }}</code></div>
                <small v-if="preview.loginMore">and {{ preview.loginMore }} more {{ preview.loginMore === 1 ? "setting" : "settings" }}</small>
                <details>
                  <summary>Details</summary>
                  <ul>
                    <li v-for="(setting, index) in preview.login" :key="index">
                      <code v-if="index !== preview.loginPrimary">{{ setting.value || "(reset)" }}</code>
                      <small>{{ setting.key }} · {{ setting.source }}</small>
                    </li>
                  </ul>
                </details>
              </dd>
            </template>
          </dl>
          <ul v-if="preview.fileList.length" class="push-files">
            <li v-for="(file, index) in preview.fileList" :key="index"><code>{{ file.path }}</code>
              <span><span class="green">+{{ file.added }}</span> <span class="red">−{{ file.deleted }}</span></span></li>
          </ul>
          <div class="file-tail"><span v-if="remaining">and {{ remaining }} more</span>
            <button class="chats-ghost" type="button" :disabled="working" @click="emit('review')">Review changes</button></div>
          <template v-if="form">
            <label>Title <input v-model="title" maxlength="256" :disabled="working"></label>
            <label>Description <textarea v-model="description" maxlength="16000" rows="3" :disabled="working" /></label>
            <label v-if="!github" class="draft"><input v-model="draft" type="checkbox" :disabled="working"> Draft</label>
          </template>
          <a v-if="existing" :href="existing.url" target="_blank" rel="noopener noreferrer">Request {{ requestReference(existing) }}</a>
          <p v-else-if="github">Opens on GitHub with the account you are signed in to in this browser</p>
        </template>
      </div>
      <footer>
        <p v-if="working" role="status">{{ waiting ? "Waiting for your login" : "Checking the remote branch…" }}</p>
        <p v-else-if="outcome" role="status">{{ outcome.opened ? "Pushed and opened a request." : outcome.detail || messages[outcome.state] }}</p>
        <div v-if="preview && outcome?.state !== 'pushed'" class="push-warnings" aria-label="Push warnings" tabindex="0">
          <p>Pushing can start the project's checks with files the lane wrote. The target on the host may have moved.</p>
          <p v-if="preview.hook">Pre-push hooks will be skipped.</p>
          <p v-if="preview.credentials.length" class="push-warning">These filenames look like credentials:
            <code v-for="(path, index) in preview.credentials" :key="index">{{ path }} </code></p>
          <p v-if="preview.incomplete" class="push-warning">Some filenames could not be checked.</p>
        </div>
        <div class="push-actions">
          <button class="chats-ghost" type="button" @click="close">{{ !preview || outcome?.state === "pushed" ? "Close" : "Cancel" }}</button>
          <button v-if="preview && (!github || outcome?.copy)" class="chats-ghost" type="button" @click="copy">{{ copied ? "Copied" : "Copy" }}</button>
          <a v-if="outcome?.url && !existing" class="solid" :href="outcome.url" target="_blank" rel="noopener noreferrer">{{ linkText }}</a>
          <button v-else-if="preview && outcome?.state !== 'pushed'" class="solid" type="button"
            :disabled="!live || working || outcome?.stale || (!uncertain && form && !title.trim())" @click="act(uncertain ? 'check' : 'confirm')">
            {{ uncertain ? "Check remote branch" : preview.recreate ? "Create branch again" : update || github || existing ? "Push" : "Push and open" }}
          </button>
        </div>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.push-dialog { position: fixed; inset: 0; width: min(560px, calc(100% - 24px)); height: fit-content; max-height: calc(100% - 24px);
  margin: auto; padding: var(--chats-space-16); overflow: hidden; border: 1px solid var(--line-strong);
  border-radius: var(--chats-radius-bubble); background: var(--float); color: var(--text); box-shadow: var(--float-shadow); }
.push-dialog::backdrop { background: rgb(0 0 0 / 45%); }
form, .push-body, footer, label { display: grid; gap: var(--chats-space-8); }
form { grid-template-rows: auto minmax(0, 1fr) auto; max-height: calc(100dvh - 58px); font-size: var(--chats-text-label); overflow-wrap: anywhere; }
h2 { font-size: 18px; font-weight: 600; outline: none; }
/* The padding leaves room for a focus ring at the edge. */
.push-body { min-height: 0; overflow: auto; padding: 4px; align-content: start; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px var(--chats-space-16); }
dt, .file-tail { color: var(--muted); }
dd { min-width: 0; }
.push-files { display: grid; gap: 4px; padding: 0; list-style: none; }
.push-files li { display: flex; justify-content: space-between; gap: var(--chats-space-8); }
.push-files li > span { white-space: nowrap; }
.push-login, .push-login ul { display: grid; gap: 4px; }
.push-login ul { padding: 0; list-style: none; }
.push-login code { white-space: pre-wrap; }
.push-login small { display: block; color: var(--muted); }
.push-login summary { width: fit-content; color: var(--muted); cursor: pointer; }
.file-tail { display: flex; align-items: center; gap: var(--chats-space-8); }
.green { color: var(--green); }
.red { color: var(--red); }
input, textarea { width: 100%; padding: var(--chats-space-8); border: 1px solid var(--field); border-radius: var(--chats-radius-control); }
.draft { display: flex; align-items: center; }
.draft input { width: auto; }
.push-warning { color: var(--amber); }
.push-warnings { max-height: min(25dvh, 144px); overflow: auto; }
.push-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--chats-space-8); }
.push-actions > :is(button, a) { min-height: 36px; }
.push-actions a.solid { display: inline-flex; align-items: center; justify-content: center; text-align: center; text-decoration: none; }
</style>
