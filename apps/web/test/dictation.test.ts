import { expect, spyOn, test } from "bun:test";
import { effectScope } from "vue";
import { useDictation, type LocalRecognitionOptions, type RecognitionResult } from "../src/chats/dictation.ts";

class FakeRecognition {
  static last?: FakeRecognition;
  static availability: "available" | "downloadable" = "available";
  static available = async (_options: LocalRecognitionOptions) => this.availability;
  static install = async (_options: LocalRecognitionOptions) => {
    this.availability = "available";
    return true;
  };
  lang = "";
  processLocally = false;
  continuous = false;
  interimResults = false;
  onstart?: () => void;
  onend?: () => void;
  onresult?: (event: { results: ArrayLike<RecognitionResult> }) => void;
  onerror?: (event: { error: string }) => void;
  onsoundstart?: () => void;
  onsoundend?: () => void;
  aborted = false;
  constructor() { FakeRecognition.last = this; }
  start() { this.onstart?.(); }
  stop() { this.onend?.(); }
  abort() { this.aborted = true; this.onend?.(); }
}

function heard(recognizer: FakeRecognition, transcript: string) {
  recognizer.onresult?.({ results: [{ isFinal: false, 0: { transcript } }] });
}

test("recognition errors and disposal each keep heard words once, followed by no late words", async () => {
  const scope = effectScope();
  const inputs: string[] = [];
  const voice = scope.run(() => useDictation((text) => inputs.push(text), () => FakeRecognition))!;
  try {
    await voice.activate();
    const failed = FakeRecognition.last!;
    heard(failed, "keep after error");
    failed.onerror?.({ error: "no-speech" });
    failed.onend?.();
    expect(voice.status.value).toBe("retry");
    await voice.activate();
    const disposed = FakeRecognition.last!;
    heard(disposed, "keep on disposal");
    scope.stop();
    heard(disposed, "too late");
    disposed.onend?.();
    expect(disposed.aborted).toBe(true);
    expect(inputs).toEqual(["keep after error", "keep on disposal"]);
  } finally {
    scope.stop();
  }
});

test("explicit finish waits three seconds, keeps the latest words and aborts a stuck recognizer", async () => {
  class SlowRecognition extends FakeRecognition {
    override stop() {}
  }
  const timer = spyOn(globalThis, "setTimeout");
  const scope = effectScope();
  const inputs: string[] = [];
  const voice = scope.run(() => useDictation((text) => inputs.push(text), () => SlowRecognition))!;
  try {
    await voice.activate();
    const recognizer = FakeRecognition.last!;
    heard(recognizer, "first words");
    await voice.activate();
    heard(recognizer, "first words and last");
    recognizer.onresult?.({ results: [] });
    expect(inputs).toEqual([]);
    const fallback = timer.mock.calls.find(([, delay]) => delay === 3_000);
    expect(fallback).toBeDefined();
    fallback![0]();
    expect(voice.status.value).toBe("idle");
    expect(recognizer.aborted).toBe(true);
    heard(recognizer, "too late");
    recognizer.onend?.();
    expect(inputs).toEqual(["first words and last"]);
  } finally {
    scope.stop();
    timer.mockRestore();
  }
});

test("a natural end keeps the new session's words even if the previous stop timer fires", async () => {
  class SlowRecognition extends FakeRecognition {
    override stop() {}
  }
  const timer = spyOn(globalThis, "setTimeout");
  const scope = effectScope();
  const inputs: string[] = [];
  const voice = scope.run(() => useDictation((text) => inputs.push(text), () => SlowRecognition))!;
  try {
    await voice.activate();
    const first = FakeRecognition.last!;
    heard(first, "first session");
    await voice.activate();
    const fallback = timer.mock.calls.find(([, delay]) => delay === 3_000);
    expect(fallback).toBeDefined();
    first.onend?.();
    await voice.activate();
    const second = FakeRecognition.last!;
    heard(second, "natural end");
    fallback![0]();
    expect(voice.active.value).toBe(true);
    second.onend?.();
    expect(inputs).toEqual(["first session", "natural end"]);
  } finally {
    scope.stop();
    timer.mockRestore();
  }
});

