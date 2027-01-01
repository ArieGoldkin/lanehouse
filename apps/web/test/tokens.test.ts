import { expect, test } from "bun:test";
import { PALETTES } from "../src/chats/theme.ts";
import { contrast } from "./color-contrast.ts";

const source = new URL("../src/", import.meta.url);
const schemes = ["light", "dark"] as const;

function tokenBlock(css: string, selector: string): string {
  const start = css.indexOf(selector);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  if (start < 0 || open < 0 || close < 0) throw new Error(`Missing token block for ${selector}`);
  return css.slice(open + 1, close);
}

function colors(token: string, ...blocks: string[]): [string, string] {
  const declaration = new RegExp(`--${token}:\\s*([^;]+)`, "i");
  const value = blocks.map((block) => block.match(declaration)?.[1]?.trim()).find(Boolean) ?? "";
  const alias = /^var\(--([\w-]+)\)$/.exec(value);
  if (alias) return colors(alias[1]!, ...blocks);
  const match = /^light-dark\(\s*(#[a-f0-9]{6}),\s*(#[a-f0-9]{6})\s*\)$/i.exec(value);
  if (!match) throw new Error(`Missing hex color pair for --${token}`);
  return [match[1]!, match[2]!];
}

test("the tokens meet normal text contrast in both schemes", async () => {
  const css = await Bun.file(new URL("tokens.css", source)).text();
  const base = tokenBlock(css, ":root");
  const colored = tokenBlock(css, '[data-chats-palette]:not([data-chats-palette="graphite"])');
  const surfaces = ["bg", "panel", "float", "message", "sidebar"];
  const failures: string[] = [];

  function check(label: string, foreground: [string, string], background: [string, string], minimum = 4.5) {
    for (const [index, scheme] of schemes.entries()) {
      const ratio = contrast(foreground[index]!, background[index]!);
      if (ratio < minimum) failures.push(`${label} (${scheme}): ${ratio.toFixed(2)}`);
    }
  }

  for (const surface of surfaces) {
    check(`muted on ${surface}`, colors("muted", base), colors(surface, base));
    check(`titles on ${surface}`, colors("text-2", base), colors(surface, base), 7);
    check(`grey lamp on ${surface}`, colors("grey", base), colors(surface, base), 3);
  }
  for (const palette of PALETTES) {
    const block = tokenBlock(css, `[data-chats-palette="${palette}"]`);
    const layers = palette === "graphite" ? [block, base] : [block, colored, base];
    check(`on-accent on ${palette}`, colors("on-accent", ...layers), colors("accent", ...layers));
    for (const surface of surfaces) {
      for (const token of ["accent-foreground", "amber", "green", "blue", "red"]) {
        check(`${palette} ${token} on ${surface}`, colors(token, ...layers), colors(surface, ...layers));
      }
    }
  }

  expect(failures).toEqual([]);
});

// color-mix(in srgb, accent N%, base), as the browser mixes it.
function mixed(percent: number, accent: string, base: string): string {
  const channel = (hex: string, index: number) => Number.parseInt(hex.slice(1 + 2 * index, 3 + 2 * index), 16);
  return "#" + [0, 1, 2].map((index) => Math.round(channel(accent, index) * percent / 100 + channel(base, index) * (1 - percent / 100))
    .toString(16).padStart(2, "0")).join("");
}

function mixes(css: string, token: string) {
  const value = new RegExp(`--${token}: light-dark\\((.*)\\);`).exec(css)?.[1] ?? "";
  const pairs = [...value.matchAll(/var\(--accent\) (\d+)%, (#[a-f0-9]{6})/gi)].map(([, percent, base]) => ({ percent: Number(percent), base: base! }));
  expect(pairs, token).toHaveLength(2);
  return pairs;
}

// What the numbers allow; accent-states-browser.test.ts reads what the page paints.
test("selected items are readable and have a visible edge in every palette and scheme", async () => {
  const css = await Bun.file(new URL("tokens.css", source)).text();
  const base = tokenBlock(css, ":root");
  const colored = tokenBlock(css, '[data-chats-palette]:not([data-chats-palette="graphite"])');
  const [fills, edges, sidebar] = [mixes(css, "selected"), mixes(css, "selected-line"), colors("sidebar", base)];
  const failures: string[] = [];
  for (const palette of PALETTES) {
    const block = tokenBlock(css, `[data-chats-palette="${palette}"]`);
    const layers = palette === "graphite" ? [block, base] : [block, colored, base];
    for (const [index, scheme] of schemes.entries()) {
      const accent = colors("accent", ...layers)[index]!;
      const fill = mixed(fills[index]!.percent, accent, fills[index]!.base);
      const edge = contrast(mixed(edges[index]!.percent, accent, edges[index]!.base), sidebar[index]!);
      if (edge < 3) failures.push(`${palette} edge (${scheme}): ${edge.toFixed(2)}`);
      for (const token of ["text", "text-2", "muted", "amber", "green", "blue", "red"]) {
        const ratio = contrast(colors(token, ...layers)[index]!, fill);
        if (ratio < 4.5) failures.push(`${palette} ${token} on selected (${scheme}): ${ratio.toFixed(2)}`);
      }
      // A pressed header button shows its icon in the accent.
      const icon = contrast(colors("accent-foreground", ...layers)[index]!, fill);
      if (icon < 3) failures.push(`${palette} icon on selected (${scheme}): ${icon.toFixed(2)}`);
    }
  }
  expect(failures).toEqual([]);
});

test("a text field has a visible edge on every surface that holds one", async () => {
  const css = await Bun.file(new URL("tokens.css", source)).text();
  const base = tokenBlock(css, ":root");
  const [, light, rgb, alpha] = /--field: light-dark\((#[a-f0-9]{6}), rgba\(([\d, ]+), ([\d.]+)\)\);/.exec(base)!;
  const dark = "#" + rgb!.split(", ").map((value) => Number(value).toString(16).padStart(2, "0")).join("");
  for (const surface of ["bg", "panel", "float", "sidebar"]) {
    const [onLight, onDark] = colors(surface, base);
    expect(contrast(light!, onLight), `light ${surface}`).toBeGreaterThanOrEqual(3);
    expect(contrast(mixed(Number(alpha) * 100, dark, onDark), onDark), `dark ${surface}`).toBeGreaterThanOrEqual(3);
  }
});

test("web source has no declarations or reads of the retired tokens", async () => {
  const retired = /--(?:page|surface|ink|ready|error)(?![\w-])/g;
  const files = new Bun.Glob("**/*.{css,vue,ts}");
  const violations: string[] = [];
  for await (const file of files.scan({ cwd: source.pathname })) {
    const content = await Bun.file(new URL(file, source)).text();
    const tokens = [...new Set(content.match(retired) ?? [])];
    if (tokens.length) violations.push(`${file}: ${tokens.join(", ")}`);
  }
  expect(violations.sort()).toEqual([]);
});
