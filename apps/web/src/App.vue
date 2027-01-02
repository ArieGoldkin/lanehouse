<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, reactive, ref, shallowRef, watch, watchEffect } from "vue";
import { ChevronLeft, Settings, TriangleAlert } from "lucide-vue-next";
import { AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogOverlay, AlertDialogRoot, AlertDialogTitle } from "reka-ui";
import { BROWSER_SIGNED_OUT_PATH, greenChecks } from "@lanehouse/contracts";
import type { Agent, ChatPeekView, ChatPermissionMode, ChatProfile, ChatView, CommandAck, ErrorCode, HolderStartupReason, Lane, MergeResponse, PushForm, PushOutcome, PushResponse,
  Terminal, Worktree } from "@lanehouse/contracts";
import { type ClientRuntime, type ConnectionState } from "./runtime.ts";
import { chatRoute, listRoute, projectRoute, routeHref, sessionsRoute } from "./routes.ts";
import { TerminalFeed } from "./terminal-feed.ts";
import ChatRoom from "./chats/ChatRoom.vue";
import ChatsList from "./chats/ChatsList.vue";
import ChatsPalette from "./chats/ChatsPalette.vue";
import ChatsPeek from "./chats/ChatsPeek.vue";
import ChatsRail from "./chats/ChatsRail.vue";
import SettingsDialog from "./chats/SettingsDialog.vue";
import ChatsTower from "./chats/ChatsTower.vue";
import CliCompatibilityNotice from "./chats/CliCompatibilityNotice.vue";
import HomeView from "./chats/HomeView.vue";
import { agentInstallLabel, agentInstallLink } from "./chats/agent-install.ts";
import NewChatDialog from "./chats/NewChatDialog.vue";
import NewLaneDialog from "./chats/NewLaneDialog.vue";
import { openHandCard, type LaneCard } from "./chats/lane-cards.ts";
import type { NewChatChoice } from "./chats/NewChatMenu.vue";
import PanelGrip from "./chats/PanelGrip.vue";
import WorkPanel from "./chats/WorkPanel.vue";
import HelperDetailsPanel from "./chats/HelperDetailsPanel.vue";
import PushDialog from "./chats/PushDialog.vue";
import MergeDialog from "./chats/MergeDialog.vue";
import SplitChatLayout from "./chats/SplitChatLayout.vue";
import { useChatsNavigation } from "./chats/navigation.ts";
import { commitProjectHues, readProjectHueStore, stickyHues } from "./chats/project-hue.ts";
import { canRemoveWorktree, countChats, laneDone, pendingRequest, terminalForChat, type Chat } from "./chats/model.ts";
import BrandMark from "./chats/BrandMark.vue";
import { buildChatActionMenu, closesWithTerminal, type ChatActionId } from "./chats/chat-actions.ts";
import { noteLeadChange } from "./chats/lead-hints.ts";
import { useChatNotifications } from "./chats/notifications.ts";
import { useWorkingClock, workingActivities } from "./chats/working-activity.ts";
import { draftTextForStorage, loadDraftText, openConversation, storedDraftAgents, storeDraftText,
  type ChatWhere, type Draft } from "./chats/conversation.ts";
import { paletteEntries, TERMINAL_ACTION_LABELS, type PaletteEntry } from "./chats/palette.ts";
import { followLeadStarts, startAsLead } from "./chats/lead-start.ts";
import { createChanges, hasChanges } from "./chats/use-changes.ts";
import { panelShortcut, shortcutAvailable } from "./chats/keyboard.ts";
import { rowGuard } from "./chats/row-moves.ts";
import { projectChatMode, readPreference, rememberChatMode, removePreference, storedWidth, writePreference } from "./chats/preferences.ts";
import { defaultSplitRatio, firstChatMinimum, readSplit, secondChatMinimum, splitDividerWidth, splitMinimum,
  type RoomSlot, type SavedSplit } from "./chats/split-layout.ts";
import { readPaletteChoice, readThemeChoice, writePaletteChoice, writeThemeChoice,
  type PaletteChoice, type ThemeChoice } from "./chats/theme.ts";

const props = defineProps<{ runtime: ClientRuntime }>();
type SessionForm = "shell" | "terminal";
const state = shallowRef(props.runtime.state);
provide("laneRequests", computed(() => state.value.laneRequests));
const pathNoticeDismissed = ref(false);
const form = ref<SessionForm>();
const projectInput = ref<HTMLInputElement>();
const chatDialog = shallowRef<{ root: string; origin?: HTMLElement; profile?: string; projectParent?: string; lead?: boolean }>();
const chatDialogView = ref<InstanceType<typeof NewChatDialog>>();
const projectRoot = ref("");
const title = ref("");
const busy = ref(false);
const creatingChat = ref(false);
const disclosedFolders = new Map<string, string>();
const problem = ref<{ message: string; code?: ErrorCode; field?: "name"; detail?: string; keptFolder?: string }>();
const terminalFeed = new TerminalFeed(props.runtime);
const unsubscribe = props.runtime.subscribe((value) => { state.value = value; });

const live = computed(() => state.value.connection === "live");
const connecting = computed(() => state.value.connection === "connecting" || state.value.connection === "reconnecting");
const mustReload = computed(() => state.value.connection === "version-mismatch");
const offline = computed(() => state.value.connection === "unreachable");
const holderOff = computed(() => problem.value?.code === "TERMINAL_SERVICE_UNAVAILABLE");
const canCreateChat = computed(() => live.value && !busy.value && !creatingChat.value);
const statusLabel: Record<ConnectionState, string> = {
  connecting: "Connecting", live: "Live", reconnecting: "Reconnecting",
  unreachable: "Server unreachable at this address.", "signed-out": "Signed out",
  "storage-blocked": "Browser storage is blocked for this address.",
  "version-mismatch": "This page and the server use different versions.",
};
const rejectionReasons: Partial<Record<ErrorCode, string>> = {
  NOT_FOUND: "The folder or terminal is unavailable.",
  FORBIDDEN: "The project folder is outside the permitted workspace.",
  CAPACITY: "The workspace is at capacity.",
  UNAVAILABLE: "The terminal service is reconnecting. Try again in a moment.",
  NOT_READY: "The server is still getting ready. Try again in a moment.",
  COMMAND_ID_CONFLICT: "The server received a conflicting request. Check the session before trying again.",
  INVALID_COMMAND: "Check the details and try again.",
};
const startupSteps: Record<HolderStartupReason, string> = {
  incompatible: "Run lanehouse holder-stop, then restart Lanehouse.",
  socket_directory: "Check the terminal socket folder named in the server log.",
  state_permissions: "Check that your Lanehouse state folder is private and owned by you.",
  timeout: "Check the server log for the terminal service timeout.",
  unknown: "Check the server log for the terminal service startup error.",
};

async function showForm(mode: SessionForm) {
  if (!live.value || busy.value || creatingChat.value) return;
  problem.value = undefined;
  projectRoot.value = currentFolder.value ?? "";
  title.value = "";
  form.value = mode;
  await nextTick();
  projectInput.value?.focus();
}

function newChat(origin?: HTMLElement, profile?: string) {
  if (!canCreateChat.value || chatDialog.value || showPalette.value) return;
  problem.value = undefined;
  chatDialog.value = { root: currentFolder.value ?? "", origin, profile };
}

// Start a lead, for a project that has none: New chat with the lead already chosen.
function startLead(projectId: string) {
  const root = roster.value.projects.get(projectId)?.root;
  if (!root || !canCreateChat.value || chatDialog.value || showPalette.value) return;
  problem.value = undefined;
  chatDialog.value = { root, origin: openedFrom(), lead: true };
}
provide("start-lead", reactive({ start: startLead, disabled: computed(() => !canCreateChat.value) }));
function leadOf(root: string) {
  const found = projects.value.find((project) => project.root === root);
  return found?.leadChat?.title ?? found?.lead?.name;
}
const leadlessProject = computed(() => focusedProject.value && !focusedProject.value.leadChat ? focusedProject.value : undefined);

function newProject(origin?: HTMLElement) {
  if (!canCreateChat.value || chatDialog.value || showPalette.value) return;
  problem.value = undefined;
  chatDialog.value = { root: "", origin, projectParent: defaultProjectParent() };
}

function defaultProjectParent() {
  const managed = state.value.rows.flatMap((row) => row.entity === "worktree" && row.value.origin === "lanehouse"
    ? [row.value.checkout ?? row.value.root] : []);
  const roots = recentProjects.value.map(({ root }) => root);
  const lastRoot = [lastProjectRoot.value, ...roots]
    .find((root) => root && !managed.some((folder) => root === folder || root.startsWith(folder + "/")));
  if (!lastRoot) return state.value.projectHome ?? "";
  // When the last project was a subfolder of a known project, start beside the enclosing project.
  const outside = roots.filter((root) => lastRoot.startsWith(root === "/" ? root : root + "/"))
    .reduce((outer, root) => root.length < outer.length ? root : outer, lastRoot);
  return outside.slice(0, outside.lastIndexOf("/")) || "/";
}

// A + menu choice. A chat agent starts its chat at once in the current project. The folder actions open a dialog.
function chooseNew(choice: NewChatChoice) {
  if ("action" in choice && choice.action === "lane") return openNewLane(choice.projectId);
  if ("action" in choice && choice.action === "lead") return startLead(choice.projectId);
  if ("action" in choice && choice.action === "claude-terminal") return void showForm("terminal");
  if ("action" in choice && choice.action === "project") return newProject();
  if ("action" in choice && choice.action === "folder") return newChat();
  const root = currentFolder.value;
  if (!root && "action" in choice && choice.action === "terminal") return void showForm("shell");
  // With no project yet, the dialog opens with the agent the menu picked.
  if (!root) return newChat(undefined, "profile" in choice ? choice.profile : undefined);
  void runAction(async () => {
    if ("action" in choice) {
      const opened = check(await props.runtime.command({ op: "session.open", args: { projectRoot: root } }), "Could not open the terminal");
      if (opened) await openTerminal(visitCreatedChat(opened));
      return;
    }
    const opened = check(await requestConversation(root, undefined, "local", choice.profile), "Could not create the chat");
    if (opened) visitCreatedChat(opened, true);
  });
}

// New lane, from the + menu or palette. Its form stays in lane-cards.ts, so a
// dialog closed by mistake opens again as it was. `origin`: what had the focus, which gets it back.
const newLane = shallowRef<{ projectId: string; card: LaneCard; origin?: HTMLElement }>();
const newLaneProject = computed(() => newLane.value && roster.value.projects.get(newLane.value.projectId));
// The projects the + menu starts a lane in: the open one, or on Home and in the phone's list every one, when it has a lead.
const laneProjects = computed(() => (focusedProject.value ? [focusedProject.value] : projects.value).filter(({ leadChat }) => leadChat));

function openNewLane(projectId?: string, origin = openedFrom()) {
  const lead = projectId ? roster.value.projects.get(projectId)?.leadChat : undefined;
  if (!projectId || !lead || !live.value || chatDialog.value || showPalette.value) return;
  problem.value = undefined;
  newLane.value = { projectId, card: openHandCard(projectId, lead.id), origin };
}
// The lead changed while the dialog is open: the new one starts the lane. With no lead left there is none to start it.
watch(() => newLaneProject.value?.leadChat?.id, (lead) => {
  if (!newLane.value) return;
  if (lead) openHandCard(newLane.value.projectId, lead);
  else closeNewLane();
});

function closeNewLane(restoreFocus = true) {
  const origin = newLane.value?.origin;
  newLane.value = undefined;
  if (restoreFocus) void nextTick(() => (origin?.isConnected ? origin : list.value?.newChatButton)?.focus({ preventScroll: true }));
}

// The new lane's chat opens, unless the dialog was closed meanwhile: then you stay where you are, and only a failure is said.
async function openStartedLane(card: LaneCard, started: Promise<string | undefined>) {
  const sessionId = await started;
  if (newLane.value?.card !== card) {
    if (card.problem) problem.value = { message: card.problem };
  } else if (!card.problem) {
    closeNewLane(!sessionId);
    if (!sessionId) return;
    visitNewChat(sessionId, true);
  }
}

function closeChatDialog(restoreFocus = true) {
  const dialog = chatDialog.value;
  if (!dialog) return;
  chatDialog.value = undefined;
  problem.value = undefined;
  if (restoreFocus) void nextTick(() => {
    if (!chatDialog.value) {
      const origin = dialog.origin?.isConnected ? dialog.origin : list.value?.newChatButton;
      origin?.focus({ preventScroll: true });
    }
  });
}

