// Operations: health, status, crash capture, graceful shutdown, restart, optional keep-alive.
import os from 'node:os';
import { config } from './env.js';

const startedAt = new Date();
const errors = []; // ring buffer of recent errors
let geminiCheck = { ok: null, checkedAt: null, detail: 'not checked yet', keys: [] };
let lastRestartAt = 0;
const beforeExit = [];

export const onBeforeExit = (fn) => beforeExit.push(fn);

export function recordError(where, err) {
  errors.unshift({ ts: new Date().toISOString(), where, message: String(err?.message || err).slice(0, 200) });
  errors.length = Math.min(errors.length, 20);
}

/** GET a model with a key (no tokens consumed). Returns {ok, http, error?}. */
export async function probeKey(key, model = config.liveModel) {
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
      headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(6000),
    });
    if (r.ok) return { ok: true, http: r.status };
    const msg = (await r.json().catch(() => ({})))?.error?.message;
    return { ok: false, http: r.status, error: String(msg || r.statusText).slice(0, 160) };
  } catch (e) {
    return { ok: false, http: 0, error: e.name === 'TimeoutError' ? 'timeout' : 'network error' };
  }
}

export async function checkGemini() {
  if (!config.geminiApiKeys.length) {
    return (geminiCheck = { ok: false, checkedAt: new Date().toISOString(), detail: 'no predefined key (visitors must bring their own)', keys: [] });
  }
  // Never expose key material: keys are identified by position only.
  const keys = await Promise.all(config.geminiApiKeys.map(async (k, i) => ({ key: `#${i + 1}`, ...(await probeKey(k)) })));
  const healthy = keys.filter((k) => k.ok).length;
  geminiCheck = { ok: healthy > 0, checkedAt: new Date().toISOString(), keys, detail: `${healthy}/${keys.length} predefined keys can reach ${config.liveModel}` };
  return geminiCheck;
}

export function status({ store, liveSessions, persistence }) {
  const mem = process.memoryUsage();
  const db = store.db.prepare(`SELECT
      (SELECT COUNT(*) FROM ledger_transactions WHERE kind != 'OPENING') AS transactions,
      (SELECT COUNT(*) FROM tool_events) AS tool_calls,
      (SELECT COUNT(*) FROM whatsapp_nudges) AS nudges`).get();
  const sessions = [...liveSessions].filter((s) => s.active);
  return {
    ok: true,
    service: 'bolledger',
    version: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || process.env.npm_package_version || 'dev',
    startedAt: startedAt.toISOString(),
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    host: { cpus: os.cpus().length, loadavg: os.loadavg().map((x) => +x.toFixed(2)) },
    memoryMb: { rss: +(mem.rss / 1048576).toFixed(1), heapUsed: +(mem.heapUsed / 1048576).toFixed(1) },
    gemini: {
      model: config.liveModel, voice: config.voice, predefinedKeys: config.geminiApiKeys.length,
      sharedKeyAllowed: config.allowSharedKey, ...geminiCheck,
    },
    live: {
      activeSessions: sessions.length,
      sharedKeySessions: sessions.filter((s) => s.keyMode === 'shared').length,
      ownKeySessions: sessions.filter((s) => s.keyMode === 'own').length,
      limits: config.limits,
    },
    storage: { working: 'sqlite', durable: persistence.enabled ? 'mongodb' : 'none (data resets on restart)', ...persistence },
    db: { ...db, latency: store.latencyStats() },
    restart: { cooldownSec: config.limits.restartCooldownSec, availableInSec: Math.max(0, Math.ceil(restartWaitMs() / 1000)) },
    keepAlive: keepAliveUrl() ? 'on' : 'off (service may idle on the free tier)',
    recentErrors: errors,
  };
}

/** Restart is open to any visitor (no token) but globally rate-limited by a cooldown. */
// The cooldown is measured from BOTH the last request and process start: in-memory state is wiped by the
// restart itself, so "uptime < cooldown" is what stops a restart loop across restarts.
const restartWaitMs = () => Math.max(
  lastRestartAt + config.limits.restartCooldownSec * 1000 - Date.now(),
  config.limits.restartCooldownSec * 1000 - process.uptime() * 1000,
);
export function requestRestart(shutdown) {
  const waitMs = restartWaitMs();
  if (waitMs > 0) return { ok: false, retryInSec: Math.ceil(waitMs / 1000) };
  lastRestartAt = Date.now();
  setTimeout(() => shutdown(1, 'restart requested from status page'), 200);
  return { ok: true };
}

const keepAliveUrl = () => (/^(1|true|yes)$/i.test(process.env.KEEP_ALIVE || '') ? process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL : null);

/** Optional: ping our own public URL every 10 min so a free-tier instance doesn't spin down. Off by default. */
export function startKeepAlive() {
  const base = keepAliveUrl();
  if (!base) return;
  setInterval(() => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(10000) }).catch((e) => recordError('keepalive', e)), 10 * 60 * 1000).unref();
  console.log(`  Keep-alive pinging ${base}/healthz every 10 min`);
}

/** Crash handling + graceful shutdown. On a fatal error we exit non-zero so the host (Render) restarts us. */
export function installProcessGuards({ server, liveSessions }) {
  let shuttingDown = false;
  const shutdown = async (code, why) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = code;
    console.log(`[ops] shutting down (${why})`);
    for (const s of liveSessions) {
      try { s.client.sendJson({ type: 'error', code: 'SERVER_RESTART', message: 'Server restarting — reconnect in a few seconds.' }); s.stop(); } catch {}
    }
    server.close();
    const hard = setTimeout(() => process.exit(code), 5000);
    hard.unref();
    for (const fn of beforeExit) { try { await fn(); } catch (e) { console.error('[ops] beforeExit', e); } }
    process.exit(code);
  };
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('unhandledRejection', (err) => { console.error('[ops] unhandledRejection', err); recordError('unhandledRejection', err); });
  process.on('uncaughtException', (err) => { console.error('[ops] uncaughtException', err); recordError('uncaughtException', err); shutdown(1, 'uncaughtException'); });
  return shutdown;
}
