<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { Shield } from "lucide-vue-next";
import { CHAT_APPROVAL_REASON_UNITS, type ChatApprovalRequest } from "@lanehouse/contracts";
import ApprovalText from "./ApprovalText.vue";
import ConversationMarkdown from "./ConversationMarkdown.vue";
import { approvalCause, approvalParts, type ApprovalField } from "./approvals.ts";
import { renderMessage } from "./conversation.ts";

const props = defineProps<{
  request: ChatApprovalRequest;
  disabled: boolean;
  sending: boolean;
  fileText: Partial<Record<ApprovalField, string>>;
  fileComplete: boolean;
  unitsRead: number;
  readError: boolean;
  appServer?: boolean;
  error?: string;
}>();
const emit = defineEmits<{ decide: [decision: "allow_once" | "deny", reason?: string]; retry: [] }>();
const card = ref<HTMLElement>();
const body = ref<HTMLElement>();
const content = ref<HTMLElement>();
const clipped = ref(false);
const feedback = ref("");
const feedbackId = useId();
const heading = useId();
const fieldsId = useId();
const fieldsHeading = useId();
const hasUnknownFields = computed(() => !!props.request.unknownFields?.length ||
  (!props.request.reviewable && props.request.moreUnknownFields));
const facts = computed(() => {
  const values = props.request.facts;
  return [
    { label: "Protected file", text: values?.protectedFile },
    { label: "Command reason", text: values?.commandReason },
    { label: "Ask rule source", text: values?.askRuleSource },
    { label: "Plugin", text: values?.plugin },
    { label: "Ask policy detail", text: values?.askOnlyFalseCause },
  ];
});
const summary = computed(() => props.request.reviewable ? props.request.summary : undefined);
const unavailablePlan = computed(() => props.appServer && !props.request.reviewable && props.request.tool === "Proposed plan");
const isPlan = computed(() => summary.value?.kind === "plan" || unavailablePlan.value);
const isCommand = computed(() => summary.value?.kind === "command");
const isInput = computed(() => props.request.tool === "Program input");
const inputLabel = computed(() => isInput.value ? "Input (quoted)" : "Command");
const textKind = computed(() => isInput.value ? "input" : "command");
const commandBlankLines = computed(() => {
  if (summary.value?.kind !== "command") return 0;
  const command = typeof summary.value.command === "string" ? summary.value.command : props.fileText.command;
  if (command === undefined) return 0;
  const lines = command.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let run = 0;
  let longest = 0;
  for (const line of lines) {
    run = line.trim() ? 0 : run + 1;
    longest = Math.max(longest, run);
  }
  return longest;
});
const planHtml = computed(() => props.fileComplete && props.fileText.plan !== undefined ? renderMessage(props.fileText.plan) : undefined);
const parts = computed(() => approvalParts(props.request));
const units = computed(() => parts.value.reduce((total, { part }) => total + part.units, 0));
const fieldLabel = { content: "File content", oldText: "Current text", newText: "Replacement text", plan: "Plan", command: "Command" };
const labels = computed(() => ({ allow_once: isPlan.value ? "Approve"
  : summary.value?.kind === "network" ? "Allow for this chat" : "Allow once",
  deny: isPlan.value ? "Keep planning" : "Deny" }));

watch([body, content, () => props.request, () => props.fileText, () => props.fileComplete], ([body, content], _, cleanup) => {
  if (!body || !content) {
    clipped.value = false;
    return;
  }
  const boxes = [body, ...content.querySelectorAll<HTMLElement>("code.approval-text")];
  const measure = () => { clipped.value = boxes.some((box) => box.scrollHeight > box.clientHeight); };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(content);
  for (const box of boxes) observer.observe(box);
  cleanup(() => observer.disconnect());
}, { flush: "post" });

function act(action: keyof typeof labels.value) {
  if (props.disabled || props.sending || (action === "allow_once" && !props.fileComplete)) return;
  if (isPlan.value && action === "deny" && feedback.value.trim()) emit("decide", action, feedback.value);
  else emit("decide", action);
}

