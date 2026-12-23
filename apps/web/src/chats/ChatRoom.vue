<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { ChevronLeft, FileDiff, GitBranch, Maximize, MessageSquare, Minimize, PanelRight, Plus, Slash, Square, Terminal as TerminalIcon, X } from "lucide-vue-next";
import type { Agent, ChatActivity, ChatProfile, ChatView, Terminal } from "@lanehouse/contracts";
import TerminalView, { shellStartFailureMessage } from "../TerminalView.vue";
import type { TerminalFeed } from "../terminal-feed.ts";
import type { ClientRuntime, CommandCatalogState } from "../runtime.ts";
import ConversationPanel from "./ConversationPanel.vue";
import ReviewView from "./ReviewView.vue";
import LanesView from "./LanesView.vue";
import ProjectView from "./ProjectView.vue";
import LaneStartCard from "./LaneStartCard.vue";
import { draftCard } from "./lane-cards.ts";
import { lanesStartedBy } from "./lane-rows.ts";
import ChatActionMenu from "./ChatActionMenu.vue";
import { FRESH_TERMINAL_REASON, type ChatActionId, type ChatActionMenu as ActionsForChat } from "./chat-actions.ts";
import { hasChanges, useChangesOf, type Changes } from "./use-changes.ts";
import { activeChatRequest } from "./approvals.ts";
import { readReviewDraft, reviewDraftKey } from "./diff.ts";
import { observeDraft, type Draft } from "./conversation.ts";
import { codexAsks, laneKind, statusLabels, stoppedConversation, terminalStatus, worktreeWord, type Chat, type ChatProject } from "./model.ts";
import { chatRoute, listRoute, projectRoute, routeHref } from "../routes.ts";

const props = defineProps<{
  project: ChatProject; chat?: Chat; agent?: Agent; terminal?: Terminal; feed: TerminalFeed;
  live: boolean; busy: boolean; hue?: number; tower: boolean; expanded: boolean; phoneTower: boolean; visible: boolean;
  runtime: ClientRuntime; draft?: Draft; terminalRequest?: string; activity?: ChatActivity;
  viewing?: boolean; visit?: number; split?: boolean; paneFocused?: boolean; idSuffix?: string; paneIndex?: number;
  phoneBackChat?: Chat; splitBack?: string; splitExpand?: "expand" | "restore";
  questionTarget?: { sessionId: string; agentId: string; kind: "question" | "approval" };
  // The chat you just made: its message box takes the cursor.
  writeTo?: string;
  // `panel` is true while the work panel shows this chat's changes.
  changes?: Changes; panel?: boolean; phone?: boolean;
  actions: ActionsForChat;
  profiles?: readonly ChatProfile[];
  // Every chat's running turn, for the Lanes view.
  activities?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
  pushLabel?: (chat: Chat) => string | undefined;
}>();
const emit = defineEmits<{
  navigate: [hash: string]; openChat: [id: string]; answer: [chat: Chat]; newLane: [origin: HTMLElement]; openTerminal: []; stopTerminal: [terminal: Terminal];
  openAgent: [agent: Agent]; peek: [id: string, origin: HTMLElement]; selectTerminal: [id: string]; toggleTower: []; togglePanel: [pressed: boolean]; toggleExpand: [];
  handledTerminalRequest: []; handledQuestionTarget: []; handledWriteTo: []; closePane: []; focusOther: []; toggleSplitExpand: [];
  action: [id: string, action: ChatActionId]; removeLaneWorktree: [laneId: string];
  reviewBack: [path?: string, index?: number];
  push: [chat: Chat, origin: HTMLElement];
}>();
const header = ref<HTMLElement>();
const heading = ref<HTMLHeadingElement>();
const changesButton = ref<HTMLButtonElement>();
const changesLabel = computed(() => {
  const chat = props.chat;
  const kept = chat ? readReviewDraft(reviewDraftKey(chat.id, chat.worktreeId)).comments.length : 0;
  return kept ? "Changes, " + kept + (kept === 1 ? " review comment" : " review comments") : "Changes";
});
const paneAttrs = computed(() => props.split ? { "data-chat-pane": props.paneIndex } : {});
const terminalView = ref<InstanceType<typeof TerminalView>>();
const conversationPanel = ref<InstanceType<typeof ConversationPanel>>();
const focusAfterReturn = ref(false);
const terminalMode = ref(false);
const leadPanel = ref<"conversation" | "lanes">("conversation");
const leadRoom = computed(() => !!props.chat && props.chat.id === props.project.leadChat?.id);
// The lanes this lead's agent started, as rows in its thread.
const leadLanes = computed(() => lanesStartedBy(props.project, props.chat?.id, props.agent?.id));
const projectLanes = computed(() => [...props.project?.lanes.map(({ lane }) => lane!) ?? [], ...props.project?.closedLanes.map(({ lane }) => lane) ?? []]);
// The lead's drafts, as Start a lane cards at the end of its thread.
const laneCards = computed(() => {
  const lead = leadRoom.value ? props.chat?.id : undefined;
  return lead ? (chatView.value?.laneDrafts ?? []).map((draft) => draftCard(lead, draft)) : [];
});
const leadRoot = computed(() => props.project.worktrees.find(({ id }) => id === props.agent?.worktreeId)?.root);
const readingConversation = ref(false);
const handoffLabel = computed(() => readingConversation.value ? "Show Terminal" : "Read Conversation");
const expandLabel = computed(() => props.expanded ? "Restore layout" : "Expand terminal");
const backRoute = computed(() => props.phoneBackChat ? chatRoute(props.phoneBackChat.id) : listRoute);
const backLabel = computed(() => props.phoneBackChat ? `Back to ${props.phoneBackChat.title}` : "Projects");
const splitExpandLabel = computed(() => props.splitExpand === "restore" ? "Restore split" : `Expand ${props.chat?.title}`);
const chatView = shallowRef<ChatView>();
// A card that leaves takes the focus with it; the keyboard goes on from the room's title.
watch(() => laneCards.value.length, (count, before) => {
  if (count < before && (!props.split || props.paneFocused) && document.activeElement === document.body) {
    heading.value?.focus({ preventScroll: true });
  }
}, { flush: "post" });
const chatWatchId = ref<string>();
const commandCatalog = shallowRef<CommandCatalogState>();
const confirmHandoff = ref<string>();
const noConversation = "There is no conversation to resume in Terminal yet.";
const terminalProblem = ref("");
const pendingAction = ref(false);
const waitingForResume = ref(false);
const owner = computed(() => chatView.value?.owner);
const stopped = computed(() => {
  const view = chatView.value;
  return view?.state === "error" && view.status.value === "unknown" && view.status.reason === "failed";
});
const checkingResume = computed(() => stopped.value && owner.value?.state === "conversation" && owner.value.canResume === undefined);
const canRequestHandoff = computed(() => owner.value?.state === "conversation" && (owner.value.canResume ||
  (stopped.value && owner.value.canResume === false && !chatView.value?.canRecoverFresh)));
