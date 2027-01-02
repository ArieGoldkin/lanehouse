import { reactive } from "vue";

// After Make lead or Stop being lead, each chat the change touches says when its agent hears of it.
// Browser memory only: the hint goes when a message sent while it showed is applied, when the agent has a newer message
// from elsewhere (a lane's report), or on reload. `at`: when the lead changed.
// Each hint has its own generation, so a send started under an older hint cannot clear a newer one.
const hints = reactive(new Map<string, { project: string; leads: boolean; generation: number; at: number }>());
let generations = 0;

export const leadHintText = (project: string, leads: boolean, agent = "Claude") => leads
  ? `This chat now leads ${project}. ${agent} is told on your next message.`
  : `This chat no longer leads ${project}. ${agent} is told on your next message.`;

// An applied lead change: `sessionId` is the new lead (null when stopped), `previous` the lead it replaced.
export function noteLeadChange(project: string, sessionId: string | null, previous: string | null) {
  if (previous && previous !== sessionId) hints.set(previous, { project, leads: false, generation: ++generations, at: Date.now() });
  if (sessionId) hints.set(sessionId, { project, leads: true, generation: ++generations, at: Date.now() });
}

export function leadHint(sessionId: string | undefined, agent?: string) {
  const hint = sessionId ? hints.get(sessionId) : undefined;
  return hint && leadHintText(hint.project, hint.leads, agent);
}

// True once the agent has a message that came after the lead change.
export function leadHintTold(sessionId: string | undefined, sentAt: string | undefined) {
  const hint = sessionId ? hints.get(sessionId) : undefined;
  return !!hint && !!sentAt && Date.parse(sentAt) > hint.at;
}

export function leadHintGeneration(sessionId: string | undefined) {
  return sessionId ? hints.get(sessionId)?.generation : undefined;
}

// Clears the hint only if it is still the one with this generation.
export function clearLeadHint(sessionId: string | undefined, generation: number | undefined) {
  if (sessionId && generation !== undefined && hints.get(sessionId)?.generation === generation) hints.delete(sessionId);
}
