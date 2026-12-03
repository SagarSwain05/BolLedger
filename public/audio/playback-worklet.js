// 24 kHz PCM16 playback via a ring buffer. 'clear' flushes instantly for barge-in.
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = sampleRate * 120; // 2 minutes of audio
    this.buf = new Float32Array(this.size);
    this.r = 0; this.w = 0; this.count = 0;
    this.playing = false;
    this.gain = 1; this.targetGain = 1;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'push') this.#push(new Int16Array(m.pcm));
      else if (m.type === 'clear') {
        this.r = this.w = this.count = 0;
        if (this.playing) { this.playing = false; this.port.postMessage({ type: 'cleared', t: currentTime }); }
        else this.port.postMessage({ type: 'cleared', t: currentTime });
      } else if (m.type === 'duck') this.targetGain = m.gain;
    };
  }
  #push(pcm) {
    for (let i = 0; i < pcm.length; i++) {
      if (this.count === this.size) { this.r = (this.r + 1) % this.size; this.count--; }
      this.buf[this.w] = pcm[i] / 32768;
      this.w = (this.w + 1) % this.size; this.count++;
    }
  }
  process(_, outputs) {
    const out = outputs[0][0];
    let wrote = 0;
    for (let i = 0; i < out.length; i++) {
      this.gain += (this.targetGain - this.gain) * 0.02;
      if (this.count > 0) {
        out[i] = this.buf[this.r] * this.gain;
        this.r = (this.r + 1) % this.size; this.count--; wrote++;
      } else out[i] = 0;
    }
    if (wrote && !this.playing) { this.playing = true; this.port.postMessage({ type: 'started' }); }
    if (!this.count && this.playing) { this.playing = false; this.port.postMessage({ type: 'drained' }); }
    return true;
  }
}
registerProcessor('pcm-playback', PlaybackProcessor);
