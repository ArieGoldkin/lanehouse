import { expect, test } from "bun:test";
import { effectScope, nextTick, ref } from "vue";
import type { ChatView } from "@lanehouse/contracts";
import { useReplyAnnouncement } from "../src/chats/reply-announcement.ts";

// "Claude replied" only for a turn this panel saw running, and never carried over to another chat.
type Outcome = "running" | "completed" | "failed" | "cancelled";
const view = (agentId: string, turnId?: string, outcome?: Outcome) => ({
  agentId, sessionId: `session-${agentId}`, ...(turnId && { turn: { id: turnId, outcome } }),
}) as unknown as ChatView;

function setup(first: ChatView | undefined, word = "Claude") {
  const current = ref<ChatView | undefined>(first);
  const question = ref<unknown>();
  const agent = ref(word);
  const scope = effectScope();
  const said = scope.run(() => useReplyAnnouncement(current, () => agent.value, question))!;
  return { current, question, agent, said };
}

test("a turn seen running then completed is announced with the agent's word; a loaded completed turn is not", async () => {
  const { current, said } = setup(view("a", "t1", "completed"));
  await nextTick();
  expect(said.value).toBeUndefined();
  current.value = view("a", "t2", "running");
  await nextTick();
  expect(said.value).toBeUndefined();
  current.value = view("a", "t2", "completed");
  await nextTick();
  expect(said.value).toEqual({ key: "t2", text: "Claude replied" });
});

test.each(["failed", "cancelled"] as const)("a %s turn is not announced", async (outcome) => {
  const { current, said } = setup(view("a", "t1", "running"));
  current.value = view("a", "t1", outcome);
  await nextTick();
  expect(said.value).toBeUndefined();
});

test("switching to another chat clears the announcement and never relabels it", async () => {
  const { current, agent, said } = setup(view("a", "t1", "running"));
  current.value = view("a", "t1", "completed");
  await nextTick();
  expect(said.value?.text).toBe("Claude replied");
  // The panel now shows a Codex chat: the old reply must not be said again as "Codex replied".
  agent.value = "Codex";
  current.value = view("b", "t9", "completed");
  await nextTick();
  expect(said.value).toBeUndefined();
});

test("the provider word is fixed at completion", async () => {
  const { current, agent, said } = setup(view("a", "t1", "running"));
  current.value = view("a", "t1", "completed");
  await nextTick();
  agent.value = "Codex";
  await nextTick();
  expect(said.value?.text).toBe("Claude replied");
});

test("a running turn in the old chat does not count once the chat changes", async () => {
  const { current, said } = setup(view("a", "t1", "running"));
  current.value = view("b", "t1", "completed");
  await nextTick();
  expect(said.value).toBeUndefined();
});

test("a pending question clears the announcement", async () => {
  const { current, question, said } = setup(view("a", "t1", "running"));
  current.value = view("a", "t1", "completed");
  await nextTick();
  question.value = { key: "q" };
  await nextTick();
  expect(said.value).toBeUndefined();
});
