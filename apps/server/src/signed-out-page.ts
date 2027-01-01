import { createHash } from "node:crypto";
import { BROWSER_APP_PATH } from "../../../packages/contracts/src/index.ts";

// A browser without a session cannot load the app's assets, so this page carries its own stylesheet.
// The values are copied from apps/web/src/tokens.css; signed-out-page.test.ts fails when they drift.
export const SIGNED_OUT_TOKENS = {
  bg: ["#fbfbfd", "#1b1d24"],
  panel: ["#ffffff", "#252932"],
  text: ["#18191f", "#f2f0eb"],
  muted: ["#555761", "#c6c5c6"],
  border: ["#d3d6df", "rgba(242, 240, 235, 0.13)"],
  code: ["rgba(52, 72, 130, 0.08)", "rgba(178, 192, 230, 0.09)"],
} as const;

export const SIGNED_OUT_FONTS = {
  sans: '-apple-system, BlinkMacSystemFont, Inter, "Segoe UI", system-ui, sans-serif',
  mono: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace',
} as const;

export type SignedOutReason = "signed-out" | "used" | "unavailable";

const scheme = (index: 0 | 1) =>
  Object.entries(SIGNED_OUT_TOKENS).map(([name, values]) => `--${name}:${values[index]}`).join(";");

export const SIGNED_OUT_STYLE = [
  `:root{color-scheme:light dark;${scheme(0)}}`,
  `@media (prefers-color-scheme:dark){:root{${scheme(1)}}}`,
  "*{box-sizing:border-box}",
  `body{margin:0;min-height:100dvh;background:var(--bg);color:var(--text);font:14px/1.5 ${SIGNED_OUT_FONTS.sans}}`,
  "header{display:flex;align-items:center;gap:8px;height:40px;padding:6px 16px;border-bottom:1px solid var(--border);" +
    "background:var(--panel);font-size:12px;line-height:1.3}",
  ".wordmark{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;letter-spacing:-0.01em}",
  ".status{margin:0 0 0 auto;color:var(--muted)}",
  "main{width:min(400px,calc(100% - 32px));margin:clamp(2rem,12vh,8rem) auto 24px;padding:24px;" +
    "border:1px solid var(--border);border-radius:8px;background:var(--panel)}",
  "h1{margin:0;font-size:20px;font-weight:600;line-height:1.3;letter-spacing:-0.02em}",
  "p{margin:8px 0 0;color:var(--muted)}",
  ".command{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:12px}",
  ".command button{padding:4px 10px;border:1px solid var(--border);border-radius:4px;" +
    "background:var(--panel);color:var(--text);font:inherit;cursor:pointer}",
  ".reload{margin-top:16px;padding-top:12px;border-top:1px solid var(--border)}",
  ".reload a{color:var(--text);text-underline-offset:2px}",
  "#copy-status:empty{margin:0}",
  `code{padding:0.12em 0.36em;border-radius:4px;background:var(--code);color:var(--text);` +
    `font:0.92em ${SIGNED_OUT_FONTS.mono};white-space:nowrap}`,
].join("");

// The Lanehouse mark, small version, as plain SVG with presentation attributes only: the CSP allows no style
// attribute. The house follows the text colour; the two lead panes keep their brand colours. Decorative: the name
// next to it carries the meaning.
const BRAND_GLYPH = '<svg viewBox="56 52 400 404" width="16" height="16" aria-hidden="true" focusable="false">' +
  '<path d="M84 212 L256 84 L428 212 V400 a32 32 0 0 1 -32 32 H116 a32 32 0 0 1 -32 -32 Z" fill="none" ' +
  'stroke="currentColor" stroke-width="40" stroke-linejoin="round"/>' +
  '<line x1="256" y1="236" x2="256" y2="410" stroke="currentColor" stroke-width="32" stroke-linecap="round"/>' +
  '<rect x="124" y="322" width="96" height="52" rx="20" fill="#3f66e8"/>' +
  '<rect x="292" y="322" width="96" height="52" rx="20" fill="#4bc7be"/></svg>';

export const SIGNED_OUT_STYLE_HASH = `sha256-${createHash("sha256").update(SIGNED_OUT_STYLE, "utf8").digest("base64")}`;

export const SIGNED_OUT_COPY_PATH = `${BROWSER_APP_PATH}signed-out.js`;
export const SIGNED_OUT_COPY_SCRIPT = `
  const command = document.getElementById("open-command");
  const copy = document.getElementById("copy-command");
  const status = document.getElementById("copy-status");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(command.textContent);
      status.textContent = "Copied";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(command);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = "Copy the selected command.";
    }
  });
`;

const details: Record<SignedOutReason, string> = {
  "signed-out": "This browser is signed out.",
  used: "This link was already used. Each link works only once.",
  unavailable: "This pairing link is invalid or has expired.",
};

const everydayHelp =
  "<p>Open Lanehouse from Spotlight or the Dock to land in a signed-in tab.</p>" +
  "<p>If you don’t have the icon, run this in your terminal.</p>" +
  '<div class="command"><code id="open-command">lanehouse open</code>' +
  '<button type="button" id="copy-command">Copy</button></div>' +
  '<p id="copy-status" role="status"></p>' +
  "<p>Using another browser or profile? Run lanehouse open --print and paste the link.</p>";
const previewHelp =
  "<p>This Lanehouse was started for testing. Ask whoever started it to open it for you, or run its start command with open.</p>";

export function signedOutPage(reason: SignedOutReason, preview: boolean): string {
  const status = reason === "signed-out" ? "Signed out" : "Not signed in";
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light dark">' +
    `<title>Open Lanehouse</title><style>${SIGNED_OUT_STYLE}</style>` +
    (preview ? "" : `<script src="${SIGNED_OUT_COPY_PATH}" defer></script>`) + "</head><body>" +
    `<header><span class="wordmark">${BRAND_GLYPH}Lanehouse</span><p class="status">${status}</p></header>` +
    "<main><h1>Open Lanehouse</h1>" +
    `<p>${details[reason]}</p>` +
    (preview ? previewHelp : everydayHelp) +
    `<p class="reload">Paired in another tab? <a href="${BROWSER_APP_PATH}">Reload</a></p></main></body></html>`;
}
