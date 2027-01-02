<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, toRef, watch } from "vue";
import { ChevronRight, FileText, Globe, Mic, MicOff, Pencil, Search, Terminal, TriangleAlert } from "lucide-vue-next";
import { CHAT_QUEUE_LIMIT, chatPromptCommandId, slashCommandTreatment, statusDescription, type ChatActivity, type ChatEntry, type ChatPermissionMode, type EffortLevel,
  type ChatProfile, type ChatQuestionReply, type ChatQuestionRequest, type ChatView, type Lane, type Session } from "@lanehouse/contracts";
import type { ClientRuntime, CommandCatalogState } from "../runtime.ts";
import {
  MAX_DRAFT, answerDeliveryFor, editWait, finishComposition, messageQueued, observeDraft, pendingChatPrompt, createMarkdownCache, longReply, sendMessage, shownText, takeBackText, threadRows, trackChatSend, trackRestoredEdit,
  unconfirmedRestore, workActionsLabel, workedFor, workOutcomesLabel, type Draft, type DraftEdit, type ThreadRow,
} from "./conversation.ts";
import { compactsAt, contextMeter } from "./context-meter.ts";
import ContextRing from "./ContextRing.vue";
import { useConversationHistory } from "./use-conversation-history.ts";
import { useReplyAnnouncement } from "./reply-announcement.ts";
import { useSlashCommands } from "./use-slash-commands.ts";
import { useDictation } from "./dictation.ts";
import { captureDictation, prepareDictation } from "./dictation-capture.ts";
import { DictatedRange } from "./dictation-edit.ts";
import AssistantMessage from "./AssistantMessage.vue";
import ConversationLane from "./ConversationLane.vue";
import ApprovalCard from "./ApprovalCard.vue";
import QueueStrip from "./QueueStrip.vue";
import RestartNotice from "./RestartNotice.vue";
import ComposerButton, { useHold, type ComposerMode } from "./ComposerButton.vue";
import ChatModelModeMenu from "./ChatModelModeMenu.vue";
import { shownEffort } from "./effort.ts";
import ChatTurnActivity from "./ChatTurnActivity.vue";
import ChatRetryLine from "./ChatRetryLine.vue";
import ChatUsageLimit from "./ChatUsageLimit.vue";
import ChatHelperTray from "./ChatHelperTray.vue";
import ChatCompactionLine from "./ChatCompactionLine.vue";
import { activeChatRequest, approvalWaitingElsewhere } from "./approvals.ts";
import { useApprovalReview } from "./use-approval-review.ts";
import QuestionDeck from "./QuestionDeck.vue";
import ToolRow from "./ToolRow.vue";
import StepOutputPanel from "./StepOutputPanel.vue";
import UserMessage from "./UserMessage.vue";
import { laneRowId, placeLaneRows, type LaneThreadRow } from "./lane-rows.ts";
import { laneDescription, laneStage, type Chat } from "./model.ts";
import type { TurnActivityPhase } from "./working-activity.ts";
import type { leadStart } from "./lead-start.ts";
import { clearLeadHint, leadHint, leadHintGeneration, leadHintTold } from "./lead-hints.ts";
import { rememberChatMode } from "./preferences.ts";

const props = withDefaults(defineProps<{
  signInTerminal?: { open: boolean; disabled: boolean };
  view?: ChatView; rejectedView?: boolean; agentTurnId?: string;
  runtime: ClientRuntime; draft: Draft; live: boolean; readOnly: boolean; activity?: ChatActivity;
  leadPasses?: Chat["leadPasses"];
  tasks?: Chat["tasks"]; tasksReady?: boolean;
  tray?: Pick<InstanceType<typeof ChatHelperTray>["$props"], "rows" | "read" | "panelOpen">;
  waitingApproval?: boolean; waitingQuestion?: boolean; roomHeading?: HTMLElement; watchId?: string; commandCatalog?: CommandCatalogState;
  viewing?: boolean; visit?: number; latestReply?: Session["latestReply"]; paneFocused?: boolean; idSuffix?: string;
  // The lanes this lead started, shown as live rows where each started. Only the lead's room passes them.
  lanes?: readonly Lane[];
  // The project's lanes, so a report's card has its lane's own title and can open it.
  projectLanes?: readonly Lane[];
  // A Codex chat, whose mode menu offers Codex's modes.
  codex?: boolean;
  profile?: ChatProfile;
  lane?: boolean;
  // The project this chat leads.
  leads?: string;
  // This chat was started as the lead, and the roster does not say yet that it leads.
  leadStart?: ReturnType<typeof leadStart>;
  leadStartReason?: string;
  // Who leads the project.
  projectLead?: string;
  projectRoot?: string;
}>(), { tasksReady: true });
const emit = defineEmits<{ signIn: []; retryLead: []; singleChat: []; openLane: [sessionId: string]; helpers: [origin?: HTMLElement, id?: string] }>();
const view = toRef(props, "view");
const tasksLive = computed(() => props.live && props.tasksReady);
const trayTasks = computed<Chat["tasks"]>((last) => props.tasks ?? (tasksLive.value ? undefined : last));
const leadHintNow = computed(() => leadHint(view.value?.sessionId, props.codex ? "Codex" : "Claude"));
// A lane's report can be the message that tells the agent, so nothing was sent from here.
watch(() => {
  const { turn, entries, sessionId } = view.value ?? {};
  return (turn?.delivered || turn?.outcome === "completed") && leadHintTold(sessionId, entries?.findLast(({ role }) => role === "user")?.at);
}, (told) => { if (told) clearLeadHint(view.value?.sessionId, leadHintGeneration(view.value?.sessionId)); }, { immediate: true });
// The hint goes once a message is applied, which means Claude has it; a rejected or unconfirmed send keeps it.
// The hint generation shown when the last message was sent; only that hint goes when the message is applied.
let hintAtSend: number | undefined;
watch(() => props.draft.feedback, (feedback) => { if (feedback === "sent") clearLeadHint(view.value?.sessionId, hintAtSend); });
const conversation = ref<HTMLElement>();
const editor = ref<HTMLTextAreaElement>();
let composerEdit: (DraftEdit & { draft: Draft; before: string }) | undefined;
const replyChoice = ref(new Map<string, boolean>());
// Replies that were the newest while this chat was open. They stay open until the chat is opened again, so a long reply
// never folds in front of the reader.
const newestReplies = ref(new Set<string>());
const replyOpen = (id: string) => replyChoice.value.get(id) ?? newestReplies.value.has(id);
const workExpansion = ref(new Map<string, { open: boolean }>());
const openTools = ref(new Set<string>());
const copied = ref("");
const interruptPending = ref(false);
const interruptFeedback = ref("");
const settingsPending = ref(false);
const composerFeedback = ref("");
const settingsError = ref("");
const confirmRetry = ref(false);
const cancelRetryButton = ref<HTMLButtonElement>();
const questionDeck = ref<InstanceType<typeof QuestionDeck>>();
const questionSending = ref<string>();
const answerDelivery = computed(() => answerDeliveryFor(props.draft));
const dismissedQuestions = ref(new Set<string>());
const questionError = ref<{ key: string; message: string; kind?: "unconfirmed" | "stale" }>();
const staleNotice = ref(false);
const answerFailed = "The answer was not sent. Try again.";
const feedback = {
  sending: "Sending…", sent: "Message sent.", failed: "Message failed to send.",
  stopped: "Stopped before sending. Your message is back in the box.",
  unconfirmed: "Send unconfirmed. Check the conversation before trying again.",
};
const rejectedSend = {
  CAPACITY: "All chat slots are busy. Try again when another reply finishes.",
  SIGN_IN_REQUIRED: "Sign in to send a message. Your draft was kept.",
  STALE_FRESH_INTENT: "The fresh session selection changed. Review your draft and send it again.",
};
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const suggestions = computed(() => props.leads ? ["Suggest three lanes for this project", "Plan a goal and start the lanes"]
  : ["Explain this project", "Help me plan a change"]);
const numbers = new Intl.NumberFormat();
const signedOut = computed(() => view.value?.auth?.state === "signed_out");

watch(view, (current) => {
  if (current) observeDraft(props.runtime, answerDelivery.value, current);
}, { immediate: true });
for (const delivery of [toRef(props, "draft"), answerDelivery]) {
  watch([() => delivery.value.feedback, () => props.readOnly && delivery !== answerDelivery], ([status, readOnly], _, cleanup) => {
    if (status !== "sent") return;
    const state = delivery.value;
    if (readOnly) state.feedback = undefined;
    else {
      const timer = setTimeout(() => { state.feedback = undefined; }, 2000);
      cleanup(() => clearTimeout(timer));
    }
  }, { immediate: true });
}
onUnmounted(() => {
  if (props.draft.feedback === "sent") props.draft.feedback = undefined;
  finishComposition(props.draft);
  afterComposition?.();
});

const freshPending = ref(false);
const freshFeedback = ref("");
const stopped = computed(() => view.value?.status.value === "unknown" && view.value.status.reason === "failed" &&
  !view.value.freshIntentId);
const canUseConversation = computed(() => view.value?.state === "ready" || !!view.value?.canRetry ||
  (!!view.value?.canRecoverFresh && !!view.value.freshIntentId));
const chatStarting = computed(() => props.live && !props.readOnly && !props.rejectedView &&
  !canUseConversation.value && (!view.value || view.value.state === "loading"));
// Its first message waits, so that the agent gets it as the lead.
const waitsForLead = computed(() => props.leadStart === "setting" || props.leadStart === "failed");
const leadLine = computed(() => props.leadStart === "setting" ? "Making this chat the lead…"
  : props.leadStart === "failed" ? props.live ? `This chat does not lead. ${props.leadStartReason ?? "Lanehouse could not set it."}` : "" // Offline, the roster can be old.
  : props.leadStart === "taken" && props.projectLead && !shownRows.value.length ? `Another chat leads this project: ${props.projectLead}. This one is a single chat.` : "");
const earlyEnter = ref(false);
watch([chatStarting, () => props.leadStart, () => props.draft.text], () => { earlyEnter.value = false; });
const shownRunningTurn = computed(() => view.value?.turn?.outcome === "running" ? view.value.turn.id : undefined);
// A refused view is still readable history. Only the roster describes its live turn.
const runningTurn = computed(() => props.rejectedView ? props.agentTurnId : shownRunningTurn.value);
const running = computed(() => !!runningTurn.value);
const viewMatchesTurn = computed(() => runningTurn.value === shownRunningTurn.value);
const turnInterrupt = computed(() => {
  const interrupt = view.value?.interrupt;
  if (!props.rejectedView) return interrupt;
  if (!running.value) return;
  return viewMatchesTurn.value && interrupt === "unconfirmed" ? interrupt : "available";
});
const canCompose = computed(() => props.live && !props.readOnly && !freshPending.value &&
  canUseConversation.value && turnInterrupt.value !== "stopping" && props.draft.feedback !== "sending");
const approvalCard = ref<InstanceType<typeof ApprovalCard>>();
const canDecide = computed(() => props.live && !props.readOnly && !interruptPending.value &&
  view.value?.state === "ready" && turnInterrupt.value !== "stopping");
const {
  current: pendingApproval, notice: approvalNotice, error: approvalError, fileText: approvalText,
  fileComplete: approvalComplete, readError: approvalReadError, unitsRead: approvalUnits,
  retry: retryApprovalRead, decide: decideApproval, sending: approvalSending,
} = useApprovalReview(() => props.runtime, view, canDecide, toRef(props, "watchId"));
const waitingApproval = computed(() => !approvalNotice.value && activeChatRequest(view.value)?.kind !== "approval" &&
  (view.value?.status.value === "waiting_approval" || (view.value?.state !== "ready" && props.waitingApproval)));
// A decision disables the button that has the focus, which drops it before the card leaves.
let decidedHere = false;
function decide(...decision: Parameters<typeof decideApproval>) {
  decidedHere = !!approvalCard.value?.containsFocus();
  void decideApproval(...decision);
}
watch(() => pendingApproval.value?.key, (key) => {
  const hadFocus = approvalCard.value?.containsFocus() || decidedHere;
  decidedHere = false;
  if (voice.active.value) {
    if (hadFocus) void nextTick(focusComposer);
    return;
  }
  void nextTick(() => {
    if (key) focusApproval();
    else if (hadFocus && idleRoomFocus() && !focusQuestion()) {
      // While the reply runs it can ask again: from here the next card takes the focus, and no phone opens its keyboard.
      if (running.value) conversation.value?.focus({ preventScroll: true });
      else focusComposer();
    }
  });
});
onMounted(() => { if (pendingApproval.value) focusApproval(); });

