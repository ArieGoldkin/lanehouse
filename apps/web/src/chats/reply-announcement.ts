import { ref, watch, type Ref } from "vue";
import type { ChatView } from "@lanehouse/contracts";

// Screen readers hear when a reply finishes. Only a turn this panel saw running counts, so loading a chat whose
// last turn already completed says nothing. The thread has no live region: it would read every streamed chunk.
// The words are fixed at completion and cleared when the chat changes, so a reply is never relabelled or carried over.
export function useReplyAnnouncement(view: Ref<ChatView | undefined>, agent: () => string, question: Ref<unknown>) {
  const said = ref<{ key: string; text: string }>();
  let running: string | undefined;
  watch([() => view.value?.agentId, () => view.value?.sessionId], () => {
    said.value = undefined;
    running = undefined;
  });
  watch([() => view.value?.turn?.id, () => view.value?.turn?.outcome], ([id, outcome]) => {
    if (outcome === "running") {
      running = id;
      said.value = undefined;
      return;
    }
    if (outcome === "completed" && id && id === running) said.value = { key: id, text: `${agent()} replied` };
    running = undefined;
  }, { immediate: true });
  // A question replaces the old announcement, so it is not read again when the question closes.
  watch(question, (pending) => { if (pending) said.value = undefined; });
  return said;
}
