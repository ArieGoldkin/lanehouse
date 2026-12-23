import { createApp } from "vue";
import { BROWSER_APP_PATH, BROWSER_SIGNED_OUT_PATH } from "@lanehouse/contracts";
import App from "./App.vue";
import { ClientRuntime } from "./runtime.ts";
import { routeHref } from "./routes.ts";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@xterm/xterm/css/xterm.css";
import "./style.css";
import "./chats/shell.css";
import "./chats/motion.css";
import "./chats/chats.css";

const runtime = new ClientRuntime({
  origin: window.location.origin,
  get storage() { return window.localStorage; },
  get sessionStorage() { return window.sessionStorage; },
  reload: () => window.location.reload(),
  fetch: (url, request) => fetch(url, request),
  openSocket: (url, protocol) => new WebSocket(url, protocol),
});

createApp(App, { runtime }).mount("#app");
runtime.subscribe(({ connection }) => {
  if (connection === "signed-out") window.location.replace(BROWSER_SIGNED_OUT_PATH);
});

for (const type of ["keydown", "pointerdown", "wheel"] as const) {
  document.addEventListener(type, (event) => {
    void runtime.noteActivity(event.isTrusted, document.visibilityState === "visible");
  }, { capture: true, passive: true });
}

async function pair() {
  if (location.pathname === BROWSER_APP_PATH) {
    await runtime.start(undefined);
    return;
  }
  // The pending pairing path authorizes static assets only until redemption.
  if (document.readyState !== "complete") {
    await new Promise<void>((resolve) => window.addEventListener("load", () => resolve(), { once: true }));
  }
  // Font URLs remain relative to the pairing path, which is spent after redemption: a late load fails there.
  await Promise.allSettled([...document.fonts].map((face) => face.load()));
  const stylesLoaded = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].every(
    (link) => {
      // The built stylesheet is same-origin. Failed loads can still expose a sheet with unreadable rules.
      try { return (link.sheet?.cssRules.length ?? 0) > 0; }
      catch { return false; }
    },
  );
  const code = /^\/pair\/([\w-]{43})\/$/.exec(location.pathname)?.[1];
  if (!code) return runtime.stop();
  const clearPairingAddress = () => {
    history.replaceState(history.state, "", routeHref(location.hash));
  };
  if (!stylesLoaded) {
    clearPairingAddress();
    return runtime.stop();
  }
  await runtime.start(code, clearPairingAddress);
}

void pair();
