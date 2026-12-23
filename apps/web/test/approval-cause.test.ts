import { expect, test } from "bun:test";
import { approvalCause } from "../src/chats/approvals.ts";

// A card that cannot be allowed here says where the request can be answered.
test("a card that cannot be reviewed here says to deny it or retry the operation in the terminal, since a handoff cancels it", () => {
  expect(approvalCause("unsupported_input")).toBe("This tool or its input cannot be reviewed here. Deny it, or retry the operation in the chat's terminal.");
  expect(approvalCause("too_large")).toBe("The request is too large to review here. Deny it, or retry the operation in the chat's terminal.");
});
