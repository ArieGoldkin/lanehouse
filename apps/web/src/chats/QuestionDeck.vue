<script setup lang="ts">
import { computed, nextTick, ref, useId } from "vue";
import { Check, CircleHelp, Minus } from "lucide-vue-next";
import type { ChatQuestionReply, ChatQuestionRequest } from "@lanehouse/contracts";

// `agent` names who asks ("Claude asks", "Codex asks").
const props = defineProps<{ request: ChatQuestionRequest; disabled: boolean; sending: boolean; recovered?: boolean; error?: string;
  agent?: string; leadPass?: { reason: string; suggestion: string } }>();
const emit = defineEmits<{ answer: [reply: ChatQuestionReply] }>();
const deck = ref<HTMLElement>();
const heading = useId();
const actionHint = useId();
const index = ref(0);
let lastClick: { questionId: string; time: number; x: number; y: number } | undefined;
const previews = ref(new Set<string>());
const drafts = ref(props.request.questions.map(() => ({ optionIds: [] as string[], other: "", skipped: false })));
const question = computed(() => props.request.questions[index.value]!);
const draft = computed(() => drafts.value[index.value]!);
const locked = computed(() => props.disabled || props.sending);

const answers = computed(() => props.request.questions.map(({ id, options }, position) => {
  const { optionIds, other, skipped } = drafts.value[position]!;
  const typed = other.trim();
  return {
    questionId: id,
    optionIds: options.filter((option) => optionIds.includes(option.id)).map((option) => option.id),
    ...(typed && { other: typed }),
    ...(skipped && { skipped: true as const }),
  };
}));
const progress = computed(() => answers.value.map(({ skipped, optionIds, other }) =>
  skipped ? "Skipped" : optionIds.length || other ? "Answered" : "Unanswered"));
const ready = computed(() => progress.value.every((state) => state !== "Unanswered"));
const multiQuestion = computed(() => props.request.questions.length > 1);
const nextOpen = computed(() => {
  const later = progress.value.findIndex((state, position) => position > index.value && state === "Unanswered");
  if (later >= 0) return later;
  const first = progress.value.indexOf("Unanswered");
  return first < index.value ? first : -1;
});
const disabledHint = computed(() => props.sending ? "Sending your answers…" : props.disabled ? "This question can’t be answered right now."
  : progress.value[index.value] === "Unanswered" ? "Choose an answer or skip." : undefined);
const otherAnswer = computed({
  get: () => draft.value.other,
  set: (other: string) => {
    draft.value.other = other;
    if (other.trim()) {
      draft.value.skipped = false;
      if (!question.value.multiSelect) draft.value.optionIds = [];
    }
  },
});

function pick(id: string) {
  if (locked.value) return;
  const current = draft.value;
  current.skipped = false;
  if (question.value.multiSelect) {
    current.optionIds = current.optionIds.includes(id) ? current.optionIds.filter((option) => option !== id) : [...current.optionIds, id];
  } else {
    current.optionIds = [id];
    current.other = "";
    advance();
  }
}

function advance() {
  if (nextOpen.value < 0) return;
  index.value = nextOpen.value;
  void nextTick(() => deck.value?.focus({ preventScroll: true }));
}

function currentClick(event: MouseEvent) {
  const element = event.currentTarget as HTMLElement;
  const questionId = element.closest<HTMLElement>("[data-question-id]")?.dataset.questionId;
  if (!questionId || questionId !== question.value.id) return false;
  if (!multiQuestion.value || event.detail === 0) return true;
  // A new button under the pointer can receive the second click with detail reset to 1.
  if (event.detail > 1 || (lastClick && lastClick.questionId !== questionId && event.timeStamp - lastClick.time < 500 &&
    Math.hypot(event.clientX - lastClick.x, event.clientY - lastClick.y) <= 5)) return false;
  lastClick = { questionId, time: event.timeStamp, x: event.clientX, y: event.clientY };
  return true;
}

function skip(event: MouseEvent) {
  if (locked.value || !currentClick(event)) return;
  const skipped = !draft.value.skipped;
  drafts.value[index.value] = { optionIds: [], other: "", skipped };
  if (skipped) advance();
}

function togglePreview(id: string) {
  if (!previews.value.delete(id)) previews.value.add(id);
}

function mainAction() {
  if (disabledHint.value) return;
  if (!ready.value) advance();
  else emit("answer", answers.value.every(({ skipped }) => skipped) ? { kind: "decline" } : { kind: "answers", answers: answers.value });
}

function onKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target as HTMLElement;
  if (event.key === "Enter") {
    const button = target.closest("button");
    if (event.repeat) {
      event.preventDefault();
    } else if (target.closest("input")) {
      event.preventDefault();
      if (nextOpen.value >= 0) mainAction();
    } else if (!button || (button.matches('.question-option[aria-pressed="true"]') && question.value.multiSelect &&
      nextOpen.value >= 0 && !disabledHint.value)) {
      event.preventDefault();
      mainAction();
    }
    return;
  }
  if (!locked.value && !event.repeat && /^[1-4]$/.test(event.key) && !target.closest("input")) {
    const option = question.value.options[Number(event.key) - 1];
    if (!option) return;
    event.preventDefault();
    pick(option.id);
  }
}

