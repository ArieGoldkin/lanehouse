import { LEAD_ANSWER, type ChatEntryQuestion, type ChatQuestion, type ChatQuestionReply } from "../../../../../packages/contracts/src/index.ts";
import { limit, record } from "./timeline.ts";
export { DECLINED } from "./timeline.ts";

// A question request in a view stays well under the control frame next to the entries.
export const REQUEST_BYTES = 24 * 1024;
const NO_PREFERENCE = "[No preference]";
const RECOMMENDED = /\s*\(recommended\)\s*$/iu;
const LIMITS = { text: 1000, header: 64, label: 200, description: 1000, preview: 8000, item: 300, answer: 600 };
const SHORT_DESCRIPTION = 200;

// The questions as shown, plus what Claude needs back: the exact question text and option labels.
export type HeldQuestions = {
  questions: ChatQuestion[];
  truncated: boolean;
  originals: { text: string; header?: string; labels: string[] }[];
};
export type ReplyAnswers = {
  answers: Record<string, string>;
  annotations?: Record<string, { unanswered: "skipped" }>;
  items: ChatEntryQuestion["items"];
};

// Normalizes an AskUserQuestion input, or returns undefined when it cannot be shown and answered
// without ambiguity: answers are keyed by question text and carry option labels.
export function heldQuestions(input: Record<string, unknown>, remainingBytes = REQUEST_BYTES): HeldQuestions | undefined {
  const list = input.questions;
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) return;
  const budget = Math.min(remainingBytes, REQUEST_BYTES);
  const cut = { value: false };
  const questions: ChatQuestion[] = [];
  const originals: HeldQuestions["originals"] = [];
  for (const [index, value] of list.entries()) {
    const item = record(value);
    const text = typeof item.question === "string" ? item.question : "";
    const options = Array.isArray(item.options) ? item.options.map(record) : [];
    const labels = options.map(({ label }) => typeof label === "string" ? label : "");
    const shownText = fit(text, LIMITS.text, cut);
    if (!text.trim() || options.length < 1 || options.length > 4 || labels.some((label) => !label.trim()) ||
        new Set(labels).size !== labels.length || originals.some((prior) => prior.text === text)) return;
    const header = typeof item.header === "string" ? oneLine(item.header, LIMITS.header, cut) : undefined;
    const question: ChatQuestion = {
      id: `q${index + 1}`,
      text: shownText,
      ...(header && { header }),
      multiSelect: item.multiSelect === true,
      allowOther: true,
      options: options.map((option, at) => {
        const label = labels[at]!;
        const shown = oneLine(label.replace(RECOMMENDED, ""), LIMITS.label, cut) || oneLine(label, LIMITS.label, cut);
        const description = typeof option.description === "string" ? fit(option.description, LIMITS.description, cut) : "";
        const preview = typeof option.preview === "string" ? fit(option.preview, LIMITS.preview, cut) : "";
        return {
          id: `o${at + 1}`, label: shown,
          ...(description && { description }),
          ...(preview && { preview }),
          ...(RECOMMENDED.test(label) && label.replace(RECOMMENDED, "").trim() && { recommended: true as const }),
        };
      }),
    };
    if (!question.text.trim() || question.options.some(({ label }) => !label)) return;
    originals.push({ text, header: header || undefined, labels });
    questions.push(question);
  }
  if (size(questions) > budget) {
    cut.value = true;
    for (const option of questions.flatMap(({ options }) => options)) delete option.preview;
  }
  if (size(questions) > budget) {
    for (const option of questions.flatMap(({ options }) => options)) {
      if (option.description) option.description = fit(option.description, SHORT_DESCRIPTION, cut);
    }
  }
  if (size(questions) > budget) return;
  return { questions, truncated: cut.value, originals };
}

// The SDK answer for a reply, or INVALID_COMMAND when the reply does not fit the questions.
export function replyAnswers(held: HeldQuestions, reply: ChatQuestionReply, unanswered: boolean, lead = false): ReplyAnswers | "INVALID_COMMAND" {
  if (reply.kind !== "answers" || reply.answers.length !== held.questions.length) return "INVALID_COMMAND";
  const result: ReplyAnswers = { answers: Object.create(null), items: [] };
  let skipped = 0;
  for (const [index, question] of held.questions.entries()) {
    const answers = reply.answers.filter(({ questionId }) => questionId === question.id);
    const answer = answers[0];
    if (answers.length !== 1 || !answer) return "INVALID_COMMAND";
    const original = held.originals[index]!;
    const other = answer.other?.trim();
    if (answer.other !== undefined && !other) return "INVALID_COMMAND";
    const chosen = new Set(answer.optionIds);
    if (chosen.size !== answer.optionIds.length) return "INVALID_COMMAND";
    const positions = question.options.flatMap(({ id }, at) => chosen.has(id) ? [at] : []);
    if (positions.length !== chosen.size) return "INVALID_COMMAND";
    const picks = positions.length + (other ? 1 : 0);
    let text: string;
    if (answer.skipped) {
      if (picks) return "INVALID_COMMAND";
      skipped++;
      text = NO_PREFERENCE;
      if (unanswered) (result.annotations ??= Object.create(null))[original.text] = { unanswered: "skipped" };
    } else {
      if (question.multiSelect ? picks < 1 : picks !== 1) return "INVALID_COMMAND";
      text = [...positions.map((at) => original.labels[at]!), ...(other ? [other] : [])].join(", ");
    }
    if (lead) text = LEAD_ANSWER + text;
    result.answers[original.text] = text;
    result.items.push({
      ...(original.header && { header: original.header }),
      text: fit(original.text, LIMITS.item),
      answer: answer.skipped ? "Skipped" : fit(text, LIMITS.answer),
    });
  }
  return skipped === held.questions.length ? "INVALID_COMMAND" : result;
}

function size(value: unknown) { return Buffer.byteLength(JSON.stringify(value)); }

// Keeps newlines and tabs, drops other control characters, and cuts without splitting a surrogate pair.
function fit(text: string, max: number, cut?: { value: boolean }) {
  return limit(text.replace(/[^\P{Cc}\n\t]/gu, ""), max, cut);
}

function oneLine(text: string, max: number, cut?: { value: boolean }) {
  return limit(text.replace(/\p{Cc}+/gu, "").trim(), max, cut);
}