function folderWasDisclosed(root: string) {
  if (disclosedFolders.has(root)) return true;
  // The session's project root is canonical even when the picker submitted an alias.
  return [...disclosedFolders.values()].some((sessionId) => {
    const chat = roster.value.chats.get(sessionId);
    return chat && roster.value.projects.get(chat.projectId)?.root === root;
  });
}

async function requestConversation(root: string, name?: string, where?: ChatWhere, profile?: string, mode?: ChatPermissionMode, remember = false, confirmedRoot?: string) {
  if (creatingChat.value) throw new Error("A new chat is already opening.");
  creatingChat.value = true;
  try {
    const receipt = await openConversation(props.runtime, root, name ?? (profile === "codex-chat" ? "Codex chat" : undefined),
      where, profile, mode ?? projectChatMode(confirmedRoot ?? root), confirmedRoot);
    if (receipt.status === "applied" && mode && remember && receipt.result?.projectRoot) rememberChatMode(receipt.result.projectRoot, mode);
    if ((receipt.status === "accepted" || receipt.status === "applied") && receipt.result?.sessionId) {
      disclosedFolders.set(root, receipt.result.sessionId);
    }
    return receipt;
  }
  finally { creatingChat.value = false; }
}

function createChat(root: string, name?: string, where?: ChatWhere, profile?: string, mode?: ChatPermissionMode, remember?: boolean, confirmedRoot?: string, lead?: boolean) {
  if (!chatDialog.value || !canCreateChat.value) return;
  // Start a lead names a project. Its folder can lead to another one by now, and that one gets no lead.
  const named = chatDialog.value.lead ? chatDialog.value.root : undefined;
  void runAction(async () => {
    const receipt = await requestConversation(root, name ?? (lead ? "Lead" : undefined), where, profile, mode, remember, confirmedRoot);
    if (confirmedRoot && receipt.status === "rejected") {
      problem.value = projectCreationProblem(receipt);
      return;
    }
    if (receipt.status === "rejected" && where === "new_worktree" && receipt.code === "UNSUPPORTED_OPERATION") {
      problem.value = { code: receipt.code, message: "Separate copies need a Git project with a saved version." };
      return;
    }
    if (receipt.status === "rejected" && receipt.code === "WORKTREE_FAILED") {
      problem.value = { code: receipt.code, detail: receipt.detail, message: "Could not create the separate copy." };
      return;
    }
    if (receipt.status === "rejected" && (receipt.code === "NOT_FOUND" || receipt.code === "FORBIDDEN")) {
      problem.value = { code: receipt.code, message: receipt.code === "FORBIDDEN" ? "This folder is outside the permitted workspace. Choose a different location."
        : "This project folder is unavailable. Choose an accessible folder." };
      chatDialogView.value?.focusFolder();
      return;
    }
    if (receipt.status === "rejected" && receipt.code === "INVALID_COMMAND" && name !== undefined) {
      problem.value = { code: receipt.code, field: "name", message: "The server rejected this name. Try a different name." };
      chatDialogView.value?.focusName();
      return;
    }
    const opened = check(receipt, "Could not create the session");
    if (!opened && problem.value && receipt.detail) problem.value.detail = receipt.detail;
    if (opened) {
      const openedIn = opened.result?.projectRoot;
      closeChatDialog(false);
      const id = visitCreatedChat(opened, true);
      if (named && openedIn && openedIn !== named) {
        problem.value = { message: `This chat was opened in ${openedIn}, because the project’s folder leads there now. It is a single chat.` };
      } else if (lead) startAsLead(id);
    }
  });
}

function projectCreationProblem(receipt: CommandAck) {
  const { code, result, detail } = receipt;
  const message = code === "PROJECT_SETUP_FAILED" ? "The folder was created, but Lanehouse couldn’t save its first version. Open the folder in New chat to continue."
    : result?.projectRoot ? "The project folder is ready. Open it in New chat to try again."
    : code === "PROJECT_PATH_EXISTS" ? "Something already exists at this path. Choose a different name or location."
    : code === "PROJECT_PATH_CHANGED" ? "The folder destination changed. Check the path before trying again."
    : code === "FORBIDDEN" ? "This folder is outside the permitted workspace. Choose a different location."
    : "Lanehouse couldn’t create this folder. Check its location and try again.";
  return { message, code, detail, keptFolder: result?.projectRoot };
}

async function runAction(action: () => Promise<void>) {
  if (busy.value || !live.value) return;
  problem.value = undefined;
  busy.value = true;
  try { await action(); }
  catch (error) { problem.value = { message: error instanceof Error ? error.message : "The request failed." }; }
  finally { busy.value = false; }
}

function createTerminalSession() {
  if (form.value !== "shell" && form.value !== "terminal") return;
  const shell = form.value === "shell";
  const suggestedRoot = currentFolder.value;
  const root = projectRoot.value === suggestedRoot ? suggestedRoot : projectRoot.value.trim();
  if (!root.startsWith("/")) {
    problem.value = { message: "Enter an absolute project folder path." };
    return;
  }
  void runAction(async () => {
    const opened = check(await props.runtime.command({
      op: "session.open", args: { projectRoot: root, title: title.value.trim() || undefined, ...(!shell && { profile: "first-chat" }) },
    }), "Could not create the session");
    if (!opened) return;
    const sessionId = visitCreatedChat(opened);
    if (shell) await openTerminal(sessionId);
  });
}

function visitCreatedChat(opened: CommandAck, write = false) {
  const id = opened.result?.sessionId;
  if (!id) throw new Error("The server did not confirm the new session. Check the session list before trying again.");
  visitNewChat(id, write);
  return id;
}

// The new chat whose message box takes the cursor once it is there. Not on a phone: it would open the keyboard.
const writeTo = ref<string>();
function visitNewChat(id: string, write: boolean) {
  pending.value = id;
  openChat(id);
  writeTo.value = write && !phone.value ? id : undefined;
}

async function openTerminal(sessionId: string, signIn?: true) {
  const receipt = await props.runtime.command({
    op: "terminal.open", args: { sessionId, name: "Shell", grid: { cols: 80, rows: 24 }, ...(signIn && { signIn }) },
  });
  if (receipt.status === "rejected" && receipt.code === "TERMINAL_SERVICE_UNAVAILABLE") {
    problem.value = {
      message: receipt.holderStartupReason ? startupSteps[receipt.holderStartupReason]
        : "The terminal service is unavailable. You can open a shell in this session when the service is available.",
      code: receipt.code,
    };
    return;
  }
  const opened = check(receipt, "Could not open the shell");
  if (!opened) return;
  if (!opened.result?.terminalId) throw new Error("The server did not confirm the new shell. Check the session before trying again.");
  selectTerminal(opened.result.terminalId, sessionId);
  if (sessionId !== besideId.value && selected.value?.id !== sessionId) navigate(chatRoute(sessionId));
}

function stopTerminal(terminal: Terminal) {
  void runAction(async () => {
    check(await props.runtime.command({
      op: "terminal.stop", args: { terminalId: terminal.id, holderEpoch: terminal.holderEpoch },
    }), "Could not stop the terminal");
  });
}

function check(receipt: CommandAck, message: string) {
  if (receipt.status === "applied" || receipt.status === "accepted") return receipt;
  const { code } = receipt;
  const reason = code ? rejectionReasons[code] : undefined;
  problem.value = {
    code,
    message: receipt.status === "outcome_unknown"
      ? "The server did not confirm what happened. Check the session before trying again."
      : `${message}. ${reason ?? "The server could not complete the request."}`,
  };
}

const phoneQuery = window.matchMedia("(max-width: 900px)");
const foldQuery = window.matchMedia("(max-width: 1119px)");
const phone = ref(phoneQuery.matches);
const narrow = ref(foldQuery.matches);
const { roster, selected, project, route, pending, navigate } = useChatsNavigation(state);
type PushPreview = Extract<PushResponse, { state: "preview" }>;
const pushHints = reactive(new Map<string, PushPreview | string>());
const pushActive = shallowRef<{ chatId: string; preview?: PushPreview; refusal?: string; origin: HTMLElement }>();
let pushLoading = false;
let activePushPreview: string | undefined;
const pushTarget = (chat: Chat) => ({ projectId: chat.projectId, worktreeId: chat.worktreeId, laneId: chat.lane!.id });
const pushEligible = (chat: Chat) => chat.lane && laneDone(chat.lane) && chat.worktreeRow?.origin === "lanehouse";
const pushCandidates = computed(() => live.value ? [...roster.value.chats.values()].filter(pushEligible) : []);
watch(() => JSON.stringify(pushCandidates.value.map(({ id, latestReply, commit }) => [id, latestReply?.turnId, commit])),
  async (_ids, _old, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    for (const [id] of pushHints) if (!pushCandidates.value.some((chat) => chat.id === id)) pushHints.delete(id);
    for (const chat of pushCandidates.value) {
      if (!current) break;
      const result = await props.runtime.worktreePush({ action: "preview", ...pushTarget(chat) });
      if (!current) break;
      if (result?.state === "preview" && result.commits) pushHints.set(chat.id, result);
      else if (result?.state === "refused" && result.detail && !result.hidden) pushHints.set(chat.id, result.detail);
      else pushHints.delete(chat.id);
    }
  }, { immediate: true });

function pushLabel(chat: Chat) {
  const hint = pushHints.get(chat.id);
  if (!live.value || !pushEligible(chat) || !hint) return undefined;
  const request = chat.lane && state.value.laneRequests?.get(chat.lane.id);
  if (request?.state === "read" && request.request?.state === "Merged" && !request.request.different) return;
  if (typeof hint === "string") return "Push branch…";
  if (hint.update !== undefined) return `Push ${hint.update} new ${hint.update === 1 ? "commit" : "commits"}`;
  const open = openLaneRequest(chat.lane?.id);
  const number = hint.previous?.request ?? (open && (!open.different || hint.previous?.state === "pushed") ? open.number : undefined);
  if (number) return `Request ${number}`;
  if (open) return "Push branch…";
  return hint.host === "github" ? "Open pull request" : "Open merge request";
}

function openLaneRequest(id?: string) {
  const answer = id && state.value.laneRequests?.get(id);
  const request = answer && answer.state === "read" ? answer.request : undefined;
  return request && (request.state === "Open" || request.state === "Draft") ? request : undefined;
}

const mergeWindow = shallowRef<{ chat: Chat; origin: HTMLElement; outcome: MergeResponse; host: "GitHub" | "GitLab" }>();
const openingMerge = ref(false);
function mergeableRequest(chat: Chat) {
  if (!live.value || !chat.lane || !laneDone(chat.lane)) return;
  const answer = state.value.laneRequests?.get(chat.lane.id);
  const request = answer?.state === "read" ? answer.request : undefined;
  if (request?.state === "Open" && request.merge === "Can merge" && !request.different &&
      (request.url.startsWith("https://github.com/") || /^https:\/\/[a-z0-9.-]*gitlab[a-z0-9.-]*(?::\d+)?\/.+\/-\/merge_requests\/\d+$/u.test(request.url)) &&
      greenChecks(request.checks)) return request;
}

async function openMerge(chat: Chat, origin: HTMLElement) {
  const request = mergeableRequest(chat);
  if (!request || openingMerge.value || mergeWindow.value) return;
  openingMerge.value = true;
  try {
    const outcome = await props.runtime.worktreeMerge({ ...pushTarget(chat), number: request.number, action: "preview" });
    if (outcome && live.value && !busy.value && !removingWorktree.value && panelChat.value?.id === chat.id) {
      mergeWindow.value = { chat, origin, outcome, host: request.url.startsWith("https://github.com/") ? "GitHub" : "GitLab" };
    }
  } finally { openingMerge.value = false; }
}

function closeMerge(action?: "review" | "close-lane" | "discard" | "heading") {
  const current = mergeWindow.value;
  if (!current) return;
  mergeWindow.value = undefined;
  if (action === "review") {
    panel.value = false;
    void nextTick(() => roomForChat(current.chat.id)?.openReview());
  } else if (action === "close-lane") {
    const chat = roster.value.chats.get(current.chat.id);
    if (chat) askCloseChat(chat);
  } else if (action !== "discard") {
    void nextTick(() => action === "heading" || !current.origin.isConnected
      ? workPanel.value?.focusHeading() : current.origin.focus({ preventScroll: true }));
  }
}

function runMerge(action: "confirm" | "check") {
  const open = mergeWindow.value;
  if (open?.outcome.state !== "preview") return Promise.resolve(undefined);
  const { number, previewId, commit } = open.outcome;
  return props.runtime.worktreeMerge({ ...pushTarget(open.chat), number, action, previewId, commit });
}
watch(() => state.value.connection, (connection) => {
  if (connection === "signed-out" || connection === "storage-blocked") mergeWindow.value = undefined;
});