const handedOff = computed(() => owner.value?.state === "terminal" || owner.value?.state === "returning");
const handoffTarget = computed(() => props.chat?.terminals.find(({ id, holderEpoch }) =>
  id === owner.value?.terminalId && holderEpoch === owner.value?.holderEpoch));
const shell = computed(() => handedOff.value ? handoffTarget.value : props.terminal);
const review = ref<{ path?: string; index?: number; pathKey?: string }>();
const reviewView = ref<InstanceType<typeof ReviewView>>();
const checkReview = useChangesOf(() => props.changes, () => review.value && props.visible && props.chat ? [props.chat] : [],
  () => props.live, true);
const reviewPrompt = computed(() => activeChatRequest(chatView.value)?.kind ??
  (props.agent?.status.value === "waiting_approval" ? "approval" : props.agent?.status.value === "waiting_question" ? "question" : undefined));
const showBody = computed(() => props.visible && !props.phoneTower && !review.value);
const showChatBody = computed(() => showBody.value && (!leadRoom.value || leadPanel.value === "conversation"));
const protocol = computed(() => props.agent?.mode === "protocol" && !props.chat?.closedAt);
const showConversation = computed(() => protocol.value && !terminalMode.value &&
  (!handedOff.value || readingConversation.value));
const signedOutChat = computed(() => (props.split || showBody.value) && showConversation.value && chatView.value?.auth?.state === "signed_out"
  ? chatView.value.sessionId : undefined);
const readOnly = computed(() => pendingAction.value || (!!owner.value && owner.value.state !== "conversation"));
const showTerminal = computed(() => !showConversation.value && !props.chat?.closedAt && !!shell.value &&
  shell.value.lifecycle !== "exited" && shell.value.lifecycle !== "unknown");
const canReturn = computed(() => protocol.value && owner.value?.terminalId && owner.value.state !== "opening" && !props.phoneTower);
const returnDisabled = computed(() => !props.live || pendingAction.value || owner.value?.state === "returning");
const canStopTerminal = computed(() => showTerminal.value && !handedOff.value &&
  (shell.value?.lifecycle === "running" || shell.value?.lifecycle === "starting"));
const canOpenShell = computed(() => props.chat && !props.chat.closedAt && (!props.agent || terminalMode.value) &&
  (!shell.value || shell.value.lifecycle === "exited"));