// By chat, request and revision, not generation: a question that survives a generation change keeps its deck and
// the answer typed into it. The answer itself carries the generation current when it is sent.
function requestKey(request: ChatQuestionRequest, current: ChatView) {
  return `${current.agentId}:${request.id}:${request.revision}`;
}
function questionState(current: ChatView, request: ChatQuestionRequest) {
  return current.entries.find(({ id, question }) =>
    id === request.entryId || question?.requestId === request.id)?.question?.state;
}
const pendingQuestion = computed(() => {
  const current = view.value;
  if (current?.state !== "ready") return;
  const active = activeChatRequest(current);
  const request = active?.kind === "question" ? active.request : undefined;
  if (request && dismissedQuestions.value.has(requestKey(request, current))) return;
  if (request) return { request, key: requestKey(request, current) };
});
const replied = useReplyAnnouncement(view, () => props.codex ? "Codex" : "Claude", pendingQuestion);
const answerFeedback = computed(() => {
  const { feedback, turnId, questionRequestId } = answerDelivery.value;
  if (feedback !== "failed") return feedback;
  if (turnId) return turnId === view.value?.turn?.id ? feedback : undefined;
  return questionRequestId && questionRequestId === pendingQuestion.value?.request.id ? feedback : undefined;
});
watch(view, (current) => {
  if (!current || current.state !== "ready") return;
  const available = new Set(current.requests?.map((request) => requestKey(request, current)));
  for (const key of dismissedQuestions.value) {
    if (!available.has(key)) dismissedQuestions.value.delete(key);
  }
});
watch(view, (current) => {
  if (current?.state === "ready" && questionError.value?.kind === "unconfirmed") questionError.value = undefined;
}, { flush: "post" });
watch(staleNotice, (visible, _, cleanup) => {
  if (!visible) return;
  const timer = setTimeout(() => { staleNotice.value = false; }, 4_000);
  cleanup(() => clearTimeout(timer));
});
watch(pendingQuestion, (pending, previous) => {
  if (!previous || pending?.key === previous.key) return;
  const hadFocus = questionDeck.value?.containsFocus();
  const current = view.value;
  const issue = questionError.value?.key === previous.key ? questionError.value.kind : undefined;
  if (current?.state === "ready" && previous.key === requestKey(previous.request, current) &&
      issue !== "unconfirmed" && questionSending.value !== previous.key) {
    const state = questionState(current, previous.request);
    const answered = state === "answered" || state === "declined";
    if (issue === "stale" && !state) staleNotice.value = !listsPending(current, previous.request.id);
    else if (answered && (issue === "stale" || hadFocus || questionDeck.value?.hasDraft())) staleNotice.value = true;
  }
  if (!hadFocus) return;
  void nextTick(() => {
    if (!focusQuestion() && !focusApproval()) focusComposer();
  });
});

function listsPending(current: ChatView, requestId: string) {
  return current.requests?.some((request) => request.id === requestId && request.state === "pending");
}

function reportStaleAnswer(key: string, request: ChatQuestionRequest, generation: string) {
  const current = view.value;
  if (current?.state !== "ready" || current.generation !== generation) return;
  if (listsPending(current, request.id)) {
    questionError.value = { key, message: "This question is still pending.", kind: "stale" };
  } else {
    const state = questionState(current, request);
    if (!state || state === "answered" || state === "declined") staleNotice.value = true;
  }
}

function reportUnconfirmedAnswer(key: string) {
  if (pendingQuestion.value?.key !== key) return;
  questionError.value = { key, message: "The answer is unconfirmed. Check the conversation before retrying.", kind: "unconfirmed" };
}

async function answerQuestion(reply: ChatQuestionReply) {
  const current = view.value;
  const pending = pendingQuestion.value;
  if (!current || !pending || !canCompose.value || interruptPending.value || questionSending.value || answeringRecoveredQuestion.value) return;
  const { key, request } = pending;
  const { sessionId, agentId, generation } = current;
  const messageAnswer = recoveredQuestion.value && reply.kind === "answers";
  questionSending.value = key;
  questionError.value = undefined;
  staleNotice.value = false;
  try {
    const command = { op: "question.answer" as const, args: {
      sessionId, agentId, generation, requestId: request.id, revision: request.revision, reply,
      // A recovered question's answers go out as a new prompt, at the effort the menu shows.
      effort: shownEffort(view.value?.settings, view.value?.selectedModel, view.value?.availableModels),
    } };
    const send = messageAnswer ? props.runtime.startCommand(command) : undefined;
    if (send) {
      answerDelivery.value.questionRequestId = request.id;
      trackChatSend(props.runtime, answerDelivery.value, send.id, send.receipt);
    }
    const receipt = await (send?.receipt ?? props.runtime.command(command));
    // A recovered answer goes as a prompt, and the server keeps its question until that prompt is delivered.
    // So an accepted one leaves the deck in place, disabled while its turn runs, with the typed answer. It goes
    // when the view drops the question and comes back if the send fails.
    if (receipt.status === "applied" || (receipt.status === "accepted" && !messageAnswer)) {
      if (pendingQuestion.value?.key === key) dismissedQuestions.value.add(key);
    } else if (receipt.status === "accepted") {
      // Pending: the composer's send status follows it from here.
    } else if (receipt.status === "outcome_unknown") {
      if (!messageAnswer) reportUnconfirmedAnswer(key);
    } else if (receipt.status === "rejected" && receipt.code === "QUESTION_ANSWERED") {
      staleNotice.value = true;
    } else if (receipt.status === "rejected" && receipt.code === "STALE_REQUEST") {
      reportStaleAnswer(key, request, generation);
    } else {
      const invalid = receipt.status === "rejected" && receipt.code === "INVALID_COMMAND";
      questionError.value = { key, message: invalid ? "The answer did not match this question. Check your choices and try again." : answerFailed };
    }
  } catch {
    if (!messageAnswer) reportUnconfirmedAnswer(key);
  } finally {
    questionSending.value = undefined;
  }
}
const canWrite = computed(() => canCompose.value && !running.value && (!pendingQuestion.value || props.rejectedView));
const recoveredQuestion = computed(() => !!pendingQuestion.value && !!view.value?.turn &&
  pendingQuestion.value.request.turnId !== runningTurn.value);
const answeringRecoveredQuestion = computed(() => recoveredQuestion.value && running.value);
const workingWithDraft = computed(() => running.value && !!props.draft.text);
const voiceDraft = props.draft;
let sendAfterDictation = false;
let spoken: DictatedRange | undefined;
let speechScroll: number | undefined;
let afterComposition: (() => void) | undefined;
let replacingSpeech = false;
let pendingSpeechUndo: { range: DictatedRange; text: string } | undefined;
function focusTextarea(event: FocusEvent) {
  const undo = pendingSpeechUndo;
  pendingSpeechUndo = undefined;
  if (undo && undo.text === editor.value?.value) undo.range.commit(editor.value);
  commands.fromTextarea(event);
}
function showSpeech(words: string) {
  if (!spoken) return;
  if (voiceDraft.composing) { afterComposition = () => showSpeech(words); return; }
  const { start, length } = spoken;
  const before = voiceDraft.text;
  const text = spoken.replace(before, words);
  if (text === before) return;
  const input = editor.value;
  if (voiceDraft === props.draft && input?.value === before) {
    const { selectionStart, selectionEnd, selectionDirection, scrollTop } = input;
    const end = start + length;
    const newEnd = start + spoken.length;
    const follow = speechScroll !== undefined && Math.abs(scrollTop - Math.min(speechScroll, input.scrollHeight - input.clientHeight)) <= 2;
    const move = (offset: number) => offset >= end ? offset + newEnd - end : Math.min(offset, newEnd);
    const caret = selectionStart === selectionEnd && selectionStart > start && selectionStart < end ? newEnd : undefined;
    input.setRangeText(text.slice(start, newEnd), start, end, "end");
    input.setSelectionRange(caret ?? move(selectionStart), caret ?? move(selectionEnd), selectionDirection);
    if (follow && newEnd < text.length && input.scrollHeight > input.clientHeight) {
      // Measure the wrapped speech endpoint without modifying the editor's undo history.
      const mirror = input.cloneNode() as HTMLTextAreaElement;
      mirror.removeAttribute("id");
      Object.assign(mirror.style, { position: "fixed", visibility: "hidden", overflow: "hidden",
        boxSizing: "border-box", width: `${input.clientWidth}px` });
      mirror.value = text.slice(0, newEnd);
      input.after(mirror);
      input.scrollTop = mirror.scrollHeight - input.clientHeight;
      mirror.remove();
    } else input.scrollTop = follow ? input.scrollHeight : scrollTop;
    speechScroll = follow ? input.scrollTop : undefined;
  }
  rememberComposerEdit(before, { start, end: start + length });
  replacingSpeech = true;
  voiceDraft.text = text;
  replacingSpeech = false;
}
const voice = useDictation(undefined, undefined, {
  native: () => captureDictation(props.runtime),
  begin: () => {
    spoken = new DictatedRange(editor.value?.selectionStart ?? voiceDraft.text.length);
    speechScroll = editor.value?.scrollTop;
  },
  update: showSpeech,
  finish(keep) {
    const update = afterComposition;
    function finishSpeech() {
      if (!keep) showSpeech("");
      else if (spoken?.length) {
        const input = editor.value;
        if (input?.ownerDocument.activeElement === input) spoken.commit(input);
        else pendingSpeechUndo = { range: spoken, text: voiceDraft.text };
      }
      spoken = undefined;
    }
    afterComposition = undefined;
    if (voiceDraft.composing) afterComposition = () => { if (keep) update?.(); finishSpeech(); };
    else finishSpeech();
  },
});
const canSubmit = computed(() => canWrite.value && !waitsForLead.value && !voice.active.value &&
  !props.draft.composing && !settingsPending.value);
const restoredUnconfirmed = computed(() => Boolean(unconfirmedRestore(props.draft)));
const canSend = computed(() => canSubmit.value && !restoredUnconfirmed.value && !queueSending.value && !props.draft.queueEditing &&
  props.draft.text.length <= MAX_DRAFT && !!props.draft.text.trim());
const canRetry = computed(() => canSubmit.value && restoredUnconfirmed.value && !props.draft.composing);
// While Claude works, the composer queues the message for the next turn instead of sending it.
const queueSending = computed(() => !!props.draft.queueing);
const queueError = computed({
  get: () => props.draft.queueError ?? "",
  set: (text) => { props.draft.queueError = text || undefined; },
});
// A queue command whose outcome is unknown is never retried automatically: the draft stays, the user checks the
// strip, and the next Enter is a new submission.
const QUEUE_CHECK = "Check the queue before sending again.";
const queueRemoving = ref(new Set<string>());
const queueResuming = ref(false);
const queueFull = computed(() => (view.value?.queue?.items.length ?? 0) >= CHAT_QUEUE_LIMIT);
// Only a turn Claude really has (the server says it was delivered): while its prompt is pending, or a fresh session
// is still being prepared, Enter neither queues nor clears the draft.
const canQueueDraft = computed(() => canCompose.value && !waitsForLead.value && !pendingQuestion.value && !voice.active.value &&
  !props.draft.composing && !settingsPending.value &&
  !restoredUnconfirmed.value && !queueSending.value && !props.draft.queueEditing && !queueFull.value &&
  props.draft.text.length <= MAX_DRAFT && !!props.draft.text.trim());
const canQueue = computed(() => running.value && viewMatchesTurn.value && !!view.value?.turn?.delivered &&
  !interruptPending.value && turnInterrupt.value === "available" && canQueueDraft.value);
