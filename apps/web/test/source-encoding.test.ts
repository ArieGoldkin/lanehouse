import { expect, test } from "bun:test";
import { Glob } from "bun";

// Text saved twice as UTF-8 shows as "Loading chatâ¦" instead of "Loading chat…". In such text a
// Latin-1 letter is followed by a C1 control (U+0080 to U+009F), which no source file has on purpose.
const MOJIBAKE = /[Â-ô][\u0080-\u009f]/u;
const root = new URL("../../../", import.meta.url).pathname;

function doubleEncoded(text: string) {
  return text.split("\n").flatMap((line, index) => (MOJIBAKE.test(line) ? [index + 1] : []));
}

test("the check finds an ellipsis saved twice as UTF-8, and passes a real one", () => {
  expect(doubleEncoded("ok\n<p>Loading chatâ\u0080¦</p>")).toEqual([2]);
  expect(doubleEncoded("<p>Loading chat…</p> é ü — ✓")).toEqual([]);
});

test("no source file has text saved twice as UTF-8", async () => {
  const found: string[] = [];
  for (const pattern of ["apps/*/src/**/*.{ts,vue,css,html}", "packages/*/src/**/*.ts"]) {
    for await (const path of new Glob(pattern).scan({ cwd: root })) {
      for (const line of doubleEncoded(await Bun.file(root + path).text())) found.push(`${path}:${line}`);
    }
  }
  expect(found).toEqual([]);
});