function focus() { deck.value?.focus(); }
function containsFocus() { return deck.value?.contains(deck.value.ownerDocument.activeElement); }
function hasDraft() { return progress.value.some((state) => state !== "Unanswered"); }
defineExpose({ focus, containsFocus, hasDraft });
</script>

<template>
  <section ref="deck" class="question-deck" :aria-labelledby="heading" :aria-busy="sending" tabindex="0" @keydown="onKey">
    <header class="question-header">
      <CircleHelp :size="18" :stroke-width="1.75" aria-hidden="true" />
      <span>{{ agent ?? "Claude" }} asks</span>
      <span v-if="question.header" class="question-topic">{{ question.header }}</span>
      <span v-if="multiQuestion" class="question-position" role="status" aria-atomic="true">
        <span>{{ index + 1 }} of {{ request.questions.length }}</span>
        <span class="sr-only">. {{ question.text }}</span>
      </span>
    </header>
    <div v-if="leadPass" class="question-body">
      <p>Passed by the lead. <span>{{ leadPass.reason }}</span></p>
      <p>Suggested answer: <span>{{ leadPass.suggestion }}</span></p>
    </div>
    <nav v-if="multiQuestion" class="question-nav" aria-label="Questions">
      <button v-for="(state, position) in progress" :key="position" class="chats-ghost" type="button"
        :aria-current="index === position ? 'step' : undefined" :aria-label="`Question ${position + 1}, ${state}`"
        :disabled="locked" @click="index = position">
        {{ position + 1 }}
        <Check v-if="state === 'Answered'" :size="13" aria-hidden="true" />
        <Minus v-else-if="state === 'Skipped'" :size="13" aria-hidden="true" />
      </button>
    </nav>
    <div :key="question.id" class="question-body" :data-question-id="question.id">
      <h3 :id="heading">{{ question.text }}</h3>
      <p v-if="question.context" class="question-context">{{ question.context }}</p>
      <p v-if="request.truncated" class="question-shortened">Part of the question was shortened.</p>
      <p v-if="question.multiSelect" class="question-hint">Select any that apply.</p>
      <ul class="question-options" aria-label="Options">
        <li v-for="(option, position) in question.options" :key="option.id">
          <button class="question-option" type="button" :aria-pressed="draft.optionIds.includes(option.id)"
            :aria-keyshortcuts="String(position + 1)" :disabled="locked" @click="currentClick($event) && pick(option.id)">
            <span class="option-mark" :class="{ multiple: question.multiSelect }" aria-hidden="true">
              <Check v-if="question.multiSelect && draft.optionIds.includes(option.id)" :size="12" />
            </span>
            <span class="option-copy">
              <strong>{{ option.label }}</strong>
              <span v-if="option.recommended" class="option-recommended">{{ " Recommended" }}</span>
              <span v-if="option.description" class="option-description">{{ option.description }}</span>
            </span>
            <kbd aria-hidden="true">{{ position + 1 }}</kbd>
          </button>
          <button v-if="option.preview" class="chats-ghost question-preview" type="button"
            :aria-label="`Preview for ${option.label}`" :aria-expanded="previews.has(question.id + ':' + option.id)"
            :disabled="locked" @click="togglePreview(question.id + ':' + option.id)">Preview</button>
          <pre v-if="option.preview && previews.has(question.id + ':' + option.id)" tabindex="0">{{ option.preview }}</pre>
        </li>
      </ul>
      <label v-if="question.allowOther" class="question-other">
        Other
        <input v-model="otherAnswer" type="text" maxlength="2000" aria-label="Other answer" :disabled="locked" />
      </label>
    </div>
    <footer class="question-footer" :data-question-id="question.id">
      <p v-if="error" class="question-error" role="alert">{{ error }}</p>
      <div class="question-actions">
        <button class="chats-ghost" type="button" :disabled="locked" @click="skip">{{ draft.skipped ? 'Undo skip' : 'Skip' }}</button>
        <button class="chats-ghost decline" type="button" :disabled="locked"
          @click="currentClick($event) && emit('answer', { kind: 'decline' })">Decline</button>
        <button class="solid" type="button" :disabled="!!disabledHint" :aria-describedby="disabledHint ? actionHint : undefined"
          @click="currentClick($event) && mainAction()">
          {{ sending ? 'Sending…' : nextOpen >= 0 ? 'Next question' : 'Send answers' }}
        </button>
      </div>
      <p v-if="disabledHint" :id="actionHint" class="question-hint">{{ disabledHint }}</p>
      <p class="question-hint">{{ recovered ? 'Your answer will be sent as a new message.' : 'Stop cancels this question.' }}</p>
    </footer>
  </section>
