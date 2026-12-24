import { expect, test } from "bun:test";
import { approvalCause } from "../src/chats/approvals.ts";

test("a card that cannot be reviewed says to deny it and use Full access to retry", () => {
  expect(approvalCause("unsupported_input")).toBe("This tool or its input cannot be reviewed here. Deny it, then switch to Full access before retrying the operation.");
  expect(approvalCause("too_large")).toBe("The request is too large to review here. Deny it, then switch to Full access before retrying the operation.");
});
