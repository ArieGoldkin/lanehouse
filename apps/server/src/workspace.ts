import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { ChatSettings, Session } from "../../../packages/contracts/src/index.ts";
import type { StateStore } from "./store.ts";

export function isWorkspaceCwd(workspaceRoot: string, cwd: unknown) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return false;
  try {
    return isWithinWorkspace(workspaceRoot, realpathSync(cwd));
  } catch {
    return false;
  }
}

/** Both paths are canonical. The workspace root is fixed at registration. */
export function isWithinWorkspace(workspaceRoot: string, canonicalPath: string) {
  const fromRoot = relative(workspaceRoot, canonicalPath);
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

// `chatSettings`: what a new chat starts with (a Claude chat: Lanehouse's default model and level).
export function createSession(
  store: StateStore, projectRoot: string, worktreeRoot: string, title: string, chatSettings?: ChatSettings,
): Session {
  const project = store.ensureProject(projectRoot);
  let worktree = store.findWorktree(project.id, worktreeRoot);
  if (!worktree) {
    worktree = { id: crypto.randomUUID(), projectId: project.id, root: worktreeRoot };
    store.put({ entity: "worktree", value: worktree });
  }
  const now = new Date().toISOString();
  const session: Session = {
    id: crypto.randomUUID(), projectId: project.id, worktreeId: worktree.id,
    title, createdAt: now, updatedAt: now, ...(chatSettings && { chatSettings: { ...chatSettings } }),
  };
  store.put({ entity: "session", value: session });
  return session;
}