const composerMode = computed((): ComposerMode => {
  if (voice.active.value) return running.value ? "queue" : "send";
  const written = !!props.draft.text.trim();
  const interrupt = running.value ? turnInterrupt.value : undefined;
  if (!interrupt) return written ? "send" : "empty";
  if (interruptPending.value || interrupt === "stopping") return "stopping";
  if (interrupt === "unconfirmed") return "force";
  return written && viewMatchesTurn.value ? "queue" : "stop";
});
const canStop = computed(() => props.live && !props.readOnly);
const canPress = computed(() => {
  if (voice.active.value) return voice.status.value !== "stopping" && !props.draft.composing;
  switch (composerMode.value) {
    case "send": return canSend.value;
    case "queue": return canQueue.value;
    case "stop": case "force": return canStop.value;
    default: return false;
  }
});
function pressComposer() {
  if (composerMode.value === "stop" || composerMode.value === "force") void interrupt(composerMode.value === "force");
  else submit();
}
// Enter just after Stop, or just after the stopped reply ends, was meant for the reply. The text stays in the box.
const { held: enterHeld, hold: holdEnter } = useHold();
// The small Stop is held when the reply it would stop is another one than a moment ago.
const { held: stopHeld, hold: holdStop } = useHold();
const HELD_ENTER_MESSAGE = "Your draft was kept. Press Enter again in a moment or click Send.";
const OFFLINE_MESSAGE = "Waiting for the server…";
watch(() => props.live, (live) => {
  if (live && composerFeedback.value === OFFLINE_MESSAGE) composerFeedback.value = "";
});
let stoppedTurn: string | undefined;
watch(runningTurn, (turn, before) => {
  if (turn) holdStop();
  if (before && before === stoppedTurn) holdEnter();
}, { flush: "sync" });
function enter(dictated = false) {
  if (voice.active.value) {
    if (props.draft.composing) return;
    if (enterHeld.value) {
      composerFeedback.value = HELD_ENTER_MESSAGE;
      return;
    }
    if (voice.status.value === "stopping") return;
    focusComposer();
    sendAfterDictation = true;
    if (voice.status.value === "checking") voice.close();
    else void voice.activate();
    return;
  }
  if (!enterHeld.value) {
    if ((chatStarting.value || waitsForLead.value) && props.draft.text.trim()) earlyEnter.value = true;
    else if (dictated && props.draft.text.trim() && !(running.value ? canQueue.value : canSend.value)) {
      if (props.live && running.value && queueFull.value) queueError.value = queueRefusal.value.CAPACITY!;
      else composerFeedback.value = !props.live ? OFFLINE_MESSAGE
        : props.draft.text.length > MAX_DRAFT ? "Shorten your draft to 16,000 characters before sending."
        : "Your draft was kept. Try again when this chat can take a message.";
    }
    else submit();
  } else if (props.draft.text.trim()) composerFeedback.value = HELD_ENTER_MESSAGE;
}
// The button that has the focus can go away or stop working when a reply ends: the box takes the focus.
watch(composerMode, () => {
  const focused = conversation.value?.ownerDocument.activeElement;
  if (!focused?.matches(".composer-button, .turn-stop") || !conversation.value?.contains(focused)) return;
  void nextTick(() => { if (!focused.isConnected || (focused as HTMLButtonElement).disabled) focusComposer(); });
});
const agentName = computed(() => props.codex ? "Codex" : "Claude");
const queueRefusal = computed((): Partial<Record<string, string>> => ({
  CAPACITY: "The queue is full. Remove a message or wait for this reply.",
  SESSION_BUSY: "This chat cannot take queued messages right now. Your draft was kept.",
  CHAT_COMMAND_TERMINAL: "This command is available in the command-line app. Your draft was kept.",
  UNAVAILABLE: `${agentName.value} is unavailable. Your draft was kept.`,
  STALE_REQUEST: `${agentName.value} has finished this reply. Your draft was kept; press Enter to send it.`,
}));
const voiceLabel = computed(() => {
  if (!canDictate.value) return dictationBlock.value || "Finish typing this word before dictating.";
  if (["unsupported", "checking", "installing", "stopping"].includes(voice.status.value)) return voiceMessage.value;
  if (voice.status.value === "pack") return "Download English speech pack";
  if (voice.active.value) return "Stop dictation";
  if (["denied", "retry", "start-failed"].includes(voice.status.value)) return "Retry dictation";
  return "Dictate";
});
const voiceMessage = computed(() => {
  switch (voice.status.value) {
    case "unsupported": return "On-device dictation is unavailable in this browser.";
    case "denied": return "Microphone access was denied. Allow microphone access in your browser and retry.";
    case "retry": return "Dictation was unavailable. Check your microphone and try again.";
    case "start-failed": return "Dictation couldn’t start. Nothing was heard.";
    case "microphone-lost": return "The microphone went away. Your draft was kept.";
    case "sleep": return "Dictation ended after a long pause. Your draft was kept.";
    case "limit": return "Dictation stopped after ten minutes. Your draft was kept.";
    case "lost": return "Dictation lost its connection. Your draft was kept.";
    case "pack": return "On-device dictation needs the English speech pack.";
    case "installing": return "Downloading the English speech pack…";
    case "checking": return "Checking on-device dictation…";
    case "starting": return "Starting microphone…";
    case "stopping": return "Finishing dictation…";
    case "listening": return `${voice.sound.value ? "Sound detected" : "Listening"} · ${voice.elapsed.value}s`;
    case "idle": return "";
  }
});
const dictationBlock = computed(() => props.readOnly || stopped.value ? "This message box is unavailable." :
  pendingQuestion.value ? "Answer the question before dictating." :
  queueSending.value || props.draft.feedback === "sending" ? "Wait for the message to finish sending before dictating." : "");
const canDictate = computed(() => !dictationBlock.value && (voice.active.value || !props.draft.composing));
const questionDraftKept = "A question is waiting. Your draft was kept.";
let questionInterruptedSend = false;
watch(pendingQuestion, (question) => { if (!question && composerFeedback.value === questionDraftKept) composerFeedback.value = ""; });
watch([voice.active, dictationBlock, () => props.paneFocused, () => props.draft, () => props.live], ([active, blocked, focused, draft, live], previous) => {
  if (active && !live && previous[4]) {
    sendAfterDictation = false;
    composerFeedback.value = OFFLINE_MESSAGE;
    voice.lost();
    return;
  }
  const sameComposer = !blocked && focused !== false && draft === voiceDraft;
  if (active && sameComposer) return;
  const shouldSend = sendAfterDictation && sameComposer && voice.status.value === "idle";
  if (sendAfterDictation && pendingQuestion.value && focused !== false && draft === voiceDraft) questionInterruptedSend = true;
  if (!active && questionInterruptedSend) {
    questionInterruptedSend = false;
    if (pendingQuestion.value && draft.text.trim()) composerFeedback.value = questionDraftKept;
  }
  sendAfterDictation = false;
  if (active && (voice.status.value === "checking" || draft !== voiceDraft)) voice.close();
  else if (active) void voice.activate();
  else if (shouldSend) enter(true);
});
onMounted(() => window.addEventListener("keydown", voiceKey));
onUnmounted(() => window.removeEventListener("keydown", voiceKey));
const pendingPrompt = computed<ChatEntry | undefined>(() => {
  const { awaiting, feedback } = props.draft;
  if (feedback === "sending" && awaiting?.text) return { id: awaiting.id, text: awaiting.text, role: "user", streaming: true };
});
const turnActivity = computed(() => {
  const activity = props.activity;
  if (activity && activity.agentId === view.value?.agentId && activity.turnId === runningTurn.value) return activity;
});
const turnStart = computed<Pick<ChatActivity, "turnId" | "startedAt"> | undefined>((previous) => {
  if (turnActivity.value) return turnActivity.value;
  // Waiting on user input removes the activity frame, but the turn keeps the same start time.
  if (previous?.turnId === runningTurn.value) return previous;
});
const activityPhase = computed<TurnActivityPhase | undefined>(() => {
  const current = view.value;
  if (!props.live || props.readOnly || !current || interruptPending.value ||
      turnInterrupt.value === "stopping" || turnInterrupt.value === "unconfirmed") return;
  const { turn } = current;
  const { awaiting, feedback } = props.draft;
  const localSend = feedback === "sending" && !awaiting?.stopRequested ? awaiting : undefined;
  if (!running.value || !turn || turn.id !== runningTurn.value) {
    if (canUseConversation.value && localSend && !localSend.turnObserved &&
        (!turn || turn.id !== localSend.turnId)) return "sending";
    return;
  }
  if (pendingQuestion.value || pendingApproval.value || props.waitingApproval ||
      current.status.value === "waiting_question" || current.status.value === "waiting_approval") return "input";
  if (current.status.value === "waiting") return "waiting";
  if (turnActivity.value?.tool) return "tool";
  if (current.entries.some(({ role, streaming, text, turnId }) =>
    role === "assistant" && streaming && text && turnId === turn.id)) return "writing";
  if (pendingChatPrompt(current) || current.freshIntentId || localSend?.turnId === turn.id) {
    return "sending";
  }
  return "working";
});
const activityShowsAnswerSend = computed(() => activityPhase.value === "sending" && answerFeedback.value === "sending");
// A report can arrive in the thread while the user is operating the lane controls beside it.
const readingDetails = () => conversation.value?.parentElement?.contains(document.activeElement?.closest(".chat-details") ?? null) ?? false;
const { thread, entries, before, exhausted, loadingOlder, gap, following, newReplies, scroll, jump, loadOlder, fresh, entered, glideEnded, wheel, moveRows, travelFrom, changeInPlace, reveal } =
  useConversationHistory(view, () => props.runtime, pendingPrompt, () => (props.lanes ?? []).map((lane) => laneRowId(lane)), readingDetails);
watch(entries, (rows) => {
  const last = rows.findLastIndex(({ role, report }) => role === "user" && !report);
  for (const { id, role } of rows.slice(last + 1)) if (role === "assistant") newestReplies.value.add(id);
}, { immediate: true });
const viewedSession = computed(() => props.viewing && props.live && view.value?.state === "ready"
  ? view.value.sessionId : undefined);
const viewedTurn = computed(() => {
  const current = view.value;
  const reply = props.latestReply;
  if (!following.value || !current || !reply || current.agentId !== reply.agentId) return;
  const rendered = current.turn?.id === reply.turnId
    ? current.turn.outcome === "completed"
    : entries.value.some(({ turnId }) => turnId === reply.turnId);
  return rendered ? reply.turnId : undefined;
});
// A restored reply may lack its live turn ID in history. An explicit visit can still read it.
// Keep the handled turn through scroll and connection changes until the next visit.
let opened = false;
let handledTurn: string | undefined;
watch([viewedSession, () => props.visit, viewedTurn], ([sessionId, visit, turnId], [, priorVisit]) => {
  if (visit !== priorVisit) {
    opened = false;
    handledTurn = undefined;
  }
  if (!sessionId) return;
  const firstView = !opened;
  opened = true;
  const reply = props.latestReply;
  if (!reply || reply.agentId !== view.value?.agentId ||
      reply.turnId === handledTurn || (!firstView && reply.turnId !== turnId)) return;
  handledTurn = reply.turnId;
  if (reply.seen) return;
  void props.runtime.command({
    op: "chat.set_read", args: { sessionId, turnId: reply.turnId, seen: true, revision: reply.revision ?? 0 },
  }).catch(() => {});
}, { flush: "post", immediate: true });
// A card that is already pending when the chat opens is part of the load, so only later cards enter.
const cardMotion = ref(false);
watch(() => view.value?.state, (state) => {
  if (state === "ready" && !cardMotion.value) void nextTick(() => { cardMotion.value = true; });
}, { immediate: true });
const rows = computed(() => threadRows(entries.value));
const reportLane = (id: string) => props.projectLanes?.find((lane) => lane.id.startsWith(id));
const openReports = ref(new Set<string>());
const sameReport = (report: NonNullable<Lane["report"]>, card: NonNullable<ChatEntry["report"]>) =>
  card.word === report.word && card.line === statusDescription(report.line).replace(/\s+/gu, " ");
