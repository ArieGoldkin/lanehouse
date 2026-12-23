import { expect, test } from "bun:test";
import type { Lane } from "@lanehouse/contracts";
import { codexAsks, laneKind } from "../src/chats/model.ts";

const lane = (provider: Lane["provider"], state: Lane["state"] = "working") => ({
  id: crypto.randomUUID(), sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), worktreeId: crypto.randomUUID(),
  title: "Lane", role: "build", provider, state,
}) as Lane;

test("a lane on a Codex chat shows as Codex; a chat lane on Claude as Claude; a terminal lane as Codex", () => {
  expect(laneKind({ ...lane("claude"), codexChat: true })).toBe("Codex");
  expect(laneKind(lane("claude"))).toBe("Claude");
  expect(laneKind(lane("terminal"))).toBe("Codex");
});

test("Codex asks (answer in its terminal) is only for a terminal lane: a Codex chat lane shows cards", () => {
  expect(codexAsks(lane("terminal", "waiting_on_you"))).toBe(true);
  expect(codexAsks({ ...lane("claude", "waiting_on_you"), codexChat: true })).toBe(false);
});
