import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ClientRuntime } from "../src/runtime.ts";
import { projectChats } from "../src/chats/model.ts";

// A new chat that was started as the lead, until the roster says it leads.
type Roster = ReturnType<typeof projectChats>;
type Answer = { status: string; code?: string } | Error;
const chatId = crypto.randomUUID();
const otherId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const kept = new Map<string, string>();
const storage = {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => { kept.set(key, value); },
  removeItem: (key: string) => { kept.delete(key); },
};
const original = Object.getOwnPropertyDescriptor(globalThis, "window");
const useStorage = (sessionStorage: unknown) => Object.defineProperty(globalThis, "window", { configurable: true, value: { sessionStorage } });
let loads = 0;
// Each load is the page after a reload: only session storage is left.
const load = (): Promise<typeof import("../src/chats/lead-start.ts")> => import(`../src/chats/lead-start.ts?load=${++loads}`);

beforeEach(() => { kept.clear(); useStorage(storage); });
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "window", original);
  else Reflect.deleteProperty(globalThis, "window");
});

function roster(lead?: string, chat = true) {
  return { chats: new Map(chat ? [[chatId, { id: chatId, projectId }]] : []),
    projects: new Map([[projectId, { id: projectId, lead: lead && { sessionId: lead, name: "Lead" } }]]) } as unknown as Roster;
}

// Answers wait until the test gives them.
function fakeRuntime() {
  const sent: { id: string; args: unknown; answer: (value: Answer) => Promise<void> }[] = [];
  const command = (input: { op: string; args: unknown }, id: string) => new Promise((resolve, reject) => {
    expect(input.op).toBe("project.set_lead");
    sent.push({ id, args: input.args, async answer(value) {
      if (value instanceof Error) reject(value); else resolve(value);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    } });
  });
  let ids = 0;
  const runtime = { command, startCommand: (input: { op: string; args: unknown }) => {
    const id = "command-" + ++ids;
    return { id, receipt: command(input, id) };
  } } as unknown as ClientRuntime;
  return { runtime, sent };
}

test("the lead is set once, when the roster shows the chat and the page is live", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  expect(leads.leadStart(chatId)).toBe("setting");
  leads.followLeadStarts(runtime, roster(undefined, false), true);
  leads.followLeadStarts(runtime, roster(), false);
  expect(sent).toHaveLength(0);
  leads.followLeadStarts(runtime, roster(), true);
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent.map(({ args }) => args)).toEqual([{ projectId, sessionId: chatId, expectedSessionId: null }]);
  // The receipt is not the proof: the roster is.
  await sent[0]!.answer({ status: "applied" });
  expect(leads.leadStart(chatId)).toBe("setting");
  leads.followLeadStarts(runtime, roster(chatId), true);
  expect(leads.leadStart(chatId)).toBeUndefined();
  expect(kept.size).toBe(0);
});

test.each([["a refusal", { status: "rejected", code: "CAPACITY" }, false], ["a lost receipt", new Error("lost"), true],
  ["an unknown outcome", { status: "outcome_unknown" }, true]] as const)("%s ends in failed; Try again sends once more", async (_name, answer, sameId) => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  leads.retryLeadStart(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent).toHaveLength(1);
  await sent[0]!.answer(answer);
  expect(leads.leadStart(chatId)).toBe("failed");
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent).toHaveLength(1);
  leads.retryLeadStart(chatId);
  expect(leads.leadStart(chatId)).toBe("setting");
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent).toHaveLength(2);
  // With its first id the server answers again instead of doing it twice.
  expect(sent[1]!.id === sent[0]!.id).toBe(sameId);
});

test("a receipt lost after the server set the lead needs no second try", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  await sent[0]!.answer(new Error("lost"));
  leads.followLeadStarts(runtime, roster(chatId), true);
  expect(leads.leadStart(chatId)).toBeUndefined();
  expect(sent).toHaveLength(1);
});

test("a repeated old answer does not leave the chat waiting when that lead was stopped since", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  await sent[0]!.answer(new Error("lost"));
  leads.retryLeadStart(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  await sent[1]!.answer({ status: "applied" });
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent).toHaveLength(3);
  expect(sent[2]!.id).not.toBe(sent[0]!.id);
  leads.followLeadStarts(runtime, roster(chatId), true);
  expect(leads.leadStart(chatId)).toBeUndefined();
});

test("a reload checks the roster first, then tries once", async () => {
  (await load()).startAsLead(chatId);
  const led = await load();
  const first = fakeRuntime();
  expect(led.leadStart(chatId)).toBe("setting");
  led.followLeadStarts(first.runtime, roster(chatId), true);
  expect(led.leadStart(chatId)).toBeUndefined();
  expect(first.sent).toHaveLength(0);

  (await load()).startAsLead(chatId);
  const again = await load();
  const second = fakeRuntime();
  again.followLeadStarts(second.runtime, roster(), true);
  again.followLeadStarts(second.runtime, roster(), true);
  expect(second.sent).toHaveLength(1);
});

test("another lead is never replaced: the chat becomes a single chat", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(otherId), true);
  expect(sent).toHaveLength(0);
  expect(leads.leadStart(chatId)).toBe("taken");
  // It does not wait again when that lead stops, nor after a reload.
  leads.followLeadStarts(runtime, roster(), true);
  expect(sent).toHaveLength(0);
  expect((await load()).leadStart(chatId)).toBeUndefined();
});

test("Continue as a single chat drops the wait, also after a reload", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  await sent[0]!.answer({ status: "rejected", code: "CAPACITY" });
  leads.dropLeadStart(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  expect(leads.leadStart(chatId)).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect((await load()).leadStart(chatId)).toBeUndefined();
});

test("a late answer does not bring a dropped wait back", async () => {
  const leads = await load();
  const { runtime, sent } = fakeRuntime();
  leads.startAsLead(chatId);
  leads.followLeadStarts(runtime, roster(), true);
  leads.dropLeadStart(chatId);
  await sent[0]!.answer(new Error("lost"));
  expect(leads.leadStart(chatId)).toBeUndefined();
});

test.each([["blocked", { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } }],
  ["broken", { ...storage, getItem: () => "{not a list" }], ["empty", storage]])("with %s session storage nothing waits after a reload", async (_name, sessionStorage) => {
  useStorage(sessionStorage);
  expect((await load()).leadStart(chatId)).toBeUndefined();
  const leads = await load();
  expect(() => leads.startAsLead(chatId)).not.toThrow();
});