const latestReports = computed(() => new Map(entries.value.flatMap(({ id, report }) => report && !report.question ? [[report.lane, id] as const] : [])));
function replyLane(entry: ChatEntry) {
  const card = entry.report;
  const lane = card && reportLane(card.lane);
  return card && lane?.state === "reported" && lane.report && latestReports.value.get(card.lane) === entry.id && sameReport(lane.report, card) ? lane : undefined;
}
function startMark(lane: Lane) {
  const stage = laneStage(lane);
  if (stage !== "cut off" && latestReports.value.has(lane.id.slice(0, 8))) return { stage: "started", state: "started" as const };
  return { stage, state: lane.state, line: lane.state === "reported" ? statusDescription(lane.report?.line) || undefined : undefined,
    description: lane.state === "closed" ? undefined : laneDescription(lane) };
}
function toggleReport(id: string, origin: HTMLElement) {
  if (openReports.value.has(id)) changeInPlace(origin, () => openReports.value.delete(id));
  else openReport(id, origin);
}
function openReport(id: string, button: HTMLElement, focus = false) {
  openReports.value.add(id);
  void nextTick(() => {
    if (!button.isConnected || !openReports.value.has(id)) return;
    if (button.parentElement) reveal(button.parentElement);
    if (focus) button.focus({ preventScroll: true });
  });
}
function revealLaneReport(lane: Lane) {
  if (lane.state !== "reported" || !lane.report) return false;
  const entry = entries.value.findLast(({ report }) => report && !report.question && lane.id.startsWith(report.lane));
  if (!entry?.report || !sameReport(lane.report, entry.report)) return false;
  const button = thread.value?.querySelector<HTMLButtonElement>(`[data-entry-id="${CSS.escape(entry.id)}"] button[aria-expanded]`);
  if (!button) return false;
  openReport(entry.id, button, true);
  return true;
}
const shownRows = computed(() => placeLaneRows(rows.value, props.lanes ?? []));
watch(rows, (next) => {
  for (const row of next) {
    if (row.kind !== "work") continue;
    const choice = workChoice(row.entries);
    if (choice) trackWork(row.entries, choice);
  }
});
// A failed turn that ends in its own end-of-turn notice already says why; a tool-denial notice does not, so
// the failure banner still shows after it. The view does not mark which notice ended the turn, so match its text.
const failedUnexplained = computed(() => {
  const current = view.value;
  const turn = current?.turn;
  if (turn?.outcome !== "failed") return false;
  if (current?.state === "error" && current.message) return false;
  const last = current?.entries.at(-1);
  return !(last?.role === "notice" && last.turnId === turn.id &&
    /^(Not sent|Claude acknowledged|Claude did not confirm|Claude chat stopped|\d+ chats? (?:is|are) working(?: or waiting for you)?\.|The chat process (?:exited|did not become ready)|The workspace is unavailable)/.test(last.text));
});
const usage = computed(() => {
  const usage = view.value?.turn?.usage;
  // A stopped reply reports nothing but zeros.
  if (!usage || !Object.values(usage).some(Boolean)) return [];
  return ([
    ["Input", usage.input], ["Output", usage.output],
    ["Cache read", usage.cacheRead], ["Cache write", usage.cacheWrite],
  ] as const).flatMap(([label, value]) => value === undefined ? [] : [`${label} ${numbers.format(value)}`]);
});
// Behind a click on the context ring: what the model really is, the sign-in, and the last turn's token counts. Codex
// reports none of these, so its chats show the model the menu knows and the exact size of the context.
const details = computed(() => {
  const { model, auth, context, stillRuns, selectedModel } = view.value ?? {};
  const known = model?.actual ?? model?.configured;
  const codexModel = props.codex && context ? stillRuns?.model ?? selectedModel?.label ?? "Codex's own model" : undefined;
  const size = props.codex && context
    ? `${numbers.format(context.used)} of ${numbers.format(context.window ?? context.limit)} tokens in context` : undefined;
  return [known ?? codexModel, signedOut.value || props.codex ? undefined : auth?.label, context && compactsAt(context),
    usage.value.join(" · ") || size].filter((part): part is string => !!part);
});
// The reading is still the old model's until the next message.
const modelWaits = computed(() => {
  const { context, stillRuns, settings } = view.value ?? {};
  return !!context && !stillRuns?.model && contextMeter(context, settings?.model ?? "default") !== contextMeter(context);
});
const markdownCache = createMarkdownCache();
const rendered = computed(() => {
  const html = new Map(entries.value.filter(({ role }) => role === "assistant").map((entry) => {
    return [entry.id, markdownCache.html(entry.id, shownText(entry, replyOpen(entry.id)))];
  }));
  markdownCache.keep(new Set(html.keys()));
  return html;
});
const subagentApprovals = computed(() => new Set(view.value?.approvals?.filter(({ subagent }) => subagent).map(({ id }) => id)));

// The server can put its own prefix on a sent message's ID when it confirms it. The row keeps one key, so it stays the
// same element and finishes its way.
function rowKey(row: ThreadRow | LaneThreadRow) {
  return row.kind === "entry" && row.entry.role === "user" ? chatPromptCommandId(row.id) : row.id;
}
function freshId(row: ThreadRow | LaneThreadRow) {
  return [row.id, rowKey(row)].find((id) => fresh.value.has(id));
}
// Messages sent from this panel; they travel from the box instead of rising.
const traveling = new Set<string>();

// A queued message whose turn comes travels from its bubble. It gets a new ID when it is sent, so its text tells which
// one it is. The bubble leaves the page only after this runs.
watch(() => view.value?.queue?.items ?? [], (items, before) => {
  const gone = before.filter(({ id }) => !items.some((item) => item.id === id));
  for (const { id, preview, truncated } of gone) {
    props.draft.queued?.delete(id);
    const start = truncated ? preview.slice(0, -1) : preview;
    const sent = entries.value.findLast(({ id: entryId, role, text }) => role === "user" && fresh.value.has(entryId) &&
      text.replace(/\s+/gu, " ").trim().startsWith(start));
    const bubble = conversation.value?.querySelector(`[data-queue-id="${id}"]`)?.getBoundingClientRect();
    if (!sent || !bubble || !following.value) continue;
    const key = chatPromptCommandId(sent.id);
    if (travelFrom(key, bubble)) traveling.add(key);
  }
});
// The queue sits under the thread, so a change there moves the chat too.
watch(() => view.value?.queue?.items.map(({ id }) => id).join(), moveRows);

// How a fresh row enters. Other messages and lanes rise; tool rows, notices and separators only fade.
function enterKind(row: ThreadRow | LaneThreadRow) {
  if (row.kind === "lane") return "rise";
  if (row.kind === "work") return "fade";
  if (row.entry.role === "user" && !row.entry.report) return traveling.has(chatPromptCommandId(row.id)) ? "travel" : "rise";
  if (row.entry.report) return "rise";
  return row.entry.role === "assistant" ? "reply" : "fade";
}

function enterEnded(event: AnimationEvent) {
  // Only a fresh row's own enter: a spinner or lamp inside it ends its own animations too. A cancelled enter (the
  // panel hidden mid-way) counts as done, so the row does not enter again when the panel is shown.
  const id = (event.target as HTMLElement).dataset.freshId;
  if (id && /^chats-(rise|fade|travel)$/.test(event.animationName)) entered(id);
}

function timeLabel(at?: string) { return at ? timestamp.format(new Date(at)) : undefined; }

// Opening a reply keeps its text where it is, so the reader goes on where it was cut. Folding keeps the button in place.
function toggle(id: string, button: HTMLElement) {
  const open = !replyOpen(id);
  const row = button.closest(".conversation-entry");
  changeInPlace(open && row ? row : button, () => { replyChoice.value.set(id, open); });
}

function workChoice(tools: readonly ChatEntry[]) {
  for (const tool of tools) {
    const choice = workExpansion.value.get(tool.id);
    if (choice) return choice;
  }
}

// Windows can prepend or trim the first tool. Overlapping tools carry the same choice.
function trackWork(tools: readonly ChatEntry[], choice: { open: boolean }) {
  for (const tool of tools) workExpansion.value.set(tool.id, choice);
}

// An untouched group stays open while its turn runs, so a run of tools does not close it between tools.
// A tool seen in the running turn stays in it when history later replaces its turn ID.
// Off the server, the kept view can say running for a turn that has ended, so only a live view counts.
const liveTurnId = computed(() => props.live ? runningTurn.value : undefined);
const liveTurnTools = ref<{ turnId?: string; ids: Set<string> }>({ ids: new Set() });
watch([liveTurnId, () => view.value?.entries], ([turnId, entries]) => {
  if (!turnId) return;
  if (liveTurnTools.value.turnId !== turnId) liveTurnTools.value = { turnId, ids: new Set() };
  for (const entry of entries ?? []) if (entry.role === "tool" && entry.turnId === turnId) liveTurnTools.value.ids.add(entry.id);
}, { immediate: true });

function workLive(tools: readonly ChatEntry[]) {
  const turnId = liveTurnId.value;
  const seen = turnId && liveTurnTools.value.turnId === turnId ? liveTurnTools.value.ids : undefined;
  return tools.some((tool) => tool.streaming || (!!turnId && (tool.turnId === turnId || !!seen?.has(tool.id))));
}

const workIcons = { run: Terminal, read: FileText, edit: Pencil, search: Search, web: Globe };
const workLabels = computed(() => {
  const last = new Map<string | undefined, string>();
  for (const row of rows.value) if (row.kind === "work") last.set(row.turnId, row.id);
  return new Map(rows.value.flatMap((row, index) => {
    if (row.kind !== "work") return [];
    const next = rows.value[index + 1];
    const intermediate = workLive(row.entries) || last.get(row.turnId) !== row.id;
    const time = intermediate ? undefined : workedFor(row.entries, next?.kind === "work" ? next.entries[0] : next?.entry);
    const steps = row.entries.length === 1 ? "1 step" : row.entries.length + " steps";
    const action = intermediate && workActionsLabel(row.entries);
    const label = time ? "Worked for " + time + " · " + steps : action || steps;
    const outcomes = workOutcomesLabel(row.entries);
    const category = row.entries.find(({ tool }) => tool?.action)?.tool?.action;
    const beforeReply = next?.kind === "entry" && next.entry.role === "assistant" && !row.entries.some(({ streaming }) => streaming);
    return [[row.id, { label, outcomes, icon: action && category ? workIcons[category] : undefined,
      timed: !!time, beforeReply }] as const];
  }));
});
// The steps fold away when the turn ends; what is above and below them moves together.
watch(liveTurnId, (turnId) => { if (!turnId) moveRows(); });

function workOpen(tools: readonly ChatEntry[]) {
  return workChoice(tools)?.open ?? (workLive(tools) && !workLabels.value.get(tools[0]?.id ?? "")?.beforeReply);
}

function toggleWork(tools: readonly ChatEntry[]) {
  const choice = workChoice(tools);
  if (choice) choice.open = !choice.open;
  else trackWork(tools, { open: !workOpen(tools) });
}

// A tool that arrives in a closed group is not seen, and its enter would only run when the group opens.
// The getter reads whatever workOpen reads, so a group that closes also drops its fresh tools.
watch(() => rows.value.flatMap((row) => row.kind === "work" && !workOpen(row.entries)
  ? row.entries.filter((entry) => entry.id !== row.id && fresh.value.has(entry.id)).map(({ id }) => id) : []),
(unseen) => { if (unseen.length) entered(...unseen); });

function toggleTool(id: string) {
  if (openTools.value.has(id)) openTools.value.delete(id);
  else openTools.value.add(id);
}

const stepOutput = ref<{ entryId: string; title: string; watchId: string; origin: HTMLElement }>();
function openStepOutput(entry: ChatEntry, origin: HTMLElement) {
  const watchId = props.watchId;
  if (!watchId || !props.live) return;
  emit("helpers");
  stepOutput.value = { entryId: entry.id, title: entry.tool?.description ?? entry.tool?.inputSummary ?? entry.tool?.name ?? "Step output",
    watchId, origin };
}
function readStepOutput(offset?: number, signal?: AbortSignal) {
  const output = stepOutput.value;
  return output ? props.runtime.readStepOutput(output.watchId, output.entryId, offset, signal)
    : Promise.reject(new Error("Saved output is unavailable."));
}
async function closeStepOutput() {
  const origin = stepOutput.value?.origin;
  stepOutput.value = undefined;
  await nextTick();
  (origin?.isConnected ? origin : conversation.value)?.focus({ preventScroll: true });
}
watch(() => props.watchId, () => { if (stepOutput.value) void closeStepOutput(); });

function showHelpers(origin: HTMLElement, id?: string) { stepOutput.value = undefined; emit("helpers", origin, id); }

async function copy(entry: ChatEntry) {
  try {
    await navigator.clipboard.writeText(entry.text);
    copied.value = entry.id;
  } catch {
    copied.value = "";
  }
}

const SETTINGS_VIEW_WAIT_MS = 5_000;
type ChatSettingPatch = { model: string } | { mode: ChatPermissionMode } | { effort: EffortLevel | "default" } | { ultracode: boolean };

// Resolves true once the chat view holds the patch (the server stores each choice as sent), false after the bound.
function viewShows(patch: ChatSettingPatch) {
  const [key, value] = Object.entries(patch)[0] as ["model" | "mode" | "effort" | "ultracode", string | boolean];
  const shown = () => (view.value?.settings?.[key] ?? (key === "ultracode" ? false : "default")) === value;
  if (shown()) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { stop(); resolve(false); }, SETTINGS_VIEW_WAIT_MS);
    const stop = watch(shown, (yes) => {
      if (!yes) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    }, { flush: "sync" });
  });
}

async function configureChat(patch: ChatSettingPatch) {
  const current = view.value;
  if (!current || current.state !== "ready" || props.readOnly || !props.live || settingsPending.value) return;
  settingsPending.value = true;
  settingsError.value = "";
  const { sessionId, agentId, generation } = current;
  const planPick = "mode" in patch && current.approvals?.some((ask) => ask.reviewable && ask.summary.kind === "plan");
  try {
    const receipt = await props.runtime.command({ op: "chat.configure", args: { sessionId, agentId, generation, ...patch } });
    if (receipt.status !== "applied") settingsError.value = receipt.code === "SESSION_BUSY" && "mode" in patch
      ? "Wait for the chat to finish before changing access." : "Could not save the chat setting. Try again.";
    else if (planPick) return; // The view shows the mode approval would apply, which can differ from this pick.
    // The menu and Send stay locked until the view shows the saved choice, so the next pick and the
    // next send are made against it. The server sends that view before the receipt; the wait is bounded.
    else if (!(await viewShows(patch))) settingsError.value = "The chat setting was saved but has not shown yet. Check the selection before you send.";
    else if ("mode" in patch && props.projectRoot && !props.lane) rememberChatMode(props.projectRoot, patch.mode);
  } catch {
    settingsError.value = "Could not confirm the chat setting. Check the selection and try again.";
  } finally {
    settingsPending.value = false;
  }
}