test("local dictation reports unsupported recognition and microphone denial", async () => {
  const scope = effectScope();
  const unsupported = scope.run(() => useDictation(() => {}, () => undefined))!;
  const inputs: string[] = [];
  const supported = scope.run(() => useDictation((text) => inputs.push(text), () => FakeRecognition))!;
  try {
    await unsupported.activate();
    expect(unsupported.status.value).toBe("unsupported");
    await supported.activate();
    expect(supported.status.value).toBe("listening");
    FakeRecognition.last?.onerror?.({ error: "not-allowed" });
    expect(supported.status.value).toBe("denied");
    expect(inputs).toEqual([]);
  } finally {
    scope.stop();
  }
});

test("downloads the English pack, keeps confirmed words on stop and discards on Escape", async () => {
  const scope = effectScope();
  FakeRecognition.availability = "downloadable";
  const inputs: string[] = [];
  const voice = scope.run(() => useDictation((text) => inputs.push(text), () => FakeRecognition))!;
  try {
    await voice.activate();
    expect(voice.status.value).toBe("pack");
    await voice.activate();
    expect(voice.status.value).toBe("idle");
    await voice.activate();
    const active = FakeRecognition.last!;
    expect(active.processLocally).toBe(true);
    expect(active.lang).toBe("en-US");
    active.onsoundstart?.();
    expect(voice.sound.value).toBe(true);
    const words = { 0: { transcript: "some words" }, isFinal: true };
    active.onresult?.({ results: [words] });
    expect(voice.preview.value).toBe("some words");
    expect(inputs).toEqual([]);
    await voice.activate();
    expect(inputs).toEqual(["some words"]);
    await voice.activate();
    const discard = FakeRecognition.last!;
    discard.onresult?.({ results: [{ 0: { transcript: "discarded" }, isFinal: false }] });
    voice.discard();
    expect(discard.aborted).toBe(true);
    expect(inputs).toEqual(["some words"]);
  } finally {
    scope.stop();
    FakeRecognition.availability = "available";
  }
});

test("does not start a recognizer that ignores the on-device setting", async () => {
  let starts = 0;
  class IgnoringRecognition extends FakeRecognition {
    constructor() {
      super();
      Object.defineProperty(this, "processLocally", { get: () => false, set: () => {} });
    }
    override start() { starts++; }
  }
  const scope = effectScope();
  const voice = scope.run(() => useDictation(() => {}, () => IgnoringRecognition))!;
  try {
    await voice.activate();
    expect(voice.status.value).toBe("unsupported");
    expect(starts).toBe(0);
  } finally {
    scope.stop();
  }
});

test("a failed native start quietly retries with the local browser recognizer", async () => {
  const scope = effectScope();
  const native = new FakeRecognition();
  const voice = scope.run(() => useDictation(() => {}, () => FakeRecognition, { native: () => native }))!;
  try {
    await voice.activate();
    expect(FakeRecognition.last).toBe(native);
    native.onerror?.({ error: "local-unavailable" });
    await Promise.resolve();
    expect(FakeRecognition.last).not.toBe(native);
    expect(voice.status.value).toBe("listening");
  } finally { scope.stop(); }
});

test("native microphone denial does not start a second recognizer", async () => {
  const scope = effectScope();
  const native = new FakeRecognition();
  const voice = scope.run(() => useDictation(() => {}, () => FakeRecognition, { native: () => native }))!;
  try {
    await voice.activate();
    native.onerror?.({ error: "not-allowed" });
    await Promise.resolve();
    expect(FakeRecognition.last).toBe(native);
    expect(voice.status.value).toBe("denied");
  } finally { scope.stop(); }
});
