import { IdSchema } from "@lanehouse/contracts";
import { is } from "valibot";
import { readPreference } from "./preferences.ts";

export type RoomSlot = 0 | 1;
export const firstChatMinimum = 420;
export const secondChatMinimum = 380;
export const splitDividerWidth = 8;
export const splitMinimum = firstChatMinimum + splitDividerWidth + secondChatMinimum;
export const defaultSplitRatio = 0.55;

export type SavedSplit = {
  primary: string;
  beside: string;
  primarySlot: RoomSlot;
  focusedSlot: RoomSlot;
  ratio: number;
};

export function readSplit(): SavedSplit | undefined {
  try {
    const value = JSON.parse(readPreference("split") ?? "null") as Partial<SavedSplit> | null;
    if (!value || !is(IdSchema, value.primary) || !is(IdSchema, value.beside) || value.primary === value.beside ||
        (value.primarySlot !== 0 && value.primarySlot !== 1) || (value.focusedSlot !== 0 && value.focusedSlot !== 1) ||
        typeof value.ratio !== "number" || value.ratio <= 0 || value.ratio >= 1) return;
    return { primary: value.primary, beside: value.beside, primarySlot: value.primarySlot, focusedSlot: value.focusedSlot, ratio: value.ratio };
  } catch { /* Ignore malformed or inaccessible preferences. */ }
}
