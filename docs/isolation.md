# Isolation of chats

What Lanehouse keeps a chat from, how, and what stays open. It is a fence against mistakes and injected instructions,
not an operating-system boundary.

## Permission prompts

**Ask permissions** is Claude Code's own setting: it asks only for what your Claude Code rules and hooks did not already
allow. A `PreToolUse` hook that answers "allow" therefore means no approval card. To get a card anyway, add an `ask` rule,
for example `{"permissions":{"ask":["Write","Bash(git push *)"]}}` in the project's `.claude/settings.json`; an `ask` rule
wins over a hook's "allow". Commit the file: a lane in a new worktree sees only what is committed. The `ask` rules in
this repository's own `.claude/settings.json` are a prompt aid, not a security boundary: they match command text, so
forms such as `rm -fR`, `git branch -fD` or `find -delete` slip past them.

## Full access

New Claude and Codex chats you start default to **Full access** so they can use your tools as they would in your
terminal. Lanehouse remembers the last chat mode you chose in that project in this browser. Open the model and mode
menu and choose **Ask permissions**, or another sandboxed mode, to put limits on the chat. Existing chats keep their
mode. Claude and Codex resume the same conversation in a new process between turns when you change its access.
The old chat token is revoked at the switch. The next Full access process gets its token at a separate path,
outside the token file the previous sandboxed process could read.

Full access runs with your account's file access, logins and network, including access to Lanehouse's state folder.
A bad instruction in a file or web page can tell the agent to use those logins. A Full access lane can do the same
while it works without you watching. A lane you start from the page shows its mode before it starts. A lane started
by an agent inherits that agent's access. A sandboxed agent cannot start or send work to a Full access lane.
You can still send work to the lane from the page. The local launch token represents you. A client using it can
start a Full access lane for a Full access lead by leaving the mode out. Full access lanes handle their own commits.
The lane row says when work remains uncommitted at **DONE**.

A sandboxed lane can still wake the project's Full access lead with a report. The report is text written by the
sandboxed agent. The lead reads it in a conversation that can use your files, logins and network.

Claude runs with its own settings. If those settings turn off bypass permissions, Lanehouse asks Claude to use
Auto, where Claude reviews risky steps itself. The chat and its picker disclose that review. If Claude refuses the
required mode, Lanehouse keeps the message unsent. An explicit ask rule can still show a card in bypass mode,
and tool hooks still apply. Ordinary allowed calls skip the approval callback.
[Claude Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)

## Sandboxed Claude chats

Claude chats and lanes in a sandboxed mode (Ask permissions, Accept edits,
Plan, Auto) run with these settings in Claude Code's flag layer, which wins over your user, project and local
settings.

- Bash runs in Claude Code's sandbox, and no command can ask to run outside it. It can neither read nor write Lanehouse's
  state folder or any other `~/.lanehouse*` entry (a lane still uses its own worktree, though not the other lanes'
  worktrees, and each chat its own token),
  nor `~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.config/glab-cli`, `~/.netrc`, `~/.gnupg`, `~/.git-credentials`,
  `~/.docker/config.json`, `~/.kube`, `~/.npmrc`, `~/.pypirc`, `~/Library/Keychains` and
  `~/.codex/auth.json`, nor a file or folder named `tokens` in any tool's own folder under `~/.config` (one that was
  there when the chat's agent last started; none, if `~/.config` could not be listed then). A link is refused at its
  target too. So a chat cannot read your `gh` or `glab` login in its usual place, the tool's default folder or, for
  `gh`, the macOS Keychain; a login you keep in another folder is not covered. `git push` over ssh does not work from a
  sandboxed chat. It can ask you to switch it to **Full access** when it needs more. Ports on 127.0.0.1 stay open,
  so tests and dev servers can bind them. A sandbox network request shows the host and the port when Claude supplies it.
  **Allow for this chat** covers any port on that host until the running Claude process restarts. You can also deny the request.
  Unix sockets are closed.
- Read, Grep, Glob and the edit tools stay inside the chat's folder. Outside it they read only Claude Code's plan
  files, skills and plugin files, and, for a lane in a worktree, the main checkout's `.git`. A worktree's Bash may
  write that `.git` (to commit) only when its `.git` file leads to the repository of the project Lanehouse recorded;
  otherwise commits from it fail. A lane can use git as usual there (commit, `commit <path>`, stash, rebase,
  cherry-pick, revert, bisect), but it cannot write its worktree's own `.git` file, with Bash or the file tools.
