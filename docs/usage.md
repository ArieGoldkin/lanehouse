# Using Lanehouse

How the app behaves today, in detail. [README](../README.md) has the short version.

## The app window

Open **Lanehouse Preview** from `~/Applications` to use Lanehouse in its own window. It shows the same chats as the
browser. Use **File → Reload or Reconnect** (Cmd+R) to reload the view. Closing the window or quitting leaves the server,
agents and terminals running. Closing the window or quitting discards a half-written message. Your theme, window size and
sign-in are saved.

If you choose **Update** when the app asks to update your data, it saves a copy of the database before changing it.
Look for a `desktop-backup-…` folder in your state folder (`~/.lanehouse` by default). The copy holds all your chats.
You can delete it when you no longer need it.

## Start, stop and sign in

The installer keeps a `lanehouse` launcher that came from somewhere else, and says so. Uninstall works only from the
checkout that installed it. Click the Lanehouse icon in `~/Applications` to start or reopen Lanehouse signed in; you can drag
it to the Dock.

Run `lanehouse` from the project you want to work on. On macOS, it builds the web app when needed, starts the server and
terminal holder, and opens the default browser signed in. A second invocation reopens the running server. In the page it
opens, a new chat you start from Home begins in that folder, until you reload the page.

Lanehouse opens on **Home**, which lists the chats and lanes of every project. **Needs you** comes first, and its
number is the headline: a question, an approval, a report other than DONE, a lane that stopped or ended without a
STATUS line, or a chat whose conversation failed. Each row has one phrase saying why, and **Answer** opens a waiting
question or approval. Then come
**Working** and **Finished**. Finished holds DONE lanes, and any other chat whose last reply you have not read; it is
not part of the number. Other idle chats are only in the sidebar. A direct link to a chat, a reload and Back still open
that chat. After a restart, opening either chat of a split brings both back. To return to Home, click **Home** in
the sidebar or its **Lanehouse** mark, or choose Home in the command palette. On a phone, the arrow at the top of Home
opens the list of projects and chats.

If neither Claude Code nor Codex is installed, Home links to their installers. **New chat** and **New project** show
why an agent is unavailable and offer the same install link when it is missing. An agent installed in a folder already
on Lanehouse’s search path, including `~/.local/bin`, can appear while the page is open. If it does not appear after
you install it, restart Lanehouse.

The **Settings** gear at the foot of the sidebar or collapsed rail opens theme, colour, chat notifications,
connection status and **Sign out**. On a phone the gear is in the Projects list. Connection warnings stay visible
while you navigate. If the page and server use different versions, choose **Reload page**.

The command palette (Ctrl+K or Cmd+K) also starts a chat with Claude Code or Codex, or a lane, as the **+** menu does.

Use `lanehouse --no-open` to start without opening the browser, or `lanehouse open` to open an active launch. From the
checkout, `bun run start` also works. Run `lanehouse --help` for a short command list or `lanehouse --version` to see
the installed version.
Launch state lives in `~/.lanehouse` by default. Use `--state-dir <path>` to choose another
directory. An existing state directory must be owned by you and have mode `0700`.

The server binds to `127.0.0.1` and tries ports `47200` through `47219` in order on the first launch. To sign in another
browser profile on the same machine, run `lanehouse pair` and paste the printed link into that profile within five
minutes. It works once. Bookmark the clean address after signing in.

### Start a project

Choose **New project** on an empty Home or from the **+** menu. Give it a name and check the full path under
**Folder to create**. Lanehouse uses the parent of your last project, or your home folder when you have no project yet.
Use **Change location** to choose a different existing parent for this project. **Start project** creates the folder,
saves an empty first Git commit, and opens a chat. If something already exists at that path, choose a different name or
location. To chat in a folder that already exists, open it through **New chat**.

When **New chat** finds that only the last folder in the path is missing, it offers **Create folder and start chat**.
Check the path before choosing it. **In this folder** uses the folder directly. **In a separate copy** starts a Git
worktree from the current commit on its own branch. It is available when Lanehouse can create a worktree containing the
chosen folder. **Technical details** shows the starting branch and commit.

### Stop the server

Press Ctrl+C in the terminal where you started Lanehouse. If you started it from the app or just ran `lanehouse update`,
open `~/.lanehouse/launch.json` in a text editor and find the number next to `pid`. Open Terminal and run `ps -ww -p <pid> -o command=` with
that number first. If the line contains `lanehouse`, run `kill <pid>` and wait for `launch.json` to disappear. If it shows
something else, or nothing, the server has already stopped and the file is left over from a crash. If you chose a custom state folder, use its launch record.

Stopping the server leaves the holder and its terminals running. Restart with the same state directory to reconnect and
replay terminal output. A running server replaces a holder after its endpoint disappears and its lock becomes free. To
stop the holder and its terminals, stop the server first, then run:

```sh
bun run start holder-stop
```

Include the same `--state-dir` if you used a custom directory.

### Updating Lanehouse

