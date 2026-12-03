// Browser <-> Gemini Live relay. Keeps API keys server-side and executes tool calls in-process
// (no extra network hop), so tool latency is single-digit milliseconds.
//
// Browser -> server:  binary = PCM16 mono 16 kHz audio frames
//                     text   = JSON control {type:'start', apiKey?}|{type:'text'}|{type:'audio_end'}|{type:'latency'}|{type:'stop'}
// Server -> browser:  binary = PCM16 mono 24 kHz model audio
//                     text   = JSON events (transcripts, tool trace, interrupted, turn_complete, ...)
//
// Keys: a visitor may bring their own Gemini key (used for that session only, never stored or logged).
// Otherwise the predefined keys are used (if ALLOW_SHARED_KEY), round-robin with failover, under session caps.
import { randomUUID } from 'node:crypto';
import { config } from '../lib/env.js';
import { getStore } from '../erp/store.js';
import { executeTool, rollbackToolCall, discardDrafts, noteUserInput, noteModelOutput, forgetSession } from '../erp/rulesEngine.js';
import { toolDeclarations } from './toolDeclarations.js';
import { systemPrompt } from './systemPrompt.js';

let keyCursor = 0; // round-robin across predefined keys
export const liveSessions = new Set();
export const KEY_PATTERN = /^[A-Za-z0-9._-]{20,200}$/;

// The model sometimes *says* that it is ignoring off-target speech ("No response needed", "To be ignored as instructed").
// Such turns are dropped before any audio reaches the speaker.
const META_REPLY = /(no response|not (meant|directed|addressed) (for|to) me|to be ignored|as instructed|ignor(e|ing) (this|that|it)|no action (needed|required)|koi (jawab|response) nahi|मेरे लिए नहीं)/i;
const HOLD_MS = 300;

const NB_TOOLS = new Set(['evaluate_credit_and_stock', 'get_daily_executive_brief', 'get_buyer_khata', 'get_stock']);

export const REPLY_LANGS = {
  auto: 'Mirror the merchant\'s language mix.',
  hinglish: 'Reply in Hinglish (Hindi + English, Latin script in transcripts).',
  'odia-en': 'Reply in Odia mixed with English trade terms.',
  hindi: 'Reply in Hindi.',
  english: 'Reply in simple Indian English.',
};

/**
 * @param {string|null} resumeHandle
 * @param {{ptt?:boolean, lang?:string}} [opts] ptt = push-to-talk: server VAD off, client sends activityStart/End.
 */
