import { createHash } from "node:crypto";
import { type ChatEntry, chatPromptCommandId, statusToken } from "../../../../packages/contracts/src/index.ts";

// A lane's report is an ordinary message to the agent, and a card to the user. Claude saves a message under the id
// Lanehouse gave it, so the id itself says that Lanehouse wrote this text: it is a UUIDv7 whose random bits are a
// digest of its time and the text. Nothing is stored, it holds after a restart, and the same words typed by a person
// have a random id.
let last = 0;
export function reportPromptId(text: string): string {
  // Never the same millisecond twice, so two equal reports have two ids.
  last = Math.max(Date.now(), last + 1);
  return digestId(last.toString(16).padStart(12, "0"), text);
}

function digestId(time: string, text: string) {
  const hex = createHash("sha256").update(`lanehouse lane report\0${time}\0${text}`).digest("hex");
  const variant = (8 + (Number.parseInt(hex[3]!, 16) & 3)).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${hex.slice(0, 3)}-${variant}${hex.slice(4, 7)}-${hex.slice(7, 19)}`;
}

// The text is read only once its id shows that Lanehouse wrote it (WAKE_TEXT).
export function reportOf(entryId: string, text: string): ChatEntry["report"] {
  const id = chatPromptCommandId(entryId);
  if (id !== digestId(id.slice(0, 8) + id.slice(9, 13), text)) return;
  const ask = /^Automatic question from Lanehouse about lane ([0-9a-f]{8}) "([^"\n]*)"\.[^\n]*\n[^\n]*\nLane question text begins\nq1 ([^\n]+)/u.exec(text);
  if (ask) return { lane: ask[1]!, title: ask[2]!.slice(0, 120), word: "asks", line: ask[3]!.slice(0, 240).toWellFormed(), question: true };
  const [, lane, title, line] = /^Lane ([0-9a-f]{8}) "([^"]*)" ended its turn with: (.*)$/mu.exec(text) ?? [];
  const status = statusToken(line);
  return lane && status ? { lane, title: title!, word: status.word, line: status.rest.trim() } : undefined;
}