function commandTreatment(text: string) {
  const reserved = slashCommandTreatment(text);
  if (reserved || !props.codex || props.commandCatalog?.state !== "ready") return reserved;
  const bare = /^\/([\w:-]+)$/u.exec(text.trim());
  if (bare && !props.commandCatalog.rows.some(({ name }) => name === bare[1])) return "terminal";
}

async function queueDraft(staleSend = false) {
  const current = view.value;
  if (!current || !(staleSend && !props.rejectedView ? canQueueDraft.value : canQueue.value) || props.draft.composing) return;
  const draft = props.draft;
  const text = draft.text;
  const treatment = commandTreatment(text);
  if (treatment && (props.codex || treatment !== "reset")) {
    commandRefusal.value = { text, treatment };
    return;
  }
  if (treatment === "reset") {
    freshFeedback.value = "Wait for this reply to finish, then start a fresh session.";
    return;
  }
  draft.queueing = { text };
  composerFeedback.value = "";
  queueError.value = "";
  const { sessionId, agentId, generation } = current;
  // The hint shown when this message was queued; a newer one stays.
  const hint = leadHintGeneration(sessionId);
  try {
    const receipt = await props.runtime.command({ op: "chat.queue", args: { sessionId, agentId, generation, text, approvals: true,
      effort: shownEffort(view.value?.settings, view.value?.selectedModel, view.value?.availableModels) } });
    if (receipt.status === "outcome_unknown") {
      queueError.value = QUEUE_CHECK;
    } else if (receipt.status === "applied") {
      messageQueued(draft);
      if (receipt.result?.entryId) (draft.queued ??= new Map()).set(receipt.result.entryId, text);
      clearLeadHint(sessionId, hint);
    } else {
      queueError.value = (receipt.code && queueRefusal.value[receipt.code]) ?? "The message was not queued. Your draft was kept.";
    }
  } catch {
    queueError.value = QUEUE_CHECK;
  } finally {
    if (!draft.queueing?.applied) draft.queueing = undefined;
    focusComposer();
  }
}

async function takeQueued(itemId: string, edit?: string) {
  const current = view.value;
  if (!current || queueRemoving.value.has(itemId)) return;
  const draft = props.draft;
  if (edit !== undefined) draft.queueEditing = true;
  queueRemoving.value = new Set(queueRemoving.value).add(itemId);
  queueError.value = "";
  try {
    const receipt = await props.runtime.command({ op: "chat.queue_remove", args: {
      sessionId: current.sessionId, agentId: current.agentId, itemId,
    } });
    // NOT_FOUND: it already started or another tab removed it; the view shows which.
    if (edit !== undefined && receipt.status === "applied") takeBackText(draft, edit);
    else if (edit !== undefined && receipt.status === "outcome_unknown") unconfirmedEdit(draft, itemId, edit);
    else if (edit !== undefined && receipt.code === "NOT_FOUND") queueError.value = "That message is no longer in the queue. It may have been sent already.";
    else if (receipt.status !== "applied" && receipt.code !== "NOT_FOUND") queueError.value = edit === undefined ? "Could not remove that message." : "Could not take that message back.";
  } catch {
    if (edit === undefined) queueError.value = "Could not confirm the removal. Check the queue.";
    else unconfirmedEdit(draft, itemId, edit);
  } finally {
    const next = new Set(queueRemoving.value);
    next.delete(itemId);
    queueRemoving.value = next;
    if (edit === undefined) return;
    draft.queueEditing = false;
    focusComposer();
  }
}

// The text is never lost: it goes in the box, with a warning, since the message may be queued or sent as well.
function unconfirmedEdit(draft: Draft, itemId: string, text: string) {
  takeBackText(draft, text);
  draft.queued?.delete(itemId);
  draft.queueError = "The edit is unconfirmed. The text is in the box, but it may also be queued or sent: check before you send it.";
}

function editQueued(itemId: string) {
  const text = props.draft.queued?.get(itemId);
  if (text !== undefined && !editWait(props.draft)) void takeQueued(itemId, text);
}

const restartPending = ref<false | "continue" | "dismiss">(false);
const restartId = computed(() => view.value?.restart?.cut ?? view.value?.restart?.reports);
const restartError = ref<{ id: string; text: string }>();
const unconfirmedRestart = "Could not confirm that this was sent. Check the chat before you continue again.";
const restartContinue = ".restart-notice .solid:not([disabled])";
watch(restartId, () => {
  const panel = conversation.value;
  if (!restartPending.value && panel?.querySelector(".restart-notice :focus")) void nextTick(() => {
    if (panel.isConnected && props.paneFocused !== false && panel.ownerDocument.activeElement === panel.ownerDocument.body)
      (panel.querySelector<HTMLButtonElement>(restartContinue) ?? editor.value)?.focus({ preventScroll: true });
  });
});
async function restartChat(action: "continue" | "dismiss") {
  const current = view.value, id = restartId.value;
  if (!current || !id || restartPending.value) return;
  const panel = conversation.value, document = panel?.ownerDocument, focused = panel?.querySelector<HTMLButtonElement>(".restart-notice :focus");
  restartPending.value = action;
  restartError.value = undefined;
  try {
    const { sessionId, agentId, generation } = current;
    const request = props.runtime.startCommand({ op: "chat.restart", args: { sessionId, agentId, generation, id, action } });
    let receipt = await request.receipt;
    while (receipt.status === "accepted") {
      await new Promise((resolve) => setTimeout(resolve, 250));
      receipt = await props.runtime.commandStatus(request.id);
    }
    if (receipt.status === "outcome_unknown") restartError.value = { id, text: unconfirmedRestart };
    if (receipt.status === "rejected") restartError.value = { id: receipt.code === "STALE_REQUEST" ? restartId.value ?? id : id, text: receipt.detail ??
      (receipt.code === "CAPACITY" ? "All chat slots are in use. Try again when one is free." : "This action could not finish. Check the chat and try again.") };
  } catch {
    restartError.value = { id, text: unconfirmedRestart };
  } finally {
    restartPending.value = false;
    await nextTick();
    if (focused && panel?.isConnected && props.paneFocused !== false && (document?.activeElement === document?.body || document?.activeElement === focused)) {
      const target = restartId.value === id && focused.isConnected && !focused.disabled && focused;
      (target || panel.querySelector<HTMLButtonElement>(restartContinue) || editor.value)?.focus({ preventScroll: true });
    }
  }
}

async function resumeQueue() {
  const current = view.value;
  const head = current?.queue?.items[0];
  if (!current || !head || queueResuming.value) return;
  queueResuming.value = true;
  queueError.value = "";
  try {
    const receipt = await props.runtime.command({ op: "chat.queue_resume", args: {
      sessionId: current.sessionId, agentId: current.agentId, itemId: head.id,
      effort: shownEffort(current.settings, current.selectedModel, current.availableModels),
    } });
    if (receipt.status !== "applied") {
      queueError.value = receipt.code === "SESSION_BUSY" ? `${agentName.value} is still stopping. Try Resume again in a moment.`
        : receipt.code === "STALE_FRESH_INTENT" ? "Cancel the fresh session first, then resume."
        : receipt.code === "STALE_REQUEST" ? "The queue changed. Check it, then resume again."
        : "The queue could not resume. It stays paused.";
    }
  } catch {
    queueError.value = "Could not confirm Resume. Check the queue.";
  } finally {
    queueResuming.value = false;
  }
}

function submit(retry = false) {
  if (!retry && running.value) {
    void queueDraft();
    return;
  }
  const allowed = retry ? confirmRetry.value && canRetry.value : canSend.value;
  if (!view.value || !allowed || props.draft.composing) return;
  confirmRetry.value = false;
  interruptFeedback.value = "";
  settingsError.value = "";
  composerFeedback.value = "";
  // A note about an earlier queued message must not hide what happens to this one.
  queueError.value = "";
  const treatment = retry ? undefined : commandTreatment(props.draft.text);
  if (treatment && (props.codex || treatment !== "reset")) {
    commandRefusal.value = { text: props.draft.text, treatment };
    focusComposer();
    return;
  }
  if (treatment === "reset") {
    if (!/^\/(?:clear|reset|new)$/u.test(props.draft.text.trim())) {
      freshFeedback.value = "Use /clear, /reset, or /new without arguments.";
      focusComposer();
      return;
    }
    void changeFreshContext("arm", true);
    return;
  }
  focusComposer();
  approvalNotice.value = "";
  hintAtSend = leadHintGeneration(view.value.sessionId);
  const box = editor.value?.getBoundingClientRect();
  const original = view.value;
  const draft = props.draft;
  sendMessage(props.runtime, draft, original, retry, (text) => {
    if (!retry && !props.codex && !original.freshIntentId && props.draft === draft && draft.text === text &&
        view.value?.generation === original.generation) void queueDraft(!running.value);
  });
  const sent = props.draft.awaiting?.id;
  if (box && sent && travelFrom(sent, box)) traveling.add(sent);
}

function offerRetry() {
  if (!canRetry.value) return;
  confirmRetry.value = true;
  void nextTick(() => cancelRetryButton.value?.focus());
}

function cancelRetry() {
  confirmRetry.value = false;
  focusComposer();
}

async function changeFreshContext(action: "arm" | "cancel", clearDraft = false) {
  const current = view.value;
  if (!current || !props.live || props.readOnly || freshPending.value) return;
  const { agentId, sessionId, generation, freshIntentId } = current;
  if (action === "cancel" && !freshIntentId) return;
  const target = { agentId, sessionId, generation };
  const draft = props.draft;
  const text = draft.text;
  freshPending.value = true;
  freshFeedback.value = "";
  try {
    const receipt = await props.runtime.command({ op: "chat.fresh_context", args: action === "arm"
      ? { ...target, action } : { ...target, action, freshIntentId: freshIntentId! } });
    if (receipt.status === "applied") {
      if (clearDraft && draft.text === text && !draft.composing) {
        draft.text = "";
        if (draft.feedback !== "unconfirmed") {
          draft.feedback = undefined;
          draft.rejection = undefined;
          draft.rejectionDetail = undefined;
        }
      }
    } else if (receipt.code === "SESSION_BUSY") {
      freshFeedback.value = "Wait for the current reply to finish.";
    } else if (receipt.code === "STALE_FRESH_INTENT") {
      freshFeedback.value = "The fresh session selection changed.";
    } else {
      freshFeedback.value = "Could not update the fresh session. Try again.";
    }
  } catch {
    freshFeedback.value = "Could not confirm the change. Check the conversation and try again.";
  } finally {
    freshPending.value = false;
    await nextTick();
    focusComposer();
  }
}

function voiceKey(event: KeyboardEvent) {
  if (props.paneFocused === false || event.defaultPrevented || event.repeat || event.isComposing || !editor.value?.getClientRects().length) return;
  if (event.key === "Escape" && voice.active.value) {
    event.preventDefault();
    sendAfterDictation = false;
    voice.discard();
  } else if (event.key.toLowerCase() === "m" && event.ctrlKey && event.metaKey && !event.shiftKey && !event.altKey && canDictate.value) {
    event.preventDefault();
    focusComposer();
    void voice.activate();
  }
}

async function interrupt(force: boolean) {
  const current = view.value;
  const turnId = runningTurn.value;
  if (!props.live || interruptPending.value || !current || !turnId) return;
  sendAfterDictation = false;
  focusComposer();
  stoppedTurn = turnId;
  holdEnter();
  interruptPending.value = true;
  interruptFeedback.value = "";
  const pending = props.draft.awaiting;
  const prompt = viewMatchesTurn.value ? pendingChatPrompt(current) : undefined;
  if (pending && ((prompt && chatPromptCommandId(prompt.id) === pending.id) || current.freshIntentId)) pending.stopRequested = true;
  try {
    const { agentId, generation, sessionId } = current;
    const receipt = await props.runtime.command({
      op: "chat.interrupt", args: { agentId, generation, sessionId, turnId, force },
    });
    if (receipt.status === "rejected" && (props.rejectedView || receipt.code !== "NOT_FOUND")) {
      interruptFeedback.value = "Could not stop this reply.";
    } else if (receipt.status === "outcome_unknown") {
      interruptFeedback.value = "Stop could not be confirmed.";
    }
  } catch {
    interruptFeedback.value = "Stop could not be confirmed.";
  } finally {
    interruptPending.value = false;
  }
}

function suggest(text: string) {
  clearComposerNotices();
  props.draft.text = text;
  focusComposer();
}

