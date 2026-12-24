# Chat access and Lanehouse's Git

## Permission prompts

The model and mode menu sets the agent's own permissions. Claude reads your user, project, local and managed
settings. In **Ask permissions**, rules and hooks can still allow a call without a prompt. When the agent asks,
Lanehouse shows a card in the signed-in page.

## Full access

New Claude and Codex chats default to **Full access**. In Claude, managed or user settings can require Auto instead.
When they do, the chat shows who required the review. Each chat uses its agent's tools and configuration. See
[chat modes](usage.md#chats) for Codex's built-in restrictions and lane inheritance.

## Lanehouse's own git

Lanehouse runs its own git to make a worktree, to check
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
again.

Known limits:
- An agent whose mode can write Git configuration may change `config.worktree` during a Git operation.
  Lanehouse discards the result when it detects a change. Git may already have used the changed value.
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
own, and `.gitattributes`. A later git command run in that folder from your terminal, such as `git status`, can then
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
the same way from the private directory are refused. An agent can change the project's Git config when its own mode allows it.
Lanehouse copies the checkout's personal transport settings and checks that HTTP settings come from trusted config. Pushes use SSH or HTTPS,
with hooks and HTTPS redirects disabled. An interrupted operation can be checked
against the refs on the host after reconnecting or restarting Lanehouse.
