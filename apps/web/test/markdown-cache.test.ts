import { expect, test } from "bun:test";
import { CHAT_PEEK_REPLY_UNITS } from "@lanehouse/contracts";
import { createMarkdownCache, plainMessage, renderMessage, shownText } from "../src/chats/conversation.ts";

test.each([
  ['[the revi', 'the revi…'],
  ['[the review](https://example.invalid/guide "A clipped title', 'the review…'],
])("review A4 Peek removes partial link syntax from %s", (cut, expected) => {
  const prefix = "a".repeat(CHAT_PEEK_REPLY_UNITS - cut.length - 1) + " ";
  expect(plainMessage(prefix + cut + "…")).toBe(prefix + expected);
});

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
  expect(renderMessage("[a](https://example.com)")).toContain('<a href="https://example.com" title="https://example.com" rel="noopener noreferrer" target="_blank">a</a>');
  for (const href of ["javascript:alert(1)", "file:///lanes/x", "//example.com/x", "data:text/html,x"]) {
    expect(renderMessage(`[a](${href})`)).toBe(`<p>[a](${href})</p>\n`);
  }
});

test("a plain web address in a reply is a link that says where it goes", () => {
  const link = (address: string, shown = address) =>
    `<a href="${address}" title="${address}" rel="noopener noreferrer" target="_blank">${shown}</a>`;
  expect(renderMessage("See https://example.com/a?b=1.")).toBe(`<p>See ${link("https://example.com/a?b=1")}.</p>\n`);
  expect(renderMessage("(http://127.0.0.1:4173/)")).toBe(`<p>(${link("http://127.0.0.1:4173/")})</p>\n`);
  // The text of a written link can say anything: the address is one hover away.
  expect(renderMessage("[docs](https://example.com/x)")).toContain(`title="https://example.com/x"`);
  expect(renderMessage("[docs](https://example.com/x 'https://bank.example')")).toContain(`title="https://example.com/x"`);
  // Everything else reads as it was written.
  expect(renderMessage("https://example.com/users/{id}")).toContain(">https://example.com/users/{id}</a>");
  expect(renderMessage("https://example.com/\u05e9\u05dc\u05d5\u05dd")).toContain(">https://example.com/\u05e9\u05dc\u05d5\u05dd</a>");
  // Characters that hide or turn text show in their encoded form, and so does a lookalike host.
  expect(renderMessage("https://example.com/a\u202eb")).not.toContain("\u202e");
  expect(renderMessage("https://ex\u0430mple.com/")).toContain(">https://xn--exmple-4nf.com/</a>");
});

test("only a full web address becomes a link by itself", () => {
  for (const text of ["README.md", "example.com", "www.example.com", "me@example.com", "//example.com/a", "ftp://example.com/a",
    "file:///tmp/a", "javascript:alert(1)", "`https://example.com`"]) {
    expect([text, renderMessage(text).includes("<a ")]).toEqual([text, false]);
  }
  expect(renderMessage("```\nhttps://example.com\n```")).not.toContain("<a ");
});

test("a long reply is not cut inside a web address", () => {
  const address = `https://example.com/${"a".repeat(60)}`;
  const text = `${"word ".repeat(272)}${address} ${"more ".repeat(80)}`;
  expect(text.slice(0, 1400)).toContain("https://example.com/");
  expect(text.slice(0, 1400)).not.toContain(address);
  expect(shownText({ text, streaming: false }, false)).not.toContain("https://");
  expect(shownText({ text: "x".repeat(2000), streaming: false }, false)).toBe("x".repeat(1400) + "…");
  // Text without spaces keeps its words: only the address that was cut goes.
  const json = JSON.stringify({ items: Array.from({ length: 60 }, (_, id) => ({ id, url: `https://example.com/item/${id}` })) });
  expect(shownText({ text: json, streaming: false }, false).length).toBeGreaterThan(1350);
});