watch(() => focusAfterReturn.value && showChatBody.value && showConversation.value && !readOnly.value, (ready) => {
  if (!ready) return;
  focusAfterReturn.value = false;
  const room = header.value?.parentElement;
  if (!room) return;
  const { activeElement, body } = room.ownerDocument;
  if ((!props.split || props.paneFocused) && (!activeElement || activeElement === body || room.contains(activeElement))) {
    conversationPanel.value?.focusComposer();
  }
}, { flush: "post" });
watch(() => props.writeTo !== undefined && props.writeTo === props.chat?.id && showChatBody.value && showConversation.value && !readOnly.value, async (ready) => {
  if (!ready) return;
  emit("handledWriteTo");
  // A split focuses the room's title first.
  await nextTick();
  const active = document.activeElement;
  if (!active?.matches("input, textarea, select")) conversationPanel.value?.focusComposer();
}, { flush: "post", immediate: true });
watch([() => props.agent?.id, () => props.runtime], ([id, runtime], previous, cleanup) => {
  const changedAgent = id !== previous?.[0];
  if (changedAgent) {
    terminalMode.value = false;
    readingConversation.value = false;
    confirmHandoff.value = undefined;
    terminalProblem.value = "";
    pendingAction.value = false;
    waitingForResume.value = false;
    focusAfterReturn.value = false;
    chatView.value = undefined;
  }
  chatWatchId.value = undefined;
  commandCatalog.value = undefined;
  const agent = props.agent;
  if (agent?.mode !== "protocol") return;
  cleanup(runtime.watchChat({ agentId: agent.id, sessionId: agent.sessionId }, (view) => {
    if (!changedAgent && view.state === "loading" && chatView.value?.state === "ready") return;
    chatView.value = view;
    if (props.draft) observeDraft(runtime, props.draft, view);
  }, (watchId) => { chatWatchId.value = watchId; }, (catalog) => { commandCatalog.value = catalog; }));
}, { immediate: true });
watch(() => props.draft?.awaiting?.turnId, () => {
  // The receipt may identify a fresh reservation after its first view arrived without a prompt row.
  if (props.draft && chatView.value) observeDraft(props.runtime, props.draft, chatView.value);
});
watch(() => props.chat?.id, () => {
  review.value = undefined;
  terminalMode.value = false;
  leadPanel.value = "conversation";
});
watch(leadRoom, () => { leadPanel.value = "conversation"; });
watch([() => props.terminalRequest, () => chatView.value?.state, owner], ([requested, state]) => {
  if (requested && requested === props.chat?.id && owner.value && state !== "loading") {
    emit("handledTerminalRequest");
    requestTerminal();
  }
});
watch([owner, () => props.live], ([current, live]) => {
  if (current?.canResume && terminalProblem.value === noConversation) terminalProblem.value = "";
  if (waitingForResume.value && live && current && !checkingResume.value) {
    waitingForResume.value = false;
    requestTerminal();
  }
});
watch(() => chatView.value?.freshIntentId, (intent) => {
  if (!intent && terminalProblem.value === FRESH_TERMINAL_REASON) terminalProblem.value = "";
});
watch([() => props.questionTarget, chatView, showBody, terminalMode, leadPanel], ([target, view, visible, plainShell, panel]) => {
  if (!target || view?.sessionId !== target.sessionId || view.agentId !== target.agentId || view.state === "loading") return;
  if (review.value) {
    review.value = undefined;
    return;
  }
  if (!visible) return;
  if (leadRoom.value && panel === "lanes") {
    showLeadConversation();
    return;
  }
  if (plainShell) {
    terminalMode.value = false;
    return;
  }
  if (showConversation.value) {
    const panel = conversationPanel.value;
    const focused = target.kind === "approval" ? panel?.focusApproval() : panel?.focusQuestion();
    if (!focused) focusHeading();
  } else {
    focusHeading();
  }
  emit("handledQuestionTarget");
}, { flush: "post", immediate: true });
const emptyMessage = computed(() => {
  if (props.chat?.closedAt) return "This session is closed. You can’t open a new shell here.";
  if (shell.value?.lifecycle === "unknown") return "Terminal output is unavailable while the terminal service reconnects.";
  if (shell.value?.exit?.reason === "start_failed") return shellStartFailureMessage;
  if (shell.value?.exit?.reason === "holder_lost") return "The shell ended when the terminal service restarted.";
  if (shell.value?.lifecycle === "exited") return props.agent ? "The agent’s terminal has ended." : "The shell has ended.";
  return props.agent ? "This agent has no terminal." : "This session has no terminal.";
});
// With no lead: the first agent that runs in a terminal. A row opens its chat, which can show another of its agents.
const firstAgent = computed(() => {
  if (props.project.leadChat) return;
  const agents = props.project.chats.flatMap((chat) => chat.agents);
  const first = agents.find(({ role }) => role === "lead") ?? agents[0];
  return first?.mode === "terminal" ? first : undefined;
});
const status = computed(() => {
  if (!props.live) return "unknown";
  if (shell.value && !showConversation.value) return terminalStatus(shell.value,
    protocol.value ? terminalAgent(shell.value) : props.agent ?? terminalAgent(shell.value));
  return props.agent?.status.value ?? props.chat?.status ?? "unknown";
});
// A Codex chat takes a few seconds to start the first time. Until then it cannot send, so it is not ready.
const opening = computed(() => props.live && showConversation.value && props.agent?.profile === "codex-chat" && status.value === "ready" &&
  (!chatView.value || chatView.value.state === "loading"));
