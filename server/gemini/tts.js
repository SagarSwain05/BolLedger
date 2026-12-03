// Vernacular voice notes: Gemini TTS reads a WhatsApp payment reminder aloud (Hindi / Odia / English).
import { config } from '../lib/env.js';

const cache = new Map(); // message_id -> WAV Buffer (small, bounded)
const LANG = { hi: 'Hindi', or: 'Odia', en: 'Indian English' };

function wav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Returns a WAV buffer. Throws on failure. */
export async function voiceNote(nudge) {
  if (cache.has(nudge.message_id)) return cache.get(nudge.message_id);
  const key = config.geminiApiKeys[0];
  if (!key) throw new Error('No server key for voice notes');
  const text = nudge.text.replace(/upi:\/\/\S+|https?:\/\/\S+/g, '').replace(/[🙏]/gu, '').trim();
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${config.ttsModel}:generateContent`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `Read this payment reminder aloud in ${LANG[nudge.language] || 'Hindi'}, in a warm, polite, respectful shopkeeper's voice:\n\n${text}` }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } },
    }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  const data = j?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
  if (!r.ok || !data) throw new Error(j?.error?.message || `TTS failed (HTTP ${r.status})`);
  const out = wav(Buffer.from(data, 'base64'));
  cache.set(nudge.message_id, out);
  while (cache.size > 20) cache.delete(cache.keys().next().value);
  return out;
}
