import { DICTATION_CHUNK_BYTES, DictationFrameSchema, PROTOCOL_VERSION, SUBPROTOCOL } from "@lanehouse/contracts";
import { parse } from "valibot";
import type { ClientRuntime } from "../runtime.ts";
import type { LocalRecognition } from "./dictation.ts";

const worklet = new URL("./dictation-worklet.js?no-inline", import.meta.url);
export function prepareDictation(runtime: ClientRuntime) {
  if (runtime.dictationAvailable) void fetch(worklet, { mode: "same-origin" }).catch(() => {});
}
export function captureDictation(runtime: ClientRuntime): LocalRecognition | undefined {
  if (!runtime.dictationAvailable || !navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) return;
  let context: AudioContext | undefined, stream: MediaStream | undefined, node: AudioWorkletNode | undefined;
  let socket: WebSocket | undefined, closed = false, stopping = false, finishedAudio = false, limited = false, heard = false;
  const pending: ArrayBuffer[] = [];
  const stopTracks = () => stream?.getTracks().forEach(track => track.stop());
  const fail = (error = heard ? "local-lost" : "local-unavailable") => {
    if (closed) return;
    voice.abort();
    voice.onerror?.({ error });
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
      context = new AudioContext({ sampleRate: 16000 });
      const audio = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      void open(audio);
      void connect(audio).catch(() => fail());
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
  async function open(audio: Promise<MediaStream>) {
    try {
      stream = await audio;
      if (closed || stopping) return stopTracks();
      const engine = context!;
      await engine.audioWorklet.addModule(worklet.href);
      if (closed || stopping) return;
      node = new AudioWorkletNode(engine, "dictation");
      node.port.onmessage = ({ data }: MessageEvent<ArrayBuffer | null>) => {
        if (closed || limited) return;
        if (data === null) finishedAudio = true;
        else if (pending.length * DICTATION_CHUNK_BYTES >= 64_000) return fail();
        else pending.push(data);
        flush();
      };
      engine.createMediaStreamSource(stream).connect(node).connect(engine.destination);
      await engine.resume();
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
        if ("limit" in frame) { limited = true; stopTracks(); }
        if ("text" in frame) {
          heard ||= !!frame.text.trim();
          voice.onresult?.({ results: [{ isFinal: false, 0: { transcript: frame.text } }] });
        }
        if ("failed" in frame) void audio.then(() => fail(), () => {});
        if ("done" in frame) { voice.abort(); if (limited) voice.onerror?.({ error: "local-limit" }); else voice.onend?.(); }
      } catch { fail(); }
    };
  }
  return voice;
}
