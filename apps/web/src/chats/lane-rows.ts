import { Check, Circle, CircleAlert, CircleHelp } from "lucide-vue-next";
import type { Lane } from "@lanehouse/contracts";
import type { ThreadRow } from "./conversation.ts";
import { compareTimes, type ChatProject } from "./model.ts";

export const laneWord = (word: string) => word.toLowerCase().replaceAll("_", " ");

// A historical report uses its own word. A live lane's state takes precedence over a saved report.
export function laneMark(word: string, state: Lane["state"] | "started" = "reported") {
  if (state === "starting" || state === "working") return { icon: undefined, color: "var(--blue)" };
  if (state === "closed" || state === "started") return { icon: Circle, color: "var(--muted)" };
  if (state === "stopped" || state === "ended_without_status" || word === "queue paused" || word.toUpperCase() === "BLOCKED") {
    return { icon: CircleAlert, color: "var(--amber)" };
  }
  if (state === "reported" && word.toUpperCase().startsWith("DONE")) return { icon: Check, color: "var(--green)" };
  return { icon: CircleHelp, color: "var(--amber)" };
}

// One row per lane in the lead's thread, placed at the time the lane started. Only the web places it: no
// runtime or transcript change. A row goes before the first entry that is newer than the lane, so a lane older than
// the loaded page is at its top and one newer than every entry is at its end. An entry with no time never moves one.
export type LaneThreadRow = { id: string; kind: "lane"; lane: Lane };

export function placeLaneRows(rows: readonly ThreadRow[], lanes: readonly Lane[]): (ThreadRow | LaneThreadRow)[] {
  if (!lanes.length) return [...rows];
  // Instants, not text: a whole-second stamp and a millisecond stamp do not sort as strings.
  const waiting = [...lanes].sort((a, b) => compareTimes(a.startedAt, b.startedAt) || a.id.localeCompare(b.id));
  const placed: (ThreadRow | LaneThreadRow)[] = [];
  for (const row of rows) {
    const at = row.kind === "entry" ? row.entry.at : row.entries[0]?.at;
    const timed = !!at && !Number.isNaN(Date.parse(at));
    while (timed && waiting.length && compareTimes(waiting[0]!.startedAt, at!) < 0) placed.push(laneRow(waiting.shift()!));
    placed.push(row);
  }
  return [...placed, ...waiting.map(laneRow)];
}

export function laneRowId(lane: Pick<Lane, "id">) { return `lane:${lane.id}`; }

function laneRow(lane: Lane): LaneThreadRow {
  return { id: laneRowId(lane), kind: "lane", lane };
}

// Only the project lead's own room shows lane rows, and only for lanes its agent started, open or kept closed.
export function lanesStartedBy(project: ChatProject, chatId: string | undefined, agentId: string | undefined): Lane[] {
  if (!chatId || !agentId || chatId !== project.leadChat?.id) return [];
  return [...project.lanes.map((chat) => chat.lane!), ...project.closedLanes.map(({ lane }) => lane)]
    .filter((lane) => lane.parentAgentId === agentId);
}
