import { expect, test } from "bun:test";
import { approvalCause } from "../src/chats/approvals.ts";

test("a card that cannot be reviewed gives the reason in one line", () => {
  expect(approvalCause("unsupported_input")).toBe("This tool or its input cannot be reviewed here.");
  expect(approvalCause("too_large")).toBe("The request is too long to review here.");
  expect(approvalCause("unsafe_characters")).toBe("The request contains characters that cannot be shown here.");
});
