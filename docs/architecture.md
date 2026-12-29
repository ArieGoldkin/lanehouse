# Architecture

Lanehouse is three programs on one Mac: a web page, a server and a terminal holder. The server starts the agents.

```text
 browser page (Vue)          lanehouse command, in a terminal or a chat
        |                                    |
        | WebSocket                          | HTTP
        v                                    v
 +--------------------- server (Bun, 127.0.0.1) ---------------------+
 |  sign-in     commands     chats     lanes     git worktrees       |
 +----+----------------+-----------------+-----------------+---------+
      |                |                 |                 |
   SQLite       Claude Code per     codex app-server    Unix socket
  (state folder)    chat (SDK)         per chat             |
                                                            v
                                               holder (Bun) -> terminals
```

## The parts

| Part | Folder | What it does |
| --- | --- | --- |
| Page | `apps/web` | The Vue app. It shows what the server sends and keeps no chat history of its own |
| Server | `apps/server` | Signs browsers in, runs every command, starts agents, stores state |
| Holder | `apps/holder` | Owns the terminals, so they outlive a server restart. Needs macOS |
| Contracts | `packages/contracts` | The message shapes. Browser and agent messages are checked with Valibot, holder messages by hand |
| Holder client | `packages/holder-client` | Starts the holder and connects to it |

`apps/desktop` opens the Vue page in an Electron window and reuses or starts the same local Bun server.

## Server and page

The server binds `127.0.0.1` only, on a port from 47200 to 47219 unless told otherwise. One server runs per state folder;
a lock in that folder keeps a second one out.

**Sign-in.** A link holds a one-use code that lasts five minutes. The page trades it for a cookie plus a separate proof,
and those two for a bearer token that lives only as long as this server run. The cookie renews for 30 days at a time, and
180 days after the first sign-in it ends. A WebSocket opens with a one-use ticket that lasts 30 seconds.

**The socket.** A page has one WebSocket, and a second one while it shows two chats side by side. The page and the
server speak `lanehouse.v1`. Both must have the same protocol version, or the page
reloads. The page first gets a snapshot of the projects, chats and lanes, then numbered changes. After a short
disconnect it asks for the changes since the last number it applied, and gets a new snapshot when they are gone.
Terminal output travels on the same socket as binary messages. Other application messages are JSON.

**Dictation.** A signed-in page can open a separate loopback WebSocket at `/api/dictation` with a one-use ticket. It streams mono PCM to a local Swift speech helper and receives revisions as JSON. Audio stays in memory, with limits on queued data, recording time and concurrent helpers. The server builds the helper in the private state directory when the developer tools are present, and the browser uses its own on-device recognizer when the helper or English model is unavailable.

**Commands.** A change, such as opening a chat or sending a message, is a command with its own id, and the server keeps
a receipt for one it carried out. A retry with the same id gets the receipt instead of a second run. Receipts for opening,
closing, setting up and sending to a chat, for starting and stopping a terminal, for choosing a lead and for removing a
worktree are in the database. The rest, such as Stop, the queue and approvals, are in memory for five minutes.

## Agents

`agents/chat-core.ts` holds what every chat has: its turn, the queue, questions and approvals, Stop, and recovery after a
restart. Two drivers sit under it. The Claude driver uses the Claude Agent SDK with your installed Claude Code. The Codex
driver runs one `codex app-server` per chat and talks to it over its standard input and output.

A chat's agent is a child of the server and stops with it. The next message in a chat resumes the agent's own conversation.
The SDK chat driver checks for live background work before closing a quiet process. It checks again every five minutes,
for up to one hour after the most recent turn that did work. A background wake uses the same chat turn and request
machinery. The driver matches a user prompt folded into that wake by its command ID. On reload, the transcript's
notification boundary becomes a short wake notice above the saved reply and steps.
A lane keeps its previous report across a standalone wake unless the wake produces a new STATUS line.
Chats use the agent's own permission modes. [Chat access and Git](isolation.md) describes the app's Git safeguards.

**Lanes.** Each chat's agent gets a token file of its own, and the `lanehouse` command in a Claude chat uses it to call
the server. The server checks on every call whether that chat may control the lane. A lane usually works in a git
worktree inside the state folder, on its own branch.

## Holder

The holder is a separate, detached Bun process, so stopping the server leaves the terminals running. The server reaches it
through a private Unix socket with a token. The holder keeps up to the last 1 MiB of output of each terminal in memory,
for at
most 32 running terminals, and writes no output to disk. When the server comes back, it reads the list of terminals and
replays what the holder kept.

## State

Lanehouse's state is in `~/.lanehouse`, or the folder given with `--state-dir`: mode 0700, with state files of mode 0600.
Only the holder's socket moves to a private folder in the system's per-user temporary folder when the path is too long
for one.
`lanehouse.sqlite` holds projects, chats, terminals, lanes with their last STATUS line, receipts, sign-ins and a log of
them, token counts, a question that waits for your answer, and the text of queued messages, among other things. The
conversations are not copied into it: they are read from Claude
Code's and Codex's own history. Each migration's checksum is stored,
so released SQL never changes.
