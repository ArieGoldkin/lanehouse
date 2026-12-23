import { expect, spyOn, test } from "bun:test";
import { chatClock } from "../src/agents/claude/port.ts";

test("chatClock uses performance time even when the wall clock jumps", () => {
  const shiftedWallTime = Date.now() + 24 * 60 * 60 * 1000;
  const wallClock = spyOn(Date, "now").mockReturnValue(shiftedWallTime);
  try {
    const before = performance.now();
    const sample = chatClock.monotonicNow();
    const after = performance.now();

    expect(Date.now()).toBe(shiftedWallTime);
    expect(sample).toBeGreaterThanOrEqual(before - 2);
    expect(sample).toBeLessThanOrEqual(after + 2);
  } finally {
    wallClock.mockRestore();
  }
});
