// Mic capture: native rate (44.1/48 kHz) Float32 -> 16 kHz mono PCM16, 320-sample (20 ms) frames.
// Also reports per-frame RMS for the local VAD / level meter. Optional noise gate.
class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.acc = 0; this.accN = 0; this.pos = 0;
    this.frame = new Int16Array(320);
    this.fi = 0; this.sumSq = 0;
    this.gate = { enabled: false, threshold: 0.012, holdFrames: 15, open: 0 };
    this.port.onmessage = (e) => { if (e.data?.type === 'gate') Object.assign(this.gate, e.data.gate); };
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      // Box-filter decimation (cheap anti-aliasing) to 16 kHz.
      this.acc += ch[i]; this.accN++; this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const s = this.acc / this.accN; this.acc = 0; this.accN = 0;
        this.sumSq += s * s;
        this.frame[this.fi++] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
        if (this.fi === 320) this.#flush();
      }
    }
    return true;
  }
  #flush() {
    const rms = Math.sqrt(this.sumSq / 320);
    this.sumSq = 0; this.fi = 0;
    let gated = false;
    if (this.gate.enabled) {
      if (rms >= this.gate.threshold) this.gate.open = this.gate.holdFrames;
      else if (this.gate.open > 0) this.gate.open--;
      gated = this.gate.open === 0;
    }
    const out = gated ? new Int16Array(320) : this.frame.slice();
    this.port.postMessage({ pcm: out.buffer, rms, gated }, [out.buffer]);
  }
}
registerProcessor('mic-capture', MicCaptureProcessor);
