import { expect, test } from "bun:test";
import { safeParse } from "valibot";
import { ChatQuestionRequestSchema } from "../../../packages/contracts/src/index.ts";
import { heldQuestions, replyAnswers, REQUEST_BYTES } from "../src/agents/claude/requests.ts";

const id = "3a63b6b7-972f-4651-a454-e007e3bfb1f0";
const fruits = {
  question: "Which fruits do you like?", header: "Fruits", multiSelect: true,
  options: [
    { label: "Apple", description: "Crisp." }, { label: "Banana", description: "Soft." },
    { label: "Cherry (Recommended)", description: "Small.", preview: "cherry" },
  ],
};
const color = {
  question: "Which color?", header: "Color", multiSelect: false,
  options: [{ label: "Red", description: "Warm." }, { label: "Blue", description: "Cool." }],
};
const held = (questions: unknown[]) => heldQuestions({ questions });

test("Claude's questions become server-made IDs with a recommendation mark and the original labels kept", () => {
  const result = held([fruits, color])!;
  expect(result.truncated).toBe(false);
  expect(result.questions).toEqual([
    { id: "q1", text: fruits.question, header: "Fruits", multiSelect: true, allowOther: true, options: [
      { id: "o1", label: "Apple", description: "Crisp." }, { id: "o2", label: "Banana", description: "Soft." },
      { id: "o3", label: "Cherry", description: "Small.", preview: "cherry", recommended: true },
    ] },
    { id: "q2", text: color.question, header: "Color", multiSelect: false, allowOther: true, options: [
      { id: "o1", label: "Red", description: "Warm." }, { id: "o2", label: "Blue", description: "Cool." },
    ] },
  ]);
  const request = { id, revision: 0, turnId: id, state: "pending", askedAt: "2026-12-04T12:00:00.000Z",
    questions: result.questions, truncated: result.truncated };
  expect(safeParse(ChatQuestionRequestSchema, request).success).toBe(true);
});

test("questions that cannot be shown or answered without ambiguity are refused", () => {
  expect(held([])).toBeUndefined();
  expect(held(Array(5).fill(color))).toBeUndefined();
  expect(held([{ ...color, question: "  " }])).toBeUndefined();
  expect(held([{ ...color, options: [] }])).toBeUndefined();
  expect(held([{ ...color, options: Array(5).fill(color.options[0]) }])).toBeUndefined();
  expect(held([color, { ...color, header: "Again" }])).toBeUndefined();
  expect(held([{ ...color, options: [color.options[0], color.options[0]] }])).toBeUndefined();
  expect(heldQuestions({})).toBeUndefined();
  expect(heldQuestions({ questions: "no" })).toBeUndefined();
});

test("long text is cut for display and control characters are removed", () => {
  const long = held([{ ...color, question: `Pick\u0007 ${"x".repeat(2000)}`, header: "H".repeat(100),
    options: [{ label: "L".repeat(300), description: "d".repeat(3000) }, { label: "😀".repeat(150), description: "" }] }])!;
  expect(long.truncated).toBe(true);
  const [question] = long.questions;
  expect(question!.text.length).toBe(1000);
  expect(question!.text.startsWith("Pick x")).toBe(true);
  expect(question!.header!.length).toBe(64);
  expect(question!.options[0]!.label.length).toBe(200);
  expect(question!.options[0]!.description!.length).toBe(1000);
  expect(question!.options[1]!.label).toBe("😀".repeat(100));
  // Replies use IDs, so the full original label still reaches Claude.
  expect(replyAnswers(long, { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] }, false))
    .toMatchObject({ answers: { [`Pick\u0007 ${"x".repeat(2000)}`]: "L".repeat(300) } });
});

test("an emoji straddling the option label cut is omitted whole", () => {
  const prefix = "L".repeat(199);
  const question = held([{ ...color, options: [{ label: prefix + "😀" }, color.options[1]] }])!.questions[0]!;
  expect(question.options[0]!.label).toBe(prefix);
});

