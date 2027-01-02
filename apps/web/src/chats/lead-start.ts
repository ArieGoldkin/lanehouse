import { reactive } from "vue";
import type { ClientRuntime } from "../runtime.ts";
import type { projectChats } from "./model.ts";

// The new chats this tab started as a lead, until the roster says who leads. The server makes a chat and its lead in two
// steps, so a page can close or lose its connection in between. Session storage keeps the chat ids over a reload; without
// it, a reloaded page shows an ordinary single chat.
const KEY = "lanehouse.lead-starts";
// "taken": another chat leads, so this one is a single chat. Only this page says so; nothing waits any more.
type LeadStart = { state: "waiting" | "sent" | "failed" | "taken"; commandId?: string };
const starts = reactive(new Map<string, LeadStart>(savedIds().map((id) => [id, { state: "waiting" }])));

function savedIds(): string[] {
  try {
    const ids: unknown = JSON.parse(window.sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch { return []; }
}

function save() {
  const ids = [...starts].flatMap(([id, { state }]) => state === "taken" ? [] : [id]);
  try {
    if (ids.length) window.sessionStorage.setItem(KEY, JSON.stringify(ids));
    else window.sessionStorage.removeItem(KEY);
  } catch { /* Only a reload needs it. */ }
}

export function startAsLead(sessionId: string) {
  starts.set(sessionId, { state: "waiting" });
  save();
}

export function leadStart(sessionId: string | undefined) {
  const state = sessionId ? starts.get(sessionId)?.state : undefined;
  return state === "waiting" || state === "sent" ? "setting" : state;
}

export function retryLeadStart(sessionId: string) {
  const start = starts.get(sessionId);
  if (start?.state === "failed") start.state = "waiting";
}

// The chat goes on as a single chat.
export function dropLeadStart(sessionId: string) {
  starts.delete(sessionId);
  save();
}

// Called on every roster or connection change. The roster decides first; only then is the lead set, once per try.
export function followLeadStarts(runtime: ClientRuntime, roster: ReturnType<typeof projectChats>, live: boolean) {
  if (!live) return;
  for (const [sessionId, start] of starts) {
    const projectId = roster.chats.get(sessionId)?.projectId;
    if (!projectId || start.state === "taken") continue;
    const lead = roster.projects.get(projectId)?.lead?.sessionId;
    if (lead === sessionId) dropLeadStart(sessionId);
    else if (lead) {
      start.state = "taken";
      save();
    } else if (start.state === "waiting") void setLead(runtime, projectId, sessionId, start);
  }
}

async function setLead(runtime: ClientRuntime, projectId: string, sessionId: string, start: LeadStart) {
  start.state = "sent";
  const input = { op: "project.set_lead" as const, args: { projectId, sessionId, expectedSessionId: null } };
  // After a lost receipt the same id goes out again: the server then repeats its answer instead of doing it twice.
  const repeated = !!start.commandId;
  const { id, receipt } = start.commandId ? { id: start.commandId, receipt: runtime.command(input, start.commandId) } : runtime.startCommand(input);
  start.commandId = id;
  const status = await receipt.then((answer) => answer.status, () => "outcome_unknown" as const);
  if (start.state !== "sent") return;
  if (status !== "outcome_unknown") start.commandId = undefined;
  // A repeated answer can be an old one: the chat led, and that was stopped since. So the roster is asked again.
  if (status === "applied") start.state = repeated ? "waiting" : "sent";
  else start.state = "failed";
}
