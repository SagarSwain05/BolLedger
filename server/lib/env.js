// Tiny .env loader (replaces the `dotenv` dependency).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const envFile = path.join(ROOT, '.env');
// Never load the developer's .env under the test runner: it holds production secrets (Gemini keys,
// the production MONGODB_URI), and tests must not touch production data.
const underTest = !!process.env.NODE_TEST_CONTEXT || process.env.BOLLEDGER_TEST === '1';
if (!underTest && existsSync(envFile)) {
  for (const raw of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}

const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  port: Number(process.env.PORT || 8080),
  // One or more keys (comma-separated in GEMINI_API_KEYS) — sessions round-robin and fail over on quota/auth errors.
  geminiApiKeys: [...new Set((process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '').split(',').map((k) => k.trim()).filter(Boolean))],
  get geminiApiKey() { return this.geminiApiKeys[0] || ''; },
  liveModel: process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live',
  voice: process.env.GEMINI_VOICE || 'Aoede',
  nonBlockingTools: bool(process.env.GEMINI_NON_BLOCKING_TOOLS, false),
  vadSilenceMs: Number(process.env.GEMINI_VAD_SILENCE_MS || 650),
  // Native-audio extras: tone that adapts to the speaker, and staying silent for speech not addressed to the agent.
  affectiveDialog: bool(process.env.GEMINI_AFFECTIVE_DIALOG, false), // breaks sessions on gemini-3.8/4-live (tested): off
  proactiveAudio: bool(process.env.GEMINI_PROACTIVE_AUDIO, true),
  ttsModel: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts',
  // Overridable so tests can point the relay at a mock Gemini server.
  liveUrl: process.env.GEMINI_LIVE_URL ||
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  dbPath: process.env.BOLLEDGER_DB || path.join(ROOT, 'data', 'bolledger.db'),
  merchant: {
    name: process.env.MERCHANT_NAME || 'Shree Balaji Wholesale',
    vpa: process.env.MERCHANT_UPI_VPA || 'bolledger.demo@okaxis',
    gstin: process.env.MERCHANT_GSTIN || '21ABCDE1234F1Z5',
    stateCode: '21', // Odisha
    stateName: 'Odisha',
  },
  whatsappWebhook: process.env.WHATSAPP_WEBHOOK_URL || '',
  // Persistence: MongoDB (durable) mirrors the SQLite working store. Optional.
  mongoUri: process.env.MONGODB_URI || '',
  mongoDb: process.env.MONGODB_DB || 'bolledger',
  // Bring-your-own-key: visitors may supply their own Gemini key. If false, the predefined keys are never used.
  allowSharedKey: bool(process.env.ALLOW_SHARED_KEY, true),
  limits: {
    sharedSessions: Number(process.env.MAX_SHARED_SESSIONS || 3), // concurrent sessions on predefined keys
    sessionsPerIp: Number(process.env.MAX_SESSIONS_PER_IP || 2),
    sharedSessionMinutes: Number(process.env.SHARED_SESSION_MAX_MIN || 15),
    writesPerMinute: Number(process.env.WRITES_PER_MIN || 60),
    sessionStartsPerMinute: Number(process.env.SESSION_STARTS_PER_MIN || 6),
    restartCooldownSec: Number(process.env.RESTART_COOLDOWN_SEC || 120),
  },
  allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  // Cost estimate shown in the UI (USD per 1M tokens) + FX.
  pricing: {
    inAudio: Number(process.env.PRICE_IN_AUDIO || 3), outAudio: Number(process.env.PRICE_OUT_AUDIO || 12),
    inText: Number(process.env.PRICE_IN_TEXT || 0.5), outText: Number(process.env.PRICE_OUT_TEXT || 2),
    usdInr: Number(process.env.USD_INR || 85),
  },
  // Baselines for the "cost & time saved" view (manual process = phone the accountant / flip the ledger).
  economics: {
    manualMinutesPerTxn: Number(process.env.MANUAL_MINUTES_PER_TXN || 4),
    manualCostPerTxn: Number(process.env.MANUAL_COST_PER_TXN || 15),
    seatPricePerMonth: Number(process.env.SEAT_PRICE_INR || 499),
  },
  risk: {
    overdueDaysWarning: 30,
    overdueDaysBlocked: 60,
    utilizationWarning: 0.85,
    defaultCreditDays: 15,
  },
};