test("a request over the byte budget drops previews first, then cuts descriptions", () => {
  const option = (n: number) => ({ label: `Option ${n}`, description: "d".repeat(1000), preview: "p".repeat(8000) });
  const big = (n: number) => ({ question: `Question ${n}?`, header: `H${n}`, multiSelect: false, options: [1, 2, 3, 4].map(option) });
  const result = held([1, 2, 3, 4].map(big))!;
  expect(result.truncated).toBe(true);
  expect(result.questions.flatMap(({ options }) => options).some(({ preview }) => preview)).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(result.questions))).toBeLessThanOrEqual(REQUEST_BYTES);
});

test("a smaller remaining request budget cuts descriptions before refusing an ask", () => {
  const question = { ...color, options: [{ label: "Red", description: "d".repeat(1000), preview: "sample" }] };
  const input = { questions: [question] };
  const result = heldQuestions(input, 512)!;
  expect(result.truncated).toBe(true);
  expect(result.questions[0]!.options[0]).toEqual({ id: "o1", label: "Red", description: "d".repeat(200) });
  expect(heldQuestions(input, 128)).toBeUndefined();
});

test("a reply maps to Claude's answers: labels in option order joined by commas, Other last, skips as no preference", () => {
  const request = held([fruits, color])!;
  expect(replyAnswers(request, { kind: "answers", answers: [
    { questionId: "q1", optionIds: ["o3", "o1"], other: "Mango" }, { questionId: "q2", optionIds: [], other: "Teal" },
  ] }, false)).toEqual({
    answers: { [fruits.question]: "Apple, Cherry (Recommended), Mango", [color.question]: "Teal" },
    items: [
      { header: "Fruits", text: fruits.question, answer: "Apple, Cherry (Recommended), Mango" },
      { header: "Color", text: color.question, answer: "Teal" },
    ],
  });
  expect(replyAnswers(request, { kind: "answers", answers: [
    { questionId: "q2", optionIds: ["o2"] }, { questionId: "q1", optionIds: [], skipped: true },
  ] }, true)).toEqual({
    answers: { [fruits.question]: "[No preference]", [color.question]: "Blue" },
    annotations: { [fruits.question]: { unanswered: "skipped" } },
    items: [
      { header: "Fruits", text: fruits.question, answer: "Skipped" },
      { header: "Color", text: color.question, answer: "Blue" },
    ],
  });
});

test("a reply that does not fit the questions is invalid", () => {
  const request = held([fruits, color])!;
  const both = (q1: object, q2: object = { questionId: "q2", optionIds: ["o1"] }) =>
    replyAnswers(request, { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"], ...q1 }, q2] as never }, true);
  expect(both({})).not.toBe("INVALID_COMMAND");
  expect(replyAnswers(request, { kind: "answers", answers: [{ questionId: "q1", optionIds: ["o1"] }] }, true)).toBe("INVALID_COMMAND");
  expect(both({}, { questionId: "q2", optionIds: ["o1", "o2"] })).toBe("INVALID_COMMAND");
  expect(both({}, { questionId: "q2", optionIds: ["o1"], other: "Also" })).toBe("INVALID_COMMAND");
  expect(both({}, { questionId: "q2", optionIds: [] })).toBe("INVALID_COMMAND");
  expect(both({}, { questionId: "q2", optionIds: ["o9"] })).toBe("INVALID_COMMAND");
  expect(both({}, { questionId: "q1", optionIds: ["o1"] })).toBe("INVALID_COMMAND");
  expect(both({ optionIds: ["o1", "o1"] })).toBe("INVALID_COMMAND");
  expect(both({ skipped: true })).toBe("INVALID_COMMAND");
  expect(both({ optionIds: [], other: "   " })).toBe("INVALID_COMMAND");
  expect(both({ optionIds: ["o1"], other: "   " })).toBe("INVALID_COMMAND");
  expect(both({ optionIds: [], skipped: true }, { questionId: "q2", optionIds: [], skipped: true })).toBe("INVALID_COMMAND");
  expect(replyAnswers(request, { kind: "decline" }, true)).toBe("INVALID_COMMAND");
});
