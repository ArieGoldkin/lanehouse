<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch, watchEffect } from "vue";
import { ChevronLeft, FileDiff, List, Maximize, Minimize, PanelBottom, PanelRight, Rows3, Slash, Square, Terminal as TerminalIcon, X } from "lucide-vue-next";
import type { Agent, ChatActivity, ChatHelpers, ChatProfile, ChatView, Lane, Terminal } from "@lanehouse/contracts";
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
import ChatDetails from "./ChatDetails.vue";
import { withHelpersAction, type ChatActionId, type ChatActionMenu as ActionsForChat } from "./chat-actions.ts";
import { hasChanges, useChangesOf, type Changes } from "./use-changes.ts";
import { activeChatRequest } from "./approvals.ts";
import { dropLeadStart, leadStart, leadStartReason, retryLeadStart } from "./lead-start.ts";
import { readReviewDraft, reviewDraftKey } from "./diff.ts";
import { observeDraft, type Draft } from "./conversation.ts";
import { codexAsks, laneKind, statusLabels, stoppedConversation, terminalStatus, worktreeWord, type Chat, type ChatProject } from "./model.ts";
import { chatRoute, listRoute, projectRoute, routeHref } from "../routes.ts";

const props = defineProps<{
  project: ChatProject; chat?: Chat; agent?: Agent; terminal?: Terminal; feed: TerminalFeed;
  live: boolean; busy: boolean; hue?: number; tower: boolean; expanded: boolean; phoneTower: boolean; visible: boolean;
  runtime: ClientRuntime; draft?: Draft; activity?: ChatActivity;
  viewing?: boolean; visit?: number; split?: boolean; paneFocused?: boolean; idSuffix?: string; paneIndex?: number;
  phoneBackChat?: Chat; splitBack?: string; splitExpand?: "expand" | "restore";
  lanesRequested?: boolean;
  questionTarget?: { sessionId: string; agentId: string; kind: "question" | "approval" };
  // The chat you just made: its message box takes the cursor.
  writeTo?: string;
  // `panel` is true while the work panel shows this chat's changes.
  changes?: Changes; panel?: boolean; phone?: boolean; detailsDocked?: boolean; helperChatId?: string; tasksReady: boolean;
  actions: ActionsForChat;
  profiles?: readonly ChatProfile[];
  // Every chat's running turn, for the Lanes view.
  activities?: ReadonlyMap<string, ChatActivity>; readActivityNow?: () => number;
  pushLabel?: (chat: Chat) => string | undefined;
}>();
const emit = defineEmits<{
  navigate: [hash: string]; openChat: [id: string]; answer: [chat: Chat]; openTerminal: [signIn?: true]; stopTerminal: [terminal: Terminal];
  openAgent: [agent: Agent]; peek: [id: string, origin: HTMLElement]; selectTerminal: [id: string]; toggleTower: []; togglePanel: [pressed: boolean]; toggleExpand: [];
  closeLegacy: []; handledQuestionTarget: []; handledWriteTo: []; closePane: []; focusOther: []; toggleSplitExpand: [];
  action: [id: string, action: ChatActionId]; removeLaneWorktree: [laneId: string];
  reviewBack: [path?: string, index?: number];
  push: [chat: Chat, origin: HTMLElement];
  "update:detailsDocked": [open: boolean];
  helpers: [origin?: HTMLElement, id?: string];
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
const expandLabel = computed(() => props.expanded ? "Restore layout" : "Expand terminal");
const backRoute = computed(() => props.phoneBackChat ? chatRoute(props.phoneBackChat.id) : listRoute);
const backLabel = computed(() => props.phoneBackChat ? `Back to ${props.phoneBackChat.title}` : "Projects");
const splitExpandLabel = computed(() => props.splitExpand === "restore" ? "Restore split" : `Expand ${props.chat?.title}`);
const chatView = shallowRef<ChatView>();
const rejectedView = ref(false);
// A card that leaves takes the focus with it; the keyboard goes on from the room's title.
watch(() => laneCards.value.length, (count, before) => {
  if (count < before && (!props.split || props.paneFocused) && document.activeElement === document.body) {
    heading.value?.focus({ preventScroll: true });
  }
}, { flush: "post" });
const chatWatchId = ref<string>();
const commandCatalog = shallowRef<CommandCatalogState>();
const retryingLegacy = ref(false);
const blockedLegacy = computed(() => chatView.value?.legacyTerminal === "blocked");
const shell = computed(() => protocol.value
  ? props.chat?.terminals.find(({ agentId, lifecycle }) => !agentId && lifecycle !== "exited")
  : props.terminal);
const shellFailed = computed(() => protocol.value && !shell.value && props.chat?.terminals
  .filter(({ agentId, name }) => !agentId && name === "Shell")
  .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.exit?.reason === "start_failed");
const review = ref<{ path?: string; index?: number; pathKey?: string }>();
const reviewView = ref<InstanceType<typeof ReviewView>>();
const checkReview = useChangesOf(() => props.changes, () => review.value && props.visible && props.chat ? [props.chat] : [],
  () => props.live, true);
const reviewPrompt = computed(() => activeChatRequest(chatView.value)?.kind ??
  (props.agent?.status.value === "waiting_approval" ? "approval" : props.agent?.status.value === "waiting_question" ? "question" : undefined));
const showBody = computed(() => props.visible && !props.phoneTower && !review.value);
const showChatBody = computed(() => showBody.value && (!leadRoom.value || leadPanel.value === "conversation"));
const protocol = computed(() => props.agent?.mode === "protocol" && !props.chat?.closedAt);
const showConversation = computed(() => protocol.value && !blockedLegacy.value);
const signedOutChat = computed(() => (props.split || showBody.value) && showConversation.value && chatView.value?.auth?.state === "signed_out"
  ? chatView.value.sessionId : undefined);
const activeShell = computed(() => !!shell.value && shell.value.lifecycle !== "exited");
const showTerminal = computed(() => !props.chat?.closedAt && activeShell.value &&
  (protocol.value ? !!chatView.value && !blockedLegacy.value : shell.value?.lifecycle !== "unknown"));
const canStopTerminal = computed(() => showTerminal.value &&
  (shell.value?.lifecycle === "running" || shell.value?.lifecycle === "starting"));
const canOpenShell = computed(() => props.chat && !props.chat.closedAt && !props.agent && !activeShell.value);
const detailsButton = ref<HTMLButtonElement>();
const detailsId = useId();
const detailsOverlay = ref(false);
const roomWidth = ref(0);
const detailsAvailable = computed(() => !!props.chat && !props.helperChatId && showChatBody.value && !props.expanded && (!props.split || props.paneFocused));
const detailsBeside = computed(() => {
  const roomForCard = 280 + 12;
  const conversation = showTerminal.value ? 2 * (640 + 2 * 16) : 640 + 2 * 24;
  return !props.split && !props.phone && roomWidth.value >= roomForCard + conversation;
});
const detailsShown = computed(() => detailsAvailable.value && (detailsBeside.value ? props.detailsDocked !== false : detailsOverlay.value));
const detailsFolder = computed(() => props.chat?.worktreeRow?.checkout ?? props.chat?.worktreeRow?.root ??
  props.project.worktrees.find(({ id }) => id === props.chat?.worktreeId)?.root ?? props.project.root);
watch([header, () => props.split, () => props.visible], ([element], _, cleanup) => {
  if (!element) return;
  const measure = () => { roomWidth.value = element.clientWidth; };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(element, { box: "border-box" });
  cleanup(() => observer.disconnect());
}, { flush: "post" });
watch([() => props.chat?.id, () => props.phone, detailsAvailable, detailsBeside], () => { detailsOverlay.value = false; });

function toggleDetails() {
  if (props.helperChatId) {
    emit("helpers");
    void nextTick(() => {
      roomWidth.value = header.value?.clientWidth ?? roomWidth.value;
      if (!detailsShown.value) toggleDetails();
    });
    return;
  }
  if (!showChatBody.value && leadRoom.value) {
    showLeadConversation();
    if (detailsBeside.value) {
      if (props.detailsDocked === false) emit("update:detailsDocked", true);
      return;
    }
    void nextTick(() => { detailsOverlay.value = true; });
  } else if (detailsBeside.value) emit("update:detailsDocked", props.detailsDocked === false);
  else detailsOverlay.value = !detailsOverlay.value;
}
function openDetailsLane(lane: Lane) {
  detailsOverlay.value = false;
  if (!conversationPanel.value?.revealLaneReport(lane)) emit("openChat", lane.sessionId);
}
watchEffect((cleanup) => {
  if (!detailsOverlay.value || !detailsShown.value) return;
  const away = (event: Event) => {
    const target = event.target;
    if (target instanceof Element && !detailsButton.value?.contains(target) && !target.closest(".chat-details")) detailsOverlay.value = false;
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing || event.defaultPrevented ||
      (event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], .chats-peek'))) return;
    event.preventDefault();
    detailsOverlay.value = false;
    detailsButton.value?.focus({ preventScroll: true });
  };
  document.addEventListener("pointerdown", away);
  document.addEventListener("focusin", away);
  document.addEventListener("keydown", escape);
  cleanup(() => {
    document.removeEventListener("pointerdown", away);
    document.removeEventListener("focusin", away);
    document.removeEventListener("keydown", escape);
  });
});
watch(() => props.writeTo !== undefined && props.writeTo === props.chat?.id && showChatBody.value && showConversation.value, async (ready) => {
  if (!ready) return;
  emit("handledWriteTo");
  // A split focuses the room's title first.
  await nextTick();
  const active = document.activeElement;
  if (!active?.matches("input, textarea, select")) conversationPanel.value?.focusComposer();
}, { flush: "post", immediate: true });
watch([() => props.agent?.id, () => props.runtime], ([id, runtime], previous, cleanup) => {
  const changedAgent = id !== previous?.[0];
  if (changedAgent) chatView.value = undefined;
  rejectedView.value = false;
  chatWatchId.value = undefined;
  commandCatalog.value = undefined;
  const agent = props.agent;
  if (agent?.mode !== "protocol") return;
  cleanup(runtime.watchChat({ agentId: agent.id, sessionId: agent.sessionId }, (view) => {
    if (view.state === "loading" && (rejectedView.value || (!changedAgent && chatView.value?.state === "ready"))) return;
    rejectedView.value = false;
    chatView.value = view;
    if (props.draft) observeDraft(runtime, props.draft, view);
  }, (watchId) => { chatWatchId.value = watchId; }, (catalog) => { commandCatalog.value = catalog; },
  () => { rejectedView.value = true; }));
}, { immediate: true });
watch(() => props.draft?.awaiting?.turnId, () => {
  // The receipt may identify a fresh reservation after its first view arrived without a prompt row.
  if (props.draft && chatView.value) observeDraft(props.runtime, props.draft, chatView.value);
});
watch(() => props.chat?.id, () => {
  review.value = undefined;
});
watch([() => props.chat?.id, leadRoom, () => props.lanesRequested], ([, lead, requested]) => {
  leadPanel.value = lead && requested ? "lanes" : "conversation";
}, { immediate: true });
watch([() => props.questionTarget, chatView, showBody, leadPanel, () => conversationPanel.value?.dictating], ([target, view, visible, panel, dictating]) => {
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
  if (showConversation.value) {
    if (dictating) return;
    const panel = conversationPanel.value;
    const focused = target.kind === "approval" ? panel?.focusApproval(true) : panel?.focusQuestion();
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
// For the Claude lanes a lead drafts. A Codex lead's own list is Codex's.
const claudeModels = computed(() => props.agent?.profile === "codex-chat"
  ? props.profiles?.find(({ id }) => id === "conversation")?.models : chatView.value?.availableModels);
// A Codex chat takes a few seconds to start the first time. Until then it cannot send, so it is not ready.
const opening = computed(() => props.live && showConversation.value && props.agent?.profile === "codex-chat" && status.value === "ready" &&
  (!chatView.value || chatView.value.state === "loading"));
const statusLabel = computed(() => opening.value ? "Opening" : showConversation.value && stoppedConversation(props.agent) ? "Stopped" : statusLabels[status.value]);

function terminalAgent(terminal: Terminal) {
  return props.chat?.agents.find(({ id }) => id === terminal.agentId);
}

async function requestTerminal(signIn?: true) {
  if (blockedLegacy.value) return;
  leadPanel.value = "conversation";
  if (activeShell.value) {
    await nextTick();
    terminalView.value?.focus();
  } else {
    emit("openTerminal", signIn);
  }
}

async function retryLegacyTerminal() {
  if (!props.agent || retryingLegacy.value) return;
  const { id: agentId, sessionId } = props.agent;
  retryingLegacy.value = true;
  try {
    await props.runtime.command({ op: "chat.retry_legacy_terminal", args: { sessionId, agentId } }).catch(() => undefined);
  } finally {
    retryingLegacy.value = false;
  }
}

function focusHeading() {
  heading.value?.focus();
}

function showLeadConversation() {
  if (!leadRoom.value) return;
  leadPanel.value = "conversation";
}

function toggleLanes() {
  if (leadPanel.value === "lanes" && props.lanesRequested && props.chat) emit("navigate", chatRoute(props.chat.id));
  leadPanel.value = leadPanel.value === "lanes" ? "conversation" : "lanes";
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
  await nextTick();
  const panel = conversationPanel.value;
  if (target === "draft") panel?.focusComposer();
  else if (!(reviewPrompt.value === "approval" ? panel?.focusApproval() : panel?.focusQuestion())) focusHeading();
}

type HelperRead = { result: ChatHelpers; commandsAtRead: number; listedCommands: number };
const helperSnapshot = shallowRef<HelperRead | null>();
const commandCount = computed(() => conversationPanel.value?.trayTasks?.commands ?? props.chat?.tasks?.commands ?? 0);
const helperRows = computed(() => {
  const read = helperSnapshot.value;
  return read && { ...read.result, hiddenCommands: read.result.more ? 0 : Math.max(0, Math.min(read.commandsAtRead, commandCount.value) - read.listedCommands) };
});
watch(() => props.agent?.id, () => { helperSnapshot.value = undefined; }, { flush: "sync" });
const helperHere = computed(() => !!props.helperChatId && props.helperChatId === props.chat?.id);
let helperRead: Promise<ChatHelpers | undefined> | undefined;
async function readHelpers(id?: string, version?: number, stop?: boolean) {
  const watchId = chatWatchId.value;
  if (!watchId) return;
  while (helperRead) await helperRead;
  if (watchId !== chatWatchId.value) return;
  const commandsAtRead = commandCount.value;
  helperRead = props.runtime.readHelpers(watchId, id, version, stop).finally(() => { helperRead = undefined; });
  const result = await helperRead;
  if (watchId !== chatWatchId.value) return;
  const listedCommands = result?.rows.filter(({ kind, state }) => kind === "command" && ["Running", "Stopping"].includes(state)).length ?? 0;
  // An unavailable reply omits the more flag, even when it includes an empty rows array.
  if (result?.more !== undefined) helperSnapshot.value = { result, commandsAtRead, listedCommands };
  else if (!helperSnapshot.value?.result.rows.some(({ state }) => state === "Running" || state === "Stopping")) helperSnapshot.value = null;
  return result?.more === undefined ? undefined : result;
}
function readTray() {
  // The "rows" id reads the list without selecting an activity or fetching its details.
  return helperRead ?? readHelpers("rows");
}
defineExpose({ focusHeading, requestTerminal, focusChanges: () => changesButton.value?.focus({ preventScroll: true }), openReview, showLeadConversation, chatView, signedOutChat, readHelpers, helperRows });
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
      </div>
      <span v-if="chat?.lane || agent?.profile === 'codex-chat'" class="room-lane-kind" data-lane-kind>{{ chat?.lane ? laneKind(chat.lane) : "Codex" }}</span>
      <ChatActionMenu v-if="chat" :title="chat.title" :hidden="phoneTower"
        :actions="protocol ? withHelpersAction(actions(chat), live, !!(chatView?.helperDetails || chat.tasks)) : actions(chat)"
        @choose="(action, origin) => action === 'helpers' ? emit('helpers', origin) : emit('action', chat!.id, action)" />
    </div>
    <div class="header-actions">
      <span v-if="chat && !(signedOutChat && status === 'ready')" class="room-status" :data-status="opening ? 'opening' : status">
        <span class="room-status-label">{{ statusLabel }}</span>
      </span>
      <button v-if="leadRoom && !phoneTower" class="chats-ghost" type="button" aria-label="Lanes" title="Lanes"
        :aria-pressed="leadPanel === 'lanes'" @click="toggleLanes">
        <Rows3 :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="chat && !phoneTower && !expanded && !blockedLegacy" ref="detailsButton" class="chats-ghost"
        type="button" aria-label="Chat details" title="Chat details" :aria-pressed="detailsShown"
        :aria-controls="detailsShown ? detailsId : undefined" @click="toggleDetails">
        <List :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="(showConversation || (showTerminal && shell?.lifecycle === 'running')) && !phoneTower" class="chats-ghost" type="button" aria-label="Open terminal"
        title="Open terminal" :aria-pressed="showTerminal && showChatBody" :disabled="!live || busy" @click="requestTerminal()">
        <PanelBottom :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="canOpenShell && !phoneTower" class="solid chats-ghost" type="button" aria-label="Open shell" title="Open shell"
        :disabled="!live || busy" @click="emit('openTerminal')">
        <TerminalIcon :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <!-- A press leaves the cursor in the message box. -->
      <button v-if="hasChanges(chat)" ref="changesButton" class="chats-ghost" type="button" :aria-label="changesLabel" title="Show or hide what changed ( ] )"
        aria-keyshortcuts="]" :aria-expanded="!!panel" :aria-pressed="!!panel" @mousedown.prevent @click="emit('togglePanel', $event.detail > 0)">
        <FileDiff :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <!-- The sidebar lists the sessions on a wide screen, but not a chat's agents. -->
      <button v-if="chat && (phone || chat.agents.length > 1)" class="chats-ghost" type="button" aria-label="Sessions" title="Sessions" :aria-expanded="tower" @click="emit('toggleTower')">
        <PanelRight :size="16" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="!split && (showTerminal || expanded)" class="chats-ghost expand-terminal" type="button" :aria-pressed="expanded"
        :aria-label="expandLabel" :title="expandLabel" @click="emit('toggleExpand')">
        <component :is="expanded ? Minimize : Maximize" :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="splitExpand" class="chats-ghost" type="button" :aria-pressed="splitExpand === 'restore'"
        :aria-label="splitExpandLabel" :title="splitExpandLabel" @click="emit('toggleSplitExpand')">
        <component :is="splitExpand === 'restore' ? Minimize : Maximize" :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
      <button v-if="canStopTerminal && shell && phoneTower" class="chats-ghost" type="button" aria-label="Stop terminal" title="Stop terminal"
        :disabled="!live || busy" @click="emit('stopTerminal', shell)">
        <Square :size="14" :stroke-width="1.75" aria-hidden="true" />
      </button>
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
      :refresh="changes?.answers.get(chat.worktreeId)" :live="live" :draft="draft" :draft-agent-id="agent?.id" :can-draft="showConversation"
      :pending="reviewPrompt" @back="leaveReview('back')" @draft="leaveReview('draft')" @pending="leaveReview('pending')" @focusin="reviewFocus" />
    <LanesView v-if="leadRoom && leadPanel === 'lanes'" v-show="showBody" :project="project" :profiles="profiles" :actions="actions" :live="live" :changes="changes"
      :activity="activities" :read-activity-now="readActivityNow" v-bind="paneAttrs" @open-chat="emit('openChat', $event)" @answer="emit('answer', $event)" @action="(id, action) => emit('action', id, action)"
      :push-label="pushLabel" @push="(chat, origin) => emit('push', chat, origin)" @remove-worktree="emit('removeLaneWorktree', $event)" />
    <div v-if="blockedLegacy" v-show="showChatBody" class="room-empty" v-bind="paneAttrs">
      <p role="status">Lanehouse could not confirm that this chat’s old terminal stopped. End the old terminal’s agent if it’s still running, then close this chat. The agent keeps the saved conversation.</p>
      <div>
        <button class="solid" type="button" :disabled="!live || retryingLegacy" @click="retryLegacyTerminal">Try again</button>
        <button class="chats-ghost" type="button" :disabled="!live || busy" @click="emit('closeLegacy')">Close chat</button>
      </div>
    </div>
    <div v-if="chat.terminals.length > 1 && !agent" v-show="showChatBody" class="terminal-choices" v-bind="paneAttrs">
      <label :for="'current-terminal' + (idSuffix ?? '')">Terminal</label>
      <select :id="'current-terminal' + (idSuffix ?? '')" :value="shell?.id ?? ''" @change="emit('selectTerminal', ($event.target as HTMLSelectElement).value)">
        <option v-for="terminal in chat.terminals" :key="terminal.id" :value="terminal.id">{{ terminal.name }} · {{ statusLabels[terminalStatus(terminal, terminalAgent(terminal))] }}</option>
      </select>
    </div>
    <p v-if="showTerminal && shell && !protocol && codexAsks(chat.lane)" v-show="showChatBody" class="codex-asks" role="status" v-bind="paneAttrs">
      <b>Codex asks</b><span>Answer in the terminal below.</span>
    </p>
    <div v-show="showChatBody && !blockedLegacy" class="room-content"
      :class="{ 'with-shell': showConversation && showTerminal, 'with-details': detailsShown && detailsBeside }" v-bind="paneAttrs">
      <p v-if="shellFailed" class="shell-error" role="status">{{ shellStartFailureMessage }}</p>
      <ConversationPanel v-if="showConversation && agent && draft" ref="conversationPanel" :key="agent.id"
        :profile="profiles?.find(({ id }) => id === agent?.profile)"
        :view="chatView" :rejected-view="rejectedView" :agent-turn-id="agent.activeTurnId"
        :runtime="runtime" :draft="draft" :activity="activity" :tasks="chat.tasks" :tasks-ready="tasksReady"
        :tray="{ rows: helperRows, read: readTray, panelOpen: helperHere }" :lead-passes="chat.leadPasses" :live="live" :read-only="!showChatBody"
        :viewing="viewing && showChatBody && showConversation" :visit="visit" :latest-reply="chat.latestReply" :project-root="project.root"
        :room-heading="heading" :watch-id="chatWatchId" :command-catalog="commandCatalog" :pane-focused="!split || paneFocused" :id-suffix="idSuffix"
        :waiting-question="agent.status.value === 'waiting_question'"
        :waiting-approval="agent.status.value === 'waiting_approval'" :lanes="leadLanes" :project-lanes="projectLanes" :codex="agent.profile === 'codex-chat'" :lane="!!chat.lane" :leads="leadRoom ? project.label : undefined"
        :lead-start="leadRoom ? undefined : leadStart(chat.id)" :lead-start-reason="leadStartReason(chat.id)" :project-lead="project.leadChat?.title ?? project.lead?.name"
        @retry-lead="retryLeadStart(chat.id)" @single-chat="dropLeadStart(chat.id)"
        :sign-in-terminal="{ open: activeShell, disabled: !live || busy }" @sign-in="requestTerminal(true)"
        @open-lane="emit('openChat', $event)" @helpers="(origin, id) => emit('helpers', origin, id)">
        <template v-if="laneCards.length" #cards>
          <LaneStartCard v-for="card in laneCards" :key="card.draftId" :card="card" :runtime="runtime"
            :project-root="project.root" :lead-root="leadRoot" :worktrees="project.worktrees" :profiles="profiles ?? []" :models="claudeModels" :disabled="!live" />
        </template>
      </ConversationPanel>
      <!-- A room switch keeps the last few terminals' screens, so coming back shows the current screen at once. -->
      <div v-show="showTerminal && shell" :class="{ 'room-terminal': showTerminal && shell }">
        <KeepAlive :max="8">
          <TerminalView v-if="showTerminal && shell" ref="terminalView" :key="shell.holderEpoch + shell.id" :terminal="shell"
            :controls="feed" :live="live" :suppress-autofocus="split && !paneFocused" room @leave-focus="focusHeading">
            <template #actions>
              <button v-if="canStopTerminal && !phoneTower" class="chats-ghost" type="button"
                :disabled="!live || busy" @click="emit('stopTerminal', shell)">
                <Square :size="14" :stroke-width="1.75" aria-hidden="true" />{{ chat.lane && !protocol ? 'Stop lane' : 'Stop terminal' }}
              </button>
            </template>
          </TerminalView>
        </KeepAlive>
      </div>
      <div v-if="!showTerminal && !protocol" class="room-empty">
        <p role="status">{{ emptyMessage }}</p>
      </div>
      <ChatDetails v-if="detailsShown" :key="chat.id" :id="detailsId" :folder="detailsFolder" :branch="chat.branch"
        :worktree="chat.worktree ? worktreeWord(chat.worktreeRow) : undefined" :context="chatView?.context"
        :lanes="leadRoom ? project.lanes : undefined" :activities="activities" :read-activity-now="readActivityNow" @open-lane="openDetailsLane" />
    </div>
  </template>
</template>

<style scoped>
.room-header {
  display: flex;
  align-items: center;
  gap: var(--chats-space-4);
  flex: none;
  height: var(--chats-room-header-height);
  padding: 0 var(--chats-space-12) 0 var(--chats-space-24);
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
.room-separator { flex: none; color: var(--muted); }
.room-header .header-actions { flex: none; flex-wrap: nowrap; }
.room-header .header-actions .chats-ghost[aria-pressed="true"] { border-color: var(--selected-line); background: var(--selected); color: var(--accent-foreground); }
/* With forced colors the focus ring replaces the outline of a pressed button, so its fill shows the state. */
@media (forced-colors: active) {
  .room-header .header-actions .chats-ghost[aria-pressed="true"] { border-color: Highlight; background: Highlight; color: HighlightText; }
  .room-header .header-actions .chats-ghost[aria-pressed="true"]:focus-visible { outline-color: HighlightText; }
}
.room-header .solid.chats-ghost {
  min-height: var(--chats-compact-row-height);
  padding-inline: var(--chats-space-4);
  border-radius: var(--chats-radius-surface);
  background: transparent;
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.room-header .solid.chats-ghost:enabled:hover { background: var(--hover); color: var(--text); }
.room-status, .room-status-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.terminal-choices {
  display: flex;
  align-items: center;
  gap: var(--chats-space-8);
  padding: var(--chats-space-4) var(--chats-space-16);
  color: var(--muted);
  font-size: var(--chats-text-small);
}
.terminal-choices select { border: 1px solid var(--field); border-radius: var(--chats-radius-control); }
.room-content { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.room-content.with-details {
  --thread-gutter: var(--chats-space-24);
  padding-inline-end: calc(var(--chat-details-width) + var(--chats-space-12));
}
.room-content .chat-details { position: absolute; z-index: 7; inset-block-start: var(--chats-space-8); inset-inline-end: var(--chats-space-12); }
.shell-error { margin: 0; padding: var(--chats-space-8) var(--thread-gutter); color: var(--muted); }
.room-content.with-shell { flex-direction: row; --thread-gutter: var(--chats-space-16); }
.with-shell .room-terminal { border-inline-start: 1px solid var(--line); }
@media (max-width: 900px) {
  /* The media query applies before the room's resize observer delivers the new width. */
  .room-content.with-details { padding-inline-end: 0; }
  .room-content.with-details:not(.with-shell) { --thread-gutter: inherit; }
  .room-content.with-details > .chat-details { display: none; }
  .room-content.with-shell { flex-direction: column; }
  .with-shell .room-terminal { flex: 0 0 36%; border-inline-start: 0; border-block-start: 1px solid var(--line); }
}
@media (max-width: 900px) {
  .room-header { padding-inline: var(--chats-space-12); }
  .room-identity { flex-basis: 0; }
  .room-header .header-actions { flex-wrap: nowrap; }
  .room-breadcrumb, .room-separator { display: none; }
}
@media (max-width: 700px) {
  /* Names first: the id is in the heading's description. */
  .room-lane-id, .room-lane-kind { display: none; }
  .room-header { padding-inline: var(--chats-space-8); }
  .room-identity { gap: var(--chats-space-4); }
  .room-identity h2 { gap: 0; }
  .room-header .header-actions { gap: calc(var(--chats-space-4) / 2); }
  .room-header .header-actions .expand-terminal { display: none; }
  .room-header .header-actions .chats-ghost,
  :is(.room-empty, .terminal-choices) :is(button, select),
  .room-terminal :deep(button),
  .conversation :deep(.conversation-composer button) { min-width: 40px; min-height: 40px; }
}
@media (max-width: 700px) and (min-height: 700px) {
  /* Leave room for the waiting card and notice above the terminal. */
  .with-shell:has(> .conversation > :is(.question-deck, .approval-card)):has(> .conversation > .chat-usage-limit) > .room-terminal {
    flex-basis: calc(36% - 60px);
  }
}
</style>
