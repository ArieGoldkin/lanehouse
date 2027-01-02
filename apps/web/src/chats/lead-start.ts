import { reactive } from "vue";
import type { ClientRuntime } from "../runtime.ts";
import type { projectChats } from "./model.ts";

// The new chats this tab started as a lead, until the roster says who leads. The page sets the lead by itself once, right
// after the chat was created; every later try is the user's choice. Session storage keeps the chat ids over a reload;
// without it, a reloaded page shows an ordinary single chat.
const KEY = "lanehouse.lead-starts";
// "taken": another chat leads, so this one is a single chat.
type LeadStart = { state: "waiting" | "sent" | "failed" | "taken"; commandId?: string; reason?: string };
const starts = reactive(new Map<string, LeadStart>(savedIds().map((id) => [id, { state: "failed" }])));

function savedIds(): string[] {
  try {
    const ids: unknown = JSON.parse(window.sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch { return []; }
}

function save() {
  const ids = [...starts].flatMap(([id, { state }]) => state === "taken" ? [] : [id]);
  try { window.sessionStorage.setItem(KEY, JSON.stringify(ids)); } catch { /* Only a reload needs it. */ }
}

export function startAsLead(sessionId: string) {
  starts.set(sessionId, { state: "waiting" });
  save();
}

export function leadStart(sessionId: string | undefined) {
  const state = sessionId ? starts.get(sessionId)?.state : undefined;
  return state === "waiting" || state === "sent" ? "setting" : state;
}

// Why the server refused, where it said so.
export function leadStartReason(sessionId: string | undefined) {
  return sessionId ? starts.get(sessionId)?.reason : undefined;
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

// Called on every roster or connection change. The roster decides; a receipt alone never says that the chat leads.
export function followLeadStarts(runtime: ClientRuntime, roster: ReturnType<typeof projectChats>, live: boolean) {
  for (const [sessionId, start] of starts) {
    // The roster after a reconnect is newer than any answer from before it.
    if (!live && start.state === "sent") start.state = "failed";
    const projectId = roster.chats.get(sessionId)?.projectId;
    if (!live || !projectId || start.state === "taken") continue;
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
  // After a lost receipt the same id goes out again, so the server does not do it twice. Its answer can be an old one.
  const old = start.commandId;
  const { id, receipt } = old ? { id: old, receipt: runtime.command(input, old) } : runtime.startCommand(input);
  start.commandId = id;
  const { status, detail } = await receipt.catch(() => ({ status: "outcome_unknown" as const, detail: undefined }));
  start.reason = detail;
  if (status !== "outcome_unknown") start.commandId = undefined;
  if (start.state === "sent" && (old || status !== "applied")) start.state = "failed";
}