async function openPush(chat: Chat, origin: HTMLElement) {
  if (pushLoading || !live.value || !pushEligible(chat)) return;
  pushLoading = true;
  try {
    const answer = await props.runtime.worktreePush({ action: "preview", details: true, ...pushTarget(chat) });
    if (mergeWindow.value) return;
    if (answer?.state === "preview") pushActive.value = { chatId: chat.id, origin, preview: answer };
    else if (answer?.state === "refused") pushActive.value = { chatId: chat.id, origin, refusal: answer.detail ?? "The branch could not be checked." };
  } finally { pushLoading = false; }
}

function closePush(restore = true) {
  const origin = pushActive.value?.origin;
  pushActive.value = undefined;
  if (restore) void nextTick(() => origin?.focus({ preventScroll: true }));
}

function reviewPush() {
  const id = pushActive.value?.chatId;
  closePush(false);
  if (!id) return;
  openChat(id, false);
  panel.value = false;
  void nextTick(() => roomForChat(id)?.openReview());
}

async function runPush(action: "confirm" | "check", form: PushForm, waiting: () => void): Promise<PushOutcome | undefined> {
  const open = pushActive.value;
  const chat = open && roster.value.chats.get(open.chatId);
  if (!open?.preview || !chat || !pushEligible(chat)) return { state: "refused", detail: "The lane is no longer ready to push." };
  const ids = pushTarget(chat);
  const { commit, target, address, branch } = open.preview;
  const { previewId } = open.preview;
  if (action === "check") {
    const fresh = await props.runtime.worktreePush({ action: "preview", ...ids, target });
    if (fresh?.state !== "preview" || fresh.commit !== commit || fresh.address !== address || fresh.branch !== branch) {
      return { state: "refused", detail: "Open the window again to review the current branch." };
    }
    if (fresh.loginVersion !== open.preview.loginVersion) {
      return { state: "refused", detail: "The Git login settings changed. Open the push window again." };
    }
  }
  activePushPreview = previewId;
  try {
    const result = await props.runtime.worktreePush({ action, ...ids, previewId, commit, target, form }, waiting);
    if (result?.state === "pushed") pushHints.set(chat.id, { ...open.preview, previous: result, update: undefined });
    if (result?.state === "preview") {
      pushActive.value = { ...open, preview: result };
      return { state: "refused", detail: result.notice };
    }
    if (result && result.state !== "waiting") return result;
  } finally { activePushPreview = undefined; }
}
const phoneBackId = ref<string>();
const phoneBackChat = computed(() => phone.value && phoneBackId.value ? roster.value.chats.get(phoneBackId.value) : undefined);
const noProfiles: readonly ChatProfile[] = [];
const missingAgents = computed(() => {
  const profiles = state.value.chatProfiles ?? noProfiles;
  return profiles.every(agentInstallLink) ? profiles : noProfiles;
});
const listGuard = rowGuard();
const homeGuard = rowGuard();
// Something you do here moves this chat's row, so the rows around it do not ignore your clicks.
function expectMove(id: string) {
  listGuard.expect(id);
  homeGuard.expect(id);
}
const onHome = computed(() => !form.value && (route.value.kind === "home" || route.value.kind === "list"));
// Where a room that is gone leaves to: the list on a phone, Home beside the list on a wide screen.
const leaveRoute = computed(() => phone.value ? listRoute : sessionsRoute);
const phoneList = computed(() => phone.value && route.value.kind === "list" && !form.value);
const activity = computed(() => workingActivities(roster.value.chats.values(), state.value.activity));
const activityNow = useWorkingClock(() => activity.value.size > 0);
const readActivityNow = () => activityNow.value;
const currentFolder = computed(() => focusedProject.value?.root ?? state.value.startingProject);
// A chat started as a lead becomes it as soon as the roster shows the chat.
watchEffect(() => followLeadStarts(props.runtime, roster.value, live.value));
const recentProjects = computed(() => [...roster.value.projects.values()].toSorted((a, b) =>
  (b.chats[0]?.updatedAt ?? "").localeCompare(a.chats[0]?.updatedAt ?? "") || a.label.localeCompare(b.label)));
const folders = computed(() => {
  const known = recentProjects.value;
  const start = state.value.startingProject;
  const recent = known.map(({ root, label }) => ({ root, label }));
  if (!start) return recent;
  const label = known.find(({ root }) => root === start)?.label ?? start.split("/").filter(Boolean).at(-1) ?? "/";
  return [{ root: start, label }, ...recent.filter(({ root }) => root !== start)];
});
const projects = computed(() => [...roster.value.projects.values()]
  .sort((a, b) => a.label.localeCompare(b.label))
  .map((item) => ({ ...item, counts: countChats(item.chats) })));
const needs = computed(() => countChats(roster.value.chats.values()).needs);
const query = ref("");
const theme = ref(readThemeChoice());
const palette = ref(readPaletteChoice());
const detailsDocked = ref(readPreference("chat-details") !== "closed");
function setDetailsDocked(open: boolean) {
  detailsDocked.value = open;
  writePreference("chat-details", open ? "open" : "closed");
}
const collapsed = ref(readPreference("rail") === "true");
const tower = ref(false);
// The work panel, for the chat that has the focus. It stays open from lane to lane on a wide screen.
const panel = ref(false);
const helpers = shallowRef<{ chatId: string; origin: HTMLElement; entryId?: string; codex?: boolean }>();
const changes = createChanges(props.runtime);
const workPanel = ref<InstanceType<typeof WorkPanel>>();
const expanded = ref(false);
const flyer = ref(false);
const autoFolded = computed(() => !phone.value && narrow.value && !!project.value && (showTower.value || !!panelChat.value || !!helpers.value));
const showRail = computed(() => !expanded.value && !phone.value && (collapsed.value || autoFolded.value));
const selectedAgents = reactive(new Map<string, string>());
const terminalId = ref<string>();
const agentId = ref<string>();
const agent = computed(() => {
  const chat = selected.value;
  return chat?.agents.find(({ id }) => id === agentId.value) ??
    (route.value.kind === "terminal" ? undefined : chat?.agents.find(({ mode }) => mode === "protocol"));
});
const agentActivity = computed(() => state.value.activity?.find(({ agentId }) => agentId === agent.value?.id));
const active = computed(() => selected.value && terminalForChat(selected.value,
  route.value.kind === "terminal" ? route.value.id : terminalId.value,
  agent.value?.mode === "terminal" ? agent.value.id : undefined));
const drafts = new Map<string, { value: Draft; stop: () => void }>();
const savedDrafts = new Set(storedDraftAgents());
function draftFor(target?: Agent) {
  if (target?.mode !== "protocol") return;
  const id = target.id;
  const existing = drafts.get(id);
  if (existing) return existing.value;
  const value = reactive<Draft>({ text: loadDraftText(id) });
  const stop = watch(() => draftTextForStorage(value), (text) => {
    storeDraftText(id, text);
    if (text) savedDrafts.add(id);
    else savedDrafts.delete(id);
  }, { flush: "post" });
  drafts.set(id, { value, stop });
  return value;
}
watch([roster, live], ([current, ready]) => {
  if (!ready || (!drafts.size && !savedDrafts.size)) return;
  const openAgents = new Set<string>();
  for (const chat of current.chats.values()) {
    if (!chat.closedAt) for (const agent of chat.agents) openAgents.add(agent.id);
  }
  for (const id of new Set([...drafts.keys(), ...savedDrafts])) {
    if (openAgents.has(id)) continue;
    drafts.get(id)?.stop();
    drafts.delete(id);
    if (savedDrafts.delete(id)) storeDraftText(id, "");
  }
}, { immediate: true });
const phoneTower = computed(() => phone.value && tower.value);
// On a phone, Sessions or Changes has the chat's place; the chat stays loaded behind it.
const phoneCover = computed(() => phoneTower.value || (phone.value && !!(panelChat.value || helpers.value)));
const listWidth = ref(Math.min(360, Math.max(200, storedWidth("projects-width", 272))));
const sideWidth = ref(Math.min(440, Math.max(192, storedWidth("sessions-width", 248))));
const showPalette = ref(false);
const list = ref<InstanceType<typeof ChatsList>>();
type Room = InstanceType<typeof ChatRoom>;
const primarySlot = ref<RoomSlot>(0);
const besideSlot = computed<RoomSlot>(() => primarySlot.value === 0 ? 1 : 0);
const roomRefs = shallowRef<Partial<Record<RoomSlot, Room>>>({});
const setRoomRef = ([0, 1] as const).map((slot) => (value: unknown) => {
  const current = (value as Room | null) ?? undefined;
  if (roomRefs.value[slot] !== current) roomRefs.value = { ...roomRefs.value, [slot]: current };
});
const room = computed(() => roomRefs.value[primarySlot.value]);
const besideRoom = computed(() => roomRefs.value[besideSlot.value]);
const besideId = ref<string>();
const beside = computed(() => besideId.value ? roster.value.chats.get(besideId.value) : undefined);
const besideProject = computed(() => beside.value && roster.value.projects.get(beside.value.projectId));
const split = computed(() => !phone.value && !!selected.value && !!besideProject.value && selected.value.id !== besideId.value);
const roomElement = ref<HTMLElement>();
const roomWidth = ref(splitMinimum);
const frameWidth = ref(window.innerWidth);
const actionErrorElement = ref<HTMLElement>();
const actionErrorHeight = ref(0);
watch(actionErrorElement, (element, _, cleanup) => {
  const measure = () => { actionErrorHeight.value = element?.getBoundingClientRect().height ?? 0; };
  measure();
  if (!element) return;
  const observer = new ResizeObserver(measure);
  observer.observe(element, { box: "border-box" });
  cleanup(() => observer.disconnect());
}, { flush: "post" });
const splitRatio = ref(defaultSplitRatio);
const splitExpanded = ref(false);
const narrowSplit = computed(() => roomWidth.value < splitMinimum);
const onePane = computed(() => split.value && (splitExpanded.value || narrowSplit.value));
const maxFirstWidth = computed(() => Math.max(firstChatMinimum, roomWidth.value - splitDividerWidth - secondChatMinimum));
const firstWidth = computed(() => Math.min(maxFirstWidth.value,
  Math.max(firstChatMinimum, Math.round((roomWidth.value - splitDividerWidth) * splitRatio.value))));
watch(roomElement, (element, _, cleanup) => {
  if (!element) return;
  const measure = () => { if (element.clientWidth) roomWidth.value = element.clientWidth; frameWidth.value = element.parentElement!.clientWidth; };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  observer.observe(element.parentElement!);
  cleanup(() => observer.disconnect());
});
const openedChats = computed(() => [selected.value, split.value ? beside.value : undefined].flatMap((chat) => chat ? [chat.id] : []));
// Another screen in the main area (Home, a project, another chat) fades in: opacity only, --d-m and --ease-out, --d-s with
// reduced motion. When something stays on screen, as in a split, nothing does. "Loading" and "closed" are no screens: the
// next one is compared with the last real one, and the first one on load only appears.
const screens = computed(() => form.value ? ["form"] : phoneList.value ? ["list"] : onHome.value ? ["home"]
  : openedChats.value.length ? openedChats.value : project.value ? [project.value.id] : []);
