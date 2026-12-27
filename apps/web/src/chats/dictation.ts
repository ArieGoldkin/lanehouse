import { computed, onScopeDispose, ref } from "vue";
import { DICTATION_SECONDS } from "@lanehouse/contracts";

export type LocalRecognitionOptions = { langs: string[]; processLocally: true };
export type RecognitionResult = { readonly isFinal: boolean; readonly 0?: { readonly transcript: string } };
type Availability = "available" | "unavailable" | "downloadable" | "downloading";
type AutomaticStop = "limit" | "microphone-lost" | "sleep";
type VoiceState = "idle" | "checking" | "pack" | "installing" | "starting" | "listening" | "stopping"
  | "unsupported" | "denied" | "retry" | "lost" | "start-failed" | AutomaticStop;
export type LocalRecognition = {
  lang: string;
  processLocally: boolean;
  continuous: boolean;
  interimResults: boolean;
  onstart?: (() => void) | null;
  onend?: (() => void) | null;
  ontrackend?: (() => void) | null;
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
const recordingStates: readonly VoiceState[] = ["checking", "starting", "listening", "stopping"];

function browserRecognition() {
  const browser = globalThis as typeof globalThis & {
    SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor;
  };
  return [browser.SpeechRecognition, browser.webkitSpeechRecognition].find((source) => typeof source?.available === "function");
}

let owner: symbol | undefined;
export function useDictation(append: ((text: string) => void) | undefined, recognition = browserRecognition, events?: {
  begin?(): void; update?(text: string): void; finish?(keep: boolean): void; native?(): LocalRecognition | undefined;
}) {
  const id = Symbol();
  const status = ref<VoiceState>("idle");
  const preview = ref("");
  const sound = ref(false);
  const elapsed = ref(0);
  const active = computed(() => recordingStates.includes(status.value));
  let operation = 0;
  let current: LocalRecognition | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let limitTimer: ReturnType<typeof setTimeout> | undefined;
  let ending: AutomaticStop | undefined;

  function finish(state: VoiceState, keep = true) {
    ++operation;
    current = undefined;
    clearInterval(interval);
    interval = undefined;
    clearTimeout(stopTimer);
    clearTimeout(limitTimer);
    if (owner === id) owner = undefined;
    if (keep && preview.value.trim()) append?.(preview.value.trim());
    events?.finish?.(keep);
    preview.value = "";
    sound.value = false;
    elapsed.value = 0;
    status.value = state;
    ending = undefined;
  }

  function close(keep = true, state: VoiceState = "idle") {
    const recognizer = current;
    finish(state, keep);
    try { recognizer?.abort(); } catch {}
  }

  function endNormally(reason: AutomaticStop) {
    ending ??= reason;
    void activate();
  }

  async function fallback(recognizer: LocalRecognition, deadline: number) {
    if (performance.now() < deadline && !isStopping()) {
      const browser = recognition();
      if (browser?.available) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const available = await Promise.race([
            browser.available(english),
            new Promise<undefined>(done => { timeout = setTimeout(() => done(undefined), deadline - performance.now()); }),
          ]);
          if (current !== recognizer) return;
          if (available === "available" && !ending && !isStopping() && performance.now() < deadline) {
            current = undefined;
            clearInterval(interval);
            clearTimeout(limitTimer);
            try { recognizer.abort(); start(new browser()); } catch { close(true, "start-failed"); }
            return;
          }
        } catch {} finally { clearTimeout(timeout); }
      }
    }
    if (current === recognizer) close(true, ending ?? "start-failed");
  }

  function isStopping() { return status.value === "stopping"; }

  function start(recognizer: LocalRecognition, native = false) {
    const startedAt = performance.now();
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
      let tick = Date.now();
      status.value = "listening";
      interval = setInterval(() => {
        const now = Date.now();
        if (Math.abs(now - tick) > 10_000) endNormally("sleep");
        tick = now;
        elapsed.value = Math.floor((performance.now() - started) / 1000);
      }, 250);
      limitTimer = setTimeout(() => endNormally("limit"), DICTATION_SECONDS * 1000);
    };
    if (native) recognizer.ontrackend = () => { if (current === recognizer) endNormally("microphone-lost"); };
    recognizer.onsoundstart = () => { if (current === recognizer) sound.value = true; };
    recognizer.onsoundend = () => { if (current === recognizer) sound.value = false; };
    recognizer.onresult = ({ results }) => {
      if (current !== recognizer) return;
      const words = Array.from(results).map((result) => result[0]?.transcript?.trim()).filter(Boolean).join(" ");
      if (words) { preview.value = words; events?.update?.(words); }
    };
    recognizer.onerror = ({ error }) => {
      if (current !== recognizer) return;
      if (ending || error === "local-limit") finish(ending ?? "limit");
      else if (native && error === "local-unavailable") void fallback(recognizer, startedAt + 500);
      else if (error === "local-lost") finish("lost");
      else if (error === "not-allowed") finish("denied");
      else finish("retry");
    };
    recognizer.onend = () => { if (current === recognizer) finish(ending ?? "idle"); };
    recognizer.start();
  }

  async function activate(installPack = false) {
    if (status.value === "checking" || status.value === "installing" || status.value === "stopping") return;
    if (current) {
      const recognizer = current;
      status.value = "stopping";
      stopTimer = setTimeout(() => { if (current === recognizer) close(true, ending ?? "idle"); }, 3_000);
      try { recognizer.stop(); } catch { close(true, ending ?? "idle"); }
      return;
    }
    if (owner && owner !== id) return;
    owner = id;
    const install = installPack && status.value === "pack";
    if (!install) {
      events?.begin?.();
      const local = events?.native?.();
      if (local) {
        try { start(local, true); return; } catch { local.abort(); return finish("start-failed"); }
      }
    }
    const source = recognition();
    if (!source?.available) return finish("unsupported");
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
      if (available === "available") start(new source());
      else if (available === "unavailable" || !source.install) finish("unsupported");
      else finish("pack");
    } catch {
      if (attempt === operation) finish("retry");
    }
  }

  onScopeDispose(close);
  return { active, status, preview, sound, elapsed, activate, close, lost: () => close(true, "lost"), discard: () => close(false) };
}