const statusLabel = computed(() => opening.value ? "Opening" : showConversation.value && stoppedConversation(props.agent) ? "Stopped" : statusLabels[status.value]);

function terminalAgent(terminal: Terminal) {
  return props.chat?.agents.find(({ id }) => id === terminal.agentId);
}

function openShell() {
  terminalMode.value = true;
  if (canOpenShell.value) emit("openTerminal");
}

function openCommandTerminal() {
  if (chatView.value?.freshIntentId) return;
  if (canRequestHandoff.value || checkingResume.value) requestTerminal();
  else openShell();
}

function requestTerminal() {
  const view = chatView.value;
  if (!view || view.state === "loading") return;
  leadPanel.value = "conversation";
  if (view.freshIntentId) {
    terminalProblem.value = FRESH_TERMINAL_REASON;
    return;
  }
  if (handedOff.value) {
    readingConversation.value = false;
    return;
  }
  terminalProblem.value = "";
  if (checkingResume.value) {
    waitingForResume.value = true;
  } else if (!canRequestHandoff.value) {
    terminalProblem.value = view.state === "ready" && !view.turn && !view.entries.length && !view.truncated
      ? noConversation
      : "This conversation is unavailable in Terminal.";
  } else if (view.turn?.outcome === "running") {
    confirmHandoff.value = view.turn.id;
  } else {
    void openTerminal();
  }
}

async function openTerminal(turnId?: string) {
  const view = chatView.value;
  if (!view || !canRequestHandoff.value || pendingAction.value || !props.live) return;
  const { sessionId, agentId, generation } = view;
  confirmHandoff.value = undefined;
  readingConversation.value = false;
  await runTerminalAction(props.runtime.command({
    op: "chat.open_terminal", args: { sessionId, agentId, generation, turnId, grid: { cols: 80, rows: 24 } },
  }));
}

async function returnToConversation() {
  const view = chatView.value;
  if (!view?.owner?.terminalId || !view.owner.holderEpoch || pendingAction.value || !props.live) return;
  const { sessionId, agentId, generation } = view;
  const { terminalId, holderEpoch } = view.owner;
  const returned = await runTerminalAction(props.runtime.command({
    op: "chat.return", args: { sessionId, agentId, generation, terminalId, holderEpoch },
  }));
  if (returned && props.agent?.id === agentId && showBody.value) focusAfterReturn.value = true;
}

async function runTerminalAction(receipt: ReturnType<ClientRuntime["command"]>) {
  const agentId = props.agent?.id;
  pendingAction.value = true;
  terminalProblem.value = "";
  try {
    let outcome = await receipt;
    const until = performance.now() + 10_000;
    while (outcome.status === "accepted" && props.agent?.id === agentId && performance.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      outcome = await props.runtime.commandStatus(outcome.commandId);
    }
    if (props.agent?.id !== agentId) return;
    if (outcome.status === "rejected") terminalProblem.value = "The terminal handoff could not finish.";
    else if (outcome.status !== "applied") terminalProblem.value = "Waiting for the terminal handoff to be confirmed.";
    else return true;
  } catch {
    if (props.agent?.id === agentId) terminalProblem.value = "The terminal handoff could not be confirmed.";
  } finally {
    if (props.agent?.id === agentId) pendingAction.value = false;
  }
}

function focusHeading() {
  heading.value?.focus();
}

function showLeadConversation() {
  if (!leadRoom.value) return;
  leadPanel.value = "conversation";
  terminalMode.value = false;
  readingConversation.value = true;
}

function openReview(path?: string, index?: number, pathKey?: string) {
  review.value = { path, index, pathKey };
  void nextTick(() => reviewView.value?.focusStart());
}

function reviewFocus(event: FocusEvent) {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) checkReview();
}

