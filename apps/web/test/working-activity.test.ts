import { expect, spyOn, test } from "bun:test";
import { effectScope, nextTick, ref } from "vue";
import { useWorkingClock, workingLabel } from "../src/chats/working-activity.ts";

test("working labels share the same timestamp and clamp negative elapsed time", () => {
  const start = Date.parse("2026-12-08T10:00:00.000Z");
  const activity = { agentId: "agent", turnId: "turn", startedAt: new Date(start).toISOString(), tool: "Shell" };
  expect(workingLabel(activity, start - 500, "peek")).toBe("Working for 0s · Shell");
  expect(workingLabel(activity, start + 252_000, "peek")).toBe("Working for 4m 12s · Shell");
  expect(workingLabel(activity, start + 252_000, "row")).toBe("Working 4m · Shell");
  expect(workingLabel({ ...activity, tool: undefined }, start + 252_000, "peek")).toBe("Working for 4m 12s");
  expect(workingLabel(undefined, start + 252_000, "row")).toBe("Working");
});

test("the shared working clock starts once, ignores wall-clock jumps and stops after the last chat", async () => {
  const scope = effectScope();
  const interval = spyOn(globalThis, "setInterval");
  const clear = spyOn(globalThis, "clearInterval");
  const wall = spyOn(Date, "now").mockReturnValue(5_000);
  const monotonic = spyOn(performance, "now").mockReturnValue(100);
  const count = ref(0);
  try {
    const now = scope.run(() => useWorkingClock(() => count.value > 0))!;
    expect(interval).not.toHaveBeenCalled();
    count.value = 1;
    await nextTick();
    expect(now.value).toBe(5_000);
    expect(interval).toHaveBeenCalledTimes(1);
    expect(interval.mock.calls[0]?.[1]).toBe(1_000);
    count.value = 2;
    await nextTick();
    expect(interval).toHaveBeenCalledTimes(1);
    wall.mockReturnValue(60_000);
    monotonic.mockReturnValue(1_100);
    interval.mock.calls[0]![0]();
    expect(now.value).toBe(6_000);
    count.value = 0;
    await nextTick();
    expect(clear).toHaveBeenCalledWith(interval.mock.results[0]?.value);
    wall.mockReturnValue(120_000);
    monotonic.mockReturnValue(2_100);
    count.value = 1;
    await nextTick();
    expect(now.value).toBe(7_000);
    expect(interval).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
    interval.mockRestore();
    clear.mockRestore();
    wall.mockRestore();
    monotonic.mockRestore();
  }
});
