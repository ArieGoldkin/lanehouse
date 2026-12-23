import { expect, test } from "bun:test";
import { reactive, watch } from "vue";
import type { ClientRuntime } from "../src/runtime.ts";
import {
  draftTextForStorage, editWait, finishComposition, messageQueued, observeDraft, sendMessage, takeBackText, trackRestoredEdit,
  unconfirmedRestore, type Draft, type DraftEdit,
} from "../src/chats/conversation.ts";

// Random walks over everything that moves text in or out of the box. Every message has its own number, and all start with
// the same letters, which is what misleads code that compares texts. The seed is fixed: a failure repeats.
let seed = 1;
const random = (below: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed >>> 8) % below;
};
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const messages = (text: string) => text.match(/go #\d+;/g) ?? [];

async function walk(count: () => string) {
  const draft = reactive<Draft>({ text: "" });
  let edit: DraftEdit | undefined;
  const stop = watch(() => draft.text, (text, before) => trackRestoredEdit(draft, before, text, edit), { flush: "sync" });
  const typed = new Set<string>();
  const sent = new Set<string>();
  const repeated = new Set<string>();
  const log: string[] = [];
  let queue: string[] = [];
  let editing: string | undefined;
  let element = "";
  let send: { id: string; text: string; receipt: PromiseWithResolvers<unknown>; settled?: true } | undefined;
  const runtime = { state: { connection: "live" }, sendChat: ({ text }: { text: string }) => {
    send = { id: crypto.randomUUID(), text, receipt: Promise.withResolvers() };
    return { id: send.id, receipt: send.receipt.promise };
  } } as unknown as ClientRuntime;
  const type = (text: string, at: DraftEdit) => { edit = at; draft.text = text; edit = undefined; };
  const steps: Record<string, () => unknown> = {
    type() {
      if (draft.composing) return false;
      const text = count(), before = draft.text;
      typed.add(text);
      if (draft.queueing) for (const message of messages(draft.queueing.text)) repeated.add(message);
      if (before && random(2)) type(text + " " + before, { start: 0, end: 0 });
      else type(before + text, { start: before.length, end: before.length });
    },
    clear() {
      if (draft.composing || !draft.text) return false;
      for (const message of messages(draft.text)) typed.delete(message);
      type("", { start: 0, end: draft.text.length });
    },
    async send() {
      if (draft.composing || draft.queueing || draft.queueEditing || draft.feedback === "sending" || unconfirmedRestore(draft) || !draft.text) return false;
      const text = draft.text;
      sendMessage(runtime, draft, { sessionId: "s", agentId: "a", generation: "g" } as never);
      for (const message of messages(text)) sent.add(message);
      await settle();
    },
    async unconfirmed() {
      if (!send || send.settled) return false;
      send.settled = true;
      send.receipt.resolve({ status: "outcome_unknown" });
      await settle();
    },
    async refused() {
      if (!send || send.settled) return false;
      send.settled = true;
      for (const message of messages(send.text)) sent.delete(message);
      send.receipt.resolve({ status: "rejected", code: "SESSION_BUSY" });
      await settle();
    },
    async confirmed() {
      if (!send || !draft.awaiting) return false;
      send.settled = true;
      observeDraft(runtime, draft, { entries: [{ id: send.id, role: "user", text: "", streaming: false }], state: "ready" } as never);
      send.receipt.resolve({ status: "applied" });
      await settle();
    },
    queue() {
      if (draft.composing || draft.queueing || draft.queueEditing || draft.feedback === "sending" || unconfirmedRestore(draft) || !draft.text) return false;
      draft.queueing = { text: draft.text };
      queue.push(draft.text);
    },
    queued() {
      if (!draft.queueing || draft.queueing.applied) return false;
      messageQueued(draft);
    },
    edit() {
      if (editWait(draft) || !queue.length) return false;
      draft.queueEditing = true;
      editing = queue[random(queue.length)];
    },
    edited() {
      if (editing === undefined) return false;
      queue = queue.filter((text) => text !== editing);
      takeBackText(draft, editing);
      editing = undefined;
      draft.queueEditing = false;
    },
    compose() {
      if (draft.composing) return false;
      draft.composing = true;
      element = draft.text;
    },
    composed() {
      if (!draft.composing) return false;
      if (random(2)) {
        const text = count();
        typed.add(text);
        for (const message of messages(element)) if (queue.some((item) => item.includes(message))) repeated.add(message);
        element += text;
      }
      draft.text = element;
      finishComposition(draft, element);
    },
  };
  for (let tries = 0; log.length < 14 && tries < 100; tries++) {
    const names = Object.keys(steps);
    const name = names[random(names.length)]!;
    if (await steps[name]!() === false) continue;
    log.push(name);
    const box = (draft.composing ? element : draft.text) + (draft.deferredRestore ?? "");
    const kept = draftTextForStorage(draft);
    for (const message of typed) {
      const elsewhere = sent.has(message) || queue.some((text) => text.includes(message));
      if (!elsewhere && !box.includes(message)) throw new Error(`${message} is lost: ${log.join(", ")}`);
      if (!elsewhere && !kept.includes(message) && !(draft.composing && !draft.text.includes(message) && !draft.deferredRestore?.includes(message))) {
        throw new Error(`${message} is lost on a reload: ${log.join(", ")}`);
      }
      if (!draft.composing && !draft.queueing && !repeated.has(message) && queue.some((text) => text.includes(message)) && box.includes(message)) {
        throw new Error(`${message} is in the box and in the queue: ${log.join(", ")}`);
      }
    }
  }
  stop();
  return log;
}

test("no step loses text that is neither sent, queued nor in the box, also when the page reloads", async () => {
  const seen = new Set<string>();
  for (let run = 0; run < 8_000; run++) {
    let number = 0;
    for (const step of await walk(() => `go #${++number};`)) seen.add(step);
  }
  // The walks reach every step.
  expect(seen.size).toBe(12);
});

test("a box emptied before an unconfirmed message came back does not make that message look new", () => {
  const draft = { text: "", composing: true, feedback: "unconfirmed", deferredRestore: "Fix the door",
    awaiting: { id: "send-1", text: "Fix the door", restoreCleared: true } } as unknown as Draft;
  finishComposition(draft, "");
  expect(draft.text).toBe("Fix the door");
  const before = draft.text;
  draft.text = "Fix a door";
  trackRestoredEdit(draft, before, draft.text);
  // It may have been sent, so a reload must not bring it back without the warning.
  expect(draftTextForStorage(draft)).toBe("");
});