function handleEnter(event: KeyboardEvent) {
  if (event.target instanceof Element && event.target.closest("[data-network-deny]")) return;
  if (isPlan.value && event.target instanceof Element && event.target.closest("button, textarea, a[href]")) return;
  event.preventDefault();
}

function focus() {
  const deny = props.request.defaultToNo && card.value?.querySelector<HTMLElement>("[data-network-deny]");
  (deny || card.value)?.focus({ preventScroll: true });
}
function containsFocus() { return card.value?.contains(card.value.ownerDocument.activeElement); }
defineExpose({ focus, containsFocus });
</script>

<template>
  <section ref="card" class="approval-card" :aria-labelledby="heading" :aria-describedby="hasUnknownFields ? fieldsId : undefined"
    :aria-busy="sending" :data-plan="isPlan || undefined" tabindex="0" @keydown.enter="handleEnter">
    <header class="approval-header">
      <Shield :size="16" aria-hidden="true" />
      <h3 v-if="summary?.kind === 'network'" :id="heading">Allow network access</h3>
      <h3 v-else-if="isPlan" :id="heading">Proposed plan</h3>
      <h3 v-else :id="heading">Approve <ApprovalText :text="request.tool" inline /></h3>
    </header>
    <div ref="body" class="approval-body" :class="{ 'approval-with-fields': hasUnknownFields }" tabindex="0"
      :role="isPlan ? 'region' : undefined" :aria-label="isPlan ? 'Plan Markdown' : 'Approval details'">
      <div ref="content" class="approval-content">
        <template v-if="summary?.kind === 'command'">
          <template v-if="summary.runningProgram">
            <label>Running program</label>
            <ApprovalText :text="summary.runningProgram" label="Running program" />
            <p v-if="summary.programSession">Session ID <ApprovalText :text="summary.programSession" inline /></p>
            <label>{{ inputLabel }}</label>
          </template>
          <ApprovalText v-if="typeof summary.command === 'string'" :text="summary.command" :label="inputLabel" />
          <ApprovalText v-else :text="fileText.command ?? summary.command.excerpt"
            :label="inputLabel + (fileText.command === undefined ? ' preview' : '')" />
          <template v-if="summary.cwd">
            <label>{{ summary.runningProgram ? 'Launch folder' : 'Working folder' }}</label>
            <ApprovalText :text="summary.cwd" :label="summary.runningProgram ? 'Launch folder' : 'Working folder'" />
          </template>
          <template v-if="summary.permissions?.length">
            <label>Extra permissions</label>
            <p v-for="(grant, index) in summary.permissions" :key="index">
              <template v-if="grant.access === 'network'">Network access</template>
              <template v-else>{{ grant.access === 'read' ? 'Read' : 'Write' }}
                <ApprovalText :text="grant.path" inline /> <span>and everything in it</span>
              </template>
            </p>
          </template>
          <ApprovalText v-if="summary.description" :text="summary.description" label="Description" inline />
          <p v-if="summary.background">Run in background.</p>
          <p v-if="summary.sandboxDisabled">Sandbox disabled.</p>
          <p v-if="summary.timeoutMs !== undefined">Timeout {{ summary.timeoutMs }} ms</p>
        </template>
        <template v-else-if="summary?.kind === 'url'">
          <label>URL</label>
          <ApprovalText :text="summary.url" label="URL" />
          <label>Prompt</label>
          <ApprovalText :text="summary.prompt" label="Prompt" />
          <p v-if="summary.offset !== undefined">Offset {{ summary.offset }}</p>
        </template>
        <template v-else-if="summary?.kind === 'network'">
          <label>Host</label>
          <ApprovalText :text="summary.host" label="Host" />
          <template v-if="summary.port !== undefined">
            <label>Port</label>
            <ApprovalText :text="String(summary.port)" label="Port" inline />
          </template>
        </template>
        <template v-else-if="summary?.kind === 'plan'">
          <ConversationMarkdown v-if="planHtml !== undefined" :html="planHtml" />
        </template>
        <template v-else-if="summary">
          <label>Path</label>
          <ApprovalText :text="summary.path" label="Path" />
          <p v-if="summary.kind === 'file_edit' && summary.replaceAll">Replace all matches.</p>
          <template v-for="{ field, part } in parts" :key="field">
            <label>{{ fieldLabel[field] }}<span v-if="fileText[field] === undefined"> preview</span></label>
            <ApprovalText data-approval-file :text="fileText[field] ?? part.excerpt" :label="fieldLabel[field]"
              :file-body="fileText[field] !== undefined" />
          </template>
        </template>
        <p v-else-if="unavailablePlan">This plan is too long to approve here. Read it above and reply with a message.</p>
        <template v-else-if="!request.reviewable">
          <p>{{ approvalCause(request.cause) }}</p>
          <ApprovalText v-if="request.excerpt" :text="request.excerpt" label="Request preview" />
        </template>
        <template v-if="request.reason">
          <label>Reason</label>
          <ApprovalText :text="request.reason" label="Reason" inline />
        </template>
        <p v-if="request.reasonTruncated">The reason is longer than shown.</p>
        <template v-if="request.blockedPath">
          <label>Blocked path</label>
          <ApprovalText :text="request.blockedPath" label="Blocked path" />
        </template>
        <p v-if="request.subagent">Requested by a subagent.</p>
        <p v-if="request.facts?.planFloorAskOnly">Plan mode requires a person to decide.</p>
        <template v-for="{ label, text } in facts" :key="label">
          <template v-if="text">
            <label>{{ label }}</label>
            <ApprovalText :text="text" :label="label" inline />
          </template>
        </template>
        <section v-if="hasUnknownFields" :id="fieldsId" :aria-labelledby="fieldsHeading" class="approval-fields">
          <h4 :id="fieldsHeading">{{ appServer ? 'New request fields' : 'New in Claude Code, not known to Lanehouse' }}</h4>
          <dl v-if="request.unknownFields?.length">
            <div v-for="field in request.unknownFields" :key="field.source + ':' + field.name">
              <dt>{{ field.source === 'input' ? 'Tool option' : 'Request metadata' }} <code>{{ JSON.stringify(field.name) }}</code></dt>
              <dd v-if="'value' in field"><code>{{ field.value }}</code></dd>
            </div>
          </dl>
          <p v-if="!request.reviewable && request.moreUnknownFields">Some field names could not be shown.</p>
        </section>
        <div v-if="isPlan" class="approval-feedback-row">
          <label :for="feedbackId">Feedback for Keep planning (optional)</label>
          <textarea :id="feedbackId" v-model="feedback" class="approval-feedback" :maxlength="CHAT_APPROVAL_REASON_UNITS"
            rows="2" :disabled="disabled || sending" />
        </div>
      </div>
    </div>
    <footer class="approval-footer">
      <p v-if="readError" class="approval-error" role="status">{{ isPlan ? 'Could not read the full plan.'
        : isCommand ? 'Could not read the full ' + textKind + '.' : 'Could not read all file text.' }}</p>
      <p v-else-if="isPlan && !fileComplete" role="status">Reading plan…</p>
      <p v-else-if="!isPlan && parts.length" role="status">
        {{ fileComplete ? (isCommand ? 'Full ' + textKind + ' loaded.' : 'All file text loaded.') + (clipped ? ' Scroll to review it.' : '')
          : (isCommand ? 'Reading ' + textKind + '… ' : 'Reading file text… ') + unitsRead + ' / ' + units }}
      </p>
      <p v-else-if="clipped" role="status">Scroll to review it.</p>
      <p v-if="commandBlankLines > 20" role="status">Contains {{ commandBlankLines }} blank lines in a row.</p>
      <p v-if="error" class="approval-error" role="status">{{ error }}</p>
      <div class="approval-actions">
        <button v-for="action in request.actions" :key="action" type="button"
          :data-network-deny="summary?.kind === 'network' && action === 'deny' ? '' : undefined"
          :class="action === 'allow_once' ? 'solid' : 'chats-ghost'"
          :disabled="disabled || sending || (action === 'allow_once' && !fileComplete)" @click="act(action)">
          {{ labels[action] }}
        </button>
        <button v-if="readError" class="chats-ghost" type="button" :disabled="disabled || sending" @click="emit('retry')">
          {{ isPlan ? 'Retry plan read' : isCommand ? 'Retry ' + textKind + ' read' : 'Retry file read' }}
        </button>
      </div>
      <p v-if="summary?.kind === 'network'">Any port on this host, until this chat's Claude restarts.</p>
      <p v-else-if="appServer && summary?.kind === 'plan'">Sending a message dismisses this plan.</p>
      <p v-else-if="!unavailablePlan">Stop cancels this approval.</p>
    </footer>
  </section>
