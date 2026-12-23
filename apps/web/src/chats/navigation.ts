import { computed, onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import { chatsRoute, sessionsRoute } from "../routes.ts";
import { type RuntimeState } from "../runtime.ts";
import { projectChats } from "./model.ts";

// The Welcome page is gone; an old #/welcome link shows Chats and its address says so.
// Only the hash changes: the path may still be a pairing address that is being redeemed.
function currentHash() {
  if (window.location.hash === "#/welcome") {
    const url = new URL(window.location.href);
    url.hash = sessionsRoute;
    window.history.replaceState(window.history.state, "", url);
  }
  return window.location.hash;
}

export function useChatsNavigation(state: Ref<RuntimeState>) {
  const hash = ref(currentHash());
  const pending = ref<string>();
  const roster = computed(() => projectChats(state.value.rows, state.value.marks));
  const route = computed(() => chatsRoute(hash.value));
  const selected = computed(() => {
    const { kind, id } = route.value;
    if (kind === "chat") return roster.value.chats.get(id);
    if (kind === "terminal") return roster.value.terminalChats.get(id);
  });
  const project = computed(() => {
    const id = selected.value?.projectId ?? (route.value.kind === "project" ? route.value.id : undefined);
    return id ? roster.value.projects.get(id) : undefined;
  });

  function navigate(target: string) {
    hash.value = target;
    if (window.location.hash !== target) window.location.hash = target;
  }

  function readHash() {
    const target = currentHash();
    if (target !== hash.value) {
      pending.value = undefined;
      hash.value = target;
    }
  }

  watch(selected, (chat) => {
    if (chat?.id === pending.value) pending.value = undefined;
  }, { immediate: true });

  onMounted(() => window.addEventListener("hashchange", readHash));
  onUnmounted(() => window.removeEventListener("hashchange", readHash));
  return { roster, selected, project, route, pending, navigate };
}
