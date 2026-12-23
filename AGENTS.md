# Working rules for agents in this repo

## Keep it simple

Start from the simplest design that meets the plan. Add machinery only for a stated need, and name each addition with its reason.

- Fixed choices: Vue for the UI, Bun for the runtime, terminals in a separate holder process, roles are Lanehouse data.
- If you copy code from another project, keep its licence notice and list the file in `THIRD_PARTY_NOTICES.md`.

## Other rules

- Bind 127.0.0.1 only; a per-launch token on every request; state files 0600 in a 0700 directory.
- No dependency on another terminal app, a password manager, launchd or Python. Setup must stay one command.
- Never read env files. Never stop processes by name pattern.
