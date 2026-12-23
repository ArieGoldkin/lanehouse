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
  const surfaces = ["bg", "panel", "message", "sidebar"];
  const failures: string[] = [];

  function check(label: string, foreground: [string, string], background: [string, string], minimum = 4.5) {
    for (const [index, scheme] of schemes.entries()) {
      const ratio = contrast(foreground[index]!, background[index]!);
      if (ratio < minimum) failures.push(`${label} (${scheme}): ${ratio.toFixed(2)}`);
    }
  }

  for (const surface of surfaces) {
    check(`muted on ${surface}`, colors("muted", base), colors(surface, base));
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