function focusComposer() {
  if (props.paneFocused !== false) editor.value?.focus({ preventScroll: true });
}
function focusQuestion() {
  if (!questionDeck.value || voice.active.value) return false;
  questionDeck.value.focus();
  return true;
}
function idleRoomFocus() {
  const panel = conversation.value;
  if (!panel || props.paneFocused === false || props.draft.composing || trigger.value) return false;
  const { activeElement, body } = panel.ownerDocument;
  return activeElement === body || activeElement === panel || activeElement === props.roomHeading || activeElement === thread.value;
}
function focusApproval(requested = false) {
  if (!approvalCard.value) return false;
  if (voice.active.value) return false;
  const focusDenyAfterSend = pendingApproval.value?.request.defaultToNo && props.paneFocused !== false &&
    !props.draft.composing && !trigger.value && editor.value?.ownerDocument.activeElement === editor.value;
  if (!props.readOnly && (requested || idleRoomFocus() || focusDenyAfterSend)) approvalCard.value.focus();
  return !requested || approvalCard.value.containsFocus();
}
defineExpose({ focusComposer, focusQuestion, focusApproval, revealLaneReport, dictating: voice.active, trayTasks });

function clearComposerNotices() {
  commandRefusal.value = undefined;
  confirmRetry.value = false;
  freshFeedback.value = "";
  composerFeedback.value = "";
}

function rememberComposerEdit(before: string, edit: DraftEdit) {
  const change = { ...edit, draft: props.draft, before };
  composerEdit = change;
  // Native beforeinput and input can be separated by a microtask checkpoint.
  setTimeout(() => {
    if (composerEdit === change && !change.draft.composing) composerEdit = undefined;
  }, 0);
}

function takeComposerEdit(draft: Draft, before: string) {
  const change = composerEdit;
  composerEdit = undefined;
  if (change?.draft === draft && change.before === before) return change;
}

watch([() => props.draft, () => props.draft.text], ([draft, text], [previous, before]) => {
  if (draft !== previous) return;
  const edit = takeComposerEdit(draft, before);
  if (draft === voiceDraft && !replacingSpeech) spoken?.edit(before, text, edit);
  trackRestoredEdit(draft, before, text, edit);
}, { flush: "sync" });

function beforeTextareaInput(event: Event) {
  if (props.draft.composing) return;
  const input = event.currentTarget as HTMLTextAreaElement;
  rememberComposerEdit(input.value, {
    start: input.selectionStart, end: input.selectionEnd, inputType: (event as InputEvent).inputType,
  });
}

function textareaInput(event: Event) {
  clearComposerNotices();
  commands.fromTextarea(event);
}

function startComposition(event: CompositionEvent) {
  beforeTextareaInput(event);
  props.draft.composing = true;
}

function endComposition() {
  const draft = props.draft;
  const text = editor.value?.value;
  // Let v-model commit the composition before merging any text returned by a failed send.
  queueMicrotask(() => {
    finishComposition(draft, text, takeComposerEdit(draft, draft.text));
    const speech = afterComposition;
    afterComposition = undefined;
    speech?.();
    const current = editor.value;
    if (current) commands.inspectTextarea(current, true);
  });
}

function keydown(event: KeyboardEvent) {
  commands.keydown(event);
  if (event.defaultPrevented) return;
  const { key, shiftKey, altKey, isComposing, keyCode, repeat } = event;
  if (key !== "Enter" || shiftKey || altKey || isComposing || props.draft.composing || keyCode === 229) return;
  event.preventDefault();
  if (!repeat && !(trigger.value && matches.value.total)) enter();
}
const TERMINAL_COMMAND_GUIDANCE = "This command is available in the command-line app. Your draft was kept.";
const commandMenuLabel = computed(() => props.codex ? "Codex skills" : "Claude commands");
const commandRefusal = ref<{ text: string; treatment: NonNullable<ReturnType<typeof slashCommandTreatment>> }>();
const visibleRefusal = computed(() => commandRefusal.value?.text === props.draft.text ? commandRefusal.value : undefined);
const commandEnabled = computed(() => canCompose.value && !props.draft.composing && !voice.active.value);
const catalog = toRef(props, "commandCatalog");
const commands = useSlashCommands({
  draft: () => props.draft, catalog: () => props.commandCatalog, codex: () => !!props.codex, enabled: () => commandEnabled.value && !questionDeck.value?.containsFocus(),
  editor, request: () => props.runtime.requestChatCommands(),
  edited: clearComposerNotices,
});
const { trigger, active, matches, hint, listId } = commands;
watch(canRetry, (allowed) => { if (!allowed) confirmRetry.value = false; });
const quietCommandNotice = computed(() => {
  if (props.codex || catalog.value?.state !== "ready" || catalog.value.source === "live") return;
  const hasMessages = before.value || entries.value.some(({ role }) => role === "user" || role === "assistant");
  if (catalog.value.source === "saved") return "Commands from plugins and this project update when the chat next runs.";
  const commands = catalog.value.source === "user" ? "This project's own commands" : "Commands from plugins and this project";
  return `${commands} show after the ${hasMessages ? "next" : "first"} message.`;
});
const commandStatus = computed(() => {
  if (catalog.value?.restartRequired) return "Claude commands need a Lanehouse restart to load.";
  if (catalog.value?.state === "failed") return commandMenuLabel.value + " could not load.";
  if (!catalog.value || catalog.value.state === "loading") return "Loading " + commandMenuLabel.value + "…";
  if (!matches.value.total) return props.codex ? "No matching skills." : "No matching commands.";
  return matches.value.total + (matches.value.total === 1 ? " match" : " matches");
});
</script>

