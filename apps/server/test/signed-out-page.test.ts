import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { SIGNED_OUT_COPY_SCRIPT, SIGNED_OUT_FONTS, SIGNED_OUT_STYLE, SIGNED_OUT_STYLE_HASH, SIGNED_OUT_TOKENS, signedOutPage,
  type SignedOutReason } from "../src/signed-out-page.ts";

const reasons: SignedOutReason[] = ["signed-out", "used", "unavailable"];
const iconHelp = "Open Lanehouse from Spotlight or the Dock to land in a signed-in tab.";
const tokens = await Bun.file(new URL("../../web/src/tokens.css", import.meta.url)).text();

function tokenPair(name: string): [string, string] {
  const value = new RegExp(`^\\s*--${name}:\\s*light-dark\\((.*)\\);\\s*$`, "m").exec(tokens)?.[1];
  if (!value) throw new Error(`Missing light-dark pair for --${name} in tokens.css`);
  let depth = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === "(") depth++;
    if (value[index] === ")") depth--;
    if (value[index] === "," && depth === 0) return [value.slice(0, index).trim(), value.slice(index + 1).trim()];
  }
  throw new Error(`Unreadable light-dark pair for --${name}`);
}

function text(html: string) {
  return html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, "");
}

test.each([false, true])("signed-out pages use only the assets needed for preview=%s", (preview) => {
  for (const reason of reasons) {
    const html = signedOutPage(reason, preview);
    const script = '<script src="/lanehouse/signed-out.js" defer></script>';
    expect(html.match(/<script[^>]*>[\s\S]*?<\/script>/gi) ?? []).toEqual(preview ? [] : [script]);
    expect(html).not.toMatch(/https?:/i);
    expect(html).not.toMatch(/url\(/i);
    expect(html.replace(script, "")
      .replace('<a href="/lanehouse/">Reload</a>', ""))
      .not.toMatch(/@import|@font-face|<link|<img|<iframe|<object|<embed|<form|\ssrc=|\shref=/i);
    expect(html).not.toMatch(/http-equiv|\son\w+=/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html).toContain(`<style>${SIGNED_OUT_STYLE}</style>`);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
  }
});

test("the stylesheet hash is the sha256 of the exact inline stylesheet", () => {
  const digest = createHash("sha256").update(SIGNED_OUT_STYLE, "utf8").digest("base64");
  expect(SIGNED_OUT_STYLE_HASH).toBe(`sha256-${digest}`);
});

test("the everyday signed-out page shows the command and how to use it", () => {
  const html = signedOutPage("signed-out", false);
  expect(html).toContain("<title>Open Lanehouse</title>");
  expect(html).toContain("<h1>Open Lanehouse</h1>");
  expect(text(html)).toContain("This browser is signed out.");
  expect(html.match(/<code[^>]*>(.*?)<\/code>/g)).toEqual(['<code id="open-command">lanehouse open</code>']);
  expect(html).toContain('<button type="button" id="copy-command">Copy</button>');
  expect(text(html)).toContain("Using another browser or profile? Run lanehouse open --print and paste the link.");
  expect(text(html)).toContain("Paired in another tab? Reload");
  expect(html).toContain('<a href="/lanehouse/">Reload</a>');
});

test.each(reasons)("only the everyday %s variant puts the icon before the terminal fallback", (reason) => {
  const everyday = signedOutPage(reason, false);
  const terminalHelp = "If you don’t have the icon, run this in your terminal.";
  expect(everyday).toContain(iconHelp);
  expect(everyday).toContain(terminalHelp);
  expect(everyday.indexOf(iconHelp)).toBeLessThan(everyday.indexOf(terminalHelp));
  expect(everyday.indexOf(terminalHelp)).toBeLessThan(everyday.indexOf('id="open-command"'));
  expect(everyday).toContain('id="copy-command">Copy</button>');
  expect(signedOutPage(reason, true)).not.toContain(iconHelp);
});

test("the preview signed-out page explains how to ask for access", () => {
  const html = signedOutPage("signed-out", true);
  expect(text(html)).toContain("This Lanehouse was started for testing. Ask whoever started it to open it for you, or run its start command with open.");
  expect(html).not.toMatch(/lanehouse open|<code|<button/i);
  expect(html).toContain('<a href="/lanehouse/">Reload</a>');
});

test("pairing-link recovery keeps the reason and points Reload to the clean app URL", () => {
  expect(text(signedOutPage("used", false))).toContain("This link was already used.");
  expect(text(signedOutPage("unavailable", false))).toContain("This pairing link is invalid or has expired.");
  for (const reason of ["used", "unavailable"] as const) {
    const html = signedOutPage(reason, true);
    expect(text(html)).toContain("Not signed in");
    expect(html).toContain("This Lanehouse was started for testing.");
    expect(html).toContain('<a href="/lanehouse/">Reload</a>');
  }
});

function copyFixture(writeText: (value: string) => Promise<void>) {
  const command = { textContent: "lanehouse open" };
  const status = { textContent: "" };
  let click: (() => Promise<void>) | undefined;
  const button = {
    addEventListener(type: string, callback: () => Promise<void>) {
      if (type === "click") click = callback;
    },
  };
  const selected: unknown[] = [];
  const range = { selectNodeContents: (node: unknown) => { selected.push(node); } };
  const applied: unknown[] = [];
  const elements = { "open-command": command, "copy-command": button, "copy-status": status };
  runInNewContext(SIGNED_OUT_COPY_SCRIPT, {
    document: { getElementById: (id: keyof typeof elements) => elements[id], createRange: () => range },
    navigator: { clipboard: { writeText } },
    window: { getSelection: () => ({
      removeAllRanges: () => { applied.length = 0; },
      addRange: (value: unknown) => { applied.push(value); },
    }) },
  });
  expect(click).toBeDefined();
  return { click: click!, command, status, selected, applied, range };
}

test("Copy writes the displayed command and confirms it without a server request", async () => {
  const clipboard: string[] = [];
  const { click, command, status } = copyFixture(async (value) => { clipboard.push(value); });
  await click();
  expect(clipboard).toEqual([command.textContent]);
  expect(status.textContent).toBe("Copied");
});

test("Copy selects the displayed command when the clipboard rejects", async () => {
  const { click, command, status, selected, applied, range } = copyFixture(async () => {
    throw new Error("Clipboard access denied");
  });
  await click();
  expect(selected).toEqual([command]);
  expect(applied).toEqual([range]);
  expect(status.textContent).toBe("Copy the selected command.");
});

test("the page text stays neutral", () => {
  for (const reason of reasons) {
    expect(text(signedOutPage(reason, false))).not.toMatch(/claude|anthropic|board/i);
    expect(text(signedOutPage(reason, true))).not.toMatch(/claude|anthropic|board/i);
  }
});

test("the copied colour literals match tokens.css", () => {
  for (const [name, [light, dark]] of Object.entries(SIGNED_OUT_TOKENS)) {
    expect([name, light, dark]).toEqual([name, ...tokenPair(name)]);
    expect(SIGNED_OUT_STYLE).toContain(light);
    expect(SIGNED_OUT_STYLE).toContain(dark);
  }
});

test("the copied font stacks match tokens.css", () => {
  for (const [name, stack] of Object.entries(SIGNED_OUT_FONTS)) {
    expect(tokens).toContain(`--${name}: ${stack};`);
    expect(SIGNED_OUT_STYLE).toContain(stack);
  }
});

test("the stylesheet follows the browser colour scheme", () => {
  expect(SIGNED_OUT_STYLE).toContain("color-scheme:light dark");
  expect(SIGNED_OUT_STYLE).toContain("@media (prefers-color-scheme:dark)");
});

// The signed-out page's wordmark carries the same glyph, as plain SVG with presentation attributes only
// (the CSP allows only the page's one hashed stylesheet).
test("the signed-out wordmark shows the Lanehouse glyph before the name, with no style attribute", () => {
  for (const reason of reasons) {
    const html = signedOutPage(reason, false);
    const wordmark = /<span class="wordmark">(.*?)<\/span>/su.exec(html)?.[1] ?? "";
    expect(wordmark.startsWith("<svg ")).toBe(true);
    expect(wordmark.endsWith("</svg>Lanehouse")).toBe(true);
    expect(wordmark.replace(/<[^>]+>/gu, "")).toBe("Lanehouse");
    expect(wordmark).toContain('aria-hidden="true"');
    expect(wordmark).toContain('stroke="currentColor"');
    expect(wordmark).toContain('fill="#3f66e8"');
    expect(wordmark).toContain('fill="#4bc7be"');
    expect(html).not.toMatch(/\sstyle=/u);
  }
  expect(SIGNED_OUT_STYLE).toContain(".wordmark{display:inline-flex;align-items:center;gap:6px;");
  expect(SIGNED_OUT_STYLE_HASH).toBe(`sha256-${createHash("sha256").update(SIGNED_OUT_STYLE, "utf8").digest("base64")}`);
});
