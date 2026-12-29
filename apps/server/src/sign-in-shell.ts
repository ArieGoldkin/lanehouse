const LOGIN = {
  claude: { label: "claude auth login", args: ["auth", "login"] },
  codex: { label: "codex login", args: ["login"] },
} as const;

// This runs in a fresh PTY. The CLI and its arguments are data, including when the executable path has spaces.
const PROMPT = `
shell=$1
login_flag=$2
login_path=$3
label=$4
shift 4
trap ':' INT
printf '%s\\n' "$label" 'Press Enter to sign in.' 'Ctrl+D opens the shell.'
if IFS= read -r line; then
  PATH=\${login_path:-$PATH} "$@" || :
fi
trap - INT
exec "$shell" "$login_flag"
`;

export function signInShell(shell: readonly [string, "-l"], executable: string, provider: keyof typeof LOGIN, path = "") {
  const { label, args } = LOGIN[provider];
  return ["/bin/sh", "-c", PROMPT, "lanehouse-sign-in", ...shell, path, label, executable, ...args];
}
