<p align="center"><img src="docs/brand/lanehouse-icon.svg" width="96" alt="Lanehouse"></p>

# Lanehouse

Lanehouse runs several coding agents side by side on your Mac, in an app window or your browser. It uses the Claude Code or Codex you
already have installed, with your own login.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/desktop-dark.png">
  <img src="docs/brand/desktop-light.png" alt="Lanehouse Preview with a sample coding chat">
</picture>

## The problem

One coding agent in one terminal is easy to follow. Five are not: one waits for an answer, one is done, one stopped an
hour ago, and two edit the same folder. Lanehouse shows them all in one place, puts what needs you first, and lets one
chat, the project's **lead**, start other chats, called **lanes**, each in its own git worktree.

## What works

- **Chats** with Claude Code and Codex: messages, a queue, questions, approvals, Stop, and the choice of model and effort.
- **Home**: every project's chats and lanes, with the ones that need you on top.
- **Lanes**: a lead starts them, you can too; each reports back with a STATUS line.
- **Changes**: the files a lane changed, beside its chat.
- **Terminals** that keep running while the Lanehouse server restarts.
- **Split view**, a command palette, light and dark, and a phone layout.

## Requirements

- macOS. The part that owns the terminals does not run elsewhere.
- [Bun](https://bun.sh) 1.4.5 or newer, and git.
- Claude Code or Codex, installed and signed in by you. Lanehouse has no account and no login of its own.

## Install

Get the code first. Both ways to use Lanehouse start from this folder, the checkout:

```sh
git clone https://github.com/ArieGoldkin/lanehouse.git
cd lanehouse
bun install
```

`bun install` also downloads the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) from npm. It is Anthropic's software
under Anthropic's own terms, not under this repository's licence.

The app and the browser show the same Lanehouse and the same chats. Use either, or both at once.

### Desktop app

For Macs with Apple Silicon. In the checkout, run:

```sh
bun --no-env-file scripts/install-desktop.ts
```

The build downloads Electron from GitHub (about 120 MB) and puts the app at `~/Applications/Lanehouse Preview.app`.
Keep the checkout in the same place. Open the app from Finder and drag its icon to the Dock if you like. There is no
download of Lanehouse Preview yet, because macOS blocks a downloaded app that is not signed.

- **Closing the app stops nothing.** The server, your agents and terminals keep running.
- **To update,** finish running work and quit the app. Press Ctrl+C in the terminal that started the server. If you
  opened Lanehouse from the app, run `kill <pid>` in Terminal with the `pid` from `~/.lanehouse/launch.json`.
  Once it stops, run `git pull`, `bun install`, and `bun --no-env-file scripts/install-desktop.ts` in that order, then open
  the app. `lanehouse update` does not rebuild the app. [How to stop the server](docs/usage.md#stop-the-server)
- **To remove it,** quit the app, then run `bun --no-env-file scripts/install-desktop.ts uninstall`. Your chats stay.

### Command line and browser

In the checkout, run:

```sh
./scripts/install-local.ts install
```

This puts `lanehouse` in `~/.local/bin` and adds `~/Applications/Lanehouse.app`. If `~/.local/bin` is not on
your `PATH`, the installer says so: add it, then open a new terminal. To remove both, run the same command from the same
checkout with `uninstall` in place of `install`. That leaves `~/.lanehouse`, with your chats and the lanes' worktrees, and
a running server and its terminals. [How to stop them and delete the folder](docs/usage.md#after-an-uninstall).

### Sign in to an agent

Install Claude Code or Codex. Run `claude auth login` for Claude Code or `codex login` for Codex.

## Run

```sh
cd ~/projects/your-project
lanehouse
```

This starts the server on `127.0.0.1` and opens your browser, signed in. `lanehouse open` opens it again, and
`lanehouse --no-open` starts without a browser. State is kept in `~/.lanehouse`.

## Chat access

Chats use the agent's own modes and settings. Permission requests reach the signed-in page.
**Open terminal** opens your shell in the chat’s folder while the conversation stays open.
[Chat access and Lanehouse's Git](docs/isolation.md) explains those permissions and the safeguards for Git operations.

## State of the project

Lanehouse is early and runs from a git checkout. Find your running version in **Settings** and changes in the
[changelog](CHANGELOG.md). When a release is ready, open Lanehouse, finish any working or queued chats, and run
`lanehouse update`. See [Updating Lanehouse](docs/usage.md#updating-lanehouse) for how backups and restart work.

If your checkout predates the `update` command, do the first update by hand. Stop the server with Ctrl+C in its terminal.
If you started it from the app icon, send `kill <pid>` to the Lanehouse server PID shown in your state folder’s
`launch.json`. With the server stopped, keep a private backup of `lanehouse.sqlite` and its `-wal` file if present.
From a clean Lanehouse checkout on `main`, run:

```sh
git fetch origin main
git merge --ff-only FETCH_HEAD
bun --no-env-file install --frozen-lockfile
bun --no-env-file ./apps/web/build.ts
lanehouse
```

## More

- [Using Lanehouse](docs/usage.md): how lanes, reports, Home, Changes and the chats behave
- [Chat access and Git](docs/isolation.md)
- [Architecture](docs/architecture.md)
- [Development](docs/development.md) and [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md): how to report a problem privately

## Licence

[MIT](LICENSE). Code and assets from other projects are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Claude and Claude Code are Anthropic's products and Codex is OpenAI's. This project belongs to neither company.