- No MCP server runs: each one is denied by name and every remote one by URL, `mcp__*` tools are off, and project
  `.mcp.json` servers and claude.ai connectors are off. A chat cannot write its folder's `.mcp.json` (in any letter
  case), with the file tools or Bash, in any mode.
- The `lanehouse` command reaches its server through `LANEHOUSE_URL`, since the chat cannot read `launch.json`.
- A chat does not start, and a running chat takes no message, while a managed, user, project or local settings file sets
  `sandbox.excludedCommands`: those commands would run outside the sandbox. The chat names the file; remove the key
  there and send again.

What this leaves open: Bash can read any file of yours that the list above does not name, other tools' logins included;
hooks (yours and your plugins') run outside the sandbox and can read what the chat cannot, and a `PreToolUse` hook that
allows every Bash call means Ask permissions shows no card for Bash, only the sandbox; a chat can reach every port on
127.0.0.1, including other local services such as a database or a dev server; a chat can write `CLAUDE.md` and plain files in
`.claude/` (not settings) in its folder, which the next chat there loads; **Open terminal** runs Claude without these
settings; a lane in a worktree can write its main checkout's `.git` except the paths Lanehouse names: the config,
`config.worktree`, hooks, `info`, `modules`, `commondir`, the main checkout's HEAD and index, and the git folder of each
lane that existed when its chat started. So it can write objects, refs (other branches' too), logs, `packed-refs`, its
own git folder and any new file there, and it can leave a rebase stopped with its own todo list, whose
`exec` lines run if you type `git rebase --continue` in that worktree; a lane cannot list the other lanes' worktrees,
but it can read their
committed and staged content through the shared `.git` (for example `git show lanehouse/<branch>:<file>`); in a folder
whose path has a space, brackets or a glob character, the file tools are not kept from its `.mcp.json` (Bash still
is); and agents you run outside Lanehouse are not limited at all.

## Lanehouse's own git

Lanehouse runs git outside every sandbox: to make a worktree, to check
it before removal, to remove it, to commit a Codex lane's work, and to read what a chat changed for `lane read` and
**Changes**. Each call passes `-c core.fsmonitor=false -c core.hooksPath=/dev/null`, and turns
off by name every hook that the configs it reads define (`hook.<name>.command`), so no hook or fsmonitor command runs,
except as the known limits below say. This changes one thing you may rely on: a new worktree no longer runs the
project's `post-checkout` hook (or any
other hook, from the hooks folder or from config), and Lanehouse's commit for a Codex lane runs no `pre-commit`,
`commit-msg` or `post-commit` hook; its calls also pass `-c gc.auto=0 -c maintenance.auto=false`. If your project uses
one to set up a checkout, such as installing
dependencies or generating files, run it yourself in the new worktree. Filters such as Git LFS still run when Lanehouse
makes, checks, commits or removes a worktree. The reads for `lane read`, **Changes**, and **Review** turn off, by name, every filter
the config holds when the read starts; one that comes into the config during a read can still run. They call no external
diff or textconv, fetch nothing, and leave the index as it is. So for a file with a filter, such as
Git LFS, they cannot tell whether it changed once it was touched: they say "not checked (filter)". One nobody touched is
clean. Review checks each file against a fresh Changes list and bounds the patch before paging it to the browser.
It hides previews for environment and credential names, including the old name of a move. The preview rejects
symbolic links, linked parent folders and nonregular files. A changed patch between pages requires rereading that file.
An outside file with a hard link inside the worktree still appears as a local regular file. Changes can count its lines
and Review can show its text under the in-worktree name.
In a lane's
worktree, Lanehouse's git uses the git folder the main checkout registered for it and the main checkout's `.git`,
never what the worktree's `.git` file or its git folder's `commondir` names, and compares submodules by commit only,
so it never runs git inside one. A worktree holding a submodule or a nested repository is never removed without your
confirmation. Lanehouse runs no git command at all, and says so, while a symbolic link sits under `refs/` or `logs/`
of the repository's git folder or any worktree's, or where `worktrees`, a worktree's git folder or `packed-refs` is a
link; while the main checkout's `.git` holds a `commondir` file; while a worktree's git folder has a `commondir` that
leads elsewhere, or two git folders name the same worktree; or, in a repository with `extensions.worktreeConfig` on,
while the `config.worktree` this call reads (the main checkout's, and the worktree's own) holds anything but the sparse
checkout settings git writes there (and `core.bare` or `core.worktree` in the main one). Remove what it names, then try
again. If
a `config.worktree` changes while Lanehouse's git runs, Lanehouse stops and does not use that call's result; git may
already have read the change, which only the lane's sandbox can prevent (a Claude lane may not write those files).

Known limits:
- `git worktree remove` follows a link at the worktree's git folder when it deletes it, so a process a lane left running
  that swaps one in could make git empty the folder it names.
- In a project recorded in a subfolder of a repository, a chat there can write a `.git` file in that subfolder, and
  Lanehouse's git and yours then use the git folder it names, with its config.
- A link a lane puts under `refs/` or `logs/` while Lanehouse's git runs can make `git worktree add` write a new file
  holding a commit id or a reflog line in any folder you can write. Lanehouse looks again when git ends: a link still
  there fails the command, names the link and warns that git may have written outside the repository. A link swapped out
  again before then goes unnoticed. If a new worktree fails this way, its branch and folder are kept and the app does
  not list them yet: delete the link, then restart Lanehouse, which finishes or undoes that worktree. If a removal fails
  this way, the worktree is still removed, and the app says so with the warning.
- A filter in your own config whose command is a script in the repository (`filter.x.clean = tools/strip.sh`) runs the
  lane's copy of that script when Lanehouse's git checks the folder before a removal, removes it, or commits a Codex
  lane's work. `lane read` and **Changes** do not run one that was in the config when they started.
- A hook in a config that only a conditional include (`includeIf`) brings in where git works in the new worktree, such
  as on its branch or in its folder, is not turned off and runs.

**When a chat can write a git repository, your own git there is not fenced.** A chat can write its worktree and its
index, and with them what git reads from the folder: a submodule, which is a nested repository with a config of its
own, and `.gitattributes`. A later git command run outside the sandbox in that folder, such as `git status`, can then
run commands that config defines. That covers your own git in a terminal, and the git that Claude Code and Codex run
themselves, which Lanehouse does not control. Lanehouse protects only its own git calls. Look over a lane's changes
before you run git in its folder from a normal shell.

### Pushing a lane

The signed-in browser shows the effective origin, recorded lane branch and exact commit before a push. Local preview uses Git
to resolve your personal URL rewrites. Confirm runs a bounded read of the host's refs and uses the same address for a
single, non-forced branch update. A changed commit, branch or address requires another confirmation. The host's target
must be available locally and contain the base used in the preview. When the host reports a different history that is
available locally, Lanehouse recounts the changes and asks for a new confirmation. Otherwise it asks you to fetch.
The target and the host's default branch are protected.

Lanehouse refuses repository-local URL rewrites, transport overrides and options that can
widen a push. It names the setting and its file. Git LFS configuration or committed attributes that require its hook
also cause a refusal. The remote operations run in a private bare Git
directory with the original object store available as an alternate, so config changes in the checkout cannot
affect the send. Git uses the reviewed login settings from your personal config and the project's main Git config.
The window shows project-specific commands and their sources. A change before confirmation requires another review.
Lanehouse refuses login settings from lane-writable config or executable paths and refuses values that appear to contain a secret.
It puts the approved command settings in the temporary 0600 Git config. Relative paths and shell snippets that cannot run
the same way from the private directory are refused. An agent in Full access can change the project's Git config.
Lanehouse copies the checkout's personal transport settings and checks that HTTP settings come from trusted config. Pushes use SSH or HTTPS,
with hooks and HTTPS redirects disabled. An interrupted operation can be checked
against the refs on the host after reconnecting or restarting Lanehouse.

## Codex chats

In Ask, Accept edits and Auto, a Codex chat's commands run in a Lanehouse permission profile (Plan
reads only; Full access is Codex's own, outside isolation). They can read the disk except the same state folders and
secret paths, Codex's sign-in and other chats' transcripts. They write only the chat's folder and the temp folders,
never the folder's `.mcp.json`, and have no network, loopback included. A Codex chat has no `lanehouse` identity: its
token file is denied and loopback is closed, so `lanehouse role` prints `none` and `lanehouse` commands do not work
from it in sandboxed modes. A sandboxed Codex lane cannot write its worktree's `.git`, so Lanehouse commits its work on `STATUS: DONE` (see
[Codex lanes](usage.md#lanes)). That commit's `git add` runs the filters your git config defines, the repository's or your
global one (Git LFS, for example), for the files the lane's `.gitattributes` names, as Lanehouse's other git calls do.
What it leaves open: a chat can write `AGENTS.md` and plain files in its folder, which
the next chat there loads; **Open terminal** runs Codex in the chat's mode with Codex's own sandbox flags, not these
profiles. A Full access lane can commit its own work. Open terminal also
turns off Codex's update prompt for that run, where one stray Enter would upgrade Codex for the whole Mac; update Codex
yourself when you want to.
