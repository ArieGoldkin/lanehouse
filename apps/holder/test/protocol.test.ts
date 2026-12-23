import { expect, test } from "bun:test";
import {
  MAX_FRAME_BYTES, encodeFrame, FrameReader, decodeBytes, readRequest, selectVersion,
} from "@lanehouse/contracts/holder";
import { Journal } from "../src/journal.ts";

test("decodes split UTF-8 and coalesced frames at the byte boundary", () => {
  const frames: unknown[] = [];
  const reader = new FrameReader((frame) => frames.push(frame));
  const wire = Buffer.concat([encodeFrame({ label: "青" }), encodeFrame({ next: 1 })]);
  for (const byte of wire) reader.push(Uint8Array.of(byte));
  expect(frames).toEqual([{ label: "青" }, { next: 1 }]);
});

test("rejects oversized, invalid UTF-8 and noncanonical base64 frames", () => {
  const reader = new FrameReader(() => {});
  expect(() => reader.push(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow();
  expect(() => new FrameReader(() => {}).push(Uint8Array.of(255, 10))).toThrow();
  expect(() => decodeBytes("Zh==", 1)).toThrow();
  expect(() => decodeBytes("Zg==", 2)).toThrow();
  expect(decodeBytes("Zg==", 1)).toEqual(Uint8Array.of(102));
});

test("negotiates the overlap and validates exact operation fields", () => {
  expect(selectVersion({ major: 1, minMinor: 0, maxMinor: 5 })).toEqual({ major: 1, minor: 1 });
  expect(selectVersion({ major: 1, minMinor: 0, maxMinor: 0 })).toEqual({ major: 1, minor: 0 });
  expect(selectVersion({ major: 2, minMinor: 0, maxMinor: 0 })).toBeNull();
  expect(selectVersion({ major: 1, minMinor: 2, maxMinor: 3 })).toBeNull();
  const ping = { reqId: 1, token: "a".repeat(64), op: "ping" as const };
  expect(readRequest(ping)).toEqual(ping);
  expect(() => readRequest({ ...ping, unwanted: true })).toThrow();
});

test("evicts whole records for both limits and advances the replay grid", () => {
  const initial = { cols: 80, rows: 24 };
  const changed = { cols: 100, rows: 28 };
  const journal = new Journal(initial, { bytes: 4, records: 3 });
  journal.output(Uint8Array.of(1, 2, 3));
  journal.resize(changed);
  journal.output(Uint8Array.of(4, 5, 6));
  expect(journal.cut(1)).toEqual({
    firstAvailableSeq: 2, throughSeq: 3, startSeq: 2, grid: initial, reset: false, truncated: false,
  });
  journal.resize(initial);
  journal.exit({ code: 7, signal: null, at: 1, incomplete: false, cleanupFailed: false });
  expect(journal.cut(0)).toEqual({
    firstAvailableSeq: 3, throughSeq: 5, startSeq: 3, grid: changed, reset: true, truncated: true,
  });
  expect(journal.get(2)).toBeUndefined();
  expect(journal.get(3)).toMatchObject({ kind: "output", seq: 3 });
  expect(journal.cut(4)?.grid).toEqual(initial);
  expect(journal.cut(6)).toBeNull();
});