let lastScreens: string[] | undefined;
watch(screens, (now) => {
  if (!now.length) return;
  const before = lastScreens;
  lastScreens = now;
  if (!before || now.some((screen) => before.includes(screen))) return;
  const duration = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 140 : 220;
  roomElement.value?.animate?.({ opacity: [0, 1] }, { duration, easing: "cubic-bezier(0.05, 0.7, 0.1, 1)" });
}, { flush: "post", immediate: true });
const canOpenBeside = computed(() => live.value && !phone.value && !!selected.value);
const focusedSlot = ref<RoomSlot>(0);
const focusedChat = computed(() => split.value && focusedSlot.value === besideSlot.value ? beside.value : selected.value);
// The chats on screen, the one with the focus first. In a split, a column stays while either side has something for it: were
// it to go when the focus moves, the button being pressed would slide away under the pointer.
const roomChats = computed(() => [focusedChat.value, ...(split.value ? [selected.value, beside.value] : [])]);
const panelChat = computed(() => panel.value && !expanded.value && !form.value ? roomChats.value.find(hasChanges) : undefined);
watch(() => panelChat.value?.lane?.id, (id) => { if (id) props.runtime.refreshRequests(id); });
// Beside the sidebar, Sessions is for a chat with more than one agent: only those the sidebar does not list.
const showTower = computed(() => tower.value && !expanded.value && !phone.value && !!focusedProject.value && roomChats.value.some((chat) => chat && chat.agents.length > 1));
const focusedProject = computed(() => split.value && focusedSlot.value === besideSlot.value ? besideProject.value : project.value);
const lastProjectRoot = ref<string>();
watch(() => focusedProject.value?.root, (root) => {
  if (root) lastProjectRoot.value = root;
}, { immediate: true });
let splitToRestore = readSplit();
let splitWaited = false;
watch([live, phone, () => selected.value?.id], ([ready, onPhone, id]) => {
  if (!splitToRestore || !ready) return;
  if (!id && (route.value.kind === "chat" || route.value.kind === "terminal")) return;
  const saved = splitToRestore;
  if (!roster.value.chats.has(saved.primary) || !roster.value.chats.has(saved.beside)) {
    splitToRestore = undefined;
    return;
  }
  const other = id === saved.primary ? saved.beside : id === saved.beside ? saved.primary : undefined;
  // A launch opens Home, so the split waits until one of its chats is opened where two fit. That chat has the focus.
  if (onPhone || !other) {
    splitWaited = true;
    return;
  }
  splitToRestore = undefined;
  primarySlot.value = id === saved.primary ? saved.primarySlot : saved.primarySlot === 0 ? 1 : 0;
  focusedSlot.value = splitWaited ? primarySlot.value : saved.focusedSlot;
  splitRatio.value = saved.ratio;
  besideId.value = other;
}, { immediate: true });
function splitPreference(): SavedSplit | undefined {
  if (!split.value || !selected.value || !besideId.value) return;
  return { primary: selected.value.id, beside: besideId.value, primarySlot: primarySlot.value,
    focusedSlot: focusedSlot.value, ratio: splitRatio.value };
}
watch(() => {
  const saved = splitPreference();
  return saved && JSON.stringify(saved);
}, (saved) => { if (saved) writePreference("split", saved); }, { flush: "post" });
const besideAgent = computed(() => {
  const chat = beside.value;
  return chat?.agents.find(({ id }) => id === selectedAgents.get(chat.id)) ?? chat?.agents.find(({ mode }) => mode === "protocol");
});
const besideTerminalIds = reactive(new Map<string, string>());
const besideConnection = shallowRef<{ runtime: ClientRuntime; feed: TerminalFeed }>();
const besideLive = ref(false);
watch(split, (open, _, cleanup) => {
  if (!open) return;
  const runtime = props.runtime.openBeside();
  const feed = new TerminalFeed(runtime);
  const unsubscribe = runtime.subscribe(({ connection }) => { besideLive.value = connection === "live"; });
  besideConnection.value = { runtime, feed };
  cleanup(() => {
    unsubscribe();
    feed.dispose();
    runtime.stop();
    besideConnection.value = undefined;
    besideLive.value = false;
  });
});
const roomPanes = computed(() => {
  const current = project.value && {
    project: project.value, chat: selected.value, agent: agent.value, terminal: active.value,
    draft: draftFor(agent.value), live: live.value, runtime: props.runtime, feed: terminalFeed,
  };
  const other = split.value && beside.value && besideProject.value && besideConnection.value ? {
    project: besideProject.value, chat: beside.value, agent: besideAgent.value,
    terminal: terminalForChat(beside.value, besideTerminalIds.get(beside.value.id) ?? readPreference("terminal." + beside.value.id) ?? undefined,
      besideAgent.value?.mode === "terminal" ? besideAgent.value.id : undefined),
    draft: draftFor(besideAgent.value), live: besideLive.value, ...besideConnection.value,
  } : undefined;
  return primarySlot.value === 0 ? [current, other] : [other, current];
});
const pageTitle = computed(() => {
  const chat = focusedChat.value;
  const activeAgent = chat === beside.value && split.value ? besideAgent.value : agent.value;
  return activeAgent?.mode === "protocol" && chat ? `${chat.title} | Lanehouse` : "Lanehouse";
});
watch(pageTitle, (title) => { document.title = title; }, { immediate: true });
const settingsOrigin = ref<HTMLButtonElement>();
const appVersion = ref<string>();
const updates = ref<Awaited<ReturnType<typeof props.runtime.releaseState>>>();
const savingUpdates = ref(false);
const updatesError = ref("");
const online = ref(navigator.onLine);
let releaseRead = 0;
async function refreshRelease(enabled?: boolean) {
  if (state.value.connection !== "live" || savingUpdates.value) return;
  if (enabled !== undefined) {
    savingUpdates.value = true;
    updatesError.value = "";
  }
  const read = ++releaseRead;
  const result = await props.runtime.releaseState(enabled);
  if (read === releaseRead && result) updates.value = result;
  if (enabled !== undefined) {
    savingUpdates.value = false;
    if (!result) updatesError.value = "Could not save the update setting.";
  }
}
watch(() => state.value.connection, (connection) => { if (connection === "live") void refreshRelease(); }, { immediate: true });
const refreshOnline = () => { online.value = navigator.onLine; if (online.value) void refreshRelease(); };
const releaseTimer = window.setInterval(() => void refreshRelease(), 30 * 60_000);
const signOutError = ref("");
// A new window each time, also while the last one still fades out: only then it takes the focus.
const settingsRun = ref(0);
function openSettings(event: MouseEvent) {
  settingsRun.value++;
  signOutError.value = "";
  updatesError.value = "";
  settingsOrigin.value = event.currentTarget as HTMLButtonElement;
  void props.runtime.appVersion().then((version) => { appVersion.value = version; });
}
function signOut() {
  void runAction(async () => {
    signOutError.value = "";
    try { await props.runtime.signOut(); }
    catch (error) { signOutError.value = error instanceof Error ? error.message : "Could not sign out."; }
  });
}
function closeSettings(restore = true) {
  const origin = settingsOrigin.value;
  settingsOrigin.value = undefined;
  if (!restore) return;
  void nextTick(() => {
    const visible = (button: HTMLButtonElement | undefined) => button?.getClientRects().length && !button.closest("[inert]");
    const target = visible(origin) ? origin : [...document.querySelectorAll<HTMLButtonElement>(".settings-gear")].find(visible);
    target?.focus({ preventScroll: true });
  });
}
watch(() => state.value.connection, (connection) => {
  if (connection === "signed-out" || connection === "storage-blocked") closeSettings(false);
});
const peekPanel = ref<InstanceType<typeof ChatsPeek>>();
const peekId = ref<string>();
const peekQuestionTarget = shallowRef<{ sessionId: string; agentId: string; kind: "question" | "approval" }>();
const peek = computed(() => peekId.value ? roster.value.chats.get(peekId.value) : undefined);
const visit = ref(0);
const besideVisit = ref(0);
const shownChats = computed(() => {
  if (form.value || chatDialog.value || newLane.value || showPalette.value || phoneCover.value || (phone.value && peek.value) || !focusedChat.value) return [];
  if (split.value && !onePane.value && selected.value && beside.value) return [selected.value.id, beside.value.id];
  return [focusedChat.value.id];
});
const { focused, support: notificationSupport, enabled: notificationsEnabled, toggle: toggleNotifications } =
  useChatNotifications(state, shownChats, ({ sessionId, agentId: targetAgent }) => {
    closePalette(false);
    selectedAgents.set(sessionId, targetAgent);
    if (selected.value?.id === sessionId) selectAgent(targetAgent, sessionId);
    openChat(sessionId);
  });
const peekAgentId = computed(() => peek.value?.agents.find(({ mode }) => mode === "protocol")?.id);
const peekSummary = shallowRef<ChatPeekView>();
const disconnectedRoomViews = new WeakSet<ChatView>();
watch(live, (ready) => { if (!ready && room.value?.chatView) disconnectedRoomViews.add(room.value.chatView); }, { flush: "sync" });
watch(besideLive, (ready) => {
  if (!ready && split.value && besideRoom.value?.chatView) disconnectedRoomViews.add(besideRoom.value.chatView);
}, { flush: "sync" });
const peekQuestionView = computed(() => {
  const view = viewForChat(peekId.value);
  if (live.value && view && !disconnectedRoomViews.has(view)) return view;
});
const peekApprovalSample = shallowRef<ChatView>();
const backgroundApprovalAgent = computed(() => {
  if (!live.value) return;
  return peek.value?.agents.find(({ id, mode, status }) =>
    id !== agent.value?.id && (!split.value || id !== besideAgent.value?.id) && mode === "protocol" && status.value === "waiting_approval");
});
const backgroundApprovals = computed(() => {
  const id = backgroundApprovalAgent.value?.id;
  if (id) return state.value.rows.flatMap((row) => row.entity === "request" &&
    row.value.agentId === id && row.value.kind === "approval" ? [row.value.id + ":" + row.value.revision] : []).join(",");
});
const peekApprovalView = computed(() => peekApprovalSample.value ?? peekQuestionView.value);
watch([() => backgroundApprovalAgent.value?.id, backgroundApprovals], (_, __, onCleanup) => {
  peekApprovalSample.value = undefined;
  const target = backgroundApprovalAgent.value;
  if (target) onCleanup(props.runtime.readChatPreview(
    { sessionId: target.sessionId, agentId: target.id }, (view) => { peekApprovalSample.value = view; },
  ));
});
watch([peekId, peekAgentId], ([sessionId, targetAgent], _, onCleanup) => {
  peekSummary.value = undefined;
  if (sessionId && targetAgent) {
    onCleanup(props.runtime.watchPeek({ sessionId, agentId: targetAgent }, (frame) => { peekSummary.value = frame; }));
  }
}, { flush: "sync" });
const panelWidth = ref(Math.min(640, Math.max(300, storedWidth("panel-width", 430))));
const sideRoomMinimum = computed(() => split.value && !splitExpanded.value ? splitMinimum : firstChatMinimum);
const listColumn = computed(() => showRail.value ? 52 : listWidth.value + 8);
const helperCover = computed(() => phone.value || frameWidth.value - listColumn.value < sideRoomMinimum.value + 300);
// The panel narrows, down to 300 px, to leave the chat its width, and a split both of its chats.
const sideColumn = computed(() => {
  if (phone.value) return "0px";
  if (!panelChat.value && (!helpers.value || helperCover.value)) return showTower.value ? `${sideWidth.value}px` : "0px";
  return `clamp(300px, 100vw - ${listColumn.value + sideRoomMinimum.value}px, ${panelWidth.value}px)`;
});
const entries = computed(() => paletteEntries(projects.value, hues.value, actionsForChat,
  state.value.chatProfiles, focusedProject.value,
  canCreateChat.value ? undefined : live.value ? "Wait for the current action to finish." : "Wait for the connection."));
type LeadChange = { projectId: string; sessionId: string | null; expectedSessionId: string | null };
const replacingLead = shallowRef<{ change: LeadChange; previous: string; next: string }>();
let paletteOrigin: HTMLElement | undefined;
let peekOrigin: HTMLElement | undefined;
let kept = readProjectHueStore() ?? {};
const hues = shallowRef(new Map<string, number>());

watch([projects, live], ([current, ready]) => {
  const { next, hues: visible } = stickyHues(kept, current.map(({ id }) => id), Date.now(), ready);
  kept = next ? commitProjectHues(next) : kept;
  hues.value = next ? stickyHues(kept, current.map(({ id }) => id), Date.now(), false).hues : visible;
}, { immediate: true });

watch(() => selected.value?.id, (id, previous) => {
  terminalId.value = id ? readPreference("terminal." + id) ?? undefined : undefined;
  agentId.value = id && route.value.kind !== "terminal" ? selectedAgents.get(id) : undefined;
  if (!id && previous && beside.value && !beside.value.closedAt && !roster.value.chats.has(previous) &&
      (route.value.kind === "terminal" || (route.value.kind === "chat" && route.value.id === previous))) {
    closeSplitRoom(primarySlot.value);
  }
}, { immediate: true });
watch(route, () => {
  if (route.value.kind !== "chat" || route.value.id !== writeTo.value) writeTo.value = undefined;
  closeChatDialog(false);
  newLane.value = undefined;
  form.value = undefined;
  expanded.value = false;
  flyer.value = false;
  if (phone.value) {
    tower.value = panel.value = false;
    closePeek(false);
  }
  if ((route.value.kind !== "chat" && route.value.kind !== "terminal") || selected.value?.id === besideId.value) {
    if (besideId.value && !phone.value) removePreference("split");
    besideId.value = undefined;
    splitExpanded.value = false;
    focusedSlot.value = primarySlot.value;
  }
  if (route.value.kind !== "chat" && route.value.kind !== "terminal") phoneBackId.value = undefined;
});
watch(autoFolded, (folded) => { if (!folded) flyer.value = false; });
watch(peek, (current) => { if (!current && peekId.value) closePeek(); });