**Settings** shows the running version. If an update is ready, **What’s new** opens its release notes. Dismissing the line
hides that version in this browser. Turn off **Check for Lanehouse updates** in Settings to stop automatic checks. The
automatic check asks GitHub about Lanehouse at most once a day and sends no project data or sign-in details.

Keep Lanehouse open and finish working and queued chats and lanes, then run `lanehouse update` from a terminal. If you
chose a custom state folder, add the same `--state-dir`. The updater refuses checkout changes and won’t go backwards
from a checkout already ahead of the release. It builds the release before stopping the server, keeps two database
backups in the state folder, and restarts Lanehouse. Terminals stay in the holder. Run `lanehouse open` or click the
app icon to reopen it. Stay on the release tag and run `lanehouse update` when another release is ready. If the update
fails after shutdown, Lanehouse tries to put the previous version back. If recovery also fails, follow the commands
printed with the backup path.

If the update says Lanehouse Preview needs rebuilding, quit the app, use the PID steps to [stop the server](#stop-the-server),
run the printed rebuild command, then open the app again.

To return to `main`, stop Lanehouse and run these commands in the Lanehouse checkout:

```sh
git switch main
git pull --ff-only
bun --no-env-file install --frozen-lockfile
bun --no-env-file ./apps/web/build.ts
lanehouse
```

### After an uninstall

Uninstall removes only the `lanehouse` command and the app. To remove the rest:

1. [Stop the server](#stop-the-server).
2. Stop the terminals: run `bun run start holder-stop` in the checkout. Whatever still runs in them ends.
3. Look in `~/.lanehouse/worktrees` for lane work that is not committed. Then delete `~/.lanehouse` by hand. Your chats'
   names, queued messages and those worktrees go with it. The conversations stay in Claude Code's and Codex's own
   history, and the lanes' branches stay in your repositories; `git worktree prune` there clears the missing folders.

## Lanes

A project's lead chat can start lanes: other chats in the same project that work on a task and report back. A lane
is an SDK chat. Lanehouse does not check the project, so do not start lanes in a repository whose rules
require plain terminals.

To get a lead, do one of these:

- **New project** starts with a lead by default when Claude or Codex is available. Choose **Single chat** there if you want to
  work with one agent.
- In a project without a lead, choose **Start a lead** on the project's page or in the **+** menu.
- In the **⋯** menu of a Claude or Codex chat you already have, choose **Make project lead**.

A project has one lead at a time, a Claude or a Codex chat. Write to the lead what you want to reach. It
starts the lanes, answers their questions and checks their work. You can send the first message as soon as the chat leads.
If Lanehouse could not make it the lead, the chat says so: choose **Try again** or **Continue as a single chat**. Lanehouse
does not try again by itself. If another chat became the lead in the meantime, the new one stays a single chat and says
who leads. **Start a lead** always works in the project's own folder.

A Codex lead needs **Full access**, the default for new chats. In the other modes Codex's sandbox blocks its `lanehouse`
commands, so do not count on it to start or read lanes there. It still hears their reports. If your Codex version is too
old to lead, Lanehouse does not make the chat the lead and asks you to update Codex.

Each chat Lanehouse starts finds a `lanehouse` command on its `PATH`, with nothing to install:

```sh
lanehouse role                     # lead <project>, lane <role> <project> parent "<lead>", chat, or none
lanehouse lane start --role research --name "Say hello" --here --message "hey"
lanehouse lane wait <lane>         # returns for a question, a permission card on that lane, or its report; at most 540 seconds
lanehouse lane read <lane>         # its state, git evidence, STATUS line, result path and last reply
lanehouse lane list                # id, role, state, STATUS line, folder (or `here`), optional waiting detail, tab-separated
lanehouse lane send <lane> <text> | close <lane> [--remove-worktree]
lanehouse lane answer <lane> <request> --pick q1=o1,o3 --text "q2=Use the existing menu"
lanehouse lane pass <lane> <request-or-report> "<reason>" "<suggestion>"
```

The project's current lead may run `lanehouse lane`, and so may a Claude lane it started: that lane can start lanes of its
own, which cannot start more. The lead controls every lane of its project; a lane controls only the ones it started.
Closing a lane leaves its own lanes open, under the lead's control. Each chat proves who it is with a token file in
`<state-dir>/agents` that only its own process is pointed to. Each server start writes a fresh token into that file,
so a token from an earlier launch is refused. A lane ends a turn that finishes, or needs its lead,
with a line `STATUS: <WORD> <one line>`: DONE, CHECKPOINT or BLOCKED, or its own project word. `lanehouse lane --help`
lists the exit codes.

Questions go first to the chat that hears the lane's reports. A wait prints the request ID and choices even if the lead
is waiting on a different lane. `lane read` also shows open questions. Otherwise the question can arrive as the
lead's next message. Repeat `--pick` and
`--text` to answer every part. The user can always answer from the question card. The first valid answer wins and an
answer from the lead says who gave it. Codex lanes can ask too. Their answer cards retain attribution across a page
reload. After a server restart, Codex loses attribution on the card. Its chat shows whatever Codex saved in the thread.
The chat that hears a lane can see its waiting permission cards in `lane read` or when `lane wait` returns for that lane.
Only the user can answer a permission card in the app. Cards reach the lead through those commands without waking it.

While the lead has a question, BLOCKED report or checkpoint, the row says “Asked the lead.” It moves to Needs you on a
pass, if the lead becomes unavailable or finishes the receiving turn without acting, or three minutes after the ask.
When chat notifications are enabled, the desktop alert waits until the request moves to Needs you.
An idle lead that cannot take a new message because of capacity or the wake limit hands the question back immediately.
A pending permission card takes priority. With no lead or after a server restart an open question reaches the user at
once. A pass shows the lead's reason and suggestion, up to 500 characters each. The lead can answer after a hold
expires, or after the user writes in the lead's chat following a pass. Reports can be answered with `lane send`.

A message to a Full access lane runs with that lane's access.

Any word after `STATUS:` is accepted and shown as written. A word that starts with `DONE` counts as done, `BLOCKED`
as blocked, and every other word (for example `NEEDS_CONTEXT`) as a checkpoint. A Claude lane passes DONE and
BLOCKED on at once. A checkpoint waits for its helpers, including a short grace period for Claude to follow up.
`WORKING` and `IN_PROGRESS` also wait for background commands and give Claude 30 seconds after its reply or the last
task ends, whichever comes later. A follow-up turn can replace a held report. `lane read` shows which tasks are still
running. Pending approvals and questions take priority.

`lane read` also shows what a lane left in its worktree, read with Lanehouse's own git (see [Lanehouse's own
git](isolation.md#lanehouses-own-git)) and the same for Claude and Codex lanes: `head:` the lane's head commit and its
subject, with a note
when HEAD is on another branch or detached; `diff:` the committed change since the lane's base branch and its HEAD last
met (`git diff --shortstat` from their merge base, so a newer main merged in or rebased onto is not counted; the
commit Lanehouse made the worktree from when that branch is gone); and `tree:` clean, or dirty with the count of
changed or untracked files and up to three of their files or folders, whatever `status.showUntrackedFiles` says, plus
the count of files not checked because of a filter, and a note when a merge, cherry-pick, revert, rebase or bisect is in
progress. A diff git cannot make (from a base
Lanehouse cannot find, for example) replaces only the `diff:` line, with git's reason. If the lane's report changes
while `lane read` runs its git, it reads the evidence again; if it changes once more, a `git:` line says the evidence
may be older than the report. A lane whose worktree folder is gone, a lane started with `--here` or `--worktree <path>`,
and a
repository Lanehouse refuses each get one `git:` line saying so.

**Codex lanes in limited modes** (`lane start --agent codex`) have restricted writes to `.git`. When one of those lanes ends
a turn with `STATUS: DONE`, Lanehouse commits the lane's changes to its branch with the STATUS line as the message
(control characters escaped) and your git identity. It stages changed tracked files and new files outside Git's ignore
rules and the two scratch folders below, then runs `git write-tree`,
`git commit-tree` and `git update-ref` on the lane's own branch with the branch's old tip as the expected value, so a
HEAD switched meanwhile cannot take the commit; HEAD, the lane's git folder and other chats are checked again just
before the branch moves. A change gone before `git add` makes no empty commit. The lane's report then says
`Lanehouse committed <sha> on <branch>: <n> files, <m> new (<first three new files>), <k> deleted.`, or why no commit
was made, and so do `lane wait` and `lane read`. The
lane's own chat shows the same line, and the lanes table the short commit, until Lanehouse restarts. Lanehouse
reads the branch afterwards: it says "committed" only when the branch is at the new commit and "made no commit" only
when it is still at the old tip. Otherwise it says `Lanehouse may have committed on <branch>; check that branch:` with
the reason. The report and `lane wait` wait for the commit; `lane read` during it shows no commit line, and the report
still comes. If a newer turn ends before that report is heard, the commit line goes with the newer report. After a
restart, a report not yet sent goes out without that line; the commit stays on the branch. If Lanehouse stops after
the report is saved but before the commit is made, no commit is made for that turn: commit it yourself.

The commit is made only in the worktree Lanehouse made for that lane when it started, on the lane's own branch. It is
never made for a lane started with `--here` or `--worktree <path>`, even when that folder is another lane's worktree;
the report says so when that folder has changes, and says nothing when it is clean. It is also refused, with the reason
in the report, while another chat in that folder has a turn running (an idle open chat does not block it), once the
lane itself has started a new turn (a later DONE turn commits the work), while the worktree holds a submodule or a
nested repository (commit that yourself), while a merge, cherry-pick, revert, rebase or bisect is in progress or a
path is unmerged, while `index`, `HEAD`, `COMMIT_EDITMSG`, `ORIG_HEAD` or `logs/HEAD` in the lane's git folder is a
link or has a second hard link, while the repository's `objects` folder holds a link, and while Lanehouse refuses the
repository (see [Lanehouse's own git](isolation.md#lanehouses-own-git)). It runs no repository hook (`pre-commit`
included) and no automatic gc or maintenance, and it is never signed, whatever `commit.gpgsign` says. There is one commit per DONE turn. No other STATUS word commits
anything, and Claude lanes commit for themselves as before. Once the commit is made,
`lane close <lane> --remove-worktree` waits for a commit still running, then removes the clean worktree.

A lane's report is also the next message of the chat that started the lane, or of the project's lead when that chat can no
longer control the lane. An idle chat gets it at once; a working one gets it after its turn, once nothing you queued
there is waiting. A chat that hears the report from `lane wait` or `lane read` is not sent it again. A turn with no
STATUS line sends nothing, nor does a lane turn you stop. Home and the sidebar show the stopped lane's link on the
chat that would hear its report until that chat hears it, the lane works again, or the lane closes.
A failed lane turn can tell the chat that started it. The report says to wait for the user before resuming the lane.
A chat whose last turn was stopped or failed gets its reports after a later turn there completes.
One lane can send a chat 10 reports in a row. After that, the reports show on screen until you write there, and then
the newest one follows. A report shows as a row with the lane, state and summary. Open it to read the full STATUS line
or the latest reply excerpt, then choose **Open lane** to read the rest. Reports of failed turns stay ordinary messages.

### After a restart

**Cut off by a restart** marks a chat whose turn was still running, including an unfinished Stop. The chat moves
to **Needs you** on Home and shows the mark in Lanes. A completed, failed, or stopped turn keeps its own outcome.
A saved question still needs its answer. An old permission card expires and the next turn can ask again.
**Continue** sends one Lanehouse message asking the agent to check what it already did and carry on, using the
chat's settings. It keeps the draft and the paused queue. Sending a message, choosing **Continue** or **Resume queue**,
dismissing the mark, or closing the chat clears the cut mark. **Dismiss** leaves waiting reports in place.

A server restart, including an update, never starts an agent turn. **Waiting since a restart** marks unheard lane reports in the recipient's chat.
They go out with **Continue**, after the next message you send there, or a queue you resume.
A waiting report stays until the recipient gets it or a newer report from the same lane replaces it.
Continue takes up to eight reports at a time. Lanehouse never resumes the lane itself. Its lead can resume it once
you let the lead go on.
After a server start, an agent can look up its lanes and draft work, and can act on lanes once its chat has had a turn.
When you continue the only cut lane of an idle lead, its next question or report reaches the lead as usual.
Helpers and commands from cut chats have ended. On a clean stop, a chat with only helpers or commands still running
also gets the mark when its last reply was complete, and never after Stop. After a hard kill, such a chat may have no
mark. If the terminal holder also restarts, a former plain shell says “The shell ended when the terminal service restarted.”

A page left open from an older build reloads. A closed lane stays listed while Lanehouse could still remove its worktree
(at most 16).

The sidebar has **Home** on top, with the number of chats that need you, then every project with all its chats. A
project's arrow folds it, and its name opens the project's own page, with the same rows,
where the **+** menu then starts its chats. A folded project
shows how many chats need you, are finished or work, whichever is most urgent.
A project shows its lead, then its lanes, then its other chats in a **Chats** fold; folded, that still shows the ones that
need you, have an unread reply or are open. A project with no lead and no lanes lists its chats directly. The collapsed
sidebar keeps Home and its number.

Lanes and chats go by urgency, on Home and in the sidebar alike: blocked, asks you, stopped, finished, working, idle. Each
row has the name, the icon of its agent (Claude, Codex, or a terminal) and the same phrase as on Home; the lane's
8-character id, its model, effort and branch are in the row's tooltip. A row can move while you reach for it, so in both
places a mouse click on a row that moved by itself in
the last half second does nothing. A row that moves because of something you did here, such as reading a reply, does not
count. A row's **⋯** menu, also on a right click, has Open beside, Mark unread, Make project lead, Open
terminal and Close…. A plain terminal has Close… too: it stops the terminal, and what runs in it, first.

**Open terminal** in a chat or lane opens your shell in its folder, beside the conversation or below it on a phone.
The chat stays usable, and closing it stops its shell after confirmation if anything is still running.
When a chat says that you are signed out, press **Sign in**. A terminal opens beside the chat with the command ready; press
Enter to run it, then retry your message. If a shell is already open there, run `claude auth login` or `codex login` in it.
To use an Anthropic Console account instead of a Claude subscription, run `claude auth login --console`. Console accounts
are billed by use.

While an agent retries a request, the conversation shows why it is waiting. It shows the time and try number when the
agent supplies them. The chat stays Working, and **Stop** still works. A reached usage limit appears above the message
box. When the agent supplies a reset time, the notice shows it in your local time. You can still send a message, and the
agent decides whether it can run. If a limit and a retry overlap, the limit notice takes precedence for the time shown.
Neither notice by itself puts a chat in **Needs you**.

In Claude and Codex chats, the tray attached to the top of the message box counts running helpers and background
commands. Helpers keep the chat in **Working**. Open the tray to see names and times where available, then choose
a row for details. On a very low window, clicking the tray opens the Helpers panel directly. The line “and … more,
started by helpers” counts background commands without individual rows. The tray disappears when everything ends.
A helper's result appears in the conversation when it ends. Open a result there or choose
**Helpers and commands** from the chat's **⋯** menu to see available history. Saved results can still open after
a restart where the provider retained their details.
The **Helpers** panel puts active work above the finished fold. Select a row to see its details and time where
available. Use **Show all** to expand a long prompt or command. Output scrolls within its own block and follows
new lines while you're at the end. **Stop** ends the selected activity when the provider allows it.

**Conversation compacted** marks where the agent shortened the context it sends to the model. Token counts appear
when the agent supplies them.

The chat's top bar puts its **⋯** menu next to its name. **Chat details** shows the folder and, where available, the
branch, worktree state, context use and compaction point. The card opens beside the chat when there's room, and
your choice to show or hide it there is shared across chats. In split view and on narrow screens, open it as an
overlay from the same button. Press Escape, click outside, or move focus away to dismiss it.

In the lead's chat, the card starts with **Lanes**, with lanes that need you first, then working and finished lanes.
Multiple finished lanes fold into one row. Choose a lane to open its latest report already loaded in the lead's chat,
or to open the lane's chat when that report is unavailable.

The eye on a row opens **Peek**, a card beside the row with the pending question or approval and the last reply; a click
elsewhere or Escape closes it. From the keyboard, J and K move between the rows and Space opens Peek.

**Changes**, in the header of every lane's chat and of any chat in a worktree Lanehouse made, or the **]** key outside a
text field, a menu and a dialog, opens a panel beside the chat: the files the lane changed since its branch and its base
last met, with the lines
added and removed, what is not committed first. It lists at most 200 files and says how many it left out; the totals
count them all. Names are
plain text: a control or direction character shows as a code such as `\u{202E}`. When the folder is on another branch
than the lane's own, or on none, the panel
says so. The lines of a new file are counted up to 1 MB, for at most 20 MB of new files, and never through a link that
leads out of the folder; Lanehouse never opens a new env file (`.env*` or `*.env`). Untracked files under
`.claude/context/` and `.claude/continuity/` are treated as scratch. They stay in the worktree, where you can see them in a
terminal or file browser. Changes and automatic commits leave them out, and `lane read` says when it leaves them out of
the file counts. Tracked edits and deletions in those folders still count. A folder Lanehouse did not make
(`--here`, `--worktree <path>`)
shows only what is not committed, and a folder more than one chat has used says so. The panel is no proof against a lane
that hides its work, with `git replace` or
`git update-index --skip-worktree` for example; `lane read` neither. The panel only reads, with
Lanehouse's own git (see [isolation](isolation.md#lanehouses-own-git)): when it opens, when a turn there ends, after
Lanehouse
commits a Codex lane's work, and when the window or the panel gets the focus. A file you edit in a terminal shows at the
next read. A read that takes over 10 seconds is stopped and says so; the chat never waits for it. In a split the panel
shows the side with the focus, or the other one when that has no Changes, and names the chat. On a phone it has the
chat's place until you close it. **Sessions** is beside it only for a
chat with more than one agent, and always on a phone.

Open a file or choose **Review changes** in Changes to read the diff beside the list of files. **Whole branch** uses
the Changes comparison. **Not committed** shows staged, unstaged, and new files since the last commit. Use the arrow
keys in the file list and the **+** beside a line to add a comment. **‹ Chat** returns to the conversation and its draft.
On a phone, **‹ Files** returns to the list. If the lane's changes move on, **Read again** updates the review when you choose.

Review keeps comments in the tab across chat switches and reloads. A comment on a changed line keeps its original
quote. **Send to lane** adds the comments below any unsent message text within the 16,000-character message limit.
Read the result in the message box and send it with the chat's normal Send action. Review marks binary and oversized
files and hides previews for names that look like credentials.

A lane with helpers appears in **Working**. Pending approvals, questions and BLOCKED reports can still need you.
When the lane is quiet, checkpoints, stopped lanes and lanes that ended without a STATUS line need you too.
A chat with a paused queue says **Queue paused**. A new lane is named by `--name "<name>"`; without it, by
the first six words of its
message, or the task file's name.

## Chats

**With or without a lead.** A single chat needs no lead: **New chat** starts one. You can make it the lead later.
When a project already has a lead, **New chat** says who leads and starts a single chat.

**Access mode.** Claude and Codex chats you start default to **Full access**. Use the model and mode menu to
choose another mode. The menu, **New chat** and **New lane** say in one line what a mode may do and when it asks.
Claude uses its own settings, tools, and permission prompts in each mode. If a managed or user setting turns off bypass,
Claude reviews risky steps in Auto and the chat tells you why.

Codex **Ask** and **Plan** use read-only access. Codex asks before it changes a file or goes online.
**Accept edits** uses workspace write and asks you before anything beyond it.
**Auto** uses workspace write and Codex's automatic review. These built-in limits include restricted network access
and writes to `.git`. **Full access** uses Codex's unrestricted mode. Lanehouse commits a restricted Codex lane's work
when it reports DONE.
Workspace-write turns use Codex's standard writable locations and disabled network access because the turn protocol requires both settings.

When your version of Codex supports **Plan**, it can ask questions and then show a proposed plan. **Approve**
asks Codex to implement it. **Keep planning** asks Codex to revise it, with any feedback you enter. Sending a
message instead dismisses the card. The plan remains in the thread. Older versions still use read-only access
for planning, without the plan card. If Codex reports a mode Lanehouse doesn't support yet, the menu shows
its name and marks it **Unavailable in Lanehouse**.

This browser remembers your last chat mode per project, excluding **Plan**. Approving a plan returns the chat to its
earlier mode, or Ask permissions when no earlier mode can be used. During review, the menu shows the mode approval would
use. **New lane** opens in Full access. An agent-started lane
inherits the starter's mode. A lead's draft shows its inherited mode and lets you choose a different one before
starting it.

**Model and effort.** Every new Claude chat, lead and lane starts on Claude Code's `opus` model, such as Opus 5.6,
at medium effort. Lanehouse chooses this itself; your Claude Code settings are not read or changed for it. Where
Claude's model list has no `opus` (another provider's model names), a chat goes on Claude Code's setting instead.
The menu shows it as "Opus 5.6 1M · Medium" once
this account has measured the model's 1M window. A lane started with `--model` but no `--effort` gets medium when that
model takes it. Chats made before that default came keep what they had. **Claude Code's setting** in the menu is the
model your
Claude Code settings name. Lanehouse learns it by asking a new Claude in that folder which model it runs (no settings
file is read), and passes it by name when it resumes a conversation, since a resumed conversation would otherwise keep
the model it last ran. Going back to it restarts the chat's Claude, resuming the conversation, so it never runs another
model by mistake. Known limits: after you change the model in your settings, a folder can keep the old one for up to
5 minutes, until Lanehouse asks again; in a folder Lanehouse has not asked yet (a lane's new worktree, say), or where
Claude could not say, a resumed conversation keeps the model it last ran, as before; and for a setting such as
`opus[1m]` Claude reports the plain model name, so a resumed conversation runs that name, which is the 1M variant
only where the plain model has a 1M window. The folder's model list
also waits for that question: if Claude never answers it, the list falls back at its deadline to the slash commands
Claude listed at start. Each chat remembers the context window of every model it ran, so a new chat on a model this
account already measured compacts at about 80% of its window from the first message (about 800k for a 1M window), and
the first message after a switch to a model with another window restarts Claude, resuming, with that model's
compaction point. Until that message, the context ring in the composer still shows the old model's reading and says "new
model applies from your next message". Click the ring for the model, the sign-in and the token counts.

**Ultracode.** When Claude offers it, the model and mode menu has an **Ultracode** switch beside effort. Claude can run
many helpers by itself for a big task. That can use much more of your limit. The switch starts off in each new chat,
including lanes. Changes take effect from the next message. A queued message uses the chat's setting when it starts.
The chat remembers your choice and tells you if Claude did not turn it on.

Codex chats and lanes show the effort levels their selected model reports. **Ultra** thinks the most, and hands parts of
the work to helpers by itself. **Persistent** keeps working on long tasks. You can also pick them with
`lane start --agent codex --effort ultra` or `--effort persistent` on a model that offers the level. Before going back to
Lanehouse 0.2.0, let any queued prompts finish and pick a level it supports in each chat using Ultra or Persistent.

Lanehouse admits up to 12 turns at once across these chats. A turn waiting on a question or approval keeps its place,
so you can answer it while the other chats work. Up to four quiet processes without background work stay ready for reuse.
The total of 16 includes chats with background work and command discovery. A background wake can run on its existing process
while all 12 places are occupied. If Lanehouse ends idle background work to free a process, the chat says so. At capacity,
the message or lane form keeps what you typed and asks you to try again after a turn finishes.

**Writing in a chat.** A new chat and a lane you start have the cursor in the message box, except in the phone layout, where
it would open the keyboard. Type **/** at the start of a message. Claude also completes commands after a space or line break.
When a Claude chat opens, Lanehouse checks for saved commands first. If it has no saved list for the project, it asks Claude for
your commands and plugin commands from a private temporary folder with hooks disabled. Your configured MCP servers may
connect during that check. Claude reports the project's own commands when the chat runs, and Lanehouse saves that list.
A command in the middle of a Claude message goes to Claude as text.

Codex lists the folder's enabled skills when you open the chat. Choose a skill or type its full slash name at the start of
a message. You can add instructions after it. The chat shows the slash name and your words, including for a queued turn.
**Retry** asks again after a failed lookup. **Refresh commands** updates Claude's list, and **Refresh skills** asks Codex
to rescan the folder. Older Codex versions without skill listing can still send messages. The model, effort and mode control sits next to the
microphone and round button. The round button sends, stops the reply, or queues your message behind it.
Choose **Dictate** to see English speech appear at the caret as you speak. Corrected words update in the message box, and your typing stays. Dictation uses the on-device speech helper when available and the browser’s on-device recognizer otherwise.
Press Enter or the round button to finish and send or queue your draft, Escape to discard the active dictation, or **Stop** above the box to stop the reply. After ten minutes, the microphone stops and the draft stays in the box.
Dictation can continue in a hidden tab.
After its meaning changes it ignores clicks for half a second, and Enter is ignored for as long after a Stop, so a late
click or key never does the wrong thing; your text stays in the box. While you type during a reply, **Stop** is in the
line above the box. Queued messages wait above the box in dashed bubbles. **Edit** takes one back into the box, with its
line breaks. It waits while another message is on its way or unconfirmed; sending again or sending another message ends
that wait. It shows only in the page that queued the message, and until that page reloads; elsewhere there is
**Remove**. If the message was already sent, nothing changes and the chat says so.

After Stop or a failed reply the queue pauses until you press **Resume queue**. A restart or a crash of Lanehouse keeps
the queue and pauses it too: nothing is sent until you resume. A message that was being delivered at that moment, and
that the saved conversation does not show, comes back marked **May have been sent**. For a Codex chat Lanehouse cannot
check the saved conversation, so such a message always comes back marked. The full text of queued messages is stored on
this Mac, in the state folder (`~/.lanehouse` by default), until each is delivered or removed.

A quiet chat that still has background work stays open past five minutes and shows what is still running. When a task
wakes the chat, you see what woke it, its reply and its steps. **Stop**, approvals and questions work as they do for a
reply you started. New messages can wait in the queue. A wake with a reply or a step starts the idle timers again. After
an hour without work, the chat says when it closes with tasks still running.
An unheard lane report stays queued for its lead through a standalone wake without a new STATUS line.

Stopping Lanehouse while a reply streams interrupts the reply first, so a Claude chat still shows its text after the next
start. The stop waits for this at most 2 seconds. Codex replies are interrupted too, but whether Codex keeps their text is
not known yet. A crash, or a stop by force, loses the text of a reply that was streaming.

Open the quiet work summary to see what the chat did between replies. The final summary shows how long the turn worked
and how many steps it took. Steps put their descriptions first, including while they run. Open a step to see its
command and output. Long commands show a bounded excerpt, including while an approval is pending. A failed, refused
or stopped step shows its reason on the row.

Long results keep their end in the step. **Open full output** reads saved output a page at a time. A result the
provider already cut is marked **Part of the output** and opens with **Open saved output**. The panel also shows when
saved output is unavailable or only the last 256 KiB are available.

The newest long reply stays open. Older replies open folded, with **Read full reply**.

### Answer questions

When Claude or Codex asks several questions, choose a single answer by clicking it or pressing its number. The card
moves to the next open question. On a question with several choices, Enter on an unselected option selects it. Enter
on a selected option moves on when another question is open. You can also use **Next question** or press Enter in the
**Other** field after entering your answer. **Skip** moves on too. Use the numbered buttons to review or change earlier
answers. When no other question is open, the main button says **Send answers**. It becomes available once every
question is answered or skipped.

### Approval details and CLI updates

An approval card lists unfamiliar request details and tool options above its buttons. A shell approval also shows a
working folder that differs from the chat's and any extra read, write, or network permissions. **Program input**
shows the text going to an already running program and the command that launched it. If Lanehouse cannot show what
the decision covers, the card explains why and offers **Deny**. If the task needs **Full access**, finish or stop
the turn before changing the mode.

Long approval details scroll above the decision buttons. When you see **Scroll to review it**, scroll the card
to read the remaining tool input, permission details and unfamiliar fields.

Lanehouse shows a dismissible notice when a chat start is missing version or catalog information, an approval contains
an unfamiliar field, or an installed Codex version lacks chat support. A different version or finding can
bring the notice back.

## The lanes views

A lane that another lane started is one step in under it, in the sidebar and in the **Lanes** view; in the sidebar the
two go by the more urgent of them. Once its parent closes, it moves to the top level and still says where it
came from. Its questions go first to the lane that started it, or to the project's lead once that lane is closed. Only
you can answer its permission cards.

The lead's chat has a **Lanes** button in its top bar. Press it again to return to the conversation. **Lanes** opens a table of the project's open lanes, in
the sidebar's order and with its phrases: the lane, what it waits on (with its result path and Copy, and
for a Codex lane the short commit Lanehouse made), what it changed (files and lines, or `not read` when git could not
say), its agent, and one button. The button is **Answer** for a question or an approval, **Close…** for a DONE lane
whose last reply you have read,
and **Open** otherwise; a click on the row opens the lane's chat too, except in the half second after the row moved by
itself. A lane's role, id, model, branch and age are in the row's tooltip, and in the row itself on a touch screen or in
a narrow room. On a phone and in a narrow split the table is a list, without the changes. Below it, **Closed** lists the
closed lanes whose worktree can still be removed, newest first. **Remove worktree…**
there asks before it deletes the folder, asks again if the folder has changes (naming where they are), and never
deletes the branch. It waits while another open chat uses the folder. In the conversation itself, each lane the lead
started has one row where it started, showing its live state.

**New lane** starts a lane yourself from the **+** menu (for the open project or, on Home, for every project with a lead)
or the command palette. Lanes need a lead, so a project without one offers **Start a lead** on its page and in its **+** menu. The form is the
same one a lead's drafts have in its conversation. Escape or a click outside closes it and keeps what you typed; after a
reload of the page the name and the task are still there. **Cancel** discards it. If the project gets another lead
meanwhile, a form set to the lead's own folder goes back
to a new worktree and says so. When the lane starts, its chat opens. If you closed the form before that, you stay
where you are, and the page says so if the start fails. A draft you start in the lead's conversation leaves you there.

A new worktree's folder is named after its branch: branch `lanehouse/fix-login-3fa1c2` lives in folder
`fix-login-3fa1c2`. Folders made by earlier builds keep their names.

### Push a finished lane

Home, **Lanes** and **Changes** offer a pull or merge request action for a finished lane on a supported origin and a branch
Lanehouse made. The window shows the exact destination, commit, branch and changes against the local target. The target on
the host may have moved. **Review changes** opens the lane's diff. Look at any credential-like filenames before sending.
The push and the request can each start the project's checks with the lane's code. Lanehouse skips local pre-push hooks.
If the target history changed, fetch it when asked and review the updated comparison before confirming again.
When the project uses a different Git login command, the **Login** row shows the command and where it is configured.
Review that row before pushing. A Full access agent can change the project's Git config, and a changed login needs a
new review. If the host removed a branch you had pushed, the window offers a fresh confirmation to create it again.

For `github.com`, click **Push**, then **Open pull request on GitHub**. The host's page is prefilled and uses the account
signed in to this browser. For `gitlab.com` and supported GitLab hosts, **Push and open** can create a draft in the same
push. **Copy** keeps the full description, including paragraph breaks. If a request can be identified by its head commit,
Lanehouse shows its number. If the push is interrupted, use **Check remote branch** before trying again. See
[how Lanehouse runs Git for a push](isolation.md#pushing-a-lane).

### See where a request stands

The sidebar shows the request number and state. Home, **Lanes** and **Changes** link to the host and show what the
host says about merging an open request. If the request uses a different commit from the lane’s branch, Lanehouse
says so. For a lane in its own folder, Lanehouse reads the branch currently checked out there. It shows nothing in the
project’s own checkout, in a missing folder or one outside Git, or when there is no commit, HEAD is detached, the
branch is the default, the origin is missing or unsupported, or the Git setup is unsafe.
Use **Push branch** from a worktree Lanehouse made to update an open or draft request.

Open and draft requests show check status when the host has checks for the request's commit. **Changes** shows the
counts and links to failures on the request host. Skipped checks stay out of the count. Cancelled checks have their
own count, and GitLab jobs waiting for a person show as waiting. **Old checks** are for a different commit than the lane's current one.

Lanehouse reads with the active `gh` account for GitHub or the `glab` account for your GitLab host. If the CLI needs
sign-in, **Changes** shows the command and keeps the last result and its time. Open and draft requests refresh every
two minutes while a signed-in page is connected, or every 30 seconds while checks are running. Opening Changes, returning to the window, finishing a turn or
pushing also refreshes request state.

### Merge a finished pull or merge request

In **Changes**, choose **Merge…** when a finished lane has an open GitHub or GitLab request with passed checks on its current commit.
Review the target, commit, method and account before confirming. GitLab uses the project's merge method and the request's effective squash setting.
If the answer is unknown, **Check request** reads the host without resending the merge. Requests with only a merged-results pipeline on a different commit stay on the host.
Use GitHub for queues and stacks, or GitLab for trains. Approval rules, discussions, and branch protection stay on the host.
A Full access lane can use your host login to merge on its own. To restrict those merges, use host rules or an account that cannot merge.
It can also sign in as a page or drive your signed-in browser. Other modes may allow a host command if you or the mode approve it.
Green means the branch's own checks passed. The lane can edit those checks, anyone your host lets post a check result can make one green, and the target branch can still change just before the merge is sent.
Opening the window can run the project's Git login command before you confirm. The window shows the resulting account.

## Replies

While a reply streams in, its new words fade in over 420 ms and nothing on the page moves. Code blocks, a chat you open,
older messages and an expanded reply show at once. With reduced motion on, so does everything else in a reply.
