// Audio engine: WebRTC-cleaned mic -> high-pass -> (optional synthetic mandi noise) -> 16 kHz worklet,
// and a 24 kHz ring-buffer player with instant flush for barge-in.
export class AudioEngine {
  constructor() {
    this.playCtx = null; this.player = null; this.outAnalyser = null;
    this.micCtx = null; this.capture = null; this.micAnalyser = null; this.stream = null;
    this.noise = null; this.isPlaying = false;
    this.listeners = { playStart: [], playEnd: [], cleared: [] };
  }
  on(evt, fn) { this.listeners[evt].push(fn); }
  #fire(evt, d) { for (const fn of this.listeners[evt]) fn(d); }

  async initPlayback() {
    if (this.playCtx) { if (this.playCtx.state === 'suspended') await this.playCtx.resume().catch(() => {}); return this.playReady; }
    this.playCtx = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
    this.playCtx.resume?.().catch(() => {}); // iOS starts contexts suspended
    this.playReady = this.#setupPlayback();
    return this.playReady;
  }
  async #setupPlayback() {
    await this.playCtx.audioWorklet.addModule('/audio/playback-worklet.js');
    this.player = new AudioWorkletNode(this.playCtx, 'pcm-playback', { outputChannelCount: [1] });
    this.outAnalyser = this.playCtx.createAnalyser();
    this.outAnalyser.fftSize = 1024;
    this.player.connect(this.outAnalyser).connect(this.playCtx.destination);
    this.player.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'started') { this.isPlaying = true; this.#fire('playStart'); }
      if (m.type === 'drained') { this.isPlaying = false; this.#fire('playEnd'); }
      if (m.type === 'cleared') { this.isPlaying = false; this.#fire('cleared', performance.now()); }
    };
  }

  async startMic(onFrame) {
    // Ask for the microphone FIRST, while the user's tap is still "fresh" — browsers (iOS especially) may not
    // show the permission prompt, or may refuse audio, if we await network/audio setup before asking.
    const playback = this.initPlayback(); // creates the AudioContext synchronously inside the tap
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    await playback;
    this.micCtx = new AudioContext({ latencyHint: 'interactive' });
    if (this.micCtx.state === 'suspended') await this.micCtx.resume().catch(() => {});
    await this.micCtx.audioWorklet.addModule('/audio/capture-worklet.js');
    const src = this.micCtx.createMediaStreamSource(this.stream);
    // High-pass at 100 Hz removes truck rumble / generator hum before it reaches the VAD.
    const hp = this.micCtx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 100; hp.Q.value = 0.7;
    this.mix = this.micCtx.createGain();
    this.capture = new AudioWorkletNode(this.micCtx, 'mic-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
    this.micAnalyser = this.micCtx.createAnalyser();
    this.micAnalyser.fftSize = 1024;
    src.connect(hp).connect(this.mix);
    this.mix.connect(this.capture);
    this.mix.connect(this.micAnalyser);
    this.capture.port.onmessage = (e) => onFrame(e.data);
    this.noise = new MandiNoise(this.micCtx, this.mix);
  }

  stopMic() {
    this.noise?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.micCtx?.close();
    this.micCtx = this.capture = this.micAnalyser = this.stream = this.noise = null;
  }

  play(buf) { this.player?.port.postMessage({ type: 'push', pcm: buf }, [buf]); }

  /** RMS (0..1) of what the agent is saying right now — drives the orb while it speaks. */
  outLevel() {
    if (!this.outAnalyser) return 0;
    const d = this.#outBuf ??= new Float32Array(this.outAnalyser.fftSize);
    this.outAnalyser.getFloatTimeDomainData(d);
    let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    return Math.sqrt(s / d.length);
  }
  #outBuf;

  /**
   * Earcons — short audible cues so a merchant with busy hands and eyes knows what happened.
   * Played on the speaker path only (never mixed into the mic uplink).
   */
  async cue(name) {
    if (this.cuesMuted) return;
    await this.initPlayback();
    const ctx = this.playCtx, t = ctx.currentTime;
    const tone = (f, start, dur, type = 'sine', gain = 0.12) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(0, t + start);
      g.gain.linearRampToValueAtTime(gain, t + start + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + start + dur);
      o.connect(g).connect(ctx.destination); o.start(t + start); o.stop(t + start + dur + 0.02);
    };
    switch (name) {
      case 'listen': tone(660, 0, 0.12); tone(990, 0.1, 0.16); break; // rising: "I'm listening"
      case 'heard': tone(1320, 0, 0.05, 'sine', 0.06); break; // soft tick: "got it, thinking"
      case 'commit': tone(1568, 0, 0.09, 'triangle', 0.1); tone(2093, 0.08, 0.22, 'triangle', 0.1); break; // cha-ching
      case 'warn': tone(330, 0, 0.14, 'square', 0.05); tone(262, 0.16, 0.2, 'square', 0.05); break; // low double
      case 'error': tone(180, 0, 0.25, 'sawtooth', 0.05); break;
      case 'stop': tone(520, 0, 0.06, 'sine', 0.07); break; // barge-in acknowledged
      default:
    }
  }
  clear() { this.player?.port.postMessage({ type: 'clear' }); }
  duck(gain) { this.player?.port.postMessage({ type: 'duck', gain }); }
  setGate(enabled, threshold) { this.capture?.port.postMessage({ type: 'gate', gate: { enabled, threshold } }); }
  setNoise(level) { this.noise?.setLevel(level); }
}

