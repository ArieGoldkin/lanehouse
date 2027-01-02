import { existsSync, readFileSync } from "node:fs";

// The fake app server's records for one state file, in order: "init" (an initialize, failed or not), "launch" (its
// arguments, once initialized), "start" (a turn's permission fields) "thread" (a thread/start or thread/resume's params) "inject" (a thread/inject_items' params)
// "model" (the model and effort a turn named), or "group" (the app server and a background child's PIDs).
export function fakeRecords<T>(statePath: string, kind: "skills" | "input" | "steer-input" | "init" | "launch" | "start" | "thread" | "inject" | "model" | "modes" | "collaboration" | "group" | "approval-decision" | "account" | "helper-child" | "helper-stop" | "helper-list"): T[] {
  const log = `${statePath}.log`;
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { kind: string; value: T })
    .filter((entry) => entry.kind === kind).map(({ value }) => value);
}
