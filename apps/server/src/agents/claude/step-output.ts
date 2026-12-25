import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { CHAT_STEP_OUTPUT_BYTES, IdSchema } from "../../../../../packages/contracts/src/index.ts";
import { safeParse } from "valibot";
import { PEEK_HISTORY_FILE_BYTES, record, spilledOutput, textContent } from "./timeline.ts";
import type { SavedStepOutput } from "../chat-core.ts";

type ResultIdentity = { sessionId: string; cwd: string; messageId: string; toolUseId: string };
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DARWIN_NOFOLLOW_ANY = 0x20000000;

// The SDK supplies the verified result UUID but omits local spill metadata from its history projection.
export async function readSpilledStep(config: string, identity: ResultIdentity): Promise<SavedStepOutput | undefined> {
  const { sessionId, cwd, messageId, toolUseId } = identity;
  if (!safeParse(IdSchema, sessionId).success || !safeParse(IdSchema, messageId).success) return;
  try {
    const root = await realpath(config);
    const folder = transcriptFolder(cwd);
    if (!folder) return;
    const transcript = await readRange(root, [...folder, sessionId + ".jsonl"], PEEK_HISTORY_FILE_BYTES, false);
    if (!transcript) return;
    const matches = transcript.text.split("\n").filter((line) => line.includes(messageId)).flatMap((line) => {
      try {
        const entry = record(JSON.parse(line));
        if (entry.uuid !== messageId || entry.sessionId !== sessionId || entry.type !== "user" || entry.isSidechain) return [];
        const content = record(entry.message).content;
        if (!Array.isArray(content)) return [];
        return content.map(record).filter((block) => block.type === "tool_result" && block.tool_use_id === toolUseId)
          .map((block) => ({ block, detail: record(entry.toolUseResult) }));
      } catch { return []; }
    });
    if (matches.length !== 1) return;
    const { block, detail } = matches[0]!;
    const wrapper = textContent(block.content);
    const preview = spilledOutput(wrapper, detail);
    const persisted = typeof detail.persistedOutputPath === "string" ? detail.persistedOutputPath
      : wrapper.startsWith("<persisted-output>") ? /Full output saved to: ([^\r\n<]+)/u.exec(wrapper)?.[1]?.trim()
      : undefined;
    const name = persisted ? basename(persisted) : "";
    const safe = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,185}\.(?:txt|json)$/u.test(name) && !/\.env(?:[._-]|$)/iu.test(name);
    const saved = safe ? await readRange(root, [...folder, sessionId, "tool-results", name], CHAT_STEP_OUTPUT_BYTES, true) : undefined;
    if (!saved) return preview?.excerpt
      ? { text: preview.excerpt, partial: "missing", totalBytes: preview.totalBytes } : undefined;
    const totalBytes = Math.max(preview?.exactBytes ?? 0, saved.totalBytes);
    return { ...saved, totalBytes, partial: saved.partial ?? (totalBytes > saved.totalBytes ? "provider" : undefined) };
  } catch {
    return;
  }
}

export function transcriptFolder(cwd: string) {
  let project = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (!project) return;
  if (project.length > 200) {
    let hash = 0;
    for (let i = 0; i < cwd.length; i++) hash = (Math.imul(hash, 31) + cwd.charCodeAt(i)) | 0;
    project = project.slice(0, 200) + "-" + Math.abs(hash).toString(36);
  }
  return ["projects", project];
}

export async function openChild(root: string, parts: string[]) {
  if (process.platform === "darwin") return open(join(root, ...parts), constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY);
  if (process.platform !== "linux") return;
  // On Linux each lookup is relative to an already opened directory. Only the kernel's fd links are followed.
  const dirFlags = READ_FLAGS | constants.O_DIRECTORY;
  let dir = await open(root, dirFlags);
  try {
    for (const name of parts.slice(0, -1)) {
      const next = await open("/proc/self/fd/" + dir.fd + "/" + name, dirFlags);
      await dir.close();
      dir = next;
    }
    return await open("/proc/self/fd/" + dir.fd + "/" + parts.at(-1), READ_FLAGS);
  } finally {
    await dir.close();
  }
}

async function readRange(root: string, parts: string[], max: number, tail: boolean):
  Promise<(SavedStepOutput & { totalBytes: number }) | undefined> {
  let file: FileHandle | undefined;
  try {
    file = await openChild(root, parts);
    if (!file) return;
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || (!tail && before.size > max)) return;
    const start = Math.max(0, before.size - max);
    const bytes = Buffer.alloc(before.size - start);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, start + offset);
      if (bytesRead === 0) return;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return;
    let first = 0;
    if (start) while (first < bytes.length && (bytes[first]! & 0xc0) === 0x80) first++;
    return { text: bytes.subarray(first).toString("utf8"), totalBytes: before.size, ...(start > 0 && { partial: "limit" }) };
  } catch {
    return;
  } finally {
    await file?.close().catch(() => undefined);
  }
}