</template>

<style scoped>
.approval-card {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  gap: var(--chats-space-8);
  min-width: 0;
  max-height: min(53dvh, 480px);
  padding: var(--chats-space-12);
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: var(--chats-radius-bubble) var(--chats-radius-bubble) var(--chats-radius-surface) var(--chats-radius-surface);
  background: var(--glass);
  font-size: var(--chats-text-label);
  overflow-wrap: anywhere;
}
.approval-card :focus-visible, .approval-card:focus-visible {
  outline: 2px solid var(--accent-foreground);
  outline-offset: -2px;
}
.approval-header, .approval-actions { display: flex; align-items: center; gap: var(--chats-space-8); }
.approval-header { color: var(--accent-foreground); }
.approval-header svg { flex: none; }
.approval-header h3 { margin: 0; font: inherit; font-weight: 600; }
.approval-body {
  min-block-size: var(--chats-space-24);
  overflow: auto;
  overscroll-behavior: contain;
  /* Room for a focus ring, without moving the text off the line of the buttons. */
  margin: -2px;
  padding: 2px;
}
.approval-content, .approval-feedback-row {
  display: grid;
  grid-auto-rows: max-content;
  gap: var(--chats-space-4);
}
.approval-content { grid-template-columns: minmax(0, 1fr); }
.approval-body label { color: var(--muted); font-weight: 500; }
.approval-with-fields :deep(code.approval-text) { max-block-size: none; overflow: visible; }
.approval-body p, .approval-footer p { margin: 0; }
.approval-fields {
  display: flex;
  flex-direction: column;
  gap: var(--chats-space-4);
  padding: var(--chats-space-4) var(--chats-space-8);
  border: 1px solid var(--border);
  border-radius: var(--chats-radius-control);
  background: var(--panel);
}
.approval-fields h4, .approval-fields dl, .approval-fields dd, .approval-fields p { margin: 0; }
.approval-fields h4 { font: inherit; font-weight: 600; }
.approval-fields dt { color: var(--muted); }
.approval-fields code { white-space: break-spaces; overflow-wrap: anywhere; unicode-bidi: isolate; }
.approval-footer {
  display: grid;
  flex: none;
  gap: var(--chats-space-4);
  font-size: var(--chats-text-small);
  color: var(--muted);
}
.approval-actions { flex-wrap: wrap; }
.approval-feedback {
  box-sizing: border-box;
  width: 100%;
  padding: var(--chats-space-4) var(--chats-space-8);
  border: 1px solid var(--field);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  color: var(--text);
  font: inherit;
  resize: none;
}
.approval-error { color: var(--red); }
@media (max-width: 700px) {
  .approval-card { padding: var(--chats-space-8); }
  .approval-actions button { min-width: 40px; min-height: 40px; }
  .approval-feedback { font-size: 16px; }
}
</style>
