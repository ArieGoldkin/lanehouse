import { BROWSER_APP_PATH, DICTATION_CHUNK_BYTES, DictationFrameSchema, PROTOCOL_VERSION, SUBPROTOCOL } from "@lanehouse/contracts";
import { parse } from "valibot";
import type { ClientRuntime } from "../runtime.ts";
import type { LocalRecognition } from "./dictation.ts";

const asset = new URL("./dictation-worklet.js?no-inline", import.meta.url);
const worklet = BROWSER_APP_PATH + "assets/" + asset.pathname.split("/").at(-1);
let warm: ReturnType<typeof prepareAudio> | undefined;
function prepareAudio() {
  const engine = new AudioContext({ sampleRate: 16000 });
  const module = engine.audioWorklet.addModule(worklet).then(() => true, () => false);
  return { engine, module };
}
export function prepareDictation(runtime: ClientRuntime) {
  if (!globalThis.AudioWorkletNode) return;
  runtime.prepareDictation();
  if (!runtime.dictationAvailable || warm) return;
  try { warm = prepareAudio(); } catch {}
}
export function captureDictation(runtime: ClientRuntime): LocalRecognition | undefined {
  if (!runtime.dictationAvailable || !navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) return;
  let context: AudioContext | undefined, stream: MediaStream | undefined, node: AudioWorkletNode | undefined;
  let socket: WebSocket | undefined, closed = false, stopping = false, finishedAudio = false, limited = false, ready = false, heard = false;
  const pending: ArrayBuffer[] = [];
  const stopTracks = () => stream?.getTracks().forEach(track => track.stop());
  const fail = (error = heard ? "local-lost" : "local-unavailable") => {
    if (closed) return;
    voice.abort();
    voice.onerror?.({ error: limited ? "local-limit" : error });
  };
  function flush() {
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 96_000) return fail();
    for (const chunk of pending.splice(0)) socket.send(chunk);
    if (finishedAudio) socket.send("stop");
  }
  const voice: LocalRecognition = {
    processLocally: true, continuous: true, interimResults: true, lang: "en-US",
    start() {
      const prepared = warm ?? prepareAudio();
      warm = undefined;
      context = prepared.engine;
      const audio = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      void open(audio, prepared);
      void connect(audio).catch(() => audio.then(() => fail(), () => {}));
    },
    stop() {
      stopping = true;
      stopTracks();
      if (node) node.port.postMessage("flush");
      else { finishedAudio = true; flush(); }
    },
    abort() {
      closed = true;
      stopTracks();
      void context?.close().catch(() => {});
      socket?.close();
      pending.length = 0;
    },
  };
  async function open(audio: Promise<MediaStream>, { engine, module }: ReturnType<typeof prepareAudio>) {
    try {
      const prepared = Promise.all([module, engine.resume()]).then(([loaded]) => loaded, () => false);
      stream = await audio;
      if (closed || stopping) return stopTracks();
      for (const track of stream.getTracks()) track.addEventListener("ended", () => voice.ontrackend?.(), { once: true });
      if (!stream.getAudioTracks().some(track => track.readyState === "live")) return voice.ontrackend?.();
      if (!await prepared) return fail();
      if (closed || stopping) return;
      node = new AudioWorkletNode(engine, "dictation");
      node.port.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => {
        if (closed || limited) return;
        if (data === null) finishedAudio = true;
        else if (pending.length * DICTATION_CHUNK_BYTES >= 64_000) return fail();
        else {
          const sound = new Int16Array(data).some(sample => Math.abs(sample) > 500);
          if (sound) voice.onsoundstart?.();
          else voice.onsoundend?.();
          pending.push(data);
        }
        flush();
      };
      engine.createMediaStreamSource(stream!).connect(node).connect(engine.destination);
      voice.onstart?.();
    } catch (error) { fail((error as Error).name === "NotAllowedError" ? "not-allowed" : undefined); }
  }
  async function connect(audio: Promise<MediaStream>) {
    const address = await runtime.dictationAddress();
    if (closed) return;
    if (!address) { await audio; return fail(); }
    socket = new WebSocket(address, SUBPROTOCOL);
    socket.onopen = () => { socket!.send(String(PROTOCOL_VERSION)); flush(); };
    socket.onclose = () => { void audio.then(() => fail(), () => {}); };
    socket.onmessage = ({ data }) => {
      try {
        const frame = parse(DictationFrameSchema, JSON.parse(data));
        if ("ready" in frame) ready = true;
        if ("limit" in frame) { limited = true; stopTracks(); }
        if ("text" in frame) {
          heard ||= !!frame.text.trim();
          voice.onresult?.({ results: [{ isFinal: false, 0: { transcript: frame.text } }] });
        }
        if ("failed" in frame) {
          if (!ready) runtime.dictationAvailable = false;
          void audio.then(() => fail(), () => {});
        }
        if ("done" in frame) { voice.abort(); if (limited) voice.onerror?.({ error: "local-limit" }); else voice.onend?.(); }
      } catch { fail(); }
    };
  }
  return voice;
}