async function leaveReview(target: "back" | "draft" | "pending") {
  const { path, index } = review.value ?? {};
  review.value = undefined;
  if (target === "back") return emit("reviewBack", path, index);
  showLeadConversation();
  terminalMode.value = false;
  await nextTick();
  const panel = conversationPanel.value;
  if (target === "draft") panel?.focusComposer();
  else if (!(reviewPrompt.value === "approval" ? panel?.focusApproval() : panel?.focusQuestion())) focusHeading();
}

defineExpose({ focusHeading, focusChanges: () => changesButton.value?.focus({ preventScroll: true }), openReview, showLeadConversation, chatView, signedOutChat });
</script>

<template>
  <header v-show="visible && !review" ref="header" class="room-header" v-bind="paneAttrs" :data-chat-focus="split && paneFocused ? '' : undefined"
    :style="{ '--project-hue': `var(--project-${hue ?? 1})` }">
    <a class="phone-back" :href="routeHref(backRoute)" :aria-label="backLabel" :title="backLabel"
      @click.prevent="emit('navigate', backRoute)">
      <ChevronLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
    </a>
    <button v-if="splitBack" class="chats-ghost" type="button" :aria-label="`Back to ${splitBack}`"
      :title="`Back to ${splitBack}`" @click="emit('focusOther')">
      <ChevronLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
    </button>
    <div class="room-identity">
      <a class="room-breadcrumb" :href="routeHref(projectRoute(project.id))" @click.prevent="emit('navigate', projectRoute(project.id))">
        <i class="project-mark" aria-hidden="true" /><span>{{ project.label }}</span>
      </a>
      <Slash class="room-separator" :size="12" :stroke-width="1.75" aria-hidden="true" />
      <div class="room-title">
        <h2 ref="heading" tabindex="-1" :aria-description="chat?.lane && `Lane ${chat.lane.id.slice(0, 8)}`" :title="chat?.branch"><span class="room-name" :title="chat?.lane && chat.title">{{ chat?.title ?? 'Choose a chat' }}</span><template v-if="chat?.lane">{{ ' ' }}</template><span v-if="chat?.lane"
          class="room-lane-id">{{ chat.lane.id.slice(0, 8) }}</span></h2>
        <small v-if="chat?.worktree && chat.branch" class="room-branch" data-chat-branch>
          <GitBranch :size="11" :stroke-width="1.75" aria-hidden="true" /><span>{{ chat.branch }}</span> · {{ worktreeWord(chat.worktreeRow) }}
        </small>
      </div>
      <span v-if="chat?.lane || agent?.profile === 'codex-chat'" class="room-lane-kind" data-lane-kind>{{ chat?.lane ? laneKind(chat.lane) : "Codex" }}</span>
    </div>
    <div class="header-actions">
      <span v-if="chat && !(signedOutChat && status === 'ready')" class="room-status" :data-status="opening ? 'opening' : status" :title="statusLabel">
        <i class="live-lamp" aria-hidden="true" /><span class="room-status-label">{{ statusLabel }}</span>
      </span>
      <button v-if="leadRoom && !phoneTower" class="chats-ghost" type="button" aria-label="New lane"
        aria-haspopup="dialog" :disabled="!live" @click="emit('newLane', $event.currentTarget as HTMLElement)">
        <Plus :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">New lane</span>
      </button>
      <button v-if="showConversation && !handedOff && !phoneTower" class="chats-ghost" type="button" aria-label="Open terminal"
        :disabled="!live || readOnly || waitingForResume || !chatView || !!chatView.freshIntentId || chatView.state === 'loading'"
        :title="chatView?.freshIntentId ? FRESH_TERMINAL_REASON : undefined" @click="requestTerminal">
        <TerminalIcon :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Open terminal</span>
      </button>
      <button v-if="handedOff && !phoneTower" class="chats-ghost" type="button" :aria-label="handoffLabel"
        @click="leadPanel = 'conversation'; readingConversation = !readingConversation">
        <component :is="readingConversation ? TerminalIcon : MessageSquare" :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="room-action-label">{{ handoffLabel }}</span>
      </button>
      <button v-if="canReturn && !showTerminal" class="chats-ghost" type="button"
        aria-label="Return to Conversation" :disabled="returnDisabled" @click="returnToConversation">
        <MessageSquare :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="room-action-label">Return to Conversation</span>
      </button>
      <button v-if="protocol && terminalMode && !phoneTower" class="chats-ghost" type="button" aria-label="Conversation"
        @click="terminalMode = false">
        <MessageSquare :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Conversation</span>
      </button>
      <button v-if="showTerminal && !handedOff && shell?.lifecycle === 'running' && !phoneTower"
        class="chats-ghost" type="button" aria-label="Open terminal" @click="terminalView?.focus()">
        <TerminalIcon :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Open terminal</span>
      </button>
      <button v-if="canOpenShell && !phoneTower" class="solid chats-ghost" type="button" aria-label="Open shell"
        :disabled="!live || busy" @click="emit('openTerminal')">
        <TerminalIcon :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Open shell</span>
      </button>
      <!-- A press leaves the cursor in the message box. -->
      <button v-if="hasChanges(chat)" ref="changesButton" class="chats-ghost" type="button" :aria-label="changesLabel" title="Show or hide what changed ( ] )"
        aria-keyshortcuts="]" :aria-expanded="!!panel" @mousedown.prevent @click="emit('togglePanel', $event.detail > 0)">
        <FileDiff :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Changes</span>
      </button>
      <!-- The sidebar lists the sessions on a wide screen, but not a chat's agents. -->
      <button v-if="chat && (phone || chat.agents.length > 1)" class="chats-ghost" type="button" aria-label="Sessions" :aria-expanded="tower" @click="emit('toggleTower')">
        <PanelRight :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Sessions</span>
      </button>
      <button v-if="!split && (showTerminal || expanded)" class="chats-ghost expand-terminal" type="button" :aria-pressed="expanded"
        :aria-label="expandLabel" @click="emit('toggleExpand')">
        <component :is="expanded ? Minimize : Maximize" :size="14" :stroke-width="1.75" aria-hidden="true" />
        <span class="room-action-label">{{ expandLabel }}</span>
      </button>
      <button v-if="splitExpand" class="chats-ghost" type="button" :aria-pressed="splitExpand === 'restore'"
        :aria-label="splitExpandLabel" :title="splitExpandLabel" @click="emit('toggleSplitExpand')">
        <component :is="splitExpand === 'restore' ? Minimize : Maximize" :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="canStopTerminal && shell && phoneTower" class="chats-ghost" type="button" aria-label="Stop terminal"
        :disabled="!live || busy" @click="emit('stopTerminal', shell)">
        <Square :size="14" :stroke-width="1.75" aria-hidden="true" /><span class="room-action-label">Stop terminal</span>
      </button>
      <ChatActionMenu v-if="chat && !phoneTower" :title="chat.title" :actions="actions(chat)"
        @choose="emit('action', chat.id, $event)" />
      <button v-if="split" class="chats-ghost close-pane" type="button" aria-label="Close this side" title="Close this side"
        @click="emit('closePane')">
        <X :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
    </div>
  </header>

  <ProjectView v-if="!chat" v-show="visible" v-bind="paneAttrs" :project="project" :profiles="profiles" :actions="actions"
    :activity="activities" :read-activity-now="readActivityNow" @open-chat="emit('openChat', $event)"
    @peek="(id, origin) => emit('peek', id, origin)" @action="(id, action) => emit('action', id, action)">
    <button v-if="firstAgent" class="chats-ghost" type="button" @click="emit('openAgent', firstAgent)">Open {{ firstAgent.role }}</button>
    <slot name="new-session"></slot>
  </ProjectView>
  <template v-else>
    <ReviewView v-if="review" v-show="visible && !phoneTower" ref="reviewView" v-bind="paneAttrs" :runtime="runtime"
      :worktree-id="chat.worktreeId" :chat-id="chat.id" :lane="chat.title"
      :shared="!chat.worktreeRow?.checkout || !chat.worktreeRow.baseCommit" :path="review.path" :path-key="review.pathKey"
      :refresh="changes?.answers.get(chat.worktreeId)" :live="live" :draft="draft" :draft-agent-id="agent?.id" :can-draft="showConversation && !readOnly"
      :pending="reviewPrompt" @back="leaveReview('back')" @draft="leaveReview('draft')" @pending="leaveReview('pending')" @focusin="reviewFocus" />
    <div v-if="leadRoom" v-show="showBody" class="lead-room-switch" role="group" aria-label="Lead view" v-bind="paneAttrs">
      <button class="chats-ghost" type="button" :aria-pressed="leadPanel === 'conversation'"
        @click="showLeadConversation">Conversation</button>
      <button class="chats-ghost" type="button" :aria-pressed="leadPanel === 'lanes'" @click="leadPanel = 'lanes'">Lanes</button>
    </div>
    <LanesView v-if="leadRoom && leadPanel === 'lanes'" v-show="showBody" :project="project" :profiles="profiles" :actions="actions" :live="live" :changes="changes"
      :activity="activities" :read-activity-now="readActivityNow" v-bind="paneAttrs" @open-chat="emit('openChat', $event)" @answer="emit('answer', $event)" @action="(id, action) => emit('action', id, action)"
      :push-label="pushLabel" @push="(chat, origin) => emit('push', chat, origin)" @remove-worktree="emit('removeLaneWorktree', $event)" />
    <div v-if="showChatBody && protocol && (confirmHandoff || waitingForResume || terminalProblem || owner?.state === 'opening' || owner?.state === 'uncertain')"
      class="conversation-handoff" v-bind="paneAttrs">
      <template v-if="confirmHandoff">
        <p>The assistant is working on this reply.</p>
        <button class="chats-ghost" type="button" @click="confirmHandoff = undefined">Keep working</button>
        <button class="solid" type="button" @click="openTerminal(confirmHandoff)">Interrupt and open terminal</button>
      </template>
      <p v-if="waitingForResume" role="status">Checking saved conversation…</p>
      <p v-if="terminalProblem" role="status">{{ terminalProblem }}</p>
      <button v-if="terminalProblem && terminalProblem !== FRESH_TERMINAL_REASON && owner?.state === 'conversation' && !owner.canResume"
        class="solid" type="button"
        :disabled="!live || busy" @click="openShell">Open shell</button>
      <p v-if="owner?.state === 'opening'" role="status">Opening terminal…</p>
      <p v-if="owner?.state === 'uncertain'" role="status">Waiting to verify terminal ownership.</p>
    </div>
    <div v-if="chat.terminals.length > 1 && (!agent || terminalMode)" v-show="showChatBody" class="terminal-choices" v-bind="paneAttrs">
      <label :for="'current-terminal' + (idSuffix ?? '')">Terminal</label>
      <select :id="'current-terminal' + (idSuffix ?? '')" :value="shell?.id ?? ''" @change="emit('selectTerminal', ($event.target as HTMLSelectElement).value)">
        <option v-for="terminal in chat.terminals" :key="terminal.id" :value="terminal.id">{{ terminal.name }} · {{ statusLabels[terminalStatus(terminal, terminalAgent(terminal))] }}</option>
      </select>
    </div>
    <ConversationPanel v-if="protocol && agent && draft" v-show="showChatBody && showConversation" ref="conversationPanel" :key="agent.id"
      v-bind="paneAttrs" :view="chatView" :runtime="runtime" :draft="draft" :activity="activity" :live="live" :read-only="readOnly || terminalMode || !showChatBody"
      :viewing="viewing && showChatBody && showConversation" :visit="visit" :latest-reply="chat.latestReply" :project-root="project.root"
      :room-heading="heading" :watch-id="chatWatchId" :command-catalog="commandCatalog" :pane-focused="!split || paneFocused" :id-suffix="idSuffix"
      :waiting-approval="agent.status.value === 'waiting_approval'" :lanes="leadLanes" :project-lanes="projectLanes" :codex="agent.profile === 'codex-chat'" :lane="!!chat.lane" @open-lane="emit('openChat', $event)"
      @open-terminal="requestTerminal"
      @open-command-terminal="openCommandTerminal">
      <template v-if="laneCards.length" #cards>
        <LaneStartCard v-for="card in laneCards" :key="card.draftId" :card="card" :runtime="runtime"
          :project-root="project.root" :lead-root="leadRoot" :worktrees="project.worktrees" :profiles="profiles ?? []" :models="chatView?.availableModels" :disabled="!live || readOnly" />
      </template>
    </ConversationPanel>
    <p v-if="showTerminal && shell && codexAsks(chat.lane)" v-show="showChatBody" class="codex-asks" role="status" v-bind="paneAttrs">
      <b>Codex asks</b><span>Answer in the terminal below.</span>
    </p>
    <!-- A room switch keeps the last few terminals' screens, so coming back shows the current screen at once. -->
    <div v-show="showChatBody && showTerminal && shell" :class="{ 'room-terminal': showTerminal && shell }" v-bind="paneAttrs">
      <KeepAlive :max="8">
      <TerminalView v-if="showTerminal && shell" ref="terminalView" :key="shell.holderEpoch + shell.id" :terminal="shell"
        :controls="feed" :live="live" :suppress-autofocus="split && !paneFocused" room @leave-focus="focusHeading">
        <template #actions>
          <button v-if="canReturn" class="chats-ghost" type="button"
            :disabled="returnDisabled" @click="returnToConversation">
            <MessageSquare :size="14" :stroke-width="1.75" aria-hidden="true" />Return to Conversation
          </button>
          <button v-if="canStopTerminal && !phoneTower" class="chats-ghost" type="button"
            :disabled="!live || busy" @click="emit('stopTerminal', shell)">
            <Square :size="14" :stroke-width="1.75" aria-hidden="true" />{{ chat.lane ? 'Stop lane' : 'Stop terminal' }}
          </button>
        </template>
      </TerminalView>
      </KeepAlive>
    </div>
    <div v-if="!(showTerminal && shell) && !showConversation" v-show="showChatBody" class="room-empty" v-bind="paneAttrs">
      <p role="status">{{ emptyMessage }}</p>
    </div>
  </template>