function selectTerminal(id: string, sessionId = selected.value?.id) {
  if (!sessionId) return;
  writePreference("terminal." + sessionId, id);
  besideTerminalIds.set(sessionId, id);
  if (selected.value?.id === sessionId) {
    terminalId.value = id;
    if (route.value.kind === "terminal") navigate(chatRoute(sessionId));
  }
}

function openChat(id: string, showLead = true) {
  if (phone.value && selected.value && selected.value.id !== id) phoneBackId.value = selected.value.id;
  form.value = undefined;
  peekQuestionTarget.value = undefined;
  closePeek(false);
  const wasSplit = split.value;
  const placeBeside = wasSplit && (id === besideId.value ||
    (id !== selected.value?.id && focusedSlot.value === primarySlot.value));
  if (placeBeside) {
    besideId.value = id;
    besideVisit.value++;
    focusSplitRoom(besideSlot.value);
  } else {
    visit.value++;
    navigate(chatRoute(id));
    if (wasSplit) focusSplitRoom(primarySlot.value);
    else focusedSlot.value = primarySlot.value;
  }
  if (phone.value) tower.value = panel.value = false;
  const chat = roster.value.chats.get(id);
  if (showLead && chat && roster.value.projects.get(chat.projectId)?.leadChat?.id === id) {
    void nextTick(() => roomForChat(id)?.showLeadConversation());
  }
}

function focusSplitRoom(slot: RoomSlot) {
  focusedSlot.value = slot;
  void nextTick(() => roomRefs.value[slot]?.focusHeading());
}

// The chat the panel was about when the last press began: the press can move the focus of a split, and the panel with it.
let pressedPanel: string | undefined;
function notePaneFocus(event: Event) {
  if (event.type === "pointerdown") pressedPanel = panelChat.value?.id;
  if (!split.value || !(event.target instanceof Element)) return;
  const pane = event.target.closest<HTMLElement>("[data-chat-pane]")?.dataset.chatPane;
  if (pane !== "0" && pane !== "1") return;
  focusedSlot.value = pane === "0" ? 0 : 1;
}

function openBeside(id: string) {
  if (!canOpenBeside.value || !roster.value.chats.has(id)) return;
  if (split.value || id === selected.value?.id) {
    openChat(id);
    return;
  }
  closePeek(false);
  tower.value = panel.value = false;
  expanded.value = false;
  splitToRestore = undefined;
  besideId.value = id;
  besideVisit.value++;
  focusSplitRoom(besideSlot.value);
}

function closeSplitRoom(slot: RoomSlot, restoreFocus = true) {
  const other = besideId.value;
  if (!other) return;
  if (slot === primarySlot.value) {
    primarySlot.value = besideSlot.value;
    visit.value = besideVisit.value;
    navigate(chatRoute(other));
  }
  besideId.value = undefined;
  splitExpanded.value = false;
  if (!phone.value) removePreference("split");
  focusedSlot.value = primarySlot.value;
  if (restoreFocus) focusSplitRoom(primarySlot.value);
}

function moveToOtherPane() {
  focusSplitRoom(focusedSlot.value === 0 ? 1 : 0);
}

function toggleSplitExpand(slot: RoomSlot) {
  focusedSlot.value = slot;
  splitExpanded.value = !splitExpanded.value;
}

function navigateFromRoom(hash: string) {
  if (phoneBackChat.value && hash === chatRoute(phoneBackChat.value.id)) phoneBackId.value = undefined;
  navigate(hash);
}

function roomForChat(id?: string) {
  if (!id) return;
  if (selected.value?.id === id) return room.value;
  if (split.value && besideId.value === id) return besideRoom.value;
}

function viewForChat(id?: string) {
  const view = roomForChat(id)?.chatView;
  const targetAgent = selected.value?.id === id ? agent.value : besideAgent.value;
  if (view?.sessionId === id && view?.agentId === targetAgent?.id) return view;
}

function selectSession(id: string) {
  selectedAgents.delete(id);
  if (selected.value?.id === id) agentId.value = undefined;
  openChat(id);
}

function selectAgent(id?: string, session = focusedChat.value?.id) {
  if (!session) return;
  if (id) selectedAgents.set(session, id);
  else selectedAgents.delete(session);
  if (selected.value?.id === session) agentId.value = id;
  if (phone.value) tower.value = panel.value = false;
}

function openAgent(agent: Agent) {
  openChat(agent.sessionId);
  selectAgent(agent.id, agent.sessionId);
}

function toggleTower() {
  closePeek(false);
  tower.value = !tower.value;
  panel.value = expanded.value = false;
}

// Opening it leaves the focus where it is, such as in the message box. Closing it gives Changes the focus it held.
function togglePanel() {
  if (panelChat.value) return closePanel();
  if (!hasChanges(focusedChat.value) || form.value) return;
  closePeek(false);
  panel.value = true;
  tower.value = expanded.value = false;
}
// The press that brought an open panel to this side was for this side's changes, not to close them.
function pressChanges(pressed: boolean) {
  if (!pressed || !panelChat.value || panelChat.value.id === pressedPanel) togglePanel();
}
function closePanel() {
  const held = workPanel.value?.holdsFocus() ? panelChat.value?.id : undefined;
  panel.value = false;
  if (held) void nextTick(() => roomForChat(held)?.focusChanges());
}

function openHelpers(chatId: string | undefined, origin?: HTMLElement, entryId?: string, codex?: boolean) {
  if (!origin || !chatId) { helpers.value = undefined; return; }
  closePeek(false);
  panel.value = tower.value = expanded.value = false;
  helpers.value = { chatId, origin, entryId, codex };
}
function closeHelpers() {
  const origin = helpers.value?.origin;
  helpers.value = undefined;
  void nextTick(() => origin?.focus({ preventScroll: true }));
}
function readHelpers(id?: string, version?: number, stop?: boolean) {
  return roomForChat(helpers.value?.chatId)?.readHelpers(id, version, stop) ?? Promise.resolve(undefined);
}
watch([panel, tower, peekId, expanded, form], (panels) => { if (panels.some(Boolean)) helpers.value = undefined; });
watch([route, phone], () => { helpers.value = undefined; });
watch(openedChats, (ids) => { if (helpers.value && !ids.includes(helpers.value.chatId)) helpers.value = undefined; });

function openReview(path?: string, index?: number, pathKey?: string) {
  const room = roomForChat(panelChat.value?.id);
  if (!room) return;
  panel.value = false;
  room.openReview(path, index, pathKey);
}

function backFromReview(id?: string, path?: string, index?: number) {
  if (phone.value) {
    void nextTick(() => roomForChat(id)?.focusChanges());
    return;
  }
  panel.value = true;
  void nextTick(() => workPanel.value?.focusReview(path, index));
}

function toggleRail() {
  if (autoFolded.value) { flyer.value = !flyer.value; return; }
  collapsed.value = !collapsed.value;
  writePreference("rail", String(collapsed.value));
}

function setTheme(value: ThemeChoice) { theme.value = value; writeThemeChoice(value); }
function setPalette(value: PaletteChoice) { palette.value = value; writePaletteChoice(value); }

function openPeek(id: string, origin?: HTMLElement) {
  peekOrigin = origin;
  if (peekId.value === id) peekPanel.value?.focusClose();
  else peekId.value = id;
}

function closePeek(restore = true) {
  peekId.value = undefined;
  if (restore) void nextTick(() => (peekOrigin?.isConnected ? peekOrigin : list.value?.paletteButton)?.focus());
}

function openPeekChat(id: string, showLead = true) {
  const alreadyOpen = !!roomForChat(id);
  openChat(id, showLead);
  if (alreadyOpen) void nextTick(() => roomForChat(id)?.focusHeading());
}

function markUnread(chat: Chat) {
  const reply = chat.latestReply;
  if (!live.value || !reply?.seen) return;
  expectMove(chat.id);
  void runAction(async () => {
    check(await props.runtime.command({ op: "chat.set_read", args: {
      sessionId: chat.id, turnId: reply.turnId, seen: false, revision: reply.revision ?? 0,
    } }), "Could not mark the chat unread");
  });
}

function openPeekTerminal(id: string) {
  openChat(id);
  void nextTick(() => roomForChat(id)?.requestTerminal());
}

function actionsForChat(chat: Chat) {
  const project = roster.value.projects.get(chat.projectId);
  const view = viewForChat(chat.id);
  return project ? buildChatActionMenu(project, chat, {
    available: live.value && !busy.value,
    queued: view?.sessionId === chat.id && !!view.queue?.items.length,
    beside: canOpenBeside.value && chat.id !== selected.value?.id && !(split.value && chat.id === besideId.value),
  }) : [];
}

function chooseChatAction(id: string, action: ChatActionId) {
  const chat = roster.value.chats.get(id);
  const project = chat && roster.value.projects.get(chat.projectId);
  if (!chat || !project || !actionsForChat(chat).some((item) => item.id === action && !item.disabledReason)) return;
  if (action === "open-beside") {
    openBeside(id);
    return;
  }
  if (action === "mark-unread") {
    markUnread(chat);
    return;
  }
  if (action === "open-terminal") {
    openPeekTerminal(id);
    return;
  }
  if (action === "close") {
    askCloseChat(chat);
    return;
  }
  const current = project.lead;
  const expectedSessionId = current?.sessionId ?? null;
  const sessionId = action === "make-lead" ? id : null;
  const change = { projectId: project.id, sessionId, expectedSessionId };
  if (sessionId && current?.sessionId) {
    replacingLead.value = { change, previous: current.name, next: chat.title };
  } else saveLead(change);
}

function saveLead(change: LeadChange) {
  for (const id of [change.sessionId, change.expectedSessionId]) if (id) expectMove(id);
  void runAction(async () => {
    const receipt = await props.runtime.command({ op: "project.set_lead", args: change });
    if (receipt.status === "rejected" && receipt.code === "STALE_REQUEST") {
      problem.value = { message: "The project lead changed. Open the chat actions to try again." };
      return;
    }
    if (!check(receipt, "Could not change the project lead") && problem.value && receipt.detail) {
      problem.value.message = `Could not change the project lead. ${receipt.detail}`;
    }
    const project = roster.value.projects.get(change.projectId);
    if (receipt.status === "applied" && project) noteLeadChange(project.label, change.sessionId, change.expectedSessionId);
  });
}

// `dirty` is set after the server answers WORKTREE_DIRTY (the second confirm).
// Close… opens this dialog with `chat` set: it closes the chat, and removes its worktree only when `alsoRemove`
// is ticked, through the same worktree.remove and dirty confirm. The box starts unticked, so Close keeps the folder.
// `draft`: this tab holds an unsent message for the chat, which Close discards.
// `lane`: the worktree of a closed lane, from the lead's Lanes view; there is no chat to close.
type Closing = { chat?: Chat; worktree?: Worktree; dirty?: string; leads?: string; draft?: boolean; lane?: Lane };
const removingWorktree = shallowRef<Closing>();
const alsoRemove = ref(false);
// The control that opened the dialog gets focus back when it closes, if it is still there.
let closingOrigin: HTMLElement | undefined;
// When the origin is gone by then, such as an item of the row's right-click menu: the chat's row, else its room's
// actions button.
let closingChatId: string | undefined;

// The same dialog and worktree.remove, with no chat: the lane is already closed, so the request carries no
// sessionId. The server's guards stay the only check that the folder is free.
function askRemoveLaneWorktree(laneId: string) {
  const closed = project.value?.closedLanes.find(({ lane }) => lane.id === laneId);
  if (!closed?.worktree || closed.inUse || !canRemoveWorktree(closed.worktree)) return;
  closingOrigin = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  closingChatId = undefined;
  removingWorktree.value = { worktree: closed.worktree, lane: closed.lane };
}

// A menu item leaves with its menu, so the button that opened the menu stands for it.
function openedFrom() {
  const active = document.activeElement;
  const button = active?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
  return (button ? document.getElementById(button) : undefined) ?? (active instanceof HTMLElement && active !== document.body ? active : undefined);
}

function askCloseChat(chat: Chat) {
  const project = roster.value.projects.get(chat.projectId);
  const agentId = chat.agents.find(({ mode }) => mode === "protocol")?.id;
  const worktree = canRemoveWorktree(chat.worktreeRow) ? chat.worktreeRow : undefined;
  const leads = project?.lead?.sessionId === chat.id ? project.label : undefined;
  const draft = !!agentId && !!(drafts.get(agentId)?.value.text ?? loadDraftText(agentId)).trim();
  if (!closesWithTerminal(chat) && !runningTerminals(chat).length && !worktree && !leads && !draft) {
    closeChat(chat, false);
    return;
  }
  closingOrigin = openedFrom();
  closingChatId = chat.id;
  alsoRemove.value = !!chat.lane && !!worktree && !roster.value.worktreeInUse(worktree.checkout ?? worktree.root, chat.id);
  removingWorktree.value = { chat, worktree, leads, draft };
}

