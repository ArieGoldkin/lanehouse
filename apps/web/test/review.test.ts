import { expect, test } from "bun:test";
import { MAX_DRAFT } from "../src/chats/conversation.ts";
import { appendReview, parsePatch, readReviewFile, sameReviewLine, type ReviewComment } from "../src/chats/diff.ts";

test("unified hunks keep old and new numbers, treating diff data as literal text", () => {
  expect(parsePatch([
    "diff --git a/example b/example", "--- a/example", "+++ b/example", "@@ -4,3 +6,3 @@ label",
    " one", "-previous", "+<script>\\u{202E}…", " last", "\\ No newline at end of file",
    "@@ -15,0 +17 @@", "+plus",
  ])).toEqual([
    { kind: "hunk", text: "@@ -4,3 +6,3 @@ label" },
    { kind: "context", text: "one", old: 4, line: 6 },
    { kind: "deleted", text: "previous", old: 5 },
    { kind: "added", text: "<script>\\u{202E}…", line: 7 },
    { kind: "context", text: "last", old: 6, line: 8 },
    { kind: "notice", text: "\\ No newline at end of file" },
    { kind: "hunk", text: "@@ -15,0 +17 @@" },
    { kind: "added", text: "plus", line: 17 },
  ]);
});

const comment: ReviewComment = {
  view: "branch", path: "src/file.ts", pathKey: "fixture", patchHash: "before", side: "old", number: 4, quote: "original…", text: "Keep this case.",
};

test("an anchor uses the original line text and side when detecting changes", () => {
  expect(sameReviewLine(comment, { kind: "deleted", text: "original…", old: 4 }, "before")).toBe(true);
  expect(sameReviewLine(comment, { kind: "added", text: "original…", line: 4 }, "before")).toBe(false);
  expect(sameReviewLine(comment, { kind: "deleted", text: "changed", old: 4 }, "before")).toBe(false);
});

test("a continuation with a different patch hash discards the first page", async () => {
  const offsets: number[] = [];
  const file = await readReviewFile(async (offset) => {
    offsets.push(offset);
    return offset ? { state: "patch", hash: "second", lines: ["+different"] }
      : { state: "patch", hash: "first", lines: ["@@ -1 +1 @@", "-before"], next: 2 };
  });
  expect(offsets).toEqual([0, 2]);
  expect(file).toEqual({ state: "stale" });
});

test("a clipped comment keeps its quote when the unread suffix may have changed", () => {
  const anchor = { ...comment, patchHash: "before" };
  const line = { kind: "deleted" as const, old: comment.number, text: comment.quote };
  expect(sameReviewLine(anchor, line, "before")).toBe(true);
  expect(sameReviewLine(anchor, line, "after")).toBe(false);
});

test("an equal line from an older draft without a patch hash is not matched", () => {
  const oldComment = { ...comment, patchHash: undefined } as unknown as ReviewComment;
  expect(sameReviewLine(oldComment, { kind: "deleted", text: oldComment.quote, old: 4 }, "before")).toBe(false);
});

test("empty patches explain the kind of file change", async () => {
  const { reviewCaption } = await import("../src/chats/diff.ts");
  const ready = { state: "ready", hash: "fixture", rows: [] } as const;
  expect(reviewCaption({ path: "new", change: "new", added: 0 }, { ...ready, rows: [] })).toBe("New empty file");
  expect(reviewCaption({ path: "gone", change: "deleted" }, { ...ready, rows: [] })).toBe("Deleted file");
  expect(reviewCaption({ path: "new", change: "renamed" }, { ...ready, rows: [], previousPath: "old" })).toBe("Renamed from old");
  expect(reviewCaption({ path: "new", change: "renamed", protected: true }, { ...ready, rows: [], previousPath: "old" })).toBe("not shown");
  expect(reviewCaption({ path: "conflict", change: "conflict" }, { ...ready, rows: [] })).toBe("Conflict");
  expect(reviewCaption({ path: "mode", change: "changed" }, { ...ready, rows: [], modeChanged: true })).toBe("File mode changed");
  expect(reviewCaption({ path: "binary", change: "changed" }, { state: "binary" })).toBe("Binary file");
});

test("a review appends its original quote without replacing the existing draft or exceeding its limit", () => {
  const text = appendReview({ text: "Already here. " }, [comment]);
  expect(text).toBe("Already here. \n\nReview comments\n\nsrc/file.ts, old line 4\n> original…\nKeep this case.");
  const review = appendReview({ text: "" }, [comment])!;
  const almostFull = { text: "x".repeat(MAX_DRAFT - review.length - 2) };
  expect(appendReview(almostFull, [comment])?.length).toBe(MAX_DRAFT);
  const oversized = { text: `${almostFull.text}x` };
  expect(appendReview(oversized, [comment])).toBeUndefined();
  expect(oversized.text).toBe(`${almostFull.text}x`);
  expect(appendReview({ text: "draft", queueing: { text: "draft" } }, [comment])).toBeUndefined();
});