</template>

<style scoped>
.question-deck {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  gap: var(--chats-space-8);
  min-width: 0;
  max-height: min(58dvh, 500px);
  padding: var(--chats-space-12);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: var(--chats-radius-bubble) var(--chats-radius-bubble) var(--chats-radius-surface) var(--chats-radius-surface);
  background: var(--glass);
  font-size: var(--chats-text-label);
  overflow-wrap: anywhere;
}
.question-deck:focus-visible, .question-option:focus-visible {
  outline: 2px solid var(--accent-foreground);
  outline-offset: -2px;
}
.question-header, .question-nav, .question-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--chats-space-4) var(--chats-space-8);
  min-width: 0;
}
.question-header { color: var(--accent-foreground); font-weight: 600; }
.question-header svg { flex: none; }
.question-topic, .question-position, .question-hint, .option-description { color: var(--muted); font-weight: 400; }
.question-position { margin-inline-start: auto; font-variant-numeric: tabular-nums; }
.question-nav button { display: inline-flex; align-items: center; justify-content: center; gap: var(--chats-space-4); }
.question-nav [aria-current] { border-color: var(--selected-line); background: var(--selected); color: var(--text); }
.question-body {
  display: grid;
  align-content: start;
  gap: var(--chats-space-4);
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  margin: -1px;
  padding: 1px;
}
.question-body h3, p, pre { margin: 0; }
.question-body h3 { font-size: var(--chats-text-base); font-weight: 600; white-space: pre-wrap; }
.question-context {
  padding: var(--chats-space-4) var(--chats-space-8);
  border-inline-start: 2px solid var(--input);
  background: var(--hover);
  white-space: pre-wrap;
}
.question-context, .question-hint, .question-shortened, .question-error { font-size: var(--chats-text-small); }
.question-shortened { color: var(--amber); }
.question-error { color: var(--red); }
.question-options { display: grid; gap: var(--chats-space-4); margin: 0; padding: 0; list-style: none; }
.question-options li { min-width: 0; }
.question-option {
  display: flex;
  align-items: flex-start;
  gap: var(--chats-space-8);
  width: 100%;
  min-width: 0;
  padding: var(--chats-space-8);
  border: 1px solid transparent;
  border-radius: var(--chats-radius-surface);
  background: transparent;
  color: var(--text);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
.question-option:not([aria-pressed="true"]):hover:enabled { background: var(--hover); }
.question-option[aria-pressed="true"] {
  border-color: var(--selected-line);
  background: var(--selected);
}
.question-option:disabled { cursor: default; }
.option-mark {
  display: grid;
  flex: none;
  place-items: center;
  width: 15px;
  height: 15px;
  margin-top: 2px;
  border: 1px solid var(--muted);
  border-radius: var(--chats-radius-pill);
  color: var(--accent-foreground);
}
.option-mark.multiple { border-radius: var(--chats-radius-control); }
[aria-pressed="true"] .option-mark { border-color: currentColor; }
[aria-pressed="true"] .option-mark:not(.multiple)::after {
  width: 7px;
  height: 7px;
  border-radius: var(--chats-radius-pill);
  background: currentColor;
  content: "";
}
/* Forced colors paint the dot like its background otherwise. */
@media (forced-colors: active) { [aria-pressed="true"] .option-mark:not(.multiple)::after { background: CanvasText; } }
.option-copy { flex: 1; min-width: 0; }
.option-copy strong { font-weight: 600; }
.option-recommended {
  margin-inline-start: var(--chats-space-4);
  color: var(--accent-foreground);
  font-size: var(--chats-text-meta);
}
.option-description { display: block; font-size: var(--chats-text-small); white-space: pre-wrap; }
kbd {
  flex: none;
  padding-inline: var(--chats-space-4);
  border: 1px solid var(--input);
  border-radius: var(--chats-radius-control);
  color: var(--muted);
  font: var(--chats-text-meta) var(--mono);
}
.question-preview { margin-inline-start: var(--chats-space-24); }
.question-body pre {
  max-height: 10em;
  overflow: auto;
  padding: var(--chats-space-8);
  border-radius: var(--chats-radius-control);
  background: var(--code);
  font: var(--chats-text-small) var(--mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.question-other { display: flex; align-items: center; gap: var(--chats-space-8); }
.question-other input {
  flex: 1;
  min-width: 0;
  min-height: var(--chats-compact-row-height);
  padding-inline: var(--chats-space-8);
  border: 1px solid var(--field);
  border-radius: var(--chats-radius-control);
  background: var(--panel);
  color: var(--text);
  font: inherit;
}
.question-footer { display: grid; gap: var(--chats-space-4); }
.question-actions .decline { margin-inline-start: auto; }
@media (max-width: 700px) {
  .question-deck :is(button, input) { min-height: 40px; min-width: 40px; }
  .question-deck { padding: var(--chats-space-8); }
  .question-other input { font-size: 16px; }
}
</style>