<template>
  <section ref="conversation" class="conversation" aria-label="Conversation" tabindex="-1">
    <h3 class="sr-only">Conversation</h3>
    <p v-if="rejectedView" class="conversation-banner conversation-error" role="alert">
      This chat cannot be shown right now. The agent may still be working. Other chats are unaffected.
    </p>
    <p v-if="rejectedView && (!view || view.state === 'loading') && (waitingApproval || waitingQuestion)"
      class="conversation-question question-notice" role="status">
      {{ waitingApproval ? 'An approval is waiting.' : 'A question is waiting.' }} You cannot answer it here right now.
    </p>
    <template v-if="!rejectedView || (view && view.state !== 'loading')">
    <div v-if="signedOut" class="conversation-banner sign-in-banner">
      <p role="status">
        {{ codex ? 'Codex is signed out or its login was refused.' : 'Claude Code is signed out.' }}
        <template v-if="signInTerminal?.open">
          Continue in the terminal. At a shell prompt, run <code>{{ codex ? 'codex login' : 'claude auth login' }}</code>.
        </template>
        <template v-else>
          Run <code>{{ codex ? 'codex login' : 'claude auth login' }}</code> in the shell.
        </template>
      </p>
      <button v-if="signInTerminal" class="solid" type="button" :disabled="signInTerminal.disabled" @click="emit('signIn')">Sign in</button>
    </div>
    <p v-if="view?.legacyTerminal === 'restored'" class="conversation-banner" role="status">
      This chat was in its terminal. It is back here, with everything that was said there.
    </p>
    <p v-if="view?.state === 'error'" class="conversation-banner conversation-error" role="alert">
      {{ view.message }}
    </p>
    <div class="conversation-thread" ref="thread" @scroll.passive="scroll" @scrollend="glideEnded"
      tabindex="0" :data-following="following ? '' : undefined" @wheel.passive="wheel">
      <div v-if="!view || view.state === 'loading'" class="conversation-empty" role="status">Loading conversation…</div>
      <div v-else-if="view.state === 'ready' && !shownRows.length && !view.truncated && !$slots.cards" class="conversation-empty" :class="{ 'lead-start': leads }">
        <template v-if="leads">
          <h3>This chat leads {{ leads }}</h3>
          <p>Write what you want to reach. The lead does the rest with you:</p>
          <ol>
            <li><b>It splits the work.</b> Each part gets its own agent, called a lane, usually in its own copy of the project.</li>
            <li><b>It answers the lanes.</b> Only what you must decide comes to you, with a suggestion.</li>
            <li><b>It checks the results</b> and tells you what is done.</li>
          </ol>
        </template>
        <template v-else-if="!waitsForLead">Write a message to start the conversation.</template>
      </div>
      <div v-if="gap || (view?.truncated && !before && !exhausted)" class="conversation-banner" role="status">
        Some conversation history is unavailable.
      </div>
      <button v-if="before" class="chats-ghost conversation-older" type="button"
        :disabled="!live || readOnly || loadingOlder" @click="loadOlder">
        {{ loadingOlder ? 'Loading older messages…' : 'Load older messages' }}
      </button>
      <!-- Lane rows show even before the lead's transcript has an entry. -->
      <ol v-if="shownRows.length || (!rejectedView && view?.retry)" class="conversation-messages" aria-label="Messages" @animationend="enterEnded" @animationcancel="enterEnded">
        <li v-for="row in shownRows" :key="rowKey(row)" class="conversation-entry" :class="{ 'chats-enter': freshId(row) }"
          :data-enter="freshId(row) ? enterKind(row) : undefined" :data-fresh-id="freshId(row)"
          :data-entry-id="row.kind === 'lane' ? undefined : row.id" :data-lane-row="row.kind === 'lane' ? row.lane.id.slice(0, 8) : undefined"
          :data-role="row.kind === 'entry' ? row.entry.report ? 'report' : row.entry.role : row.kind === 'lane' ? 'lane' : 'tool'">
          <template v-if="row.kind === 'lane'">
            <ConversationLane :title="row.lane.title" v-bind="startMark(row.lane)" :open="row.lane.state !== 'closed'"
              @open="emit('openLane', row.lane.sessionId)" />
          </template>
          <details v-else-if="row.kind === 'work'" class="conversation-work" :class="{ 'work-timed': workLabels.get(row.id)?.timed }"
            :open="workOpen(row.entries)">
            <summary class="work-summary" :aria-expanded="workOpen(row.entries)" @click.prevent="toggleWork(row.entries)">
              <component :is="workLabels.get(row.id)?.icon" v-if="workLabels.get(row.id)?.icon" :size="16" :stroke-width="1.75" aria-hidden="true" />
              <span>
                {{ workLabels.get(row.id)?.label }}<span v-if="workLabels.get(row.id)?.outcomes"> · {{ workLabels.get(row.id)?.outcomes }}</span>
              </span>
              <ChevronRight class="work-chevron" :size="14" :stroke-width="1.75" aria-hidden="true" />
            </summary>
            <div class="work-steps">
              <ToolRow v-for="entry in row.entries" :key="entry.id" :entry="entry" :time-label="timeLabel(entry.at)"
                v-bind="entry.id !== row.id && fresh.has(entry.id) ? { class: 'chats-enter', 'data-enter': 'fade', 'data-fresh-id': entry.id } : {}"
                :open="openTools.has(entry.id)" @toggle="toggleTool(entry.id)" @output="openStepOutput" />
            </div>
          </details>
          <template v-else>
            <div v-if="row.entry.role === 'session_boundary'" class="conversation-session-boundary" role="separator" aria-label="New session">
              {{ row.entry.text }}
            </div>
            <ToolRow v-else-if="row.entry.role === 'tool'" :entry="row.entry" :time-label="timeLabel(row.entry.at)"
              :open="openTools.has(row.entry.id)" @toggle="toggleTool(row.entry.id)"
              :subagent="!!row.entry.approval?.requestId && subagentApprovals.has(row.entry.approval.requestId)" @output="openStepOutput" />
            <ConversationLane v-else-if="row.entry.report" :title="reportLane(row.entry.report.lane)?.title ?? row.entry.report.title"
              :stage="row.entry.report.word" :line="row.entry.report.line" :open="(reportLane(row.entry.report.lane)?.state ?? 'closed') !== 'closed'"
              :detail="row.entry.report.question ? row.entry.text : undefined"
              report :reply-lane="replyLane(row.entry)" :runtime="runtime" :expanded="openReports.has(row.id)"
              @toggle="toggleReport(row.id, $event)"
              @open="emit('openLane', reportLane(row.entry.report!.lane)!.sessionId)" />
            <ChatCompactionLine v-else-if="row.entry.compaction" :entry="row.entry" />
            <button v-else-if="row.entry.helper" class="conversation-banner helper-result" type="button" title="Open helper details" :disabled="!live || readOnly"
              @click="showHelpers($event.currentTarget as HTMLElement, row.entry.id)"><span>{{ row.entry.text }}</span><ChevronRight :size="14" aria-hidden="true" /></button>
            <component v-else-if="row.entry.role !== 'notice'" :is="row.entry.role === 'user' ? UserMessage : AssistantMessage"
              :entry="row.entry" :time-label="timeLabel(row.entry.at)"
              v-bind="row.entry.role === 'assistant' ? { html: rendered.get(row.entry.id), copied: copied === row.entry.id } : {}"
              v-on="row.entry.role === 'assistant' ? { copy: () => copy(row.entry) } : {}">
              <button v-if="longReply(row.entry)" class="chats-ghost" type="button" :aria-expanded="replyOpen(row.entry.id)"
                @click="toggle(row.entry.id, $event.currentTarget as HTMLElement)">{{ replyOpen(row.entry.id) ? 'Show less' : 'Read full reply' }}</button>
            </component>
            <p v-else class="conversation-banner" role="status">{{ row.entry.text }}</p>
          </template>
        </li>
        <ChatRetryLine v-if="!rejectedView && view?.retry" :retry="view.retry" :codex="codex" :limit-reset-at="view.usageLimit?.resetsAtMs" />
      </ol>
      <!-- The lead room's Start a lane cards. -->
      <div v-if="$slots.cards" class="conversation-cards"><slot name="cards" /></div>
      <p v-if="leadHintNow && !(leads && !shownRows.length)" class="conversation-banner lead-hint" role="status">{{ leadHintNow }}</p>
      <p v-if="failedUnexplained && draft.feedback !== 'failed' && !(answerDelivery.turnId && answerFeedback === 'failed')"
        class="conversation-banner" data-turn="failed" role="status">
        <TriangleAlert :size="14" :stroke-width="1.75" aria-hidden="true" />
        The last reply could not finish.
      </p>
    </div>
    <StepOutputPanel v-if="stepOutput" :title="stepOutput.title" :read="readStepOutput" @close="closeStepOutput" />
    <div class="sr-only question-announcement" role="status" aria-live="polite">
      <span v-if="pendingQuestion" :key="pendingQuestion.key">{{ codex ? "Codex" : "Claude" }} asked a question.</span>
      <span v-else-if="replied" :key="replied.key">{{ replied.text }}</span>
    </div>
    <!-- Leave is instant: without a hook Vue keeps the old card for a frame, beside its replacement. -->
    <Transition name="chats-card" :css="cardMotion" @leave="(_: Element, done: () => void) => done()">
    <QuestionDeck v-if="pendingQuestion" :key="pendingQuestion.key" ref="questionDeck" class="conversation-question" :agent="codex ? 'Codex' : 'Claude'"
      :request="pendingQuestion.request" :disabled="!canCompose || interruptPending || !!questionSending || answeringRecoveredQuestion"
      :recovered="recoveredQuestion" :lead-pass="leadPasses?.find(({ requestId }) => requestId === pendingQuestion?.request.id)?.pass"
      :sending="questionSending === pendingQuestion.key" :error="questionError?.key === pendingQuestion.key ? questionError.message : undefined"
      @answer="answerQuestion" />
    <ApprovalCard v-else-if="pendingApproval" :key="pendingApproval.key" ref="approvalCard" class="conversation-question"
      :request="pendingApproval.request" :disabled="!canDecide" :sending="approvalSending" :file-text="approvalText" :app-server="codex"
      :file-complete="approvalComplete" :units-read="approvalUnits" :read-error="approvalReadError" :error="approvalError"
      @decide="decide" @retry="retryApprovalRead" />
    </Transition>
    <p v-if="approvalNotice || waitingApproval" class="conversation-question question-notice" role="status">
      {{ approvalNotice || approvalWaitingElsewhere }}
    </p>
    <p v-if="staleNotice" class="conversation-question question-notice" role="status">Already answered</p>
    <template v-if="!pendingQuestion && !pendingApproval">
      <p v-for="{ requestId, pass } in leadPasses" :key="requestId" class="conversation-question question-notice">
        Passed by the lead. {{ pass?.reason }} Suggested answer: {{ pass?.suggestion }}
      </p>
    </template>
    <RestartNotice v-if="view?.restart" class="conversation-question" :cut="!!view.restart.cut" :reports="view.restart.reports ? view.restart.reportLanes ?? [] : undefined" :lanes="projectLanes"
      :question="!!pendingQuestion" :fresh="!!view.freshIntentId" :disabled="!live || readOnly || view.state === 'loading' || running"
      :dismiss-disabled="!live || readOnly" :pending="restartPending" :error="restartError?.id === restartId ? restartError?.text ?? '' : ''" @action="restartChat" />
    <QueueStrip v-if="view?.queue" :queue="view.queue" :disabled="!live || readOnly" :resuming="queueResuming"
      :removing="queueRemoving" :error="queueError || undefined" :editable="(id: string) => !!draft.queued?.has(id)" :edit-wait="editWait(draft)" :moving="cardMotion"
      @remove="(id: string) => takeQueued(id)" @edit="editQueued" @resume="resumeQueue" />
    <div class="conversation-activity-row">
      <ChatTurnActivity :phase="activityPhase" :started-at="turnStart?.startedAt" :tool="turnActivity?.tool"
        :local-sending="activityShowsAnswerSend || (activityPhase === 'sending' && draft.feedback === 'sending')">
        <!-- While text waits in the box the round button queues it, so Stop stays here. -->
        <button v-if="composerMode === 'queue' && running && turnInterrupt !== 'stopping' && !interruptPending" class="chats-ghost turn-stop" type="button" :disabled="!canStop"
          :aria-disabled="stopHeld || undefined" @click="stopHeld || interrupt(turnInterrupt === 'unconfirmed')">{{ turnInterrupt === 'unconfirmed' ? 'Stop chat' : 'Stop' }}</button>
      </ChatTurnActivity>
      <Transition name="chats-jump">
        <button v-if="!following" class="chats-ghost conversation-jump" type="button" @click="jump(true)">
          {{ newReplies ? `Jump to latest · ${newReplies} new` : 'Jump to latest' }}
        </button>
      </Transition>
    </div>
    <ChatUsageLimit v-if="!rejectedView" :limit="view?.usageLimit" :codex="codex" />
    <ChatHelperTray v-if="tray && trayTasks && (trayTasks.helpers || trayTasks.commands)" v-bind="tray" :tasks="trayTasks" :enabled="tasksLive && !readOnly"
      @details="showHelpers" @focus-composer="focusComposer" />
    <form class="conversation-composer" @submit.prevent="enter()" @focusout="commands.focusout">
      <div v-if="view?.freshIntentId" class="composer-fresh-context">
        <span role="status">Your next message starts a fresh session</span>
        <button class="chats-ghost" type="button" :disabled="!live || readOnly || freshPending || running"
          @click="changeFreshContext('cancel')">Cancel</button>
      </div>
      <button v-else-if="view?.canRecoverFresh" class="chats-ghost composer-recovery-action" type="button"
        :disabled="!live || readOnly || freshPending" @click="changeFreshContext('arm')">Start a fresh session</button>
      <p v-if="freshFeedback" class="composer-refusal" role="status">{{ freshFeedback }}</p>
      <div v-if="trigger" class="command-menu">
        <div class="command-menu-heading">
          <strong>{{ commandMenuLabel }}</strong>
          <button v-if="catalog?.source !== 'live' && !catalog?.restartRequired" class="chats-ghost" type="button"
            @click="runtime.requestChatCommands(true)">{{ catalog?.state === "failed" ? "Retry" : codex ? "Refresh skills" : "Refresh commands" }}</button>
        </div>
        <p role="status" class="command-status" :class="{ 'sr-only': quietCommandNotice && matches.total }">{{ commandStatus }}</p>
        <p v-if="catalog?.source === 'live'" class="command-status">Claude updates this list when it loads command changes.</p>
        <p v-else-if="quietCommandNotice" class="command-status">{{ quietCommandNotice }}</p>
        <ul :id="listId" role="listbox" :aria-label="commandMenuLabel">
          <li v-for="(row, index) in matches.rows" :id="commands.optionId(row.name)" :key="row.name"
            role="option" :aria-selected="index === active" @pointermove="active = index"
            @mousedown.prevent @click="commands.choose(row)">
            <span class="command-name">/{{ row.name }}</span>
            <span v-if="row.description" class="command-description">{{ row.description }}</span>
          </li>
        </ul>
        <p v-if="catalog?.overflow || matches.total > matches.rows.length" class="command-status" role="status">
          {{ catalog?.overflow ? 'The provider catalog was limited. ' : '' }}
          {{ matches.total > matches.rows.length ? 'Showing the first 50 matches. Type more to narrow the list.' : '' }}
        </p>
      </div>
      <p v-if="view?.auth?.hint && !signedOut" class="composer-message" role="status">{{ view.auth.hint }}</p>
      <div v-if="leadLine" class="lead-state">
        <span role="status">{{ leadLine }}</span>
        <button v-if="leadStart === 'failed'" class="solid" type="button" @click="focusComposer(); emit('retryLead')">Try again</button>
        <button v-if="waitsForLead" class="chats-ghost" type="button" @click="focusComposer(); emit('singleChat')">Continue as a single chat</button>
      </div>
      <div v-if="canWrite && !waitsForLead && !entries.length && !draft.text" class="composer-suggestions">
        <button v-for="suggestion in suggestions" :key="suggestion" class="chats-ghost" type="button"
          @click="suggest(suggestion)">{{ suggestion }}</button>
      </div>
      <label class="sr-only" :for="'conversation-message' + (idSuffix ?? '')">Message</label>
      <textarea :id="'conversation-message' + (idSuffix ?? '')" ref="editor" v-model="draft.text" :maxlength="MAX_DRAFT" rows="2" :disabled="readOnly || stopped"
        :aria-haspopup="commandEnabled ? 'listbox' : undefined"
        :aria-controls="trigger ? listId : undefined" :aria-autocomplete="trigger ? 'list' : undefined"
        :aria-activedescendant="trigger && matches.rows[active] ? commands.optionId(matches.rows[active]!.name) : undefined"
        placeholder="Ask anything. / for commands" @beforeinput="beforeTextareaInput" @input="textareaInput" @click="commands.fromTextarea"
        @focus="focusTextarea" @keyup="commands.fromTextarea" @select="commands.fromTextarea" @keydown="keydown" @compositionstart="startComposition"
        @compositionend="endComposition"></textarea>
      <p v-if="hint && !trigger" class="composer-message">{{ hint }}</p>
      <p v-if="visibleRefusal" class="composer-refusal" role="status">
        {{ !codex && visibleRefusal.treatment === 'help' ? 'Type / to see available chat commands.' : TERMINAL_COMMAND_GUIDANCE }}
      </p>
      <p v-if="voiceMessage" class="composer-message" :role="voice.active.value ? undefined : 'status'">{{ voiceMessage }}</p>
      <div v-if="canRetry && confirmRetry" class="composer-refusal" @keydown.esc.stop.prevent="cancelRetry">
        <span role="status">Resending may deliver this message twice.</span>
        <button ref="cancelRetryButton" class="chats-ghost" type="button" @click="cancelRetry">Cancel retry</button>
        <button class="chats-ghost" type="button" @click="submit(true)">Send again</button>
      </div>
      <div class="composer-actions">
        <span v-if="answerFeedback && !activityShowsAnswerSend" class="composer-message" role="status" :data-feedback="answerFeedback">
          {{ answerDelivery.rejectionDetail || (answerDelivery.rejection ? rejectedSend[answerDelivery.rejection] : feedback[answerFeedback]) }}
        </span>
        <span v-if="(interruptPending || turnInterrupt === 'stopping') && composerFeedback !== HELD_ENTER_MESSAGE" class="composer-message" role="status">Stopping…</span>
        <span v-else-if="settingsError" class="composer-message" role="status" data-feedback="failed">{{ settingsError }}</span>
        <span v-else-if="interruptFeedback" class="composer-message" role="status">{{ interruptFeedback }}</span>
        <span v-else-if="settingsPending && draft.text" class="composer-message" role="status">Applying chat settings. Your draft is ready to send afterward.</span>
        <span v-else-if="composerFeedback" class="composer-message" role="status" data-feedback="failed">{{ composerFeedback }}</span>
        <span v-else-if="earlyEnter && live" class="composer-message" role="status">{{ leadStart === 'failed' ? 'Your draft was kept. First choose one of the two buttons above.' : 'This chat is still starting. Your draft was kept.' }}</span>
        <!-- With no queue yet there is no strip to carry the queue error. -->
        <span v-else-if="queueError && !view?.queue" class="composer-message queue-feedback" role="status">{{ queueError }}</span>
        <span v-else-if="draft.feedback && draft.feedback !== 'sending' && (draft.feedback !== 'sent' || (!readOnly && !workingWithDraft))"
          class="composer-message" role="status" :data-feedback="draft.feedback">
          {{ draft.rejectionDetail || (draft.rejection ? rejectedSend[draft.rejection] : feedback[draft.feedback]) }}
        </span>
        <span v-else-if="!live" class="composer-message" role="status">Waiting for the server…</span>
        <span v-else-if="!answerFeedback && !activityPhase && !stopped" class="composer-message composer-hint">Shift+Enter for a new line</span>
        <button v-if="canRetry && !confirmRetry" class="chats-ghost" type="button" @click="offerRetry">Retry send</button>
        <span v-if="draft.text" class="composer-count">{{ draft.text.length.toLocaleString() }} / {{ MAX_DRAFT.toLocaleString() }}</span>
        <span v-if="modelWaits" class="composer-message context-note">New model applies from your next message</span>
        <div class="composer-controls">
          <ContextRing v-if="view?.context || details.length" :context="view?.context" :details="details" />
          <ChatModelModeMenu v-if="!readOnly" :codex="codex" :profile="profile" :settings="view?.settings" :models="view?.availableModels" :selected-model="view?.selectedModel" :still-runs="view?.stillRuns" :access-review="view?.accessReview"
            :disabled="!live || view?.state !== 'ready'" :pending="settingsPending"
            :ultracode-available="view?.ultracodeAvailable" :ultracode-refused="view?.ultracodeRefused"
            @model="configureChat({ model: $event })" @mode="configureChat({ mode: $event })"
            @effort="configureChat({ effort: $event })" @ultracode="configureChat({ ultracode: $event })" />
          <button class="chats-ghost" type="button" aria-keyshortcuts="Control+Meta+M" :aria-label="voiceLabel" :title="voiceLabel"
            @pointerenter="prepareDictation(runtime)" @focus="prepareDictation(runtime)"
            :disabled="!canDictate || ['unsupported', 'checking', 'installing', 'stopping'].includes(voice.status.value)" @click="focusComposer(); voice.activate(voice.status.value === 'pack')">
            <component :is="voice.active.value ? MicOff : Mic" :size="16" :stroke-width="1.75" aria-hidden="true" />
          </button>
          <ComposerButton :mode="composerMode" :dictating="voice.active.value" :turn="voice.active.value ? 'dictation' : runningTurn" :disabled="!canPress" @press="voice.active.value ? enter() : pressComposer()"
            @held-send="composerFeedback = 'The reply just ended. Your draft was kept. Press Send again.'" />
        </div>
      </div>
    </form>
    </template>
  </section>
