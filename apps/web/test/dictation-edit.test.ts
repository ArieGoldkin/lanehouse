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

test.each([
  ["open the web socket is ready", "open the websocket is ready and then restart", "and then restart"],
  ["use the data base and go", "use the database and go now please", "now please"],
  ["Please check the lo", "Please check the login page and", "login page and"],
  ["it costs twenty five dollars and", "it costs $25 and then we go home", "then we go home"],
  ["The 3r", "The 3rd lane", "3rd lane"],
  ["lo", "login page", "login page"],
  ["data ba", "database now please", "database now please"],
  ["we need to run the", "we need to run these tests and the build", "these tests and the build"],
  ["we need to run the", "Please run these tests and the build", "these tests and the build"],
  ["please run the check", "please run the test and check the build", "test and check the build"],
  ["please check logs now", "please examine logs now and please check logs now again", "and please check logs now again"],
  ["start the web socket check", "start the websocket test check build", "test check build"],
  ["go go", "please go go ahead", "go ahead"],
] as const)("a frozen %s keeps the new words from %s", (frozen, revised, tail) => {
  const take = new DictatedRange(0);
  const before = take.replace("", frozen);
  const space = before.indexOf(" ");
  const edit = space < 0 ? 1 : space;
  const typed = before.slice(0, edit) + "," + before.slice(edit);
  take.edit(before, typed, { start: edit, end: edit });
  expect(take.replace(typed, revised)).toBe(typed + " " + tail);
});

test("seeded transcript revisions keep every new word in order with at most three repeated words", () => {
  let seed = 0x98f203;
  const random = (bound: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return (seed >>> 16) % bound;
  };
  const vocabulary = "yellow purple orange silver planet garden morning boxes eighty amber kernel wooden gentle music close clear poster bottle nearby value".split(" ");
  const newWords = ["later", "please", "restart", "again", "tomorrow", "safely"];
  for (let sample = 0; sample < 420; sample++) {
    const kind = sample % 8;
    const pool = [...vocabulary];
    const revised = Array.from({ length: 2 + random(15) }, () => pool.splice(random(pool.length), 1)[0]!);
    const frozen = [...revised];
    const last = revised.length - 1;
    const at = random(revised.length);
    switch (kind) {
      case 0: {
        const joinAt = random(last);
        revised.splice(joinAt, 2, revised[joinAt]! + revised[joinAt + 1]!);
        break;
      }
      case 1: {
        const word = revised[at]!;
        const split = 1 + random(word.length - 1);
        revised.splice(at, 1, word.slice(0, split), word.slice(split));
        break;
      }
      case 2: revised[at] = revised[at]!.toUpperCase(); break;
      case 3: revised[at] = "(" + revised[at]! + "),"; break;
      case 4:
        frozen[last] = revised[last]!.slice(0, 2);
        if (last > 1 && random(2)) revised[0] = "corrected";
        break;
      case 5: revised[at] = "corrected"; break;
      case 6: {
        frozen[last] = revised[last]!.slice(0, 2);
        revised.splice(last - 1, 2, revised[last - 1]! + revised[last]!);
        break;
      }
      case 7:
        frozen[last] = revised[last] = revised[last - 1]!;
        revised[last - 1] = "corrected";
        break;
    }
    const added = newWords.slice(0, 1 + random(newWords.length));
    if (kind === 4 && random(2)) added.push(frozen[last]!);
    if (kind === 5 && random(2)) added.push(...frozen.slice(-3));
    if (kind === 7) added.unshift(frozen[last]!);
    const take = new DictatedRange(0);
    const before = take.replace("", frozen.join(" "));
    const edit = frozen.slice(0, 1 + random(last)).join(" ").length;
    const typed = before.slice(0, edit) + "," + before.slice(edit);
    take.edit(before, typed, { start: edit, end: edit });
    const heard = [...revised, ...added].join(" ");
    const actual = take.replace(typed, heard);
    const appended = actual.slice(typed.length).trim().split(/\s+/u);
    const debug = `sample ${sample}, ${before} → ${heard}, draft: ${actual}`;
    expect(actual.startsWith(typed + " "), debug).toBe(true);
    expect(appended.slice(-added.length), debug).toEqual(added);
    expect(appended.length - added.length, debug).toBeLessThanOrEqual(3);
    if (kind === 4 || kind === 6) {
      expect(appended, debug).toContain(revised.at(-1)!);
    }
  }
});
