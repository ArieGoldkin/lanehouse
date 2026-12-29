import { is } from "valibot";
import { LabelSchema, UNAVAILABLE_EFFORT_LIMIT, type ChatModel, type EffortLevel } from "../../../../packages/contracts/src/index.ts";

export function reportedEfforts(values: readonly unknown[], selectable: (value: unknown) => value is EffortLevel):
  Pick<ChatModel, "effortLevels" | "unavailableEffortLevels"> {
  const effortLevels: EffortLevel[] = [];
  const unavailableEffortLevels: string[] = [];
  for (const value of new Set(values)) {
    if (selectable(value)) effortLevels.push(value);
    else if (unavailableEffortLevels.length < UNAVAILABLE_EFFORT_LIMIT && is(LabelSchema, value)) unavailableEffortLevels.push(value);
  }
  return {
    ...(effortLevels.length > 0 && { effortLevels }),
    ...(unavailableEffortLevels.length > 0 && { unavailableEffortLevels }),
  };
}
