# Desktop development

Build a scratch copy from the checkout on Apple Silicon, with Bun 1.4.5 and the workspace dependencies installed.

```sh
scratch=$(mktemp -d)
bun --no-env-file scripts/install-desktop.ts --output "$scratch/Lanehouse Preview.app"
```

The app uses this checkout and the Bun path found during setup. The installer verifies the Electron 45.8.2 arm64
archive before unpacking and signs the bundle ad hoc. The app keeps its profile alongside the server state. Theme,
window size and sign-in persist across Quit. Reloading preserves a half-written message. Quitting discards it.

The smoke suite uses the installed Playwright dependency and the packaged executable. It uses hidden windows, scratch profiles and state, and ports from the assigned range.

```sh
LANEHOUSE_TEST_PORT_RANGE=47283-47285 LANEHOUSE_DESKTOP_BUNDLE="$scratch/Lanehouse Preview.app" \
  bun --no-env-file test --isolate ./apps/desktop/test/desktop.smoke.ts
```

For startup screenshots, also set `LANEHOUSE_DESKTOP_STARTING_PICTURES` to the output directory and select the slow-login test.
