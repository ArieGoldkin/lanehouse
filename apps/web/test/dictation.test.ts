import { expect, test } from "bun:test";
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
