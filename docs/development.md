# Development

`.bun-version` is only a hint for version managers. The minimum Bun version is in `package.json`, and the launcher and the
holder check it when they start.

- `bun run dev` builds and watches the web app and server.
- `bun run build` builds the web app.
- `bun run check` runs strict type checking and the Bun tests.
- `bun run smoke` exercises the real holder in an installed headless browser, including server restart.
- `LANEHOUSE_SMOKE_SCREENSHOTS=state/screenshots bun run smoke` also saves desktop and phone screenshots.
- `bun run smoke:fake` checks browser pairing and terminal protocol behavior with a fake holder.
- `bun test ./apps/server/test/terminal-restart.soak.ts` runs the 60-second WebSocket restart test with 20 real shells.
- The [desktop smoke suite](../apps/desktop/README.md) exercises a packaged Lanehouse Preview in hidden windows on Apple Silicon.

The workspaces include `apps/holder` and `packages/holder-client` alongside the server, web and shared contracts.

## Publishing a release

Land the version in root `package.json` and finalize its matching changelog heading (for example, `## 0.2.0`) through the
usual review. From clean `main` at the public `main` commit, a maintainer with GitHub access can preview and publish:

```sh
bun --no-env-file run release -- 0.2.0 --dry-run
bun --no-env-file run release -- 0.2.0 --publish
```

Publishing pushes the version tag and uses the matching changelog entry as the GitHub release notes. Run the publish
command again if it was interrupted after the tag was pushed. It refuses to move an existing tag to another commit.

## The state database

The first start of a newer build moves the state database (`<state-dir>/lanehouse.sqlite`) to its schema. Older builds
then refuse to start on it ("Database migration history diverges from this build"). To be able to go back, stop
Lanehouse and copy the state directory before that first start. Rolling back means stopping Lanehouse and restoring
that copy; whatever changed after the copy (chats, settings, lanes) is lost.
