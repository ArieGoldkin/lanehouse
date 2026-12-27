import type { getSessionMessages, SessionMessage, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import type { Stats } from "node:fs";
import { realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { is } from "valibot";
import { IdSchema, type ChatCompaction } from "../../../../../packages/contracts/src/index.ts";
import { openChild, transcriptFolder } from "./step-output.ts";
import { helperText, internalSavedUser, record, textContent } from "./timeline.ts";
import { compactionCounts } from "./waiting.ts";

export type DisplayMessage = SessionMessage & { compaction?: ChatCompaction; olderReadable?: true; timestamp?: unknown; toolUseResult?: unknown };
type Boundary = { uuid: string; parent?: string; timestamp: unknown; compaction: ChatCompaction };
const BLOCK_BYTES = 64 * 1024;
const RECORD_LIMIT = 32 * 1024 * 1024;

const fingerprint = (file: Stats) => [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(":");

export class CompactHistory {
  private cache = new Map<string, { stamp: string; messages?: DisplayMessage[] }>();

  async read(config: string, cwd: string, id: string, messages: typeof getSessionMessages) {
    const folder = transcriptFolder(cwd);
    if (!folder || !is(IdSchema, id)) return;
    let file: FileHandle | undefined;
    try {
      const root = await realpath(config);
      const parts = [...folder, id + ".jsonl"];
      file = await openChild(root, parts);
      const before = await file?.stat();
      if (!file || !before?.isFile() || before.nlink !== 1) return;
      const stamp = fingerprint(before), path = join(root, ...parts);
      const cached = this.cache.get(path);
      if (cached?.stamp === stamp) return cached.messages;
      const entries = await readRecords(file, before.size, id);
      if (!entries) return;
      const after = await file.stat();
      // The read stops at the original size. An append needs a new projection on the next read.
      const grew = after.ino === before.ino && after.dev === before.dev && after.size > before.size;
      if (after.nlink !== 1 || !grew && fingerprint(after) !== stamp) return;
      const { boundaries, main } = joinBoundaries(entries, id);
      const rows = boundaries.size || entries.some(({ toolUseResult }) => historyToolResult(toolUseResult)) ? await messages(id, { dir: cwd, includeSystemMessages: true,
        sessionStore: { load: async () => entries, append: async () => { throw new Error("Read-only history"); } } }) : undefined;
      const result = rows && placeBoundaries(rows, boundaries, id, entries, main);
      this.cache.delete(path);
      this.cache.set(path, { stamp, messages: result });
      if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!);
      return result;
    } catch {
      // Use the regular SDK history when the extra transcript data is unavailable.
      return;
    } finally {
      await file?.close().catch(() => undefined);
    }
  }
}

async function readRecords(file: FileHandle, size: number, id: string) {
  const entries: SessionStoreEntry[] = [];
  const bytes = Buffer.allocUnsafe(BLOCK_BYTES);
  const decoder = new TextDecoder();
  let rest = "";
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, 0, Math.min(bytes.length, size - offset), offset);
    if (!bytesRead) return;
    offset += bytesRead;
    const lines = (rest + decoder.decode(bytes.subarray(0, bytesRead), { stream: offset < size })).split("\n");
    rest = lines.pop()!;
    if (offset === size && rest) lines.push(rest);
    if (rest.length > RECORD_LIMIT) return;
    for (const line of lines) {
      if (line.length > RECORD_LIMIT) return;
      if (!line) continue;
      try {
        const entry = record(JSON.parse(line));
        if (typeof entry.type === "string" && (entry.sessionId === undefined || entry.sessionId === id) &&
            !entry.isSidechain && !entry.teamName && !entry.parentAgentId && !entry.parentToolUseId) {
          entries.push({ ...entry, type: entry.type });
        }
      } catch { /* A partial or malformed record carries no display data. */ }
    }
  }
  return entries;
}