export function buildSetup(resumeHandle, { ptt = false, lang = 'auto' } = {}) {
  const store = getStore();
  const langRule = REPLY_LANGS[lang] || REPLY_LANGS.auto;
  return {
    setup: {
      model: `models/${config.liveModel}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.voice } } },
        ...(config.affectiveDialog ? { enableAffectiveDialog: true } : {}),
      },
      ...(config.proactiveAudio ? { proactivity: { proactiveAudio: true } } : {}),
      systemInstruction: { parts: [{ text: `${systemPrompt({ buyers: store.buyers(), inventory: store.inventory() })}\n\nREPLY LANGUAGE PREFERENCE: ${langRule}` }] },
      tools: toolDeclarations(),
      realtimeInputConfig: {
        automaticActivityDetection: ptt ? { disabled: true } : {
          disabled: false,
          startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH', // catch fast barge-ins
          endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', // don't cut off a merchant who pauses mid-thought
          prefixPaddingMs: 150,
          silenceDurationMs: config.vadSilenceMs,
        },
        activityHandling: 'START_OF_ACTIVITY_INTERRUPTS', // true barge-in
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} }, // run a whole 10-hour shift
      sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
    },
  };
}

const countSessions = (pred) => [...liveSessions].filter(pred).length;

export class LiveSession {
  constructor(client, { ip = 'unknown' } = {}) {
    this.client = client;
    this.ip = ip;
    this.id = `SES-${randomUUID().slice(0, 8)}`;
    this.upstream = null;
    this.ready = false;
    this.closing = false;
    this.resumeHandle = null;
    this.reconnects = 0;
    this.pendingCalls = new Map(); // callId -> {cancelled}
    this.userKey = null; // visitor's own key, memory only
    this.keyIndex = 0;
    this.keyFailovers = 0;
    this.startedAt = Date.now();
    this.active = false; // counts against limits once started
    liveSessions.add(this);

    client.on('message', (data, isBinary) => (isBinary ? this.#onAudio(data) : this.#onControl(data)));
    client.on('close', () => this.stop());
    this.#emit({
      type: 'hello', sessionId: this.id, model: config.liveModel, voice: config.voice,
      sharedKeyAvailable: config.allowSharedKey && config.geminiApiKeys.length > 0,
    });
  }

  get keyMode() { return this.userKey ? 'own' : 'shared'; }
  #emit(obj) { this.client.sendJson(obj); }

  #onControl(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.type) {
      case 'start': return this.start(msg);
      case 'stop': return this.stop();
      case 'text':
        if (!this.ready) return this.#emit({ type: 'error', message: 'Live session not connected.' });
        noteUserInput(this.id);
        return this.#up({ clientContent: { turns: [{ role: 'user', parts: [{ text: String(msg.text).slice(0, 2000) }] }], turnComplete: true } });
      // Camera frame (~1 fps) or a photographed kaccha slip. JPEG, base64.
      case 'image': {
        if (!this.ready) return;
        const data = String(msg.data || '');
        if (!/^[A-Za-z0-9+/=]+$/.test(data) || data.length > 360_000) return this.#emit({ type: 'error', code: 'BAD_IMAGE', message: 'Image too large or invalid (max ~250 KB JPEG).' });
        const now = Date.now();
        if (msg.mode === 'frame') {
          if (now - (this.lastFrameAt || 0) < 900) return; // ~1 fps is what the Live API expects
          this.lastFrameAt = now;
          return this.#up({ realtimeInput: { video: { data, mimeType: 'image/jpeg' } } });
        }
        if (now - (this.lastPhotoAt || 0) < 3000) return this.#emit({ type: 'error', code: 'SLOW_DOWN', message: 'One photo every few seconds, please.' });
        this.lastPhotoAt = now;
        noteUserInput(this.id);
        const parts = [{ inlineData: { mimeType: 'image/jpeg', data } }, { text: String(msg.text || 'Is parchi (kaccha slip) ko padho aur iska hisaab batao.').slice(0, 500) }];
        return this.#up({ clientContent: { turns: [{ role: 'user', parts }], turnComplete: true } });
      }
      case 'audio_end':
        return this.ready && !this.ptt && this.#up({ realtimeInput: { audioStreamEnd: true } });
      // Push-to-talk: the merchant's hold/release marks the turn (works in 80 dB noise where VAD can't).
      case 'activity_start':
        if (this.ready && this.ptt) { noteUserInput(this.id); this.#up({ realtimeInput: { activityStart: {} } }); }
        return;
      case 'activity_end':
        if (this.ready && this.ptt) this.#up({ realtimeInput: { activityEnd: {} } });
        return;
      case 'latency':
        if (Number.isFinite(msg.ms) && msg.ms > 0 && msg.ms < 30000) {
          getStore().logLatency(this.id, msg.ms, msg.kind || 'turn');
          getStore().changed('latency', { ms: msg.ms });
        }
        return;
      default:
    }
  }

  start({ apiKey, mode, lang } = {}) {
    if (this.active) return this.connect();
    this.userKey = null;
    this.ptt = mode === 'ptt';
    this.lang = Object.hasOwn(REPLY_LANGS, lang) ? lang : 'auto';
    if (apiKey != null && apiKey !== '') {
      if (!KEY_PATTERN.test(String(apiKey))) return this.#fail('BAD_KEY', 'That does not look like a Gemini API key.');
      this.userKey = String(apiKey);
    } else if (!config.allowSharedKey || !config.geminiApiKeys.length) {
      return this.#fail('NEED_API_KEY', 'Add your own Gemini API key (🔑 in the header) to start a live session.');
    }
    const { sharedSessions, sessionsPerIp, sharedSessionMinutes } = config.limits;
    if (countSessions((s) => s.active && s.ip === this.ip) >= sessionsPerIp) {
      return this.#fail('TOO_MANY_SESSIONS', `Only ${sessionsPerIp} live sessions per device at a time. Close another tab.`);
    }
    if (!this.userKey && countSessions((s) => s.active && s.keyMode === 'shared') >= sharedSessions) {
      return this.#fail('SHARED_KEY_BUSY', 'The shared demo key is busy. Try again in a minute, or use your own Gemini API key (🔑).');
    }
    this.active = true;
    if (!this.userKey) {
      this.keyIndex = keyCursor++ % config.geminiApiKeys.length;
      this.maxTimer = setTimeout(() => {
        this.#emit({ type: 'error', code: 'SESSION_TIME_LIMIT', message: `Shared-key sessions end after ${sharedSessionMinutes} min. Tap the mic to start again, or use your own key for unlimited sessions.` });
        this.stop();
      }, sharedSessionMinutes * 60000);
      this.maxTimer.unref?.();
    }
    this.#emit({ type: 'key_mode', mode: this.keyMode });
    this.connect();
  }

  #fail(code, message) { this.#emit({ type: 'error', code, message }); }

  #onAudio(buf) {
    if (!this.ready || !buf.length) return;
    this.#up({ realtimeInput: { audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  #up(obj) {
    if (this.upstream?.readyState === 1) this.upstream.send(JSON.stringify(obj));
  }

  #key() { return this.userKey || config.geminiApiKeys[this.keyIndex % config.geminiApiKeys.length]; }

  connect() {
    if (!this.active) return;
    if (this.upstream && this.upstream.readyState <= 1) return;
    this.closing = false;
    this.ready = false;
    const t0 = performance.now();
    // Key goes in a header, never in the URL (URLs end up in proxy logs).
    const ws = new WebSocket(config.liveUrl, { headers: { 'x-goog-api-key': this.#key() } });
    ws.binaryType = 'arraybuffer';
    this.upstream = ws;
    this.#emit({ type: 'status', state: 'connecting' });

    ws.addEventListener('open', () => ws.send(JSON.stringify(buildSetup(this.resumeHandle, { ptt: this.ptt, lang: this.lang }))));
    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      this.#onUpstream(msg, t0);
    });
    ws.addEventListener('close', (ev) => {
      if (this.upstream !== ws) return;
      this.ready = false;
      const unexpected = !this.closing;
      // Quota / auth failures before setup completes -> fail over to the next predefined key.
      const keyProblem = /quota|exhaust|rate|api key|permission|unauth|billing/i.test(ev.reason || '') || [1008, 1011, 1013].includes(ev.code);
      if (unexpected && !this.userKey && !this.everReady && keyProblem && this.keyFailovers < config.geminiApiKeys.length - 1) {
        this.keyFailovers++;
        this.keyIndex++;
        this.#emit({ type: 'status', state: 'resuming', detail: `Shared key rejected (${ev.code}); trying the next one` });
        setTimeout(() => this.connect(), 100);
        return;
      }
      if (unexpected && this.resumeHandle && this.reconnects < 5) {
        this.reconnects++;
        this.#emit({ type: 'status', state: 'resuming', detail: `Gemini closed (${ev.code}); resuming session` });
        setTimeout(() => this.connect(), 250);
        return;
      }
      this.#emit({ type: 'status', state: 'closed', code: ev.code, reason: ev.reason || '' });
      if (unexpected && ev.code !== 1000) {
        const hint = this.userKey && keyProblem && !this.everReady ? ' Check that your Gemini API key is valid and has Live API access.' : '';
        this.#emit({ type: 'error', code: `WS_${ev.code}`, message: (ev.reason || `Gemini connection closed (code ${ev.code}).`) + hint });
      }
    });
    ws.addEventListener('error', () => {
      if (this.upstream === ws) this.#emit({ type: 'error', code: 'UPSTREAM', message: 'Could not reach Gemini Live API.' });
    });
  }

  #onUpstream(msg, t0) {
    if (msg.setupComplete) {
      this.ready = true;
      this.everReady = true;
      this.reconnects = 0;
      this.#emit({ type: 'status', state: 'ready', setupMs: Math.round(performance.now() - t0), keyMode: this.keyMode, mode: this.ptt ? 'ptt' : 'auto', lang: this.lang });
      return;
    }
    if (msg.serverContent) this.#onServerContent(msg.serverContent);
    if (msg.toolCall) this.#onToolCall(msg.toolCall);
    if (msg.toolCallCancellation) this.#onCancel(msg.toolCallCancellation.ids || []);
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) this.#emit({ type: 'status', state: 'go_away', timeLeft: msg.goAway.timeLeft });
    if (msg.usageMetadata) this.#emit({ type: 'usage', usage: msg.usageMetadata });
  }

  // ---- per-turn hold: buffer the first ≤300 ms of a reply until its first words prove it is real speech ----
  #turnStart() {
    if (this.turn?.active) return;
    this.turn = { active: true, hold: true, audio: [], text: [], said: '', suppressed: false };
    this.turn.timer = setTimeout(() => this.#flush(), HOLD_MS);
  }
  #flush() {
    const t = this.turn;
    if (!t || !t.hold || t.suppressed) return;
    t.hold = false; clearTimeout(t.timer);
    for (const txt of t.text) this.#emit({ type: 'output_transcript', text: txt });
    for (const b of t.audio) this.client.send(b);
    t.audio = []; t.text = [];
  }
  #suppress() {
    const t = this.turn;
    t.suppressed = true; t.hold = false; t.audio = []; t.text = []; clearTimeout(t.timer);
    this.#emit({ type: 'suppressed', reason: 'off-target speech' });
  }
  #turnEnd() {
    if (!this.turn) return;
    if (this.turn.hold) this.#flush();
    clearTimeout(this.turn.timer);
    this.turn.active = false;
  }
  #outText(text) {
    this.#turnStart();
    const t = this.turn;
    if (t.suppressed) return;
    t.said += text;
    if (t.hold) {
      t.text.push(text);
      if (META_REPLY.test(t.said)) return this.#suppress();
      if (t.said.replace(/[\s\u200b]/g, '').length >= 4) this.#flush();
      return;
    }
    this.#emit({ type: 'output_transcript', text });
  }
  #outAudio(buf) {
    this.#turnStart();
    const t = this.turn;
    if (t.suppressed) return;
    if (t.hold) t.audio.push(buf); else this.client.send(buf);
  }

  #onServerContent(sc) {
    if (sc.interrupted) {
      // Barge-in: the client flushes its playback buffer; unconfirmed drafts are discarded.
      discardDrafts(this.id);
      if (this.turn) { clearTimeout(this.turn.timer); this.turn = null; } // barge-in: drop anything held
      this.#emit({ type: 'interrupted' });
    }
    if (sc.inputTranscription?.text) {
      noteUserInput(this.id);
      this.#emit({ type: 'input_transcript', text: sc.inputTranscription.text });
    }
    if (sc.outputTranscription?.text) {
      noteModelOutput(this.id);
      this.#outText(sc.outputTranscription.text);
    }
    for (const part of sc.modelTurn?.parts || []) {
      if (part.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/')) {
        noteModelOutput(this.id);
        this.#outAudio(Buffer.from(part.inlineData.data, 'base64'));
      } else if (part.text && !part.thought) {
        this.#emit({ type: 'model_text', text: part.text });
      }
    }
    if (sc.generationComplete) this.#emit({ type: 'generation_complete' });
    if (sc.turnComplete) { this.#turnEnd(); this.#emit({ type: 'turn_complete' }); }
  }

  async #onToolCall({ functionCalls = [] }) {
    const responses = await Promise.all(functionCalls.map(async (fc) => {
      const entry = { cancelled: false };
      this.pendingCalls.set(fc.id, entry);
      this.#emit({ type: 'tool_call', id: fc.id, name: fc.name, args: fc.args || {} });
      const { response, event } = await executeTool(fc.name, fc.args || {}, { sessionId: this.id, callId: fc.id });
      this.pendingCalls.delete(fc.id);
      this.#emit({ type: 'tool_result', id: fc.id, name: fc.name, event });
      if (entry.cancelled) return null;
      const fr = { id: fc.id, name: fc.name, response };
      if (config.nonBlockingTools && NB_TOOLS.has(fc.name)) fr.scheduling = 'WHEN_IDLE';
      return fr;
    }));
    const functionResponses = responses.filter(Boolean);
    if (functionResponses.length) this.#up({ toolResponse: { functionResponses } });
  }

  #onCancel(ids) {
    for (const id of ids) {
      const pending = this.pendingCalls.get(id);
      if (pending) pending.cancelled = true;
      const rolledBack = rollbackToolCall(id, this.id);
      this.#emit({ type: 'tool_cancelled', id, rolledBack });
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.maxTimer);
    this.closing = true;
    this.ready = false;
    if (this.upstream && this.upstream.readyState <= 1) this.upstream.close(1000, 'client stop');
    this.upstream = null;
    if (!this.client.open) { liveSessions.delete(this); forgetSession(this.id); this.userKey = null; }
  }
}
