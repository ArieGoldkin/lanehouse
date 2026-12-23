import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { CHAT_APPROVAL_FILE_BYTES } from "../../../../../packages/contracts/src/index.ts";

export type PlanFile = { plan: string; path: string } | "too_large";

// Claude Code may call ExitPlanMode with an empty input after writing the plan to its plans folder.
// Every Claude session on the machine shares that folder, so the file is never guessed from the folder:
// it is the one this chat wrote this turn, or the one the request names. When both are known they must
// be the same file. It is read only when it is a direct child `.md` of the plans folder and a regular,
// singly linked file whose last path component is not a symlink. The plans folder itself is resolved
// once with realpath; a same-user swap of a parent folder between that and the open is not defended.

export function planHash(plan: string) {
  return createHash("sha256").update(plan).digest("hex");
}

export function isPlanChild(plansDir: string | undefined, path: unknown): path is string {
  if (!plansDir || !isAbsolute(plansDir) || typeof path !== "string" || !isAbsolute(path) ||
      !path.endsWith(".md") || path.length > 1024) return false;
  try {
    return realpathSync(dirname(path)) === realpathSync(plansDir);
  } catch {
    return false;
  }
}

export function readPlanFile(plansDir: string | undefined, written: string | undefined, named: unknown):
  PlanFile | undefined {
  const path = written ?? named;
  if (!isPlanChild(plansDir, path)) return;
  try {
    const root = realpathSync(plansDir!);
    const file = join(root, basename(path));
    // The CLI uses the file the request names; never show a different one for approval.
    if (written !== undefined && named !== undefined &&
        (!isPlanChild(plansDir, named) || join(root, basename(named)) !== file)) return;
    if (!lstatSync(file).isFile()) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      if (stat.size > CHAT_APPROVAL_FILE_BYTES) return "too_large";
      const buffer = Buffer.alloc(CHAT_APPROVAL_FILE_BYTES + 1);
      let length = 0;
      for (let read = 1; read > 0 && length < buffer.length;) {
        read = readSync(fd, buffer, length, buffer.length - length, null);
        length += read;
      }
      if (length > CHAT_APPROVAL_FILE_BYTES) return "too_large";
      return { plan: new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)), path: file };
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}
