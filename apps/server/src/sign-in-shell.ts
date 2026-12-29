const LOGIN = {
  claude: { product: "Claude Code", label: "claude auth login", args: ["auth", "login"] },
  codex: { product: "Codex", label: "codex login", args: ["login"] },
} as const;

// This runs in a fresh PTY. The CLI and its arguments are data, including when the executable path has spaces.
const PROMPT = `
shell=$1
login_flag=$2
login_path=$3
product=$4
label=$5
shift 5
trap 'exec "$shell" "$login_flag"' INT
printf '%s\\n' "Press Enter to sign in to $product." "Runs: $label" 'Ctrl+D skips this and opens the shell.'
if IFS= read -r line; then
  PATH=\${login_path:-$PATH} "$@" || :
fi
trap - INT
exec "$shell" "$login_flag"
`;

export function signInShell(shell: readonly [string, "-l"], executable: string, provider: keyof typeof LOGIN, path = "") {
  const { product, label, args } = LOGIN[provider];
  return ["/bin/sh", "-c", PROMPT, "lanehouse-sign-in", ...shell, path, product, label, executable, ...args];
}
