import { computed, onScopeDispose, ref } from "vue";

export type LocalRecognitionOptions = { langs: string[]; processLocally: true };
export type RecognitionResult = { readonly isFinal: boolean; readonly 0?: { readonly transcript: string } };
type Availability = "available" | "unavailable" | "downloadable" | "downloading";
type VoiceState = "idle" | "checking" | "pack" | "installing" | "starting" | "listening" | "stopping"
  | "unsupported" | "denied" | "retry";
type LocalRecognition = {
  lang: string;
  processLocally: boolean;
  continuous: boolean;
  interimResults: boolean;
  onstart?: (() => void) | null;
  onend?: (() => void) | null;
  onsoundstart?: (() => void) | null;
  onsoundend?: (() => void) | null;
  onresult?: ((event: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror?: ((event: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};
type RecognitionConstructor = {
  new(): LocalRecognition;
  available?(options: LocalRecognitionOptions): Promise<Availability>;
  install?(options: LocalRecognitionOptions): Promise<boolean>;
};
const english: LocalRecognitionOptions = { langs: ["en-US"], processLocally: true };
const recordingStates: readonly VoiceState[] = ["starting", "listening", "stopping"];

function browserRecognition() {
  const browser = globalThis as typeof globalThis & {
    SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor;
  };
  return [browser.SpeechRecognition, browser.webkitSpeechRecognition].find((source) => typeof source?.available === "function");
}

export function useDictation(append: (text: string) => void, recognition = browserRecognition) {
  const status = ref<VoiceState>("idle");
  const preview = ref("");
  const sound = ref(false);
  const elapsed = ref(0);
  const active = computed(() => recordingStates.includes(status.value));
  let operation = 0;
  let current: LocalRecognition | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;

  function finish(state: VoiceState, keep = false) {
    ++operation;
    current = undefined;
    clearInterval(interval);
    interval = undefined;
    if (keep && preview.value.trim()) append(preview.value.trim());
    preview.value = "";
    sound.value = false;
    elapsed.value = 0;
    status.value = state;
  }

  function discard() {
    const recognizer = current;
    finish("idle");
    try { recognizer?.abort(); } catch {}
  }

  function start(source: RecognitionConstructor) {
    const recognizer = new source();
    if (!("processLocally" in recognizer)) return finish("unsupported");
    try {
      recognizer.processLocally = true;
      if (recognizer.processLocally !== true) return finish("unsupported");
    } catch {
      return finish("unsupported");
    }
    current = recognizer;
    status.value = "starting";
    recognizer.lang = english.langs[0]!;
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.onstart = () => {
      if (current !== recognizer || status.value === "stopping") return;
      const started = performance.now();
      status.value = "listening";
      interval = setInterval(() => { elapsed.value = Math.floor((performance.now() - started) / 1000); }, 250);
    };
    recognizer.onsoundstart = () => { if (current === recognizer) sound.value = true; };
    recognizer.onsoundend = () => { if (current === recognizer) sound.value = false; };
    recognizer.onresult = ({ results }) => {
      if (current !== recognizer) return;
      preview.value = Array.from(results).map((result) => result[0]?.transcript?.trim()).filter(Boolean).join(" ");
    };
    recognizer.onerror = ({ error }) => {
      if (current !== recognizer) return;
      if (error === "not-allowed") finish("denied");
      else if (error === "language-not-supported" || error === "service-not-allowed") finish("pack");
      else finish("retry");
    };
    recognizer.onend = () => { if (current === recognizer) finish("idle", true); };
    recognizer.start();
  }

  async function activate() {
    if (status.value === "checking" || status.value === "installing" || status.value === "stopping") return;
    if (current) {
      status.value = "stopping";
      try { current.stop(); } catch { discard(); }
      return;
    }
    const source = recognition();
    if (!source?.available) return finish("unsupported");
    const install = status.value === "pack";
    const attempt = ++operation;
    status.value = install ? "installing" : "checking";
    try {
      if (install) {
        const installed = await source.install?.(english);
        if (attempt === operation) finish(installed ? "idle" : "retry");
        return;
      }
      const available = await source.available(english);
      if (attempt !== operation) return;
      if (available === "available") start(source);
      else if (available === "unavailable" || !source.install) finish("unsupported");
      else finish("pack");
    } catch {
      if (attempt === operation) finish("retry");
    }
  }

  onScopeDispose(discard);
  return { active, status, preview, sound, elapsed, activate, discard };
}
