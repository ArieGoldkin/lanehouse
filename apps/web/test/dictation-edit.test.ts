import { expect, test } from "bun:test";
import { DictatedRange } from "../src/chats/dictation-edit.ts";

test("replaces its own words at the caret and Escape can remove that range", () => {
  const take = new DictatedRange(5);
  const first = take.replace("left right", "one");
  expect(first).toBe("left one right");
  expect(take.replace(first, "two words")).toBe("left two words right");
  expect(take.replace("left two words right", "")).toBe("left right");
});

test("typing before or after the dictated range is preserved by revisions", () => {
  const take = new DictatedRange(5);
  const before = take.replace("left right", "one");
  take.edit(before, "my left one right", { start: 0, end: 0 });
  take.edit("my left one right", "my left one right now", { start: 17, end: 17 });
  expect(take.replace("my left one right now", "two words")).toBe("my left two words right now");
});

test("typing into dictated text freezes it and appends later words", () => {
  const take = new DictatedRange(5);
  const before = take.replace("left right", "one two");
  const edited = "left one, typed, two right";
  take.edit(before, edited, { start: 8, end: 8 });
  expect(take.replace(edited, "onetwo three")).toBe("left one, typed, two three right");
  expect(take.replace("left one, typed, two three right", "")).toBe(edited);
  expect(take.replace(edited, "corrected two three")).toBe("left one, typed, two three right");
});

test("a repeated frozen phrase aligns near the end of the frozen words", () => {
  const take = new DictatedRange(0);
  const before = take.replace("", "we can go we can go");
  const edited = "we can go, we can go";
  take.edit(before, edited, { start: 9, end: 9 });
  expect(take.replace(edited, "We can go we can go and then stop")).toBe(edited + " and then stop");
});

test("a frozen word does not match only the end of a different word", () => {
  const take = new DictatedRange(0);
  const before = take.replace("", "one");
  take.edit(before, "o,ne", { start: 1, end: 1 });
  expect(take.replace("o,ne", "two someone important")).toBe("o,ne someone important");
});
