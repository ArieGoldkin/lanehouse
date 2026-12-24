import type { ChatActivity } from "@lanehouse/contracts";
import { ref, watch } from "vue";
import { chatStatus, type Chat } from "./model.ts";

export type TurnActivityPhase = "sending" | "working" | "tool" | "writing" | "waiting" | "input";

export function workingActivities(chats: Iterable<Chat>, active: readonly ChatActivity[] = []) {
  const byAgent = new Map(active.map((activity) => [activity.agentId, activity]));
  const byChat = new Map<string, ChatActivity>();
  for (const chat of chats) {
    if (chatStatus(chat).status !== "working") continue;
    for (const agent of chat.agents) {
      const activity = byAgent.get(agent.id);
      if (activity && activity.turnId === agent.activeTurnId && agent.mode === "protocol" && agent.status.value === "working") {
        byChat.set(chat.id, activity);
        break;
      }
    }
  }
  return byChat;
}

export function useWorkingClock(active: () => boolean) {
  const wall = Date.now();
  const monotonic = performance.now();
  const now = ref(wall);
  // Keep the same time base when a turn pauses for input and then resumes.
  const tick = () => { now.value = wall + (performance.now() - monotonic); };
  watch(active, (working, _, onCleanup) => {
    if (!working) return;
    tick();
    const interval = setInterval(tick, 1_000);
    onCleanup(() => clearInterval(interval));
  }, { immediate: true });
  return now;
}

export function turnElapsedSeconds(startedAt: string, now: number) {
  return Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1_000));
}

export function workingTime(startedAt: string, now: number, showSeconds: boolean) {
  const elapsed = turnElapsedSeconds(startedAt, now);
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  const duration = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
  return !minutes ? `${seconds}s` : showSeconds ? `${duration} ${seconds}s` : duration;
}

export function workingLabel(activity: ChatActivity | undefined, now: number, surface: "peek" | "row") {
  if (!activity) return "Working";
  const time = workingTime(activity.startedAt, now, surface === "peek");
  return `Working${surface === "peek" ? " for" : ""} ${time}${activity.tool ? ` · ${activity.tool}` : ""}`;
}