</template>

<style scoped>
.room-header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--chats-space-8);
  flex: none;
  min-height: var(--chats-room-header-height);
  padding: var(--chats-space-4) var(--chats-space-24);
  padding-inline-start: max(var(--thread-gutter), (100% - var(--chat-column)) / 2);
}
.room-identity, .room-breadcrumb {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: var(--chats-space-8);
}
.room-identity { flex: 1 1 min(12rem, 100%); font-size: var(--chats-text-label); }
.room-breadcrumb { max-width: 45%; color: var(--muted); font-weight: 500; }
.room-breadcrumb:hover { color: var(--text); }
.room-breadcrumb .project-mark {
  width: var(--chats-space-8);
  height: var(--chats-space-8);
  flex: none;
  border-radius: var(--chats-radius-swatch);
  background: var(--project-hue);
}
.room-breadcrumb span, .room-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.room-identity h2 { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: inherit; font-weight: 500; }
.room-title { display: grid; min-width: 0; }
/* A lane's id before its title, its kind chip after it, and the "Codex asks" strip over its terminal. */
.room-lane-id { flex: none; color: var(--muted); font: var(--chats-text-small) var(--mono); }
.room-lane-kind {
  flex: none; padding: 0 6px; border: 1px solid var(--line-strong); border-radius: var(--chats-radius-pill);
  color: var(--muted); font: 500 10.5px/1.4 var(--sans);
}
.codex-asks {
  display: flex; align-items: center; gap: var(--chats-space-8); flex: none; margin: 0;
  padding: var(--chats-space-8) var(--chats-space-16); border-bottom: 1px solid var(--line);
  background: color-mix(in srgb, var(--amber) 9%, var(--bg)); color: var(--text); font: var(--chats-text-label)/1.4 var(--sans);
}
.codex-asks b { color: var(--amber); font-weight: 600; }
.room-branch {
  display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; white-space: nowrap;
  color: var(--muted); font-size: var(--chats-text-small);
}
.room-branch span { overflow: hidden; text-overflow: ellipsis; font-family: var(--mono); }
.room-separator { flex: none; color: var(--muted); }
.room-header .header-actions { max-width: 100%; }
.room-header .solid.chats-ghost {
  min-height: var(--chats-compact-row-height);
  padding-inline: var(--chats-space-4);
  border-radius: var(--chats-radius-surface);
  background: transparent;
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.room-header .solid.chats-ghost:enabled:hover { background: var(--hover); color: var(--text); }
.room-status {
  display: inline-flex;
  align-items: center;
  gap: var(--chats-space-4);
  padding-inline: var(--chats-space-4);
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.room-header:has(~ .room-terminal) { padding-inline-start: var(--chats-space-24); }
.lead-room-switch {
  display: flex; gap: var(--chats-space-4); flex: none;
  padding: var(--chats-space-4) var(--thread-gutter);
  border-block-end: 1px solid var(--line);
}
.lead-room-switch button[aria-pressed="true"] { border-color: var(--line); background: var(--active); color: var(--text); }
.live-lamp {
  width: var(--chats-lamp-size);
  height: var(--chats-lamp-size);
  flex: none;
  border-radius: var(--chats-radius-pill);
  background: var(--grey);
}
[data-status="ready"] .live-lamp { background: var(--green); }
[data-status="working"] .live-lamp { background: var(--blue); }
:is([data-status^="waiting"], [data-status="exited"]) .live-lamp { background: var(--amber); }
.terminal-choices {
  display: flex;
  align-items: center;
  gap: var(--chats-space-8);
  padding: var(--chats-space-4) var(--chats-space-16);
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.terminal-choices select { border: 1px solid var(--input); border-radius: var(--chats-radius-code); }
.conversation-handoff {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--chats-space-8);
  padding: var(--chats-space-8) var(--thread-gutter);
  color: var(--text-soft);
}
@media (max-width: 900px) {
  .room-header, .room-header:has(~ .room-terminal) { flex-wrap: nowrap; padding-inline: var(--chats-space-16); }
  .room-identity { flex-basis: 0; }
  .room-header .header-actions { flex-wrap: nowrap; }
  .room-breadcrumb, .room-separator, .room-action-label { display: none; }
  .room-status-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
}
@media (max-width: 700px) {
  /* Names first: the id is in the heading's description. */
  .room-lane-id { display: none; }
  .room-header, .room-header:has(~ .room-terminal) { gap: var(--chats-space-4); }
  .room-header .header-actions .chats-ghost,
  .lead-room-switch button,
  :is(.room-empty, .terminal-choices, .conversation-handoff) :is(button, select),
  .room-terminal :deep(button),
  .conversation :deep(.conversation-composer button) { min-width: 40px; min-height: 40px; }
}
</style>
