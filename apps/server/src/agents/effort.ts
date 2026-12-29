import { is } from "valibot";
import {
  LABEL_MAX_LENGTH, LabelSchema, UNAVAILABLE_EFFORT_LIMIT, UNAVAILABLE_EFFORT_OVERFLOW, type ChatModel, type EffortLevel,
} from "../../../../packages/contracts/src/index.ts";

export function reportedEfforts(values: readonly unknown[], selectable: (value: unknown) => value is EffortLevel):
  Pick<ChatModel, "effortLevels" | "unavailableEffortLevels"> {
  const effortLevels: EffortLevel[] = [];
  const unavailableEffortLevels: string[] = [];
  let remaining = LABEL_MAX_LENGTH;
  let overflow = false;
  for (const value of new Set(values)) {
    if (selectable(value)) effortLevels.push(value);
    else if (is(LabelSchema, value)) {
      if (value.length > remaining || unavailableEffortLevels.length === UNAVAILABLE_EFFORT_LIMIT) overflow = true;
      else {
        unavailableEffortLevels.push(value);
        remaining -= value.length;
      }
    }
  }
  // Leave room for the rest of the model catalog in the welcome frame.
  if (overflow) unavailableEffortLevels.splice(UNAVAILABLE_EFFORT_LIMIT - 1, 1, UNAVAILABLE_EFFORT_OVERFLOW);
  return {
    ...(effortLevels.length > 0 && { effortLevels }),
    ...(unavailableEffortLevels.length > 0 && { unavailableEffortLevels }),
  };
}