// Synthetic mandi / godown ambience injected into the uplink (and quietly into the speakers)
// to demonstrate VAD + transcription robustness: crowd murmur, engine rumble, chatter, truck horns.
class MandiNoise {
  constructor(ctx, uplink) {
    this.ctx = ctx; this.level = 0; this.timers = [];
    this.out = ctx.createGain(); this.out.gain.value = 0;
    this.out.connect(uplink);
    this.monitor = ctx.createGain(); this.monitor.gain.value = 0.35;
    this.out.connect(this.monitor).connect(ctx.destination);
    const len = ctx.sampleRate * 4;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; }
    const brown = ctx.createBufferSource(); brown.buffer = buf; brown.loop = true;
    const white = ctx.createBuffer(1, len, ctx.sampleRate);
    const wd = white.getChannelData(0); for (let i = 0; i < len; i++) wd[i] = Math.random() * 2 - 1;
    const chatter = ctx.createBufferSource(); chatter.buffer = white; chatter.loop = true;
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 900; bp.Q.value = 1.2;
    const chatterGain = ctx.createGain(); chatterGain.gain.value = 0.08;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 3.3;
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.05;
    lfo.connect(lfoGain).connect(chatterGain.gain);
    chatter.connect(bp).connect(chatterGain).connect(this.out);
    const brownGain = ctx.createGain(); brownGain.gain.value = 0.5;
    brown.connect(brownGain).connect(this.out);
    this.nodes = [brown, chatter, lfo];
    this.nodes.forEach((n) => n.start());
    this.#scheduleHorn();
  }
  #scheduleHorn() {
    const t = setTimeout(() => {
      if (this.level > 0) {
        const now = this.ctx.currentTime, g = this.ctx.createGain();
        g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(0.18, now + 0.03);
        g.gain.setValueAtTime(0.18, now + 0.5); g.gain.linearRampToValueAtTime(0, now + 0.6);
        for (const f of [415, 523]) { const o = this.ctx.createOscillator(); o.type = 'square'; o.frequency.value = f; o.connect(g); o.start(now); o.stop(now + 0.62); }
        g.connect(this.out);
      }
      this.#scheduleHorn();
    }, 4000 + Math.random() * 6000);
    this.timers.push(t);
  }
  setLevel(level) { this.level = level; this.out.gain.setTargetAtTime(level * 0.6, this.ctx.currentTime, 0.1); }
  stop() { this.timers.forEach(clearTimeout); this.nodes.forEach((n) => { try { n.stop(); } catch {} }); }
}

export function drawScope(canvas, analysers, colors) {
  const g = canvas.getContext('2d');
  const data = new Uint8Array(1024);
  const frame = () => {
    const w = canvas.width = canvas.clientWidth * devicePixelRatio;
    const h = canvas.height = canvas.clientHeight * devicePixelRatio;
    g.clearRect(0, 0, w, h);
    analysers().forEach((an, idx) => {
      if (!an) return;
      an.getByteTimeDomainData(data);
      g.beginPath(); g.lineWidth = 2 * devicePixelRatio; g.strokeStyle = colors[idx];
      for (let i = 0; i < data.length; i++) {
        const x = (i / (data.length - 1)) * w, y = (data[i] / 255) * h;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      }
      g.stroke();
    });
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