function joinBoundaries(entries: SessionStoreEntry[], id: string) {
  const main = new Map<string, number>();
  const boundaries = new Map<string, Boundary>();
  for (const [index, entry] of entries.entries()) {
    const { uuid, logicalParentUuid, timestamp } = entry;
    if (typeof uuid !== "string" || entry.sessionId !== id || main.has(uuid)) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary" && is(IdSchema, uuid)) {
      const { preTokens, postTokens, preservedMessages, preservedSegment } = record(entry.compactMetadata);
      const keep = record(preservedMessages).uuids;
      const retained = Array.isArray(keep) ? keep : [record(preservedSegment).tailUuid];
      const parent = entry.parentUuid === null && typeof logicalParentUuid === "string" && main.has(logicalParentUuid)
        ? linkHistory(entries, main, [logicalParentUuid, ...retained]) : undefined;
      boundaries.set(uuid, { uuid, timestamp, parent, compaction: compactionCounts(preTokens, postTokens) });
      // Restore the chronological link for display. The SDK can then filter the older rows as it filters the newer ones.
      if (parent) entries[index] = { ...entry, parentUuid: parent, compactMetadata: undefined };
    }
    main.set(uuid, index);
  }
  return { boundaries, main };
}

function previousIndex(entries: SessionStoreEntry[], main: Map<string, number>, index: number) {
  const { parentUuid } = entries[index]!;
  const parent = typeof parentUuid === "string" ? main.get(parentUuid) : undefined;
  return parent !== undefined && parent < index ? parent : undefined;
}

// The provider can preserve rows whose stored parents do not form a single chain.
// Use only the ancestry of its logical parent and the main-transcript rows it explicitly preserved.
function linkHistory(entries: SessionStoreEntry[], main: Map<string, number>, tips: unknown[]) {
  const included = new Set<number>();
  for (const tip of tips) {
    let index = typeof tip === "string" ? main.get(tip) : undefined;
    while (index !== undefined && !included.has(index)) {
      included.add(index);
      index = previousIndex(entries, main, index);
    }
  }
  let parent: string | null = null;
  for (const index of [...included].sort((a, b) => a - b)) {
    const entry = entries[index]!;
    if (entry.parentUuid !== parent) entries[index] = { ...entry, parentUuid: parent };
    parent = entry.uuid!;
  }
  return parent ?? undefined;
}

function historyToolResult(value: unknown) {
  const detail = record(value);
  if (detail.answers) return detail;
  if (detail.status === "completed" && Array.isArray(detail.content)) {
    return { status: detail.status, content: textContent(detail.content).slice(0, 2001), agentId: helperText(detail.agentId),
      prompt: typeof detail.prompt === "string" ? detail.prompt.slice(0, 2001) : undefined, totalDurationMs: detail.totalDurationMs };
  }
}

function placeBoundaries(rows: SessionMessage[], boundaries: Map<string, Boundary>, id: string,
  entries: SessionStoreEntry[], main: Map<string, number>) {
  const marked = new Set<string>();
  const shown: DisplayMessage[] = [];
  let older = false;
  for (const row of rows) {
    if (row.session_id !== id || row.parent_agent_id || row.parent_tool_use_id) continue;
    const boundary = row.type === "system" ? boundaries.get(row.uuid) : undefined;
    if (boundary && !marked.has(row.uuid)) {
      shown.push({ ...row, compaction: boundary.compaction, ...(older && boundary.parent && { olderReadable: true }) });
      marked.add(row.uuid);
    } else if (row.type !== "system") {
      const raw = entries[main.get(row.uuid) ?? -1];
      const toolUseResult = historyToolResult(raw?.toolUseResult);
      shown.push(row.type === "user" && toolUseResult ? { ...row, toolUseResult } : row);
      older ||= !internalSavedUser(row) && !!textContent(record(row.message).content).trim() && record(row).isSynthetic !== true;
    }
  }
  // A compaction followed only by attachments can have no newer message for the SDK to choose as its history tip.
  for (const { uuid, timestamp, parent, compaction } of boundaries.values()) {
    if (marked.has(uuid) || !parent) continue;
    let index = main.get(parent);
    const tail = shown.at(-1)?.uuid;
    while (index !== undefined && entries[index]!.uuid !== tail) index = previousIndex(entries, main, index);
    if (index === undefined) continue;
    shown.push({ type: "system", uuid, session_id: id, message: undefined, parent_agent_id: null,
      parent_tool_use_id: null, compaction, timestamp, ...(older && { olderReadable: true }) });
  }
  return shown;
}
