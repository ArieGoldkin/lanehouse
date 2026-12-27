import { onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import type { RuntimeState } from "../runtime.ts";
import { readPreference, writePreference } from "./preferences.ts";

const enabledKey = "notifications";
const claimsKey = "lanehouse.chats.notification-claims";
const claimLimit = 512;
const roomLock = (sessionId: string) => "lanehouse.notification." + sessionId;

type ChatAlert = { eventId: string; sessionId: string; agentId: string; title: string };

export function useChatNotifications(
  state: Ref<RuntimeState>, shownChats: Ref<readonly string[]>, openChat: (alert: ChatAlert) => void,
) {
  const locks = window.navigator.locks;
  const support = !!locks && typeof window.Notification?.requestPermission === "function";
  const enabled = ref(support && window.Notification.permission === "granted" && readPreference(enabledKey) === "true");
  const focused = ref(false);

  function focus() { focused.value = document.visibilityState === "visible" && document.hasFocus(); }
  function blur() { focused.value = false; }
  function refreshSetting() {
    enabled.value = support && window.Notification.permission === "granted" && readPreference(enabledKey) === "true";
  }
  function onStorage(event: StorageEvent) {
    if (event.key === "lanehouse.chats." + enabledKey || event.key === null) refreshSetting();
  }

  async function toggle() {
    if (!support) return;
    if (enabled.value) {
      writePreference(enabledKey, "false");
      enabled.value = false;
      return;
    }
    try {
      const permission = window.Notification.permission === "granted"
        ? "granted" : await window.Notification.requestPermission();
      if (permission !== "granted") return;
      writePreference(enabledKey, "true");
      enabled.value = true;
    } catch { /* Some browsers expose the API but forbid permission requests. */ }
  }

  async function show(alert: ChatAlert, chatTitle: string) {
    if (!locks || !enabled.value || window.Notification.permission !== "granted") return;
    try {
      await locks.request(claimsKey, async () => {
        const { held } = await locks.query();
        if (!enabled.value || state.value.connection !== "live") return;
        // Keep recent claims after releasing the lock so a later tab can skip the same episode.
        const savedClaims = window.localStorage.getItem(claimsKey);
        const claims: string[] = JSON.parse(savedClaims ?? "[]");
        if (claims.includes(alert.eventId)) return;
        window.localStorage.setItem(claimsKey, JSON.stringify([...claims.slice(1 - claimLimit), alert.eventId]));
        if ((focused.value && shownChats.value.includes(alert.sessionId)) ||
            held?.some(({ name }) => name === roomLock(alert.sessionId))) return;

        let notification: Notification;
        try {
          notification = new window.Notification(alert.title, { body: chatTitle, tag: "lanehouse.chat." + alert.sessionId });
        } catch {
          // Restore the prior claims while still holding the lock so another tab can try.
          if (savedClaims === null) window.localStorage.removeItem(claimsKey);
          else window.localStorage.setItem(claimsKey, savedClaims);
          return;
        }
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          openChat(alert);
        });
      });
    } catch { /* Browser notification delivery is optional. */ }
  }

  let replies: Map<string, string> | undefined;
  let requests = new Set<string>();
  watch([() => state.value.connection, () => state.value.rows, () => state.value.marks?.leadAsks], ([connection, rows, asks]) => {
    if (connection !== "live") return;
    const previousReplies = replies;
    const previousRequests = requests;
    replies = new Map();
    requests = new Set();
    const chats = new Map<string, string>();
    const agentChats = new Map<string, string>();
    const lanes = rows.flatMap((row) => row.entity === "lane" && row.value.state !== "closed" ? [row.value] : []);
    const askFor = (id: string) => asks?.find(({ requestId }) => requestId === id);
    for (const { entity, value } of rows) {
      if (entity === "agent") agentChats.set(value.id, value.sessionId);
      if (entity !== "session" || value.closedAt) continue;
      chats.set(value.id, value.title);
      const reply = value.latestReply;
      if (!reply) continue;
      const lane = lanes.find(({ sessionId }) => sessionId === value.id);
      if (lane?.state === "working") {
        const agent = rows.find((row) => row.entity === "agent" && row.value.id === lane.id);
        const activeTurn = agent?.entity === "agent" && agent.value.activeTurnId;
        const known = !previousReplies || (activeTurn && activeTurn !== reply.turnId) ? reply.turnId : previousReplies.get(value.id);
        if (known) replies.set(value.id, known);
        continue;
      }
      if (lane?.state === "reported" && (lane.report?.kind === "BLOCKED" || lane.report?.kind === "CHECKPOINT")) {
        const mark = askFor(reply.turnId);
        if (!mark && (!previousReplies || previousReplies.get(value.id) === reply.turnId)) replies.set(value.id, reply.turnId);
        if (!mark || mark.held) continue;
      }
      replies.set(value.id, reply.turnId);
      if (previousReplies && !reply.seen && previousReplies.get(value.id) !== reply.turnId) {
        void show({ eventId: "turn:" + reply.turnId, sessionId: value.id,
          agentId: reply.agentId, title: "Chat completed" }, value.title);
      }
    }
    for (const row of rows) {
      if (row.entity !== "request") continue;
      const { id, agentId, kind, programInput } = row.value;
      // A lane's request row can reach the page before its hold decision.
      const mark = askFor(id);
      if (kind === "question" && lanes.some(({ id }) => id === agentId) && (!mark || mark.held)) {
        if (!mark && (!previousReplies || previousRequests.has(id))) requests.add(id);
        continue;
      }
      requests.add(id);
      if (!previousReplies || previousRequests.has(id)) continue;
      const sessionId = agentChats.get(agentId);
      const chatTitle = sessionId && chats.get(sessionId);
      if (sessionId && chatTitle) {
        void show({ eventId: "request:" + id, sessionId,
          agentId, title: kind === "question" ? "Answer needed" : programInput ? "Program input" : "Approval needed" }, chatTitle);
      }
    }
  }, { immediate: true });

  // Shared locks last while the rooms are visible in the focused page.
  watch([focused, shownChats], ([viewing, sessions], _, cleanup) => {
    if (!support || !locks || !viewing || !sessions.length) return;
    const released = new Promise<void>((resolve) => cleanup(resolve));
    for (const sessionId of sessions) void locks.request(roomLock(sessionId), { mode: "shared" }, () => released).catch(() => {});
  }, { flush: "sync" });
  onMounted(() => {
    focus();
    document.addEventListener("visibilitychange", focus);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    window.addEventListener("pagehide", blur);
    window.addEventListener("storage", onStorage);
  });
  onUnmounted(() => {
    document.removeEventListener("visibilitychange", focus);
    window.removeEventListener("focus", focus);
    window.removeEventListener("blur", blur);
    window.removeEventListener("pagehide", blur);
    window.removeEventListener("storage", onStorage);
  });

  return { focused, support, enabled, toggle };
}
