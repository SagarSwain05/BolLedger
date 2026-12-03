// Browser <-> Gemini Live relay. Keeps GEMINI_API_KEY server-side and executes tool calls
// in-process (no extra network hop), so tool latency is single-digit milliseconds.
//
// Browser -> server:  binary = PCM16 mono 16 kHz audio frames
//                     text   = JSON control {type:'start'|'text'|'audio_end'|'latency'|'stop'}
// Server -> browser:  binary = PCM16 mono 24 kHz model audio
//                     text   = JSON events (transcripts, tool trace, interrupted, turn_complete, ...)
import { randomUUID } from 'node:crypto';
import { config } from '../lib/env.js';
import { getStore } from '../erp/store.js';
import { executeTool, rollbackToolCall, discardDrafts } from '../erp/rulesEngine.js';
import { toolDeclarations } from './toolDeclarations.js';
import { systemPrompt } from './systemPrompt.js';

let keyCursor = 0; // round-robin across configured keys
export const liveSessions = new Set();

const NB_TOOLS = new Set(['evaluate_credit_and_stock', 'get_daily_executive_brief', 'get_buyer_khata', 'get_stock']);

export function buildSetup(resumeHandle) {
  const store = getStore();
  return {
    setup: {
      model: `models/${config.liveModel}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.voice } } },
      },
      systemInstruction: { parts: [{ text: systemPrompt({ buyers: store.buyers(), inventory: store.inventory() }) }] },
      tools: toolDeclarations(),
      realtimeInputConfig: {
        automaticActivityDetection: {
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

export class LiveSession {
  constructor(client) {
    this.client = client;
    this.id = `SES-${randomUUID().slice(0, 8)}`;
    this.upstream = null;
    this.ready = false;
    this.closing = false;
    this.resumeHandle = null;
    this.reconnects = 0;
    this.pendingCalls = new Map(); // callId -> {cancelled}
    this.stats = { audioInFrames: 0, audioOutChunks: 0 };
    this.keyIndex = keyCursor++ % Math.max(1, config.geminiApiKeys.length);
    this.keyFailovers = 0;
    this.startedAt = Date.now();
    liveSessions.add(this);

    client.on('message', (data, isBinary) => (isBinary ? this.#onAudio(data) : this.#onControl(data)));
    client.on('close', () => this.stop());
    this.#emit({ type: 'hello', sessionId: this.id, model: config.liveModel, voice: config.voice, hasKey: !!config.geminiApiKey });
  }

  #emit(obj) { this.client.sendJson(obj); }

  #onControl(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.type) {
      case 'start': return this.connect();
      case 'stop': return this.stop();
      case 'text':
        if (!this.ready) return this.#emit({ type: 'error', message: 'Live session not connected.' });
        return this.#up({ clientContent: { turns: [{ role: 'user', parts: [{ text: String(msg.text).slice(0, 2000) }] }], turnComplete: true } });
      case 'audio_end':
        return this.ready && this.#up({ realtimeInput: { audioStreamEnd: true } });
      case 'latency':
        if (Number.isFinite(msg.ms) && msg.ms > 0 && msg.ms < 30000) {
          getStore().logLatency(this.id, msg.ms, msg.kind || 'turn');
          getStore().changed('latency', { ms: msg.ms });
        }
        return;
      default:
    }
  }

  #onAudio(buf) {
    if (!this.ready || !buf.length) return;
    this.stats.audioInFrames++;
    this.#up({ realtimeInput: { audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  #up(obj) {
    if (this.upstream?.readyState === 1) this.upstream.send(JSON.stringify(obj));
  }

  connect() {
    if (!config.geminiApiKey) {
      return this.#emit({ type: 'error', code: 'NO_API_KEY', message: 'GEMINI_API_KEY is not set on the server. Add it to .env and restart.' });
    }
    if (this.upstream && this.upstream.readyState <= 1) return;
    this.closing = false;
    this.ready = false;
    const key = config.geminiApiKeys[this.keyIndex % config.geminiApiKeys.length];
    const url = `${config.liveUrl}?key=${encodeURIComponent(key)}`;
    const t0 = performance.now();
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.upstream = ws;
    this.#emit({ type: 'status', state: 'connecting' });

    ws.addEventListener('open', () => ws.send(JSON.stringify(buildSetup(this.resumeHandle))));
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
      // Quota / auth / bad-key failures before setup completes -> fail over to the next key.
      const keyProblem = /quota|exhaust|rate|api key|permission|unauth|billing/i.test(ev.reason || '') || [1008, 1011, 1013].includes(ev.code);
      if (unexpected && !this.everReady && keyProblem && this.keyFailovers < config.geminiApiKeys.length - 1) {
        this.keyFailovers++;
        this.keyIndex++;
        this.#emit({ type: 'status', state: 'resuming', detail: `Key ${this.keyFailovers} rejected (${ev.code}); failing over to next key` });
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
        this.#emit({ type: 'error', code: `WS_${ev.code}`, message: ev.reason || `Gemini connection closed (code ${ev.code}).` });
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
      this.#emit({ type: 'status', state: 'ready', setupMs: Math.round(performance.now() - t0) });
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

  #onServerContent(sc) {
    if (sc.interrupted) {
      // Barge-in: the client flushes its playback buffer; unconfirmed drafts are discarded.
      discardDrafts(this.id);
      this.#emit({ type: 'interrupted' });
    }
    if (sc.inputTranscription?.text) this.#emit({ type: 'input_transcript', text: sc.inputTranscription.text });
    if (sc.outputTranscription?.text) this.#emit({ type: 'output_transcript', text: sc.outputTranscription.text });
    for (const part of sc.modelTurn?.parts || []) {
      if (part.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/')) {
        this.stats.audioOutChunks++;
        this.client.send(Buffer.from(part.inlineData.data, 'base64'));
      } else if (part.text && !part.thought) {
        this.#emit({ type: 'model_text', text: part.text });
      }
    }
    if (sc.generationComplete) this.#emit({ type: 'generation_complete' });
    if (sc.turnComplete) this.#emit({ type: 'turn_complete' });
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
    liveSessions.delete(this);
    this.closing = true;
    this.ready = false;
    if (this.upstream && this.upstream.readyState <= 1) this.upstream.close(1000, 'client stop');
    this.upstream = null;
  }
}
