import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

export function accountLoginShell(): string | null {
  if (process.platform !== "darwin") return null;
  // The runtime can return the inherited SHELL from userInfo(). Read the macOS account record directly.
  try {
    const fields = execFileSync("/usr/bin/id", ["-P"], {
      encoding: "utf8", timeout: 1000, maxBuffer: 8192, stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd().split(":");
    const shell = fields.at(-1);
    return fields.length === 10 && shell && isAbsolute(shell) ? shell : null;
  } catch {
    return null;
  }
}

export function loginShell(
  accountShell: string | null, inheritedShell: string | undefined, warn = console.warn, failed?: string,
): string {
  const candidates = [accountShell, inheritedShell, "/bin/zsh", "/bin/bash", "/bin/sh"];
  const shell = candidates.find((candidate): candidate is string => candidate !== failed && executableShell(candidate));
  if (!shell) throw new Error("No executable login shell was found.");
  if (accountShell && shell !== accountShell) {
    warn(`The account shell ${JSON.stringify(accountShell)} is unavailable. Using ${JSON.stringify(shell)}.`);
  }
  return shell;
}

function executableShell(path: string | null | undefined): path is string {
  if (!path || !isAbsolute(path)) return false;
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}
