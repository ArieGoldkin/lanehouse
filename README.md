<p align="center"><img src="docs/brand/lanehouse-icon.svg" width="96" alt="Lanehouse"></p>

# Lanehouse

Lanehouse runs several coding agents side by side on your Mac, in one web page. It uses the Claude Code or Codex you
already have installed, with your own login.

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

```sh
git clone https://github.com/ArieGoldkin/lanehouse.git
cd lanehouse
bun install
bun --no-env-file ./scripts/install-local.ts install
```

The last command puts `lanehouse` in `~/.local/bin` and adds `~/Applications/Lanehouse.app`. If `~/.local/bin` is not on
your `PATH`, the installer says so: add it, then open a new terminal. To remove both, run the same command from the same
checkout with `uninstall` in place of `install`. That leaves `~/.lanehouse`, with your chats and the lanes' worktrees, and
a running server and its terminals. [How to stop them and delete the folder](docs/usage.md#after-an-uninstall).

`bun install` also downloads the
[Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) from npm. It is Anthropic's software
under Anthropic's own terms, not under this repository's licence.

## Run

```sh
cd ~/projects/your-project
lanehouse
```

This starts the server on `127.0.0.1` and opens your browser, signed in. `lanehouse open` opens it again, and
`lanehouse --no-open` starts without a browser. State is kept in `~/.lanehouse`.

## Isolation, and its limits

Lanehouse isolates every Claude chat, and every Codex chat in Ask, Auto or Plan. These chats cannot read your
`gh` or `glab` login in its usual place; one you keep in another folder is not covered. The same goes for your ssh keys
and your AWS, Kubernetes, npm and Docker logins. Lanehouse's own state is closed to them too. They write only in their
own folder and a few places that work needs, such as the project's `.git` for a lane's commits.

This is a fence against mistakes and injected instructions, **not an operating-system boundary**. In particular:

- It works from a list. A chat's commands can read any other file you can read, other tools' logins included.
- Switch the chat to **Full access** when you want its tools to run outside this fence.
- **Open terminal** gives you your own shell in the chat’s folder while the conversation stays open.
- Your hooks and your plugins' hooks run outside it.
- A Claude chat can reach every port on `127.0.0.1`.
- A chat can write files that a later command of yours runs. Look at a lane's changes before you run them.

[docs/isolation.md](docs/isolation.md) has the full list of what is kept out and what stays open.

## State of the project

Early: version 0.1.0, used by one person, its author. Expect rough edges and changes that break things. There is no
release yet; you run it from a checkout.

## More

- [Using Lanehouse](docs/usage.md): how lanes, reports, Home, Changes and the chats behave
- [Isolation](docs/isolation.md)
- [Architecture](docs/architecture.md)
- [Development](docs/development.md) and [CONTRIBUTING.md](CONTRIBUTING.md)
- [SECURITY.md](SECURITY.md): how to report a problem privately

## Licence

[MIT](LICENSE). Code and assets from other projects are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Claude and Claude Code are Anthropic's products and Codex is OpenAI's. This project belongs to neither company.
