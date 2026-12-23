# Contributing

Lanehouse is early and has one maintainer. For anything larger than a small fix, open an issue first, so you do not
build something that will not fit.

## Set up

You need macOS for the whole app, and [Bun](https://bun.sh) 1.4.5 or newer.

```sh
bun install
bun run dev        # builds and watches the web app and the server
```

`bun run dev` uses `~/.lanehouse`. To keep your own chats out of it, start the server with another folder:
`bun run start --state-dir <path>`. The folder must be yours, with mode `0700`.

## Check a change

```sh
bun run typecheck
bun test --isolate <the test files you touched>
bun test --isolate                  # everything
```

- `apps/web/test/*-browser.test.ts` drives an installed Chrome or Chromium. Run one file at a time.
- The tests that start the real terminal holder need macOS. `.github/workflows/ci.yml` lists them.
- [docs/development.md](docs/development.md) lists the other commands, and
  [docs/architecture.md](docs/architecture.md) says how the parts fit.

## Rules

- [AGENTS.md](AGENTS.md) holds the rules for people and coding agents alike: start simple, name the reason for each
  addition, bind `127.0.0.1` only, never read env files.
- A change to what a chat may read, write or reach needs a test and an update to [docs/isolation.md](docs/isolation.md).
- Never change the SQL of a migration that has been released: its checksum is stored in every database. Add a new one.
- If you copy code or assets, keep the licence notice and add the file to `THIRD_PARTY_NOTICES.md`.
- `.claude/settings.json` makes Claude Code ask before commands that push, delete or merge. It is a prompt aid, not a
  security boundary.

By contributing you agree that your contribution is under the [MIT licence](LICENSE).
