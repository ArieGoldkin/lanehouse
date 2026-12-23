import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Credentials under HOME that a chat's commands neither read nor write, one list for Claude and Codex chats
// (claude/isolation.ts, codex/isolation.ts). With no ssh keys and no GitHub or GitLab login, a chat cannot push or reach
// either as the user; pushes go through a terminal. Codex's ChatGPT sign-in is here too.
export const SECRET_PATHS = [
  ".ssh", ".aws", ".config/gh", ".config/glab-cli", "Library/Application Support/glab-cli", ".netrc", ".gnupg",
  ".git-credentials", ".docker/config.json", ".kube", ".npmrc", ".pypirc", "Library/Keychains", ".codex/auth.json",
] as const;

const ENV_NAME = /^(?:\.env)|\.env(?:[._-]|$)/iu;
const KEY_FILE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-]|$)|\.pgpass$|\.htpasswd$|auth\.json$|(?:secrets|credentials)\.(?:py|rb|lua|php)$)|\.(?:pem|key|p12|pfx|ppk|tfvars)$/u;
const SECRET_WORD = /(?:^|[._-])(?:api[-_]?keys?|deploy[-_]?keys?|private[-_]?keys?|service[-_]?accounts?|credentials?|secrets?|keys?|tokens?|passwords?|passwd)(?:[._-]|$)/u;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte|css|s[ac]ss|less|html|go|rs|py|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|lua|sql)$/u;

export function reviewEnvName(path: string) {
  return path.split("/").some((part) => ENV_NAME.test(part));
}

export function reviewSecretName(path: string) {
  // accessToken counts as access-token.
  const parts = path.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase().split("/");
  const joined = "/" + path.toLowerCase() + "/";
  return reviewEnvName(path) || parts.some((part) => KEY_FILE.test(part)) ||
    SECRET_PATHS.some((name) => joined.includes("/" + name.toLowerCase() + "/")) ||
    (!SOURCE_EXTENSION.test(parts.at(-1) ?? "") && parts.some((part) => SECRET_WORD.test(part)));
}

// The list above under `home`, plus the `tokens` file or folder any tool keeps in its own ~/.config folder. ~/.config
// is read once, as a chat starts: one that appears later is kept out from the chat's next start. A link named `tokens`
// counts, wherever it leads; the callers deny its target too. A ~/.config that cannot be read adds none, and the chat
// still starts.
export function secretPaths(home: string): string[] {
  const config = join(home, ".config");
  let tools: string[] = [];
  try {
    tools = readdirSync(config);
  } catch {
    // Missing or unreadable: the fixed list still holds.
  }
  return [...SECRET_PATHS.map((path) => join(home, path)),
    ...tools.map((tool) => join(config, tool, "tokens")).filter(mayExist)];
}

// False only when the path is surely not there: one that cannot be checked is denied as well.
function mayExist(path: string) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}
