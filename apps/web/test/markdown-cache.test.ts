import { expect, test } from "bun:test";
import { createMarkdownCache, renderMessage, shownText } from "../src/chats/conversation.ts";

// A streamed chunk re-renders only its own entry; unchanged entries reuse their HTML.
const entries = (count: number, last = "Streaming") =>
  Array.from({ length: count }, (_, index) => ({ id: `e${index}`, text: index === count - 1 ? last : `Reply **${index}**` }));

test("a chunk on a 300-entry chat renders one entry, and pruned ids render again", () => {
  let renders = 0;
  const cache = createMarkdownCache((text) => { renders += 1; return renderMessage(text); });
  const render = (list: { id: string; text: string }[]) => new Map(list.map(({ id, text }) => [id, cache.html(id, text)]));

  const first = render(entries(300));
  expect(renders).toBe(300);
  expect(first.get("e1")).toBe("<p>Reply <strong>1</strong></p>\n");

  renders = 0;
  const next = render(entries(300, "Streaming more"));
  expect(renders).toBe(1);
  expect(next.get("e299")).toBe("<p>Streaming more</p>\n");
  expect(next.get("e1")).toBe(first.get("e1"));

  // Only ids still shown are kept; a dropped id that comes back renders again.
  cache.keep(new Set(["e1"]));
  expect(cache.size).toBe(1);
  renders = 0;
  render(entries(3));
  expect(renders).toBe(2);
});

test("the cache key is the shown text, so collapsing and expanding a long reply each render the right HTML", () => {
  let renders = 0;
  const cache = createMarkdownCache((text) => { renders += 1; return renderMessage(text); });
  const entry = { id: "long", text: "a".repeat(1700), streaming: false };
  const collapsed = shownText(entry, false);
  expect(collapsed).toBe("a".repeat(1400) + "…");
  expect(shownText(entry, true)).toBe(entry.text);
  // A short or streaming reply is never collapsed.
  expect(shownText({ ...entry, streaming: true }, false)).toBe(entry.text);
  expect(shownText({ ...entry, text: "short" }, false)).toBe("short");

  expect(cache.html("long", collapsed)).toBe(`<p>${"a".repeat(1400)}…</p>\n`);
  expect(cache.html("long", shownText(entry, true))).toBe(`<p>${entry.text}</p>\n`);
  expect(cache.html("long", shownText(entry, false))).toBe(`<p>${"a".repeat(1400)}…</p>\n`);
  expect(renders).toBe(3);
});

test("a link to a file on this Mac shows its name, with the path in its tooltip; other schemes stay as written", () => {
  expect(renderMessage("Result: [watering plan.md](</lanes/a b/watering.md>)").trim())
    .toBe('<p>Result: <span title="/lanes/a b/watering.md">watering plan.md</span></p>');
  expect(renderMessage("[a](./notes.md)").trim()).toBe('<p><span title="./notes.md">a</span></p>');
  expect(renderMessage("[a](/src/a.ts:42) [b](/src/b.ts#L7)").trim())
    .toBe('<p><span title="/src/a.ts:42">a</span> <span title="/src/b.ts#L7">b</span></p>');
  // Code in a sentence is not a link.
  expect(renderMessage("handlers[name](event)").trim()).toBe("<p>handlers[name](event)</p>");
  expect(renderMessage('[a](/x"onmouseover="b)')).not.toContain('"onmouseover="');
  expect(renderMessage("[a](https://example.com)")).toContain('<a href="https://example.com" rel="noopener noreferrer" target="_blank">a</a>');
  for (const href of ["javascript:alert(1)", "file:///lanes/x", "//example.com/x", "data:text/html,x"]) {
    expect(renderMessage(`[a](${href})`)).toBe(`<p>[a](${href})</p>\n`);
  }
});
