import { expect, test } from "bun:test";
import { commandTrigger, rankCommands, selectCommand } from "../src/chats/slash-commands.ts";

test("trigger covers the leading whole token and rejects paths, URLs, arguments and composition", () => {
  expect(commandTrigger("  /kit:au arg", 7)).toEqual({ start: 2, end: 9, query: "kit:" });
  expect(commandTrigger("/kit:au arg", 9)).toBeUndefined();
  expect(commandTrigger("/kit:au", 7, true)).toBeUndefined();
  for (const text of ["/src/a", "/src\\a", "/note.md", "https://site/slash", "text /kit:au"]) {
    expect(commandTrigger(text, 2)).toBeUndefined();
  }
});

test("ranks exact, prefix, leaf prefix, name substring and description in provider order", () => {
  const rows = [
    { name: "last", description: "automated" }, { name: "pre-auto" }, { name: "other:auto-start" },
    { name: "auto-start" }, { name: "auto" }, { name: "auto-alt" },
  ];
  expect(rankCommands(rows, "AUTO").rows.map(row => row.name)).toEqual(["auto", "auto-start", "auto-alt", "other:auto-start", "pre-auto", "last"]);
  expect(rankCommands(rows, "other:au").rows.map(row => row.name)).toEqual(["other:auto-start"]);
  expect(rankCommands(rows, "there:au").rows).toEqual([]);
  const capped = rankCommands(Array.from({ length: 65 }, (_, index) => ({ name: "auto" + index })), "auto");
  expect(capped.rows).toHaveLength(50);
  expect(capped.total).toBe(65);
});

test("selection replaces the whole token, inserts one space and preserves the argument suffix", () => {
  const text = "  /kit:auzz  topic\nnext";
  const trigger = commandTrigger(text, 7)!;
  expect(selectCommand(text, trigger, "kit:auto-research")).toEqual({
    text: "  /kit:auto-research topic\nnext", caret: 21,
  });
});

test("one clear action matches both aliases", () => {
  const action = { name: "clear", aliases: ["reset", "new"] };
  for (const alias of ["reset", "new", "cle"]) {
    expect(rankCommands([action], alias).rows).toEqual([action]);
  }
});

test("a caret inside a later slash word selects that whole word and keeps surrounding whitespace", () => {
  const text = "Start /first\nCheck /kit:auzz  next";
  const start = text.indexOf("/kit");
  const trigger = commandTrigger(text, start + "/kit:au".length);
  expect(trigger).toMatchObject({ start, end: start + "/kit:auzz".length, query: "kit:au" });
  expect(selectCommand(text, trigger!, "kit:auto")).toEqual({
    text: "Start /first\nCheck /kit:auto  next", caret: start + "/kit:auto".length,
  });
  for (const word of ["a/b", "and/or", "1/2", "12/31/26", "/usr/bin", "https://x"]) {
    expect(commandTrigger("Check " + word, 7 + word.indexOf("/"))).toBeUndefined();
  }
});

test("name-only matching excludes descriptions", () => {
  const byName = { name: "review" };
  const byDescription = { name: "run", description: "Review changes" };
  expect(rankCommands([byDescription, byName], "rev", false).rows).toEqual([byName]);
});
