import { reactive, watch } from "vue";
import { CLAUDE_CHAT_DEFAULT, type LaneDraft, type SentEffort } from "@lanehouse/contracts";
import type { ClientRuntime } from "../runtime.ts";

// The start-a-lane forms this browser shows, with the user's edits: a card per draft of a lead, and per project the
// one the New lane dialog opens. They are kept here and not in the form, so a switch to another chat, or a dialog closed by
// mistake, keeps the edits and a start in flight. Browser memory only: a reload shows the lead's draft. The name and
// the task typed in New lane survive a reload of this tab.
// `folder`: the existing worktree the draft names or the user picked, offered again after New is picked.
// `leadChanged`: a new lead took over a form set to the old lead's folder; the form says so until the user picks a folder.
export type LaneCard = Omit<LaneDraft, "id" | "model" | "effort"> & { model: string; effort: SentEffort; leadSessionId: string; projectId?: string; draftId?: string; folder?: string; leadChanged?: boolean; starting: boolean; problem: string; modePicked?: boolean };
const drafted = new Map<string, LaneCard>();
const byHand = reactive(new Map<string, LaneCard>());
const STATUS_EVERY_MS = 2000;
const typedKey = (projectId: string) => "lanehouse.new-lane." + projectId;
const stops = new Map<string, () => void>();

function typedBefore(projectId: string): Pick<LaneCard, "name" | "task"> {
  try {
    const { name, task } = JSON.parse(window.sessionStorage.getItem(typedKey(projectId)) ?? "{}");
    return { ...(typeof name === "string" && { name }), task: typeof task === "string" ? task : "" };
  } catch { return { task: "" }; }
}
function keepTyped(projectId: string, { name, task }: Pick<LaneCard, "name" | "task">) {
  try { window.sessionStorage.setItem(typedKey(projectId), JSON.stringify({ name, task })); }
  catch { /* The form still keeps it until a reload. */ }
}
function dropTyped(projectId: string) {
  try { window.sessionStorage.removeItem(typedKey(projectId)); }
  catch { /* Nothing was kept. */ }
}
function forget(projectId: string) {
  stops.get(projectId)?.();
  stops.delete(projectId);
  byHand.delete(projectId);
  dropTyped(projectId);
}

// What a card's Model and Effort start on: a Claude lane on Lanehouse's default (Opus at medium), a Codex
// lane on Codex's own Default.
export function cardDefaults(agent: LaneCard["agent"]): Pick<LaneCard, "model" | "effort"> {
  return agent === "codex" ? { model: "default", effort: "default" } : { ...CLAUDE_CHAT_DEFAULT };
}

// The card for a lead's draft. Its fields are read once: a later view never resets what the user typed.
export function draftCard(leadSessionId: string, { id, ...fields }: LaneDraft): LaneCard {
  if (!drafted.has(id)) {
    // A draft on Claude Code's own model ("default") starts at Claude Code's own level too.
    const defaults = fields.model === "default" ? { model: "default", effort: "default" as const } : cardDefaults(fields.agent);
    drafted.set(id, reactive({ ...defaults, mode: "default", ...fields, leadSessionId, draftId: id, starting: false, problem: "",
      ...(fields.worktree !== "new" && { folder: fields.worktree }) }));
  }
  return drafted.get(id)!;
}

export function handCard(projectId: string | undefined) {
  return projectId ? byHand.get(projectId) : undefined;
}

// The project's form, started by its lead of now: a new lead takes over what is typed.
export function openHandCard(projectId: string, leadSessionId: string): LaneCard {
  const open = byHand.get(projectId);
  if (open) {
    // "here" is the lead's own folder, so with another lead it would silently mean another folder.
    if (open.leadSessionId !== leadSessionId && open.worktree === "here") {
      Object.assign(open, { worktree: "new", folder: undefined, leadChanged: true });
    }
    open.leadSessionId = leadSessionId;
  } else {
    byHand.set(projectId, { projectId, leadSessionId, role: "build", agent: "claude", worktree: "new", mode: "bypass",
      ...typedBefore(projectId), ...cardDefaults("claude"), starting: false, problem: "" });
    const card = byHand.get(projectId)!;
    stops.set(projectId, watch(() => [card.name, card.task], () => keepTyped(projectId, card)));
  }
  return byHand.get(projectId)!;
}

// Resolves with the new lane's chat once the lane runs, or with nothing when it did not start: `card.problem` says why.
export async function startCard(runtime: ClientRuntime, card: LaneCard): Promise<string | undefined> {
  if (card.starting) return;
  card.starting = true;
  card.problem = "";
  // A reload during the start must not offer the same lane again.
  if (card.projectId) dropTyped(card.projectId);
  const { leadSessionId, projectId, draftId, name, role, agent, worktree, task, model, effort, mode, modePicked } = card;
  // A Claude card names both, "default" (Claude Code's own) included: a lane started with neither gets Lanehouse's
  // default. A Codex card leaves out Codex's Default, as before.
  const claude = agent !== "codex";
  const { id, receipt } = runtime.startCommand({ op: "lane.start", args: { leadSessionId, ...(draftId && { draftId }), ...(name?.trim() && { name: name.trim() }), role, agent, worktree, task,
    ...((!draftId || modePicked) && mode && { mode }),
    ...((claude || model !== "default") && { model }), ...((claude || effort !== "default") && { effort }) } });
  let outcome = await receipt.catch(() => undefined);
  // A new worktree can take longer than the browser waits for a reply: the same command is asked about again, never
  // sent again, so a slow start cannot make a second lane.
  while (!outcome || outcome.status === "accepted") {
    await new Promise((resolve) => setTimeout(resolve, STATUS_EVERY_MS));
    const asked = await runtime.commandStatus(id).catch(() => undefined);
    // No answer means no connection, and NOT_READY a server that cannot look yet: the loop goes on until one answers.
    if (asked && asked.code !== "NOT_READY") outcome = asked;
  }
  // The lead's draft leaves the chat's view by itself; until then the card keeps saying it is starting.
  if (outcome.status === "applied") {
    if (projectId) forget(projectId);
    return outcome.result?.sessionId;
  }
  card.starting = false;
  if (outcome.code === "STALE_REQUEST" && draftId && !modePicked) {
    card.problem = "The lead's mode changed. Choose a mode for this lane and try again.";
    return;
  }
  if (projectId) keepTyped(projectId, card);
  if (outcome.code === "CAPACITY" && outcome.detail) {
    card.problem = outcome.detail;
    return;
  }
  card.problem = outcome.code === "COMMAND_NOT_FOUND" || outcome.status === "outcome_unknown"
    ? "It is not known whether the lane started. Check the Lanes view before you press Start lane again."
    : `Could not start the lane: ${outcome.detail || "Lanehouse refused it"}. Your fields are kept; fix it and press Start lane again.`;
}

export async function cancelCard(runtime: ClientRuntime, card: LaneCard) {
  if (card.starting) return;
  if (!card.draftId) {
    if (card.projectId) forget(card.projectId);
    return;
  }
  const receipt = await runtime.command({ op: "lane.draft_discard", args: { leadSessionId: card.leadSessionId, draftId: card.draftId } })
    .catch(() => undefined);
  if (receipt?.status !== "applied") card.problem = "Could not cancel this card. Try again.";
}