</template>

<style scoped>
.conversation {
  display: flex;
  flex-direction: column;
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  background: var(--bg);
}
.conversation-composer, .conversation-question, .conversation-activity-row {
  width: min(calc(100% - 2 * var(--thread-gutter)), var(--chat-column));
  margin-inline: auto;
}
.conversation-thread {
  /* Holds the rows' hidden texts, which are positioned. Without it they make the pane around the chat scroll. */
  position: relative;
  display: flex;
  flex: 1 1 0;
  min-height: 0;
  flex-direction: column;
  overflow: auto;
  overscroll-behavior: contain;
  padding: var(--chats-space-12) var(--thread-gutter) var(--chats-space-24);
  mask-image: linear-gradient(to bottom, transparent, var(--text) var(--chats-space-12));
}
.conversation:has(> .helper-tray):not(:has(> :is(.question-deck, .approval-card))) > .conversation-thread { min-height: 64px; }
@media (max-height: 520px) {
  .conversation:has(> .helper-tray):has(> :is(.question-deck, .approval-card)) > .conversation-thread { padding-block: 0; }
  .conversation:has(> .helper-tray):has(> :is(.question-deck, .approval-card)) > .conversation-composer { margin-block-end: var(--chats-space-8); }
}
.conversation-thread[data-following] { overflow-anchor: none; }
.conversation-messages {
  display: flex;
  flex-direction: column;
  gap: var(--chats-space-12);
  width: min(100%, var(--chat-column));
  margin-inline: auto;
  list-style: none;
}
/* Down to the thread's end, so a sent message on its way up is not cut in a short chat. */
.conversation-messages:last-child { flex: 1 0 auto; }
.conversation-messages[data-moving] { overflow-y: clip; }
.conversation-cards {
  display: flex; flex-direction: column; gap: var(--chats-space-12); width: min(100%, var(--chat-column)); margin-inline: auto;
}
.conversation-messages + .conversation-cards { margin-block-start: var(--chats-space-12); }
.conversation-entry { min-width: 0; }
.conversation-entry[data-role="user"] { align-self: flex-end; max-width: 80%; }
.conversation-entry:is([data-role="user"]:not(:first-child), [data-role="tool"]) { margin-block-start: var(--chats-space-12); }
.conversation-work { min-width: 0; color: var(--muted); font-size: var(--chats-text-base); }
.work-timed { padding-block-end: 6px; border-block-end: 1px solid var(--line); }
.work-summary {
  display: flex;
  align-items: center;
  gap: var(--chats-space-8);
  min-height: 24px;
  cursor: pointer;
}
.work-summary::-webkit-details-marker { display: none; }
.work-summary > svg { flex: none; }
.work-summary > span { min-width: 0; overflow-wrap: anywhere; }
.work-summary:is(:hover, :focus-visible) { color: var(--text); }
.work-chevron { transition: transform var(--d-s) var(--ease); }
.conversation-work[open] > .work-summary .work-chevron { transform: rotate(90deg); }
.work-steps { display: grid; gap: 2px; padding-block-start: 4px; }
@media (min-width: 701px) { .conversation:has(> .step-output-panel[open]) { margin-inline-end: min(410px, 38vw); } }
@media (max-width: 700px) { .work-summary { min-height: 40px; } }
.conversation-empty { margin: auto; color: var(--muted); text-align: center; }
.lead-start { max-width: 460px; text-align: start; line-height: 1.55; }
.lead-start h3 { margin: 0 0 4px; color: var(--text); font-size: 18px; font-weight: 600; }
.lead-start p { margin: 0; }
.lead-start ol { display: grid; gap: 8px; margin: 12px 0 0; padding-inline-start: 20px; }
.lead-start b { color: var(--text); font-weight: 600; }
.conversation-banner {
  display: flex;
  align-items: center;
  gap: var(--chats-space-8);
  width: min(100%, var(--chat-column));
  margin: var(--chats-space-8) auto;
  padding: var(--chats-space-8) var(--chats-space-12);
  border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  color: var(--muted);
}
.conversation-banner[data-turn="failed"], .conversation-error { color: var(--red); }
.helper-result { text-align: start; cursor: pointer; justify-content: space-between; }
.helper-result:is(:hover, :focus-visible) { background: var(--hover); color: var(--text); }
.conversation-banner svg { flex: none; }
.sign-in-banner, .conversation-error { width: min(calc(100% - 32px), var(--chat-column)); font-size: var(--chats-text-small); }
.sign-in-banner { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.sign-in-banner p { flex: 1 1 12rem; margin: 0; }
.sign-in-banner button { flex: none; }
@media (max-width: 640px) { .sign-in-banner button { min-height: 44px; } }
.conversation-session-boundary {
  display: flex;
  align-items: center;
  gap: var(--chats-space-12);
  margin-block: var(--chats-space-8);
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.conversation-session-boundary::before, .conversation-session-boundary::after {
  content: "";
  flex: 1;
  border-top: 1px solid var(--line);
}
.composer-fresh-context {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--chats-space-8);
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.composer-recovery-action { justify-self: start; }
.conversation-older { align-self: center; margin-block-end: var(--chats-space-12); }
.conversation-composer {
  position: relative;
  container-type: inline-size;
  display: grid;
  flex: none;
  gap: var(--chats-space-8);
  margin-block-end: var(--chats-space-24);
  padding: var(--chats-space-12);
  border: 1px solid var(--field);
  border-radius: var(--chats-radius-bubble);
  background: var(--glass);
  box-shadow: 0 1px 2px var(--shadow);
  backdrop-filter: blur(var(--chats-composer-blur));
}
.conversation-composer:focus-within { border-color: var(--compose-focus); box-shadow: 0 0 0 1px var(--compose-focus), 0 1px 2px var(--shadow); }
.conversation-question { margin-block: 0 var(--chats-space-4); }
.conversation-question.restart-notice { margin-block-end: var(--chats-space-8); }
.conversation-question:is(.question-deck, .approval-card) {
  flex: 0 1 auto;
  min-height: 120px;
  overflow-y: auto;
}
.conversation > .queue-strip {
  /* Keep the card readable as the composer grows. The queue gives up space first. */
  flex-shrink: 100;
  min-height: 60px;
  overflow-y: auto;
}
.conversation-activity-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--chats-space-8);
  flex: 0 0 32px;
  min-height: 0;
  margin-block-end: var(--chats-space-4);
}
@media (max-height: 520px) {
  .conversation:has(> .restart-notice + .queue-strip) > .conversation-thread { padding-block: 0; }
  .conversation > .restart-notice + .queue-strip[data-paused] { min-height: 84px; }
  .restart-notice + .queue-strip[data-paused] :deep(.queue-head > span) { order: 1; flex-basis: 100%; }
  .restart-notice ~ .conversation-activity-row:not(:has([data-turn-activity], button)) { display: none; }
}
.question-notice { color: var(--muted); font-size: var(--chats-text-small); }
.conversation-composer textarea {
  min-width: 0;
  border: 0;
  display: block;
  width: 100%;
  field-sizing: content;
  min-height: 3.1em;
  max-height: min(13lh, 35dvh);
  padding-inline: 2px;
  resize: none;
  outline: none;
  background: transparent;
  color: var(--text);
  font: var(--chats-text-base)/1.55 var(--sans);
}
@media (max-width: 900px) {
  .conversation:has(> :is(.question-deck, .approval-card)) { container-type: size; }
  .conversation:has(> :is(.question-deck, .approval-card)) .conversation-composer textarea {
    /* A long draft scrolls inside the editor when a waiting card shares the stacked pane. */
    max-height: max(3.1em, var(--waiting-draft-height, 18cqh));
  }
}
.conversation .conversation-composer .command-menu ~ textarea { max-height: 3.1em; }
@media (max-width: 700px) {
  .conversation-activity-row:has(.turn-stop) { flex-basis: 40px; }
  .conversation-activity-row .turn-stop { min-width: 40px; min-height: 40px; }
}
@media (max-width: 700px) and (min-height: 700px) {
  .conversation:has(> .approval-card[data-plan]) { --waiting-draft-height: 10cqh; }
  .conversation > .approval-card[data-plan] { min-height: 218px; }
  .conversation:has(> .approval-card[data-plan]) > .conversation-thread { padding-block: 0; }
  .conversation:has(> .approval-card[data-plan]) > .queue-strip { min-height: 24px; }
  .conversation:has(> .approval-card[data-plan]) > .queue-strip :deep(.queue-list) { min-height: 40px; }
}
.command-menu {
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--chats-radius-surface);
  background: var(--panel);
  padding: var(--chats-space-8);
}
.command-menu-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; }
.command-menu-heading strong { font-size: var(--chats-text-meta); }
.command-status, .command-description { color: var(--muted); font-size: var(--chats-text-small); }
.command-status { margin: var(--chats-space-4) 0; }
.command-menu ul {
  display: grid;
  gap: 2px;
  max-height: min(15rem, 27dvh);
  overflow: auto;
  overscroll-behavior: contain;
  list-style: none;
  margin: 0;
  padding: 0;
}
.command-menu li {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 3fr);
  align-items: baseline;
  gap: 2px 10px;
  padding: 6px 8px;
  border-radius: var(--chats-radius-surface);
  cursor: pointer;
}
.command-menu li[aria-selected="true"] { background: var(--selected); outline: 1px solid var(--selected-line); outline-offset: -1px; }
.command-name, .command-description, .composer-refusal { overflow-wrap: anywhere; }
.command-name { font-size: var(--chats-text-meta); }
.composer-refusal { font-size: var(--chats-text-small); margin: 0; }
.lead-state { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--text-soft); font-size: var(--chats-text-label); }
.lead-state span { overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .command-menu li { grid-template-columns: minmax(0, 1fr); min-height: 44px; }
}
.conversation-composer textarea:focus-visible { outline: none; }
.conversation-composer textarea::placeholder { color: var(--muted); }
.conversation-activity-row .conversation-jump {
  border-color: var(--line);
  border-radius: var(--chats-radius-pill);
  background: var(--panel);
}
.composer-actions, .composer-controls, .composer-suggestions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--chats-space-8);
}
.composer-controls { flex: 0 1 auto; flex-wrap: nowrap; min-width: 0; max-width: 100%; margin-inline-start: auto; }
.composer-controls > :deep(:not(.model-mode-trigger)) { flex: none; }
.composer-actions .composer-message { flex: 1 1 90px; }
.composer-message, .composer-count { color: var(--muted); font-size: var(--chats-text-small); }
.composer-count { font-variant-numeric: tabular-nums; }
.composer-hint { opacity: 0; white-space: nowrap; transition: opacity var(--d-s) var(--ease); }
.conversation-composer:is(:focus-within, :hover) .composer-hint { opacity: 1; }
@container (max-width: 540px) { .composer-hint { display: none; } }
.composer-message[data-feedback="failed"] { color: var(--red); }
.composer-message[data-feedback="unconfirmed"] { color: var(--amber); }
.composer-suggestions .chats-ghost { border-color: var(--line); }
/* The chips sit in the empty thread just above the composer, so hiding them never changes its height. */
.composer-suggestions {
  position: absolute;
  inset-inline: 0;
  bottom: calc(100% + var(--chats-space-8));
}
.conversation-voice-preview { white-space: pre-wrap; overflow-wrap: anywhere; }
@media (max-width: 700px) {
  .conversation-entry[data-role="user"] { max-width: 88%; }
}
@media (hover: none) { .composer-hint { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .composer-hint, .work-chevron { transition: none; }
}
</style>
