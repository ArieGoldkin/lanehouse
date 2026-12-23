import { expect, test } from "bun:test";

// The Lanehouse icon files are the project's own artwork. They must be plain, safe SVG and PNG in the brand's
// colours: no script, no outside reference, the dark tile in every theme.
const root = new URL("../../../", import.meta.url);
const read = (path: string) => Bun.file(new URL(path, root));

const icons = {
  "apps/web/src/brand/lanehouse-icon-small.svg": ["#0f0f0f", "#f5f5f5", "#3f66e8", "#4bc7be"],
  "docs/brand/lanehouse-icon.svg": ["#0f0f0f", "#f5f5f5", "#3f66e8", "#4bc7be"],
};

test.each(Object.entries(icons))("%s is one plain SVG in the brand colours, with nothing it could load or run", async (path, colours) => {
  const svg = await read(path).text();
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
  expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
  for (const colour of colours) expect(svg).toContain(colour);
  expect(svg).not.toMatch(/<script|<foreignObject|\bon[a-z]+=|href=|url\(|@import/iu);
});

test.each([
  ["apps/web/src/brand/lanehouse-icon-small-32.png", 32], ["docs/brand/lanehouse-icon-512.png", 512], ["docs/brand/lanehouse-icon-1024.png", 1024],
] as const)("%s is a %i px square PNG", async (path, size) => {
  const bytes = new Uint8Array(await read(path).arrayBuffer());
  expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  expect([view.getUint32(16), view.getUint32(20)]).toEqual([size, size]);
});

test("the macOS app icon is an icns file, and the mark component is decorative", async () => {
  const icns = new Uint8Array(await read("scripts/Lanehouse.icns").arrayBuffer());
  expect(new TextDecoder().decode(icns.slice(0, 4))).toBe("icns");
  expect(new DataView(icns.buffer).getUint32(4)).toBe(icns.length);
  const mark = await read("apps/web/src/chats/BrandMark.vue").text();
  expect(mark).toContain('aria-hidden="true"');
  expect(mark).toContain('focusable="false"');
  expect(mark).not.toMatch(/<script[^>]*src=|href=/u);
});

// The built page names the small SVG icon and its 32 px PNG fallback, each inlined as a data: URL,
// which the page's CSP already allows for images.
test("the built page's favicon links are the small SVG and the 32 px PNG, both in the page", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { buildWeb } = await import("../build.ts");
  const out = await mkdtemp(join(tmpdir(), "lanehouse-brand-build-"));
  try {
    await buildWeb(false, out);
    const html = await Bun.file(join(out, "index.html")).text();
    const links = [...html.matchAll(/<link rel="icon"([^>]*)>/gu)].map(([, attributes]) => ({
      type: /type="([^"]+)"/u.exec(attributes!)?.[1], sizes: /sizes="([^"]+)"/u.exec(attributes!)?.[1], href: /href="([^"]+)"/u.exec(attributes!)![1]!,
    }));
    expect(links.map(({ type, sizes }) => [type, sizes])).toEqual([["image/svg+xml", undefined], ["image/png", "32x32"]]);
    // A request under the pairing address after sign-in revokes the session, and nothing waits for an icon request.
    for (const { type, href } of links) expect(href).toStartWith(`data:${type}`);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);