// On a phone the list is in the page but hidden while a chat is open, and a hidden row cannot take the focus.
const listShown = () => !phone.value || phoneList.value;

function restoreClosingFocus(event: Event) {
  const chat = closingChatId ? roster.value.chats.get(closingChatId) : undefined;
  const origin = closingOrigin?.isConnected ? closingOrigin : chat && (
    (listShown() ? document.querySelector<HTMLElement>(`[data-chat-row="${chat.id}"]`) : undefined) ??
    document.querySelector<HTMLElement>(`.room-header [aria-label="Actions for ${CSS.escape(chat.title)}"]`));
  closingOrigin = closingChatId = undefined;
  if (!origin) return;
  event.preventDefault();
  origin.focus({ preventScroll: true });
}

// A closed chat that was open leaves the room for the list, not "This chat is closed or no longer exists". The route, not the
// roster: the roster drops the chat before the close receipt arrives.
function leaveClosedChat(sessionId?: string) {
  if (!sessionId) return;
  if (sessionId === besideId.value) closeSplitRoom(besideSlot.value);
  else if (route.value.kind === "chat" && route.value.id === sessionId) {
    if (beside.value) closeSplitRoom(primarySlot.value);
    else navigate(leaveRoute.value);
  }
}

// Closing a chat takes its row, and the focus with it. The keyboard goes on from the next row, else the one before,
// else Home; on a phone with a chat open, from that chat's title. A room that takes the focus itself, such as the other
// side of a split, keeps it.
function rowAfter(id: string) {
  // The sidebar's: a project's page shows the same rows again.
  const rows = [...document.querySelectorAll<HTMLElement>(".list [data-chat-row]")];
  const index = rows.findIndex((row) => row.dataset.chatRow === id);
  return (index < 0 ? undefined : rows[index + 1] ?? rows[index - 1])?.dataset.chatRow;
}
async function focusAfterClose(id: string, next?: string) {
  if (!await until(() => !roster.value.chats.has(id), CLOSED_ROW_MS)) return;
  await nextTick();
  if (document.activeElement && document.activeElement !== document.body) return;
  if (!listShown() && room.value) return room.value.focusHeading();
  (document.querySelector<HTMLElement>(`[data-chat-row="${next}"]`) ?? document.querySelector<HTMLElement>("[data-home-link]"))?.focus();
}

function confirmCloseDialog() {
  if (removingWorktree.value?.worktree && alsoRemove.value) confirmRemoveWorktree();
  else closeChat();
}

function closeChat(chat = removingWorktree.value?.chat, stopShell = true) {
  if (!chat || !live.value || busy.value) return;
  removingWorktree.value = undefined;
  const next = rowAfter(chat.id);
  expectMove(chat.id);
  void runAction(async () => {
    if (stopShell && !await stopBeforeClose(chat)) return;
    const receipt = await props.runtime.command({ op: "session.close", args: { sessionId: chat.id } });
    if (receipt.status === "rejected" && receipt.code === "SESSION_BUSY") {
      problem.value = { code: receipt.code, message: "The chat is still busy: a reply, a request, queued messages or its terminal. Try Close again when it is idle." };
      return;
    }
    if (check(receipt, "Could not close the chat")) {
      leaveClosedChat(chat.id);
      void focusAfterClose(chat.id, next);
    }
  });
}

// Close waits for the chat's terminal to exit before closing the session or removing its folder.
const TERMINAL_STOP_MS = 10_000;
const CLOSED_ROW_MS = 5_000;
const runningTerminals = (chat: Chat) => roster.value.chats.get(chat.id)?.terminals.filter(({ lifecycle }) => lifecycle !== "exited") ?? [];
async function stopBeforeClose(chat: Chat) {
  const codex = chat.lane?.provider === "terminal";
  const running = () => runningTerminals(chat);
  for (const { agentId, id: terminalId, holderEpoch } of running()) {
    const receipt = await props.runtime.command(agentId
      ? { op: "agent.stop", args: { agentId, generation: holderEpoch } }
      : { op: "terminal.stop", args: { terminalId, holderEpoch } });
    if (!check(receipt, codex ? "Could not stop Codex" : "Could not stop the terminal")) return false;
  }
  if (await until(() => !running().length, TERMINAL_STOP_MS)) return true;
  problem.value = { message: `${codex ? "Codex" : "The terminal"} did not stop in time. Try Close again.` };
  return false;
}

// Resolves true once `ready()` holds on the roster, or with its value after `ms`.
function until(ready: () => boolean, ms: number) {
  return new Promise<boolean>((resolve) => {
    if (ready()) return resolve(true);
    const timer = setTimeout(() => { stop(); resolve(ready()); }, ms);
    const stop = watch(roster, () => {
      if (!ready()) return;
      clearTimeout(timer);
      stop();
      resolve(true);
    });
  });
}

function confirmRemoveWorktree() {
  const pending = removingWorktree.value;
  const worktree = pending?.worktree;
  if (!pending || !worktree || !live.value || busy.value) return;
  const force = pending.dirty !== undefined ? true : undefined;
  const next = pending.chat && rowAfter(pending.chat.id);
  if (pending.chat) expectMove(pending.chat.id);
  removingWorktree.value = undefined;
  void runAction(async () => {
    if (pending.chat && !await stopBeforeClose(pending.chat)) return;
    const receipt = await props.runtime.removeWorktree(worktree.id, force, pending.chat?.id);
    if (pending.chat && receipt.status === "rejected" && receipt.code === "NOT_FOUND") {
      problem.value = { code: receipt.code, message: "This chat was already closed. Its worktree was not removed." };
      return;
    }
    if (receipt.status === "rejected" && receipt.code === "WORKTREE_DIRTY" && !force) {
      removingWorktree.value = { ...pending, dirty: receipt.detail ?? "Some files are changed or untracked" };
      return;
    }
    if (receipt.status === "rejected" && receipt.code === "SESSION_BUSY") {
      problem.value = { code: receipt.code, message: pending.chat
        ? "The worktree was not removed: another open chat uses this folder, or this chat is busy. If this chat is idle, Close without Also remove its worktree closes it; a reply, a request or queued messages must finish or be cleared first."
        : "The worktree was not removed: a chat is open in this folder. Close it first, then remove the worktree." };
      return;
    }
    if (receipt.status === "rejected" && receipt.code === "WORKTREE_FAILED") {
      problem.value = { code: receipt.code, detail: receipt.detail, message: "Could not remove the worktree." };
      return;
    }
    // Removed, with a warning from Lanehouse's git (a link found afterwards).
    if (receipt.status === "applied" && receipt.detail) problem.value = { detail: receipt.detail, message: "The worktree was removed, with a warning." };
    if (check(receipt, "Could not remove the worktree")) {
      leaveClosedChat(pending.chat?.id ?? receipt.result?.sessionId);
      if (pending.chat) void focusAfterClose(pending.chat.id, next);
    }
  });
}

function confirmLeadReplacement() {
  if (!replacingLead.value || !live.value || busy.value) return;
  const { change } = replacingLead.value;
  replacingLead.value = undefined;
  saveLead(change);
}

function openRequest(sessionId: string, targetAgent: string, kind: "question" | "approval") {
  selectedAgents.set(sessionId, targetAgent);
  if (selected.value?.id === sessionId) selectAgent(targetAgent, sessionId);
  openChat(sessionId);
  peekQuestionTarget.value = { sessionId, agentId: targetAgent, kind };
}

function answer(chat: Chat) {
  const request = pendingRequest(chat);
  if (request?.agentId) openRequest(chat.id, request.agentId, request.kind);
  else openChat(chat.id);
}

function goHome() {
  form.value = undefined;
  navigate(sessionsRoute);
}

function togglePalette(origin?: HTMLElement) {
  if (showPalette.value) { closePalette(); return; }
  const focused = document.activeElement as HTMLElement | null;
  const settingsOpener = settingsOrigin.value;
  if (settingsOpener) closeSettings(false);
  const returnFocus = settingsOpener ? list.value?.paletteButton ?? settingsOpener : focused;
  paletteOrigin = origin ?? (returnFocus === document.body ? undefined : returnFocus) ?? list.value?.paletteButton;
  if (settingsOpener) void nextTick(() => { showPalette.value = true; });
  else showPalette.value = true;
}

function closePalette(restore = true) {
  showPalette.value = false;
  if (restore) void nextTick(() => (paletteOrigin?.isConnected ? paletteOrigin : list.value?.paletteButton)?.focus());
}

