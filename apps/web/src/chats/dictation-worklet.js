class DictationProcessor extends AudioWorkletProcessor {
  buffer = new Int16Array(640);
  length = 0;
  stopped = false;
  constructor() {
    super();
    this.port.onmessage = () => {
      this.stopped = true;
      if (this.length) this.emit(this.buffer.slice(0, this.length));
      this.port.postMessage(null);
    };
  }
  emit(samples) {
    this.port.postMessage(samples.buffer, [samples.buffer]);
    this.buffer = new Int16Array(640);
    this.length = 0;
  }
  process(inputs) {
    if (this.stopped) return false;
    for (const sample of inputs[0]?.[0] ?? []) {
      this.buffer[this.length++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.length === 640) this.emit(this.buffer);
    }
    return true;
  }
}
registerProcessor("dictation", DictationProcessor);
