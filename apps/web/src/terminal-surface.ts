import type { Grid } from "@lanehouse/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import { terminalStyles } from "./terminal-styles.ts";

export type Surface = {
  write(bytes: Uint8Array): Promise<void>;
  reset(): void;
  setGrid(grid: Grid): void;
  setWritable(writable: boolean): void;
  // A kept view samples its theme again once its element is back in the document: styles read away from it are empty.
  refreshTheme(): void;
  focus(): void;
  dispose(): void;
};
type Handlers = {
  input(bytes: Uint8Array): void;
  grid(grid: Grid): void;
  keyboardHelpId: string;
  leaveFocus(): void;
  room?: boolean;
};
export type CreateSurface = (host: HTMLElement, handlers: Handlers) => Surface;

export const createTerminalSurface: CreateSurface = (host, handlers) => {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const chats = host.closest<HTMLElement>(".chats-view");
  const darkTheme = () => {
    const choice = chats?.dataset.chatsTheme;
    return choice === "dark" || (choice !== "light" && dark.matches);
  };
  const room = handlers.room ? host.closest(".room-terminal-view") : null;
  const palette = room ? host.ownerDocument.createElement("canvas").getContext("2d") : null;
  const terminalTheme = () => {
    const isDark = darkTheme();
    const colors = theme(isDark);
    if (room && palette && host.parentElement) {
      // Reverse video takes its text color from this background, so blend the pane layers into an opaque color.
      palette.fillStyle = getComputedStyle(room).backgroundColor;
      palette.fillRect(0, 0, 1, 1);
      palette.fillStyle = getComputedStyle(host.parentElement).backgroundColor;
      palette.fillRect(0, 0, 1, 1);
      const { data } = palette.getImageData(0, 0, 1, 1);
      colors.background = "#" + [...data.slice(0, 3)].map((value) => value.toString(16).padStart(2, "0")).join("");
      const hostStyles = getComputedStyle(host);
      colors.foreground = hostStyles.color;
      colors.cursor = colors.foreground;
      Object.assign(colors, roomAnsiColors(hostStyles, isDark));
    }
    return colors;
  };
  const styles = terminalStyles(host.ownerDocument);
  const terminal = new Terminal({
    documentOverride: styles.document,
    theme: terminalTheme(),
    fontFamily: "ui-monospace, monospace",
    fontSize: 14,
    cursorBlink: true,
    disableStdin: true,
    minimumContrastRatio: 4.5,
    // A terminal sequence can annotate text with an arbitrary URI.
    linkHandler: { activate() {} },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  styles.observeCellColors(host);
  terminal.textarea?.setAttribute("aria-label", "Terminal input");
  terminal.textarea?.setAttribute("aria-describedby", handlers.keyboardHelpId);
  terminal.textarea?.setAttribute("aria-keyshortcuts", "Shift+Escape");
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown" || event.key !== "Escape" || !event.shiftKey ||
        event.altKey || event.ctrlKey || event.metaKey) return true;
    event.preventDefault();
    event.stopPropagation();
    handlers.leaveFocus();
    return false;
  });
  const encoder = new TextEncoder();
  const text = terminal.onData((data) => handlers.input(encoder.encode(data)));
  const binary = terminal.onBinary((data) => handlers.input(Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
  const measure = () => {
    if (!host.clientWidth || !host.clientHeight) return;
    const grid = fit.proposeDimensions();
    if (grid && Number.isFinite(grid.cols) && Number.isFinite(grid.rows)) {
      handlers.grid({ cols: Math.min(1000, grid.cols), rows: Math.min(1000, grid.rows) });
    }
  };
  const observer = new ResizeObserver(measure);
  observer.observe(host);
  const setTheme = () => { terminal.options.theme = terminalTheme(); };
  const themes = new MutationObserver(setTheme);
  if (chats) themes.observe(chats, { attributes: true, attributeFilter: ["data-chats-theme", "data-chats-palette"] });
  dark.addEventListener("change", setTheme);
  const writes = new Set<() => void>();

  return {
    write(bytes) {
      return new Promise((resolve) => {
        const done = () => { writes.delete(done); resolve(); };
        writes.add(done);
        terminal.write(bytes, done);
      });
    },
    reset: () => terminal.reset(),
    setGrid: ({ cols, rows }) => terminal.resize(cols, rows),
    setWritable: (writable) => {
      terminal.options.disableStdin = !writable;
      terminal.textarea?.setAttribute("aria-readonly", String(!writable));
      if (writable) measure();
    },
    refreshTheme: setTheme,
    focus: () => terminal.focus(),
    dispose() {
      observer.disconnect();
      themes.disconnect();
      dark.removeEventListener("change", setTheme);
      text.dispose();
      binary.dispose();
      terminal.dispose();
      styles.dispose();
      for (const done of writes) done();
    },
  };
};

function theme(dark: boolean): ITheme {
  return dark
    ? { background: "#16181e", foreground: "#f2f0eb", cursor: "#f2f0eb", selectionBackground: "#3a4050" }
    : { background: "#fafafa", foreground: "#262626", cursor: "#262626", selectionBackground: "#d4d4d4" };
}

function roomAnsiColors(style: CSSStyleDeclaration, dark: boolean): ITheme {
  const tokens = {
    black: "--terminal-ansi-black", brightBlack: "--terminal-ansi-bright-black",
    red: "--red", brightRed: "--terminal-ansi-bright-red",
    green: "--green", brightGreen: "--terminal-ansi-bright-green",
    yellow: "--amber", brightYellow: "--terminal-ansi-bright-yellow",
    blue: "--blue", brightBlue: "--terminal-ansi-bright-blue",
    magenta: "--purple", brightMagenta: "--terminal-ansi-bright-magenta",
    cyan: "--cyan", brightCyan: "--terminal-ansi-bright-cyan",
    white: "--terminal-ansi-white", brightWhite: "--terminal-ansi-bright-white",
  };
  return Object.fromEntries(Object.entries(tokens).flatMap(([key, token]) => {
    // Custom properties retain light-dark() until used by a typed CSS property.
    const value = style.getPropertyValue(token).trim();
    const pair = /^light-dark\(\s*(#[a-f\d]+)\s*,\s*(#[a-f\d]+)\s*\)$/i.exec(value);
    const color = (pair?.[dark ? 2 : 1] ?? value).replace(/^#([\da-f])([\da-f])([\da-f])$/i, "#$1$1$2$2$3$3");
    return /^#[a-f\d]{6}$/i.test(color) ? [[key, color]] : [];
  }));
}
