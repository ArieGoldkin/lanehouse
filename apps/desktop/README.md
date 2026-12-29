# Lanehouse Preview for macOS

Run this from the checkout on an Apple Silicon Mac with Bun 1.4.5 or newer.

```sh
bun --no-env-file scripts/install-desktop.ts
```

Open `.develop/Lanehouse Preview.app` from Finder. It uses this checkout and the absolute Bun executable from setup, so keep both in place. The preview shares the Lanehouse server and state with the browser and keeps its own profile alongside that state. Your theme, window size, and sign-in persist across Quit. Half-written messages are discarded on Quit. The server and agents continue to run when you close or quit the preview.

Browser-only setup uses the root lockfile. The preview uses its own lockfile and verifies the Electron 45.8.2 arm64 archive against its published SHA-256 before unpacking. The app bundle uses local ad hoc signing and has no installer distribution or updater.

To run the smoke suite unattended, use the existing Playwright dependency and the packaged executable. Tests use hidden windows, scratch profiles and state, and reserve ports from the assigned range.

```sh
LANEHOUSE_TEST_PORT_RANGE=47285-47289 LANEHOUSE_DESKTOP_BUNDLE=".develop/Lanehouse Preview.app" \
  bun --no-env-file test --isolate ./apps/desktop/test/desktop.smoke.ts
```