function chooseEntry(entry: PaletteEntry, asPeek: boolean) {
  // A greyed entry still reports a click.
  if (entry.disabledReason) return;
  const { target, peek } = entry;
  // With no project yet a new chat opens its dialog, which takes the focus itself.
  closePalette(!asPeek && target.kind !== "new-lane" && (target.kind !== "new-chat" || !!currentFolder.value));
  if (asPeek && peek) {
    const origin = paletteOrigin;
    // Release the modal focus scope before Peek focuses its close button.
    void nextTick(() => openPeek(peek, origin));
    return;
  }
  if (target.kind === "action") {
    if (target.action === "home") goHome();
    else if (target.action === "shell" || target.action === "terminal") void showForm(target.action);
    else {
      const dark = theme.value === "dark" || (theme.value === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
      setTheme(dark ? "light" : "dark");
    }
  } else if (target.kind === "new-lane") openNewLane(target.id, paletteOrigin);
  else if (target.kind === "new-chat") chooseNew({ profile: target.profile });
  else if (target.kind === "chat-action") chooseChatAction(target.id, target.action);
  else if (target.kind === "chat") openChat(target.id);
  else navigate(projectRoute(target.id));
}

function onKey(event: KeyboardEvent) {
  const { key: pressed } = event;
  if (chatDialog.value || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
  // A confirm dialog owns the keyboard: no palette, and its Escape must not also close Peek.
  if (removingWorktree.value || replacingLead.value || newLane.value || mergeWindow.value) return;
  const command = pressed.toLowerCase() === "k" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  if (command && !event.repeat && (showPalette.value || shortcutAvailable(event))) {
    event.preventDefault();
    togglePalette();
  } else if (settingsOrigin.value) return;
  else if (!showPalette.value && panelShortcut(event)) togglePanel();
  else if (pressed === "Escape" && shortcutAvailable(event)) {
    if (peek.value) closePeek();
    else if (flyer.value) { flyer.value = false; }
    else if (helpers.value && !showPalette.value && !(event.target as Element | null)?.closest?.("dialog, [role=dialog], [role=alertdialog]")) closeHelpers();
  }
}

function onViewport() {
  // A window that becomes a phone's never has its chat covered by something nobody opened there.
  if (phoneQuery.matches !== phone.value) tower.value = panel.value = false;
  if (phoneQuery.matches && split.value) {
    const closePrimary = focusedSlot.value === besideSlot.value;
    phoneBackId.value = closePrimary ? selected.value?.id : besideId.value;
    splitToRestore = splitPreference();
    phone.value = true;
    closeSplitRoom(closePrimary ? primarySlot.value : besideSlot.value, false);
  }
  phone.value = phoneQuery.matches;
  narrow.value = foldQuery.matches;
  if (phone.value) flyer.value = false;
  else phoneBackId.value = undefined;
}

const refreshRequests = () => props.runtime.refreshRequests();
onMounted(() => {
  for (const event of ["online", "offline"]) window.addEventListener(event, refreshOnline);
  window.addEventListener("focus", refreshRequests);
  phoneQuery.addEventListener("change", onViewport);
  foldQuery.addEventListener("change", onViewport);
  window.addEventListener("keydown", onKey);
});
onUnmounted(() => {
  window.clearInterval(releaseTimer);
  for (const event of ["online", "offline"]) window.removeEventListener(event, refreshOnline);
  window.removeEventListener("focus", refreshRequests);
  phoneQuery.removeEventListener("change", onViewport);
  foldQuery.removeEventListener("change", onViewport);
  window.removeEventListener("keydown", onKey);
  unsubscribe();
  for (const draft of drafts.values()) draft.stop();
  terminalFeed.dispose();
  props.runtime.stop();
  document.title = "Lanehouse";
});
</script>

<template>
  <p class="sr-only" role="status" data-connection-announcement>{{ statusLabel[state.connection] }}</p>
  <div v-if="state.connection === 'signed-out' || state.connection === 'storage-blocked'"
    class="chats-shell recovery-shell" :data-chats-theme="theme" :data-chats-palette="palette">
    <main class="recovery">
      <a class="wordmark" :href="routeHref(sessionsRoute)"><BrandMark />Lanehouse</a>
      <h1>Open Lanehouse</h1>
      <p v-if="state.connection === 'storage-blocked'">
        This browser cannot keep its sign-in. Enable site storage for this address, then follow the sign-in instructions.
      </p>
      <p class="connection" aria-hidden="true" :data-connection="state.connection">{{ statusLabel[state.connection] }}</p>
      <p class="recovery-aside"><a :href="BROWSER_SIGNED_OUT_PATH">Open sign-in instructions</a></p>
    </main>
  </div>

  <div v-else class="chats-shell" :data-chats-theme="theme" :data-chats-palette="palette">
    <div v-if="offline || mustReload" class="launch-notice">
      <TriangleAlert :size="16" aria-hidden="true" />
      <p class="connection" aria-hidden="true" :data-connection="state.connection">{{ statusLabel[state.connection] }}</p>
      <button v-if="mustReload" type="button" class="shell-ghost" @click="props.runtime.reloadPage()">Reload page</button>
    </div>

    <div v-if="state.pathFallback && !pathNoticeDismissed" class="launch-notice">
      <TriangleAlert :size="16" :stroke-width="1.75" aria-hidden="true" />
      <p role="status">Lanehouse could not read your login shell PATH, so tools your shell adds may be missing. Starting Lanehouse from a terminal avoids this.</p>
      <button type="button" class="text-button shell-ghost" @click="pathNoticeDismissed = true">Dismiss</button>
    </div>

    <CliCompatibilityNotice :notices="state.cliNotices" :release="online ? updates?.release : undefined" />

    <div v-if="holderOff || active?.lifecycle === 'unknown'" class="launch-notice service-notice" role="status">
      <TriangleAlert :size="16" aria-hidden="true" />
      <div>
        <p v-if="holderOff" class="runtime-chip" :title="problem?.message">Holder off<span> · {{ problem?.message }}</span></p>
        <p v-if="active?.lifecycle === 'unknown'" class="runtime-chip" title="This terminal is unavailable">Terminal unknown<span> · This terminal is unavailable</span></p>
      </div>
    </div>

    <main class="chats-view" :class="{ 'with-rail': showRail, 'phone-list': phoneList }"
      :data-chats-theme="theme" :data-chats-palette="palette" :data-live="live"
      :style="{ '--list-width': `${expanded ? 0 : showRail ? 52 : listWidth}px`, '--side-width': sideColumn, '--list-grip': showRail || expanded ? '0px' : 'var(--chats-space-8)' }">
      <p v-if="connecting" class="connection transient-connection" aria-hidden="true" :data-connection="state.connection"
        :style="{ '--action-error-height': `${phone && peek ? 0 : actionErrorHeight}px` }">
        {{ statusLabel[state.connection] }}
      </p>
      <ChatsRail v-if="showRail" :projects="projects" :needs="needs" :at-home="onHome" :hues="hues" :active="project?.id"
        :folded="autoFolded" :flyout="flyer" @toggle="toggleRail" @home="goHome" @select="(id) => navigate(projectRoute(id))">
        <button v-if="!flyer" class="icon-button settings-gear" type="button" aria-label="Settings" title="Settings" aria-haspopup="dialog" @click="openSettings">
          <Settings :size="16" aria-hidden="true" />
        </button>
      </ChatsRail>
      <ChatsList v-if="!expanded && (!showRail || flyer)" ref="list" v-model:query="query"
        :projects="projects" :needs="needs" :at-home="onHome && !phoneList" :hues="hues" :selected="focusedChat?.id" :opened="openedChats"
        :active="route.kind === 'project' ? route.id : undefined" :guard="listGuard" @select="(id) => navigate(projectRoute(id))"
        :signed-out-chats="[room?.signedOutChat, split ? besideRoom?.signedOutChat : undefined]"
        :activity="activity" :read-activity-now="readActivityNow"
        :flyout="flyer" :inert="phone && !!peek"
        :can-create="canCreateChat" :opening-chat="creatingChat" :loading="!live && !projects.length" :actions="actionsForChat"
        :profiles="state.chatProfiles ?? noProfiles" :project="project?.label" :lane-projects="laneProjects" :leadless-project="leadlessProject" @create="chooseNew" @palette="togglePalette" @collapse="toggleRail" @home="goHome"
        @open-chat="openChat" @peek="openPeek" @action="chooseChatAction">
        <p v-if="phoneList && problem && !chatDialog" class="action-error" role="alert">{{ problem.message }}</p>
        <template #settings>
          <button class="icon-button settings-gear" type="button" aria-label="Settings" title="Settings" aria-haspopup="dialog" @click="openSettings">
            <Settings :size="16" aria-hidden="true" />
          </button>
        </template>
      </ChatsList>
      <SettingsDialog :key="settingsRun" :open="!!settingsOrigin" :theme="theme" :palette="palette" :notification-support="notificationSupport"
        :app-version="appVersion"
        :updates-enabled="updates?.enabled" :updates-disabled="!live || savingUpdates" :updates-error="updatesError" @updates="refreshRelease"
        :notifications="notificationsEnabled" :connection="statusLabel[state.connection]" :sign-out-disabled="!live || busy" :sign-out-error="signOutError" :reload="mustReload"
        @dismiss="closeSettings()" @theme="setTheme" @palette="setPalette" @notifications="toggleNotifications"
        @reload="props.runtime.reloadPage()" @sign-out="signOut" />
      <PanelGrip v-if="!showRail && !expanded" class="list-grip" label="Resize projects" :value="listWidth" :min="200" :max="360" :initial="272"
        @resize="(width) => { listWidth = width; writePreference('projects-width', String(width)); }" />

      <section ref="roomElement" class="main" :class="{ 'chat-split': split && !form, 'one-chat-pane': onePane && !form }"
        :style="split && !onePane ? { '--first-chat-width': `${firstWidth}px` } : undefined" :inert="phone && !!peek"
        :role="split ? 'group' : undefined" :aria-label="split ? 'Two chats side by side' : onHome ? 'Home' : 'Chat'"
        @pointerdown.capture="notePaneFocus" @focusin="notePaneFocus">
        <div v-if="problem && !chatDialog && !phoneList" ref="actionErrorElement" class="action-error">
          <p role="alert">{{ problem.message }}</p>
          <details v-if="problem.code"><summary>Technical details</summary><code>{{ problem.code }}</code><p v-if="problem.detail" class="detail">{{ problem.detail }}</p></details>
        </div>
        <form v-if="form" class="new-session" @submit.prevent="createTerminalSession">
          <button class="phone-back" :aria-label="route.kind === 'list' ? 'Projects' : 'Back'" :title="route.kind === 'list' ? 'Projects' : 'Back'" type="button" @click="form = undefined">
            <ChevronLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
          </button>
          <h2>{{ TERMINAL_ACTION_LABELS[form] }}</h2>
          <label for="project-root">Project folder</label>
          <input id="project-root" ref="projectInput" v-model="projectRoot" required maxlength="1024" placeholder="/path/to/project" autocomplete="off" spellcheck="false">
          <template v-if="form === 'shell'">
            <label for="session-title">Session title <span class="muted">(optional)</span></label>
            <input id="session-title" v-model="title" maxlength="128" autocomplete="off">
          </template>
          <div class="header-actions">
            <button class="solid" type="submit" :disabled="!live || busy">{{ form === 'shell' ? 'Open shell' : 'Open Claude terminal' }}</button>
            <button class="chats-ghost" type="button" :disabled="busy" @click="form = undefined; problem = undefined">Cancel</button>
          </div>
        </form>
        <SplitChatLayout v-if="project" :split="split" :primary-slot="primarySlot" :width="roomWidth"
          :first-width="firstWidth" :max-first-width="maxFirstWidth" :one-pane="onePane" @resize="splitRatio = $event" v-slot="{ index }">
          <template v-for="pane in [roomPanes[index]]" :key="index">
            <ChatRoom v-if="pane" :ref="setRoomRef[index]" v-bind="pane"
              :lanes-requested="route.kind === 'chat' && route.id === pane.chat?.id && route.lanes"
              :question-target="peekQuestionTarget" @handled-question-target="peekQuestionTarget = undefined"
              :write-to="writeTo" @handled-write-to="writeTo = undefined"
              :activity="index === primarySlot ? agentActivity : state.activity?.find(({ agentId }) => agentId === pane.agent?.id)"
              :busy="busy" :hue="hues.get(pane.project.id)" :tower="tower && (!split || focusedSlot === index)"
              :expanded="expanded" :phone-tower="phoneCover || (helperCover && !!helpers && helpers.chatId === pane.chat?.id)" :phone="phone" :changes="changes" :panel="!!panelChat && panelChat.id === pane.chat?.id" :phone-back-chat="phoneBackChat"
              :visible="!form && (!onePane || focusedSlot === index)" :viewing="focused && !!pane.chat && shownChats.includes(pane.chat.id)"
              :visit="index === primarySlot ? visit : besideVisit" :pane-focused="!split || focusedSlot === index"
              :split="split" :pane-index="index" :id-suffix="split && index === 1 ? '-beside' : undefined"
              :split-back="split && narrowSplit && !splitExpanded ? roomPanes[index === 0 ? 1 : 0]?.chat?.title : undefined"
              :split-expand="split && (!narrowSplit || splitExpanded) ? (splitExpanded ? 'restore' : 'expand') : undefined"
              :actions="actionsForChat" :profiles="state.chatProfiles ?? noProfiles" :activities="activity" :read-activity-now="readActivityNow"
              :push-label="pushLabel" @push="openPush"
              :details-docked="detailsDocked" :helper-chat-id="helpers?.chatId" :tasks-ready="!!state.marks" @update:details-docked="setDetailsDocked"
              @helpers="(origin, id) => openHelpers(pane.chat?.id, origin, id, pane.agent?.profile === 'codex-chat')"
              @navigate="navigateFromRoom" @open-chat="openChat" @answer="answer" @open-agent="openAgent" @peek="openPeek" @select-terminal="selectTerminal($event, pane.chat?.id)"
              @toggle-tower="toggleTower" @toggle-panel="pressChanges" @close-pane="closeSplitRoom(index)"
              @review-back="(path, ordinal) => backFromReview(pane.chat?.id, path, ordinal)"
              @focus-other="moveToOtherPane" @toggle-split-expand="toggleSplitExpand(index)"
              @toggle-expand="expanded = !expanded" @stop-terminal="stopTerminal"
              @action="chooseChatAction" @remove-lane-worktree="askRemoveLaneWorktree"
              @close-legacy="pane.chat && closeChat(pane.chat, false)"
              @open-terminal="(signIn) => pane.chat && runAction(() => openTerminal(pane.chat!.id, signIn))">
              <template #new-session>
                <button v-if="!pane.project.chats.length" class="solid" type="button"
                  aria-haspopup="dialog" :disabled="!canCreateChat && !creatingChat" :aria-disabled="creatingChat || undefined"
                  @click="newChat($event.currentTarget as HTMLElement)">New chat</button>
              </template>
            </ChatRoom>
            <HelperDetailsPanel v-if="helperCover && helpers && helpers.chatId === pane?.chat?.id && (!onePane || focusedSlot === index)"
              class="helper-cover" :data-chat-pane="split ? index : undefined" :selection="helpers" :read="readHelpers" :hidden-commands="roomForChat(helpers.chatId)?.helperRows?.hiddenCommands" @close="closeHelpers" />
          </template>
        </SplitChatLayout>
        <div v-else-if="!form && !onHome" class="room-empty">
          <p v-if="!live || pending">Loading chat…</p>
          <template v-else>
            <p>{{ route.kind === 'project' ? 'This project is unavailable.' : 'This chat is closed or no longer exists.' }}</p>
            <a class="chats-ghost" :href="routeHref(leaveRoute)" @click.prevent="navigate(leaveRoute)">Back to projects</a>
          </template>
        </div>
        <HomeView v-else-if="onHome" :guard="homeGuard" :chats="[...roster.chats.values()]" :available="live" :activity="activity" :read-activity-now="readActivityNow"
          :push-label="pushLabel" @push="openPush" @open="openChat" @answer="answer" @list="navigate(listRoute)">
          <template #empty>
            <div class="room-empty home-empty">
              <template v-if="live && missingAgents.length">
                <p>Install Claude Code or Codex to start a chat.</p>
                <div class="home-install">
                  <a v-for="profile in missingAgents" :key="profile.id" :href="agentInstallLink(profile)" target="_blank" rel="noreferrer">
                    {{ agentInstallLabel(profile) }}
                  </a>
                </div>
                <p class="home-install-note">If it does not appear after you install it, restart Lanehouse.</p>
              </template>
              <template v-else-if="live"><h1 class="home-hello">Start a project</h1><p>Work with one agent, or let a lead run several for you.</p></template>
              <p v-else>Loading chats…</p>
              <div v-if="live" class="home-start">
                <button class="solid" type="button" aria-haspopup="dialog" :disabled="!canCreateChat"
                  @click="newProject($event.currentTarget as HTMLElement)">New project</button>
                <button class="chats-ghost" type="button" aria-haspopup="dialog" :disabled="!canCreateChat"
                  @click="newChat($event.currentTarget as HTMLElement)">Start a new chat</button>
              </div>
            </div>
          </template>
        </HomeView>
        <ChatsTower v-if="!form && phoneTower && project && !peek" :project="project" :chat="selected" :agent-id="agent?.id"
          @select-chat="selectSession" @select-agent="selectAgent" @close="tower = false" />
        <WorkPanel v-if="phone && panelChat && !peek" ref="workPanel" :chat="panelChat" :changes="changes" :live="live"
          :push-label="pushLabel(panelChat)" :merge-number="mergeableRequest(panelChat)?.number" :merging="openingMerge"
          @merge="openMerge" @push="openPush" @close="closePanel" @review="openReview" />
      </section>

      <ChatsPeek v-if="peek" :key="peek.id" ref="peekPanel" :chat="peek" :available="live"
        :activity="activity.get(peek.id)" :read-activity-now="readActivityNow"
        :welcomed="state.chatProfiles !== undefined"
        :loading="state.connection === 'connecting' || state.connection === 'reconnecting'"
        :question-view="peekQuestionView" :approval-view="peekApprovalView" :summary="peekSummary"
        :beside="canOpenBeside && !roomForChat(peek.id)" @open-beside="openBeside(peek.id)"
        @close="closePeek()" @leave="phone || closePeek(false)" @open="openPeekChat(peek.id)"
        @open-question="openRequest(peek.id, $event, 'question')"
        @open-approval="openRequest(peek.id, $event, 'approval')" />
      <div v-if="(panelChat || (helpers && !helperCover)) && !phone" class="side-surface">
        <PanelGrip class="side-grip" :label="helpers ? 'Resize helper details' : 'Resize changes'" :value="panelWidth" :min="300" :max="640" :initial="430" reverse
          @resize="(width) => { panelWidth = width; writePreference('panel-width', String(width)); }" />
        <HelperDetailsPanel v-if="helpers" :key="helpers.chatId" :selection="helpers" :read="readHelpers" :hidden-commands="roomForChat(helpers.chatId)?.helperRows?.hiddenCommands" @close="closeHelpers" />
        <WorkPanel v-else-if="panelChat" ref="workPanel" :named="split" :chat="panelChat" :changes="changes" :live="live"
          :push-label="pushLabel(panelChat)" :merge-number="mergeableRequest(panelChat)?.number" :merging="openingMerge"
          @merge="openMerge" @push="openPush" @close="closePanel" @review="openReview" />
      </div>
      <div v-else-if="showTower && focusedProject" class="side-surface">
        <PanelGrip class="side-grip" label="Resize sessions" :value="sideWidth" :min="192" :max="440" :initial="248" reverse
          @resize="(width) => { sideWidth = width; writePreference('sessions-width', String(width)); }" />
        <ChatsTower :project="focusedProject" :chat="focusedChat" :agent-id="focusedChat === beside ? besideAgent?.id : agent?.id"
          @select-chat="selectSession" @select-agent="selectAgent" @close="tower = false" />
      </div>

      <NewLaneDialog v-if="newLane && newLaneProject" :project="newLaneProject" :card="newLane.card" :runtime="props.runtime"
        :profiles="state.chatProfiles ?? []" :lead-models="viewForChat(newLaneProject.leadChat?.id)?.availableModels" :live="live" @dismiss="closeNewLane()" @starting="openStartedLane(newLane.card, $event)" />
      <PushDialog v-if="pushActive" :preview="pushActive.preview" :refusal="pushActive.refusal" :live="live" :run="runPush"
        :existing="openLaneRequest(roster.chats.get(pushActive.chatId)?.lane?.id)"
        :cancel="() => activePushPreview && props.runtime.cancelWorktreePush(activePushPreview)" @dismiss="closePush()" @review="reviewPush()" />
      <MergeDialog v-if="mergeWindow" :initial="mergeWindow.outcome" :host="mergeWindow.host" :live="live" :run="runMerge" @dismiss="closeMerge" />
      <ChatsPalette v-if="showPalette" :entries="entries" @dismiss="closePalette()" @choose="chooseEntry" />
      <AlertDialogRoot v-if="replacingLead" open @update:open="(open) => { if (!open) replacingLead = undefined; }">
        <AlertDialogOverlay class="lead-confirm-backdrop" />
        <AlertDialogContent class="chats-popover lead-confirm">
          <AlertDialogTitle>Replace project lead?</AlertDialogTitle>
          <AlertDialogDescription>
            Make {{ replacingLead.next }} the project lead? {{ replacingLead.previous }} will stay in the project as a regular chat.
          </AlertDialogDescription>
          <div class="header-actions">
            <AlertDialogCancel class="chats-ghost">Cancel</AlertDialogCancel>
            <button class="solid" type="button" :disabled="!live || busy" @click="confirmLeadReplacement">
              Replace lead
            </button>
          </div>
        </AlertDialogContent>
      </AlertDialogRoot>
      <AlertDialogRoot v-if="removingWorktree" open @update:open="(open) => { if (!open) removingWorktree = undefined; }">
        <AlertDialogOverlay class="lead-confirm-backdrop" />
        <AlertDialogContent class="chats-popover lead-confirm worktree-confirm" @close-auto-focus="restoreClosingFocus"
          :data-remove-worktree-confirm="removingWorktree.chat ? undefined : ''" :data-close-chat-confirm="removingWorktree.chat ? '' : undefined">
          <template v-if="removingWorktree.dirty === undefined && removingWorktree.chat">
            <AlertDialogTitle>Close {{ removingWorktree.chat.title }}?</AlertDialogTitle>
            <AlertDialogDescription>
              <template v-if="runningTerminals(removingWorktree.chat).length">Its terminal stops, and anything still running in it. </template>
              <template v-if="removingWorktree.chat.lane || !closesWithTerminal(removingWorktree.chat)">The chat leaves the list and its agent stops.</template>
              <template v-else>It leaves the list.</template>
              Lanehouse cannot reopen it.
            </AlertDialogDescription>
            <p v-if="removingWorktree.draft" class="close-confirm-lead" data-close-draft>Your unsent message will be discarded.</p>
            <p v-if="removingWorktree.leads" class="close-confirm-lead">{{ removingWorktree.leads }} will have no project lead.</p>
            <template v-if="removingWorktree.worktree">
              <label class="close-confirm-remove">
                <input v-model="alsoRemove" type="checkbox" data-also-remove-worktree>
                <span>Also remove its worktree</span>
              </label>
              <p v-if="alsoRemove" class="close-confirm-note">
                {{ removingWorktree.worktree.state === 'missing'
                  ? 'The folder is already gone. Lanehouse will forget it.'
                  : 'This deletes the folder. Files git ignores are deleted too, such as local env files, databases and build output. The branch and its commits stay in the repository. If there are changes that are not committed, you are asked again first.' }}
              </p>
              <dl class="worktree-confirm-facts">
                <dt>Folder</dt><dd><code>{{ removingWorktree.worktree.checkout }}</code></dd>
                <dt>Branch</dt><dd><code>{{ removingWorktree.worktree.branch }}</code></dd>
              </dl>
            </template>
          </template>
          <template v-else-if="removingWorktree.dirty === undefined && removingWorktree.worktree">
            <AlertDialogTitle>Remove worktree?</AlertDialogTitle>
            <AlertDialogDescription>
              The lane is already closed.
              {{ removingWorktree.worktree.state === 'missing'
                ? 'Its folder is already gone. Lanehouse will forget it.'
                : 'This deletes its folder. Files git ignores are deleted too, such as local env files, databases and build output. The branch and its commits stay in the repository.' }}
            </AlertDialogDescription>
            <dl class="worktree-confirm-facts">
              <dt>Folder</dt><dd><code>{{ removingWorktree.worktree.checkout }}</code></dd>
              <dt>Branch</dt><dd><code>{{ removingWorktree.worktree.branch }}</code></dd>
            </dl>
          </template>
          <template v-else-if="removingWorktree.worktree">
            <AlertDialogTitle>The folder has changes that are not committed</AlertDialogTitle>
            <AlertDialogDescription>
              {{ removingWorktree.dirty }} in <code>{{ removingWorktree.worktree.checkout }}</code>. Removing the folder deletes
              them. Commits on <code>{{ removingWorktree.worktree.branch }}</code> are kept.
            </AlertDialogDescription>
          </template>
          <div class="header-actions">
            <AlertDialogCancel class="chats-ghost">Cancel</AlertDialogCancel>
            <button v-if="removingWorktree.chat && removingWorktree.dirty !== undefined" class="chats-ghost" type="button"
              :disabled="!live || busy" @click="closeChat()">
              Close, keep worktree
            </button>
            <button v-if="removingWorktree.chat && removingWorktree.dirty === undefined" class="solid" type="button"
              :disabled="!live || busy" @click="confirmCloseDialog">
              {{ removingWorktree.worktree && alsoRemove ? 'Close and remove worktree' : 'Close' }}
            </button>
            <button v-else class="solid" type="button" :disabled="!live || busy" @click="confirmRemoveWorktree">
              {{ removingWorktree.dirty === undefined ? 'Remove worktree'
                : removingWorktree.chat ? 'Delete changes, remove and close' : 'Delete changes and remove' }}
            </button>
          </div>
        </AlertDialogContent>
      </AlertDialogRoot>
      <NewChatDialog v-if="chatDialog" ref="chatDialogView" :initial-folder="chatDialog.root" :project-parent="chatDialog.projectParent" :profiles="state.chatProfiles ?? noProfiles" :initial-profile="chatDialog.profile" :initial-lead="chatDialog.lead" :lead-of="leadOf" :folders="folders"
        :probe="(root: string, projectFolder?: true) => props.runtime.probeGit(root, projectFolder)"
        :folder-was-disclosed="folderWasDisclosed" :can-start="canCreateChat" :busy="creatingChat" :problem="problem"
        :readiness-message="!live ? 'Waiting for the connection…' : undefined"
        @start="createChat" @dismiss="closeChatDialog()" @edit="problem = undefined" />
    </main>
  </div>
</template>

<style scoped>
.room-empty.home-empty {
  width: min(100%, var(--chat-column));
  padding: var(--chats-space-24) var(--thread-gutter);
  font-size: var(--chats-text-label);
}
.home-hello { margin: 0; color: var(--text); font-size: 22px; font-weight: 600; letter-spacing: -0.02em; }
.home-hello + p { margin: 2px 0 14px; }
.home-start, .home-install { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; }
.home-install { margin-block: 4px; column-gap: 16px; }
.home-install a { color: var(--accent-foreground); }
.home-install-note { margin: 0 0 12px; font-size: var(--chats-text-small); }
.home-start button { min-height: 44px; }
.lead-confirm-backdrop { position: fixed; z-index: 30; inset: 0; background: rgb(0 0 0 / 45%); }
.chats-view .lead-confirm {
  position: fixed; z-index: 31; inset: 20vh 0 auto; width: min(440px, calc(100% - 32px));
  margin-inline: auto; padding: var(--chats-space-16); border-radius: var(--chats-radius-bubble); background: var(--float); box-shadow: var(--float-shadow); font-size: var(--chats-text-label);
}
.lead-confirm h2 { font-size: var(--chats-text-base); }
.lead-confirm p { margin-block: var(--chats-space-8) var(--chats-space-16); overflow-wrap: anywhere; }
.lead-confirm .header-actions { justify-content: flex-end; gap: var(--chats-space-8); }
.worktree-confirm-facts { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--chats-space-4) var(--chats-space-12); margin: 0 0 var(--chats-space-16); }
.worktree-confirm-facts dd { margin: 0; overflow-wrap: anywhere; }
.close-confirm-lead, .close-confirm-note { margin: 0 0 var(--chats-space-12); }
.close-confirm-remove { display: flex; align-items: center; gap: var(--chats-space-8); margin: 0 0 var(--chats-space-12); cursor: pointer; }
.worktree-confirm code { font-family: var(--mono); overflow-wrap: anywhere; }
.action-error .detail { margin-top: 4px; overflow-wrap: anywhere; font-family: var(--mono); }
@media (max-width: 700px) {
  .lead-confirm button { min-height: 40px; }
}
</style>
