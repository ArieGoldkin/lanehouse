import { computed, ref, shallowRef, watch, type Ref } from "vue";
import type { ChatApprovalPage, ChatView, CommandAck } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";
import { activeChatRequest, approvalParts, type ApprovalField } from "./approvals.ts";

type Tables = ReturnType<typeof approvalParts>;

function reviewFile(fields: Tables) {
  return { fields, fieldIndex: 0, chunks: [] as string[], offset: 0 };
}

export function useApprovalReview(runtime: () => ClientRuntime, view: Ref<ChatView | undefined>, canOperate: Ref<boolean>,
  runtimeWatchId: Ref<string | undefined>) {
  const dismissed = ref(new Set<string>());
  const notice = ref("");
  const error = ref("");
  const current = computed(() => {
    const chat = view.value;
    const active = activeChatRequest(chat);
    if (!chat || active?.kind !== "approval") return;
    const request = active.request;
    const identity = [chat.generation, request.id, request.revision].join(":");
    if (!dismissed.value.has(identity)) return { chat, request, identity, key: chat.watchId + ":" + identity };
  });
  const fileText = shallowRef<Partial<Record<ApprovalField, string>>>({});
  const fileComplete = ref(false);
  const readError = ref(false);
  const unitsRead = ref(0);
  let file = reviewFile([]);
  let reading = false;

  watch([() => current.value?.key, runtimeWatchId], () => {
    file = reviewFile(current.value ? approvalParts(current.value.request) : []);
    fileText.value = {};
    fileComplete.value = file.fields.length === 0;
    readError.value = false;
    unitsRead.value = 0;
    error.value = "";
    if (current.value) notice.value = "";
    void read();
  }, { immediate: true, flush: "sync" });
  watch(view, (next) => {
    if (next?.state !== "ready" || !dismissed.value.size) return;
    const pending = new Set(next.approvals?.map(({ id, revision }) => [next.generation, id, revision].join(":")));
    for (const identity of dismissed.value) if (!pending.has(identity)) dismissed.value.delete(identity);
  });

  async function read() {
    const active = current.value;
    if (!active || !canOperate.value || reading || fileComplete.value || readError.value) return;
    const review = file;
    const { chat: { watchId, generation }, request: { id: requestId, revision } } = active;
    if (runtimeWatchId.value !== undefined && runtimeWatchId.value !== watchId) return;
    reading = true;
    try {
      while (review === file && canOperate.value) {
        const field = review.fields[review.fieldIndex];
        if (!field) {
          fileComplete.value = true;
          return;
        }
        const page = await runtime().readApprovalDetail({ watchId, generation, requestId, revision, field: field.field, offset: review.offset });
        if (review !== file || !canOperate.value) return;

        if (page.state !== "ready") throw new Error("Approval page is unavailable.");
        const end = readEnd(page, review.offset, field.part.units);
        review.chunks.push(page.text);
        unitsRead.value += page.text.length;
        if (page.nextOffset !== undefined) {
          review.offset = end;
          continue;
        }
        const text = review.chunks.join("");
        if (new TextEncoder().encode(text).length !== field.part.bytes) {
          unitsRead.value -= text.length;
          review.chunks = [];
          review.offset = 0;
          throw new Error("Approval text did not match the expected size.");
        }
        fileText.value = { ...fileText.value, [field.field]: text };
        review.chunks = [];
        review.offset = 0;
        review.fieldIndex++;
      }
    } catch {
      if (review === file && canOperate.value) readError.value = true;
    } finally {
      reading = false;
      if (review !== file) void read();
    }
  }

  function retry() {
    readError.value = false;
    void read();
  }

  const decision = shallowRef<{ identity: string; generation: string; id: string; checking: boolean }>();
  const sending = computed(() => !!decision.value && decision.value.identity === current.value?.identity);
  watch(() => current.value?.identity, (identity, previous) => {
    // A reconnect changes the watch ID but preserves the request identity and command receipt.
    if (identity !== previous && decision.value?.identity !== identity) decision.value = undefined;
  }, { flush: "sync" });

  function settle(pending: NonNullable<typeof decision.value>, receipt: CommandAck | undefined) {
    if (view.value?.generation !== pending.generation) return;
    if (receipt?.status === "applied" || (receipt?.status === "rejected" && receipt.code === "STALE_REQUEST")) {
      if (current.value?.identity === pending.identity) dismissed.value.add(pending.identity);
      if (receipt.code === "STALE_REQUEST" && !current.value) notice.value = "This approval is no longer pending.";
      if (decision.value === pending) decision.value = undefined;
    } else if (decision.value === pending) {
      if (receipt?.status === "rejected") {
        decision.value = undefined;
        error.value = receipt.code === "SIGN_IN_REQUIRED" ? "Sign in to Codex and try again."
          : receipt.detail ?? "The decision was not sent. Try again.";
      } else {
        error.value = current.value?.chat.turn?.outcome === "running"
          ? "Decision unconfirmed. Stop cancels this approval." : "Decision unconfirmed. Check the chat before trying again.";
      }
    }
  }

  async function check(pending: NonNullable<typeof decision.value>) {
    if (pending.checking || !canOperate.value || decision.value !== pending) return;
    pending.checking = true;
    let receipt: CommandAck | undefined;
    try { receipt = await runtime().commandStatus(pending.id); } catch { /* Keep the command ID for reconnection. */ }
    pending.checking = false;
    settle(pending, receipt);
  }

  async function decide(action: "allow_once" | "deny", reason?: string) {
    const active = current.value;
    if (!active || !canOperate.value || sending.value ||
        (action === "allow_once" && (!active.request.reviewable || !fileComplete.value))) return;
    const { chat: { sessionId, agentId, generation }, request: { id: requestId, revision }, identity } = active;
    const target = { sessionId, agentId, generation, requestId, revision };
    const args = action === "deny" ? { ...target, decision: action, ...(reason && { reason }) } as const :
      { ...target, decision: action } as const;
    const { id, receipt } = runtime().decideChatApproval(args);
    const pending = { id, generation, identity, checking: true };
    decision.value = pending;
    error.value = "";
    let result: CommandAck | undefined;
    try { result = await receipt; } catch { /* A timed-out command can still have applied. */ }
    pending.checking = false;
    if (result?.status === "applied" || result?.status === "rejected") settle(pending, result);
    else if (canOperate.value && decision.value === pending) await check(pending);
    else settle(pending, undefined);
  }

  watch(canOperate, (allowed) => {
    if (!allowed) return;
    void read();
    if (decision.value) void check(decision.value);
  });

  return { current, notice, error, fileText, fileComplete, readError, unitsRead, retry, decide, sending };
}

function readEnd(page: Extract<ChatApprovalPage, { state: "ready" }>, offset: number, units: number) {
  if (page.offset !== offset) throw new Error("Approval page is unavailable.");
  const end = offset + page.text.length;
  if (end > units || (page.nextOffset !== undefined
    ? page.nextOffset !== end || end <= offset || end >= units
    : end !== units)) throw new Error("Approval page did not cover the expected text.");
  return end;
}
