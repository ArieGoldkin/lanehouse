# Lanehouse Preview for macOS

Run this from the checkout on an Apple Silicon Mac with Bun 1.4.5 or newer, after installing the checkout dependencies with `bun install`.

```sh
bun --no-env-file scripts/install-desktop.ts
```

Open `.develop/Lanehouse Preview.app` from Finder. It uses this checkout and the Bun path found during setup. After `git pull`, run `bun install`, then remove the old preview bundle and rerun the build command above.

The preview shares the Lanehouse server and state with the browser and keeps its own profile alongside that state. Theme, window size, and sign-in persist across Quit. Reloading preserves half-written messages. Closing the window or quitting discards them. The server and agents continue to run when you close or quit the preview.

The preview verifies the Electron 45.8.2 arm64 archive against its published SHA-256 before unpacking and uses local ad hoc signing.

The smoke suite uses the installed Playwright dependency and the packaged executable. It uses hidden windows, scratch profiles and state, and ports from the assigned range.

```sh
LANEHOUSE_TEST_PORT_RANGE=47283-47285 LANEHOUSE_DESKTOP_BUNDLE=".develop/Lanehouse Preview.app" \
  bun --no-env-file test --isolate ./apps/desktop/test/desktop.smoke.ts
```
