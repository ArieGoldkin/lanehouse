// Credential paths that make a file protected in Review.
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
